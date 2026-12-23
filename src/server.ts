import { statSync } from 'node:fs';
import { finishReinstalls } from './proof/reset.js';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  inputRequired,
  inputResponse,
  isInputRequiredResult,
} from '@modelcontextprotocol/server';
import type {
  CacheHint,
  CallToolResult,
  Implementation,
  InputRequiredResult,
  ListToolsResult,
  ProtocolEra,
  ServerContext as SdkServerContext,
} from '@modelcontextprotocol/server';
export { clientInfoOf } from './lib/clientInfo.js';
import { SessionStore, decodeUriSegment, encodeUriSegment, isWithinRoot, type Session } from './session/store.js';
import {
  AUTO_ANSWER_MS,
  burnConsent,
  declineConsent,
  issueConsentPrompt,
  noPromptDecision,
  operatorPolicyDecision,
  peekConsent,
  preapproveHint,
  redeemConsentPrompt,
  requestConsentDecision,
  runWithConsentScope,
  settleConsentAnswer,
  warnIgnoredPreapprovals,
  type ApprovalMechanism,
  type ConsentDecision,
  type ConsentRequest,
  type ElicitationProvider,
} from './consent/consent.js';
import { registerDoctor } from './tools/doctor.js';
import { registerStartSession } from './tools/startSession.js';
import { registerPrepareTarget } from './tools/prepareTarget.js';
import { registerScreenshot } from './tools/screenshot.js';
import { registerSnapshot } from './tools/snapshot.js';
import { registerAct } from './tools/act.js';
import { registerCheckHealth } from './tools/health.js';
import { registerNetwork, restoreAllNetwork, sessionsToRestoreOnShutdown } from './tools/network.js';
import { registerScreenRecord, stopAllRecordings } from './tools/screenRecord.js';
import { registerDevice } from './tools/device.js';
import { registerMetro, stopAllMetro } from './tools/metro.js';
import { registerAppControl } from './tools/appControl.js';
import { registerIos } from './tools/ios.js';
import { registerWda } from './tools/wda.js';
import { registerClearOverlay } from './tools/clearOverlay.js';
import { registerJobs, maxWaitSettingWarning, jobPollCall, RECOMMENDED_JOB_WAIT_MS } from './tools/jobs.js';
import { registerGetArtifact, readArtifactResource } from './tools/getArtifact.js';
import { registerNote } from './tools/note.js';
import { registerVisual } from './tools/visual.js';
import { registerFlow } from './tools/flow.js';
import { registerGenerate } from './tools/generate.js';
import { registerSmoke } from './tools/smoke.js';
import { registerReport } from './tools/report.js';
import { registerTestThis } from './tools/testThis.js';
import { registerPrepareIosTarget } from './tools/prepareIosTarget.js';
import { registerSuite } from './tools/suite.js';
import { registerExplore } from './tools/explore.js';
import { registerFirstRun } from './tools/firstRun.js';
import { registerAgentTools, SERVER_INSTRUCTIONS } from './tools/agent.js';
import { registerAppMap, resolveAppMapRoot, readAppMapResource, listAppMapResources, type ListedAppMapResource } from './tools/appMap.js';
import { appMapPath } from './appMap/store.js';
import { registerIssues } from './tools/issues.js';
import { registerTestSuite } from './tools/testSuite.js';
import { registerFlowRepair } from './tools/flowRepair.js';
import { registerWait } from './tools/wait.js';
import { registerMobileAudit } from './tools/mobileAudit.js';
import { registerFeatureTesting } from './tools/featureTesting.js';
import { registerResolveArtifact } from './tools/resolveArtifact.js';
import { registerResolveTarget } from './tools/resolveTarget.js';
import { registerBuild } from './tools/build.js';
import { registerBundletool } from './tools/bundletool.js';
import { registerPrompts } from './prompts/index.js';
import { log, logEnabled, logLevelSettingWarning } from './lib/logger.js';
import { rememberClientInfo } from './lib/clientInfo.js';
import { qaAnnotate, qaError, runWithResponseMode } from './lib/result.js';
import { recordThrownToolError, recordToolErrorFromResult } from './report/toolHealth.js';
import { computeSchemaHash, describeZodField, setSchemaHash, type ToolSurfaceEntry } from './lib/schemaHash.js';
import { REMOVED_TOOLS, STALE_CLIENT_HINT, SWIPIUM_VERSION, TOOL_COUNT, TOOL_NAMES, TOOL_NAME_SET, type ToolName } from './version.js';
import { toolAnnotations } from './lib/toolAnnotations.js';
import {
  MAX_ECHOED_KEYS,
  checkToolArgs,
  echoKey,
  strictToolSchema,
  toolInputJsonSchema,
  type ToolArgIssue,
  type ToolInputSchema,
  type ToolInputShape,
} from './lib/toolSchema.js';
import { CAPABILITY_GROUPS, codexCoreTools, toolsSettingWarning } from './core/capabilityGroups.js';
import { ensureAndroidToolsOnPath } from './lib/android.js';
import { annotateRootSource, clearClientRootsCache, clientRootUris, withRootResolutionRecording } from './context/projectRoot.js';
import { markModernServer } from './context/protocolEra.js';
import { reapOrphanedProcesses } from './session/processRegistry.js';
import { shutdownAndroidDumpers } from './drivers/androidDumper.js';
import { runWithSignal } from './lib/abortScope.js';
import { killAbortedProcessGroups } from './lib/spawn.js';
import { stableHash } from './lib/stableHash.js';
import { progressSinkFromContext, runWithProgressSink } from './lib/progressNotify.js';
import { SKILL_MD } from './skills/content.js';

export interface ServerContext {
  server: McpServer;
  sessions: SessionStore;
}

/** How long a consent prompt may stay open before it counts as unanswered (> refusal).
 * Explicit, because the SDK's default request timeout (60 s) is far too short for a human. */
export const ELICITATION_TIMEOUT_MS = 10 * 60_000;

/**
 * Elicitation provider (consent.ts header, THREAT_MODEL "compromised client self-approval"):
 * asks the connected client's HUMAN to decide a consent via the MCP elicitation capability
 * (`elicitation/create` with a flat one-boolean-field schema, per spec). Capabilities are only
 * known after `initialize` (and tools are registered before connect), so the capability check
 * happens lazily on every call, never at construction. Only a client that does NOT advertise
 * form elicitation yields 'unavailable' (portable re-call fallback). Once the prompt is sent,
 * `cancel`, a timeout, an aborted tool call or a transport error all reject/return 'cancelled',
 * which is a refusal (MCP spec: cancel = dismissed without an explicit choice, never consent).
 */
/** Consent-prompt field hygiene: the explain / command strings interpolate repo-derived values
 * (flow names, queries, URLs, configured argv). Strip control characters (incl. newlines, which
 * could fake a second "Will run:" line), bidi overrides and zero-width characters, collapse
 * whitespace, and cap the length. The caller then QUOTES the result. Exported for tests. */
