// Opt-in persistent Android UI dumper (SWIPIUM_ANDROID_DUMPER=agent).
//
// `adb exec-out uiautomator dump` starts a new app_process, connects UiAutomation and waits
// for a 1 s idle window on EVERY call (~2 s on an API 36 emulator). The agent
// (android-agent/, a ~6 KB dex jar run with app_process like scrcpy; no APK install) keeps ONE
// UiAutomation connection open and serves the same XML over localabstract:swipium-dumper,
// reached through `adb forward`, with a 250 ms quiet window counted from the request.
//
// Device write: the jar is pushed to /data/local/tmp. That is why it is opt-in by env AND gated by
// consent `android_dumper_push` (consent.ts requestInlineConsent), asked once per device per server
// process right before the first push: operator pre-approval (SWIPIUM_CONSENT_PREAPPROVE), else an
// out-of-band elicitation prompt in the calling tool call. No push is needed (so nothing is asked)
// when an agent already answers or the device already holds a byte-identical jar (sha256). Declined,
// dismissed or no way to ask: this process uses `uiautomator dump` (never fails the dump) and logs
// one warn line per device. Server shutdown (shutdownAndroidDumpers) removes the adb forwards and
// the jar this process left.
// While the agent runs it holds the device's single UiAutomation slot, so `uiautomator dump`
// (and Appium UiAutomator2 / Maestro) cannot connect: callers must stopAndroidDumper() before
// falling back. The agent exits by itself after AGENT_IDLE_EXIT_MS without requests.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { log } from '../lib/logger.js';
import { CancelledError, currentSignal } from '../lib/abortScope.js';
import { childEnv, run } from '../lib/spawn.js';
import { AUTO_ANSWER_MS, PREAPPROVE_ENV, preapproveHint, requestInlineConsent, type ConsentRequest } from '../consent/consent.js';

export const DEVICE_JAR = '/data/local/tmp/swipium-dumper.jar';
export const SOCKET_NAME = 'swipium-dumper';
const MAIN_CLASS = 'com.swipium.dumper.Main';
const AGENT_IDLE_EXIT_MS = 120_000;
const START_TIMEOUT_MS = 8_000;
/** Quiet window the agent waits for (from the request) before reading the tree. */
export const DUMP_IDLE_MS = 250;
/** Cap on that wait; on a never-idle screen the agent dumps anyway after this. */
const DUMP_IDLE_TIMEOUT_MS = 2_000;
/** After a failure, use exec-out for this long before trying the agent again. */
const FAILURE_COOLDOWN_MS = 60_000;

/** Is the agent dumper requested? Default off. */
export function androidDumperEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.SWIPIUM_ANDROID_DUMPER ?? '').trim().toLowerCase() === 'agent';
}

/** The prebuilt dex jar shipped in the package (src/ and dist/ are both two levels deep). */
export function agentJarPath(): string {
  return fileURLToPath(new URL('../../android-agent/prebuilt/swipium-dumper.jar', import.meta.url));
}

/** PURE: validate an agent DUMP response; returns the XML or throws with the agent's error. */
export function parseAgentResponse(body: string): string {
  if (body.startsWith('ERR')) throw new Error(`android dumper: ${body.trim()}`);
  const idx = body.indexOf('<?xml');
  if (idx < 0 || !body.includes('</hierarchy>')) throw new Error(`android dumper: incomplete response (${body.length} bytes)`);
  return body.slice(idx);
}

interface AgentState {
  port: number;
  child?: ChildProcess;
}

const agents = new Map<string, AgentState>();
const starting = new Map<string, Promise<AgentState>>();
const disabledUntil = new Map<string, number>();
// What this process left on each device (serial key): its adb forward ports and whether it pushed
// the jar. shutdownAndroidDumpers() removes them; stop/failure paths keep this in sync.
const leftovers = new Map<string, { serial?: string; ports: Set<number>; jar: boolean }>();

function leftoverFor(serial?: string): { serial?: string; ports: Set<number>; jar: boolean } {
  let l = leftovers.get(key(serial));
  if (!l) leftovers.set(key(serial), (l = { serial, ports: new Set(), jar: false }));
  return l;
}

function key(serial?: string): string {
  return serial ?? '';
}

function base(serial?: string): string[] {
  return serial ? ['-s', serial] : [];
}

/** One request per connection: write the line, read to EOF. A `signal` abort (the tool call was
 *  cancelled) destroys the socket and rejects with CancelledError at once. */
