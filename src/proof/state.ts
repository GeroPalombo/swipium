// Fix check verdict: the same frozen flow run on two app versions. `before` is the version that has
// the bug and `after` the changed one: they name versions, not moments, so either can run first.
// Everything here is pure; src/proof/run.ts produces the input.

export const PROOF_STATES = [
  'reproduced',
  'not_reproduced',
  'fixed',
  'passes_now',
  'not_fixed',
  'different_failure',
  'flaky',
  'inconclusive',
] as const;
export type ProofState = (typeof PROOF_STATES)[number];
export type ProofPhase = 'before' | 'after';

/** Repetitions per phase: the bug must fail 2 of 2, the fix must pass 3 of 3. */
export const REPETITIONS: Readonly<Record<ProofPhase, number>> = { before: 2, after: 3 };

/** Said wherever a result is shown. */
export const NOT_CAUSE = 'This does not prove the cause: it compares two versions of the app, not two versions of the code.';

export type AttemptOutcome = 'pass' | 'fail' | 'inconclusive';

/** What decides the verdict of one repetition. `key` identifies the failure: the assertion step plus
 *  its failure code, or a stable crash signature. */
export interface AttemptVerdict {
  outcome: AttemptOutcome;
  key?: string;
  reason?: string;
}

/** Which app was tested. `known:false` when it could not be read or changed during the phase. */
export type VersionReading =
  { known: true; kind: 'apk' | 'app' | 'metro'; hash: string; label?: string } | { known: false; reason: string };

export interface PhaseInput {
  attempts: readonly AttemptVerdict[];
  version: VersionReading;
  /** Stable description of the device model and system image; absent when unreadable. */
  deviceKey?: string;
  /** An earlier run of this phase ended the other way, on this 'same' version or on one that can't
   *  be told apart from it ('unknown'). */
  conflictsWithEarlierRun?: 'same' | 'unknown';
}

export type PhaseVerdict =
  { kind: 'passed' } | { kind: 'failed'; key: string } | { kind: 'flaky'; reason: string } | { kind: 'inconclusive'; reason: string };

/** One phase on its own. A mix of pass and fail (or of two failures) is flaky even when another
 *  repetition could not be judged; an incomplete phase is never a pass or a failure. */
export function phaseVerdict(phase: ProofPhase, attempts: readonly AttemptVerdict[]): PhaseVerdict {
  const passes = attempts.filter((a) => a.outcome === 'pass').length;
  const keys = new Set(attempts.filter((a) => a.outcome === 'fail').map((a) => a.key ?? ''));
  if (passes && keys.size) return { kind: 'flaky', reason: `${passes} of ${attempts.length} runs passed and the rest did not` };
  if (keys.size > 1) return { kind: 'flaky', reason: 'the runs failed in different ways' };
  const unclear = attempts.find((a) => a.outcome === 'inconclusive');
  if (unclear) return { kind: 'inconclusive', reason: unclear.reason ?? 'a run could not be judged' };
  const need = REPETITIONS[phase];
  if (attempts.length < need) return { kind: 'inconclusive', reason: `only ${attempts.length} of ${need} runs finished` };
  if (passes) return { kind: 'passed' };
  const key = [...keys][0];
  return key ? { kind: 'failed', key } : { kind: 'inconclusive', reason: 'the failure could not be identified' };
}

/** What a phase leaves in the history. A run that failed counts even when the phase was cancelled or
 *  ended inconclusive, so stopping a failing phase and trying again can't hide the failure. */
export function historyVerdict(phase: ProofPhase, attempts: readonly AttemptVerdict[]): PhaseVerdict['kind'] {
  const kind = phaseVerdict(phase, attempts).kind;
  return kind === 'inconclusive' && attempts.some((a) => a.outcome === 'fail') ? 'failed' : kind;
}

export type VersionRelation = 'different' | 'same' | 'unknown';