export function sanitizePromptField(value: unknown, max = 300): string {
  const flat = String(value ?? '')
    .replace(/[\p{Cc}\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The out-of-band consent prompt text. Every interpolated field is sanitised and quoted
 * (JSON-style), the command is shown one quoted line per step, and the whole message is capped. */
export function buildConsentPromptMessage(req: ConsentRequest): string {
  const q = (v: unknown, max?: number) => JSON.stringify(sanitizePromptField(v, max));
  const lines = [`Swipium requests consent (risk: ${q(req.risk, 20)}) for action ${q(req.action, 60)}.`, `Details: ${q(req.explain, 600)}`];
  if (req.exactCommand) {
    const steps = String(req.exactCommand)
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .slice(0, 4);
    lines.push(steps.length > 1 ? 'Will run:' : `Will run: ${q(steps[0], 500)}`);
    if (steps.length > 1) for (const step of steps) lines.push(`  ${q(step, 500)}`);
  }
  const msg = lines.join('\n');
  return msg.length > 2000 ? `${msg.slice(0, 1999)}…` : msg;
}

/** The consent form: ONE flat boolean field (MCP elicitation allows flat primitive schemas only).
 * Shared by both eras: `elicitation/create` (2025) and the InputRequiredResult form (2026-07-28). */
const CONSENT_FORM_SCHEMA = {
  type: 'object' as const,
  properties: {
    approve: { type: 'boolean' as const, title: 'Approve', description: 'Allow Swipium to perform this action.' },
  },
  required: ['approve'],
};

function makeElicitationProvider(server: McpServer): ElicitationProvider {
  return async (req, ctx) => {
    // The SDK normalises a bare `elicitation: {}` capability to `{ form: {} }`.
    if (!server.server.getClientCapabilities()?.elicitation?.form) return 'unavailable';
    const answer = await server.server.elicitInput(
      {
        message: buildConsentPromptMessage(req),
        requestedSchema: CONSENT_FORM_SCHEMA,
      },
      {
        timeout: ELICITATION_TIMEOUT_MS,
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
        ...(ctx?.relatedRequestId !== undefined ? { relatedRequestId: ctx.relatedRequestId } : {}),
      },
    );
    if (answer.action === 'accept') return answer.content?.approve === true ? 'approved' : 'declined';
    if (answer.action === 'decline') return 'declined';
    return 'cancelled'; // 'cancel': dismissed without answering > refusal, never a self-approval fallback
  };
}

/** Ledger a consent that was decided WITHOUT the tool running (declined / cancelled / refused by
 * policy), so the audit trail shows the refusal next to the tool's own `requested` row. */
function recordConsentRefusal(
  sessions: SessionStore,
  tool: string,
  sessionId: unknown,
  consentId: string,
  req: ConsentRequest | undefined,
  mechanism: ApprovalMechanism,
  detail: string,
  failureCode: 'CONSENT_DECLINED' | 'CONSENT_CANCELLED' | 'CONSENT_REFUSED',
): void {
  if (!req || typeof sessionId !== 'string') return;
  const session = sessions.get(sessionId);
  if (!session) return;
  try {
    sessions.recordMutation(session, {
      tool,
      action: req.action,
      risk: req.risk,
      target: req.affects ?? {},
      consent: { required: true, consentId, approved: false, approvalMechanism: mechanism },
      status: 'refused',
      detail,
      failureCode, // qa_report gates a run that tested nothing with this code
    });
  } catch (e) {
    log('warn', 'failed to ledger a consent refusal', { tool, consentId, err: String(e) });
  }
}

/** A re-call with `{consentId, approve:false}` for a still-pending consent is an explicit decline
 * (concepts.md "Consent > Rules"): the challenge is burned, a `refused` ledger row written, and
 * CONSENT_DECLINED returned without running the tool (never a silent fresh challenge). undefined
 * when the call is not such a decline (the tool then runs and explains an unknown id). */
function explicitDeclineResult(sessions: SessionStore, tool: string, args: unknown): CallToolResult | undefined {
  const a = args as { consentId?: unknown; approve?: unknown; sessionId?: unknown } | undefined;
  if (a?.approve !== false || typeof a.consentId !== 'string' || !a.consentId) return undefined;
  const sessionId = typeof a.sessionId === 'string' && a.sessionId ? a.sessionId : undefined;
  const req = declineConsent(a.consentId, sessionId);
  if (!req) return undefined;
  recordConsentRefusal(sessions, tool, sessionId, a.consentId, req, 'client-assertion', 'declined (approve:false)', 'CONSENT_DECLINED');
  return qaError(
    {
      what: `Consent ${a.consentId} for "${req.action}" was declined (approve:false). Nothing ran.`,
      changedState: false,
      retrySafe: false,
      failureCode: 'CONSENT_DECLINED',
      nextSteps: ['Do not retry this action; ask the user before attempting it again (a re-call without consentId asks anew).'],
    },
    { action: req.action, declinedConsentId: a.consentId },
  );
}

function pendingConsentId(result: unknown): string | undefined {
  const sc = (result as CallToolResult | null | undefined)?.structuredContent as Record<string, unknown> | undefined;
  return sc?.requiresConsent === true && typeof sc.consentId === 'string' ? sc.consentId : undefined;
}

/** The session a routed consent envelope belongs to. qa_test_this creates its session
 *  before asking (the envelope carries `sessionId`), but the call's arguments do not, so a refusal
 *  would otherwise lose it and the agent could not qa_note / qa_report. Bounded; dropped once the
 *  consent is decided. */
const consentEnvelopeSession = new Map<string, string>();
function rememberEnvelopeSession(consentId: string, result: unknown): void {
  const sc = (result as CallToolResult | null | undefined)?.structuredContent as Record<string, unknown> | undefined;
  if (typeof sc?.sessionId !== 'string') return;
  if (consentEnvelopeSession.size >= 500) consentEnvelopeSession.delete(consentEnvelopeSession.keys().next().value as string);
  consentEnvelopeSession.set(consentId, sc.sessionId);
}

/** How the tool wrapper routes consents for one server instance (its protocol era + provider). */
interface ConsentRouting {
  era: ProtocolEra;
  /** This instance's 2025 elicitation provider (elicitation/create); unused on 2026 instances. */
  provider?: ElicitationProvider;
}

/** The InputRequiredResult key of the consent prompt (protocol 2026-07-28). */
export const CONSENT_INPUT_KEY = 'swipium_consent';

/** sha256 over the canonical JSON (sorted keys) of a tool call's validated arguments: binds a
 * 2026 consent prompt to the exact call it was issued for. Exported for tests. */
export function argsDigest(args: unknown): string {
  return stableHash(args ?? {});
}

/** Does this protocol 2026-07-28 request declare form elicitation in its per-request
 * `_meta` client capabilities? A bare `elicitation: {}` means form (spec + SDK reading); a client
 * that declares only `url` cannot show our form. */
export function requestSupportsFormElicitation(ctx: ToolCallContext | undefined): boolean {
  const caps = ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: unknown } | undefined;
  const el = caps?.elicitation;
  if (!el || typeof el !== 'object' || Array.isArray(el)) return false;
  const modes = el as { form?: unknown; url?: unknown };
  return modes.form !== undefined || modes.url === undefined;
}

/** requestState errors leave the tool wrapper as JSON-RPC errors, never as tool results. */
const requestStateErrors = new WeakSet<object>();

/** The JSON-RPC rejection of a requestState that does not redeem: the SDK's own frozen shape
 * (-32602, "Invalid or expired requestState", data.reason invalid_request_state). The detailed
 * reason goes to stderr only. */
function invalidRequestState(tool: string, why: string): ProtocolError {
  log('warn', 'rejected a tools/call requestState', { tool, reason: why });
  const err = new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid or expired requestState', { reason: 'invalid_request_state' });
  requestStateErrors.add(err);
  return err;
}

/** The InputRequiredResult that asks the client's user to decide `consentId` (2026-07-28). */
function consentInputRequired(req: ConsentRequest, token: string): InputRequiredResult {
  return inputRequired({
    inputRequests: {
      [CONSENT_INPUT_KEY]: inputRequired.elicit({
        mode: 'form',
        message: buildConsentPromptMessage(req),
        requestedSchema: CONSENT_FORM_SCHEMA,
      }),
    },
    requestState: token,
  });
}

/**
 * Consent routing (consent.ts header): when a tool handler returns a requiresConsent envelope,
 * route the pending consent through a REAL out-of-band user prompt before the envelope ever
 * reaches the model. Outcomes:
 *  - elicitation approved > re-invoke the SAME handler exactly once with the consent attached
 *    (the approval was recorded, so consumeConsent tags mechanism 'elicitation');
 *  - elicitation declined > CONSENT_DECLINED; cancelled/timed out/transport error >
 *    CONSENT_CANCELLED (retry-safe: a re-call issues a fresh prompt). Either way the challenge
 *    is burned (no approve:true self-approval afterwards) and a `refused` ledger row is written;
 *  - operator-policy (action listed in SWIPIUM_CONSENT_PREAPPROVE and allowed by its tier, see
 *    consent.ts operatorPolicyCovers) > re-invoke exactly like an elicitation approval, without
 *    prompting (consumeConsent tags it 'operator-policy');
 *  - refused (SWIPIUM_REQUIRE_ELICITATION=1 and no elicitation support) > CONSENT_REFUSED;
 *  - client-assertion (client does not advertise elicitation) > the portable envelope unchanged.
 * The re-invocation's result is never routed again, so this cannot loop; if it asks for a NEW
 * consent (the target changed under the prompt) that challenge is burned and CONSENT_CANCELLED
 * returned, so the model never receives a self-approvable envelope on an elicitation client.
 *
 * Protocol 2026-07-28 (routing.era 'modern'): there is no elicitation/create request to await.
 * After the operator pre-approval check, a request whose `_meta` client capabilities declare form
 * elicitation gets an InputRequiredResult carrying the same form and a single-use requestState
 * handle (consent.ts issueConsentPrompt); the client's user answers and the client retries the
 * call, which resumeConsentPrompt settles into the very same outcomes. A request without that
 * capability gets the portable envelope (or CONSENT_REFUSED under SWIPIUM_REQUIRE_ELICITATION=1).
 */
async function routePendingConsent(
  result: unknown,
  args: unknown[],
  reinvoke: (args: unknown[]) => unknown,
  ledger: { sessions: SessionStore; tool: string },
  routing: ConsentRouting,
): Promise<unknown> {
  const consentId = pendingConsentId(result);
  if (!consentId) return result;
  rememberEnvelopeSession(consentId, result);
  const first = (args[0] ?? {}) as Record<string, unknown>;
  const ctx = args[1] as ToolCallContext | undefined;
  const mcpReq = ctx?.mcpReq;
  const req = peekConsent(consentId); // read BEFORE deciding: a refusal burns the challenge
  let decision: ConsentDecision;
  if (routing.era === 'modern') {
    if (!req) return result;
    const byPolicy = operatorPolicyDecision(consentId);
    if (byPolicy) decision = byPolicy;
    else if (!requestSupportsFormElicitation(ctx)) decision = noPromptDecision(consentId);
    else {
      const sessionId = typeof first.sessionId === 'string' ? first.sessionId : undefined;
      const token = issueConsentPrompt(consentId, {
        tool: ledger.tool,
        argsDigest: argsDigest(first),
        ...(sessionId ? { sessionId } : {}),
      });
      if (!token) return result;
      log('debug', 'consent prompt sent as InputRequiredResult', { tool: ledger.tool, action: req.action, consentId });
      return consentInputRequired(req, token);
    }
  } else {
    decision = await requestConsentDecision(consentId, {
      signal: mcpReq?.signal,
      relatedRequestId: mcpReq?.id,
      provider: routing.provider,
    });
  }
  if (decision.mechanism === 'client-assertion') return result; // portable path (the model relays the consent envelope)
  return applyConsentDecision(decision, consentId, req, first, args, reinvoke, ledger);
}

/**
 * Protocol 2026-07-28: the client's retry of a tool call that answered our InputRequiredResult.
 * The requestState must redeem a live, single-use handle (consent.ts redeemConsentPrompt) issued
 * for THIS tool with THESE arguments (digest, sessionId included); anything else is rejected as
 * -32602 and never runs the tool. The binding is server-side, so a client or model cannot point an
 * answer at another consentId, session or action, and a replayed handle is already gone.
 *  - accept + approve:true > approved (re-invoke with the consent attached, ledgered 'elicitation');
 *  - accept + approve:false, or decline > CONSENT_DECLINED; cancel > CONSENT_CANCELLED;
 *  - answered after ELICITATION_TIMEOUT_MS > CONSENT_CANCELLED (the prompt expired);
 *  - no answer for our key > a fresh InputRequiredResult for the same consent (spec: ask again).
 * likelyAutomatic is measured from the InputRequiredResult to the retry.
 */
async function resumeConsentPrompt(
  token: string,
  args: unknown[],
  reinvoke: (args: unknown[]) => unknown,
  ledger: { sessions: SessionStore; tool: string },
): Promise<unknown> {
  const first = (args[0] ?? {}) as Record<string, unknown>;
  const ctx = args[1] as ToolCallContext | undefined;
  const handle = redeemConsentPrompt(token);
  if (!handle) throw invalidRequestState(ledger.tool, 'unknown, expired or already used');
  const sessionId = typeof first.sessionId === 'string' ? first.sessionId : undefined;
  if (handle.tool !== ledger.tool || handle.argsDigest !== argsDigest(first) || handle.sessionId !== sessionId) {
    // Bound to another call: burn the consent too (only the holder of the handle can get here).
    burnConsent(handle.consentId);
    throw invalidRequestState(ledger.tool, 'issued for a different tool call');
  }
  const req = peekConsent(handle.consentId);
  if (!req) throw invalidRequestState(ledger.tool, 'the consent is no longer pending');
  const elapsedMs = Date.now() - handle.issuedAt;
  let decision: Extract<ConsentDecision, { mechanism: 'elicitation' }>;
  if (elapsedMs > ELICITATION_TIMEOUT_MS) {
    decision = settleConsentAnswer(
      handle.consentId,
      'cancelled',
      elapsedMs,
      `the consent prompt expired after ${ELICITATION_TIMEOUT_MS} ms`,
    );
  } else {
    const answer = inputResponse(ctx?.mcpReq?.inputResponses, CONSENT_INPUT_KEY);
    if (answer.kind === 'missing') {
      // Retried without our answer (or with an unparseable one): ask again for the same consent.
      const again = issueConsentPrompt(handle.consentId, handle);
      if (!again) throw invalidRequestState(ledger.tool, 'the consent is no longer pending');
      return consentInputRequired(req, again);
    }
    if (answer.kind !== 'elicit') {
      decision = settleConsentAnswer(
        handle.consentId,
        'cancelled',
        elapsedMs,
        'the client answered the consent prompt with a non-elicitation result',
      );
    } else if (answer.action === 'accept') {
      decision = settleConsentAnswer(handle.consentId, answer.content?.approve === true ? 'approved' : 'declined', elapsedMs);
    } else {
      decision = settleConsentAnswer(handle.consentId, answer.action === 'decline' ? 'declined' : 'cancelled', elapsedMs);
    }
  }
  return applyConsentDecision(decision, handle.consentId, req, first, args, reinvoke, ledger);
}

/** The arguments of the single approved re-invocation. A call that created its session before
 * asking (qa_test_this without sessionId) is re-run IN that session: without it the handler would
 * create a second session and orphan the first with its requested ledger row. Exported for tests. */
export function consentReinvokeArgs(
  first: Record<string, unknown>,
  consentId: string,
  envelopeSession: string | undefined,
): Record<string, unknown> {
  const hasSession = typeof first.sessionId === 'string' && first.sessionId !== '';
  return { ...first, ...(!hasSession && envelopeSession ? { sessionId: envelopeSession } : {}), consentId, approve: true };
}

/** The outcome of a consent decision (shared by both eras): an envelope for a refusal, or the
 * tool re-invoked once with the consent attached for an approval. */
async function applyConsentDecision(
  decision: Exclude<ConsentDecision, { mechanism: 'client-assertion' }>,
  consentId: string,
  req: ConsentRequest | undefined,
  first: Record<string, unknown>,
  args: unknown[],
  reinvoke: (args: unknown[]) => unknown,
  ledger: { sessions: SessionStore; tool: string },
): Promise<unknown> {
  // The session the refused call belongs to (its argument, else the one the envelope created), so
  // the agent can still qa_note / qa_report after a refusal.
  const envelopeSession = consentEnvelopeSession.get(consentId);
  consentEnvelopeSession.delete(consentId);
  const refusedSessionId = typeof first.sessionId === 'string' ? first.sessionId : envelopeSession;
  const sessionExtra = refusedSessionId ? { sessionId: refusedSessionId } : {};
  if (decision.mechanism === 'refused') {
    recordConsentRefusal(ledger.sessions, ledger.tool, refusedSessionId, consentId, req, 'policy', decision.reason, 'CONSENT_REFUSED');
    return qaError(
      {
        what: decision.reason,
        changedState: false,
        retrySafe: false,
        failureCode: 'CONSENT_REFUSED',
        nextSteps: ['Connect with an MCP client that supports elicitation, or unset SWIPIUM_REQUIRE_ELICITATION.'],
      },
      sessionExtra,
    );
  }
  if (!decision.approved) {
    // A failed elicitation (timeout, transport error, aborted call) is not an answer: ledger it
    // as 'transport/abort' and never flag it as likely automatic.
    const failed = decision.failure !== undefined;
    recordConsentRefusal(
      ledger.sessions,
      ledger.tool,
      refusedSessionId,
      consentId,
      req,
      'elicitation',
      failed ? `transport/abort: ${decision.reason}` : decision.reason,
      decision.outcome === 'cancelled' ? 'CONSENT_CANCELLED' : 'CONSENT_DECLINED',
    );
    // Headless clients (codex exec, claude -p) answer prompts automatically: a near-instant
    // answer is flagged as likely automatic and only then carries the pre-approve hint (a real
    // human decline must not be nudged toward disabling consent).
    const action = req?.action ?? 'unknown';
    const likelyAutomatic = !failed && decision.elapsedMs < AUTO_ANSWER_MS;
    const extra = failed
      ? { action, answeredInMs: decision.elapsedMs, likelyAutomatic: false, elicitationFailure: decision.failure, ...sessionExtra }
      : { action, answeredInMs: decision.elapsedMs, likelyAutomatic, ...sessionExtra };
    // Under an auto-answering client a chat "go ahead" + re-call is auto-refused again, so
    // say outright that only the operator setting helps (never offer an in-chat approval).
    const hint = likelyAutomatic
      ? [
          preapproveHint(action, req),
          'Approving in chat and re-calling will not work in this client (its prompts are answered automatically): tell the user the operator setting above is the only way to allow this here.',
        ]
      : [];
    if (decision.outcome === 'cancelled') {
      return qaError(
        {
          what: decision.reason,
          changedState: false,
          retrySafe: true,
          failureCode: 'CONSENT_CANCELLED',
          nextSteps: [
            failed
              ? 'Nothing ran. The consent prompt failed (timeout, transport error or cancelled call) before anyone answered: re-call the tool (without consentId) to prompt again, or ask the user first.'
              : likelyAutomatic
                ? 'Nothing ran. The prompt was answered too fast for a human: do not re-call in a loop.'
                : 'Nothing ran. Re-call the tool (without consentId) to show the user a fresh consent prompt, or ask them first.',
            ...hint,
          ],
        },
        extra,
      );
    }
    return qaError(
      {
        what: likelyAutomatic
          ? `The client declined "${action}" in ${decision.elapsedMs} ms, likely automatically without showing the user`
          : 'User declined via elicitation prompt',
        changedState: false,
        retrySafe: false,
        failureCode: 'CONSENT_DECLINED',
        nextSteps: ['Do not retry this action; ask the user before attempting it again.', ...hint],
      },
      extra,
    );
  }
  const out = await reinvoke([consentReinvokeArgs(first, consentId, envelopeSession), ...args.slice(1)]);
  const again = pendingConsentId(out);
  if (again) {
    burnConsent(again);
    burnConsent(consentId);
    return qaError(
      {
        what: 'The action changed while the user was deciding, so the approval no longer matches it. Nothing ran.',
        changedState: false,
        retrySafe: true,
        failureCode: 'CONSENT_CANCELLED',
        nextSteps: ['Re-call the tool (without consentId) to prompt the user for the current action.'],
      },
      sessionExtra,
    );
  }
  return out;
}

/**
 * Wrap every tool handler so it runs inside the calling session's response mode.
 * Resolved once, centrally. Individual tools stay mode-agnostic.
 * `compact` shrinks the text channel; `structuredContent` always carries every field (element
 * lists are one-line @eN strings outside `verbose`, see snapshot/present.ts).
 * The same wrapper also routes requiresConsent envelopes through out-of-band elicitation
 * (routePendingConsent), so every consent-gated tool inherits it with zero per-tool changes.
 */
// Job kinds that never touch the device (host-side build / conversion); everything else a job
// runs (test_this, explore, test_feature, boot+install) drives the session's device.
const HOST_ONLY_JOB_PREFIXES = ['build:', 'bundletool:'];
/** Tools that DRIVE the device or the app on it (tap/type/swipe, install/launch/stop, boot/erase,
 * orientation/location/network, recorder, WDA/Metro wiring, or start a job that does). Explicit
 * allowlist: the readOnlyHint test also warned for tools that never touch the device (qa_note,
 * qa_generate, qa_suite_*, qa_app_map_*, qa_issue_log, qa_build...). Observation-only device
 * tools (qa_snapshot, qa_screenshot, qa_device_info, qa_check_health, qa_flow_repair) are left
 * out: they do not change what the job sees. Exported for tests. */
export const DEVICE_DRIVING_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  'qa_test_this',
  'qa_continue_from_blocker',
  'qa_prepare_target',
  'qa_prepare_ios_target',
  'qa_ios',
  'qa_wda',
  'qa_orientation',
  'qa_geolocation',
  'qa_network',
  'qa_metro',
  'qa_app_control',
  'qa_screen_record',
  'qa_act',
  'qa_clear_overlay',
  'qa_visual',
  'qa_smoke',
  'qa_explore',
  'qa_test_feature',
  'qa_flow_run',
  'qa_first_run',
  'qa_mobile_audit',
]);

