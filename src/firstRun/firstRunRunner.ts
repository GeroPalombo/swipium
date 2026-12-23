// The first-run driver loop. The ONLY side-effecting part of the first-run lane:
// observe > planFirstRun > execute the bounded action(s) > record evidence/app-map > repeat until
// the requested mode's stop condition. What it did goes to the step timeline; the RESULT is one
// `first_run` note at the end, plus a `login` (or `create_account`) note when credentials were
// submitted. Being able to act is never a pass. Generated values are recorded as evidence (non-secret) or
// added to the redaction set (secret); they never appear in the read-only plan.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSnapshot, type RawNode } from '../snapshot/parse.js';
import { captureGuardSync } from '../lib/captureGuard.js';
import { settle } from '../snapshot/settle.js';
import { waitForAppRender } from '../snapshot/renderWait.js';
import { isForegroundOf } from '../lib/launchWait.js';
import { CancelledError, currentSignal, isAbortError, sleepOrCancel, throwIfCancelled } from '../lib/abortScope.js';
import { makeRedactor, redactXmlText } from '../lib/redact.js';
import { imageDiff } from '../lib/image.js';
import { decodePng } from '../lib/png.js';
import { checkHealth } from '../oracle/health.js';
import { isRequiredNotPassed, latestAttempts } from '../report/export.js';
import { recordHealthFindings } from '../oracle/record.js';
import { iosAlertCancel, permissionDeniedNote } from '../snapshot/overlays.js';
import { structuredSignature } from '../explore/signatures.js';
import { resolveFixtureValue, hasDisposableState } from '../fixtures/catalog.js';
import type { Driver } from '../drivers/Driver.js';
import type { Session, SessionStore, RecordedAction, StepResult, TestCategory, TestNote } from '../session/store.js';
import { planFirstRun } from './firstRunPlanner.js';
import { findSubmit, hasProvidedCredentials, type AuthIntent } from './authStateMachine.js';
import { requiredInputsFor } from './classifyScreen.js';
import {
  asksForAnotherSecret,
  captureSubmission,
  disabledSubmit,
  hasBusyIndicator,
  isFailureMessage,
  isLoadingScreen,
  isSignInAgain,
  isUnreadableCanvas,
  messageAck,
  movedToAnotherApp,
  offersRetry,
  showsFailure,
  showsRejection,
  stillOnForm,
  type AuthSubmission,
} from './authWatch.js';
import {
  loadTestDataPolicy,
  classifyEnvironment,
  decideGeneratedAccount,
  generateFieldValue,
  type TestDataPolicy,
  type EnvironmentClassification,
  type GeneratedAccountDecision,
} from './generatedDataPolicy.js';
import type { AppMapPatch, FirstRunPlan, PlannedAction, ScreenPurpose, FieldKind } from './types.js';
import type { AppKnowledgeMap } from '../appMap/schema.js';
import { staticCandidatesForObservation } from '../appMap/screenMatch.js';

export type FirstRunMode = 'one_step' | 'until_gate' | 'until_home';

export interface FirstRunOptions {
  mode: FirstRunMode;
  allowGeneratedAccount?: boolean;
  testDataPolicyPath?: string;
  maxSteps?: number;
  maxDurationMs?: number;
  /** Stop at the next new screen once this much time is gone, with state "ready" so that the caller
   *  goes on in another call (never in the middle of a form). */
  pauseAfterMs?: number;
  /** Deterministic generation for tests. */
  timestamp?: number;
  /** Durable app map (Vision Gap Fix 2). Supplies static screen candidates so each runtime screen is
   *  classified against code/app-map context, not runtime UI alone, and links to its static screen id. */
  appMap?: AppKnowledgeMap;
}

export interface FirstRunCtx {
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
}

export interface FirstRunStepRecord {
  index: number;
  purpose: ScreenPurpose;
  confidence: number;
  state: FirstRunPlan['state'];
  pathTaken?: FirstRunPlan['pathTaken'];
  actions: Array<{ type: string; label?: string; field?: FieldKind; outcome: 'done' | 'blocked' | 'no_change' }>;
  evidenceUris: string[];
  screenSignature: string;
  reason?: string;
}

export interface FirstRunResult {
  state: FirstRunPlan['state'];
  stoppedReason: string;
  steps: FirstRunStepRecord[];
  environment: EnvironmentClassification;
  decision: GeneratedAccountDecision;
  policySource: string;
  generatedVariables: Array<{
    varName: string;
    field?: string;
    generator?: string;
    value: string | '<redacted>';
    secret: boolean;
    artifactUri?: string;
  }>;
  mapUpdates: AppMapPatch[];
  mapArtifactUri?: string;
  evidenceUris: string[];
  needsInput?: { kind: string; reason: string };
  pathTaken: FirstRunPlan['pathTaken'];
  nextRecommendedTool?: string;
  /** What came of submitting credentials in this run; absent when none were submitted, or a
   *  multi-step login is still half way. The same verdict is recorded as a note. */
  loginOutcome?: LoginOutcome;
  accountOutcome: 'created' | 'used_provided_credentials' | 'reached_verification' | 'pre_login_only' | 'refused_unsafe' | 'not_applicable';
}

export interface LoginOutcome {
  workflow: 'login' | 'create_account';
  outcome: 'pass' | 'blocked';
  /** The release gate fails on it unless it passed. */
  required: boolean;
  reason: string;
  category?: TestCategory;
  recommendedSetup?: string;
}

/** How long a submitted login may take to leave the form. */
export const LOGIN_WAIT_MS = 20_000;
const LOGIN_POLL_MS = 400;
/** The last look of the wait still gets this long to read the screen. */
const MIN_DUMP_MS = 3000;
/** Steps an until_gate / until_home run may act on. A login plus a long onboarding fits. */
const DEFAULT_MAX_STEPS = 30;
/** This many steps in a row that only show screens seen before: a carousel going round. */
const MAX_SEEN_AGAIN = 4;
/** An unknown screen gets another look: it may still be drawing. After a login the app often shows a
 *  splash first, so it gets a few. */
const SECOND_LOOK_MS = 2000;
const LOOKS_AFTER_LOGIN = 3;
/** A filled form may enable its button only after an async check. */
const ENABLE_WAIT_MS = 5000;
/** What one more step may take: a form with its login wait, or a tap. */
const FORM_STEP_MS = 35_000;
const TAP_STEP_MS = 8000;

const GATE_PURPOSES: ReadonlySet<ScreenPurpose> = new Set(['paywall', 'otp_or_email_verification', 'permissions_prompt']);
const TERMINAL_PURPOSES: ReadonlySet<ScreenPurpose> = new Set(['home', 'feature', 'settings']);

export interface Observation {
  elements: ReturnType<typeof parseSnapshot>['elements'];
  foreground: string;
  visibleText: string;
  screenSignature: string;
  screenshotUri?: string;
  /** Why no evidence screenshot was taken (sensitive session / secure field on screen). */
  screenshotWithheld?: string;
  appError: boolean;
  /** An iOS alert over the screen and its cancel button (null: no alert). */
  alert: ReturnType<typeof iosAlertCancel>;
  xml?: string;
  nodes?: RawNode[];
  /** The UI tree could not be read (an empty tree is not a failure). */
  dumpFailed?: boolean;
}

