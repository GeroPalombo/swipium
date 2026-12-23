// The fix-check verdict (src/proof/state.ts): every combination of the two phases, versions,
// devices and earlier runs. `fixed` must need all its conditions at once.

import { describe, expect, it } from 'vitest';
import {
  historyVerdict,
  decideProof,
  phaseVerdict,
  versionRelation,
  type AttemptVerdict,
  type PhaseInput,
  type VersionReading,
} from '../src/proof/state.js';

const pass: AttemptVerdict = { outcome: 'pass' };
const A: AttemptVerdict = { outcome: 'fail', key: 'assert:a' };
const B: AttemptVerdict = { outcome: 'fail', key: 'crash:b' };
const unclear: AttemptVerdict = { outcome: 'inconclusive', reason: 'device gone' };

const v1: VersionReading = { known: true, kind: 'apk', hash: '1' };
const v2: VersionReading = { known: true, kind: 'apk', hash: '2' };
const metro: VersionReading = { known: true, kind: 'metro', hash: '3' };
const none: VersionReading = { known: false, reason: 'not readable' };

const phase = (attempts: AttemptVerdict[], version: VersionReading, extra: Partial<PhaseInput> = {}): PhaseInput => ({
  attempts,
  version,
  deviceKey: 'pixel',
  ...extra,
});
const before = {
  missing: undefined,
  failed: [A, A],
  passed: [pass, pass],
  mixed: [A, pass],
  twoFailures: [A, B],
  unclear: [A, unclear],
  short: [A],
  empty: [],
} as const;
const after = {
  passed: [pass, pass, pass],
  failedSame: [A, A, A],
  failedOther: [B, B, B],
  mixed: [pass, A, pass],
  mixedAndUnclear: [pass, A, unclear],
  twoFailures: [A, B, A],
  unclear: [pass, unclear],
  short: [pass, pass],
  shortFail: [A, A],
} as const;

describe('phaseVerdict', () => {
  it.each([
    ['before', [A, A], 'failed'],
    ['before', [pass, pass], 'passed'],
    ['before', [A, pass], 'flaky'],
    ['before', [A, B], 'flaky'],
    ['before', [A], 'inconclusive'],
    ['before', [], 'inconclusive'],
    ['before', [unclear], 'inconclusive'],
    ['after', [pass, pass], 'inconclusive'],
    ['after', [pass, pass, pass], 'passed'],
    ['after', [pass, A, unclear], 'flaky'],
    ['after', [{ outcome: 'fail' }, { outcome: 'fail' }, { outcome: 'fail' }], 'inconclusive'],
  ] as Array<['before' | 'after', AttemptVerdict[], string]>)('%s %j is %s', (p, attempts, kind) => {
    expect(phaseVerdict(p, attempts).kind).toBe(kind);
  });
});

describe('decideProof: before only', () => {
  it.each([
    ['failed', 'reproduced'],
    ['passed', 'not_reproduced'],
    ['mixed', 'flaky'],
    ['twoFailures', 'flaky'],
    ['unclear', 'inconclusive'],
    ['short', 'inconclusive'],
    ['empty', 'inconclusive'],
  ] as const)('%s is %s', (k, state) => {
    expect(decideProof({ before: phase([...before[k]], v1) }).state).toBe(state);
  });
  it('nothing run is inconclusive', () => expect(decideProof({}).state).toBe('inconclusive'));
});

describe('decideProof: every before x after x version combination', () => {
  const expected: Record<keyof typeof after, (b: keyof typeof before) => string> = {
    passed: (b) => (b === 'failed' ? 'FIXED_IF_DIFFERENT' : 'passes_now'),
    failedSame: (b) => (b === 'passed' ? 'different_failure' : 'not_fixed'),
    failedOther: (b) => (b === 'failed' || b === 'passed' ? 'different_failure' : 'not_fixed'),
    mixed: () => 'flaky',
    mixedAndUnclear: () => 'flaky',
    twoFailures: () => 'flaky',
    unclear: () => 'inconclusive',
    short: () => 'inconclusive',
    shortFail: () => 'inconclusive',
  };
  const versions: Array<[string, VersionReading, VersionReading, boolean]> = [
    ['different', v1, v2, true],
    ['same', v1, v1, false],
    ['before unknown', none, v2, false],
    ['after unknown', v1, none, false],
    ['read differently', v1, metro, false],
  ];
  for (const b of Object.keys(before) as Array<keyof typeof before>)
    for (const a of Object.keys(after) as Array<keyof typeof after>)
      for (const [name, vb, va, different] of versions)
        it(`${b} > ${a}, versions ${name}`, () => {
          const ba = before[b];
          const d = decideProof({ ...(ba ? { before: phase([...ba], vb) } : {}), after: phase([...after[a]], va) });
          const want = expected[a](b);
          expect(d.state).toBe(want === 'FIXED_IF_DIFFERENT' ? (different ? 'fixed' : 'passes_now') : want);
          expect(d.reason).toBeTruthy();
        });
});

describe('decideProof: one missing condition is never fixed', () => {
  const b = (x: Partial<PhaseInput> = {}) => phase([A, A], v1, x);
  const a = (x: Partial<PhaseInput> = {}) => phase([pass, pass, pass], v2, x);
  it('all conditions met is fixed', () => expect(decideProof({ before: b(), after: a() }).state).toBe('fixed'));
  it.each([
    ['another platform or app', { before: b(), after: a(), comparable: false }, 'inconclusive'],
    ['another kind of device', { before: b(), after: a({ deviceKey: 'tablet' }) }, 'passes_now'],
    ['unreadable device', { before: b({ deviceKey: undefined }), after: a() }, 'passes_now'],
    ['before also passed on that version', { before: b({ conflictsWithEarlierRun: 'same' }), after: a() }, 'passes_now'],
    ['after failed earlier on that version', { before: b(), after: a({ conflictsWithEarlierRun: 'same' }) }, 'flaky'],
    ['after failed earlier on an unknown version', { before: b(), after: a({ conflictsWithEarlierRun: 'unknown' }) }, 'passes_now'],
  ] as const)('%s', (_n, input, state) => expect(decideProof(input).state).toBe(state));
  it('a failure wins over an unverifiable version', () => {
    expect(decideProof({ before: phase([A, A], none), after: phase([A, A, A], none) }).state).toBe('not_fixed');
  });
  it('says "same app" when nothing was installed in between', () => {
    expect(decideProof({ before: b(), after: phase([pass, pass, pass], v1) }).reason).toMatch(/Same app: was it a server change\?/);
  });
  it('versions read in different ways are not comparable', () => expect(versionRelation(v1, metro).relation).toBe('unknown'));
});

describe('historyVerdict', () => {
  const fail = { outcome: 'fail' as const, key: 'k' };
  const unclear = { outcome: 'inconclusive' as const, reason: 'device gone' };
  it('keeps a failure from an unfinished phase', () => {
    expect(historyVerdict('after', [fail])).toBe('failed');
    expect(historyVerdict('after', [fail, unclear])).toBe('failed');
    expect(historyVerdict('after', [{ outcome: 'pass' }, fail])).toBe('flaky');
  });
  it('does not make up a verdict without a failure', () => {
    expect(historyVerdict('after', [{ outcome: 'pass' }])).toBe('inconclusive');
    expect(historyVerdict('after', [unclear])).toBe('inconclusive');
  });
});