/** Advisory note (never a block) when a device-driving tool is called on a session whose
 * background job is still driving the same device: the two can interleave taps/installs.
 * Exported for tests. */
export function runningJobNote(sessions: SessionStore, tool: string, sessionId: string | undefined): string | undefined {
  if (!sessionId || !DEVICE_DRIVING_TOOLS.has(tool as ToolName)) return undefined;
  const s = sessions.get(sessionId);
  if (!s) return undefined;
  for (const j of s.jobs.values()) {
    if (j.status !== 'running' || HOST_ONLY_JOB_PREFIXES.some((p) => j.kind.startsWith(p))) continue;
    return `job ${j.jobId} is still driving this device; actions may interleave. Poll ${jobPollCall(sessionId, j.jobId)} or qa_job_cancel first.`;
  }
  return undefined;
}

/** qaAnnotate, but keeps any notes the tool already put in structuredContent.notes. */
function annotateKeepingNotes(result: CallToolResult, note: string): CallToolResult {
  const prior = (result.structuredContent as { notes?: unknown } | undefined)?.notes;
  const out = qaAnnotate(result, [note]);
  if (Array.isArray(prior)) out.structuredContent = { ...(out.structuredContent as Record<string, unknown>), notes: [...prior, note] };
  return out;
}

/** One debug line per tool call (SWIPIUM_LOG_LEVEL=debug). Metadata only: argument values can
 * carry secrets and are never logged. */