/** Pixels kept of each screen to tell pages with the same tree apart. */
const SAMPLE_W = 48;
const SAMPLE_H = 96;
function samePixels(a?: Uint8Array, b?: Uint8Array): boolean {
  if (!a || !b) return true;
  let changed = 0;
  for (let i = 0; i < a.length; i += 3) if ([0, 1, 2].some((c) => Math.abs(a[i + c] - b[i + c]) > 32)) changed++;
  return changed / (a.length / 3) <= 0.02;
}
/** Which screen this is. The signature leaves long sentences out, and two onboarding pages may
 *  differ only in one; clocks and percentages don't make a new screen. */
function screenKey(o: Observation): string {
  return `${o.screenSignature}|${o.visibleText.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '#:#').replace(/\d+(?:[.,]\d+)?\s?%/g, '#%')}`;
}

const LAUNCHER_RE = /launcher|trebuchet|springboard/i;
/** System permission dialogs run in their own package on top of the app. */
const PERMISSION_UI_RE = /permissioncontroller|packageinstaller/i;
const APP_ERROR_RE = /(redbox|render error|unhandled (js )?exception|com\.facebook\.react.*Exception|ReactNativeJS.*Error)/i;

/** Observe the current screen > elements + signature + a budget-aware evidence screenshot. Shared by
 *  the read-only plan tool and the executing runner. */
export async function observeScreen(
  sessions: SessionStore,
  session: Session,
  driver: Driver,
  opts: { screenshot?: boolean; dumpTimeoutMs?: number } = {},
): Promise<Observation> {
  const foreground = await driver.foregroundOwner().catch(() => 'unknown');
  let xml = '';
  let elements: Observation['elements'] = [];
  let alert: Observation['alert'] = null;
  let nodes: RawNode[] | undefined;
  let dumpFailed = false;
  try {
    xml = await driver.dumpXml(opts.dumpTimeoutMs ? { timeoutMs: opts.dumpTimeoutMs } : undefined);
    const parsed = parseSnapshot(xml);
    elements = parsed.elements;
    nodes = parsed.allNodes;
    alert = iosAlertCancel(parsed.allNodes);
  } catch {
    dumpFailed = true; /* visual-only / no tree */
  }
  let screenshotUri: string | undefined;
  // The tree just dumped decides (no extra device call); without one, the cached tree if fresh.
  const verdict = captureGuardSync(session, nodes);
  const screenshotWithheld = verdict.ok ? undefined : verdict.note;
  if (opts.screenshot !== false && verdict.ok && session.counters.screenshots < session.budget.maxScreenshots) {
    try {
      // capture-guard: guarded by captureGuardSync above
      const png = await driver.screenshot();
      screenshotUri = sessions.saveArtifact(session, 'screenshot', `firstrun-${Date.now()}.png`, png, 'image/png', 'first-run evidence');
      sessions.bump(session, 'screenshots');
    } catch {
      /* best-effort */
    }
  }
  const visibleText = elements
    .map((e) => `${e.text ?? ''} ${e.label ?? ''}`)
    .join(' ')
    .trim();
  const screenSignature = elements.length ? structuredSignature(elements, { foreground, keyboardShown: false }) : `visual:${foreground}`;
  return {
    elements,
    foreground,
    visibleText,
    screenSignature,
    screenshotUri,
    ...(screenshotWithheld ? { screenshotWithheld } : {}),
    appError: APP_ERROR_RE.test(xml),
    alert,
    xml,
    nodes,
    dumpFailed,
  };
}

/** Resolve policy + environment + the generated-account decision for a session (read-only). */
export function resolveFirstRunPolicy(
  session: Session,
  opts: { testDataPolicyPath?: string; allowGeneratedAccount?: boolean } = {},
): {
  policy: TestDataPolicy;
  policySource: string;
  environment: EnvironmentClassification;
  decision: GeneratedAccountDecision;
} {
  const { policy, source: policySource } = loadTestDataPolicy(session.root, opts.testDataPolicyPath);
  const environment = classifyEnvironment(gatherEnvironmentSignals(session));
  const decision = decideGeneratedAccount(policy, environment, opts.allowGeneratedAccount);
  return { policy, policySource, environment, decision };
}

