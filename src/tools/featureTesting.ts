// qa_test_feature MCP tool.
// Feature-focused testing from the durable app map: map a natural-language feature request to code +
// runtime + existing tests, model its objective, generate scoped cases, optionally execute a focused
// run, and update the feature map. Thin wrappers; all logic lives in src/featureTesting/* + src/appMap.
// Free-text feature scoping (read-only) lives under qa_app_map_feature_scope (src/tools/appMap.ts),
// which reuses resolveFeatureContext() below.

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { qaOk, qaError, unknownSessionError } from '../lib/result.js';
import { jobPollCall } from './jobs.js';
import { qaNeedsInput } from '../lib/needsInput.js';
import { getDriver } from '../session/attach.js';
import { startProgress } from '../session/progress.js';
import { log } from '../lib/logger.js';
import { failCrashedJob } from '../orchestration/jobCrash.js';
import { linkExploreStep, runExplore } from '../explore/runner.js';
import { generateSessionReport } from '../services/report.js';
import { buildFeatureIndex, type FeatureIndex } from '../appMap/featureIndex.js';
import { buildFeatureScope, type FeatureScopeResult } from '../featureTesting/featureScope.js';
import { buildMapFeatureScope, type MapFeatureScopeResult } from '../featureTesting/mapFeatureScope.js';
import { buildObjective, type FeatureObjective } from '../featureTesting/objectiveModel.js';
import { buildFeatureTestPlan } from '../featureTesting/testPlan.js';
import { generateFeatureTestCases, type CreativityLevel } from '../featureTesting/testCaseFactory.js';
import { mergeFeatureRun, type MergeNote } from '../featureTesting/resultMerge.js';
import { upsertFeatureCoverage, findFeatureCoverage } from '../featureTesting/featureMap.js';
import { featureCasesToCanonical } from '../featureTesting/suiteBridge.js';
import { bootstrapFeatureExecution, type BootstrapResult } from '../featureTesting/executionBootstrap.js';
import { runtimeScreensFromGraph, loadGraphFromFile, gatherExistingTests } from '../featureTesting/sources.js';
import { buildAppMap } from '../appMap/build.js';
import { applyMerge } from '../testSuite/store.js';
import type { Session, SessionStore, JobRecord } from '../session/store.js';
import { runWithSignal } from '../lib/abortScope.js';

const EMPTY_INDEX: FeatureIndex = { root: '', symbols: [], routes: [], files: [], scannedFiles: 0, truncated: false };

export interface ResolvedContext {
  session?: Session;
  root: string;
  appId?: string;
  scopeResult: MapFeatureScopeResult;
  objective: FeatureObjective;
  index: FeatureIndex;
  appMapUri: string;
}

/** Resolve a feature scope + objective from a session or a project root (read-only, no device).
 *  Shared by qa_test_feature (below) and qa_app_map_feature_scope (src/tools/appMap.ts). */
export async function resolveFeatureContext(
  server: McpServer,
  sessions: SessionStore,
  args: { sessionId?: string; projectRoot?: string; feature: string; platform?: string; includeCode?: boolean; limit?: number },
): Promise<{ ok: true; ctx: ResolvedContext } | { ok: false; result: ReturnType<typeof qaError> }> {
  const session = args.sessionId ? sessions.get(args.sessionId) : undefined;
  if (args.sessionId && !session) {
    return {
      ok: false,
      result: unknownSessionError(args.sessionId, ['Call qa_start_session / qa_test_this first, or pass projectRoot.']),
    };
  }
  let root = session?.root;
  if (!root) {
    const { resolveProjectRoot, unresolvedProjectRootError } = await import('../context/projectRoot.js');
    const resolved = await resolveProjectRoot(server, args.projectRoot);
    if (!resolved.root) {
      return {
        ok: false,
        result: unresolvedProjectRootError(resolved),
      };
    }
    root = resolved.root;
  }
  const appId = session?.appId;
  const includeCode = args.includeCode !== false;
  const index = includeCode ? buildFeatureIndex(root) : { ...EMPTY_INDEX, root };

  // Runtime screens from the session's latest exploration graph (if any). When there is no live graph
  // the app-map-first scope service falls back to the durable map's historical runtime screens.
  let runtimeScreens: ReturnType<typeof runtimeScreensFromGraph> = [];
  if (session?.exploration?.graphUri) {
    const found = sessions.findArtifact(session.exploration.graphUri);
    runtimeScreens = runtimeScreensFromGraph(loadGraphFromFile(found?.rec.path));
  }
  const existingTests = gatherExistingTests(root);

  // App-map FIRST (Vision Gap Fix 3): scope from .swipium/app-map.json (features, topology, tickets,
  // persistent suite), falling back to the fresh code index only to fill gaps.
  const scopeResult = buildMapFeatureScope({
    root,
    query: args.feature,
    index,
    runtimeScreens,
    existingTests,
    platform: args.platform,
    limit: args.limit,
  });
  const objective = buildObjective(scopeResult.primary);
  return { ok: true, ctx: { session, root, appId, scopeResult, objective, index, appMapUri: scopeResult.appMapUri } };
}

