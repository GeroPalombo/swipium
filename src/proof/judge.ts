// What one repetition of the frozen flow means: a pass, a failure with a stable identity, or a run
// that can't be judged. Only a failed assertion or a confirmed crash is a failure of the app. A
// missed tap, a device problem or missing data never is.

import { createHash } from 'node:crypto';
import type { Flow, FlowStep } from '../flows/schema.js';
import type { FlowRunResult } from '../flows/run.js';
import { isMetroRequiredFinding } from '../oracle/health.js';
import type { FindingRecord } from '../session/store.js';
import type { AttemptVerdict, ProofPhase } from './state.js';
import { startingAssertionIndex } from './validate.js';

export interface AttemptFacts {
  flow: Flow;
  result: FlowRunResult;
  /** Health findings this repetition recorded. */
  findings: readonly FindingRecord[];
  /** The app's crash log block that appeared during this repetition. */
  newCrash?: string;
  /** The app's process was gone right after the run, on a device that still answers. */
  processGone?: boolean;
  reset: 'none' | 'clear_data';
  phase?: ProofPhase;
  /** The final check was already true before the first action ('unknown': it could not be read), so
   *  a pass shows nothing. */
  finalAtStart?: boolean | 'unknown';
}

export interface Judgement extends AttemptVerdict {
  reason: string;
  step?: string;
  failureCode?: string;
}

const ASSERTIONS = new Set<FlowStep['kind']>(['assertVisible', 'assertNotVisible', 'waitForVisible', 'assertImage', 'assertDiff', 'wait']);
const APP_ERROR_KINDS = new Set(['native_crash', 'anr', 'rn_redbox', 'app_error_boundary']);
const DEVICE_KINDS = new Set(['wda_unreachable', 'device_offline']);