export function agentRequest(port: number, line: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new CancelledError());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = net.connect(port, '127.0.0.1', () => sock.write(`${line}\n`));
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      finish();
      sock.destroy();
      reject(new CancelledError());
    };
    const timer = setTimeout(() => {
      finish();
      sock.destroy();
      reject(new Error(`android dumper: no answer to ${line.split(' ')[0]} in ${timeoutMs} ms`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => {
      finish();
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    sock.on('error', (e) => {
      finish();
      reject(e);
    });
  });
}

async function forward(serial?: string): Promise<number> {
  const r = await run('adb', [...base(serial), 'forward', 'tcp:0', `localabstract:${SOCKET_NAME}`], {
    timeoutMs: 5000,
    rejectOnNonZero: true,
  });
  const port = Number(r.stdout.trim());
  if (!Number.isInteger(port) || port <= 0) throw new Error(`android dumper: adb forward gave no port (${r.stdout.trim()})`);
  leftoverFor(serial).ports.add(port);
  return port;
}

async function ping(port: number): Promise<boolean> {
  try {
    return (await agentRequest(port, 'PING', 1500)).startsWith('PONG');
  } catch {
    return false;
  }
}

function removeForward(serial: string | undefined, port: number, timeoutMs = 5000): Promise<unknown> {
  leftovers.get(key(serial))?.ports.delete(port);
  return run('adb', [...base(serial), 'forward', '--remove', `tcp:${port}`], { timeoutMs }).catch(() => undefined);
}

function removeJar(serial: string | undefined, timeoutMs = 5000): Promise<unknown> {
  const l = leftovers.get(key(serial));
  if (l) l.jar = false;
  return run('adb', [...base(serial), 'shell', 'rm', '-f', DEVICE_JAR], { timeoutMs }).catch(() => undefined);
}

async function startAgent(serial?: string): Promise<AgentState> {
  const port = await forward(serial);
  try {
    return await launchAgent(serial, port);
  } catch (e) {
    await removeForward(serial, port); // a failed start must not leave its forward behind
    throw e;
  }
}

async function launchAgent(serial: string | undefined, port: number): Promise<AgentState> {
  // An agent already running on the device (an earlier or parallel Swipium process): reuse it.
  if (await ping(port)) return { port };
  const jar = agentJarPath();
  if (!existsSync(jar)) throw new Error(`android dumper: jar missing at ${jar}`);
  if (!(await deviceJarMatches(serial, jar))) {
    await ensurePushConsent(serial, jar); // throws DumperConsentFallback when not approved
    leftoverFor(serial).jar = true; // set before the push: a push that fails midway can still leave a file
    await run('adb', [...base(serial), 'push', jar, DEVICE_JAR], { timeoutMs: 15000, rejectOnNonZero: true });
  }
  const child = spawn(
    'adb',
    [...base(serial), 'shell', `CLASSPATH=${DEVICE_JAR} exec app_process / ${MAIN_CLASS} ${SOCKET_NAME} ${AGENT_IDLE_EXIT_MS}`],
    { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() },
  );
  child.unref();
  child.on('error', () => undefined); // a spawn failure surfaces as "not ready"/exit below, never an uncaught 'error'
  await new Promise<void>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(
      () => done(new Error(`android dumper: not ready in ${START_TIMEOUT_MS} ms: ${out.slice(-300)}`)),
      START_TIMEOUT_MS,
    );
    const done = (err?: Error) => {
      clearTimeout(timer);
      child.stdout?.removeAllListeners('data');
      child.removeListener('exit', onExit);
      if (err) {
        child.kill();
        reject(err);
      } else resolve();
    };
    const onExit = (code: number | null) => done(new Error(`android dumper: agent exited (${code}): ${out.slice(-300)}`));
    const onData = (c: Buffer) => {
      out += c.toString();
      if (out.includes('READY')) done();
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', (c: Buffer) => (out += c.toString()));
    child.once('exit', onExit);
  });
  // Keep the pipes drained but don't hold the event loop open for them.
  child.stdout?.resume();
  child.stderr?.resume();
  for (const s of [child.stdout, child.stderr]) (s as unknown as { unref?: () => void } | null)?.unref?.();
  return { port, child };
}

/** Consent action that gates the jar push (CONSENT_ACTIONS in consent.ts). */
export const DUMPER_CONSENT_ACTION = 'android_dumper_push';

/** The push was not approved: the caller uses `uiautomator dump` (no failure cooldown, no device
 *  cleanup: nothing was written). */
export class DumperConsentFallback extends Error {
  constructor(
    message: string,
    readonly outcome: 'declined' | 'cancelled' | 'unavailable',
  ) {
    super(message);
    this.name = 'DumperConsentFallback';
  }
}

// Push consent, per device (serial key) for the life of this server process. Only an answered
// prompt is remembered: 'refused' turns the agent off for that device; 'unavailable' (nobody could
// be asked) and a prompt that failed in transport only cool down, so a later call can still ask.
const pushConsent = new Map<string, 'approved' | 'refused'>();
const pushConsentAsking = new Map<string, Promise<void>>();
const pushConsentWarned = new Set<string>();
let localJarHash: { path: string; sha256: string } | undefined;

function localJarSha256(jar: string): string {
  if (localJarHash?.path !== jar) localJarHash = { path: jar, sha256: createHash('sha256').update(readFileSync(jar)).digest('hex') };
  return localJarHash.sha256;
}

/** Does the device already hold a byte-identical jar (sha256)? Any doubt (no file, no sha256sum,
 *  an adb error) is "no": the push path, with its consent, runs instead. */
async function deviceJarMatches(serial: string | undefined, jar: string): Promise<boolean> {
  try {
    const r = await run('adb', [...base(serial), 'shell', 'sha256sum', DEVICE_JAR], { timeoutMs: 5000 });
    const remote = /^([0-9a-f]{64})\b/i.exec(r.stdout.trim())?.[1]?.toLowerCase();
    return remote !== undefined && remote === localJarSha256(jar);
  } catch {
    return false;
  }
}

/** The ConsentRequest for pushing the jar to one device. Exported for tests. */
export function dumperPushConsentRequest(serial: string | undefined, jar: string): ConsentRequest {
  const device = serial ?? 'the default adb device';
  return {
    action: DUMPER_CONSENT_ACTION,
    risk: 'low',
    exactCommand: `adb ${[...base(serial), 'push', jar, DEVICE_JAR].join(' ')}`,
    affects: { device: serial ?? null, path: DEVICE_JAR },
    explain:
      `SWIPIUM_ANDROID_DUMPER=agent: push Swipium's UI dumper jar (about 6 KB, no APK) to ${DEVICE_JAR} on ${device} ` +
      'and run it with app_process as the shell user for faster UI dumps. While it runs, other UiAutomation clients ' +
      '(Appium UiAutomator2, Maestro) cannot connect. Swipium removes the jar when it stops the agent. ' +
      'Declining keeps using uiautomator dump.',
  };
}

/** Ask (once per device per process) before the jar push. Resolves when approved; otherwise logs
 *  one warn line per device and throws DumperConsentFallback. */
async function ensurePushConsent(serial: string | undefined, jar: string): Promise<void> {
  const k = key(serial);
  for (;;) {
    const state = pushConsent.get(k);
    if (state === 'approved') return;
    if (state === 'refused')
      throw new DumperConsentFallback(`android dumper: ${DUMPER_CONSENT_ACTION} was not approved for this device`, 'declined');
    const inFlight = pushConsentAsking.get(k);
    if (!inFlight) break;
    await inFlight.catch(() => undefined); // a parallel call is asking: share its answer
    if (!pushConsent.has(k)) throw new DumperConsentFallback(`android dumper: ${DUMPER_CONSENT_ACTION} not available`, 'unavailable');
  }
  const asking = askPushConsent(serial, jar);
  pushConsentAsking.set(k, asking);
  try {
    await asking;
  } finally {
    pushConsentAsking.delete(k);
  }
}

async function askPushConsent(serial: string | undefined, jar: string): Promise<void> {
  const k = key(serial);
  const req = dumperPushConsentRequest(serial, jar);
  const out = await requestInlineConsent(req);
  currentSignal()?.throwIfAborted(); // the tool call was cancelled while asking: remember nothing
  if (out.approved) {
    pushConsent.set(k, 'approved');
    if (out.mechanism === 'elicitation')
      log('info', 'android dumper: jar push approved in the consent prompt', { serial, action: req.action });
    return;
  }
  // An answered prompt (declined, dismissed) is final for this process; nobody asked or a prompt
  // that failed in transport only cools down (FAILURE_COOLDOWN_MS) without touching the device.
  if (out.outcome === 'unavailable' || out.failure !== undefined) disabledUntil.set(k, Date.now() + FAILURE_COOLDOWN_MS);
  else pushConsent.set(k, 'refused');
  if (!pushConsentWarned.has(k)) {
    pushConsentWarned.add(k);
    // Only nudge toward pre-approval when nobody could be asked or the answer was likely automatic
    // (headless client): a real human decline is not pointed at a way around it.
    const automatic = out.outcome === 'unavailable' || (out.failure === undefined && (out.elapsedMs ?? Infinity) < AUTO_ANSWER_MS);
    log('warn', `android dumper: not pushing the jar without consent (${DUMPER_CONSENT_ACTION}); using uiautomator dump instead`, {
      serial,
      outcome: out.outcome,
      reason: out.reason,
      ...(out.outcome === 'unavailable' ? { retryAfterMs: FAILURE_COOLDOWN_MS } : {}),
      ...(automatic
        ? {
            hint:
              out.outcome === 'unavailable'
                ? `Pre-approve it with ${PREAPPROVE_ENV}=${DUMPER_CONSENT_ACTION} in the MCP server env, or unset SWIPIUM_ANDROID_DUMPER.`
                : preapproveHint(DUMPER_CONSENT_ACTION),
          }
        : {}),
    });
  }
  throw new DumperConsentFallback(`android dumper: ${out.reason}`, out.outcome);
}

async function ensureAgent(serial?: string): Promise<AgentState> {
  const k = key(serial);
  const have = agents.get(k);
  if (have && (!have.child || (have.child.exitCode === null && have.child.signalCode === null))) return have;
  agents.delete(k);
  // The agent exited (idle timeout): drop its forward, a restart makes a new one.
  if (have) await removeForward(serial, have.port);
  let p = starting.get(k);
  if (!p) {
    p = startAgent(serial).finally(() => starting.delete(k));
    starting.set(k, p);
  }
  const st = await p;
  agents.set(k, st);
  return st;
}

/** True when the agent should be tried for this serial (enabled, push consent not refused in this
 *  process, and not cooling down). */
export function androidDumperUsable(serial?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!androidDumperEnabled(env)) return false;
  if (pushConsent.get(key(serial)) === 'refused') return false;
  return Date.now() >= (disabledUntil.get(key(serial)) ?? 0);
}