function logToolCall(
  tool: string,
  sessionId: string | undefined,
  startedAt: number,
  out: CallToolResult | undefined,
  signal: AbortSignal | undefined,
): void {
  if (!logEnabled('debug')) return;
  const sc = out?.structuredContent as { failureCode?: unknown } | undefined;
  const failureCode = typeof sc?.failureCode === 'string' ? sc.failureCode : undefined;
  log('debug', 'tool call', {
    tool,
    ...(sessionId ? { sessionId } : {}),
    durationMs: Date.now() - startedAt,
    isError: out ? out.isError === true : true,
    ...(out ? {} : { threw: true }),
    ...(failureCode ? { failureCode } : {}),
    cancelled: signal?.aborted === true || failureCode === 'CANCELLED',
  });
}

/** One tool as Swipium serves it. tools/list and tools/call are answered from this table
 * (installToolHandlers), so argument validation, the stale-client mapping and the advertised
 * schemas never depend on SDK internals or SDK-version defaults. */
export interface ToolEntry {
  name: string;
  title?: string;
  description: string;
  annotations: Record<string, unknown>;
  /** Advertised `outputSchema` (TOOL_OUTPUT_SCHEMAS), for the few tools that declare one. */
  outputSchema?: Record<string, unknown>;
  /** Advertised `_meta` (e.g. anthropic/alwaysLoad). */
  meta?: Record<string, unknown>;
  /** z.object(shape).strict(): validates arguments and produces the advertised JSON schema. */
  schema: ToolInputSchema;
  /** Declared top-level parameters, in declaration order. */
  accepted: readonly string[];
  /** The wrapped handler (response mode, consent routing, cancellation scope); takes VALIDATED args. */
  handler: (args: Record<string, unknown>, ctx: SdkServerContext) => Promise<unknown>;
}

/** The parts of the SDK's per-request context (ServerContext) the tool wrapper reads; loose so
 * tests can hand a handler a minimal `{ mcpReq: { signal } }`. */
type ToolCallContext = {
  mcpReq?: {
    signal?: AbortSignal;
    id?: string | number;
    /** The request's `_meta` (progressToken). */
    _meta?: { progressToken?: unknown };
    notify?: (n: { method: string; params?: Record<string, unknown> }) => Promise<void>;
    /** Protocol 2026-07-28 per-request `_meta` envelope (client capabilities, version). */
    envelope?: Partial<Record<string, unknown>>;
    /** Protocol 2026-07-28 retry: the client's answers to our InputRequiredResult. */
    inputResponses?: Record<string, unknown>;
    /** Protocol 2026-07-28 retry: the echoed requestState (raw string, no SDK verify hook). */
    requestState?: () => unknown;
  };
};

/** Tools the client should load up front instead of deferring them behind tool search
 * (`_meta["anthropic/alwaysLoad"]`): the canonical loop. */
export const ALWAYS_LOAD_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>(['qa_test_this', 'qa_status', 'qa_act', 'qa_snapshot']);

/** Permissive output schemas (core keys only, additionalProperties allowed) for the tools agents
 * chain on most. Only keys every non-error result carries are required (a consent envelope from
 * qa_test_this carries no `ok`, so nothing is required there). Exported for tests. */
export const TOOL_OUTPUT_SCHEMAS: Partial<Record<ToolName, Record<string, unknown>>> = {
  qa_test_this: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      sessionId: { type: 'string' },
      state: { type: 'string', description: 'running | completed | blocked | unsafe | needs_input | ready' },
      mode: { type: 'string' },
      jobId: { type: 'string' },
      reportUri: { type: 'string' },
      requiresConsent: { type: 'boolean' },
      consentId: { type: 'string' },
    },
    additionalProperties: true,
  },
  qa_job_status: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      jobId: { type: 'string' },
      kind: { type: 'string' },
      status: { type: 'string', enum: ['running', 'done', 'failed', 'cancelled'] },
      // Read-time job contract (src/tools/jobs.ts jobContract; documented in docs/tools.md).
      terminal: { type: 'boolean' },
      state: { type: 'string' },
      startedAt: { type: 'string' },
      endedAt: { type: ['string', 'null'] },
      durationMs: { type: ['number', 'null'] },
      failureCode: { type: ['string', 'null'] },
      progressDetail: {},
      result: {},
      error: {},
      artifactUris: { type: 'array', items: { type: 'string' } },
      waited: { type: 'object', properties: { waitedMs: { type: 'number' }, timedOut: { type: 'boolean' } } },
    },
    required: ['ok', 'jobId', 'kind', 'status', 'terminal', 'state', 'startedAt', 'endedAt', 'durationMs', 'failureCode'],
    additionalProperties: true,
  },
  qa_act: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      changed: { type: 'boolean' },
      settled: { type: 'boolean' },
      elements: { type: 'array' },
    },
    required: ['ok'],
    additionalProperties: true,
  },
  qa_snapshot: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      screen: { type: 'string' },
      elementCount: { type: 'number' },
      elements: { type: 'array' },
      diff: {},
    },
    required: ['ok'],
    additionalProperties: true,
  },
};

/** SWIPIUM_TOOLS=core lists only the core tool set (the same set `swipium init codex` suggests as
 * enabled_tools); anything else (default) lists every tool. Read when a server instance is built. */
export function hiddenToolNames(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  if (env.SWIPIUM_TOOLS?.trim().toLowerCase() !== 'core') return new Set();
  const core = new Set(codexCoreTools());
  return new Set(TOOL_NAMES.filter((n) => !core.has(n)));
}

function hiddenToolError(name: string): CallToolResult {
  return qaError(
    {
      what: `${name} is hidden because SWIPIUM_TOOLS=core. Nothing was run.`,
      changedState: false,
      retrySafe: false,
      failureCode: 'INVALID_ARGUMENT',
      nextSteps: [
        'Use a listed (core) tool instead, or set SWIPIUM_TOOLS=all in the MCP server env and restart the client to enable every tool.',
      ],
    },
    { hiddenTool: name },
  );
}

/** Largest combined count of array elements + object members one tools/call `arguments` may carry
 * (also passed to the SDK as maxToolInputElements). Generous for real calls (flows, suite edits);
 * it bounds pathological payloads before validation walks them. */
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

/** Count array elements + object members of `value`, stopping once past `max`. Exported for tests. */
export function toolInputElementCount(value: unknown, max = MAX_TOOL_INPUT_ELEMENTS): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    const children = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
    for (const child of children) {
      if (++count > max) return count;
      if (child !== null && typeof child === 'object') stack.push(child);
    }
  }
  return count;
}

function rememberRequestClientInfo(server: McpServer, ctx: ToolCallContext | undefined): void {
  const info = ctx?.mcpReq?.envelope?.[CLIENT_INFO_META_KEY] as Implementation | undefined;
  if (info && typeof info === 'object' && typeof info.name === 'string') rememberClientInfo(server, info);
}

/**
 * Collect every tool the register* functions declare into Swipium's own table (the SDK's
 * registerTool is replaced on this instance, so McpServer keeps no tool registry of its own):
 * schema-hash surface, annotations, output schema and the wrapped handler.
 */
