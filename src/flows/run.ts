// Flow runner v2 (Flow System V2). Drives a parsed Flow step-by-step using core
// primitives + the driver directly, WITHOUT re-entering through the model. Fail-fast, never
// auto-retries. v2 adds: setup/teardown phases (teardown always runs), selector-bound
// inputText, visual steps (image match / diff / visual evidence), device-relative gestures,
// overlay/network/lifecycle/seed/note steps, and typed per-step failure codes. On failure it
// captures a screenshot + health so the result stands alone.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { boundsContain, isTextFieldClass, signature } from '../snapshot/parse.js';
import { composeLabelOf, fieldReadBack, typedReadBack } from '../core/readBack.js';
import { settle } from '../snapshot/settle.js';
import { guardKeyboard, isKeyboardKey } from '../core/keyboardGuard.js';
import {
  adoptSnapshot,
  freshSnapshot,
  noteScreenMutation,
  preActionFingerprint,
  SNAPSHOT_REUSE_MS,
  snapshotNow,
  snapshotView,
} from '../snapshot/fresh.js';
import { awaitIme, IME_HOP_FLOOR_MS } from '../core/ime.js';
import { checkHealth } from '../oracle/health.js';
import { recordHealthFindings } from '../oracle/record.js';
import { isAbortError, sleepOrCancel, throwIfCancelled } from '../lib/abortScope.js';
import { isForegroundOf, waitForForeground } from '../lib/launchWait.js';
import {
  boundsBucket,
  FLOW_TARGET_WAIT_MS,
  foldText,
  RESOLVE_POLL_MS,
  resolveTarget,
  resourceIdMatches,
  type Target,
} from '../core/target.js';
import { imageDiff, findTemplate } from '../lib/image.js';
import { captureCoordinateSpace, toDevicePoint } from '../lib/coordSpace.js';
import { executeSeed } from './seedExec.js';
import { withinRootOrNull } from './paths.js';
import {
  lookupFlowVar,
  missingVarMessage,
  resolveVars,
  SECRET_VAR_NAME,
  type Flow,
  type FlowProvenanceEntry,
  type FlowStep,
} from './schema.js';
// Shared with qa_act: flow replay keeps the default inset 0 so recorded flows
// reproduce their historical vectors byte-for-byte.
import { swipeVector } from '../lib/gestures.js';
import { configuredOcrCommand, findOcrRegion, runOcr } from '../visual/ocr.js';
import { isSecureNode, makeRedactor } from '../lib/redact.js';
import { classifyForeground, detectTreeOverlays, localResourceId } from '../snapshot/overlays.js';
import type { RawNode } from '../snapshot/parse.js';
import type { FailureCode } from '../oracle/failures.js';
import { isDeviceGoneError } from '../lib/deviceGone.js';
import type { Driver, NativeSelectorStrategy } from '../drivers/Driver.js';
import { TRANSPORT_FAILURE_CODES, type MutationRecord, type Session, type SessionStore } from '../session/store.js';
import { CaptureWithheldError, canCaptureScreenshot } from '../lib/captureGuard.js';
import { captureFailedStepEvidence, currentScreenTitle, STEP_CAPTURE_TIMEOUT_MS, TIMED_OUT, withTimeout } from '../lib/steps.js';

export interface FlowStepResult {
  index: number;
  phase: 'setup' | 'main' | 'teardown';
  kind: string;
  summary: string;
  ok: boolean;
  durationMs?: number;
  detail?: string;
  failureCode?: FailureCode;
  screenshotUri?: string;
  /** clearOverlay only: true = nothing dismissible was detected, so nothing was done (not a
   *  failure); false = an overlay was detected but could NOT be dismissed (e.g. iOS without a
   *  native alert API). The step does not claim success. */
  nothingCleared?: boolean;
}

export interface FlowRunResult {
  name: string;
  appId?: string;
  passed: boolean;
  failedAtStep?: number;
  reason?: string;
  failureCode?: FailureCode;
  steps: FlowStepResult[];
  nativeHealth?: string;
  appHealth?: string;
  durationMs: number;
  counters: Session['counters'];
  /** session.steps indexes [first, last] this run wrote (inclusive). */
  stepRange?: [number, number];
  /** The step that decided the verdict was a visual one (assertImage / assertOcrText / assertDiff). */
  visualStep?: boolean;
}

/** Step detail for a withheld capture (keeps the "sensitive mode" wording flow results always had). */
function withheldText(g: { reason: string; note: string }): string {
  return g.reason === 'sensitive' ? `sensitive mode: ${g.note}` : g.note;
}

const VISUAL_VERDICT_KINDS = new Set(['assertImage', 'assertOcrText', 'assertDiff']);

/** Timeline label for a flow step: describe(), except typed text never appears (secret or not). */
function stepTarget(step: FlowStep): string {
  if (step.kind === 'inputText') return `type into ${step.into ? `"${step.into}"` : 'focused field'}`;
  return describe(step);
}

function describe(step: FlowStep): string {
  switch (step.kind) {
    case 'tap':
      return `tap ${step.selector}`;
    case 'tapAt':
      return `tapAt ${step.x},${step.y}`;
    case 'tapImage':
      return `tapImage ${step.template}`;
    case 'tapOcrText':
      return `tapOcrText ${JSON.stringify(step.query)}`;
    case 'inputText':
      return `inputText${step.into ? ` into "${step.into}"` : ''} ${step.secret ? '«secret»' : JSON.stringify(step.value)}`;
    case 'assertVisible':
      return `assertVisible ${JSON.stringify(step.query)}`;
    case 'assertNotVisible':
      return `assertNotVisible ${JSON.stringify(step.query)}`;
    case 'assertImage':
      return `assertImage ${step.template}`;
    case 'assertOcrText':
      return `assertOcrText ${JSON.stringify(step.query)}`;
    case 'assertVisual':
      return `assertVisual ${JSON.stringify(step.description)}`;
    case 'assertDiff':
      return `assertDiff ${step.baseline}`;
    case 'swipe':
      return `swipe ${step.direction}${step.area ? `@${step.area}` : ''}`;
    case 'scrollTo':
      return `scrollTo ${JSON.stringify(step.query)}`;
    case 'press':
      return `press ${step.key}`;
    case 'openUrl':
      return `openUrl ${step.url}`;
    case 'wait':
      return step.ms != null ? `wait ${step.ms}ms` : `wait for ${JSON.stringify(step.query)}`;
    case 'waitForIdle':
      return 'waitForIdle';
    case 'waitForVisible':
      return `waitForVisible ${JSON.stringify(step.query)}`;
    case 'clearOverlay':
      return 'clearOverlay';
    case 'networkOffline':
      return 'networkOffline';
    case 'networkOnline':
      return 'networkOnline';
    case 'restartApp':
      return 'restartApp';
    case 'seed':
      return `seed ${step.fixture}`;
    case 'note':
      return `note(${step.outcome}) ${JSON.stringify(step.reason)}`;
    case 'screenshot':
      return 'screenshot';
    case 'prepareTarget':
      return 'prepareTarget';
  }
}

/** A fresh dump adopted as the session snapshot; `reuse` returns a just-settled one instead (for
 *  single-shot checks only: a polling loop must see new dumps). */
async function snapshot(session: Session, d: Driver, reuse = false) {
  const cached = reuse ? freshSnapshot(session, SNAPSHOT_REUSE_MS) : undefined;
  if (cached)
    return {
      ...snapshotView(cached),
      screen: [cached.allNodes[0]?.bounds[2] ?? 0, cached.allNodes[0]?.bounds[3] ?? 0] as [number, number],
    };
  return snapshotNow(session, d);
}
/** Text / desc / id substring match. The id is matched without its Android package prefix
 *  (`com.acme.checkout:id/pay` > `pay`): otherwise every node of com.acme.checkout "contains"
 *  "checkout" and an assertion on that word passes (or assertNotVisible fails) on every screen.
 *  iOS accessibility identifiers carry no prefix and are matched whole. */