/** Dump via the agent; throws on any failure (the caller falls back to exec-out). */
export async function agentDump(serial: string | undefined, timeoutMs = 10_000): Promise<string> {
  const st = await ensureAgent(serial);
  const idleTimeout = Math.max(0, Math.min(DUMP_IDLE_TIMEOUT_MS, timeoutMs - 1000));
  return parseAgentResponse(await agentRequest(st.port, `DUMP ${DUMP_IDLE_MS} ${idleTimeout}`, timeoutMs, currentSignal()));
}

/** Stop the agent (frees the UiAutomation slot), drop the forward and the jar. Best-effort. */
export async function stopAndroidDumper(serial?: string): Promise<void> {
  const k = key(serial);
  const st = agents.get(k);
  agents.delete(k);
  let port = st?.port;
  try {
    if (port === undefined) port = await forward(serial);
    await agentRequest(port, 'QUIT', 1500);
  } catch {
    // not running
  }
  st?.child?.kill();
  if (port !== undefined) await removeForward(serial, port);
  await removeJar(serial);
}

/** Shutdown budget for shutdownAndroidDumpers (all devices together). */
export const DUMPER_SHUTDOWN_BUDGET_MS = 1000;

/**
 * Server shutdown: stop this process's agents and remove every adb forward it made and the jar it
 * pushed, on every serial (including an agent that already exited on idle). Best effort, in
 * parallel, and never longer than budgetMs: an unreachable device must not hold up the exit.
 */
