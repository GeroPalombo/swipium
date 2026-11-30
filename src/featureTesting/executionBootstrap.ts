// Bootstrap a prepared device session for qa_test_feature execute/
// interactive when no prepared session exists. Reuses the SAME resolver/planner/prepare path as
// qa_test_this (resolveArtifact > planTarget > prepareAndroid/prepareIos), with the SAME consent
// gate so the high-level feature tool is never less safe than the lower-level prepare tools. When a
// device/artifact is not available it returns a typed, actionable target-preparation blocker that
// routes to qa_test_this; the complex lanes (build-from-source, .aab convert, real iOS) are routed
// to qa_test_this rather than duplicated here.

import { existsSync, readFileSync } from 'node:fs';
import { sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { McpServer, CallToolResult } from '@modelcontextprotocol/server';
import { qaError } from '../lib/result.js';
import { requireConsent, consumeConsent, runWithConsentScope } from '../consent/consent.js';
import { scanProject } from '../context/scan.js';
import { resolveArtifact } from '../artifacts/resolve.js';
import { planTarget, type TargetInputs, type TargetSelection } from '../core/targetPlan.js';
import { adbDevices, listAvds, which, apkPackageId } from '../lib/android.js';
import { simctlAvailable, listSimulators } from '../lib/simctl.js';
import { buildTestThisPreflight } from '../services/preflight.js';
import { prepareAndroid } from '../services/prepareAndroid.js';
import { prepareIos } from '../services/prepareIos.js';
import { DirectDriver } from '../drivers/DirectDriver.js';
import {
  DEVICE_PIN_ENV,
  blockedDeviceResult,
  devicePinConflict,
  getDriver,
  operatorDevicePin,
  pinAmbiguousMessage,
  pinFixStep,
  pinnedTarget,
  verifiedEmulatorSerials,
  emulatorAvdNames,
} from '../session/attach.js';
import type { Session, SessionStore } from '../session/store.js';
import type { Driver } from '../drivers/Driver.js';
import { currentSignal, runWithSignal } from '../lib/abortScope.js';

const SEL_TO_PLATFORM: Record<TargetSelection, 'android' | 'ios'> = {
  'android-emulator': 'android',
  'android-real': 'android',
  'ios-simulator': 'ios',
  'ios-real': 'ios',
};

export interface BootstrapArgs {
  server: McpServer;
  sessions: SessionStore;
  projectRoot?: string;
  /** An existing session (no driver yet) to prepare: reused as is (its root wins over projectRoot),
   *  never replaced by a new session. */
  session?: Session;
  feature: string;
  platform?: 'android' | 'ios';
  device?: string;
  consentId?: string;
  approve?: boolean;
  signal?: AbortSignal;
  /** Do not prepare the device now: return ok with `prepare` (boot/install/launch), to run inside
   *  the caller's background job (its signal is the ambient abortScope one). */
  deferPrepare?: boolean;
}

export type BootstrapResult =
  | { ok: true; session: Session; driver: Driver; prepare?: undefined }
  | { ok: true; session: Session; driver?: undefined; prepare: () => Promise<BootstrapResult> }
  | { ok: false; result: CallToolResult };

/** Resolve project > create (or reuse) session > resolve artifact/target > (consent) prepare the device. */
export async function bootstrapFeatureExecution(a: BootstrapArgs): Promise<BootstrapResult> {
  let session: Session;
  if (a.session) session = a.session;
  else {
    const { resolveProjectRoot, unresolvedProjectRootError } = await import('../context/projectRoot.js');
    const resolved = await resolveProjectRoot(a.server, a.projectRoot);
    if (!resolved.root) {
      return {
        ok: false,
        result: unresolvedProjectRootError(resolved, { what: 'Could not resolve a project root for feature execution' }),
      };
    }
    session = a.sessions.create(resolved.root, undefined, {});
  }
  const root = session.root;
  const scan = await scanProject(root);

  const routeToTestThis = (failureCode: string, what: string, extraSteps: string[] = []): BootstrapResult => ({
    ok: false,
    result: qaError(
      {
        what,
        changedState: false,
        retrySafe: true,
        failureCode,
        nextSteps: [
          ...extraSteps,
          `Or run qa_test_this { projectRoot:"${root}", mode:"execute" } to prepare a device with consent, then qa_test_feature { sessionId:"${session.id}", feature:"${a.feature}", mode:"execute" }.`,
        ],
      },
      { sessionId: session.id },
    ),
  });

  // ---- artifact (same resolver as qa_test_this) ----
  const art = await resolveArtifact({ projectRoot: root, platform: a.platform ?? 'any' });
  if (!art.best) {
    return routeToTestThis('NO_BUILD_ARTIFACT', `No installable artifact under ${root} to test "${a.feature}".`, [
      'Build it: qa_build { mode:"plan" } > qa_build { mode:"run" }.',
      `Searched: ${art.searchedLocations.slice(0, 5).join('; ') || '(root only)'}.`,
    ]);
  }
  if (art.best.type === 'aab') {
    return routeToTestThis('AAB_NEEDS_BUNDLETOOL', 'Only a .aab is present. Convert it to an installable APK first.', [
      `Convert: qa_bundletool { aab:"${art.best.path}" }.`,
    ]);
  }

  // ---- target (same planner as qa_test_this) ----
  const [adbPresent, simPresent] = await Promise.all([which('adb'), simctlAvailable()]);
  const [online, avds, sims] = await Promise.all([
    adbPresent ? adbDevices() : Promise.resolve<string[]>([]),
    adbPresent ? listAvds() : Promise.resolve<string[]>([]),
    simPresent ? listSimulators() : Promise.resolve([]),
  ]);
  // Property-verified emulators (localhost:5555, Genymotion) use the same policy as getDriver.
  const emulators = await verifiedEmulatorSerials(online);
  // Same device choice as qa_test_this: an explicit device must be the pinned one (DEVICE_PINNED),
  // and without one the pin is the only candidate (never another booted simulator or emulator).
  const pinBlock = (failureCode: string, what: string): BootstrapResult => ({
    ok: false,
    result: qaError({ what, changedState: false, retrySafe: false, failureCode, nextSteps: [pinFixStep()] }, { sessionId: session.id }),
  });
  const pinConflict = await devicePinConflict(a.device, online, sims);
  if (pinConflict) return pinBlock('DEVICE_PINNED', pinConflict);
  const pin = a.device ? undefined : operatorDevicePin();
  const pinned = pin ? pinnedTarget(pin, online, avds, sims) : undefined;
  if (pin && pinned?.ambiguous) return pinBlock('MULTIPLE_DEVICES', pinAmbiguousMessage(pin, pinned.ambiguous));
  if (pin && !pinned?.device)
    return pinBlock('NO_DEVICE', `${DEVICE_PIN_ENV}=${pin} (server env) matches no available device, so no other device was used.`);
  if (pin && a.platform && pinned?.platform !== a.platform)
    return pinBlock(
      'DEVICE_PINNED',
      `${DEVICE_PIN_ENV}=${pin} pins this server to a ${pinned?.platform} device; platform "${a.platform}" was refused.`,
    );
  const tInputs: TargetInputs = {
    requestedPlatform: a.platform,
    requestedDevice: a.device ?? pinned?.device,
    artifactPlatform: art.best.platform,
    artifactInstallTargets: art.best.installableOn,
    android: {
      online,
      avds,
      emulators,
      ...(!(a.device ?? pinned?.device) && emulators.length > 1 ? { avdNames: await emulatorAvdNames(emulators) } : {}),
    },
    ios: {
      bootedSimulators: sims.filter((s) => s.state === 'Booted').map((s) => ({ udid: s.udid, name: s.name })),
      availableSimulators: sims.filter((s) => s.state !== 'Booted').map((s) => ({ udid: s.udid, name: s.name })),
      realDevices: [],
    },
  };
  const target = planTarget(tInputs);
  if (target.blocked) {
    return {
      ok: false,
      result: qaError(
        {
          what: target.blocked.detail,
          changedState: false,
          retrySafe: true,
          failureCode: target.blocked.failureCode,
          nextSteps:
            target.blocked.failureCode === 'MULTIPLE_DEVICES'
              ? [
                  `Pass device: qa_test_feature { projectRoot:"${root}", feature:${JSON.stringify(a.feature)}, device:"<one of: ${(target.candidates ?? []).map((c) => c.device).join(', ')}>" }.`,
                  `Or set ${DEVICE_PIN_ENV}=<serial | AVD name | simulator UDID> in the MCP server's env to pin this server to one device.`,
                ]
              : [
                  'Create an Android AVD (Android Studio > Device Manager, or avdmanager create avd …) or an iOS Simulator (Xcode), then retry.',
                  `Or run qa_test_this { projectRoot:"${root}", mode:"execute" }.`,
                ],
        },
        { sessionId: session.id },
      ),
    };
  }
  if (target.selected === 'ios-real') {
    return routeToTestThis('IPA_INSTALL_UNSUPPORTED', 'This artifact installs only on a real iOS device (signing/provisioning required).', [
      'Physical iOS devices are out of scope. Build a simulator .app (qa_build {platform:"ios"}) and use qa_prepare_ios_target.',
    ]);
  }

  const isAndroid = SEL_TO_PLATFORM[target.selected!] === 'android';
  const effectiveApk = isAndroid ? art.best.path : undefined;
  const iosApp = !isAndroid ? art.best.path : undefined;

  // ---- consent: never less safe than qa_test_this ----
  let externalApk: { path: string; sha256: string } | undefined;
  if (isAndroid && effectiveApk && existsSync(effectiveApk) && !effectiveApk.startsWith(root + sep)) {
    try {
      externalApk = { path: effectiveApk, sha256: createHash('sha256').update(readFileSync(effectiveApk)).digest('hex') };
    } catch {
      /* unreadable: treated as in-root install */
    }
  }
  const preflight = buildTestThisPreflight({
    isAndroid,
    needBuild: false,
    willBoot: target.willBoot,
    bootTarget: target.bootTarget,
    device: target.device,
    isAab: false,
    apkPath: effectiveApk,
    externalApk,
    iosApp,
    iosAppOutsideRoot: iosApp ? !iosApp.startsWith(root + sep) : undefined,
    iosReal: false,
  });
  let mutationConsent: { required: boolean; consentId?: string; approved: boolean } | undefined;
  if (preflight.consentRequired) {
    // Minted and consumed in THIS session's consent scope (the call may have just created it): the
    // approving re-call must name the same session (the envelope carries sessionId).
    const inSession = <T>(fn: () => T): T => runWithConsentScope(session.id, fn);
    const gate = inSession(() => consumeConsent(a.consentId, a.approve, { action: 'test_this_plan', affects: preflight.consentAffects }));
    if (!gate.approved) {
      a.sessions.recordMutation(session, {
        tool: 'qa_test_feature',
        action: 'test_this_plan',
        risk: preflight.risk,
        target: preflight.consentAffects,
        consent: { required: true, approved: false },
        status: 'requested',
      });
      const consentResult = inSession(() =>
        requireConsent({
          action: 'test_this_plan',
          risk: preflight.risk,
          exactCommand: preflight.exactCommand,
          affects: preflight.consentAffects,
          explain: `Preparing a device to test "${a.feature}" needs these privileged steps (approved together):\n${preflight.exactCommand}\nApprove to boot/install/launch, then Swipium runs the focused feature test.`,
        }),
      );
      // sessionId rides on the consent result so the approving re-call reuses THIS session.
      const sc = (consentResult.structuredContent ?? {}) as Record<string, unknown>;
      consentResult.structuredContent = { ...sc, sessionId: session.id };
      consentResult.content = [
        ...(consentResult.content ?? []),
        {
          type: 'text' as const,
          text: `Re-call with sessionId="${session.id}" (plus consentId and approve:true) so this session is reused.`,
        },
      ];
      return { ok: false, result: consentResult };
    }
    mutationConsent = { required: true, consentId: a.consentId, approved: true };
    a.sessions.recordMutation(session, {
      tool: 'qa_test_feature',
      action: 'test_this_plan',
      risk: preflight.risk,
      target: preflight.consentAffects,
      consent: mutationConsent,
      status: 'approved',
    });
  }

  // ---- prepare (boot/install/launch) ----
  // Emulator/simulator boot + install can take minutes. qa_test_feature defers this into its
  // background job (deferPrepare) so the call itself returns within ~50 s.
  const best = art.best;
  const prepare = async (signal?: AbortSignal): Promise<BootstrapResult> => {
    try {
      if (isAndroid) {
        let appId = best.appId ?? scan.appId ?? undefined;
        if (!appId && effectiveApk) appId = (await apkPackageId(effectiveApk)) ?? undefined;
        if (!appId)
          return {
            ok: false,
            result: qaError(
              {
                what: 'Could not determine the app id from the APK.',
                changedState: false,
                retrySafe: false,
                failureCode: 'BUNDLE_ID_NOT_FOUND',
                nextSteps: ['Provide an APK with a readable manifest, or pass an explicit bundleId via qa_test_this.'],
              },
              { sessionId: session.id },
            ),
          };
        // No unchecked cast: a session left on an iOS (WDA/simctl) driver gets a fresh adb driver.
        const driver = session.driver instanceof DirectDriver ? session.driver : new DirectDriver();
        // Cancellation is scoped to this call (abortScope), never bound on the shared driver.
        const res = await runWithSignal(signal ?? currentSignal(), () =>
          prepareAndroid(
            a.sessions,
            session,
            driver,
            {
              needBoot: target.willBoot,
              bootTarget: target.bootTarget,
              serial: target.device,
              resolvedAppId: appId,
              apk: effectiveApk,
              rnDebug: scan.metroNeed === 'likely',
              allowLaunchWithoutMetro: false,
              mutationConsent,
            },
            { signal },
          ),
        );
        if (!res.ok)
          return {
            ok: false,
            result: qaError(
              {
                what: `Device preparation failed: ${res.error ?? res.failureCode}`,
                changedState: true,
                retrySafe: true,
                failureCode: res.failureCode ?? 'APP_LAUNCH_FAILED',
                nextSteps: ['Resolve the blocker and retry, or run qa_test_this { mode:"execute" }.'],
              },
              { sessionId: session.id },
            ),
          };
      } else {
        const res = await prepareIos(
          a.sessions,
          session,
          {
            app: iosApp,
            bundleId: best.appId ?? undefined,
            simulator: target.device ?? target.bootTarget,
            attachWda: 'auto',
            mutationConsent,
          },
          { signal },
        );
        if (!res.ok)
          return {
            ok: false,
            result: qaError(
              {
                what: `iOS preparation failed: ${res.error ?? res.failureCode}`,
                changedState: true,
                retrySafe: true,
                failureCode: res.failureCode ?? 'APP_LAUNCH_FAILED',
                nextSteps: ['Resolve the blocker and retry, or run qa_test_this { mode:"execute" }.'],
              },
              { sessionId: session.id },
            ),
          };
      }
    } catch (e) {
      return {
        ok: false,
        result: qaError(
          {
            what: `Device preparation error: ${String(e)}`,
            changedState: true,
            retrySafe: true,
            nextSteps: ['Retry, or run qa_test_this { mode:"execute" } to prepare a device.'],
          },
          { sessionId: session.id },
        ),
      };
    }

    const { driver, blocked } = await getDriver(session);
    if (!driver)
      return {
        ok: false,
        result:
          blockedDeviceResult(blocked) ??
          qaError(
            {
              what: 'No driver bound after device preparation.',
              changedState: true,
              retrySafe: true,
              failureCode: 'NO_DEVICE',
              nextSteps: ['Run qa_test_this { mode:"execute" } to prepare a device, then qa_test_feature with that sessionId.'],
            },
            { sessionId: session.id },
          ),
      };
    return { ok: true, session, driver };
  };
  if (a.deferPrepare) return { ok: true, session, prepare: () => prepare(currentSignal()) };
  return prepare(a.signal);
}
