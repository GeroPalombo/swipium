// qa_flow_run { prove }: check a fix by running one frozen flow on the version that has the bug
// (before) and on the changed one (after). This file validates the call, asks for one consent per
// phase, and starts the job; src/proof/run.ts drives the device and src/proof/state.ts decides.

import { existsSync, readFileSync, statSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { consumeConsent, requireConsent } from '../consent/consent.js';
import type { Driver } from '../drivers/Driver.js';
import { lookupFlowVar, missingVarMessage, parseFlow, resolveVars, SECRET_VAR_NAME, type Flow } from '../flows/schema.js';
import { loadFlowSource } from '../flows/source.js';
import { FIXABLE_STATES, markFixed, verifyFixed } from '../issues/index.js';
import { findRecord, getIndex } from '../issues/store.js';
import { runWithSignal } from '../lib/abortScope.js';
import { log } from '../lib/logger.js';
import { makeRedactor } from '../lib/redact.js';
import { qaError, qaOk, qaStop, unknownSessionError } from '../lib/result.js';
import { stableHash } from '../lib/stableHash.js';
import type { FailureCode } from '../oracle/failures.js';
import { failCrashedJob } from '../orchestration/jobCrash.js';
import { generateSessionReport } from '../services/report.js';
import { blockedDeviceResult, getDriver } from '../session/attach.js';
import { startProgress } from '../session/progress.js';
import type { JobRecord, MutationRecord, Session, SessionStore, TestNote } from '../session/store.js';
import { flowMutationAffects, flowMutationRisk, mutationCommandLines } from '../tools/flow.js';
import { jobPollCall } from '../tools/jobs.js';
import type { IdentityTarget } from './identity.js';
import { fixCheckMarkdown, fixCheckView, STATE_TITLES } from './render.js';
import { clearDataProblem, leftoverCopy, resetCommands, type ProofReset } from './reset.js';
import { runPhase, type PhaseOutcome, type PhaseRun } from './run.js';
import { NOT_CAUSE, REPETITIONS, type AttemptVerdict, type ProofPhase, type ProofState, type VersionReading } from './state.js';
import { loadProof, newProofId, newSalt, proofDecision, proofRelPath, saveCancelledFailure, savePhase, type Proof } from './store.js';
import { emptyFinalCheck, flowAssets, flowVariableNames, frozenHash, proofFlowProblems, variableFingerprints } from './validate.js';

export interface ProofArgs {
  mode?: 'plan' | 'run';
  sessionId?: string;
  flow?: string;
  flowYaml?: string;
  variables?: Record<string, string>;
  repeat?: number;
  consentId?: string;
  approve?: boolean;
  prove?: ProofPhase;
  proofId?: string;
  reset?: ProofReset;
  issueId?: string;
}

const refuse = (what: string, failureCode: FailureCode, nextSteps: string[], extra?: Record<string, unknown>): CallToolResult =>
  qaError({ what, changedState: false, retrySafe: true, failureCode, nextSteps }, extra);
/** Refusals that are also the answer to "is it fixed?": nobody could tell. */
const INCONCLUSIVE = { state: 'inconclusive' satisfies ProofState };

/** The issue a `fixed` result will close, checked before anything runs. Read-only. */
function issueProblem(root: string, issueId: string): string | undefined {
  try {
    const rec = findRecord(getIndex(root, new Date().toISOString()), { issueId });
    if (!rec) return `there is no issue ${issueId} in this project`;
    if (rec.state !== 'fixed' && !FIXABLE_STATES.includes(rec.state))
      return `issue ${issueId} is "${rec.state}", so it cannot be marked fixed`;
    return undefined;
  } catch (e) {
    return `the issue log could not be read (${String((e as Error)?.message ?? e).slice(0, 160)})`;
  }
}

const missingVariables = (flow: Flow, vars: Record<string, string>): string[] =>
  flowVariableNames(flow).filter((n) => lookupFlowVar(n, vars) == null);

/** A running job that uses this device: in this session, or in another session of this server. */
function busyJob(sessions: SessionStore, session: Session, device: string): CallToolResult | undefined {
  for (const s of [session, ...sessions.list().filter((o) => o.id !== session.id && o.device === device)])
    for (const j of s.jobs.values())
      if (j.status === 'running')
        return refuse(
          `Job ${j.jobId} (${j.kind}) is still using ${s === session ? "this session's device" : `${device} in session ${s.id}`}`,
          'INVALID_ARGUMENT',
          [`Wait for it with ${jobPollCall(s.id, j.jobId)}, or stop it with qa_job_cancel.`],
        );
  return undefined;
}

/** How to test a login without deleting data. The reset is frozen, so it takes a new fix check. */
const LOG_OUT_INSTEAD =
  'Use reset:"none" and log out at the end of the flow, so every run starts on the login screen: add `teardown: [{ tap: "Log out" }]` (it also runs after a failure). Or test a release build with reset:"clear_data".';

/** Steps that count against the session's action budget, over every repetition. */
function plannedActions(flow: Flow, times: number): number {
  const acting = new Set(['tap', 'tapAt', 'tapImage', 'inputText', 'swipe', 'scrollTo', 'press', 'openUrl']);
  return [...flow.setup, ...flow.steps, ...flow.teardown].filter((s) => acting.has(s.kind)).length * times;
}

export async function handleProof(sessions: SessionStore, args: ProofArgs, notes: string[] = []): Promise<CallToolResult> {
  const { prove: phase, sessionId } = args;
  if (args.mode === 'plan')
    return refuse('prove runs the flow on a device; it has no plan mode', 'INVALID_ARGUMENT', [
      'Drop mode, or drop prove to preview the flow.',
    ]);
  if (!phase)
    return refuse('proofId, reset and issueId only apply together with prove', 'INVALID_ARGUMENT', [
      'Pass prove:"before" (the version with the bug) or prove:"after" (the changed version).',
    ]);
  if (args.proofId && (args.flow !== undefined || args.flowYaml !== undefined))
    return refuse('A fix check keeps the flow of its first run, so it does not take another one', 'INVALID_ARGUMENT', [
      'Drop flow/flowYaml to run the saved flow, or drop proofId to start a new fix check with this one.',
    ]);
  if (args.repeat !== undefined) notes.push('repeat ignored: a fix check always runs 2 times before and 3 times after');

  // ---- session, device and app ----
  const session = sessionId ? sessions.get(sessionId) : undefined;
  if (sessionId && !session) return unknownSessionError(sessionId);
  if (!session)
    return refuse('prove needs a sessionId with a prepared device', 'INVALID_ARGUMENT', [
      'Call qa_start_session and qa_prepare_target first.',
    ]);
  const { driver, blocked } = await getDriver(session);
  const device = session.device ?? driver?.currentDevice();
  if (!driver || !device) {
    const refused = blockedDeviceResult(blocked);
    if (refused) return refused;
    return refuse(
      'No device attached to this session',
      'NO_DEVICE',
      ['Call qa_prepare_target / qa_prepare_ios_target first, then retry.'],
      INCONCLUSIVE,
    );
  }
  if (driver.kind === 'simulator')
    return refuse('A fix check reads the screen, and this iOS session has no WebDriverAgent', 'BACKEND_UNSUPPORTED', [
      'Attach WDA with qa_wda { action:"setup" }, then retry.',
    ]);
  const appId = session.appId;
  if (!appId)
    return refuse('This session has no app yet', 'INVALID_ARGUMENT', ['Prepare the app under test with qa_prepare_target first.']);
  const target: IdentityTarget = { platform: driver.kind === 'wda' ? 'ios' : 'android', device, appId, root: session.root };
  const busy = busyJob(sessions, session, device);
  if (busy) return busy;

  // ---- the frozen flow ----
  let base: Proof;
  let flow: Flow;
  if (args.proofId) {
    const loaded = loadProof(session.root, args.proofId);
    if ('error' in loaded)
      return refuse(`Fix check not usable: ${loaded.error}`, 'INVALID_ARGUMENT', [
        'Check the proofId, or start a new fix check with flowYaml.',
      ]);
    base = loaded.proof;
    if (base.platform !== target.platform || base.appId !== appId)
      return refuse(
        `This fix check is for ${base.appId} on ${base.platform}, and the session has ${appId} on ${target.platform}`,
        'INVALID_ARGUMENT',
        ['Prepare the same app on the same platform for both runs.'],
        INCONCLUSIVE,
      );
    if (args.reset && args.reset !== base.reset)
      return refuse(`This fix check uses reset:"${base.reset}" for both runs`, 'INVALID_ARGUMENT', [
        'Drop reset, or start a new fix check.',
      ]);
    const parsed = parseFlow(base.flowYaml).flow;
    if (!parsed) return refuse('The saved flow is no longer valid', 'INVALID_FLOW', ['Start a new fix check with flowYaml.']);
    flow = parsed;
  } else {
    const src = loadFlowSource(session.root, args.flow, args.flowYaml);
    if (src.error || !src.yamlText)
      return refuse(src.error ?? 'Flow could not be loaded', src.errorCode ?? 'FLOW_NOT_FOUND', [
        'Pass flowYaml, or the name of a saved flow.',
      ]);
    const parsed = parseFlow(src.yamlText);
    if (!parsed.flow)
      return qaError(
        {
          what: 'Flow is invalid',
          changedState: false,
          retrySafe: true,
          failureCode: 'INVALID_FLOW',
          nextSteps: ['Fix the listed errors.'],
        },
        { errors: parsed.errors },
      );
    flow = parsed.flow;
    base = {
      schemaVersion: 1,
      proofId: newProofId(),
      createdAt: new Date().toISOString(),
      flowName: flow.name.slice(0, 500),
      flowYaml: src.yamlText,
      assets: [],
      flowHash: '',
      platform: target.platform,
      appId,
      reset: args.reset ?? 'none',
      salt: newSalt(),
      runs: [],
      warnings: [],
    };
  }
  if (flow.appId && flow.appId !== appId)
    return refuse(`The flow is for ${flow.appId}, but the app under test in this session is ${appId}`, 'INVALID_ARGUMENT', [
      'Prepare that app first, or remove appId from the flow. A fix check only touches the app under test.',
    ]);
  const problems = proofFlowProblems(flow, base.flowYaml, session.secrets);
  if (Buffer.byteLength(base.flowYaml) > 512 * 1024) problems.push('The flow is too large (512 KB at most).');
  if (problems.length)
    return qaError(
      {
        what: `This flow cannot back a fix check: ${problems[0]}`,
        changedState: false,
        retrySafe: true,
        failureCode: 'INVALID_FLOW',
        nextSteps: problems,
      },
      { problems },
    );
  let assets: Proof['assets'];
  try {
    assets = flowAssets(session.root, flow);
  } catch (e) {
    return refuse(String((e as Error).message), 'INVALID_FLOW', ['Fix the image the flow compares against, then retry.']);
  }
  if (args.proofId && stableHash(assets) !== stableHash(base.assets))
    return refuse('An image this flow compares against changed after the first run', 'INVALID_ARGUMENT', [
      'Restore it, or start a new fix check so both versions get the same test.',
    ]);
  base.assets = assets;
  base.flowHash = frozenHash(base);

  // ---- issue, data and budget ----
  if (args.issueId && base.issueId && args.issueId !== base.issueId)
    return refuse(`This fix check is already linked to issue ${base.issueId}`, 'INVALID_ARGUMENT', [
      'Drop issueId, or start a new fix check.',
    ]);
  if (args.issueId) base.issueId = args.issueId;
  if (base.issueId) {
    const problem = issueProblem(session.root, base.issueId);
    if (problem) return refuse(`Issue not usable: ${problem}`, 'INVALID_ARGUMENT', ['Find it with qa_issue_log { mode:"history" }.']);
  }
  const variables = { ...sessions.inputVariables(session), ...(args.variables ?? {}) };
  const missing = missingVariables(flow, variables);
  if (missing.length)
    return refuse(
      missingVarMessage(missing),
      'MISSING_FIXTURE',
      ['Values are never saved with a fix check: pass them again in `variables`.'],
      INCONCLUSIVE,
    );
  const empty = emptyFinalCheck(flow, (s) => resolveVars(s, variables).out);
  if (empty)
    return refuse(`This flow cannot back a fix check: ${empty}`, 'INVALID_FLOW', [
      `${empty}${args.proofId ? ' A saved flow cannot change: start a new fix check with flowYaml.' : ''}`,
    ]);
  const times = REPETITIONS[phase];
  const spent = sessions.budgetStop(session);
  const planned = plannedActions(flow, times);
  const left = session.budget.maxActions - session.counters.actions;
  if (spent || planned > left)
    return qaStop(
      (spent ?? `this phase needs about ${planned} actions and the session has ${left} left`) +
        (args.proofId ? `. Fix check ${args.proofId} is saved: a new session can continue it with the same proofId` : ''),
      {
        ...INCONCLUSIVE,
        counters: session.counters,
      },
    );
  if (base.reset === 'clear_data') {
    const problem = await clearDataProblem(target);
    if (problem) {
      const copy = target.platform === 'ios' ? leftoverCopy(sessions, appId) : undefined;
      return refuse(`App data was not cleared: ${problem.what}`, problem.code, [
        ...(copy ? [`An interrupted fix check may have left the app uninstalled. Install it again from ${copy}`] : []),
        ...(problem.fix ? [problem.fix] : []),
        ...(args.proofId
          ? [`This fix check always uses reset:"clear_data". To change that, start a new one. ${LOG_OUT_INSTEAD}`]
          : [LOG_OUT_INSTEAD]),
      ]);
    }
  }

  // ---- one consent for the whole phase ----
  const flowAffects = flowMutationAffects(flow, session, args.proofId ? proofRelPath(args.proofId) : 'new fix check', times, [], variables);
  const commands = [...resetCommands(base.reset, target, times), ...mutationCommandLines(flowAffects)];
  const affects = {
    phase,
    repetitions: times,
    reset: base.reset,
    device,
    platform: target.platform,
    package: appId,
    commands,
    flow: flowAffects,
  };
  const risk = base.reset === 'clear_data' ? ('high' as const) : flowMutationRisk(flowAffects);
  const payloadHash = stableHash(affects);
  const gate = consumeConsent(args.consentId, args.approve, { action: 'flow_proof_run', affects });
  const ledger = (status: MutationRecord['status'], consent: MutationRecord['consent']) =>
    sessions.recordMutation(session, { tool: 'qa_flow_run', action: 'flow_proof_run', risk, target: affects, consent, status });
  if (!gate.approved) {
    ledger('requested', { required: true, approved: false, payloadHash });
    return requireConsent({
      action: 'flow_proof_run',
      risk,
      exactCommand: commands.join('\n'),
      affects,
      explain:
        `Run flow "${flow.name}" ${times} times on the ${phase} version of ${appId}?` +
        (base.reset === 'clear_data'
          ? ` ALL data of ${appId} on ${device} is deleted before each run (logins, files, settings).`
          : ' The app is relaunched before each run and keeps its data.') +
        (flowAffects.mutations.some((m) => m.kind === 'seed')
          ? " Seed steps run the exact command or URL shown, taken from the repo's fixtures and UNREVIEWED by Swipium."
          : '') +
        ' This one approval covers the whole phase.',
    });
  }
  // Nothing is awaited between this check and createJob: two approved calls can't both start.
  const taken = busyJob(sessions, session, device);
  if (taken) return taken;
  const consent = { required: true, consentId: args.consentId, approved: true, payloadHash };
  ledger('approved', consent);

  if (!args.proofId && base.reset === 'none' && !flow.teardown.length && flowVariableNames(flow).some((n) => SECRET_VAR_NAME.test(n)))
    notes.push(
      'reset:"none" keeps the app\'s data and cannot change later in this fix check. If a successful login is remembered, only the first `after` run starts on the login screen: use reset:"clear_data", or log out in `teardown`',
    );

  // ---- the job ----
  const job = sessions.createJob(session, 'flow_proof');
  const progress = startProgress(sessions, session, job, `fix_check_${phase}`, { statusText: `fix check ${base.proofId}: ${phase}` });
  let judged: { attempts: readonly AttemptVerdict[]; version: VersionReading } | undefined;
  const run: PhaseRun = {
    phase,
    flow,
    target,
    reset: base.reset,
    variables,
    fingerprints: variableFingerprints(flow, (n) => lookupFlowVar(n, variables), base.salt, session.secrets),
    consent,
    onProgress: (text) => progress.event(text, { statusText: text }),
    onJudged: (attempts, version) => (judged = { attempts, version }),
  };
  void runWithSignal(sessions.abortSignal(session, job.jobId), async () => {
    const outcome = await runPhase(sessions, session, driver, run);
    await finishPhase(sessions, session, driver, job, base, phase, outcome);
  }).catch((e) => {
    if (job.status === 'cancelled') {
      // Stopped by the user: the phase is not saved, but a run that already failed still counts.
      if (judged) saveCancelledFailure(session.root, base, phase, judged.attempts, judged.version);
      return;
    }
    failCrashedJob(sessions, session, job, 'fix check', e);
  });
  return qaOk(
    { sessionId: session.id, state: 'running', jobId: job.jobId, kind: job.kind, proofId: base.proofId, phase, reset: base.reset },
    `fix check ${base.proofId}: running the flow ${times} times on the ${phase} version.\nNext: ${jobPollCall(session.id, job.jobId)}`,
  );
}

const NOTE_FOR: Readonly<Record<ProofState, Pick<TestNote, 'outcome' | 'category'>>> = {
  fixed: { outcome: 'pass' },
  passes_now: { outcome: 'pass' },
  reproduced: { outcome: 'fail', category: 'app_bug' },
  not_fixed: { outcome: 'fail', category: 'app_bug' },
  different_failure: { outcome: 'fail', category: 'app_bug' },
  flaky: { outcome: 'fail', category: 'app_bug' },
  not_reproduced: { outcome: 'skipped', category: 'other' },
  inconclusive: { outcome: 'blocked', category: 'other' },
};

/** Copy the other phase's evidence into this session when it was saved by another one, so the
 *  report can show both sides. Best effort: what is gone stays as a link that can't be opened. */
function adoptEvidence(sessions: SessionStore, session: Session, proof: Proof, other: ProofPhase): Map<string, string> {
  const moved = new Map<string, string>();
  const rec = proof[other];
  const from = rec && rec.sessionId !== session.id ? sessions.get(rec.sessionId) : undefined;
  if (!rec || !from || from.root !== session.root) return moved;
  for (const uri of new Set(rec.attempts.flatMap((a) => a.evidenceUris))) {
    try {
      const art = from.artifacts.find((a) => a.uri === uri);
      if (!art || !existsSync(art.path) || statSync(art.path).size > 32 * 1024 * 1024) continue;
      const data = art.mime.startsWith('text/') ? readFileSync(art.path, 'utf8') : readFileSync(art.path);
      const name = `${proof.proofId}-${other}-${art.path.split(/[\\/]/).pop()}`;
      moved.set(uri, sessions.saveArtifact(session, art.kind, name, data, art.mime, `fix check ${other}: ${art.label ?? art.kind}`));
    } catch {
      /* best effort */
    }
  }
  return moved;
}

function closeIssue(root: string, proof: Proof, version: string, evidenceUris: string[], reportUri: string): Record<string, unknown> {
  const key = { issueId: proof.issueId! };
  const now = () => new Date().toISOString();
  try {
    const state = findRecord(getIndex(root, now()), key)?.state;
    if (state !== 'fixed') {
      const marked = markFixed(
        root,
        key,
        {
          howFixed: `Fix check ${proof.proofId}: failed 2 of 2 on the before version, passes 3 of 3 on the after version`,
          fixedInVersion: version,
        },
        now(),
      );
      if (!marked.ok) return { ...key, updated: false, reason: marked.reason };
    }
    const verified = verifyFixed(root, key, { reportUri, evidenceUris, note: `fix check ${proof.proofId}` }, now());
    return verified.ok ? { ...key, updated: true, state: 'verified_fixed' } : { ...key, updated: false, reason: verified.reason };
  } catch (e) {
    return { ...key, updated: false, reason: String((e as Error)?.message ?? e) };
  }
}

async function finishPhase(
  sessions: SessionStore,
  session: Session,
  driver: Driver,
  job: JobRecord,
  base: Proof,
  phase: ProofPhase,
  outcome: PhaseOutcome,
): Promise<void> {
  const redact = makeRedactor(session.secrets);
  const other: ProofPhase = phase === 'before' ? 'after' : 'before';
  const otherRec = base[other];
  const changed = Object.keys(outcome.record.variables).filter((k) => otherRec && otherRec.variables[k] !== outcome.record.variables[k]);
  const warnings = [...outcome.warnings];
  if (changed.length) warnings.push(`these variables had another value in the ${other} run: ${changed.join(', ')}`);
  const proof = savePhase(session.root, base, phase, outcome.record, warnings, redact, adoptEvidence(sessions, session, base, other));
  const decision = proofDecision(proof);
  const view = fixCheckView(proof);

  // One note per fix check: it replaces the one of the other phase, whose failure was expected.
  const previous = session.notes.find((n) => n.proofId === proof.proofId);
  if (previous) session.notes = session.notes.filter((n) => n.proofId !== proof.proofId);
  // The steps behind the verdict: the after runs once there are any. [-1, -1] = none in this session.
  const range = phase === 'before' && proof.after ? previous?.stepRange : outcome.stepRange;
  sessions.addNote(session, {
    at: Date.now(),
    workflow: proof.flowName,
    ...NOTE_FOR[decision.state],
    reason: redact(`fix check ${proof.proofId}, ${STATE_TITLES[decision.state]}: ${decision.reason}`),
    ...(decision.state === 'inconclusive' ? { missingPrecondition: redact(decision.reason) } : {}),
    artifactUris: outcome.record.attempts.flatMap((a) => a.evidenceUris).slice(0, 1),
    origin: 'flow',
    proofId: proof.proofId,
    stepRange: range ?? [-1, -1],
  });
  if (phase === 'after' && (decision.state === 'fixed' || decision.state === 'passes_now'))
    for (const f of outcome.findings) sessions.addFinding(session, f);

  const prMarkdown = fixCheckMarkdown(view);
  const prMarkdownUri = sessions.saveArtifact(
    session,
    'report',
    `fix-check-${proof.proofId}.md`,
    `${prMarkdown}\n`,
    'text/markdown',
    'fix check, for a pull request',
  );
  let report: Record<string, unknown> = {};
  let reportUri = prMarkdownUri;
  if (proof.after)
    try {
      const r = await generateSessionReport(sessions, session, { excludeJobId: job.jobId, includeCurrentDump: false, skipFold: true });
      reportUri = r.reportUri;
      report = { reportHtmlPath: r.reportHtmlError ? null : r.reportHtmlPath, reportUri: r.reportUri, reportMdUri: r.reportMdUri };
    } catch (e) {
      log('warn', 'fix check report failed', { err: String(e) });
      report = { reportHtmlPath: null, reportError: String((e as Error)?.message ?? e) };
    }
  const after = proof.after;
  const issue =
    decision.state === 'fixed' && proof.issueId && after
      ? closeIssue(
          session.root,
          proof,
          after.version.known ? (after.version.label ?? after.version.hash.slice(0, 12)) : '',
          [prMarkdownUri],
          reportUri,
        )
      : undefined;

  const next = nextStep(proof, phase, decision.state, session.id, sessions.inputVariables(session));
  const failing = outcome.record.attempts.find((a) => a.outcome !== 'pass');
  sessions.updateJobIfRunning(session, job, {
    status: 'done',
    endedAt: Date.now(),
    artifactUris: [...new Set([...outcome.record.attempts.flatMap((a) => a.evidenceUris), prMarkdownUri])],
    result: {
      proofId: proof.proofId,
      phase,
      state: decision.state,
      reason: redact(decision.reason),
      note: NOT_CAUSE,
      runs: { passed: outcome.record.attempts.filter((a) => a.outcome === 'pass').length, total: outcome.record.attempts.length },
      ...(failing
        ? {
            failure: {
              reason: redact(failing.reason),
              step: redact(failing.step),
              code: failing.failureCode,
              foundText: view[phase]?.foundText,
            },
          }
        : {}),
      version: view[phase]?.version,
      warnings: proof.warnings,
      ...(issue ? { issue } : {}),
      ...report,
      prMarkdownUri,
      proofPath: proofRelPath(proof.proofId),
      nextSteps: [next],
    },
    resultText: redact(
      [
        `fix check ${proof.proofId}: ${decision.state}. ${decision.reason}.`,
        ...(failing ? [`${phase} run: ${failing.step ? `step ${failing.step}: ` : ''}${failing.reason}`] : []),
        NOT_CAUSE,
        ...proof.warnings.map((w) => `Note: ${w}`),
        ...(issue
          ? [
              issue.updated
                ? `Issue ${proof.issueId} marked fixed and verified.`
                : `Issue ${proof.issueId} not updated: ${String(issue.reason)}`,
            ]
          : []),
        ...(typeof report.reportHtmlPath === 'string' ? [`Open the report: ${report.reportHtmlPath}`] : []),
        `Next: ${next}`,
      ].join('\n'),
    ),
  });
}

function nextStep(proof: Proof, phase: ProofPhase, state: ProofState, sessionId: string, stored: Record<string, string>): string {
  const flow = parseFlow(proof.flowYaml).flow;
  const send = flow ? missingVariables(flow, stored) : [];
  const vars = send.length ? `, variables:{ ${send.map((n) => `${n}:"..."`).join(', ')} }` : '';
  const call = (phase: ProofPhase) => `qa_flow_run { sessionId:"${sessionId}", proofId:"${proof.proofId}", prove:"${phase}"${vars} }`;
  const change = `change the app and install the new version with ${proof.platform === 'ios' ? 'qa_prepare_ios_target' : 'qa_prepare_target'} (saving the file is enough when its code comes from Metro)`;
  switch (state) {
    case 'reproduced':
      return `${change}, then ${call('after')}`;
    case 'not_reproduced':
      return 'the flow does not show the bug: write one whose final check fails because of it, and start a new fix check';
    case 'fixed':
      return 'give the user the report and the pull request text; ask them to check that the final check describes the bug';
    case 'passes_now':
      return proof.before
        ? 'say that the fix is not shown, with the reason above'
        : `to show the fix, install an older build that has the bug, then ${call('before')}`;
    case 'not_fixed':
    case 'different_failure':
      return `look at the failure, ${change}, then ${call('after')}`;
    case 'flaky':
      return 'find out why the runs differ (timing, data, network) before changing the app again';
    case 'inconclusive':
      return `if the reason is the device, the data or the app's state, fix it and repeat ${call(phase)}. The saved flow and reset cannot change: if one of them is the reason, start a new fix check with flowYaml, prove:"before" and the reset you need`;
  }
}