export async function shutdownAndroidDumpers(budgetMs = DUMPER_SHUTDOWN_BUDGET_MS): Promise<void> {
  const work: Array<Promise<unknown>> = [];
  const step = Math.max(100, budgetMs - 100);
  for (const l of leftovers.values()) {
    const st = agents.get(key(l.serial));
    agents.delete(key(l.serial));
    work.push(
      (async () => {
        if (st?.child && st.child.exitCode === null && st.child.signalCode === null) {
          await agentRequest(st.port, 'QUIT', Math.min(400, step)).catch(() => undefined);
          st.child.kill();
        }
        await Promise.all([...[...l.ports].map((p) => removeForward(l.serial, p, step)), l.jar ? removeJar(l.serial, step) : undefined]);
      })(),
    );
  }
  if (!work.length) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(work), new Promise((r) => (timer = setTimeout(r, budgetMs)))]);
  clearTimeout(timer);
}

/** Agent failed: stop it so exec-out can connect, and use exec-out for a while. */
export async function noteAndroidDumperFailure(serial?: string, err?: unknown): Promise<void> {
  disabledUntil.set(key(serial), Date.now() + FAILURE_COOLDOWN_MS);
  log('warn', 'android dumper failed; using uiautomator dump for a while', {
    serial,
    cooldownMs: FAILURE_COOLDOWN_MS,
    err: String((err as Error)?.message ?? err),
  });
  await stopAndroidDumper(serial);
}

// Don't leave an agent holding the UiAutomation slot after Swipium exits (it would also exit
// on its own after AGENT_IDLE_EXIT_MS). Sync: only kills the local adb shell clients.
process.once('exit', () => {
  for (const st of agents.values()) st.child?.kill();
});