export function visible(parsed: { allNodes: { text: string; desc: string; id: string }[] }, query: string): boolean {
  // Typographic quotes fold to ASCII, as in selector matching.
  const q = foldText(query);
  return parsed.allNodes.some(
    (n) =>
      (!!n.text && foldText(n.text).includes(q)) ||
      (!!n.desc && foldText(n.desc).includes(q)) ||
      // A query that is itself a full resource id (`com.acme:id/pay`) still matches it whole.
      (!!n.id && (q.includes(':id/') ? n.id.toLowerCase() : localResourceId(n.id).toLowerCase()).includes(q)),
  );
}

interface NativeSelector {
  using: NativeSelectorStrategy;
  value: string;
}

function nativeSelectorFor(selector: string): NativeSelector | null {
  const m = selector.match(/^(accessibility id|name|predicate string|class chain)\s*=\s*(.+)$/i);
  if (!m) return null;
  return { using: m[1].toLowerCase() as NativeSelectorStrategy, value: m[2] };
}

function resourceIdSelector(selector: string): string | null {
  return selector.match(/^id\s*=\s*(.+)$/i)?.[1] ?? null;
}

function provenanceForStep(flow: Flow, stepIndex: number, kind: string): FlowProvenanceEntry | undefined {
  const oneBased = stepIndex + 1;
  return (flow.provenance ?? []).find(
    (entry) =>
      entry.generatedStepIndex === oneBased &&
      (!entry.generatedKind || entry.generatedKind === kind || (kind === 'wait' && entry.generatedKind === 'waitForVisible')),
  );
}

function targetHintsFromProvenance(provenance?: FlowProvenanceEntry): Partial<Target> {
  if (!provenance) return {};
  return {
    packageName: provenance.resourceId?.includes(':id/')
      ? provenance.resourceId.slice(0, provenance.resourceId.indexOf(':id/'))
      : undefined,
    className: provenance.className ?? provenance.elementRole,
    textHint: provenance.text ?? provenance.accessibilityLabel,
    boundsHint: provenance.boundsBucket,
    screenSignature: provenance.originalScreenSignature,
  };
}

function targetForTapSelector(selector: string, provenance?: FlowProvenanceEntry): Target {
  const m = selector.match(/^id\s*=\s*(.+)$/i);
  if (m) return { id: m[1], ...targetHintsFromProvenance(provenance) };
  const native = nativeSelectorFor(selector);
  if (native?.using === 'accessibility id') return { id: native.value };
  if (native?.using === 'name') return { text: native.value };
  return selector.startsWith('@') ? { ref: selector } : { text: selector };
}

async function nativeVisible(d: Driver, selector: string): Promise<boolean | null> {
  const native = nativeSelectorFor(selector);
  if (!native) return null;
  if (!d.existsBySelector) {
    if (native.using !== 'accessibility id' && native.using !== 'name')
      throw new Error(`${native.using} selectors require backend-native selector support`);
    return null;
  }
  return d.existsBySelector(native.using, native.value);
}

/** Is `query` (as an assertVisible step reads it, variables already resolved) on screen right now? */
export async function queryVisibleNow(session: Session, d: Driver, query: string): Promise<boolean> {
  const native = await nativeVisible(d, query);
  if (native !== null) return native;
  const id = resourceIdSelector(query);
  const parsed = await snapshot(session, d, true);
  return id ? parsed.allNodes.some((n) => resourceIdMatches(undefined, n.id, id)) : visible(parsed, fallbackVisibleQuery(query));
}

/** A failed native selector check: BACKEND_UNSUPPORTED only when the backend has no native
 *  selectors; a WDA outage, a timed-out find or a rejected selector keeps its own code. */
function nativeVisibleFailure(e: unknown): StepOutcome {
  const detail = String((e as Error)?.message ?? e);
  const failureCode = /require backend-native selector support/.test(detail) ? 'BACKEND_UNSUPPORTED' : classifyFlowDriverError(e);
  return { ok: false, detail, failureCode };
}

function fallbackVisibleQuery(selector: string): string {
  const native = nativeSelectorFor(selector);
  const id = selector.match(/^id\s*=\s*(.+)$/i)?.[1];
  if (id) return id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
  return native && (native.using === 'accessibility id' || native.using === 'name') ? native.value : selector;
}

function flowScreenSignature(parsed: Awaited<ReturnType<typeof snapshot>>): string | undefined {
  const sigs = parsed.elements.map(signature);
  if (!sigs.length) return undefined;
  return createHash('sha1').update(sigs.sort().join('\n')).digest('hex').slice(0, 16);
}

function narrowRawResourceMatches<
  T extends { cls: string; text: string; desc: string; bounds: [number, number, number, number]; attrs?: Record<string, string> },
>(matches: T[], provenance?: FlowProvenanceEntry): T[] {
  let narrowed = matches;
  const tryNarrow = (fn: (node: T) => boolean) => {
    const next = narrowed.filter(fn);
    if (next.length) narrowed = next;
  };
  if (provenance?.resourceId?.includes(':id/')) {
    const pkg = provenance.resourceId.slice(0, provenance.resourceId.indexOf(':id/'));
    tryNarrow((node) => node.attrs?.['resource-id']?.startsWith(`${pkg}:id/`) === true);
  }
  const cls = provenance?.className ?? provenance?.elementRole;
  if (cls) {
    const wanted = cls.trim().toLowerCase();
    tryNarrow((node) => {
      const got = node.cls.trim().toLowerCase();
      return got === wanted || got.endsWith(`.${wanted}`);
    });
  }
  const textHint = provenance?.text ?? provenance?.accessibilityLabel;
  if (textHint) {
    const wanted = textHint.trim().toLowerCase();
    tryNarrow((node) => node.text.trim().toLowerCase() === wanted || node.desc.trim().toLowerCase() === wanted);
  }
  if (provenance?.boundsBucket) {
    tryNarrow((node) => boundsBucket(node.bounds) === provenance.boundsBucket);
  }
  return narrowed;
}

async function resourceIdVisibility(
  session: Session,
  d: Driver,
  id: string,
  provenance?: FlowProvenanceEntry,
  reuse = false,
): Promise<{ visible: boolean; ambiguous?: boolean; detail?: string }> {
  const parsed = await snapshot(session, d, reuse);
  const matches = parsed.allNodes.filter((node) => resourceIdMatches(undefined, node.id, id));
  const screenMismatch = provenance?.originalScreenSignature && flowScreenSignature(parsed) !== provenance.originalScreenSignature;
  if (!matches.length)
    return {
      visible: false,
      detail: `resource-id "${id}" not visible${screenMismatch ? ' (recorded screen signature differs from current screen)' : ''}`,
    };
  const narrowed = matches.length > 1 ? narrowRawResourceMatches(matches, provenance) : matches;
  if (narrowed.length > 1) {
    const labels = narrowed.map((node, index) => `${index + 1}:${node.cls}:${node.text || node.desc || node.id || 'unlabeled'}`).join(', ');
    return {
      visible: true,
      ambiguous: true,
      detail: `AMBIGUOUS_SELECTOR: resource-id ${id} matched ${narrowed.length} visible nodes (${labels}); add text/class/bounds hints or a unique testID${screenMismatch ? ' (recorded screen signature differs from current screen)' : ''}.`,
    };
  }
  const node = narrowed[0];
  // Visibility is about being on screen, not interactable: a disabled button is still visible
  // (text queries ignore `enabled` too).
  return { visible: node.bounds[2] > node.bounds[0] && node.bounds[3] > node.bounds[1] };
}

interface StepOutcome {
  ok: boolean;
  detail?: string;
  failureCode?: FailureCode;
  nothingCleared?: boolean;
}

/** In-tree modal surfaces that BACK dismisses (Android dialogs / bottom sheets / popups, iOS
 * alerts and action sheets, system permission dialogs rendered in-tree). */