/** Best-effort production/environment signals from the project config (cheap, side-effect free). */
function gatherEnvironmentSignals(session: Session): Parameters<typeof classifyEnvironment>[0] {
  const declaredEnvironment = session.fixtures.find((f) => f.environment)?.environment;
  const apiBaseUrls: string[] = [];
  let configText = '';
  for (const rel of ['app.json', 'app.config.json', 'eas.json', join('android', 'app', 'src', 'main', 'res', 'values', 'strings.xml')]) {
    const p = join(session.root, rel);
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, 'utf8');
      configText += `\n${raw}`;
      for (const m of raw.matchAll(/https?:\/\/[^\s"'<]+/g)) apiBaseUrls.push(m[0]);
    } catch {
      /* best-effort */
    }
  }
  return {
    appId: session.appId,
    apiBaseUrls: [...new Set(apiBaseUrls)].slice(0, 12),
    hasDisposableState: hasDisposableState(session),
    declaredEnvironment,
    configText: configText.slice(0, 4000),
  };
}

export async function runFirstRun(
  sessions: SessionStore,
  session: Session,
  driver: Driver,
  opts: FirstRunOptions,
  ctx: FirstRunCtx = {},
): Promise<FirstRunResult> {
  const { policy, policySource, environment, decision } = resolveFirstRunPolicy(session, opts);
  const platform = driver.kind === 'wda' || driver.kind === 'simulator' ? 'ios' : 'android';

  const maxSteps = opts.maxSteps ?? (opts.mode === 'one_step' ? 1 : DEFAULT_MAX_STEPS);
  const startedAt = Date.now();
  const deadline = startedAt + (opts.maxDurationMs ?? 4 * 60_000);
  const progress = (t: string) => ctx.onProgress?.(t);
  const signal = ctx.signal ?? currentSignal();

  const notesBefore = session.notes.length;
  const steps: FirstRunStepRecord[] = [];
  const mapUpdates: AppMapPatch[] = [];
  const evidenceUris: string[] = [];
  const genCache = new Map<string, string>();
  const generatedVariables: FirstRunResult['generatedVariables'] = [];
  let fromSignature: string | undefined;
  let lastKey: string | undefined;
  let lastShot: string | undefined;
  const seenScreens: Array<{ key: string; pixels?: Uint8Array }> = [];
  let seenAgain = 0;
  let sameSignatureCount = 0;
  let result: Partial<FirstRunResult> = {};
  let finalState: FirstRunPlan['state'] = 'blocked';
  let stoppedReason = 'first-run complete';
  let needsInput: FirstRunResult['needsInput'];
  let pathTaken: FirstRunPlan['pathTaken'] = 'none';
  let nextRecommendedTool: string | undefined;
  let createdAccount = false;
  let usedProvidedCreds = false;
  let reachedVerification = false;
  let refusedUnsafe = false;
  let alertCloses = 0;

  const observe = async (screenshot = true, dumpTimeoutMs?: number) => {
    throwIfCancelled(signal);
    const o = await observeScreen(sessions, session, driver, { screenshot, dumpTimeoutMs });
    throwIfCancelled(signal); // a cancelled dump reads as an empty screen
    return o;
  };
  const pictureChanged = (a?: string, b?: string): boolean => {
    const [x, y] = [a, b].map((u) => (u ? sessions.findArtifact(u)?.rec.path : undefined));
    if (!x || !y) return false;
    try {
      // More than a clock, a caret or a pressed state.
      const d = imageDiff(readFileSync(x), readFileSync(y));
      return d.comparable && d.ratio > 0.02;
    } catch {
      return false;
    }
  };
  const samplePixels = (uri?: string): Uint8Array | undefined => {
    const path = uri ? sessions.findArtifact(uri)?.rec.path : undefined;
    if (!path) return undefined;
    try {
      const img = decodePng(readFileSync(path));
      const out = new Uint8Array(SAMPLE_W * SAMPLE_H * 3);
      for (let y = 0, k = 0; y < SAMPLE_H; y++)
        for (let x = 0; x < SAMPLE_W; x++)
          for (let c = 0; c < 3; c++)
            out[k++] =
              img.data[(Math.floor((y * img.height) / SAMPLE_H) * img.width + Math.floor((x * img.width) / SAMPLE_W)) * img.channels + c];
      return out;
    } catch {
      return undefined;
    }
  };
  // Typed values (the email too, which is not a session secret) never reach a note, step or dump.
  const redactor = () => makeRedactor([...session.secrets, ...session.inputValues.values()]);
  const scrub = (t: string) => redactor()(t) ?? t;
  // Don't classify the RN splash / "Bundling 47%" screen. Bounded, best-effort (a
  // cancelled wait surfaces on the next observe).
  await waitForAppRender(driver, {
    visualOnly: session.mode === 'visual-fallback' || driver.kind === 'simulator',
    timeoutMs: 20_000,
  }).catch(() => undefined);

  const recordGenerated = (varName: string, field: FieldKind, value: string, secret: boolean, generator?: string) => {
    if (generatedVariables.some((g) => g.varName === varName)) return;
    session.inputValues.set(varName, value);
    if (secret) session.secrets.add(value);
    const rec = { at: Date.now(), fixture: 'first_run', field, varName, generator: generator ?? 'first_run', value, secret };
    session.generatedValues.push(rec);
    let artifactUri: string | undefined;
    if (policy.recordGeneratedValues && !secret) {
      artifactUri = sessions.saveArtifact(
        session,
        'generated_data',
        `generated-${varName.toLowerCase()}-${Date.now()}.json`,
        JSON.stringify({ schema: 'swipium.generated_value.v1', field, varName, generator, value, secret }, null, 2),
        'application/json',
        `generated first-run value ${field}`,
      );
    }
    sessions.persist(session);
    generatedVariables.push({ varName, field, generator, value: secret ? '<redacted>' : value, secret, artifactUri });
  };

  /** Resolve the raw value for a planned type action (secrets never live in the plan object). */
  const resolveTypeValue = (action: PlannedAction): string | undefined => {
    const v = action.value;
    if (!v) return undefined;
    if (v.source === 'secure_input') return session.inputValues.get(v.varName);
    if (v.source === 'fixture') {
      const r = resolveFixtureValue(session, action.label, action.locator?.value, { role: action.field });
      return r?.value;
    }
    // generator: generate once and cache it so confirm-password matches password.
    if (genCache.has(v.varName)) return genCache.get(v.varName);
    const gen = generateFieldValue(action.field ?? 'generic', policy, { timestamp: opts.timestamp, index: genCache.size });
    if (!gen) return undefined;
    genCache.set(v.varName, gen.value);
    recordGenerated(v.varName, action.field ?? 'generic', gen.value, gen.secret, gen.generator);
    return gen.value;
  };

  const executeAction = async (action: PlannedAction, screen: string): Promise<'done' | 'blocked' | 'no_change'> => {
    // `screen` is the foreground owner the action was planned on. qa_report counts a recorded
    // action as evidence only when the app under test was in front.
    const appForeground = isForegroundOf(screen, session.appId) ? { appForeground: true } : {};
    const cx = Math.round((action.bounds?.[0] ?? 0) + ((action.bounds?.[2] ?? 0) - (action.bounds?.[0] ?? 0)) / 2);
    const cy = Math.round((action.bounds?.[1] ?? 0) + ((action.bounds?.[3] ?? 0) - (action.bounds?.[1] ?? 0)) / 2);
    if (action.type === 'type') {
      const raw = resolveTypeValue(action);
      if (raw == null) return 'blocked';
      try {
        await driver.tapXY(cx, cy);
        // Whatever the field holds (a remembered email, an earlier attempt) goes first. A backend
        // that can't clear still types: the field is normally empty.
        await driver.clearFocusedText(Math.max(40, action.label?.length ?? 0)).catch((e: unknown) => {
          if (isAbortError(e, signal)) throw e;
        });
        await driver.inputText(raw);
      } catch (e) {
        if (isAbortError(e, signal)) throw new CancelledError();
        return 'blocked';
      }
      sessions.bump(session, 'actions');
      if (action.value && action.locator && action.locator.strategy && action.locator.strategy !== 'coordinate') {
        sessions.addRecordedAction(session, {
          at: Date.now(),
          action: 'type',
          selector: action.locator.value,
          selectorKind: selectorKind(action.locator.strategy),
          text: `\${${action.value.varName}}`,
          secret: action.value.secret,
          exportability: action.value.secret ? 'needs-human-data' : 'semantic',
          screen,
          ...appForeground,
        } as RecordedAction);
      }
      return 'done';
    }
    // tap / skip
    try {
      await driver.tapXY(cx, cy);
    } catch (e) {
      if (isAbortError(e, signal)) throw new CancelledError();
      return 'blocked';
    }
    sessions.bump(session, 'actions');
    if (action.locator && action.locator.strategy && action.locator.strategy !== 'coordinate') {
      sessions.addRecordedAction(session, {
        at: Date.now(),
        action: 'tap',
        selector: action.locator.value,
        selectorKind: selectorKind(action.locator.strategy),
        exportability: 'semantic',
        screen,
        ...appForeground,
      } as RecordedAction);
    }
    return 'done';
  };

  // ---- The verdict: one note at the end, not one per screen. ----
  interface Ending {
    outcome: 'pass' | 'blocked' | 'skipped';
    required?: boolean;
    category?: TestCategory;
    recommendedSetup?: string;
  }
  let ending: Ending | undefined;
  let last: Observation | undefined;
  let lastPurpose: { purpose: ScreenPurpose; confidence: number } | undefined;
  let firstStep: number | undefined;
  let lastStep: number | undefined;
  let acted = false;
  let submission: AuthSubmission | undefined; // the last credentials sent
  const sent: AuthSubmission[] = []; // every form sent in this run
  let pending = false; // ... and we have not seen the app leave that form yet
  let loginOutcome: LoginOutcome | undefined;
  let extraLooks = 0;
  let ackedText: string | undefined; // the last message closed with its only button
  let gone = false; // the last look found the app closed

  const addStep = (action: string, target: string, result: StepResult, startedAt: number, obs: Observation) => {
    const st = sessions.addStep(session, {
      source: 'first_run',
      action,
      target: scrub(target),
      result,
      durationMs: Date.now() - startedAt,
      group: 'first_run',
      ...(obs.screenshotUri ? { screenshotUri: obs.screenshotUri } : {}),
      ...(obs.screenshotWithheld ? { screenshotSkipped: obs.screenshotWithheld } : {}),
    });
    firstStep ??= st.i;
    lastStep = st.i;
    return st.i;
  };

  const stop = (state: FirstRunPlan['state'], reason: string, end?: Ending) => {
    finalState = state;
    stoppedReason = scrub(reason);
    ending = end;
  };

  const workflowOf = (sub: AuthSubmission): LoginOutcome['workflow'] => (sub.intent === 'login' ? 'login' : 'create_account');
  const formName = (sub: AuthSubmission) => (sub.intent === 'login' ? 'login' : 'sign-up');
  const loginBlocked = (sub: AuthSubmission, required: boolean, reason: string, recommendedSetup: string, category?: TestCategory) => {
    loginOutcome = {
      workflow: workflowOf(sub),
      outcome: 'blocked',
      required,
      reason: scrub(reason),
      ...(category || !required ? { category: category ?? ('missing_test_data' as const) } : {}),
      recommendedSetup,
    };
    stop('blocked', reason, { outcome: 'blocked', required, category: loginOutcome.category, recommendedSetup });
  };
  const rejectedSetup = 'Check that SWIPIUM_TEST_EMAIL / SWIPIUM_TEST_PASSWORD are a valid account of this environment, then re-run.';
  // A refusal is recognised by its English words only, so a stuck login may be one Swipium can't read.
  const maybeRejected = (sub: AuthSubmission) =>
    sub.intent === 'login'
      ? '; the app may have rejected the test credentials with a message Swipium does not recognise (it only knows English ones)'
      : '';
  const unreadableReason = (sub: AuthSubmission) =>
    `could not read the screen after submitting the ${formName(sub)} form, so whether it worked is not known`;
  const unreadableSetup = () =>
    'This says nothing about the app yet: look at the device or the screenshot. ' +
    (platform === 'ios'
      ? 'Check that WebDriverAgent still answers (qa_wda), then re-run.'
      : 'A screen that never stops moving (a spinner, a looping animation) stops uiautomator from reading it: set SWIPIUM_ANDROID_DUMPER=agent in the server env, which reads such screens, then re-run.');
  const stuckSetup = (sub: AuthSubmission) =>
    `Submit the ${formName(sub)} form by hand with the same data: if it works, check the network and backend of this device; if not, fix the form.`;

  /** The app went away: the launcher is in front, or its process is gone. */
  const appGone = async (o: Observation): Promise<boolean> => {
    if (!session.appId || !o.foreground || o.foreground === 'unknown' || isForegroundOf(o.foreground, session.appId)) return false;
    if (LAUNCHER_RE.test(o.foreground)) return true;
    // WDA's isRunning means "in front", so it says nothing more here (a sign-in sheet, Settings).
    if (driver.kind === 'wda') return false;
    return !(await driver.isRunning(session.appId).catch(() => true));
  };
  const otherAppInFront = (o: Observation) =>
    !!session.appId &&
    !!o.foreground &&
    o.foreground !== 'unknown' &&
    !isForegroundOf(o.foreground, session.appId) &&
    !PERMISSION_UI_RE.test(o.foreground);

  const movedAway = (o: Observation) => !!submission && otherAppInFront(o) && movedToAnotherApp(o, submission);

  /** After a submit: poll until the app leaves the form and stops loading. A healthy app returns on
   *  the first good look; a dead button or an endless spinner takes the whole wait. */
  const waitToLeave = async (sub: AuthSubmission) => {
    const until = Math.min(sub.at + LOGIN_WAIT_MS, deadline);
    let rejected = 0;
    let away = 0;
    while (Date.now() < until) {
      await sleepOrCancel(LOGIN_POLL_MS, signal);
      const o = await observe(false, Math.max(MIN_DUMP_MS, until - Date.now()));
      if (o.alert) return;
      if (await appGone(o)) {
        if (++away >= 2) return;
        continue;
      }
      if (movedAway(o)) return;
      // An endless spinner and a slow device look the same from here: both get the whole wait.
      if (o.dumpFailed) continue;
      const refused = showsRejection(o.visibleText, sub);
      if (refused) sub.rejected = true;
      if (stillOnForm(o, sub)) {
        if (refused && ++rejected >= 2) return;
        continue;
      }
      if (isLoadingScreen(o)) continue;
      return;
    }
  };

  /** Fill the form, then press its submit button ONCE. Fields and button are looked up again after
   *  each step: the keyboard and validation messages move them. */
  const fillAndSubmit = async (
    actions: PlannedAction[],
    intent: AuthIntent,
    obs: Observation,
    rec: FirstRunStepRecord,
  ): Promise<'submitted' | 'no_submit' | 'disabled' | 'not_typed' | 'left' | 'unconfirmed'> => {
    let screen: Observation = obs;
    const fields = requiredInputsFor(obs.elements);
    const look = async () => {
      await settle(driver, { timeoutMs: 4000 }).catch((e: unknown) => {
        if (isAbortError(e, signal)) throw new CancelledError();
      });
      const o = await observe(false);
      if (!o.dumpFailed) screen = o;
    };
    // The form went away while it was being filled (it submits itself): judged like a submit.
    const leftByItself = async () => {
      if (rec.actions.some((x) => x.type === 'type')) {
        submission = captureSubmission(obs, intent);
        sent.push(submission);
        pending = true;
        await waitToLeave(submission);
      }
      return 'left' as const;
    };
    for (const action of actions) {
      if (action.type !== 'type') continue;
      throwIfCancelled(signal);
      const idx = fields.findIndex((f) => f.ref === action.targetRef);
      const now = requiredInputsFor(screen.elements);
      if (!now.length) return leftByItself();
      const id = action.locator?.strategy === 'id' ? action.locator.value : undefined;
      const found =
        (id ? now.find((f) => f.locator?.strategy === 'id' && f.locator.value === id) : undefined) ??
        (now.length === fields.length && now[idx]?.secure === fields[idx]?.secure ? now[idx] : undefined) ??
        // The form changed under us: the same kind of field, if there is only one.
        (now.filter((f) => f.field === action.field).length === 1 ? now.find((f) => f.field === action.field) : undefined);
      // Never type where the field used to be: a password could land in a plain one.
      if (!found) return 'not_typed';
      const t0 = Date.now();
      const outcome = await executeAction({ ...action, bounds: found.bounds }, obs.foreground);
      addStep('type', `fill the ${(action.field ?? 'text').replace(/_/g, ' ')} field`, outcome === 'done' ? 'ok' : 'failed', t0, obs);
      rec.actions.push({ type: action.type, label: scrub(action.label ?? ''), field: action.field, outcome });
      if (outcome !== 'done') return 'not_typed';
      if (action.field === 'password') sessions.markAuth(session, { loginPerformed: true, loginPerformedAt: Date.now() });
      await look();
    }
    // With the keyboard up the first tap may only close it, or land on a key.
    const hid = driver.hideKeyboard ? await driver.hideKeyboard().catch(() => false) : false;
    if (hid) await look();
    else if (await driver.imeShown().catch(() => false)) {
      // The backend could not close it: tap a plain label above the form, as a person would.
      const top = Math.min(...requiredInputsFor(screen.elements).map((f) => f.bounds?.[1] ?? 0));
      const title = screen.elements.find((e) => !e.clickable && e.bounds && e.bounds[3] <= top && (e.text || e.label));
      if (title?.bounds) {
        await driver
          .tapXY(Math.round((title.bounds[0] + title.bounds[2]) / 2), Math.round((title.bounds[1] + title.bounds[3]) / 2))
          .catch(() => undefined);
        await look();
      }
    }
    if (!requiredInputsFor(screen.elements).length) return leftByItself();
    const enableBy = Math.min(Date.now() + ENABLE_WAIT_MS, deadline);
    while (disabledSubmit(screen, intent) && Date.now() < enableBy) {
      await sleepOrCancel(LOGIN_POLL_MS, signal);
      const o = await observe(false);
      if (!o.dumpFailed) screen = o;
    }
    if (!requiredInputsFor(screen.elements).length) return leftByItself();
    const greyed = disabledSubmit(screen, intent);
    if (greyed && !greyed.clickable) return 'disabled';
    const button = findSubmit(screen.elements, intent);
    if (!button) return 'no_submit';
    throwIfCancelled(signal);
    const label = button.label ?? button.text;
    submission = captureSubmission(screen, intent);
    const t0 = Date.now();
    const outcome = await executeAction(
      {
        type: 'tap',
        targetRef: button.ref,
        label,
        locator: { strategy: button.id ? 'id' : button.label ? 'accessibility' : 'text', value: button.id ?? label },
        bounds: button.bounds,
        reason: `submit the ${intent === 'create_account' ? 'account-creation' : 'login'} form`,
        risk: 'safe',
      },
      obs.foreground,
    );
    rec.actions.push({ type: 'tap', label: scrub(label ?? ''), outcome });
    if (outcome !== 'done') {
      // The tap may have landed before the device stopped answering.
      addStep('tap', `submit with "${label ?? 'the form button'}"`, 'failed', t0, obs);
      return 'unconfirmed';
    }
    sent.push(submission);
    pending = true;
    const passwordFrom = actions.find((x) => x.field === 'password')?.value?.source;
    if (passwordFrom === 'generator') createdAccount = true;
    else if (passwordFrom) usedProvidedCreds = true;
    submission.at = Date.now();
    const stepNo = addStep('tap', `submit with "${label ?? 'the form button'}"`, 'ok', t0, obs);
    progress(`first-run: ${formName(submission)} form submitted, waiting for the app to move on`);
    await waitToLeave(submission);
    await settle(driver, { timeoutMs: 1500 }).catch((e: unknown) => {
      if (isAbortError(e, signal)) throw new CancelledError();
    });
    submitStep = stepNo;
    return 'submitted';
  };
  let submitStep: number | undefined;

  /** The first full look after a submit. True: the run ends here (the verdict is set). */
  const judgeSubmit = (o: Observation, sub: AuthSubmission): boolean => {
    const waited = Math.max(1, Math.round((Date.now() - sub.at) / 1000));
    const stuck = stillOnForm(o, sub);
    if (showsRejection(o.visibleText, sub)) sub.rejected = true;
    const onDialog = !stuck && sub.rejected && showsRejection(o.visibleText, sub);
    if (stuck && submitStep !== undefined) sessions.updateStep(session, submitStep, { result: 'no_change' });
    if ((stuck && sub.rejected) || onDialog) {
      loginBlocked(sub, false, `the app rejected the ${formName(sub)} data`, rejectedSetup);
      return true;
    }
    if (stuck) {
      const how = hasBusyIndicator(o) ? ' and a loading indicator is still showing' : '';
      loginBlocked(
        sub,
        true,
        `still on the ${formName(sub)} screen ${waited} s after submitting it once${how}${maybeRejected(sub)}`,
        stuckSetup(sub),
      );
      return true;
    }
    if (o.dumpFailed || (isUnreadableCanvas(o) && sub.inCanvas)) {
      if (sub.rejected) loginBlocked(sub, false, `the app rejected the ${formName(sub)} data`, rejectedSetup);
      else loginBlocked(sub, true, unreadableReason(sub), unreadableSetup(), 'mcp_limitation');
      return true;
    }
    if (isUnreadableCanvas(o)) {
      pending = false; // a web view without a readable tree: judged by judgeLanding
      return false;
    }
    if (isLoadingScreen(o)) {
      const how = hasBusyIndicator(o) || !o.elements.length ? 'is still loading' : 'shows nothing to act on';
      loginBlocked(sub, true, `the app ${how} ${waited} s after the ${formName(sub)} form was submitted`, stuckSetup(sub));
      return true;
    }
    if (isFailureMessage(o, sub)) {
      loginBlocked(sub, true, `the app showed an error after the ${formName(sub)} was submitted${maybeRejected(sub)}`, stuckSetup(sub));
      return true;
    }
    pending = false;
    return false;
  };

  /** Where a submit that did leave its form ended up. */
  const judgeLanding = (sub: AuthSubmission, o: Observation, purpose: ScreenPurpose): LoginOutcome | undefined => {
    const base = { workflow: workflowOf(sub) };
    const blocked = (required: boolean, reason: string, recommendedSetup: string): LoginOutcome => ({
      ...base,
      outcome: 'blocked',
      required,
      reason,
      ...(required ? {} : { category: 'missing_test_data' as const }),
      recommendedSetup,
    });
    if (gone) return blocked(true, `the app was no longer running in front after the ${formName(sub)}`, stuckSetup(sub));
    // A browser tab for single sign-on, a system screen: not the app's failure, not a login either.
    if (otherAppInFront(o))
      return blocked(
        false,
        `another app was in front after the ${formName(sub)}`,
        'Finish the sign-in by hand, or use an account that signs in inside the app.',
      );
    if (asksForAnotherSecret(o, sub))
      return blocked(
        false,
        `the app asked for a PIN or passcode after the ${formName(sub)}`,
        'Use an account without a PIN step, or enter it by hand and continue from there.',
      );
    if (purpose === 'otp_or_email_verification')
      return blocked(
        false,
        `the app asked for a one-time code after the ${formName(sub)}`,
        'Use an account without a verification step, or provide the code.',
      );
    if (o.dumpFailed || (isUnreadableCanvas(o) && sub.inCanvas))
      return {
        ...base,
        outcome: 'blocked',
        required: true,
        category: 'mcp_limitation',
        reason: unreadableReason(sub),
        recommendedSetup: unreadableSetup(),
      };
    // The same message is back after its button was pressed: that button does nothing.
    if (messageAck(o) && ackedText === o.visibleText)
      return blocked(true, `a message stays over the app after the ${formName(sub)}, and its button does not close it`, stuckSetup(sub));
    if (isUnreadableCanvas(o) || messageAck(o))
      return {
        ...base,
        outcome: 'blocked',
        required: false,
        reason: messageAck(o)
          ? `a message covers the app after the ${formName(sub)}`
          : `the screen after the ${formName(sub)} could not be read`,
        recommendedSetup: messageAck(o)
          ? 'Read the message on the screenshot, close it, then re-run.'
          : 'Look at the screenshot: the UI tree has nothing to check there. Then check the device connection and re-run.',
      };
    if (purpose === 'error' || (purpose === 'unknown' && showsFailure(o.visibleText, sub)))
      return blocked(true, `the app showed an error after the ${formName(sub)} was submitted`, stuckSetup(sub));
    // The app let us in and then failed: neither a pass nor a login that is known to be dead.
    if (offersRetry(o, sub))
      return {
        ...base,
        outcome: 'blocked',
        required: false,
        reason: `the app left the ${formName(sub)} but shows an error with a retry button`,
        recommendedSetup: 'Check the network and backend of this device, then re-run.',
      };
    if (AUTH_PURPOSES_RUNTIME.has(purpose) || purpose === 'credential_setup') {
      if (!sub.secure) return undefined; // half way: the email went through, the password didn't yet
      if (sub.intent === 'create_account')
        return AUTH_PURPOSES_RUNTIME.has(purpose)
          ? { ...base, outcome: 'pass', required: false, reason: 'the sign-up form was accepted' }
          : undefined;
      if (purpose !== 'credential_setup' && isSignInAgain(o, sent))
        return blocked(true, `back on a sign-in screen after submitting the login${maybeRejected(sub)}`, stuckSetup(sub));
    }
    return {
      ...base,
      outcome: 'pass',
      required: false,
      reason: `left the ${formName(sub)} screen after submitting it once (now: ${purpose.replace(/_/g, ' ')})`,
    };
  };

  /** A crash, ANR or error screen met on the way is a finding, not just a blocked run. */
  const recordHealth = async (o: Observation) => {
    const health = await checkHealth(driver, session.appId, o.xml || undefined, { nodes: o.nodes });
    throwIfCancelled(signal);
    await recordHealthFindings(sessions, session, health.findings, driver, undefined, o.nodes);
  };
  const isDisabled = (o: Observation, action: PlannedAction) =>
    (o.nodes ?? []).some((n) => !n.enabled && !!action.bounds && n.bounds.every((v, k) => v === action.bounds![k]));

  const loop = async () => {
    for (let i = 0; ; i++) {
      const obs = await observe();
      last = obs;
      // An alert covers the screen ("Sign in to your Apple Account" with Close /
      // Settings). Close it with its cancel button and look again; never classify or act on the screen
      // behind it (that sign-up screen was reported as "home").
      if (obs.alert) {
        if (submission && pending && showsRejection(`${obs.alert.title} ${obs.visibleText}`, submission)) submission.rejected = true;
        if (obs.alert.cancel && alertCloses < 3) {
          alertCloses++;
          progress(`first-run: closing the alert "${obs.alert.title}" with "${obs.alert.cancel.label}"`);
          sessions.addWorkaround(
            session,
            `first run closed the alert "${obs.alert.title}" with "${obs.alert.cancel.label}"${permissionDeniedNote(obs.alert.cancel.label)}`,
          );
          await driver.tapXY(obs.alert.cancel.x, obs.alert.cancel.y).catch(() => {});
          sessions.bump(session, 'actions');
          await settle(driver, { timeoutMs: 4000 }).catch(() => {});
          // "Save Password?" can come up while the login is still on its way: keep waiting for it.
          if (submission && pending) await waitToLeave(submission);
          i--; // closing an alert is not a first-run step (bounded by alertCloses)
          continue;
        }
        if (obs.screenshotUri) evidenceUris.push(obs.screenshotUri);
        lastPurpose = undefined;
        stop(
          'blocked',
          obs.alert.cancel
            ? `the alert "${obs.alert.title}" kept coming back after ${alertCloses} closes`
            : `an alert ("${obs.alert.title}") covers the app and has no cancel / close button`,
          { outcome: 'blocked' },
        );
        return;
      }
      const staticCandidates = opts.appMap
        ? staticCandidatesForObservation(opts.appMap, { foreground: obs.foreground, visibleText: obs.visibleText })
        : undefined;
      const plan = planFirstRun(
        {
          ...obs,
          screenSignature: obs.screenSignature,
          appError: obs.appError,
          staticCandidates,
          authState: session.auth.loginScreenSeen ? 'auth_required' : undefined,
        },
        session,
        {
          policy,
          decision,
          timestamp: opts.timestamp,
          fromSignature,
        },
      );
      const purpose = plan.classification.purpose;
      lastPurpose = plan.classification;
      mapUpdates.push(...plan.mapUpdates);
      if (obs.screenshotUri) evidenceUris.push(obs.screenshotUri);
      progress(`first-run: ${purpose} > ${plan.state}`);
      if (AUTH_PURPOSES_RUNTIME.has(purpose)) sessions.markAuth(session, { loginScreenSeen: true, loginScreenSeenAt: Date.now() });

      const stepRec: FirstRunStepRecord = {
        index: i,
        purpose,
        confidence: plan.classification.confidence,
        state: plan.state,
        pathTaken: plan.pathTaken,
        actions: [],
        evidenceUris: obs.screenshotUri ? [obs.screenshotUri] : [],
        screenSignature: obs.screenSignature,
        reason: plan.reason ? scrub(plan.reason) : undefined,
      };

      // The launcher (or another app) can read as a "home": the app under test has to be in front.
      gone = await appGone(obs);
      if ((gone && (acted || plan.state === 'completed')) || (plan.state === 'completed' && otherAppInFront(obs))) {
        steps.push(stepRec);
        if (gone) await recordHealth(obs);
        pending = false;
        stop('blocked', `the app is not in front any more (${obs.foreground})`, {
          outcome: 'blocked',
          required: gone && acted,
        });
        return;
      }
      if (submission && movedAway(obs)) {
        // Judged by judgeLanding: another app took over, so neither a pass nor a dead login.
        steps.push({ ...stepRec, state: 'blocked' });
        pending = false;
        stop('blocked', `another app is in front (${obs.foreground})`, { outcome: 'blocked' });
        return;
      }
      // A message with a single "OK" after the submit: close it, as with an iOS alert, to see whether
      // the app is still on the form.
      const ack = submission && !submission.rejected && !showsRejection(obs.visibleText, submission) ? messageAck(obs) : undefined;
      if (submission && ack?.bounds && opts.mode !== 'one_step' && alertCloses < 3) {
        alertCloses++;
        ackedText = obs.visibleText;
        const b = ack.bounds;
        sessions.addWorkaround(
          session,
          `first run closed a message with "${scrub(ack.text ?? ack.label ?? 'OK')}" after the ${formName(submission)}`,
        );
        await driver.tapXY(Math.round((b[0] + b[2]) / 2), Math.round((b[1] + b[3]) / 2)).catch(() => {});
        sessions.bump(session, 'actions');
        await settle(driver, { timeoutMs: 4000 }).catch(() => {});
        if (pending) await waitToLeave(submission);
        i--; // bounded by alertCloses
        continue;
      }
      if (submission && pending && judgeSubmit(obs, submission)) {
        steps.push({ ...stepRec, state: 'blocked', reason: stoppedReason });
        return;
      }
      // Login credentials go in once. A sign-in form that asks for them again is a login that failed.
      if (
        submission?.secure &&
        submission.intent === 'login' &&
        AUTH_PURPOSES_RUNTIME.has(purpose) &&
        requiredInputsFor(obs.elements).some((f) => f.field === 'password')
      ) {
        steps.push({ ...stepRec, state: 'blocked' });
        if (asksForAnotherSecret(obs, submission))
          stop('blocked', 'the app asks for a PIN or passcode Swipium has no value for', {
            outcome: 'blocked',
            category: 'missing_test_data',
          });
        else if (submission.rejected) loginBlocked(submission, false, 'the app rejected the login data', rejectedSetup);
        else
          loginBlocked(
            submission,
            true,
            `back on the login screen after submitting it once${maybeRejected(submission)}`,
            stuckSetup(submission),
          );
        return;
      }

      // The login went in: nothing else that looks like a sign-in form is filled or followed.
      if (submission?.secure && submission.intent === 'login' && AUTH_PURPOSES_RUNTIME.has(purpose)) {
        steps.push({ ...stepRec, state: 'blocked' });
        if (isSignInAgain(obs, sent))
          loginBlocked(
            submission,
            true,
            `back on a sign-in screen after submitting the login${maybeRejected(submission)}`,
            stuckSetup(submission),
          );
        else
          stop('blocked', 'a screen with sign-in words or an email field came after the login; nothing was typed there', {
            outcome: 'blocked',
          });
        return;
      }

      pathTaken = plan.pathTaken ?? pathTaken;
      nextRecommendedTool = plan.nextRecommendedTool;

      // Terminal / pause states.
      if (plan.state === 'completed') {
        steps.push(stepRec);
        if (plan.pathTaken === 'login' && !createdAccount && hasProvidedCredsNow(session)) usedProvidedCreds = true;
        stop('completed', plan.reason ?? 'reached home/feature', { outcome: 'pass' });
        return;
      }
      if (plan.state === 'needs_input') {
        steps.push(stepRec);
        needsInput = plan.needsInput && { ...plan.needsInput, reason: scrub(plan.needsInput.reason) };
        stop('needs_input', plan.reason ?? 'needs input', {
          outcome: 'blocked',
          category: 'missing_test_data',
          ...(plan.needsInput?.kind === 'credentials'
            ? { recommendedSetup: 'Set SWIPIUM_TEST_EMAIL / SWIPIUM_TEST_PASSWORD in the server env (or answer the credentials question).' }
            : {}),
        });
        if (purpose === 'otp_or_email_verification') reachedVerification = true;
        return;
      }
      if (plan.state === 'unsafe') {
        steps.push(stepRec);
        needsInput = plan.needsInput;
        refusedUnsafe = true;
        stop('unsafe', plan.reason ?? 'unsafe', { outcome: 'skipped', category: 'destructive_refused' });
        return;
      }
      if (plan.state === 'blocked') {
        if (purpose === 'error' && acted) await recordHealth(obs);
        if (purpose === 'unknown' && acted && !movedAway(obs) && extraLooks < (submission ? LOOKS_AFTER_LOGIN : 1)) {
          extraLooks++;
          await sleepOrCancel(SECOND_LOOK_MS, signal);
          i--;
          continue;
        }
        steps.push(stepRec);
        stop('blocked', plan.reason ?? plan.stopConditions[0] ?? 'blocked', { outcome: 'blocked' });
        return;
      }

      // state === 'ready': there is something to do. The caps apply here, after the look, so a run
      // that got there with its last step still counts.
      extraLooks = 0;
      const budgetStop = sessions.budgetStop(session);
      const cap = i >= maxSteps ? `step budget reached (${maxSteps})` : Date.now() >= deadline ? 'time budget reached' : undefined;
      if (cap || budgetStop) {
        steps.push(stepRec);
        // The session budget is the caller's limit, not the app's: not covered, but not a failure.
        // It doesn't clear an earlier run that did find one either.
        const openBefore = latestAttempts(session.notes).some((n) => n.workflow === 'first_run' && isRequiredNotPassed(n));
        stop('blocked', cap ?? `session budget: ${budgetStop}`, { outcome: 'blocked', required: !!cap || openBefore });
        return;
      }

      // Progress detection: did the last actions change the screen?
      // Pages that only change a picture have the same tree: then the pixels decide.
      const key = screenKey(obs);
      sameSignatureCount = lastKey === key && !pictureChanged(lastShot, obs.screenshotUri) ? sameSignatureCount + 1 : 0;
      lastKey = key;
      const pixels = samplePixels(obs.screenshotUri);
      const isNew = !seenScreens.some((x) => x.key === key && samePixels(x.pixels, pixels));
      if (isNew) seenScreens.push({ key, pixels });
      seenAgain = isNew ? 0 : seenAgain + 1;
      lastShot = obs.screenshotUri;
      fromSignature = obs.screenSignature;
      const goingRound = seenAgain >= MAX_SEEN_AGAIN;
      if (sameSignatureCount >= 3 || goingRound) {
        steps.push(stepRec);
        if (!goingRound && lastStep !== undefined) sessions.updateStep(session, lastStep, { result: 'no_change' });
        // "What's your name?" or "Pick your goals" with the button greyed out: it waits for an answer
        // Swipium doesn't have. That is missing data, not a dead control.
        if (requiredInputsFor(obs.elements).length || plan.actions.some((x) => isDisabled(obs, x))) {
          stop('blocked', 'the screen waits for an answer before it moves on', { outcome: 'blocked', category: 'missing_test_data' });
          return;
        }
        stop('blocked', goingRound ? 'the same screens keep coming back' : 'repeated no-change actions', {
          outcome: 'blocked',
          required: true,
          recommendedSetup: goingRound
            ? 'Tap through these screens by hand: if they never end, fix the control that should leave them, then re-run.'
            : 'Tap the same control by hand: if nothing happens, it is dead; fix it and re-run.',
        });
        return;
      }

      // Long runs are handed back between two screens. Not while a screen repeats (the verdict on it is
      // a few taps away), nor in the middle of a sign-up whose generated password only this run knows.
      const fillsForm = plan.actions.some((x) => x.type === 'type');
      const needMs = fillsForm ? FORM_STEP_MS : TAP_STEP_MS;
      if (opts.pauseAfterMs && acted && isNew && !(fillsForm && genCache.size) && Date.now() - startedAt + needMs > opts.pauseAfterMs) {
        steps.push(stepRec);
        nextRecommendedTool = 'qa_first_run';
        stop('ready', 'paused to keep this call short; not finished yet: call qa_first_run again with the same arguments to go on', {
          outcome: 'blocked',
          required: true,
          recommendedSetup: `Call qa_first_run { mode:"continue", until:"${opts.mode}" } again until it no longer returns state "ready".`,
        });
        return;
      }

      steps.push(stepRec);
      acted = true;
      if (plan.actions.some((x) => x.type === 'type')) {
        // "Choose a password" continues a sign-up, unless the user gave credentials to log in with.
        const signUp =
          plan.pathTaken === 'create_account' ||
          (plan.pathTaken === 'credential_setup' && (submission?.intent === 'create_account' || !hasProvidedCredentials(session)));
        const how = await fillAndSubmit(plan.actions, signUp ? 'create_account' : 'login', obs, stepRec);
        if (how === 'disabled') {
          const sub = captureSubmission(obs, signUp ? 'create_account' : 'login');
          loginBlocked(sub, true, `the ${formName(sub)} button stayed disabled with the form filled in`, stuckSetup(sub));
          return;
        }
        if (how === 'unconfirmed' && submission) {
          loginBlocked(
            submission,
            true,
            `the device did not confirm the tap on the ${formName(submission)} button, so whether it was sent is not known`,
            'Check the device connection, then re-run.',
            'mcp_limitation',
          );
          return;
        }
        if (how === 'no_submit' || how === 'not_typed') {
          stop('blocked', how === 'no_submit' ? 'the form was filled but no submit button was found' : 'the form could not be filled', {
            outcome: 'blocked',
          });
          return;
        }
      } else {
        for (const action of plan.actions) {
          throwIfCancelled(signal);
          const t0 = Date.now();
          const outcome = await executeAction(action, obs.foreground);
          stepRec.actions.push({ type: action.type, label: scrub(action.label ?? ''), field: action.field, outcome });
          addStep('tap', `tap "${action.label ?? action.reason}"`, outcome === 'done' ? 'ok' : 'failed', t0, obs);
          await settle(driver, { timeoutMs: 4000 }).catch((e: unknown) => {
            if (isAbortError(e, signal)) throw new CancelledError();
          });
        }
      }

      // Mode-based stop after acting. A submitted login is still judged: that is what was asked.
      if (opts.mode === 'one_step') {
        stop('ready', 'one step executed');
        if (!submission) return;
        const after = await observe();
        last = after;
        if (after.screenshotUri) evidenceUris.push(after.screenshotUri);
        const next = planFirstRun({ ...after, screenSignature: after.screenSignature, appError: after.appError }, session, {
          policy,
          decision,
        });
        lastPurpose = next.classification;
        gone = await appGone(after);
        if (gone) {
          await recordHealth(after);
          pending = false;
        } else if (after.alert || movedAway(after)) pending = false;
        else if (judgeSubmit(after, submission)) ending = undefined; // one step has no first_run result
        return;
      }
    }
  };

  // Every result comes with what was on screen: the screenshot, or (pixels withheld on a secure
  // field) the redacted UI tree and the reason.
  let evidence: Pick<TestNote, 'artifactUris' | 'checkpointSkipped'> | undefined;
  const evidenceOf = (o: Observation | undefined): Pick<TestNote, 'artifactUris' | 'checkpointSkipped'> => {
    if (evidence) return evidence;
    if (!o) return (evidence = {});
    if (o.screenshotUri) return (evidence = { artifactUris: [o.screenshotUri] });
    const checkpointSkipped = o.screenshotWithheld ?? 'no screenshot could be taken';
    if (!o.xml || session.sensitive) return (evidence = { checkpointSkipped });
    let uri: string;
    try {
      uri = sessions.saveArtifact(
        session,
        'dump',
        `firstrun-${Date.now()}.xml`,
        redactXmlText(o.xml, redactor()),
        'application/xml',
        `first-run UI tree (${checkpointSkipped})`,
      );
    } catch {
      return (evidence = { checkpointSkipped }); // the result matters more than its evidence
    }
    evidenceUris.push(uri);
    return (evidence = { artifactUris: [uri], checkpointSkipped });
  };
  const addResult = (note: Pick<TestNote, 'workflow' | 'outcome' | 'reason'> & Partial<TestNote>) =>
    sessions.addNote(session, {
      at: Date.now(),
      origin: 'first_run',
      ...note,
      method: last && !last.elements.length ? 'visual' : 'structured',
      ...evidenceOf(last),
      ...(firstStep !== undefined && lastStep !== undefined ? { stepRange: [firstStep, lastStep] as [number, number] } : {}),
    });
  const seen = () => (lastPurpose ? `${lastPurpose.purpose} (confidence ${lastPurpose.confidence}): ` : '');

  try {
    await loop();
    // The verdict on the credentials, unless the form never let go (already set) or an alert hides it.
    const sub = submission as AuthSubmission | undefined;
    if (sub && !loginOutcome && last) {
      if (last.alert) {
        const failed = !sub.rejected && showsFailure(`${last.alert.title} ${last.visibleText}`, sub);
        loginBlocked(
          sub,
          failed,
          `an alert ("${last.alert.title}") covers the app after the ${formName(sub)}`,
          sub.rejected ? rejectedSetup : stuckSetup(sub),
        );
      } else if (pending) loginBlocked(sub, true, `stopped while waiting for the ${formName(sub)}: ${stoppedReason}`, stuckSetup(sub));
      else loginOutcome = judgeLanding(sub, last, lastPurpose?.purpose ?? 'unknown');
    }
    if (ending)
      addResult({
        workflow: 'first_run',
        ...(ending as Ending),
        required: !!(ending as Ending).required,
        reason: `${seen()}${stoppedReason}`,
      });
    if (loginOutcome) addResult({ ...(loginOutcome as LoginOutcome) });
  } catch (e) {
    // Only a real cancellation: a transport that aborted its own request is a broken run.
    if (signal?.aborted || currentSignal()?.aborted) {
      // Cancelled work is not a verdict: no result note.
      stop('blocked', 'cancelled');
      loginOutcome = undefined;
    } else {
      // The run broke (device, transport). If credentials were already in, the login is unproven.
      const required = !!submission;
      stop('blocked', `first run stopped on an error: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      addResult({ workflow: 'first_run', outcome: 'blocked', required, reason: stoppedReason });
      if (submission && !session.notes.slice(notesBefore).some((n) => n.origin === 'first_run' && n.workflow === workflowOf(submission!)))
        addResult({
          workflow: workflowOf(submission),
          outcome: 'blocked',
          required,
          category: 'mcp_limitation',
          reason: `the run broke after the ${formName(submission)} was submitted, so whether it worked is not known`,
          recommendedSetup: 'Check the device connection, then re-run.',
        });
      throw e;
    }
  }

  // Persist the app-map patches as a forward-compatible artifact (the app map consumes these).
  let mapArtifactUri: string | undefined;
  if (mapUpdates.length) {
    try {
      mapArtifactUri = sessions.saveArtifact(
        session,
        'app_map',
        `first-run-map-${Date.now()}.json`,
        JSON.stringify({ schema: 'swipium.app_map_patch.v1', appId: session.appId ?? null, platform, patches: mapUpdates }, null, 2),
        'application/json',
        'first-run app-map classifications',
      );
      evidenceUris.push(mapArtifactUri);
    } catch {
      /* the verdict is already recorded */
    }
  }

  const accountOutcome: FirstRunResult['accountOutcome'] = refusedUnsafe
    ? 'refused_unsafe'
    : reachedVerification
      ? 'reached_verification'
      : createdAccount
        ? 'created'
        : usedProvidedCreds
          ? 'used_provided_credentials'
          : session.auth.loginScreenSeen
            ? 'pre_login_only'
            : 'not_applicable';

  result = {
    state: finalState,
    stoppedReason,
    steps,
    environment,
    decision,
    policySource,
    generatedVariables,
    mapUpdates,
    mapArtifactUri,
    evidenceUris,
    needsInput,
    pathTaken,
    nextRecommendedTool,
    ...(loginOutcome ? { loginOutcome } : {}),
    accountOutcome,
  };
  return result as FirstRunResult;
}

const AUTH_PURPOSES_RUNTIME: ReadonlySet<ScreenPurpose> = new Set(['login', 'create_account', 'login_or_create_account']);

function hasProvidedCredsNow(session: Session): boolean {
  return session.inputs.some((i) => /EMAIL|PASSWORD/.test(i.varName));
}

function selectorKind(strategy: string): RecordedAction['selectorKind'] {
  switch (strategy) {
    case 'accessibility':
      return 'accessibility_id';
    case 'id':
      return 'resource_id';
    case 'text':
      return 'text';
    default:
      return 'coords';
  }
}

// Re-exported for callers that want gate/terminal sets.
export { GATE_PURPOSES, TERMINAL_PURPOSES };