const LOG_PREFIX = /^\d\d-\d\d\s+\S+\s+\d+\s+\d+\s+[A-Z]\s+[^:]*:\s?/;
/** Drop what changes between two occurrences of the same error: addresses, numbers, ids, spacing. */
const normalize = (s: string): string =>
  s
    .replace(/0x[0-9a-f]+/gi, '#')
    .replace(/\b[0-9a-f]{8,}\b/gi, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

/** Stable identity of an Android crash block: what was thrown and the app's top frame. No pids,
 *  times, addresses or line numbers, which change when the app is rebuilt. */
export function crashSignature(block: string, appId: string): { id: string; label: string } {
  const lines = block.split('\n').map((l) => l.replace(LOG_PREFIX, '').trim());
  const thrown =
    lines.find((l) => /^[\w$]+(?:\.[\w$]+)+(?:Exception|Error|Throwable|Death)\b/.test(l)) ??
    lines.find((l) => /^[\w$]+(?:\.[\w$]+)+: /.test(l));
  if (thrown) {
    const type = thrown.split(':')[0];
    // Every JS error is a JavascriptException, so its message is what tells two of them apart.
    const message = /JavascriptException/.test(type) ? normalize(thrown.slice(type.length + 1).split(/, (?:js engine|stack):/)[0]) : '';
    const frames = lines.filter((l) => l.startsWith('at ')).map((l) => l.slice(3).replace(/\(.*$/, ''));
    const base = appId.split('.').slice(0, 2).join('.');
    const frame = frames.find((f) => f.startsWith(`${appId}.`)) ?? frames.find((f) => f.startsWith(`${base}.`)) ?? frames[0] ?? '';
    return {
      id: [type, message, frame.replace(/\d+/g, '#')].join('|'),
      label: `${type.split('.').pop()}${message ? `: ${message}` : ''}${frame ? ` at ${frame}` : ''}`,
    };
  }
  const signal = lines.map((l) => /signal \d+ \((SIG[A-Z]+)\)/.exec(l)?.[1]).find(Boolean);
  const native = lines.map((l) => /^#00 pc \S+\s+(\S+)(?: \(([^)+]+))?/.exec(l)).find(Boolean);
  const where = native ? `${native[1].split('/').pop()}${native[2] ? ` ${native[2]}` : ''}` : '';
  return {
    id: ['native', signal ?? '', where].join('|'),
    label: `native crash${signal ? ` ${signal}` : ''}${where ? ` in ${where}` : ''}`,
  };
}

const failure = (id: string, reason: string, extra: Partial<Judgement> = {}): Judgement => ({
  outcome: 'fail',
  key: `${id.split(':')[0]}:${createHash('sha256').update(id).digest('hex').slice(0, 24)}`,
  reason,
  ...extra,
});
const unclear = (reason: string, extra: Partial<Judgement> = {}): Judgement => ({ outcome: 'inconclusive', reason, ...extra });

export function judgeAttempt(f: AttemptFacts, appId: string): Judgement {
  const j = judgeRun(f, appId);
  // A flow with an empty final check can't back a fix check, so the before run already says so. A
  // failure of the after version is still a failure.
  if (!f.finalAtStart || j.outcome === 'inconclusive' || (j.outcome === 'fail' && f.phase !== 'before')) return j;
  return unclear(
    f.finalAtStart === 'unknown'
      ? 'it could not be checked that the final check was false before the first action'
      : 'the final check was already true on the first screen, before any action, so passing it shows nothing. End the flow with something that only shows when the app works',
  );
}

function judgeRun(f: AttemptFacts, appId: string): Judgement {
  const { result: r, flow } = f;
  const failed = r.passed ? undefined : r.steps.find((s) => s.index === r.failedAtStep);
  const at = failed ? { step: `${failed.index}. ${failed.summary}`, failureCode: r.failureCode } : {};

  if (r.failureCode === 'CANCELLED') return unclear('the run was cancelled', at);
  if (r.failureCode === 'BUDGET_EXHAUSTED') return unclear(`the session budget ran out (${r.reason ?? ''})`, at);
  if (r.nativeHealth === 'device_offline' || r.nativeHealth === 'wda_unreachable' || f.findings.some((x) => DEVICE_KINDS.has(x.kind)))
    return unclear('the device stopped answering', at);

  // A crash decides the run whatever step it surfaced in, the first check included.
  if (f.newCrash) {
    const sig = crashSignature(f.newCrash, appId);
    return failure(`crash:${sig.id}`, `the app crashed: ${sig.label}`, { ...at, failureCode: 'NATIVE_CRASH' });
  }
  if (f.findings.some((x) => isMetroRequiredFinding(x)))
    return unclear('the app started without its JS bundle (Metro is not serving it, or the dev launcher is open)', at);
  const appError = f.findings.find((x) => APP_ERROR_KINDS.has(x.kind) && x.severity === 'high');
  if (appError)
    return failure(
      `crash:${appError.kind}|${normalize(appError.kind === 'native_crash' ? '' : (appError.evidence ?? ''))}`,
      `${appError.detail}${appError.evidence ? ` ("${appError.evidence.slice(0, 120)}")` : ''}`,
      at,
    );
  if (f.processGone)
    return failure('crash:process_gone', 'the app closed by itself while the flow was running', { ...at, failureCode: 'NATIVE_CRASH' });

  if (r.passed) {
    if (r.nativeHealth === undefined || r.appHealth === undefined) return unclear('the flow passed, but the app health could not be read');
    // Medium severity too: the final text may have been on another app's screen (a browser).
    if (f.findings.some((x) => x.kind === 'wrong_foreground_app'))
      return unclear('the flow passed, but another app was in front at the end');
    if (r.nativeHealth !== 'ok') return unclear(`the flow passed, but another app was in front at the end (${r.nativeHealth})`);
    if (r.appHealth === 'error') return unclear('the flow passed, but the app shows an error');
    return { outcome: 'pass', reason: 'every step passed' };
  }

  const step = failed && r.failedAtStep !== undefined ? flow.steps[r.failedAtStep - flow.setup.length] : undefined;
  if (!failed || failed.phase !== 'main' || !step) return unclear(`setup did not finish: ${r.reason ?? 'unknown reason'}`, at);
  if (r.failureCode === 'MISSING_FIXTURE') return unclear(r.reason ?? 'a variable is missing', at);
  if (r.failureCode === 'ASSERTION_FAILED' && ASSERTIONS.has(step.kind)) {
    if (r.failedAtStep! - flow.setup.length <= startingAssertionIndex(flow))
      return unclear(
        `the app did not start on the expected screen: ${r.reason ?? ''}. ` +
          (f.reset === 'none'
            ? 'It may still hold data from before: use reset:"clear_data", or log out in `teardown`.'
            : 'Something may survive the reset (the iOS Keychain does): log out in `teardown`. If a permission prompt covers the screen, start `steps` with `clearOverlay`.'),
        at,
      );
    return failure(`assert:${r.failedAtStep}|${step.kind}|ASSERTION_FAILED`, r.reason ?? 'an assertion failed', at);
  }
  return unclear(
    `step ${r.failedAtStep} (${step.kind}) could not run: ${r.reason ?? ''}. ` +
      (step.kind === 'tap' || step.kind === 'inputText'
        ? 'If the bug is that this control is missing, add `assertVisible` for it right before.'
        : 'This is not a failed check of the app.'),
    at,
  );
}
