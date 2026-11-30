// Android prepare service (hardening P0.1): boot (if needed) > reverse > install > launch,
// extracted from qa_prepare_target's job worker so qa_test_this execute mode runs the SAME path
// without going through the MCP transport. Returns a structured result + drives progress via a
// callback; the caller maps it to a job. Behaviour mirrors the original worker exactly.

import type { ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import {
  adbDevices,
  bootEmulator,
  emulatorFailure,
  waitForBoot,
  BOOT_POLL_MS,
  ensureQuickbootSnapshot,
  resolveApk,
  apkPackageId,
  deviceFreeDataBytes,
  deviceAbis,
  apkNativeAbis,
  fmtBytes,
  apkMinSdk,
  deviceSdk,
  minSdkCompatible,
  classifyAndroidInstallError,
} from '../lib/android.js';
import { METRO_PORT, metroReadiness, wrongProjectMetroMessage } from '../lib/metroState.js';
import {
  classifyAndroidSerials,
  onlineSerialForAvd,
  rememberBoundAvd,
  sharedDeviceWarning,
  verifiedEmulatorSerials,
} from '../session/attach.js';
import { log } from '../lib/logger.js';
import type { DirectDriver } from '../drivers/DirectDriver.js';
import { isInvalidArgumentError } from '../lib/result.js';
import type { Session, SessionStore } from '../session/store.js';
import { isAbortError, sleepOrCancel } from '../lib/abortScope.js';
import { waitForLaunch } from '../lib/launchWait.js';
import { noteScreenMutation } from '../snapshot/fresh.js';

export interface PrepareAndroidArgs {
  needBoot: boolean;
  bootTarget?: string;
  serial?: string;
  resolvedAppId: string;
  apkPath?: string;
  apk?: string;
  force?: boolean;
  headless?: boolean;
  rnDebug?: boolean;
  allowLaunchWithoutMetro?: boolean;
  bindOnly?: boolean;
  mutationConsent?: { required: boolean; consentId?: string; approved: boolean; payloadHash?: string };
}

export interface PrepareAndroidResult {
  ok: boolean;
  aborted?: boolean;
  failureCode?: string;
  error?: string;
  device?: string;
  appId?: string;
  installed?: string;
  foreground?: string;
  launchedOk?: boolean;
  display?: string;
  bound?: boolean;
  metro?: Awaited<ReturnType<typeof metroReadiness>>;
  result?: Record<string, unknown>;
  resultText?: string;
}

export interface PrepareCtx {
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
}

/** Boot/install/launch an Android app on a device. Mirrors the original prepareTarget worker. */
export async function prepareAndroid(
  sessions: SessionStore,
  session: Session,
  driver: DirectDriver,
  a: PrepareAndroidArgs,
  ctx: PrepareCtx = {},
): Promise<PrepareAndroidResult> {
  const { signal } = ctx;
  const progress = (text: string) => ctx.onProgress?.(text);
  const aborted = () => signal?.aborted ?? false;
  let emu: ChildProcess | undefined;
  try {
    let serial = a.serial;
    // Never target a physical device from prepare (simulator/emulator-only policy): an explicit
    // serial must be a verified emulator before anything is installed on it.
    if (serial && !a.needBoot && !(await verifiedEmulatorSerials([serial])).includes(serial)) {
      return {
        ok: false,
        failureCode: 'PHYSICAL_DEVICE_UNSUPPORTED',
        error: `${serial} is not an Android emulator. Swipium never installs on physical devices (docs/physical-devices.md).`,
      };
    }
    let alreadyRunning = false;
    if (a.needBoot && a.bootTarget) {
      // The requested AVD may already be running (started by the user or by `expo run:android
      // --device`): bind THAT emulator instead of booting it twice or using another device.
      serial = await onlineSerialForAvd(a.bootTarget, await adbDevices());
      alreadyRunning = !!serial;
      if (serial) {
        sessions.recordMutation(session, {
          tool: 'qa_prepare_target',
          action: 'bind_emulator',
          risk: 'low',
          target: { avd: a.bootTarget, device: serial },
          consent: { required: false, approved: true },
          status: 'executed',
          detail: `AVD ${a.bootTarget} already running as ${serial}; bound, not booted again`,
        });
      }
    }
    if (a.needBoot && a.bootTarget && !serial) {
      // Serials online BEFORE the boot: the emulator we start must be a NEW serial. Picking the first
      // online device instead installed onto a user's phone that happened to be connected.
      const before = new Set(await adbDevices());
      progress(`booting ${a.bootTarget}`);
      session.headless = a.headless ?? true;
      const spawnedAt = Date.now();
      emu = bootEmulator(a.bootTarget, a.headless ?? true);
      signal?.addEventListener('abort', () => {
        try {
          emu?.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      });
      sessions.milestone(session, 'simulator_boot_start');
      // Same ~120 s budget as before, polled every BOOT_POLL_MS instead of 2 s.
      for (const deadline = Date.now() + 120_000; !serial && Date.now() < deadline;) {
        if (aborted()) return { ok: false, aborted: true };
        const failed = emulatorFailure(emu);
        if (failed) return { ok: false, failureCode: 'EMULATOR_BOOT_FAILED', error: `${failed} (AVD "${a.bootTarget}")` };
        const fresh = (await adbDevices()).filter((s) => !before.has(s));
        if (fresh.length) {
          const { emulators } = await classifyAndroidSerials(fresh);
          serial = fresh.find((s) => emulators.includes(s));
        }
        if (!serial) await sleepOrCancel(BOOT_POLL_MS, signal); // wakes on cancel (CancelledError > aborted below)
      }
      if (!serial)
        return {
          ok: false,
          failureCode: 'EMULATOR_BOOT_FAILED',
          error: `emulator "${a.bootTarget}" did not appear as a new adb emulator serial (already online, not used: ${[...before].join(', ') || 'none'})`,
        };
      const booted = await waitForBoot(serial, 180000);
      if (!booted) return { ok: false, failureCode: 'EMULATOR_BOOT_FAILED', error: `emulator "${a.bootTarget}" did not finish booting` };
      sessions.milestone(session, 'simulator_boot_end');
      noteScreenMutation(session); // a new device: any stored snapshot is from another screen
      progress('checking quick-boot snapshot');
      const quickboot = await ensureQuickbootSnapshot(serial, spawnedAt);
      sessions.recordMutation(session, {
        tool: 'qa_prepare_target',
        action: 'boot_emulator',
        risk: 'low',
        target: { avd: a.bootTarget, headless: a.headless ?? true, device: serial, quickboot },
        consent: a.mutationConsent ?? { required: false, approved: true },
        status: 'executed',
      });
    }
    if (!serial) return { ok: false, failureCode: 'NO_DEVICE', error: 'no device' };
    if (aborted()) return { ok: false, aborted: true };
    // adb lists a still-booting emulator as `device` early: always wait for sys.boot_completed
    // (returns at once on a booted one) before installing/launching.
    if (!a.needBoot || alreadyRunning) {
      progress(`waiting for ${serial} to finish booting`);
      if (!(await waitForBoot(serial, 180000))) {
        return {
          ok: false,
          failureCode: 'DEVICE_NOT_READY',
          error: `${serial} did not report sys.boot_completed=1. Wait for it to finish booting, then retry.`,
        };
      }
      if (aborted()) return { ok: false, aborted: true };
    }

    // Another live session on the same emulator fights over the foreground app and input (same
    // warning as qa_prepare_ios_target on a shared simulator).
    const sharedNote = sharedDeviceWarning(sessions.list(), session, serial, 'emulator');
    if (sharedNote) sessions.addWorkaround(session, sharedNote.trim());
    driver.useDevice(serial);
    session.device = serial; // bind early so all tools agree
    session.driver = driver;
    sessions.persist(session);
    if (!a.needBoot) await rememberBoundAvd(sessions, session, serial, 'qa_prepare_target'); // bound by serial: remember its AVD
    await driver.disableAnimations().catch(() => {});

    if (a.rnDebug) {
      try {
        await driver.adbReverseMetro();
        sessions.addEnvChange(session, 'set adb reverse tcp:8081');
      } catch {
        /* best-effort */
      }
    }

    if (a.bindOnly) {
      const rd = await metroReadiness(serial, METRO_PORT, session.root);
      return {
        ok: true,
        bound: true,
        device: serial,
        metro: rd,
        resultText: `Bound ${serial} (bindOnly). ${a.rnDebug ? `Metro serving=${rd.serving} reverse=${rd.reverseSet} ready=${rd.ready}.` : ''}${sharedNote}`,
        result: { device: serial, bound: true, metro: rd },
      };
    }

    const installed = await driver.isInstalled(a.resolvedAppId);
    if (!installed || a.force) {
      let apkPath = a.apkPath;
      if (!apkPath) {
        const r = resolveApk(session.root, a.apk);
        if (!r.apk) return { ok: false, failureCode: 'NO_ARTIFACT', error: r.error ?? 'no APK to install' };
        // An implicitly found APK must BE this app: never install another package under its name.
        const pkg = a.apk ? undefined : await apkPackageId(r.apk).catch(() => null);
        if (!a.apk && pkg && pkg !== a.resolvedAppId)
          return {
            ok: false,
            failureCode: 'NO_ARTIFACT',
            error: `${a.resolvedAppId} is not installed on ${serial}, and the APK found (${r.apk}) is a different app (${pkg}). Pass apk= for ${a.resolvedAppId}.`,
          };
        apkPath = r.apk;
      }
      const apkSize = statSync(apkPath).size;
      const free = await deviceFreeDataBytes(serial);
      if (free != null && free < apkSize * 1.3) {
        return {
          ok: false,
          failureCode: 'INSTALL_FAILED',
          error: `not enough space: APK ~${fmtBytes(apkSize)}, /data free ${fmtBytes(free)}. Reboot emulator with \`-wipe-data -partition-size 8192\`.`,
        };
      }
      const apkAbis = await apkNativeAbis(apkPath);
      if (apkAbis.length) {
        const devAbis = await deviceAbis(serial);
        if (devAbis.length && !apkAbis.some((x) => devAbis.includes(x))) {
          return {
            ok: false,
            failureCode: 'APK_ARCH_INCOMPATIBLE',
            error: `ABI mismatch: apk=[${apkAbis.join(',')}] device=[${devAbis.join(',')}]`,
          };
        }
      }
      // minSdk preflight: catch "APK needs a newer Android than this device" before install,
      // so the blocker is ANDROID_MIN_SDK_INCOMPATIBLE (pick a newer device / lower minSdk),
      // not an opaque INSTALL_FAILED. Unknown values don't block (don't fail on missing aapt2).
      const [apkMin, devSdk] = await Promise.all([apkMinSdk(apkPath), deviceSdk(serial)]);
      if (!minSdkCompatible(apkMin, devSdk)) {
        return {
          ok: false,
          failureCode: 'ANDROID_MIN_SDK_INCOMPATIBLE',
          error: `APK minSdk ${apkMin} > device API level ${devSdk}. Use a device/emulator with API ${apkMin}+ or lower minSdkVersion.`,
        };
      }
      progress('installing');
      if (aborted()) return { ok: false, aborted: true };
      sessions.milestone(session, 'app_install_start');
      try {
        await driver.installApp(apkPath);
      } catch (err) {
        const code = classifyAndroidInstallError(String(err));
        sessions.recordMutation(session, {
          tool: 'qa_prepare_target',
          action: 'install_app',
          risk: a.mutationConsent?.required ? 'medium' : 'low',
          target: { device: serial, appId: a.resolvedAppId, apkPath },
          consent: a.mutationConsent ?? { required: false, approved: true },
          status: 'blocked',
          detail: `${code}: ${String(err)}`,
        });
        return { ok: false, failureCode: code, error: `Install failed: ${String(err)}`, device: serial, appId: a.resolvedAppId };
      }
      sessions.milestone(session, 'app_install_end');
      sessions.recordMutation(session, {
        tool: 'qa_prepare_target',
        action: 'install_app',
        risk: a.mutationConsent?.required ? 'medium' : 'low',
        target: { device: serial, appId: a.resolvedAppId, apkPath, force: !!a.force },
        consent: a.mutationConsent ?? { required: false, approved: true },
        status: 'executed',
      });
    }

    if (aborted()) return { ok: false, aborted: true };
    if (a.rnDebug && !a.allowLaunchWithoutMetro) {
      const rd = await metroReadiness(serial, METRO_PORT, session.root);
      if (rd.wrongProject) {
        return {
          ok: false,
          failureCode: 'METRO_WRONG_PROJECT',
          error: `${wrongProjectMetroMessage(rd, session.root)} Stop that Metro, start this project's (qa_metro action="start"), then retry.`,
          metro: rd,
        };
      }
      if (!rd.serving) {
        return {
          ok: false,
          failureCode: 'METRO_REQUIRED',
          error: `Debug RN/Expo build; Metro is not serving (listening=${rd.listening} serving=${rd.serving}) and the app would RedBox. Start the Metro/dev server (qa_metro action="start"), wait until it is serving (qa_wait for:"metro_ready"), then retry.`,
        };
      }
    }
    if (a.rnDebug && a.allowLaunchWithoutMetro)
      sessions.addEnvChange(session, 'OVERRIDE allowLaunchWithoutMetro: launched without confirmed Metro readiness');
    progress('launching');
    sessions.milestone(session, 'app_launch_start');
    await driver.launchApp(a.resolvedAppId);
    noteScreenMutation(session); // a snapshot taken before the launch is stale
    const foreground = await waitForLaunch(driver, a.resolvedAppId);
    // The report's "reached the app" evidence, only once the app under test is in front.
    if (foreground.startsWith(a.resolvedAppId)) sessions.milestone(session, 'app_launch_end');
    sessions.recordMutation(session, {
      tool: 'qa_prepare_target',
      action: 'launch_app',
      risk: 'low',
      target: { device: serial, appId: a.resolvedAppId, foreground },
      consent: { required: false, approved: true },
      status: 'executed',
    });
    session.device = serial;
    session.appId = a.resolvedAppId;
    session.driver = driver;

    const launchedOk = foreground.startsWith(a.resolvedAppId);
    const display = a.needBoot ? (session.headless ? 'headless' : 'visible window') : 'pre-existing device';
    const looksDebug = /debug|\bdev\b/i.test(a.apkPath ?? a.apk ?? '');
    const metroHint = looksDebug
      ? 'Looks like a debug build. If a Metro/dev-server error appears, start Metro manually and retry.'
      : undefined;
    const result = {
      device: serial,
      appId: a.resolvedAppId,
      installed: installed && !a.force ? 'already-present' : 'installed-now',
      foreground,
      launchedOk,
      display,
      ...(metroHint ? { metroHint } : {}),
    };
    const viewHint = a.needBoot && session.headless ? ` (headless, view with: scrcpy -s ${serial})` : '';
    return {
      ok: true,
      device: serial,
      appId: a.resolvedAppId,
      installed: result.installed,
      foreground,
      launchedOk,
      display,
      result,
      resultText: `${launchedOk ? '✅' : '⚠️'} ${a.resolvedAppId} on ${serial} [${display}${viewHint}]; foreground=${foreground}.${sharedNote}${metroHint ? '\n' + metroHint : ''}`,
    };
  } catch (e) {
    if (aborted() || isAbortError(e)) return { ok: false, aborted: true };
    log('error', 'prepareAndroid failed', { err: String(e) });
    // A malformed app id (driver-side validation) is a caller error, not a launch failure.
    if (isInvalidArgumentError(e)) return { ok: false, failureCode: 'INVALID_ARGUMENT', error: e.message };
    return { ok: false, failureCode: launchFailureCode(e), error: String(e) };
  }
}

/** A timed-out adb call is a slow / overloaded device, not an app that fails to launch. */
export function launchFailureCode(e: unknown): 'DEVICE_UNRESPONSIVE' | 'APP_LAUNCH_FAILED' {
  return /\(timed out\)|DEVICE_UNRESPONSIVE/.test(String(e)) ? 'DEVICE_UNRESPONSIVE' : 'APP_LAUNCH_FAILED';
}
