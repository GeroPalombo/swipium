// First-run MCP tool (1.5.0 consolidation: the former plan/continue
// twins are one qa_first_run with a mode enum).
//   mode:"plan"      read-only: classify the current screen + return the safe plan (no acting).
//   mode:"continue"  execute one bounded step or a bounded first-run sequence (until-driven).
//
// These drive the pure planning layer (src/firstRun/*) and the bounded driver loop (firstRunRunner).
// Secrets (generated passwords) are added to the session redaction set and never appear in output;
// generated emails are recorded as evidence so a developer can reproduce the throwaway account.

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { qaOk, qaError, qaAnnotate, unknownSessionError } from '../lib/result.js';
import { qaNeedsInput, NeedsInput, type NeedsInputPayload } from '../lib/needsInput.js';
import { blockedDeviceResult, getDriver } from '../session/attach.js';
import { planFirstRun } from '../firstRun/firstRunPlanner.js';
import { observeScreen, resolveFirstRunPolicy, runFirstRun, type FirstRunMode } from '../firstRun/firstRunRunner.js';
import { maxWaitMs } from './jobs.js';
import { seedEnvCredentials } from '../orchestration/testThis/sessionIntent.js';
import type { SessionStore } from '../session/store.js';

function needsInputPayload(kind: string, reason: string): NeedsInputPayload {
  if (kind === 'otp_or_manual_verification') return NeedsInput.otp(reason);
  if (kind === 'create_test_data') return NeedsInput.createTestData(reason);
  return NeedsInput.credentials(reason);
}

