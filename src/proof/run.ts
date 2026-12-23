// One phase of a fix check, as the body of a background job: read the version, then reset, launch
// and run the frozen flow N times, then read the version again. Nothing here writes to the session's
// outcomes or findings: a failure of the before version is expected, so only the final state is
// recorded (src/proof/tool.ts).

import { readFileSync } from 'node:fs';
import type { Driver } from '../drivers/Driver.js';
import { queryVisibleNow, runFlow, visible, type FlowRunResult } from '../flows/run.js';
import { lookupFlowVar, resolveVars, type Flow } from '../flows/schema.js';
import { currentSignal, isAbortError, sleepOrCancel, throwIfCancelled } from '../lib/abortScope.js';
import { isForegroundOf } from '../lib/launchWait.js';
import { isSecureNode } from '../lib/redact.js';
import { crashBlock } from '../oracle/record.js';
import type { FindingRecord, MutationRecord, Session, SessionStore } from '../session/store.js';
import { adoptSnapshot } from '../snapshot/fresh.js';
import { isTextFieldClass, parseSnapshot } from '../snapshot/parse.js';
import { settle } from '../snapshot/settle.js';
import { appConnectedToMetro, readDevice, readVersion, steadyVersion, type IdentityTarget } from './identity.js';
import { judgeAttempt } from './judge.js';
import { prepareReset, type ProofReset, type Resetter } from './reset.js';
import { REPETITIONS, type ProofPhase, type VersionReading } from './state.js';
import type { ProofAttempt, ProofPhaseRecord } from './store.js';
import { finalQueries, firstActionIndex, flowVariableNames, startingAssertionIndex } from './validate.js';

/** How long the first screen may take to show up after a launch. */
const FIRST_SCREEN_MS = 20_000;
const MAX_FOUND_TEXTS = 12;

export interface PhaseRun {
  phase: ProofPhase;
  flow: Flow;
  target: IdentityTarget;
  reset: ProofReset;
  variables: Record<string, string>;
  fingerprints: Record<string, string>;
  consent: MutationRecord['consent'] & { payloadHash?: string };
  onProgress?: (text: string) => void;
  /** Called after each judged repetition, so a cancelled phase can still leave its failures behind. */
  onJudged?: (attempts: readonly ProofAttempt[], version: VersionReading) => void;
}

export interface PhaseOutcome {
  record: ProofPhaseRecord;
  warnings: string[];
  /** Medium findings of passing runs: real observations about the app under test. */
  findings: FindingRecord[];
  /** Timeline steps this phase wrote. */
  stepRange?: [number, number];
}