export function registerFeatureTesting(server: McpServer, sessions: SessionStore): void {
  // ---- qa_test_feature (plan | execute | interactive) ----------------------------------------
  server.registerTool(
    'qa_test_feature',
    {
      title: 'Test a feature (focused)',
      description:
        'Test one named feature (e.g. login, checkout). mode:"execute" (default): a job that explores toward it, records ' +
        'pass/fail/blocked per case, and writes a report (poll qa_job_status). mode:"plan" (read-only): scope, cases, fixtures, plan. ' +
        'Without sessionId it bootstraps from projectRoot (consent-gated). Auth, paywall, or missing-fixture gates report blocked, not ' +
        'failed.',
      inputSchema: {
        sessionId: z.string().optional().describe('Prepared session (else bootstrap from projectRoot).'),
        projectRoot: z.string().optional(),
        feature: z.string().describe('The feature to test, in natural language.'),
        mode: z
          .enum(['plan', 'execute', 'interactive'])
          .optional()
          .describe('execute (default, job) | plan (read-only) | interactive (until the first question).'),
        platform: z.enum(['android', 'ios']).optional(),
        device: z.string().optional().describe('Device/simulator to bootstrap on.'),
        consentId: z.string().optional().describe('Bootstrap consent (boot/install/launch).'),
        approve: z.boolean().optional(),
        creativity: z.enum(['conservative', 'standard', 'creative', 'adversarial']).optional(),
        allowAdversarial: z.boolean().optional(),
        maxScreens: z.number().optional().describe('Default 8.'),
        maxActions: z.number().optional().describe('Default 20.'),
        timeoutMs: z
          .number()
          .optional()
          .describe('Ignored (kept for compatibility): the run is bounded by maxScreens / maxActions; poll qa_job_status.'),
        generateCases: z.boolean().optional().describe('Generate test cases (default true).'),
        includeCode: z.boolean().optional(),
        limit: z.number().optional(),
      },
    },
    async (args) => {
      const {
        sessionId,
        projectRoot,
        feature,
        mode,
        platform,
        creativity,
        allowAdversarial,
        maxScreens,
        maxActions,
        generateCases,
        includeCode,
        limit,
      } = args;
      const effectiveMode = mode ?? 'execute';

      // PLAN mode: pure, read-only planning under the action tool name.
      if (effectiveMode === 'plan') {
        const r = await resolveFeatureContext(server, sessions, { sessionId, projectRoot, feature, platform, includeCode, limit });
        if (!r.ok) return r.result;
        const { scopeResult, objective } = r.ctx;
        if (!scopeResult.found)
          return qaOk(
            { sessionId: sessionId ?? null, feature, found: false, searched: scopeResult.searched },
            `No feature matched "${feature}".`,
          );
        if (scopeResult.needsInput) {
          return qaNeedsInput(
            {
              needsInput: true,
              kind: 'monorepo_target',
              question: scopeResult.needsInput.question,
              fields: [{ name: 'feature', example: scopeResult.candidates[0]?.title }],
              fallbackOptions: scopeResult.needsInput.options,
              resume: { tool: 'qa_test_feature', args: { mode: 'plan' } },
              attempted: [`scoped "${feature}": multiple candidates tie`],
              ifDeclined: 'Swipium plans the highest-confidence candidate.',
            },
            { sessionId: sessionId ?? undefined, candidates: scopeResult.candidates },
          );
        }
        const plan = buildFeatureTestPlan(scopeResult.primary, objective, {
          creativity: creativity as CreativityLevel | undefined,
          platform,
          allowAdversarial,
          sessionId,
          maxScreens,
          maxActions,
        });
        return qaOk(
          { sessionId: sessionId ?? null, feature, mode: 'plan', found: true, plan },
          `📋 ${plan.title}: ${plan.cases.length} case(s), readiness ${plan.automationReadiness}. To run it: qa_test_feature { mode:"execute" }.`,
        );
      }

      // EXECUTE / INTERACTIVE: reuse a prepared session, else BOOTSTRAP one from projectRoot using
      // the same resolver/planner/prepare path as qa_test_this (Fix Group 4), so "test the weather
      // feature" works even when the first instruction is feature-focused.
      let session = sessionId ? sessions.get(sessionId) : undefined;
      if (sessionId && !session) {
        return unknownSessionError(sessionId, ['Omit sessionId to bootstrap from projectRoot, or pass a valid session.']);
      }
      // A consent re-call finishes the bootstrap it was asked for: never adopt some online device
      // into the session instead of preparing the consented one.
      let driver = session ? (await getDriver(session, { autoBind: !args.consentId })).driver : undefined;
      // Device boot/install from a bootstrap runs inside the job below (it can take minutes).
      let pendingPrepare: (() => Promise<BootstrapResult>) | undefined;
      if (!session || !driver) {
        // A valid session without a driver is prepared in place (its own root), never replaced.
        const boot = await bootstrapFeatureExecution({
          server,
          sessions,
          projectRoot,
          ...(session ? { session } : {}),
          feature,
          platform,
          device: args.device as string | undefined,
          consentId: args.consentId as string | undefined,
          approve: args.approve as boolean | undefined,
          deferPrepare: true,
        });
        if (!boot.ok) return boot.result;
        session = boot.session;
        driver = boot.driver;
        pendingPrepare = boot.prepare;
      }
      const r = await resolveFeatureContext(server, sessions, { sessionId: session.id, feature, platform, includeCode, limit });
      if (!r.ok) return r.result;
      const { scopeResult } = r.ctx;
      if (!scopeResult.found) {
        return qaOk(
          { sessionId: session.id, feature, mode: effectiveMode, found: false, searched: scopeResult.searched },
          `No feature matched "${feature}", nothing to execute. Searched: ${scopeResult.searched.terms.slice(0, 10).join(', ')}.`,
        );
      }
      if (scopeResult.needsInput) {
        return qaNeedsInput(
          {
            needsInput: true,
            kind: 'monorepo_target',
            question: scopeResult.needsInput.question,
            fields: [{ name: 'feature', example: scopeResult.candidates[0]?.title }],
            fallbackOptions: scopeResult.needsInput.options,
            resume: { tool: 'qa_test_feature', args: { sessionId: session.id, mode: effectiveMode } },
            attempted: [`scoped "${feature}": multiple candidates tie`],
            ifDeclined: 'Swipium tests the highest-confidence candidate.',
          },
          { sessionId: session.id, candidates: scopeResult.candidates },
        );
      }

      const job = sessions.createJob(session, `test_feature:${effectiveMode}`);
      void runWithSignal(sessions.abortSignal(session, job.jobId), () =>
        runFeatureTestJob(sessions, session, job, {
          feature,
          scopeResult,
          objective: r.ctx.objective,
          mode: effectiveMode,
          platform,
          creativity: creativity as CreativityLevel | undefined,
          allowAdversarial: !!allowAdversarial,
          maxScreens,
          maxActions,
          generateCases: generateCases !== false,
          stopOnAuth: effectiveMode === 'interactive',
          prepare: pendingPrepare,
        }),
      ).catch((e: unknown) => failCrashedJob(sessions, session, job, 'feature test', e));
      return qaOk(
        {
          sessionId: session.id,
          state: 'running',
          mode: effectiveMode,
          jobId: job.jobId,
          kind: job.kind,
          feature,
          featureId: scopeResult.primary.featureId,
          appMapUri: r.ctx.appMapUri,
          mapFeatureId: scopeResult.mapFeatureId ?? null,
        },
        `🎯 focused test of "${scopeResult.primary.title}" started as job ${job.jobId}. Poll ${jobPollCall(session.id, job.jobId)} for the report, map delta, cases, and blockers.`,
      );
    },
  );
}