const MODAL_CLASS_RE = /BottomSheet|AlertDialog|DialogTitle|PopupWindow|XCUIElementTypeAlert|XCUIElementTypeSheet/;
const MODAL_ID_RE =
  /design_bottom_sheet|bottom_sheet|touch_outside|android:id\/(?:alertTitle|button1|button2|parentPanel|select_dialog_listview)|permissioncontroller:id\/|packageinstaller:id\/permission|:id\/(?:modal|dialog)[_a-z]*/i;

/** Classify what (if anything) the clearOverlay flow step may safely dismiss with BACK.
 * Snackbars / banners are NOT BACK-dismissible (BACK would navigate the app instead). */
export function detectBackDismissibleOverlay(
  nodes: RawNode[],
  screen: [number, number] | undefined,
  appId: string | undefined,
  foregroundOwner: string,
): string | undefined {
  const fg = classifyForeground(appId, foregroundOwner);
  if (fg && (fg.type === 'permission_dialog' || fg.type === 'account_picker')) return fg.type;
  const tree = detectTreeOverlays(nodes, screen).find(
    (o) => o.type === 'native_dialog' || o.type === 'rn_logbox' || o.type === 'rn_redbox',
  );
  if (tree) return tree.type;
  const modal = nodes.find((n) => MODAL_CLASS_RE.test(n.cls) || MODAL_ID_RE.test(n.id));
  if (modal)
    return /permission/i.test(modal.id) ? 'permission_dialog' : /sheet/i.test(`${modal.cls} ${modal.id}`) ? 'bottom_sheet' : 'modal';
  return undefined;
}