export function registerFirstRun(server: McpServer, sessions: SessionStore): void {
  server.registerTool(
    'qa_first_run',
    {
      title: 'First run: plan or continue through login/onboarding',
      description:
        'Get past a first-run gate (login, sign-up, OTP, onboarding, permissions, paywall). mode:"plan" (default, read-only) ' +
        'classifies the screen and returns a safe plan. mode:"continue" runs bounded steps: generated data only in ' +
        'test/staging, never purchases, one needs_input question on OTP. Needs a prepared device.',
      inputSchema: {
        sessionId: z.string(),
        mode: z.enum(['plan', 'continue']).optional(),
        until: z
          .enum(['one_step', 'until_gate', 'until_home'])
          .optional()
          .describe('continue: one_step (default) | until_gate (paywall/OTP/permission) | until_home.'),
        allowGeneratedAccount: z.boolean().optional().describe('Override the policy on creating a throwaway account.'),
        testDataPolicyPath: z.string().optional().describe('Test-data policy JSON (default .swipium/test-data-policy.json).'),
        maxSteps: z.number().optional().describe('continue: step cap.'),
        maxDurationMs: z.number().optional().describe('continue: time cap in ms.'),
      },
    },
    async ({ sessionId, mode, until, allowGeneratedAccount, testDataPolicyPath, maxSteps, maxDurationMs }) => {
      const effectiveMode = mode ?? 'plan';
      const notes: string[] = [];

      const session = sessions.get(sessionId);
      if (!session) return unknownSessionError(sessionId);
      // Needs a prepared device: never adopt an online device this session was not prepared on.
      const { driver, blocked } = await getDriver(session, { autoBind: false });
      if (!driver)
        return (
          blockedDeviceResult(blocked) ??
          qaError({
            what: 'No device attached to this session',
            failureCode: 'NO_DEVICE',
            changedState: false,
            retrySafe: true,
            nextSteps: [
              `Prepare a device first: qa_test_this { mode:"execute" } or qa_prepare_target, then qa_first_run { mode:"${effectiveMode}" }.`,
            ],
          })
        );

      // The test account in the server env, as qa_test_this uses it. A fixture that declares the account wins.
      const accountFixture = session.fixtures.some((f) => Object.keys(f.fields ?? {}).some((k) => /mail|user|pass/i.test(k)));
      if (!accountFixture) seedEnvCredentials(sessions, session);

      // ---- mode:"plan": read-only (merged twin, 1.5.0). ----
      if (effectiveMode === 'plan') {
        const ignored = [
          until !== undefined && 'until',
          maxSteps !== undefined && 'maxSteps',
          maxDurationMs !== undefined && 'maxDurationMs',
        ].filter((x): x is string => !!x);
        if (ignored.length)
          notes.push(`ignored parameter(s) not applicable to mode:"plan": ${ignored.join(', ')}; re-run with mode:"continue" to execute`);

        const { policy, policySource, environment, decision } = resolveFirstRunPolicy(session, {
          testDataPolicyPath,
          allowGeneratedAccount,
        });
        const obs = await observeScreen(sessions, session, driver);
        const plan = planFirstRun({ ...obs, screenSignature: obs.screenSignature, appError: obs.appError }, session, { policy, decision });

        const summary =
          `🔎 first-run plan: screen: ${plan.classification.purpose} (confidence ${plan.classification.confidence})\n` +
          `environment: ${environment.environment} (prodRisk=${environment.productionRisk}); generated account ${decision.allowed ? 'ALLOWED' : 'NOT allowed'} (${decision.reason})\n` +
          `state: ${plan.state}${plan.pathTaken ? ` [${plan.pathTaken}]` : ''}; planned actions: ${plan.actions.length}` +
          (plan.needsInput ? `\n❓ ${plan.needsInput.reason}` : '') +
          `\nnext: qa_first_run { sessionId:"${session.id}", mode:"continue", until:"one_step" } to execute it`;

        return qaAnnotate(
          qaOk(
            {
              sessionId: session.id,
              classification: plan.classification,
              state: plan.state,
              pathTaken: plan.pathTaken,
              actions: plan.actions, // no raw values; secrets stay in the secure store
              expectedNextPurposes: plan.expectedNextPurposes,
              stopConditions: plan.stopConditions,
              appMapPatch: plan.mapUpdates,
              environment,
              generatedAccountDecision: decision,
              policySource,
              needsInput: plan.needsInput ?? null,
              nextRecommendedTool: plan.nextRecommendedTool ?? 'qa_first_run',
              evidence: obs.screenshotUri ? [obs.screenshotUri] : [],
            },
            summary,
          ),
          notes,
        );
      }

      // ---- mode:"continue": execute (merged twin, 1.5.0). ----
      const res = await runFirstRun(sessions, session, driver, {
        mode: (until ?? 'one_step') as FirstRunMode,
        allowGeneratedAccount,
        testDataPolicyPath,
        maxSteps,
        maxDurationMs,
        // One call stays under the client's tool timeout, as every blocking wait does. An explicit
        // maxDurationMs is the caller's own choice.
        ...(maxDurationMs === undefined && until && until !== 'one_step' ? { pauseAfterMs: maxWaitMs() } : {}),
      });

      // Fix Group 5: fold first-run classifications into the durable app map (not just a detached
      // artifact) so a runtime login/onboarding/paywall screen updates .swipium/app-map.json.
      let appMapUri: string | undefined;
      if (res.mapUpdates.length) {
        try {
          const { buildAppMap } = await import('../appMap/build.js');
          const built = buildAppMap(session.root, {
            mode: 'runtime_merge',
            at: new Date().toISOString(),
            sessionId: session.id,
            firstRunPatches: res.mapUpdates,
            persist: true,
          });
          appMapUri = built.save?.resourceUri;
        } catch {
          /* best-effort: the forward-compatible artifact still carries the patches */
        }
      }

      const payload = {
        sessionId: session.id,
        state: res.state,
        stoppedReason: res.stoppedReason,
        steps: res.steps,
        classifications: res.steps.map((s) => ({
          purpose: s.purpose,
          confidence: s.confidence,
          state: s.state,
          screenSignature: s.screenSignature,
        })),
        environment: res.environment,
        generatedAccountDecision: res.decision,
        policySource: res.policySource,
        generatedVariables: res.generatedVariables, // secrets already redacted
        appMapPatch: res.mapUpdates,
        appMapArtifactUri: res.mapArtifactUri ?? null,
        appMapUri: appMapUri ?? null,
        evidence: res.evidenceUris,
        pathTaken: res.pathTaken,
        accountOutcome: res.accountOutcome,
        loginOutcome: res.loginOutcome ?? null,
        nextRecommendedTool: res.nextRecommendedTool ?? null,
        needsInput: res.needsInput ?? null,
      };

      const summary =
        `🚦 first-run ${res.state}: ${res.steps.length} screen(s); path: ${res.pathTaken}; account: ${res.accountOutcome}\n` +
        `environment: ${res.environment.environment} (prodRisk=${res.environment.productionRisk}); generated account ${res.decision.allowed ? 'allowed' : 'refused'}\n` +
        `reason: ${res.stoppedReason}` +
        (res.loginOutcome
          ? `\n${res.loginOutcome.workflow.replace('_', ' ')}: ${res.loginOutcome.outcome}: ${res.loginOutcome.reason}`
          : '') +
        (res.generatedVariables.length ? `\ngenerated: ${res.generatedVariables.map((g) => `${g.varName}=${g.value}`).join(', ')}` : '') +
        (res.mapArtifactUri ? `\napp-map: ${res.mapArtifactUri}` : '') +
        (res.nextRecommendedTool ? `\nnext: ${res.nextRecommendedTool}` : '');

      // A genuine pause: surface the single NeedsInput question (not an error).
      if ((res.state === 'needs_input' || res.state === 'unsafe') && res.needsInput) {
        return qaNeedsInput(needsInputPayload(res.needsInput.kind, res.needsInput.reason), {
          sessionId: session.id,
          state: res.state,
          attempted: res.steps.map((s) => `classified "${s.purpose}" (confidence ${s.confidence})`),
          firstRun: payload,
        });
      }

      return qaOk(payload, summary);
    },
  );
}