function installResponseModeWrapper(
  server: McpServer,
  sessions: SessionStore,
  surface: ToolSurfaceEntry[],
  attempted: Set<string>,
  tools: Map<string, ToolEntry>,
  routing: ConsentRouting,
): void {
  const valid = (m: unknown): m is 'compact' | 'normal' | 'verbose' => m === 'compact' || m === 'normal' || m === 'verbose';
  type Register = (name: string, config: unknown, handler: (...a: unknown[]) => unknown) => undefined;
  (server as unknown as { registerTool: Register }).registerTool = (name, config, handler) => {
    attempted.add(name);
    if (!TOOL_NAME_SET.has(name)) return undefined; // assertToolSurface() makes this drop loud at startup
    // Capture the tool surface (name + description + per-field type descriptors) for the schema hash.
    // Encoding each field's zod shape catches nested enum/type/optionality changes.
    const cfg = config as { title?: string; description?: string; inputSchema?: ToolInputShape } | undefined;
    const inputKeys = Object.entries(cfg?.inputSchema ?? {}).map(([k, v]) => `${k}:${describeZodField(v)}`);
    surface.push({ name, description: cfg?.description ?? '', inputKeys });
    // MCP annotations for every tool, from one reviewed table (src/lib/toolAnnotations.ts).
    const annotations = toolAnnotations(name as ToolName) as unknown as Record<string, unknown>;
    const wrapped = async (...a: unknown[]) => {
      const first = a[0] as { sessionId?: string; responseMode?: unknown } | undefined;
      // Prefer the existing session's mode; fall back to a directly-passed responseMode so the
      // session-CREATING call (qa_start_session, no sessionId yet) also honors compact.
      const fromSession = first?.sessionId ? sessions.get(first.sessionId)?.responseMode : undefined;
      const mode = (fromSession ?? (valid(first?.responseMode) ? first!.responseMode : 'normal')) as 'compact' | 'normal' | 'verbose';
      // Every call records the project root it resolves (if any) so the result carries
      // `rootSource` (+ a note when the root was only guessed from the server cwd).
      // Consents minted/consumed during this call are bound to its sessionId (consent.ts).
      // Cancellation: the call's MCP signal (ctx.mcpReq.signal, the handler's last argument) is
      // scoped to THIS call (abortScope): driver adb/WDA calls made by the tool abort with it, and a
      // background job's signal (bound by the job itself) never leaks into or out of it.
      const callCtx = a[a.length - 1] as ToolCallContext | undefined;
      const signal = callCtx?.mcpReq?.signal;
      const callSignal = signal instanceof AbortSignal ? signal : undefined;
      // notifications/progress for calls that wait on a job (src/lib/progressNotify.ts).
      const progressSink = progressSinkFromContext(callCtx);
      // Protocol 2026-07-28: a retry answering our consent InputRequiredResult echoes requestState.
      const state =
        routing.era === 'modern' && typeof callCtx?.mcpReq?.requestState === 'function' ? callCtx.mcpReq.requestState() : undefined;
      // A consent asked from inside the call's work (consent.ts requestInlineConsent, e.g. the
      // Android dumper's jar push) reaches the human through this call: 2025 era only (2026-07-28
      // has no server-to-client request to await mid-call, so such consents fall back there).
      const inlineElicitation =
        routing.era !== 'modern' && routing.provider
          ? { provider: routing.provider, signal: callSignal, relatedRequestId: callCtx?.mcpReq?.id }
          : undefined;
      const run = async (callArgs: unknown[]) => {
        const { value, resolved } = await runWithSignal(callSignal, () =>
          runWithProgressSink(progressSink, () =>
            withRootResolutionRecording(async () =>
              // The scope follows the args actually run: an approved re-invocation may carry the
              // session its envelope created (consentReinvokeArgs).
              runWithConsentScope(
                (callArgs[0] as { sessionId?: string } | undefined)?.sessionId,
                () => runWithResponseMode(mode, () => handler(...callArgs)),
                inlineElicitation,
              ),
            ),
          ),
        );
        return annotateRootSource(value, resolved);
      };
      // Checked BEFORE the call so a tool that starts its own job never warns about itself.
      const jobNote = runningJobNote(sessions, name, first?.sessionId);
      const startedAt = Date.now();
      let out: CallToolResult | undefined;
      let interim = false;
      try {
        let routed: unknown;
        if (state !== undefined) {
          if (typeof state !== 'string') throw invalidRequestState(name, 'not a string');
          routed = await resumeConsentPrompt(state, a, run, { sessions, tool: name });
        } else {
          routed =
            explicitDeclineResult(sessions, name, first) ??
            (await routePendingConsent(await run(a), a, run, { sessions, tool: name }, routing));
        }
        // An InputRequiredResult is an interim answer (the client's user is being asked): no tool
        // status, no notes, it goes to the client as is.
        if (isInputRequiredResult(routed)) {
          interim = true;
          return routed;
        }
        out = routed as CallToolResult;
        recordToolErrorFromResult(sessions, name, a[0], out, callSignal); // qa_report tool status (report/toolHealth.ts)
        return jobNote ? annotateKeepingNotes(out, jobNote) : out;
      } catch (e) {
        // A tool that threw still counts against the TOOL status (otherwise a raw adb launch
        // timeout could still read "Tool status: PASS"). The error itself goes to the client unchanged.
        recordThrownToolError(sessions, name, a[0], e, callSignal);
        throw e;
      } finally {
        if (interim) log('debug', 'tool call', { tool: name, durationMs: Date.now() - startedAt, inputRequired: true });
        else logToolCall(name, first?.sessionId, startedAt, out, callSignal);
      }
    };
    const schema = strictToolSchema(cfg?.inputSchema);
    const outputSchema = TOOL_OUTPUT_SCHEMAS[name as ToolName];
    tools.set(name, {
      name,
      ...(cfg?.title !== undefined ? { title: cfg.title } : {}),
      description: cfg?.description ?? '',
      annotations,
      ...(outputSchema ? { outputSchema } : {}),
      ...(ALWAYS_LOAD_TOOLS.has(name as ToolName) ? { meta: { 'anthropic/alwaysLoad': true } } : {}),
      schema,
      accepted: Object.keys(cfg?.inputSchema ?? {}),
      handler: (args, extra) => wrapped(args, extra),
    });
    return undefined;
  };
}

/** Legacy (≤ 1.5) call shapes that a client spawned before the upgrade may still send, mapped to
 * the 2.0 replacement. Returned as a typed STALE_CLIENT error instead of a raw "Tool not found" /
 * zod validation message, WITHOUT polluting the current schemas/descriptions. Exported for tests. */
export function staleClientReplacement(name: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!TOOL_NAME_SET.has(name)) return REMOVED_TOOLS[name];
  const action = args?.action;
  if (name === 'qa_ios' && typeof action === 'string') {
    if (action === 'screenshot') return 'qa_screenshot { sessionId }';
    if (action.startsWith('wda_')) return `qa_wda { sessionId, action: "${action.slice(4) || 'status'}" }`;
  }
  if (name === 'qa_wait' && args?.for === 'job_done') return `qa_job_status { sessionId, jobId, waitMs:${RECOMMENDED_JOB_WAIT_MS} }`;
  return undefined;
}

function staleClientError(name: string, replacement: string): CallToolResult {
  return qaError(
    {
      // Every legacy shape mapped here went away in the 2.0.0 surface redesign (tools.md "Migrating from 1.5.0").
      what: `${name} (this call shape) no longer exists (removed in Swipium 2.0.0; this server is v${SWIPIUM_VERSION}); use ${replacement}`,
      changedState: false,
      retrySafe: true,
      failureCode: 'STALE_CLIENT',
      nextSteps: [`Call ${replacement} instead.`, 'Restart the MCP client so it reloads the current tool list.'],
      clientHint: STALE_CLIENT_HINT,
    },
    { removedCall: name, replacement },
  );
}

/** Top-level argument keys a tool's input schema does not declare. The advertised JSON schema
 * says additionalProperties:false, and the tool's strict zod object rejects them too: a call like
 * qa_app_control { action:"force_stop", appId:"other.app" } must never run against the session's
 * app while the caller believes it targeted another. Deprecated aliases that are still declared in
 * the schema are accepted (they are schema properties). Exported for tests. */
export function unknownArgumentKeys(args: Record<string, unknown> | undefined, accepted: readonly string[]): string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const known = new Set(accepted);
  return Object.keys(args).filter((k) => !known.has(k));
}

export function unknownArgumentsError(name: string, unknown: string[], accepted: readonly string[]): CallToolResult {
  const shown = unknown.slice(0, MAX_ECHOED_KEYS).map(echoKey);
  const more = unknown.length > shown.length ? ` (+${unknown.length - shown.length} more)` : '';
  const list = (keys: readonly string[]) => keys.map((k) => JSON.stringify(k)).join(', ');
  return qaError(
    {
      what: `${name} does not accept the argument${unknown.length === 1 ? '' : 's'} ${list(shown)}${more}. Nothing was run.`,
      changedState: false,
      retrySafe: true,
      failureCode: 'INVALID_ARGUMENT',
      nextSteps: [
        `Remove ${list(shown)}${more} and re-call. Accepted parameters: ${accepted.length ? list(accepted) : '(none)'}.`,
        'If the tool list looks outdated, restart the MCP client so it reloads the current schemas.',
      ],
    },
    { unknownArguments: shown, ...(more ? { unknownArgumentCount: unknown.length } : {}), acceptedParameters: [...accepted] },
  );
}

/** Typed INVALID_ARGUMENT envelope for schema-validation failures (missing / wrong-typed / bad enum
 * arguments), one `path: message` entry per issue ("sessionId: Required; target.text: Expected
 * string, received number"). `issues` are already capped (checkToolArgs); `total` is the uncapped
 * count. Exported for tests. */