export function classifyFlowDriverError(error: unknown, fallback: FailureCode = 'UNKNOWN'): FailureCode {
  // Cancelled work (the call/job was aborted) is CANCELLED, never WDA_UNREACHABLE / SNAPSHOT_FAILED
  // because the aborted request's message says "aborted" or "dump failed".
  if (isAbortError(error)) return 'CANCELLED';
  const msg = String((error as Error)?.message ?? error);
  // The device itself is gone (emulator killed / simulator shut down): before any dump/snapshot
  // pattern, whose "device 'x' not found" text would otherwise read as SNAPSHOT_FAILED.
  if (isDeviceGoneError(msg)) return 'NO_DEVICE';
  // A crashing OCR/mask provider (tapOcrText/assertOcrText) is typed, not UNKNOWN.
  if ((error as { code?: unknown } | null)?.code === 'OCR_PROVIDER_FAILED') return 'OCR_PROVIDER_FAILED';
  // Driver-side argument validation (e.g. a malformed app id from assertAndroidAppId) carries
  // code INVALID_ARGUMENT and/or an `INVALID_ARGUMENT:` message prefix. That's a caller error, not UNKNOWN.
  if ((error as { code?: unknown } | null)?.code === 'INVALID_ARGUMENT' || /^(?:Error:\s*)?INVALID_ARGUMENT\b/.test(msg))
    return 'INVALID_ARGUMENT';
  // Drivers self-classify undeliverable text (DirectDriver/WdaDriver prefix the code), so match
  // first so the free-form detail after the prefix can't hit a broader pattern below.
  if (/TEXT_INPUT_UNSUPPORTED/.test(msg)) return 'TEXT_INPUT_UNSUPPORTED';
  if (/TEXT_INPUT_MISMATCH/.test(msg)) return 'TEXT_INPUT_MISMATCH';
  // An adb call that ran into its timeout (a stalled emulator) is not a WDA
  // outage and not a UI-tree problem: before the "dump" and "timed out" patterns below.
  if (/DEVICE_UNRESPONSIVE|`adb [^`]*` exited \S+ \(timed out\)/.test(msg)) return 'DEVICE_UNRESPONSIVE';
  if (/not hittable|not hit.?point|not visible.*hittable|is not enabled|element.*obscured|other element.*would receive/i.test(msg))
    return 'ELEMENT_NOT_HITTABLE';
  if (/stale element|stale.*reference|element.*no longer|invalid element|not present in the current view/i.test(msg)) return 'STALE_REF';
  if (
    /invalid selector|invalid locator|unsupported locator|unsupported selector|locator strategy.*(invalid|unsupported)|selector strategy.*(invalid|unsupported)|predicate.*parse|class chain.*parse/i.test(
      msg,
    )
  )
    return 'INVALID_SELECTOR';
  if (/AMBIGUOUS_SELECTOR|ambiguous selector|matched \d+ elements/i.test(msg)) return 'AMBIGUOUS_SELECTOR';
  if (/keyboard.*cover|keyboard.*obstruct|covered by keyboard/i.test(msg)) return 'KEYBOARD_OBSTRUCTION';
  if (/animation.*idle|idle.*animation|cannot become idle because of animation/i.test(msg)) return 'ANIMATION_IDLE_BLOCKED';
  if (/timed out waiting.*idle|wait.*idle.*timed out|not idle/i.test(msg)) return 'UI_IDLE_TIMEOUT';
  if (/wda.*not idle|xctest.*idle|app.*not idle/i.test(msg)) return 'WDA_APP_NOT_IDLE';
  if (/xpath/i.test(msg)) return 'WDA_XPATH_REFUSED';
  if (/main thread|event loop.*blocked/i.test(msg)) return 'WDA_MAIN_THREAD_BUSY';
  if (/hierarchy.*(large|too deep)|snapshot.*too deep|snapshot.*exceeded.*depth|depth.*snapshot|exceeded.*snapshot/i.test(msg))
    return 'WDA_HIERARCHY_TOO_LARGE';
  if (/source.*slow|page source.*slow/i.test(msg)) return 'WDA_SOURCE_SLOW';
  if (/snapshot|source|dump|hierarchy/i.test(msg)) return 'SNAPSHOT_FAILED';
  if (/webview|web view|context unavailable/i.test(msg)) return 'WEBVIEW_UNAVAILABLE';
  if (/no such element|element.*not found|could not resolve element|unable to locate|unable to find an element|not visible/i.test(msg))
    return 'ELEMENT_NOT_FOUND';
  if (/WDA HTTP|session not created|invalid session|did not return a sessionId|failed to create.*session/i.test(msg))
    return 'WDA_SESSION_FAILED';
  if (/ECONNREFUSED|fetch failed|timed out|aborted|network|socket|unreachable/i.test(msg)) return 'WDA_UNREACHABLE';
  return fallback;
}

export async function runFlow(
  sessions: SessionStore,
  session: Session,
  d: Driver,
  flow: Flow,
  opts: {
    variables?: Record<string, string>;
    mutationConsent?: MutationRecord['consent'] & { payloadHash?: string };
    /** Called before each step of `steps` with its index there. It must not touch the app. */
    beforeMainStep?: (index: number) => Promise<void>;
  } = {},
): Promise<FlowRunResult> {
  const vars = { ...Object.fromEntries(session.inputValues.entries()), ...(opts.variables ?? {}) };
  const started = Date.now();
  const steps: FlowStepResult[] = [];
  const appId = flow.appId ?? session.appId;
  const timeoutMs = 8000;
  // Ensure session.driver is the driver we're running with. Core helpers (resolveTarget) read it.
  session.driver = d;
  // Re-read per gesture: a rotation mid-flow swaps the axes (the WDA driver caches per
  // orientation, so this is cheap there). Keeps the first read as the fallback.
  const initialScreenSize = await d.screenSize().catch(() => null);
  const currentScreenSize = async () => (await d.screenSize().catch(() => null)) ?? initialScreenSize;
  const mutationConsent = opts.mutationConsent ?? { required: false, approved: true };
  // Settle with the pre-action fingerprint (Android fast accept) and keep the settled dump as
  // the session snapshot, so the next step's target / assertion reuses it instead of dumping again.
  // `afterAction:false` (waitForIdle): no action ran, so a dump that differs from the last snapshot
  // means the screen is still changing, never that it settled; keep the 2-dump confirm.
  const settleStep = async (ms = timeoutMs, afterAction = true) => {
    const s = await settle(d, { timeoutMs: ms, preFingerprint: afterAction ? preActionFingerprint(session) : undefined });
    if (s.parsed && s.xml) adoptSnapshot(session, s.parsed);
    return s;
  };

  const resolveFlowText = (value: string): { out: string; missing: string[] } => {
    const resolved = resolveVars(value, vars);
    for (const m of value.matchAll(/\$\{([^}]+)\}/g)) {
      const name = m[1];
      const v = lookupFlowVar(name, vars);
      if (v != null && v !== '' && SECRET_VAR_NAME.test(name)) session.secrets.add(v);
    }
    return resolved;
  };
  const unresolved = (missing: string[]): StepOutcome => ({
    ok: false,
    detail: missingVarMessage(missing),
    failureCode: 'MISSING_FIXTURE',
  });
  const shown = (value: string): string => makeRedactor(session.secrets)(value) ?? value;
  // OCR sends pixels to an external provider: the capture guard runs first, and a withheld capture
  // is a step failure (the text can't be checked), never a silent skip.
  const guardedOcr = async (
    command: Parameters<typeof runOcr>[2],
  ): Promise<Awaited<ReturnType<typeof runOcr>> | { withheld: StepOutcome }> => {
    try {
      return await runOcr(d, session.root, command, { session });
    } catch (e) {
      if (e instanceof CaptureWithheldError)
        return { withheld: { ok: false, detail: `OCR not run: ${e.verdict.note}`, failureCode: 'CAPTURE_WITHHELD_SECURE' } };
      throw e;
    }
  };
  const outsideRoot = (p: string): StepOutcome => ({
    ok: false,
    detail: `path "${p}" resolves outside the project root. Image templates and baselines must live under the project root`,
    failureCode: 'UNSAFE_ACTION_REFUSED',
  });

  const recordFlowMutation = (
    action: string,
    risk: MutationRecord['risk'],
    target: Record<string, unknown>,
    status: MutationRecord['status'],
    detail?: string,
  ): void => {
    sessions.recordMutation(session, {
      tool: 'qa_flow_run',
      action,
      risk,
      target: { flow: flow.name, appId: appId ?? null, ...target },
      consent: mutationConsent,
      status,
      detail,
    });
  };

  let passed = true;
  let failedAtStep: number | undefined;
  let reason: string | undefined;
  let failureCode: FailureCode | undefined;

  const tapImageHit = async (template: string, minScore?: number): Promise<{ x: number; y: number } | null> => {
    const tplPath = withinRootOrNull(session.root, template);
    if (!tplPath || !existsSync(tplPath)) return null;
    // capture-guard: in-memory template match, the pixels are never saved
    const png = await d.screenshot();
    const m = findTemplate(png, readFileSync(tplPath), minScore ?? 0.85);
    if (!m.found) return null;
    const cs = await captureCoordinateSpace(d, png);
    return toDevicePoint(cs, m.x, m.y);
  };

  /** A launch step that "succeeds" while another app is in front is reported in the step
   * detail (a warning; not a failure, a permission dialog over the app is legitimate). An
   * unreadable foreground ('unknown' / unsupported backend) is never judged. */
  const foregroundWarning = async (pkg: string, stepKind: string): Promise<{ detail?: string }> => {
    let fg = 'unknown';
    try {
      fg = await waitForForeground(d, pkg);
    } catch (e) {
      if (isAbortError(e)) throw e;
    }
    return fg === 'unknown' || isForegroundOf(fg, pkg)
      ? {}
      : { detail: `⚠ ${stepKind}: foreground is ${fg}, not ${pkg}; the next step may not see the app.` };
  };

  // Launching an app that isn't on the device (monkey exits 252) is a setup
  // problem (BUNDLE_ID_NOT_FOUND, environment), not an unclassified tool failure (UNKNOWN).
  const notInstalled = async (pkg: string, e: unknown): Promise<StepOutcome | undefined> => {
    if (isAbortError(e)) return undefined;
    if ((await d.isInstalled(pkg).catch(() => undefined)) !== false) return undefined;
    return {
      ok: false,
      detail: `${pkg} is not installed on this device (${String((e as Error)?.message ?? e).slice(0, 200)}). Install it (qa_prepare_target / qa_prepare_ios_target) or fix the flow's appId.`,
      failureCode: 'BUNDLE_ID_NOT_FOUND',
    };
  };

  async function execStep(step: FlowStep, stepIndex: number): Promise<StepOutcome> {
    const provenance = provenanceForStep(flow, stepIndex, step.kind);
    switch (step.kind) {
      case 'prepareTarget':
        if (!appId) return { ok: false, detail: 'no appId (set flow.appId or run qa_prepare_target first)', failureCode: 'NO_ARTIFACT' };
        try {
          await d.launchApp(appId);
        } catch (e) {
          const missing = await notInstalled(appId, e);
          if (missing) return missing;
          throw e;
        }
        noteScreenMutation(session);
        await settleStep();
        return { ok: true, ...(await foregroundWarning(appId, 'prepareTarget')) };
      case 'restartApp':
        if (!appId) return { ok: false, detail: 'no appId', failureCode: 'NO_ARTIFACT' };
        try {
          await d.terminateApp(appId);
          // Relaunch into a FRESH task; a plain launcher intent brings back a stale task
          // that another package's activity still tops (e.g. Settings search).
          if (d.relaunchCleanTask) await d.relaunchCleanTask(appId);
          else await d.launchApp(appId);
          noteScreenMutation(session);
          await settleStep();
          sessions.addEnvChange(session, 'restartApp');
          recordFlowMutation('flow_restart_app', 'low', { stepKind: step.kind }, 'executed');
          return { ok: true, ...(await foregroundWarning(appId, 'restartApp')) };
        } catch (e) {
          recordFlowMutation('flow_restart_app', 'low', { stepKind: step.kind }, 'blocked', String(e));
          const missing = await notInstalled(appId, e);
          if (missing) return missing;
          throw e;
        }
      case 'tap': {
        const resolved = resolveFlowText(step.selector);
        if (resolved.missing.length) return unresolved(resolved.missing);
        const selector = resolved.out;
        const native = nativeSelectorFor(selector);
        if (native && d.tapBySelector) {
          try {
            await d.tapBySelector(native.using, native.value);
          } catch (e) {
            return { ok: false, detail: String(e), failureCode: classifyFlowDriverError(e, 'ELEMENT_NOT_FOUND') };
          }
          sessions.bump(session, 'actions');
          await settleStep();
          return { ok: true };
        }
        if (native && native.using !== 'accessibility id' && native.using !== 'name') {
          return {
            ok: false,
            detail: `${native.using} selectors require backend-native selector support`,
            failureCode: 'BACKEND_UNSUPPORTED',
          };
        }
        const target = targetForTapSelector(selector, provenance);
        const resolvedTap = await resolveTarget(session, target, { waitMs: FLOW_TARGET_WAIT_MS });
        if ('error' in resolvedTap)
          return { ok: false, detail: resolvedTap.error, failureCode: classifyFlowDriverError(resolvedTap.error, 'ELEMENT_NOT_FOUND') };
        // A target under the soft keyboard would hit a key: hide the keyboard first, as qa_act does.
        // A key of the on-screen keyboard is the target itself.
        let t = resolvedTap;
        let kbWarning: string | undefined;
        if (!isKeyboardKey(session, t)) {
          const g = await guardKeyboard(session, d, t, target);
          if ('blocked' in g) return { ok: false, detail: g.blocked.what, failureCode: 'KEYBOARD_OBSTRUCTION' };
          t = g.t;
          kbWarning = g.warning;
        }
        await d.pressXY(t.x, t.y, 100);
        sessions.bump(session, 'actions');
        await settleStep();
        return { ok: true, ...(kbWarning ? { detail: `⚠ tap: ${kbWarning}` } : {}) };
      }
      case 'tapAt':
        await d.pressXY(step.x, step.y, 100);
        sessions.bump(session, 'actions');
        await settleStep();
        return { ok: true };
      case 'tapImage': {
        if (!withinRootOrNull(session.root, step.template)) return outsideRoot(step.template);
        const pt = await tapImageHit(step.template, step.minScore);
        if (!pt) return { ok: false, detail: `image "${step.template}" not found on screen`, failureCode: 'ELEMENT_NOT_FOUND' };
        await d.pressXY(pt.x, pt.y, 100);
        sessions.bump(session, 'actions');
        await settleStep();
        return { ok: true };
      }
      case 'tapOcrText': {
        const resolved = resolveFlowText(step.query);
        if (resolved.missing.length) return unresolved(resolved.missing);
        const query = resolved.out;
        if (session.sensitive)
          return {
            ok: false,
            detail: 'Sensitive mode refuses OCR visual text search because it would pass a screenshot to an external provider',
            failureCode: 'UNSAFE_ACTION_REFUSED',
          };
        const command = configuredOcrCommand(session.root);
        if (!command) return { ok: false, detail: 'OCR command is not configured', failureCode: 'VISUAL_ONLY_SCREEN' };
        const ocr = await guardedOcr(command);
        if ('withheld' in ocr) return ocr.withheld;
        const hit = findOcrRegion(ocr, query, step.minConfidence ?? 0.8);
        if (!hit) return { ok: false, detail: `OCR text "${shown(query)}" not found`, failureCode: 'ELEMENT_NOT_FOUND' };
        await d.pressXY(hit.devicePoint.x, hit.devicePoint.y, 100);
        sessions.bump(session, 'actions');
        await settleStep();
        return { ok: true };
      }
      case 'inputText': {
        const { out, missing } = resolveFlowText(step.value);
        if (missing.length) return unresolved(missing);
        // The focus tap of an `into` field typed by coordinates, for the read-back below.
        let typedAt: { x: number; y: number; label?: string | null } | undefined;
        // Register a secret BEFORE typing so a failing driver call's error is scrubbed too.
        if (step.secret && out) session.secrets.add(out);
        // eslint-disable-next-line no-control-regex -- intentional: detect non-ASCII (outside \x00-\x7F) before adb text input
        if (d.kind === 'direct' && /[^\x00-\x7F]/.test(out)) {
          return {
            ok: false,
            detail: 'Android DirectDriver text entry is ASCII-safe only for generated replay values',
            failureCode: 'TEXT_INPUT_UNSUPPORTED',
          };
        }
        if (step.into) {
          const into = resolveFlowText(step.into);
          if (into.missing.length) return unresolved(into.missing);
          const native = nativeSelectorFor(into.out);
          if (native && d.typeBySelector) {
            let value: string | undefined;
            try {
              if (d.clearBySelector) await d.clearBySelector(native.using, native.value);
              await d.typeBySelector(native.using, native.value, out);
              // Read the element's value back (not for a secret or a secure field, masked); an
              // unreadable value skips it.
              const secure = d.isSecureBySelector ? await d.isSecureBySelector(native.using, native.value).catch(() => true) : false;
              if (!step.secret && !secure && out && d.valueBySelector)
                value = await d.valueBySelector(native.using, native.value).catch(() => undefined);
            } catch (e) {
              return { ok: false, detail: String(e), failureCode: classifyFlowDriverError(e, 'ELEMENT_NOT_FOUND') };
            }
            if (value !== undefined && typedReadBack(value, out, !!d.clearBySelector) === 'mismatch')
              return {
                ok: false,
                // Lengths only: the typed value never goes into the detail.
                detail: `the field does not read back the typed text (it holds ${value.length} chars, ${out.length} were typed): it was reordered, cut or not cleared`,
                failureCode: 'TEXT_INPUT_MISMATCH',
              };
            if (step.secret && out) session.secrets.add(out);
            sessions.bump(session, 'actions');
            return { ok: true };
          }
          if (native && native.using !== 'accessibility id' && native.using !== 'name') {
            return {
              ok: false,
              detail: `${native.using} selectors require backend-native selector support`,
              failureCode: 'BACKEND_UNSUPPORTED',
            };
          }
          // selector-bound: focus the named field first (no reliance on existing focus)
          const intoTarget = targetForTapSelector(into.out, provenance);
          const field = await resolveTarget(session, intoTarget, { waitMs: FLOW_TARGET_WAIT_MS });
          if ('error' in field)
            return {
              ok: false,
              detail: `field "${shown(into.out)}": ${field.error}`,
              failureCode: classifyFlowDriverError(field.error, 'ELEMENT_NOT_FOUND'),
            };
          // A field under the soft keyboard: the focus tap would hit a key and the text would land
          // in the previously focused field. Hide the keyboard first, as qa_act type does.
          const g = await guardKeyboard(session, d, field, intoTarget);
          if ('blocked' in g)
            return { ok: false, detail: `field "${shown(into.out)}": ${g.blocked.what}`, failureCode: 'KEYBOARD_OBSTRUCTION' };
          const t = g.t;
          // Field hop: with the keyboard already up, "shown" says nothing about the new field having
          // focus yet, so keep the same floor qa_act uses before typing.
          const imeWasUp = g.imeUp;
          // The field's Compose label from its node before typing (the read-back strips only it).
          const preNode = t.ref ? session.lastSnapshot?.fullByRef.get(t.ref) : undefined;
          const label = composeLabelOf(preNode && isTextFieldClass(preNode.cls) ? preNode : undefined);
          await d.tapXY(t.x, t.y);
          await awaitIme(d, 600, imeWasUp ? IME_HOP_FLOOR_MS : 0); // Proceed once the keyboard is up (600 ms cap)
          await d.clearFocusedText(t.textLen);
          typedAt = { x: t.x, y: t.y, label };
        }
        if (step.secret && out) session.secrets.add(out);
        // A field focused and cleared by `into` that scrambled the text or kept
        // old text gets ONE retry (clear, careful retype), as in qa_act type.
        let retried = false;
        const retype = async (len: number) => {
          retried = true;
          await d.clearFocusedText(len, { byLength: true });
          try {
            await d.inputText(out, { careful: true });
          } catch (e) {
            // still scrambled: the field is left as it is and the read-back below fails the step
            if (!/TEXT_INPUT_MISMATCH/.test(String(e))) throw e;
          }
        };
        try {
          await d.inputText(out);
        } catch (e) {
          if (!typedAt || !/TEXT_INPUT_MISMATCH/.test(String(e))) throw e;
          await retype(out.length + 2);
        }
        sessions.bump(session, 'actions');
        // Read the field back like qa_act type does. Only for a field focused by `into`
        // (cleared first, so its whole value must be the typed text) and never for a secret (masked).
        // The settled dump becomes the snapshot the next step reuses.
        if (typedAt && out && !step.secret) {
          const at = typedAt;
          const readBack = async () => {
            const s = await settleStep();
            const field = s.parsed?.allNodes.find(
              (n) => n.focused && isTextFieldClass(n.cls) && boundsContain(n.bounds, at.x, at.y) && !isSecureNode(n),
            );
            return field ? { ...fieldReadBack(field, out, true, at.label), rawLength: field.text.length } : undefined;
          };
          let back = await readBack();
          if (back?.verdict === 'mismatch' && !retried) {
            await retype(Math.max(back.rawLength, back.valueLength) + 2);
            back = await readBack();
          }
          if (back?.verdict === 'mismatch')
            return {
              ok: false,
              // Lengths only: the typed value never goes into the detail.
              detail: `the field does not read back the typed text (it holds ${back.valueLength} chars, ${out.length} were typed): it was reordered, cut or not cleared`,
              failureCode: 'TEXT_INPUT_MISMATCH',
            };
        }
        return { ok: true };
      }
      case 'assertVisible': {
        const resolved = resolveFlowText(step.query);
        if (resolved.missing.length) return unresolved(resolved.missing);
        const query = resolved.out;
        // Poll up to FLOW_TARGET_WAIT_MS for the element to appear; the first check may reuse
        // the just-settled snapshot.
        const deadline = Date.now() + FLOW_TARGET_WAIT_MS;
        for (let first = true; ; first = false) {
          if (!first) await sleepOrCancel(Math.min(RESOLVE_POLL_MS, Math.max(1, deadline - Date.now())));
          let detail = `"${shown(query)}" not visible`;
          let native: boolean | null;
          try {
            native = await nativeVisible(d, query);
          } catch (e) {
            if (isAbortError(e)) throw e;
            return nativeVisibleFailure(e);
          }
          if (native === true) return { ok: true };
          if (native === null) {
            const id = resourceIdSelector(query);
            if (id) {
              const visibleById = await resourceIdVisibility(session, d, id, provenance, first);
              if (visibleById.ambiguous) return { ok: false, detail: visibleById.detail, failureCode: 'AMBIGUOUS_SELECTOR' };
              if (visibleById.visible) return { ok: true };
              detail = visibleById.detail ?? detail;
            } else if (visible(await snapshot(session, d, first), fallbackVisibleQuery(query))) {
              return { ok: true };
            }
          }
          if (Date.now() >= deadline) return { ok: false, detail, failureCode: 'ASSERTION_FAILED' };
        }
      }
      case 'assertNotVisible': {
        const resolved = resolveFlowText(step.query);
        if (resolved.missing.length) return unresolved(resolved.missing);
        const query = resolved.out;
        try {
          const native = await nativeVisible(d, query);
          if (native != null)
            return !native
              ? { ok: true }
              : { ok: false, detail: `"${shown(query)}" unexpectedly visible`, failureCode: 'ASSERTION_FAILED' };
        } catch (e) {
          if (isAbortError(e)) throw e;
          return nativeVisibleFailure(e);
        }
        const id = resourceIdSelector(query);
        if (id) {
          const visibleById = await resourceIdVisibility(session, d, id, provenance);
          if (visibleById.ambiguous) return { ok: false, detail: visibleById.detail, failureCode: 'AMBIGUOUS_SELECTOR' };
          return !visibleById.visible
            ? { ok: true }
            : { ok: false, detail: `"${shown(query)}" unexpectedly visible`, failureCode: 'ASSERTION_FAILED' };
        }
        const ok = !visible(await snapshot(session, d, true), fallbackVisibleQuery(query));
        return ok ? { ok } : { ok, detail: `"${shown(query)}" unexpectedly visible`, failureCode: 'ASSERTION_FAILED' };
      }
      case 'assertImage': {
        const tplPath = withinRootOrNull(session.root, step.template);
        if (!tplPath) return outsideRoot(step.template);
        if (!existsSync(tplPath)) return { ok: false, detail: `template not found: ${tplPath}`, failureCode: 'ASSERTION_FAILED' };
        // capture-guard: in-memory compare only (template match, pixels never saved)
        const m = findTemplate(await d.screenshot(), readFileSync(tplPath), step.minScore ?? 0.85);
        return m.found
          ? { ok: true }
          : { ok: false, detail: `image "${step.template}" not visible (best score ${m.score})`, failureCode: 'ASSERTION_FAILED' };
      }
      case 'assertOcrText': {
        const resolved = resolveFlowText(step.query);
        if (resolved.missing.length) return unresolved(resolved.missing);
        const query = resolved.out;
        if (session.sensitive)
          return {
            ok: false,
            detail: 'Sensitive mode refuses OCR visual text assertion because it would pass a screenshot to an external provider',
            failureCode: 'UNSAFE_ACTION_REFUSED',
          };
        const command = configuredOcrCommand(session.root);
        if (!command) return { ok: false, detail: 'OCR command is not configured', failureCode: 'VISUAL_ONLY_SCREEN' };
        const ocr = await guardedOcr(command);
        if ('withheld' in ocr) return ocr.withheld;
        const hit = findOcrRegion(ocr, query, step.minConfidence ?? 0.8);
        return hit ? { ok: true } : { ok: false, detail: `OCR text "${shown(query)}" not found`, failureCode: 'ASSERTION_FAILED' };
      }
      case 'assertVisual': {
        // human-readable visual checkpoint: capture evidence + record a visual note; passes.
        // A sensitive session or a secure field on screen: no pixels, an honest skipped checkpoint instead.
        const guard = await canCaptureScreenshot(session, d);
        if (!guard.ok) {
          sessions.addNote(session, {
            at: Date.now(),
            workflow: `${flow.name}:visual`,
            outcome: 'skipped',
            reason: `${step.description}: not captured, ${guard.note}`,
            method: 'visual',
            origin: 'flow_note',
          });
          return { ok: true, detail: `visual checkpoint not captured: ${withheldText(guard)}` };
        }
        // capture-guard: guarded by canCaptureScreenshot above
        const png = await d.screenshot();
        const uri = sessions.saveArtifact(
          session,
          'screenshot',
          `flow-visual-${Date.now()}.png`,
          png,
          'image/png',
          `visual checkpoint: ${step.description}`,
        );
        sessions.bump(session, 'screenshots');
        sessions.addNote(session, {
          at: Date.now(),
          workflow: `${flow.name}:visual`,
          outcome: 'pass',
          reason: step.description,
          method: 'visual',
          verifiedVisually: true,
          artifactUris: [uri],
          origin: 'flow_note',
          visualStep: true,
        });
        return { ok: true };
      }
      case 'assertDiff': {
        const basePath = withinRootOrNull(join(session.root, '.swipium', 'baselines'), `${step.baseline}.png`);
        if (!basePath) return outsideRoot(step.baseline);
        if (!existsSync(basePath))
          return { ok: false, detail: `no baseline "${step.baseline}" (create a visual baseline first)`, failureCode: 'MISSING_FIXTURE' };
        // capture-guard: in-memory compare only (image diff, pixels never saved)
        const res = imageDiff(readFileSync(basePath), await d.screenshot());
        const tol = step.threshold ?? 0.02;
        return res.comparable && res.ratio <= tol
          ? { ok: true }
          : {
              ok: false,
              detail: res.comparable
                ? `${(res.ratio * 100).toFixed(2)}% changed > ${(tol * 100).toFixed(1)}%`
                : `not comparable: ${res.reason}`,
              failureCode: 'ASSERTION_FAILED',
            };
      }
      case 'swipe': {
        const v = swipeVector(await currentScreenSize(), step.direction, step.area, step.distance);
        await d.swipe(v[0], v[1], v[2], v[3], 300);
        sessions.bump(session, 'actions');
        await settleStep();
        return { ok: true };
      }
      case 'scrollTo': {
        const resolved = resolveFlowText(step.query);
        if (resolved.missing.length) return unresolved(resolved.missing);
        const query = resolved.out;
        const screenSize = await currentScreenSize();
        for (let n = 0; n < 8; n++) {
          throwIfCancelled();
          try {
            const native = await nativeVisible(d, query);
            if (native === true) return { ok: true };
            if (native === false) {
              const v = swipeVector(screenSize, 'up');
              await d.swipe(v[0], v[1], v[2], v[3], 300);
              noteScreenMutation(session);
              await sleepOrCancel(400);
              continue;
            }
          } catch (e) {
            if (isAbortError(e)) throw e;
            return nativeVisibleFailure(e);
          }
          const id = resourceIdSelector(query);
          if (id) {
            const visibleById = await resourceIdVisibility(session, d, id, provenance);
            if (visibleById.ambiguous) return { ok: false, detail: visibleById.detail, failureCode: 'AMBIGUOUS_SELECTOR' };
            if (visibleById.visible) return { ok: true };
          } else if (visible(await snapshot(session, d), fallbackVisibleQuery(query))) {
            return { ok: true };
          }
          const v = swipeVector(screenSize, 'up');
          await d.swipe(v[0], v[1], v[2], v[3], 300);
          noteScreenMutation(session);
          await sleepOrCancel(400);
        }
        return { ok: false, detail: `"${shown(query)}" not found after scrolling`, failureCode: 'ELEMENT_NOT_FOUND' };
      }
      case 'press':
        await d.pressKey(step.key);
        sessions.bump(session, 'actions');
        await settleStep();
        return { ok: true };
      case 'openUrl': {
        const { out, missing } = resolveFlowText(step.url);
        if (missing.length) return unresolved(missing);
        await d.openUrl(out);
        noteScreenMutation(session);
        await settleStep();
        return { ok: true };
      }
      case 'wait':
        if (step.ms != null) {
          const waitStarted = Date.now();
          await sleepOrCancel(step.ms);
          sessions.addMilestoneDuration(session, 'wait_ms', Date.now() - waitStarted);
          return { ok: true };
        }
      // falls through to query-wait
      case 'waitForVisible': {
        const rawQuery = step.kind === 'waitForVisible' ? step.query : (step as { query?: string }).query!;
        const resolved = resolveFlowText(rawQuery);
        if (resolved.missing.length) return unresolved(resolved.missing);
        const query = resolved.out;
        const deadline = Date.now() + (step.kind === 'waitForVisible' ? (step.timeoutMs ?? timeoutMs) : timeoutMs);
        const waitStarted = Date.now();
        // The first poll reuses the dump the previous step just settled on (no extra ~2 s dump
        // when the target is already there); a miss falls straight through to fresh dumps.
        let reuseSettled = true;
        // A cancelled call/job stops polling at once (CancelledError > step classified CANCELLED).
        // The screen is checked at least once, so timeoutMs:0 means "visible right now".
        for (let first = true; first || Date.now() < deadline; first = false) {
          throwIfCancelled();
          const reuse = reuseSettled;
          reuseSettled = false;
          try {
            const native = await nativeVisible(d, query);
            if (native === true) {
              sessions.addMilestoneDuration(session, 'wait_ms', Date.now() - waitStarted);
              return { ok: true };
            }
            if (native === false) {
              await sleepOrCancel(400);
              continue;
            }
          } catch (e) {
            sessions.addMilestoneDuration(session, 'wait_ms', Date.now() - waitStarted);
            if (isAbortError(e)) throw e;
            return nativeVisibleFailure(e);
          }
          const id = resourceIdSelector(query);
          if (id) {
            const visibleById = await resourceIdVisibility(session, d, id, provenance, reuse);
            if (visibleById.ambiguous) {
              sessions.addMilestoneDuration(session, 'wait_ms', Date.now() - waitStarted);
              return { ok: false, detail: visibleById.detail, failureCode: 'AMBIGUOUS_SELECTOR' };
            }
            if (!visibleById.visible) {
              if (!reuse) await sleepOrCancel(400);
              continue;
            }
          } else if (!visible(await snapshot(session, d, reuse), fallbackVisibleQuery(query))) {
            if (!reuse) await sleepOrCancel(400);
            continue;
          }
          {
            sessions.addMilestoneDuration(session, 'wait_ms', Date.now() - waitStarted);
            return { ok: true };
          }
        }
        sessions.addMilestoneDuration(session, 'wait_ms', Date.now() - waitStarted);
        return { ok: false, detail: `timed out waiting for "${shown(query)}"`, failureCode: 'ASSERTION_FAILED' };
      }
      case 'waitForIdle': {
        const waitStarted = Date.now();
        await settleStep(step.timeoutMs ?? timeoutMs, false);
        sessions.addMilestoneDuration(session, 'wait_ms', Date.now() - waitStarted);
        return { ok: true };
      }
      case 'clearOverlay': {
        // Best-effort cleanup (always ok), but BACK only when something is there to dismiss:
        // with nothing open, BACK navigates away / exits the app.
        if (await d.imeShown().catch(() => false)) {
          if (d.hideKeyboard) await d.hideKeyboard().catch(() => false);
          else await d.pressKey('back');
          noteScreenMutation(session);
          await settleStep();
          return { ok: true, detail: 'keyboard hidden' };
        }
        const parsed = await snapshot(session, d).catch(() => null);
        const fg = await d.foregroundOwner().catch(() => 'unknown');
        const dismissible = detectBackDismissibleOverlay(parsed?.allNodes ?? [], parsed?.screen, session.appId, fg);
        if (!dismissible) {
          return {
            ok: true,
            nothingCleared: true,
            detail: 'nothing to clear (no keyboard, dialog, sheet or permission prompt detected), BACK not pressed',
          };
        }
        // iOS has no BACK for alerts/sheets: WDA "back" taps the nav bar / edge-swipes, which
        // navigates the app instead of dismissing the alert. Use the native alert API, and never
        // claim success when it is unavailable or the overlay is still there.
        if (d.kind === 'wda' || d.kind === 'simulator') {
          if (!d.dismissAlert) {
            return {
              ok: true,
              nothingCleared: false,
              detail: `${dismissible} detected but NOT dismissed. This iOS backend has no native alert API (BACK is not used on iOS); dismiss it with an explicit tap step`,
            };
          }
          try {
            await d.dismissAlert();
            noteScreenMutation(session);
          } catch (e) {
            return {
              ok: true,
              nothingCleared: false,
              detail: `${dismissible} detected but NOT dismissed: native alert dismiss failed: ${String((e as Error)?.message ?? e)}`,
            };
          }
          await settleStep();
          const after = await snapshot(session, d).catch(() => null);
          const fgAfter = await d.foregroundOwner().catch(() => 'unknown');
          const still = after ? detectBackDismissibleOverlay(after.allNodes, after.screen, session.appId, fgAfter) : undefined;
          if (still)
            return {
              ok: true,
              nothingCleared: false,
              detail: `${dismissible} still present after native alert dismiss. Dismiss it with an explicit tap step`,
            };
          return { ok: true, detail: `dismissed ${dismissible} with the native alert API` };
        }
        await d.pressKey('back');
        noteScreenMutation(session);
        await settleStep();
        return { ok: true, detail: `dismissed ${dismissible} with BACK` };
      }
      case 'networkOffline':
      case 'networkOnline': {
        const offline = step.kind === 'networkOffline';
        const action = offline ? 'flow_network_offline' : 'flow_network_online';
        try {
          if (offline && !session.network) session.network = { changed: true, originalAirplane: await d.airplaneOn().catch(() => false) };
          await d.setAirplane(offline);
          noteScreenMutation(session);
          if (session.network) Object.assign(session.network, { changed: true, ownerPid: process.pid }); // this server restores it
          sessions.addEnvChange(session, `network ${offline ? 'offline' : 'online'}`);
          sessions.persist(session);
          recordFlowMutation(action, 'medium', { stepKind: step.kind, to: offline ? 'offline' : 'online' }, 'executed');
          return { ok: true };
        } catch (e) {
          recordFlowMutation(action, 'medium', { stepKind: step.kind, to: offline ? 'offline' : 'online' }, 'blocked', String(e));
          throw e;
        }
      }
      case 'seed': {
        const fixture = session.fixtures.find((f) => f.name === step.fixture);
        if (!fixture?.seed) return { ok: false, detail: `fixture "${step.fixture}" has no seed spec`, failureCode: 'SEED_FAILED' };
        const r = await executeSeed(sessions, session, d, step.fixture, fixture.seed);
        noteScreenMutation(session);
        const risk: MutationRecord['risk'] = fixture.seed.type === 'script' ? 'high' : fixture.seed.type === 'api' ? 'medium' : 'low';
        if (!r.ok) {
          sessions.addNote(session, {
            at: Date.now(),
            workflow: `seed:${step.fixture}`,
            outcome: 'blocked',
            category: 'missing_test_data',
            reason: `seed failed: ${r.detail}`,
            requiredState: fixture.requiredState,
            recommendedSetup: fixture.recommendedSetup,
          });
          recordFlowMutation(
            'flow_seed_state',
            risk,
            { stepKind: step.kind, fixture: step.fixture, seedType: fixture.seed.type },
            'blocked',
            r.detail,
          );
          return { ok: false, detail: `seed "${step.fixture}" failed: ${r.detail}`, failureCode: 'SEED_FAILED' };
        }
        recordFlowMutation(
          'flow_seed_state',
          risk,
          { stepKind: step.kind, fixture: step.fixture, seedType: fixture.seed.type },
          'executed',
          r.warnings.join(' ') || undefined,
        );
        return { ok: true };
      }
      case 'note':
        sessions.addNote(session, {
          at: Date.now(),
          workflow: `${flow.name}:note`,
          outcome: step.outcome,
          reason: step.reason,
          origin: 'flow_note',
        });
        return { ok: true };
      case 'screenshot': {
        const guard = await canCaptureScreenshot(session, d);
        if (!guard.ok) return { ok: true, detail: withheldText(guard) };
        // capture-guard: guarded by canCaptureScreenshot above
        const png = await d.screenshot();
        sessions.saveArtifact(session, 'screenshot', `flow-shot-${Date.now()}.png`, png, 'image/png', step.reason ?? 'flow screenshot');
        sessions.bump(session, 'screenshots');
        return { ok: true };
      }
    }
  }

  // Timeline: one session step per flow step (this is the single path for qa_flow_run, suite
  // replay and smoke's saved flows).
  let firstStepI: number | undefined;
  let lastStepI: number | undefined;
  const addFlowStep = (step: FlowStep, rec: FlowStepResult): number => {
    const st = sessions.addStep(session, {
      source: 'flow',
      group: flow.name,
      action: step.kind,
      target: stepTarget(step),
      result: rec.ok ? 'ok' : 'failed',
      ...(rec.failureCode ? { failureCode: rec.failureCode } : {}),
      durationMs: rec.durationMs ?? 0,
      screen: currentScreenTitle(session),
    });
    firstStepI ??= st.i;
    lastStepI = st.i;
    return st.i;
  };

  let recordedFlowRuntime = false;
  const finish = (): FlowRunResult => {
    const elapsedMs = Date.now() - started;
    if (!recordedFlowRuntime) {
      sessions.addMilestoneDuration(session, 'flow_runtime_ms', elapsedMs);
      recordedFlowRuntime = true;
    }
    return {
      name: flow.name,
      appId,
      passed,
      failedAtStep,
      reason,
      failureCode,
      steps,
      durationMs: Math.round(elapsedMs),
      counters: session.counters,
      ...(firstStepI !== undefined && lastStepI !== undefined ? { stepRange: [firstStepI, lastStepI] as [number, number] } : {}),
      ...(decidingStepIsVisual() ? { visualStep: true } : {}),
    };
  };
  // The deciding step: the failed one, else the last assertion of a passing run.
  const decidingStepIsVisual = (): boolean => {
    const deciding = passed ? steps.filter((st) => st.kind.startsWith('assert')).at(-1) : steps.find((st) => st.index === failedAtStep);
    return !!deciding && VISUAL_VERDICT_KINDS.has(deciding.kind);
  };

  // Run a list of steps; returns the failing global index, or -1 if all passed.
  const runPhase = async (list: FlowStep[], phase: FlowStepResult['phase'], base: number, failFast: boolean): Promise<number> => {
    for (let j = 0; j < list.length; j++) {
      const step = list[j];
      const index = base + j;
      const summary = describe(step);
      const budget = sessions.budgetStop(session);
      if (budget && phase !== 'teardown') {
        const rec: FlowStepResult = {
          index,
          phase,
          kind: step.kind,
          summary,
          ok: false,
          durationMs: 0,
          detail: budget,
          failureCode: 'BUDGET_EXHAUSTED',
        };
        steps.push(rec);
        addFlowStep(step, rec);
        passed = false;
        failedAtStep = index;
        reason = `budget: ${budget}`;
        failureCode = 'BUDGET_EXHAUSTED'; // a budget stop, never locator drift (GOAL new)
        return index;
      }
      let outcome: StepOutcome;
      if (phase === 'main') await opts.beforeMainStep?.(j);
      const stepStarted = Date.now();
      try {
        outcome = await execStep(step, index);
      } catch (e) {
        outcome = { ok: false, detail: String(e), failureCode: classifyFlowDriverError(e) };
      }
      // Step detail can carry driver errors (argv/stderr), so scrub session secrets, which
      // include every value typed into a secret step/variable before it ran.
      if (outcome.detail) outcome = { ...outcome, detail: shown(outcome.detail) };
      const rec: FlowStepResult = {
        index,
        phase,
        kind: step.kind,
        summary: shown(summary),
        ok: outcome.ok,
        durationMs: Math.round(Date.now() - stepStarted),
        detail: outcome.detail,
        failureCode: outcome.failureCode,
        ...(outcome.nothingCleared !== undefined ? { nothingCleared: outcome.nothingCleared } : {}),
      };
      steps.push(rec);
      const stepI = addFlowStep(step, rec);
      if (!outcome.ok && failFast) {
        passed = false;
        failedAtStep = index;
        reason = outcome.detail ?? 'step failed';
        failureCode = outcome.failureCode;
        const label = `flow ${flow.name} failed at step ${index}: ${shown(stepTarget(step))}`;
        // A dead device gets no guard dump, screenshot or UI dump: each would only add a timeout.
        // captureFailedStepEvidence notes it as not captured for transport codes.
        const transport = !!outcome.failureCode && TRANSPORT_FAILURE_CODES.has(outcome.failureCode);
        // A sensitive session or a secure field on screen: no failure screenshot.
        // Bounded like every other failure capture: a hung dump must not hang the failed flow.
        const guard = transport
          ? undefined
          : await withTimeout(canCaptureScreenshot(session, d, { refresh: true }), STEP_CAPTURE_TIMEOUT_MS);
        let screenshotSkipped: string | undefined;
        if (!guard) {
          /* transport failure: nothing to capture */
        } else if (guard === TIMED_OUT) {
          // A guard that cannot answer in time withholds: a slow device is no reason to risk pixels.
          rec.detail = `${rec.detail ?? 'step failed'} (screenshot timed out)`;
          screenshotSkipped = 'screenshot timed out';
        } else if (!guard.ok) {
          rec.detail = `${rec.detail ?? 'step failed'} (${withheldText(guard)})`;
          screenshotSkipped = guard.note;
        } else {
          try {
            // capture-guard: guarded by canCaptureScreenshot above
            const png = await withTimeout(d.screenshot(), STEP_CAPTURE_TIMEOUT_MS);
            if (png === TIMED_OUT) screenshotSkipped = 'screenshot timed out';
            else
              rec.screenshotUri = sessions.saveArtifact(
                session,
                'screenshot',
                `flow-fail-${index}-${Date.now()}.png`,
                png,
                'image/png',
                label,
              );
          } catch {
            /* best-effort */
          }
        }
        // The timeline step reuses that screenshot and adds the UI dump.
        await captureFailedStepEvidence(sessions, session, d, stepI, {
          failureCode: outcome.failureCode,
          reuse: { screenshotUri: rec.screenshotUri, screenshotSkipped },
          freshDump: true,
          label,
        });
        return index;
      }
    }
    return -1;
  };

  // setup > main > teardown (teardown ALWAYS runs, even after a failure).
  let nextBase = 0;
  const setupFail = await runPhase(flow.setup, 'setup', nextBase, true);
  nextBase += flow.setup.length;
  if (setupFail < 0) {
    await runPhase(flow.steps, 'main', nextBase, true);
  }
  nextBase += flow.steps.length;
  await runPhase(flow.teardown, 'teardown', nextBase, false); // teardown failures are noted, not fatal

  // Final health for the record (best-effort).
  try {
    const health = await checkHealth(d, appId);
    await recordHealthFindings(sessions, session, health.findings, d, health.foreground);
    const r = finish();
    r.nativeHealth = health.nativeHealthy ? 'ok' : health.nativeStatus;
    r.appHealth = health.appStatus;
    return r;
  } catch {
    return finish();
  }
}
