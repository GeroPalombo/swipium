// .swipium/proofs/<proofId>.json: the frozen flow and what each phase saw, so the second phase can
// run days later or after a server restart. No variable values are saved. The file is local and
// editable: checks here catch mistakes and damage, they are not a signature.

import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ensureGitignored } from '../lib/gitignore.js';
import { withFileLock } from '../lib/lockfile.js';
import { assertNoSymlinkUnder, mkdirNoFollow, readFileNoFollow, writeFileAtomicNoFollow } from '../lib/noFollowFs.js';
import { redactDeep, type Redactor } from '../lib/redact.js';
import {
  decideProof,
  historyVerdict,
  phaseVerdict,
  versionRelation,
  type AttemptVerdict,
  type PhaseInput,
  type ProofDecision,
  type ProofPhase,
  type VersionReading,
} from './state.js';
import { frozenHash } from './validate.js';

const PROOF_ID_RE = /^p_[0-9a-f]{8}$/;
const MAX_PROOF_BYTES = 1024 * 1024;
const MAX_HISTORY = 20;

const text = (max: number) => z.string().max(max);
const VersionSchema = z.discriminatedUnion('known', [
  z.object({
    known: z.literal(true),
    kind: z.enum(['apk', 'app', 'metro']),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    label: text(200).optional(),
  }),
  z.object({ known: z.literal(false), reason: text(500) }),
]);
const AttemptSchema = z.object({
  outcome: z.enum(['pass', 'fail', 'inconclusive']),
  /** Failure identity (assertion step + code, or crash signature). */
  key: text(400).optional(),
  reason: text(1000).optional(),
  /** The step that decided it, e.g. `5. assertVisible "Welcome"`. */
  step: text(400).optional(),
  failureCode: text(80).optional(),
  /** Text on screen when it failed. */
  foundText: z.array(text(120)).max(12).optional(),
  evidenceUris: z.array(text(500)).max(10),
  durationMs: z.number(),
});
const PhaseSchema = z.object({
  at: text(40),
  sessionId: text(200),
  device: text(200),
  deviceLabel: text(200),
  deviceKey: text(500).optional(),
  version: VersionSchema,
  attempts: z.array(AttemptSchema).max(10),
  variables: z.record(z.string(), z.string().regex(/^[0-9a-f]{16}$/)),
});
const RunSchema = z.object({
  phase: z.enum(['before', 'after']),
  at: text(40),
  verdict: z.enum(['passed', 'failed', 'flaky', 'inconclusive']),
  version: VersionSchema,
});
const ProofSchema = z.object({
  schemaVersion: z.literal(1),
  proofId: z.string().regex(PROOF_ID_RE),
  createdAt: text(40),
  flowName: text(500),
  flowYaml: z.string().max(512 * 1024),
  assets: z.array(z.object({ path: text(1000), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).max(200),
  flowHash: z.string().regex(/^[0-9a-f]{64}$/),
  platform: z.enum(['android', 'ios']),
  appId: text(300),
  reset: z.enum(['none', 'clear_data']),
  issueId: text(200).optional(),
  salt: z.string().regex(/^[0-9a-f]{32}$/),
  before: PhaseSchema.optional(),
  after: PhaseSchema.optional(),
  /** Every finished phase run, latest last, so a repeated run is never hidden. */
  runs: z.array(RunSchema).max(MAX_HISTORY),
  warnings: z.array(text(1000)).max(20),
});

export type Proof = z.infer<typeof ProofSchema>;
export type ProofPhaseRecord = z.infer<typeof PhaseSchema>;
export type ProofAttempt = z.infer<typeof AttemptSchema>;

export const newProofId = (): string => `p_${randomBytes(4).toString('hex')}`;
export const newSalt = (): string => randomBytes(16).toString('hex');
export const isProofId = (id: string): boolean => PROOF_ID_RE.test(id);

const proofsDir = (root: string) => join(root, '.swipium', 'proofs');
const proofPath = (root: string, id: string) => join(proofsDir(root), `${id}.json`);
export const proofRelPath = (id: string): string => `.swipium/proofs/${id}.json`;

export type LoadedProof = { proof: Proof } | { error: string };

/** Read a saved proof. Any problem (bad id, missing, symlink, damaged, edited flow) is an `error`. */
export function loadProof(root: string, id: string): LoadedProof {
  if (!isProofId(id)) return { error: 'a proofId looks like p_1a2b3c4d' };
  const path = proofPath(root, id);
  let raw: string | undefined;
  try {
    assertNoSymlinkUnder(root, path, 'refusing to read it');
    const st = statSync(path, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.size > MAX_PROOF_BYTES)) return { error: `${proofRelPath(id)} is not a readable proof file` };
    raw = readFileNoFollow(root, path);
  } catch {
    return { error: `${proofRelPath(id)} could not be read (a symlink, or no permission)` };
  }
  if (raw === undefined) return { error: `there is no fix check ${id} in this project` };
  let parsed: ReturnType<typeof ProofSchema.safeParse>;
  try {
    parsed = ProofSchema.safeParse(JSON.parse(raw));
  } catch {
    return { error: `${proofRelPath(id)} is damaged (not valid JSON)` };
  }
  if (!parsed.success || parsed.data.proofId !== id) return { error: `${proofRelPath(id)} is damaged (unexpected content)` };
  if (frozenHash(parsed.data) !== parsed.data.flowHash)
    return { error: `the flow in ${proofRelPath(id)} was changed after the first run, so the two versions would not get the same test` };
  return { proof: parsed.data };
}

/** Add a finished phase (it replaces an earlier run of the same phase) and save. `movedUris`: evidence
 *  of the other phase that was copied into this session. Taken under a lock
 *  on the current file, so another process finishing the other phase is not overwritten. */
export function savePhase(
  root: string,
  base: Proof,
  phase: ProofPhase,
  record: ProofPhaseRecord,
  warnings: string[],
  redact: Redactor,
  movedUris: ReadonlyMap<string, string> = new Map(),
): Proof {
  ensureGitignored(root);
  mkdirNoFollow(root, proofsDir(root));
  const path = proofPath(root, base.proofId);
  assertNoSymlinkUnder(root, `${path}.lock`);
  return withFileLock(`${path}.lock`, () => {
    const now = loadProof(root, base.proofId);
    const isNew = !base.before && !base.after;
    // A proof that vanished or was damaged during the run is not silently rebuilt over.
    if ('error' in now && !isNew) throw new Error(now.error);
    const current = 'proof' in now ? now.proof : base;
    if (current.flowHash !== base.flowHash) throw new Error('the fix check was replaced while this phase was running');
    // Only free text is redacted: rewriting a hash, a failure key or a URI would break them.
    const clean: ProofPhaseRecord = {
      ...record,
      attempts: record.attempts.map((a) => ({ ...a, ...redactDeep({ reason: a.reason, step: a.step, foundText: a.foundText }, redact) })),
    };
    const other = phase === 'before' ? 'after' : 'before';
    const kept = current[other];
    const next: Proof = {
      ...current,
      ...(base.issueId ? { issueId: base.issueId } : {}),
      ...(kept && movedUris.size
        ? {
            [other]: {
              ...kept,
              attempts: kept.attempts.map((a) => ({ ...a, evidenceUris: a.evidenceUris.map((u) => movedUris.get(u) ?? u) })),
            },
          }
        : {}),
      [phase]: clean,
      runs: [...current.runs, { phase, at: clean.at, verdict: historyVerdict(phase, clean.attempts), version: clean.version }].slice(
        -MAX_HISTORY,
      ),
      warnings: [...new Set([...current.warnings, ...redactDeep(warnings, redact)])].slice(-20),
    };
    const valid = ProofSchema.parse(next);
    writeFileAtomicNoFollow(root, path, `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600 });
    return valid;
  });
}

/** Keep the failure of a cancelled phase in the history of a saved fix check. The phases themselves
 *  stay as they were. Without a failed run, or before anything was saved, there is nothing to keep. */
export function saveCancelledFailure(
  root: string,
  base: Proof,
  phase: ProofPhase,
  attempts: readonly AttemptVerdict[],
  version: VersionReading,
): void {
  const verdict = historyVerdict(phase, attempts);
  if ((!base.before && !base.after) || (verdict !== 'failed' && verdict !== 'flaky')) return;
  const path = proofPath(root, base.proofId);
  assertNoSymlinkUnder(root, `${path}.lock`);
  withFileLock(`${path}.lock`, () => {
    const now = loadProof(root, base.proofId);
    if (!('proof' in now) || now.proof.flowHash !== base.flowHash) return;
    const runs = [...now.proof.runs, { phase, at: new Date().toISOString(), verdict, version }].slice(-MAX_HISTORY);
    writeFileAtomicNoFollow(root, path, `${JSON.stringify(ProofSchema.parse({ ...now.proof, runs }), null, 2)}\n`, { mode: 0o600 });
  });
}

/** Did an earlier run of this phase, on this version or on one that can't be told apart from it, end
 *  the other way (passed against failed), or as flaky? */
function conflicts(proof: Proof, phase: ProofPhase): PhaseInput['conflictsWithEarlierRun'] {
  const rec = proof[phase];
  if (!rec) return undefined;
  const now = phaseVerdict(phase, rec.attempts).kind;
  const opposite = proof.runs.filter((r) => r.verdict !== 'inconclusive' && r.verdict !== now);
  const relation = (r: (typeof opposite)[number]) => versionRelation(r.version, rec.version).relation;
  const relations: string[] = opposite.filter((r) => r.phase === phase).map(relation);
  // The same version tested under the other name counts too: it makes the bug intermittent.
  if (opposite.some((r) => r.phase !== phase && relation(r) === 'same')) relations.push(phase === 'before' ? 'same' : 'unknown');
  return relations.includes('same') ? 'same' : relations.includes('unknown') ? 'unknown' : undefined;
}

/** The verdict of a saved proof, always recomputed from its phases. */
export function proofDecision(proof: Proof): ProofDecision {
  const input = (phase: ProofPhase): PhaseInput | undefined => {
    const r = proof[phase];
    return r && { attempts: r.attempts, version: r.version, deviceKey: r.deviceKey, conflictsWithEarlierRun: conflicts(proof, phase) };
  };
  return decideProof({ before: input('before'), after: input('after') });
}