interface FeatureTestJobArgs {
  feature: string;
  scopeResult: FeatureScopeResult;
  objective: FeatureObjective;
  mode: 'execute' | 'interactive';
  platform?: 'android' | 'ios';
  creativity?: CreativityLevel;
  allowAdversarial: boolean;
  maxScreens?: number;
  maxActions?: number;
  generateCases: boolean;
  stopOnAuth: boolean;
  /** Deferred device preparation from bootstrapFeatureExecution (boot/install/launch). */
  prepare?: () => Promise<BootstrapResult>;
}

/** Focused feature run: targeted exploration > record cases > merge into the feature map > report. */
async function runFeatureTestJob(sessions: SessionStore, session: Session, job: JobRecord, a: FeatureTestJobArgs): Promise<void> {
  const signal = sessions.abortSignal(session, job.jobId);
  const upd = (patch: Partial<JobRecord>) => sessions.updateJobIfRunning(session, job, patch);
  const prog = startProgress(sessions, session, job, 'exploring', {
    statusText: `Focusing tests on "${a.scopeResult.primary.title}".`,
    nextExpected: 'Navigate to the feature and exercise it.',
  });
  const scope = a.scopeResult.primary;
  const notesBefore = session.notes.length;
  try {
    if (a.prepare) {
      upd({ progress: 'preparing the device (boot/install/launch)' });
      const prepared = await a.prepare();
      if (signal?.aborted) return;
      if (!prepared.ok) {
        const result = (prepared.result.structuredContent ?? {}) as Record<string, unknown>;
        const what = String(result.what ?? 'device preparation failed');
        const code = typeof result.failureCode === 'string' && result.failureCode ? result.failureCode : 'UNKNOWN';
        upd({ status: 'failed', error: `${code}: ${what}`, result, resultText: `❌ ${what}`, endedAt: Date.now() });
        return;
      }
    }
    const { driver, blocked: noDriver } = await getDriver(session);
    if (!driver) {
      upd({
        status: 'failed',
        error: noDriver ? `${noDriver.failureCode}: ${noDriver.detail}` : 'NO_DEVICE: no driver bound',
        resultText: '❌ no driver bound',
        endedAt: Date.now(),
      });
      return;
    }

    // 1. Targeted exploration toward the feature objective (prioritizes feature-named screens).
    const ex = await runExplore(
      sessions,
      session,
      driver,
      { goal: scope.title, strategy: 'hybrid', stopOnAuth: a.stopOnAuth, maxScreens: a.maxScreens ?? 8, maxActions: a.maxActions ?? 20 },
      { signal, onProgress: (p) => prog.event(p) },
    );
    if (signal?.aborted) return;

    // 2. Persist the screen graph artifact + harvest runtime screens visited.
    const at = Date.now();
    const generatedAt = new Date(at).toISOString();
    const serialized = ex.graph.serialize(generatedAt);
    const graphUri = sessions.saveArtifact(
      session,
      'explore',
      `feature-graph-${at}.json`,
      JSON.stringify(serialized, null, 2),
      'application/json',
      `feature graph: ${scope.title}`,
    );
    linkExploreStep(sessions, session, ex.stepIndex, graphUri);
    sessions.setExploration(session, { at, graphUri, state: ex.state, stoppedReason: ex.stoppedReason, summary: ex.summary });
    prog.done(`explored ${ex.summary.screensVisited} screens for ${scope.title}`);

    // Re-scope against the fresh runtime graph so cases link to the newly-observed screens.
    const runtimeScreens = runtimeScreensFromGraph(serialized);
    const rescoped = buildFeatureScope({
      query: a.feature,
      index: { root: session.root, symbols: [], routes: [], files: [], scannedFiles: 0, truncated: false },
      runtimeScreens,
      existingTests: scope.existingTests,
      platform: a.platform,
    });
    const liveScope = rescoped.found ? { ...scope, runtimeScreens: rescoped.primary.runtimeScreens } : scope;

    // 3. Generate cases + merge the run's notes/blockers into them and the feature map.
    const cases = a.generateCases
      ? generateFeatureTestCases(liveScope, a.objective, {
          creativity: a.creativity,
          platform: a.platform,
          allowAdversarial: a.allowAdversarial,
        })
      : [];
    const newNotes = session.notes.slice(notesBefore);
    const mergeNotes: MergeNote[] = newNotes.map((n) => ({
      workflow: n.workflow,
      outcome: n.outcome,
      reason: n.reason,
      recommendedSetup: n.recommendedSetup,
      artifactUris: n.artifactUris,
    }));
    const visited = serialized.nodes.map((n) => n.id);
    const blocked = ex.state === 'blocked' || !!ex.needsInput;
    const blockReason = ex.needsInput?.question ?? (blocked ? ex.stoppedReason : undefined);
    const prior = findFeatureCoverage(session.root, session.appId, liveScope.featureId);
    const merge = mergeFeatureRun(
      liveScope,
      cases,
      {
        notes: mergeNotes,
        visitedRuntimeScreens: visited,
        evidence: [graphUri],
        exploration: { state: ex.state, stoppedReason: ex.stoppedReason, screensVisited: ex.summary.screensVisited },
        blocked,
        blockReason,
        blockGuidance: ex.needsInput?.ifDeclined,
      },
      prior,
    );

    // 4. Refresh the DERIVED feature-coverage cache (Fix 11, disposable; the durable truth is the app
    //    map + persistent suite written below) + a readable cases artifact.
    const mapPath = upsertFeatureCoverage(session.root, session.appId, merge.coverage);
    const casesUri = sessions.saveArtifact(
      session,
      'feature',
      `cases-${liveScope.featureId}-${at}.json`,
      JSON.stringify({ featureId: liveScope.featureId, title: liveScope.title, objective: a.objective, cases: merge.cases }, null, 2),
      'application/json',
      `feature cases: ${liveScope.title}`,
    );

    // 4a. SOURCE-OF-TRUTH UPDATES (Fix Group 3): fold the focused run into the durable App Knowledge
    //     Map (runtime↔static links + feature coverage) and the persistent test suite, so canonical
    //     facts never live only under .swipium/feature-map.
    let appMapUri: string | undefined;
    try {
      const built = buildAppMap(session.root, {
        mode: 'runtime_merge',
        at: generatedAt,
        sessionId: session.id,
        exploreGraph: serialized,
        persist: true,
      });
      appMapUri = built.save?.resourceUri;
    } catch (e) {
      log('warn', 'feature test app-map update failed', { jobId: job.jobId, err: String(e) });
    }
    let suiteWritten: string[] = [];
    try {
      const canonical = featureCasesToCanonical(merge.cases, liveScope, generatedAt, a.platform);
      if (canonical.length) {
        const applied = applyMerge(
          session.root,
          canonical,
          { source: 'feature', mode: 'update', now: generatedAt, runId: `feature-${at}`, sourceUri: casesUri },
          session.appId,
        );
        suiteWritten = applied.written;
      }
    } catch (e) {
      log('warn', 'feature test suite merge failed', { jobId: job.jobId, err: String(e) });
    }

    // 5. Report.
    let reportUri: string | undefined;
    let reportMdUri: string | undefined;
    let reportHtmlPath: string | undefined;
    let reportHtmlUrl: string | undefined;
    try {
      // A feature run that executed none of its cases is not a pass (never SHIP / COVERED).
      const executedCases = merge.delta.casesPassed + merge.delta.casesFailed;
      const rep = await generateSessionReport(sessions, session, {
        format: 'summary',
        includeCurrentDump: true,
        // This job is still running while it reports; it must not mark its own report partial.
        excludeJobId: job.jobId,
        ...(executedCases === 0 ? { notTested: { reason: `0 of ${merge.cases.length} "${liveScope.title}" case(s) were executed` } } : {}),
      });
      reportUri = rep.reportUri;
      reportMdUri = rep.reportMdUri;
      if (!rep.reportHtmlError) {
        reportHtmlPath = rep.reportHtmlPath;
        reportHtmlUrl = rep.reportHtmlUrl;
      }
    } catch (e) {
      log('warn', 'feature test report generation failed', { err: String(e) });
    }

    const state = blocked ? 'blocked' : merge.delta.casesFailed > 0 ? 'completed_with_findings' : 'completed';
    const budgetStopped = ex.stoppedReason.startsWith('session budget:');
    const nextRecommendedAction = budgetStopped
      ? {
          tool: 'qa_start_session',
          args: { projectRoot: session.root, budget: { maxActions: 120, maxScreenshots: 80, maxMinutes: 60 } },
          why: `The session budget is used up (${ex.stoppedReason.replace(/^session budget: /, '')}). Start a session with a larger budget, then re-run qa_test_feature.`,
        }
      : blocked
        ? {
            tool: 'qa_continue_from_blocker',
            args: { sessionId: session.id, kind: 'credentials' },
            why: 'Provide setup to unblock the feature, then re-run qa_test_feature',
          }
        : (reportMdUri ?? reportUri)
          ? { tool: 'qa_get_artifact', args: { uri: reportMdUri ?? reportUri }, why: 'Open the focused feature report (report.md)' }
          : { tool: 'qa_report', args: { sessionId: session.id }, why: 'Summarize the focused run' };

    upd({
      // The job ran to its end; a blocked feature run is result.state "blocked" (as
      // qa_explore reports it), not a failed job. Job "failed" is kept for errors that stop the job.
      status: 'done',
      progress: state,
      result: {
        state,
        ...(budgetStopped ? { failureCode: 'BUDGET_EXHAUSTED' } : {}),
        feature: a.feature,
        featureId: liveScope.featureId,
        title: liveScope.title,
        scope: liveScope,
        objective: a.objective,
        cases: merge.cases,
        mapDelta: merge.delta,
        coverage: merge.coverage,
        blockers: merge.coverage.blockers,
        graphUri,
        casesUri,
        reportUri: reportUri ?? null,
        reportHtmlPath: reportHtmlPath ?? null,
        reportHtmlUrl: reportHtmlUrl ?? null,
        appMapUri: appMapUri ?? null,
        suiteWritten,
        featureCoverageCachePath: mapPath,
        needsInput: ex.needsInput ?? null,
        nextRecommendedAction,
      },
      resultText:
        `🎯 feature test ${state}: ${liveScope.title}: ${merge.delta.summary}\n` +
        `cases: ${merge.cases.length} (${merge.delta.casesPassed} pass / ${merge.delta.casesFailed} fail / ${merge.delta.casesBlocked} blocked); map: ${merge.delta.statusBefore ?? 'new'} > ${merge.delta.statusAfter}\n` +
        (reportUri ? `report: ${reportUri}\n` : '') +
        (reportHtmlPath ? `Open the report: ${reportHtmlPath}\n` : '') +
        (appMapUri ? `appMap: ${appMapUri}\n` : '') +
        `featureCoverageCache: ${mapPath}` +
        (ex.needsInput ? `\n❓ ${ex.needsInput.question}` : ''),
      endedAt: Date.now(),
    });
  } catch (e) {
    if (signal?.aborted) return;
    log('error', 'feature test job failed', { jobId: job.jobId, err: String(e) });
    upd({ status: 'failed', error: `UNKNOWN: ${String(e)}`, resultText: `❌ feature test error: ${String(e)}`, endedAt: Date.now() });
  }
}