export function invalidArgumentsError(
  name: string,
  issues: ReadonlyArray<ToolArgIssue>,
  total: number,
  accepted: readonly string[],
): CallToolResult {
  const more = total > issues.length ? `; (+${total - issues.length} more)` : '';
  const what = issues.map((i) => `${i.path}: ${i.message}`).join('; ') + more;
  const list = (keys: readonly string[]) => keys.map((k) => JSON.stringify(k)).join(', ');
  return qaError(
    {
      what: `${name}: invalid arguments: ${what}. Nothing was run.`,
      changedState: false,
      retrySafe: true,
      failureCode: 'INVALID_ARGUMENT',
      nextSteps: [
        `Fix the listed argument(s) and re-call. Accepted parameters: ${accepted.length ? list(accepted) : '(none)'}.`,
        'If the tool list looks outdated, restart the MCP client so it reloads the current schemas.',
      ],
    },
    { invalidArguments: [...issues], acceptedParameters: [...accepted] },
  );
}

/** JSON-RPC code for "resource not found" on the wire: -32602 (Invalid params) with the URI in
 * `data`. MCP 2025-11-25 suggested -32002 (what Swipium sent up to 2.1); SDK v2 rewrites -32002 to
 * -32602 at its encode seam on every protocol revision, and 2026-07-28 requires -32602. The spec
 * asks clients to accept both. */
export const RESOURCE_NOT_FOUND = ProtocolErrorCode.InvalidParams;

/** resources/read for a URI that matches a template but names nothing that exists: the SDK's
 * typed ResourceNotFoundError (code RESOURCE_NOT_FOUND, `data.uri`) with a reason, instead of the
 * generic -32603 a plain Error becomes. */
export function resourceNotFound(uri: string, why: string): ProtocolError {
  return new ResourceNotFoundError(uri, `Resource not found: ${uri}: ${why}`);
}

/** tools/call result for a tool name nobody registered: the isError text result SDK 1.x has always
 * produced (kept verbatim so clients see the same answer whatever SDK serves them). */
function unknownToolResult(name: string): CallToolResult {
  return { content: [{ type: 'text', text: `MCP error -32602: Tool ${name} not found` }], isError: true };
}

/**
 * tools/list and tools/call, answered from the ToolEntry table through the SDK's public low-level
 * `Server.setRequestHandler` (replacing the handlers McpServer installed at registration):
 *  - tools/list: every tool with its strict-object JSON schema (no `$schema` key), computed once.
 *    2025-era instances keep registration order (unchanged since 2.0); protocol 2026-07-28
 *    instances list tools sorted by name (deterministic order, cache-friendly). The schema hash is
 *    order-independent (it sorts by name itself), so it is the same for both;
 *  - tools/call, in order: removed tool names and legacy call shapes > STALE_CLIENT (with the
 *    replacement + stale-client hint); unknown tool names > the SDK 1.x "Tool not found" isError
 *    result; undeclared top-level arguments > INVALID_ARGUMENT (unknownArguments); schema failures
 *    > INVALID_ARGUMENT (invalidArguments), or STALE_CLIENT when the call is a legacy shape; then
 *    the wrapped handler runs with the validated arguments and the SDK request context. A handler
 *    that throws becomes an isError text result, as McpServer does.
 * SWIPIUM_TOOLS=core (hiddenToolNames): hidden tools are left out of tools/list and a call to one
 * gets an error naming SWIPIUM_TOOLS=all. Arguments larger than MAX_TOOL_INPUT_ELEMENTS are
 * rejected before validation.
 */