/** Two versions are only comparable when both were read the same way. */
export function versionRelation(a: VersionReading | undefined, b: VersionReading | undefined): { relation: VersionRelation; why?: string } {
  if (!a || !b) return { relation: 'unknown', why: 'one of the versions was not tested' };
  if (!a.known) return { relation: 'unknown', why: `the before version could not be verified (${a.reason})` };
  if (!b.known) return { relation: 'unknown', why: `the after version could not be verified (${b.reason})` };
  if (a.kind !== b.kind)
    return { relation: 'unknown', why: 'the two versions load their code in different ways, so they cannot be compared' };
  return { relation: a.hash === b.hash ? 'same' : 'different' };
}

export interface ProofDecision {
  state: ProofState;
  reason: string;
}

/**
 * The state of a fix check. A failure on the after version always wins over any doubt about the
 * versions, and `fixed` needs every condition at once: before failed 2 of 2 the same way, after
 * passed 3 of 3, both versions read and different, the same kind of device, and no contradicting run.
 * `comparable:false` (another platform or app) is always inconclusive.
 */
export function decideProof(input: { before?: PhaseInput; after?: PhaseInput; comparable?: boolean }): ProofDecision {
  const { before, after } = input;
  if (input.comparable === false) return { state: 'inconclusive', reason: 'before and after did not run on the same platform and app' };
  const b = before ? phaseVerdict('before', before.attempts) : undefined;
  const a = after ? phaseVerdict('after', after.attempts) : undefined;
  if (!a) {
    if (!b) return { state: 'inconclusive', reason: 'nothing has run yet' };
    switch (b.kind) {
      case 'failed':
        return { state: 'reproduced', reason: 'the flow failed 2 of 2 times in the same way on the before version' };
      case 'passed':
        return { state: 'not_reproduced', reason: 'the flow passed 2 of 2 times on the before version, so it does not show the bug' };
      default:
        return { state: b.kind, reason: `before: ${b.reason}` };
    }
  }
  if (a.kind === 'flaky' || a.kind === 'inconclusive') return { state: a.kind, reason: `after: ${a.reason}` };
  if (a.kind === 'failed') {
    if (b?.kind === 'failed')
      return b.key === a.key
        ? { state: 'not_fixed', reason: 'the after version fails in the same way as the before version' }
        : { state: 'different_failure', reason: 'the after version fails, but in a different way than the before version' };
    if (b?.kind === 'passed')
      return { state: 'different_failure', reason: 'the before version passes and the after version fails: this looks like a new failure' };
    return {
      state: 'not_fixed',
      reason: `the after version fails, and ${b ? 'the before run gave no clear failure' : 'there is no before run'} to compare it with`,
    };
  }
  if (after!.conflictsWithEarlierRun === 'same')
    return {
      state: 'flaky',
      reason:
        'after: it passes now, but an earlier run of this same version failed. The bug is intermittent, or something outside the app changed',
    };
  const passesNow = (why: string): ProofDecision => ({ state: 'passes_now', reason: `the after version passes 3 of 3 times, but ${why}` });
  if (!before || !b) return passesNow('the bug was not reproduced on an earlier version (there is no before run)');
  if (b.kind === 'passed') return passesNow('the before version passes too, so the flow does not show the bug');
  if (b.kind !== 'failed') return passesNow(`the before run is ${b.kind} (${b.reason})`);
  const versions = versionRelation(before.version, after!.version);
  if (versions.relation === 'same') return passesNow('both runs used the same app. Same app: was it a server change?');
  if (versions.relation === 'unknown') return passesNow(versions.why ?? 'the versions could not be compared');
  if (before.conflictsWithEarlierRun)
    return passesNow('the before version has both passed and failed this flow, so the bug is intermittent');
  if (after!.conflictsWithEarlierRun) return passesNow('an earlier run failed, and it was or may have been on this same version');
  if (!before.deviceKey || !after!.deviceKey) return passesNow('the devices could not be compared');
  if (before.deviceKey !== after!.deviceKey) return passesNow('the two runs used different kinds of device');
  return { state: 'fixed', reason: 'the before version failed 2 of 2 times and a different version passes 3 of 3 times' };
}