/** The session store with this run's notes and findings kept aside. */
function capturing(sessions: SessionStore, findings: FindingRecord[]): SessionStore {
  return new Proxy(sessions, {
    get(target, prop) {
      if (prop === 'addFinding') return (_s: Session, f: FindingRecord) => void findings.push(f);
      if (prop === 'addNote') return () => undefined;
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

const rethrowAbort = (e: unknown): void => {
  if (isAbortError(e, currentSignal())) throw e;
};

const isAndroid = (d: Driver): boolean => d.kind === 'direct' || d.kind === 'remote';

async function latestCrash(driver: Driver, appId: string): Promise<string | undefined> {
  if (!isAndroid(driver)) return undefined;
  try {
    return crashBlock(await driver.logcat(400, undefined, { buffer: 'crash' }), appId, true);
  } catch (e) {
    rethrowAbort(e);
    return undefined;
  }
}

/** True only when the app is installed on a device that answers and its process is not running. On
 *  iOS "running" means "in front", so the home screen has to be what is showing instead. */
async function processGone(driver: Driver, appId: string, findings: readonly FindingRecord[]): Promise<boolean> {
  if (!isAndroid(driver) && !findings.some((f) => f.kind === 'wrong_foreground_app' && f.severity === 'high')) return false;
  try {
    if (await driver.isRunning(appId)) return false;
    // `pidof` is missing on Android 5, and a failed call also reads as "not running": an app whose
    // window is in front is alive whatever it says.
    if (isAndroid(driver)) {
      const owner = await driver.foregroundOwner();
      if (owner === 'unknown' || isForegroundOf(owner, appId)) return false;
    }
    return (await driver.isInstalled(appId)) && !(await driver.isRunning(appId));
  } catch (e) {
    rethrowAbort(e);
    return false;
  }
}

/** Let a cold start reach its first screen. Only waits: the flow's own first check decides. */
async function awaitFirstScreen(session: Session, driver: Driver, run: PhaseRun): Promise<void> {
  try {
    const s = await settle(driver, { timeoutMs: 8000 });
    if (s.parsed && s.xml) adoptSnapshot(session, s.parsed);
    if (run.flow.setup.length) return;
    const first = run.flow.steps[startingAssertionIndex(run.flow)];
    if (first?.kind !== 'assertVisible' && first?.kind !== 'waitForVisible') return;
    const query = resolveVars(first.query, run.variables);
    if (query.missing.length || /=|^\/\//.test(query.out)) return; // a native selector: the step polls it itself
    const started = Date.now();
    const until = started + FIRST_SCREEN_MS;
    while (Date.now() < until) {
      const parsed = parseSnapshot(await driver.dumpXml());
      if (visible(parsed, query.out)) return;
      if (isAndroid(driver) && Date.now() - started > 3000 && !(await driver.isRunning(run.target.appId))) return; // it crashed
      await sleepOrCancel(500);
    }
  } catch (e) {
    rethrowAbort(e);
  }
}

/** Texts on the screen where the flow failed, from the dump saved with that step. */
function foundText(session: Session, r: FlowRunResult): string[] | undefined {
  if (session.sensitive || !r.stepRange) return undefined;
  const [from, to] = r.stepRange;
  const step = session.steps.find((s) => s.i >= from && s.i <= to && s.result === 'failed' && s.dumpUri);
  const path = step && session.artifacts.find((a) => a.uri === step.dumpUri)?.path;
  if (!path) return undefined;
  try {
    const texts = parseSnapshot(readFileSync(path, 'utf8'))
      .allNodes.filter((n) => !isSecureNode(n) && !isTextFieldClass(n.cls))
      .map((n) => (n.text || n.desc).replace(/\s+/g, ' ').trim().slice(0, 100))
      .filter(Boolean);
    return [...new Set(texts)].slice(0, MAX_FOUND_TEXTS);
  } catch {
    return undefined;
  }
}

/** Are all the final checks already true? Asked right before the first action. */
async function finalChecksHold(session: Session, driver: Driver, run: PhaseRun): Promise<boolean | 'unknown'> {
  try {
    for (const q of finalQueries(run.flow)) {
      const { out, missing } = resolveVars(q, run.variables);
      if (missing.length) return 'unknown';
      if (!(await queryVisibleNow(session, driver, out))) return false;
    }
    return true;
  } catch (e) {
    rethrowAbort(e);
    return 'unknown';
  }
}

/** Puts `${NAME}` back in place of each value, so no variable value is saved with the fix check. */
export function valueMasker(flow: Flow, variables: Record<string, string>): (s: string) => string {
  const known = flowVariableNames(flow)
    .map((name) => ({ name, value: lookupFlowVar(name, variables) ?? '' }))
    .filter((v) => v.value.trim().length >= 3)
    .sort((a, b) => b.value.length - a.value.length);
  return (s) => known.reduce((t, v) => t.split(v.value).join(`\${${v.name}}`), s);
}

export async function runPhase(sessions: SessionStore, session: Session, driver: Driver, run: PhaseRun): Promise<PhaseOutcome> {
  const { target, phase, flow } = run;
  const total = REPETITIONS[phase];
  const warnings = new Set<string>();
  const passFindings: FindingRecord[] = [];
  const attempts: ProofAttempt[] = [];
  const mask = valueMasker(flow, run.variables);
  const firstAction = firstActionIndex(flow);
  let stepRange: [number, number] | undefined;

  run.onProgress?.('reading the installed version');
  const [first, device] = await Promise.all([readVersion(target), readDevice(target.platform, target.device)]);
  let version: VersionReading = first;

  let resetter: Resetter | undefined;
  try {
    for (let n = 1; n <= total; n++) {
      throwIfCancelled();
      const started = Date.now();
      const giveUp = (reason: string) =>
        attempts.push({ outcome: 'inconclusive', reason: reason.slice(0, 900), evidenceUris: [], durationMs: Date.now() - started });
      const budget = sessions.budgetStop(session);
      if (budget) {
        giveUp(`the session budget ran out: ${budget}`);
        break;
      }
      const crashBefore = await latestCrash(driver, target.appId);
      run.onProgress?.(`run ${n} of ${total}: ${run.reset === 'clear_data' ? 'clearing app data and launching' : 'relaunching the app'}`);
      try {
        resetter ??= await prepareReset(sessions, session, driver, target, run.reset);
        await resetter.start();
      } catch (e) {
        rethrowAbort(e);
        giveUp(`the app could not be brought to its starting state: ${String((e as Error)?.message ?? e)}`);
        break;
      }
      await awaitFirstScreen(session, driver, run);
      if (version.known && version.kind === 'metro' && !(await appConnectedToMetro(target)))
        version = { known: false, reason: 'debug build, and the app did not show up as connected to Metro' };

      run.onProgress?.(`run ${n} of ${total}: running the flow`);
      const findings: FindingRecord[] = [];
      const store = capturing(sessions, findings);
      const labelled = { ...flow, name: `${flow.name} (${phase} ${n}/${total})` };
      let finalAtStart: boolean | 'unknown' = false;
      const r = await runFlow(store, session, driver, labelled, {
        variables: run.variables,
        mutationConsent: run.consent,
        beforeMainStep: async (i) => {
          if (i === firstAction) finalAtStart = await finalChecksHold(session, driver, run);
        },
      });
      if (r.stepRange) stepRange = [stepRange?.[0] ?? r.stepRange[0], r.stepRange[1]];
      throwIfCancelled();
      const crashAfter = await latestCrash(driver, target.appId);
      const verdict = judgeAttempt(
        {
          flow,
          result: r,
          findings,
          ...(crashAfter && crashAfter !== crashBefore ? { newCrash: crashAfter } : {}),
          processGone: await processGone(driver, target.appId, findings),
          reset: run.reset,
          phase,
          finalAtStart,
        },
        target.appId,
      );
      throwIfCancelled();
      const failedStep = r.steps.find((s) => s.index === r.failedAtStep);
      const uris = [failedStep?.screenshotUri, ...findings.flatMap((f) => [f.screenshotUri, f.logUri])].filter((u): u is string => !!u);
      const texts = verdict.outcome === 'pass' ? undefined : foundText(session, r);
      attempts.push({
        outcome: verdict.outcome,
        ...(verdict.key ? { key: verdict.key } : {}),
        reason: mask(verdict.reason).slice(0, 900),
        ...(verdict.step ? { step: mask(verdict.step).slice(0, 380) } : {}),
        ...(verdict.failureCode ? { failureCode: verdict.failureCode } : {}),
        ...(texts?.length ? { foundText: texts.map((x) => mask(x).slice(0, 120)) } : {}),
        evidenceUris: [...new Set(uris)].slice(0, 10),
        durationMs: Date.now() - started,
      });
      run.onJudged?.(attempts, version);
      const teardown = r.steps.find((s) => s.phase === 'teardown' && !s.ok);
      if (teardown) warnings.add(`${phase}: teardown step ${teardown.index} (${teardown.kind}) failed`);
      const odd = verdict.outcome === 'pass' ? findings.find((f) => f.layer === 'app') : undefined;
      if (odd) warnings.add(`${phase}: the flow passed, but the app also showed: ${odd.detail}`);
      if (verdict.outcome === 'pass') passFindings.push(...findings.filter((f) => f.severity !== 'high'));
      if (verdict.outcome === 'inconclusive') break; // more runs can't settle it
    }
  } finally {
    const stranded = await resetter?.finish();
    if (stranded) {
      const msg = `${target.appId} could not be reinstalled. Its .app is kept at ${stranded}`;
      warnings.add(msg);
      sessions.addEnvChange(session, msg);
    }
  }
  if (version.known) version = steadyVersion(version, await readVersion(target));
  throwIfCancelled();
  return {
    record: {
      at: new Date().toISOString(),
      sessionId: session.id,
      device: target.device,
      deviceLabel: device.label.slice(0, 200),
      ...(device.key ? { deviceKey: device.key.slice(0, 500) } : {}),
      version,
      attempts,
      variables: run.fingerprints,
    },
    warnings: [...warnings],
    findings: passFindings,
    ...(stepRange ? { stepRange } : {}),
  };
}