function installToolHandlers(server: McpServer, tools: ReadonlyMap<string, ToolEntry>, era: ProtocolEra): void {
  const hidden = hiddenToolNames();
  let listed: Array<Record<string, unknown>> | undefined;
  server.server.setRequestHandler('tools/list', () => {
    const ordered = [...tools.values()].filter((t) => !hidden.has(t.name));
    if (era === 'modern') ordered.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    listed ??= ordered.map((t) => ({
      name: t.name,
      ...(t.title !== undefined ? { title: t.title } : {}),
      description: t.description,
      inputSchema: toolInputJsonSchema(t.schema),
      ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
      annotations: t.annotations,
      ...(t.meta ? { _meta: t.meta } : {}),
    }));
    return { tools: listed } as ListToolsResult;
  });
  server.server.setRequestHandler('tools/call', async (request, ctx): Promise<CallToolResult | InputRequiredResult> => {
    const name = String(request.params.name);
    const args = request.params.arguments as Record<string, unknown> | undefined;
    const startedAt = Date.now();
    if (era === 'modern') rememberRequestClientInfo(server, ctx as ToolCallContext);
    // Envelopes built here never reach the tool wrapper (the handler did not run): still log the
    // debug tool-call line for them. Session ids are caller input here: only a sane string is logged.
    const rejected = (out: CallToolResult): CallToolResult => {
      const sid = typeof args?.sessionId === 'string' && args.sessionId.length <= 64 ? args.sessionId : undefined;
      logToolCall(name.slice(0, 100), sid, startedAt, out, undefined);
      return out;
    };
    const replacement = staleClientReplacement(name, args);
    const tool = tools.get(name);
    if (!tool) return replacement ? rejected(staleClientError(name, replacement)) : unknownToolResult(name);
    if (hidden.has(name)) return rejected(hiddenToolError(name));
    if (toolInputElementCount(args) > MAX_TOOL_INPUT_ELEMENTS) {
      return rejected(
        qaError({
          what: `${name}: arguments contain more than ${MAX_TOOL_INPUT_ELEMENTS} array elements / object members. Nothing was run.`,
          changedState: false,
          retrySafe: false,
          failureCode: 'INVALID_ARGUMENT',
          nextSteps: ['Send a smaller payload (e.g. split a large suite update or flow into several calls).'],
        }),
      );
    }
    if (!replacement) {
      const unknown = unknownArgumentKeys(args, tool.accepted);
      if (unknown.length) return rejected(unknownArgumentsError(name, unknown, tool.accepted));
    }
    const checked = checkToolArgs(tool.schema, args);
    if (!checked.ok) {
      // Legacy enum values fail the CURRENT schema: say what replaced them instead.
      if (replacement) return rejected(staleClientError(`${name} ${JSON.stringify(args?.action ?? args?.for)}`, replacement));
      return rejected(invalidArgumentsError(name, checked.issues, checked.total, tool.accepted));
    }
    try {
      const result = await tool.handler(checked.data, ctx);
      // Protocol 2026-07-28 consent prompt: the SDK seam checks it against the request's
      // capabilities and the client retries the call with the answer.
      if (isInputRequiredResult(result)) return result;
      // projectCallToolResult: the SDK's per-era result projection, which low-level tools/call
      // handlers apply themselves (identity for Swipium's object-shaped structuredContent).
      return server.server.projectCallToolResult(result as CallToolResult, tool.outputSchema);
    } catch (error) {
      if (error && typeof error === 'object' && requestStateErrors.has(error)) throw error; // -32602 on the wire
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  });
}

/** Startup assertion: every registerTool() call must be
 * allowlisted in TOOL_NAMES, and every TOOL_NAMES entry must actually get registered.
 * Without this, a tool missing from the allowlist is silently discarded by the wrapper
 * above, and a stale TOOL_NAMES entry silently over-reports the surface. Fail LOUDLY. */
function assertToolSurface(attempted: ReadonlySet<string>): void {
  const missing = TOOL_NAMES.filter((n) => !attempted.has(n));
  const extra = [...attempted].filter((n) => !TOOL_NAME_SET.has(n));
  // Every tool sits in exactly one capability group (qa_status orientation + docs/tools.md layout).
  const grouped = CAPABILITY_GROUPS.flatMap((g) => g.tools);
  const ungrouped = TOOL_NAMES.filter((n) => grouped.filter((t) => t === n).length !== 1);
  if (ungrouped.length)
    throw new Error(`CAPABILITY_GROUPS (src/core/capabilityGroups.ts) must list each tool exactly once: ${ungrouped.join(', ')}`);
  if (missing.length === 0 && extra.length === 0 && attempted.size === TOOL_NAMES.length) return;
  throw new Error(
    `Tool surface mismatch: ${attempted.size} tools registered vs ${TOOL_NAMES.length} in TOOL_NAMES (src/version.ts).` +
      (missing.length ? `\n  Missing (allowlisted but never registered): ${missing.join(', ')}` : '') +
      (extra.length ? `\n  Extra (registered but not in TOOL_NAMES, so they would be silently dropped): ${extra.join(', ')}` : '') +
      '\nFix: add/remove the tool in TOOL_NAMES and CAPABILITY_GROUPS, or register it in createServer().',
  );
}

/** resources/list size cap. The SDK aggregates every template's list callback into one
 * un-paginated resources/list response, so each listing stays bounded. */
const RESOURCE_LIST_CAP = 100;

/** Cap a resources/list result and DISCLOSE the truncation on the final entry's description.
 * Silent truncation is forbidden. Clients read anything omitted here directly by URI
 * (qa_get_artifact / qa_app_map_read always cover the full set). */
function capResourceListing<T extends { description?: string }>(all: T[], cap = RESOURCE_LIST_CAP): T[] {
  if (all.length <= cap) return all;
  const shown = all.slice(0, cap);
  const last = shown[shown.length - 1];
  last.description = `${last.description ? `${last.description} ` : ''}[listing capped: showing ${cap} of ${all.length}; the rest remain readable by URI]`;
  return shown;
}

/** Project roots the CURRENT client works in: its MCP roots (2025-era clients that advertise the
 * capability) plus the roots of sessions created or used in this server process. resources/list is scoped to
 * these so one client never browses another project's artifacts from the machine-wide registry. */
async function currentProjectRoots(server: McpServer, sessions: SessionStore): Promise<string[]> {
  const roots = new Set(sessions.activeRoots());
  // Cached per instance (clientRootUris); [] on a 2026-07-28 instance or when roots/list fails.
  for (const uri of await clientRootUris(server)) if (uri.startsWith('file://')) roots.add(fileURLToPath(uri));
  return [...roots];
}

/** Sessions whose artifacts/maps may be LISTED: inside a current project root. */
function sessionsInRoots(sessions: SessionStore, roots: string[]): Session[] {
  return sessions.list().filter((s) => roots.some((r) => isWithinRoot(s.root, r)));
}

/** Re-encode a stored artifact URI so every segment matches the qa-artifact template (older
 * records stored raw names; a raw `/` inside the name spans several segments). */
function listedArtifactUri(uri: string): string {
  const prefix = 'swipium://session/';
  if (!uri.startsWith(prefix)) return uri;
  const [id = '', kind = '', ...rest] = uri.slice(prefix.length).split('/');
  const seg = (x: string) => encodeUriSegment(decodeUriSegment(x));
  return `${prefix}${seg(id)}/${seg(kind)}/${seg(rest.map(decodeUriSegment).join('/'))}`;
}

/** App-map listings load every map JSON, so cache per scope, keyed on each root's map mtime.
 * The short TTL also covers roots known only to src/tools/appMap.ts's in-process registry. */
const APP_MAP_LIST_TTL_MS = 10_000;
function makeAppMapLister(sessions: SessionStore) {
  const cache = new Map<string, { key: string; at: number; value: ListedAppMapResource[] }>();
  return (roots: string[], which: 'full' | 'sections'): ListedAppMapResource[] => {
    const scoped = sessionsInRoots(sessions, roots);
    const scopedRoots = [...new Set([...scoped.map((s) => s.root), ...roots])].sort();
    const key = scopedRoots
      .map((r) => {
        try {
          return `${r}@${statSync(appMapPath(r)).mtimeMs}`;
        } catch {
          return `${r}@-`;
        }
      })
      .join('|');
    const hit = cache.get(which);
    if (hit && hit.key === key && Date.now() - hit.at < APP_MAP_LIST_TTL_MS) return hit.value;
    // listAppMapResources enumerates roots via store.list(); hand it only the in-scope roots.
    const scopedStore = { list: () => scopedRoots.map((root) => ({ root })) } as unknown as SessionStore;
    const value = listAppMapResources(scopedStore, which);
    cache.set(which, { key, at: Date.now(), value });
    return value;
  };
}

/** Protocol 2026-07-28 cache hints (`ttlMs` / `cacheScope`, SEP-2549). The SDK carries them on a
 * symbol-keyed field that only its 2026 encoder reads, so 2025-era responses are byte-identical.
 *  - tools, prompts, resource templates and server/discover never change while the process runs
 *    (a new Swipium version is a new process): fresh for an hour, identical for every user;
 *  - resources/list (session artifacts, app maps of the current project) and resources/read change
 *    as the run goes and name local paths: always stale, never shared. */
export const SERVER_CACHE_HINTS: Readonly<Record<string, CacheHint>> = {
  'server/discover': { ttlMs: 3_600_000, cacheScope: 'public' },
  'tools/list': { ttlMs: 3_600_000, cacheScope: 'public' },
  'prompts/list': { ttlMs: 3_600_000, cacheScope: 'public' },
  'resources/templates/list': { ttlMs: 3_600_000, cacheScope: 'public' },
  'resources/list': { ttlMs: 0, cacheScope: 'private' },
  'resources/read': { ttlMs: 0, cacheScope: 'private' },
};

/** URI of the swipium-qa skill resource. */
export const SKILL_RESOURCE_URI = 'skill://swipium-qa/SKILL.md';

export interface CreateServerOptions {
  /** The protocol era this instance serves (serveStdio picks it per connection). Default 'legacy':
   *  an instance connected by hand (tests, embedders) negotiates with `initialize`. */
  era?: ProtocolEra;
  /** Share one SessionStore across the instances one process builds (serveStdio may build a
   *  `server/discover` probe instance before the connection settles on its era). */
  sessions?: SessionStore;
}

/** Construct the server and register all tools + the artifact resource. Exported for tests. */
export function createServer(options: CreateServerOptions = {}): ServerContext {
  const era: ProtocolEra = options.era ?? 'legacy';
  // tools capability declared up front (tools/list + tools/call are Swipium's own handlers,
  // installToolHandlers); the tool list never changes while the process runs, so no listChanged.
  const server = new McpServer(
    { name: 'swipium', version: SWIPIUM_VERSION },
    {
      capabilities: { tools: { listChanged: false } },
      instructions: SERVER_INSTRUCTIONS,
      cacheHints: SERVER_CACHE_HINTS,
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
    },
  );
  // Out-of-band consent (consent.ts header): when the connected client supports MCP
  // elicitation, pending consents are decided by a real user prompt instead of a
  // model-mediated re-call. 2025 era: the provider checks client capabilities lazily per call,
  // since they are only known after `initialize` (long after tool registration). 2026-07-28: the
  // prompt rides in an InputRequiredResult (routePendingConsent), gated on the per-request
  // capabilities; the instance is marked so nothing tries a server-to-client request.
  let provider: ElicitationProvider | undefined;
  if (era === 'modern') markModernServer(server);
  else {
    provider = makeElicitationProvider(server);
    // MCP roots are cached per instance (context/projectRoot.ts); the client says when they change.
    server.server.setNotificationHandler('notifications/roots/list_changed', () => clearClientRootsCache(server));
  }
  warnIgnoredPreapprovals(); // SWIPIUM_CONSENT_PREAPPROVE: one stderr line for ignored names
  const sessions = options.sessions ?? new SessionStore();
  const surface: ToolSurfaceEntry[] = [];
  const attemptedToolNames = new Set<string>();
  const tools = new Map<string, ToolEntry>();
  installResponseModeWrapper(server, sessions, surface, attemptedToolNames, tools, { era, ...(provider ? { provider } : {}) });

  // Setup / context
  registerDoctor(server);
  registerStartSession(server, sessions);
  registerPrepareTarget(server, sessions);
  registerIos(server, sessions);
  registerWda(server, sessions);
  // Device / app environment parity
  registerDevice(server, sessions);
  registerNetwork(server, sessions);
  registerMetro(server, sessions);
  registerAppControl(server, sessions);
  registerScreenRecord(server, sessions);
  // Observation / action / oracle
  registerScreenshot(server, sessions);
  registerSnapshot(server, sessions);
  registerAct(server, sessions);
  registerClearOverlay(server, sessions);
  registerCheckHealth(server, sessions);
  // Jobs / artifacts / reporting (M6)
  registerJobs(server, sessions);
  registerGetArtifact(server, sessions);
  registerNote(server, sessions);
  registerVisual(server, sessions);
  registerFlow(server, sessions);
  registerGenerate(server, sessions);
  registerSmoke(server, sessions);
  registerReport(server, sessions);
  registerTestThis(server, sessions);
  registerPrepareIosTarget(server, sessions);
  registerSuite(server, sessions);
  registerExplore(server, sessions);
  registerFirstRun(server, sessions);
  registerAgentTools(server, sessions);
  registerAppMap(server, sessions);
  // Durable QA memory + repeatable assets
  registerIssues(server, sessions);
  registerMobileAudit(server, sessions);
  registerTestSuite(server, sessions);
  registerFlowRepair(server, sessions);
  // Feature-focused testing + local build/artifact resolution (v4)
  registerFeatureTesting(server, sessions);
  registerResolveArtifact(server, sessions);
  registerResolveTarget(server, sessions);
  registerBuild(server, sessions);
  registerBundletool(server, sessions);
  // Agent-efficiency helpers (v3)
  registerWait(server, sessions);

  // Tool surface is now fully registered. Fail loudly on any allowlist mismatch, then
  // freeze the surface's content fingerprint.
  assertToolSurface(attemptedToolNames);
  setSchemaHash(computeSchemaHash(surface));
  installToolHandlers(server, tools, era);

  // Reusable workflow templates (MCP prompts capability): thin orchestration of the tools above.
  registerPrompts(server);

  // The swipium-qa agent skill (same text `swipium init` installs) as a plain resource (SEP-2640).
  server.registerResource(
    'swipium-qa-skill',
    SKILL_RESOURCE_URI,
    { title: 'swipium-qa skill', description: 'Agent skill: the canonical Swipium QA loop.', mimeType: 'text/markdown' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: SKILL_MD }] }),
  );

  // Artifacts as MCP resources (clients that support them); qa_get_artifact is the fallback.
  // The list callback lets resource-aware clients BROWSE artifacts instead of mining
  // URIs out of tool text: newest RESOURCE_LIST_CAP across the sessions of the CURRENT project
  // root(s) (currentProjectRoots), straight from the in-memory ledger (no device calls).
  // Sensitive-mode sessions are never listed (their artifacts stay readable by exact URI only).
  // ArtifactRecord carries no byte size, so the description is kind + label; sizes come from
  // qa_get_artifact { mode: "metadata" }.
  server.registerResource(
    'qa-artifact',
    new ResourceTemplate('swipium://session/{sessionId}/{kind}/{name}', {
      list: async () => {
        const roots = await currentProjectRoots(server, sessions);
        const all = sessionsInRoots(sessions, roots)
          .filter((s) => !s.sensitive)
          .flatMap((s) => s.artifacts)
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((rec) => ({
            uri: listedArtifactUri(rec.uri),
            name: basename(rec.path),
            mimeType: rec.mime,
            description: rec.label ? `${rec.kind}: ${rec.label}` : rec.kind,
          }));
        return { resources: capResourceListing(all) };
      },
    }),
    { title: 'QA artifact', description: 'Session artifacts: screenshots, dumps, reports, logs.' },
    async (uri) => {
      const found = sessions.findArtifact(uri.href);
      if (!found) throw resourceNotFound(uri.href, 'unknown artifact (check the URI, or list artifacts via resources/list or qa_report)');
      try {
        // Size-capped: big text returns head/tail + marker, big binaries are not inlined.
        return readArtifactResource(uri.href, found.rec);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw resourceNotFound(uri.href, 'the artifact file is gone (cleaned up?)');
        throw e;
      }
    },
  );

  // App Knowledge Map as MCP resources: full map + per-feature / per-screen /
  // test-suite sections, so large map data is read by URI instead of flooding a tool's text result.
  // Both app-map templates list what is ACTUALLY readable right now: section/full URIs
  // for every project root known to this run that has a map on disk; no map > empty list, never
  // an error. Enumeration is a local JSON load (listAppMapResources), scoped to the current project
  // root(s) and cached on map mtime (makeAppMapLister), no device calls. Listed section ids are
  // percent-encoded by listAppMapResources; the read handlers decode template variables.
  const listAppMaps = makeAppMapLister(sessions);
  server.registerResource(
    'qa-app-map',
    new ResourceTemplate('swipium://project/{projectId}/app-map/{kind}/{id}', {
      list: async () => ({ resources: capResourceListing(listAppMaps(await currentProjectRoots(server, sessions), 'sections')) }),
    }),
    { title: 'App knowledge map', description: 'Durable app map: full map, or a feature/screen/test-suite section.' },
    async (uri, vars) => {
      const projectId = decodeUriSegment(String(vars.projectId));
      const root = resolveAppMapRoot(projectId, sessions);
      if (!root) throw resourceNotFound(uri.href, `unknown project ${projectId} (build the map first with qa_app_map_build)`);
      const kind = vars.kind ? decodeUriSegment(String(vars.kind)) : undefined;
      const res = readAppMapResource(root, { kind, id: vars.id ? decodeUriSegment(String(vars.id)) : undefined });
      if (!res) throw resourceNotFound(uri.href, 'no such app-map section (list ids with qa_app_map_read)');
      return { contents: [{ uri: uri.href, mimeType: res.mimeType, text: res.text }] };
    },
  );
  // Bare full-map URI: swipium://project/{projectId}/app-map (no trailing section).
  server.registerResource(
    'qa-app-map-full',
    new ResourceTemplate('swipium://project/{projectId}/app-map', {
      list: async () => ({ resources: capResourceListing(listAppMaps(await currentProjectRoots(server, sessions), 'full')) }),
    }),
    { title: 'App knowledge map (full)', description: 'The complete durable app map JSON.' },
    async (uri, vars) => {
      const projectId = decodeUriSegment(String(vars.projectId));
      const root = resolveAppMapRoot(projectId, sessions);
      if (!root) throw resourceNotFound(uri.href, `unknown project ${projectId} (build the map first with qa_app_map_build)`);
      const res = readAppMapResource(root, {});
      if (!res) throw resourceNotFound(uri.href, 'no app map on disk for this project (build it with qa_app_map_build)');
      return { contents: [{ uri: uri.href, mimeType: res.mimeType, text: res.text }] };
    },
  );

  return { server, sessions };
}

/** `orphanSweep:false`: the throwaway server `swipium verify` / `init --apply` starts, which must
 *  not adopt (re-own) or reap other runs' managed processes. */
export async function startServer(opts: { orphanSweep?: boolean } = {}): Promise<void> {
  // GUI MCP clients don't inherit the shell PATH: APPEND the Android SDK's platform-tools/ and
  // emulator/ to PATH, but only for a tool (adb / emulator) that is not already resolvable on PATH,
  // so the user's own copy is never shadowed. Idempotent; the CLI subcommands never need it.
  try {
    ensureAndroidToolsOnPath();
  } catch (e) {
    log('warn', 'android sdk path setup failed', { err: String(e) });
  }
  // One SessionStore for the process: serveStdio builds the McpServer instance lazily, when the
  // client's opening message picks the era, and may build (then discard) a `server/discover`
  // probe instance before a 2025 client falls back to `initialize`.
  const sessions = new SessionStore();
  const transport = new StdioServerTransport();

  // Persistence is debounced (SessionStore.persist), so make sure a graceful exit never
  // loses the trailing write. 'exit' handlers must be synchronous; flushAll is.
  process.once('exit', () => sessions.flushAll());

  // Best-effort: restore any network state Swipium changed, on shutdown / client disconnect
  // (so a budget-stop or crash mid-offline doesn't leave the emulator offline). Idempotent.
  let restoring = false;
  const restoreThenExit = async (code: number, why: string) => {
    if (restoring) return;
    restoring = true;
    const changed = sessionsToRestoreOnShutdown(sessions).length; // only sessions this process drives
    // Cancel every running job FIRST: a job left running could flip device network state (or
    // anything else) back after the restore below.
    const cancelledJobs = cancelAllRunningJobs(sessions);
    // Cancelled build groups get <= 2 s (overlapping the restore below) to exit on
    // SIGTERM; survivors are SIGKILLed before process.exit, which would skip the unref'd kill timer.
    const reapingGroups = killAbortedProcessGroups(2000);
    log('info', 'shutdown: restoring network', { why, changed, cancelledJobs });
    try {
      if (cancelledJobs) await new Promise((r) => setImmediate(r)); // let aborted workers unwind
      await finishReinstalls(); // never leave the app under test uninstalled in the middle of a fix check
      await restoreAllNetwork(sessions);
      await stopAllRecordings(); // don't leave a device screen-recording after we exit
      await stopAllMetro(sessions); // don't leave a node bundler holding :8081 after we exit
      // Managed WDA is NOT stopped: the next server adopts it if healthy and < 12 h old
      // (processRegistry.reapOrphanedProcesses), else reaps it. `qa_wda stop` stops it explicitly.
      log('info', 'shutdown: restore done');
    } catch (e) {
      log('warn', 'shutdown: restore failed', { err: String(e) });
    }
    await shutdownAndroidDumpers(); // drop the dumper's adb forwards + pushed jar (<= 1 s, never throws)
    const forceKilled = await reapingGroups;
    if (forceKilled) log('info', 'shutdown: force-killed build process groups that ignored SIGTERM', { forceKilled });
    sessions.flushAll(); // write any debounced session state before exiting
    process.exit(code);
  };
  process.once('SIGINT', () => void restoreThenExit(130, 'SIGINT'));
  process.once('SIGTERM', () => void restoreThenExit(143, 'SIGTERM'));

  // Startup banner: version + tool count on stderr so a stale build is obvious in logs.
  const listedTools = TOOL_COUNT - hiddenToolNames().size; // SWIPIUM_TOOLS=core lists fewer
  log('info', 'swipium starting', {
    version: SWIPIUM_VERSION,
    tools: listedTools,
    ...(listedTools !== TOOL_COUNT ? { toolsTotal: TOOL_COUNT, toolsMode: 'core' } : {}),
  });
  // Unusable settings fall back to defaults; say so once instead of ignoring them silently.
  for (const w of [maxWaitSettingWarning(), toolsSettingWarning(), logLevelSettingWarning()]) if (w) log('warn', w);

  // Dual-era stdio (spec 2026-07-28 basic/versioning): serveStdio answers `server/discover` for
  // protocol 2026-07-28 clients (per-request `_meta`, no handshake) and `initialize` for
  // 2025-06-18 / 2025-11-25 clients, pinning ONE instance per connection to the era the client
  // opened with. Every instance comes from createServer, so both eras serve the same tools.
  serveStdio(
    ({ era }) => {
      log('debug', 'mcp connection era', { era });
      return createServer({ era, sessions }).server;
    },
    { transport, onerror: (e) => log('debug', 'mcp stdio', { err: String(e) }) },
  );
  // Chain AFTER serveStdio: it sets the transport's onclose itself, so wrap rather than assign
  // before (which gets overwritten). stdin EOF = client disconnected.
  const sdkOnClose = transport.onclose;
  transport.onclose = () => {
    sdkOnClose?.();
    void restoreThenExit(0, 'transport-close');
  };
  log('info', 'swipium connected over stdio');
  // Reap long-lived children (Metro, managed WDA, recorders) left behind by a crashed previous
  // server run. Runs AFTER connect and in the background, so a slow sweep (lock wait, WDA /status
  // probes) never delays the server becoming ready. Ownership + start-time/command fingerprint
  // checks make this safe next to a live concurrent instance and against recycled PIDs. A managed
  // WDA < 12 h old whose /status is healthy is ADOPTED instead (re-owned by this server) so a
  // resumed iOS session keeps its WDA (shutdown intentionally leaves managed WDA running).
  // A `swipium verify` server lives for seconds: it would only take ownership and then exit.
  if (opts.orphanSweep !== false) void startOrphanSweep();
  else log('debug', 'orphaned-process sweep skipped (verify server)');
}

/** Shutdown: cancel (abort) every running job in every session. Returns how many were cancelled.
 *  Exported for tests. */
export function cancelAllRunningJobs(sessions: Pick<SessionStore, 'list' | 'cancelJob'>): number {
  let n = 0;
  for (const s of sessions.list()) {
    for (const j of [...(s.jobs?.values() ?? [])]) {
      if (j.status !== 'running') continue;
      try {
        if (sessions.cancelJob(s, j.jobId, 'cancelled at server shutdown')) n++;
      } catch (e) {
        log('warn', 'shutdown: cancel job failed', { sessionId: s.id, jobId: j.jobId, err: String(e) });
      }
    }
  }
  return n;
}

/** Background orphan sweep; never rejects. Exported for tests. */
export async function startOrphanSweep(reap: () => Promise<void> = reapOrphanedProcesses): Promise<void> {
  try {
    await reap();
  } catch (e) {
    log('warn', 'orphaned-process sweep failed', { err: String(e) });
  }
}
