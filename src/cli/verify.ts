// `swipium verify` (alias `swipium doctor`): programmatic proxy for "does the server start and do
// its tools inject?". Spawns dist/index.js as a stdio MCP server via the SDK client, lists tools,
// asserts the full Phase-0 surface is present, and calls qa_doctor. This is the same
// JSON-RPC path the real clients use. It's the closest automatable check to the in-client test.
//
// The child server's stderr (its JSON log lines) is buffered, not inherited: it is printed only
// when verify fails or with --verbose, so a passing run shows just the verdict. --json prints a
// machine-readable verdict on stdout instead of the text one.

import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { TOOL_NAMES, PROMPT_NAMES, SWIPIUM_VERSION } from '../version.js';
import { VERIFY_CHILD_FLAG } from './main.js';
import { platformLines, platformStatus, type DoctorResult, type PlatformStatus } from './platformStatus.js';

const SELF = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'index.js');

const EXPECTED = [...TOOL_NAMES];

/** Keep at most this much of the child server's stderr (the tail). */
const CHILD_LOG_CAP = 256 * 1024;

export const VERIFY_USAGE = `Usage: swipium verify [--json] [--verbose]
       swipium doctor [--json] [--verbose]   (alias)
  Start the server over stdio (as an MCP client would), list its tools and prompts, and run qa_doctor.
  --json      print a machine-readable verdict on stdout (ok, status, version, tool count, schema
              hash, missing tools and prompts, platforms, warnings) instead of the text summary
  --verbose   also print the server's own log lines (stderr; printed on failure anyway) and every
              failed qa_doctor check, including those of a platform you don't use
  -h, --help  show this help
  Exit status: 0 OK, 1 the server did not start, tools are missing, qa_doctor errored, or the
  Node.js runtime is unsupported (failed qa_doctor checks are listed either way), 2 unknown option.
`;

interface DoctorCheck {
  name?: string;
  ok?: boolean;
  optional?: boolean;
  detail?: string;
  fix?: string;
  platform?: string;
}

/** The verdict `swipium verify --json` prints. */
export interface VerifyResult {
  ok: boolean;
  /** ok: all green; warnings: ok but the environment is not fully ready; failed: exit 1. */
  status: 'ok' | 'warnings' | 'failed';
  /** Version the started server reports (this CLI's version when it reports none). */
  version: string;
  tools: { count: number; expected: number; missing: string[]; names: string[] };
  prompts: { count: number; expected: number; missing: string[]; names: string[] };
  schemaHash: string;
  doctor: { ran: boolean; ready?: boolean };
  /** What each platform can do here (absent when qa_doctor gave no per-platform verdict). */
  platforms?: PlatformStatus;
  /** Failed required qa_doctor checks, of every platform. */
  warnings: { name: string; detail: string; fix?: string; platform?: string }[];
  /** Why verify failed (absent when ok). */
  error?: string;
}

export interface VerifyArgs {
  json: boolean;
  verbose: boolean;
  help: boolean;
  error?: string;
}

export function parseVerifyArgs(args: string[]): VerifyArgs {
  const out: VerifyArgs = { json: false, verbose: false, help: false };
  for (const a of args) {
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--verbose') out.verbose = true;
    else {
      out.error = `unknown option ${a}`;
      return out;
    }
  }
  return out;
}

/** The server verify starts: this package's dist/index.js on the running node (tests swap it). */
export interface VerifyServer {
  command: string;
  args: string[];
}

/** Start the server, inspect it and return the verdict plus its captured stderr. Never throws. */
export async function collectVerify(
  server: VerifyServer = { command: process.execPath, args: [SELF, VERIFY_CHILD_FLAG] },
): Promise<{ result: VerifyResult; childLog: string }> {
  // VERIFY_CHILD_FLAG: this throwaway server skips the orphan adopt / reap sweep.
  const transport = new StdioClientTransport({ command: server.command, args: server.args, stderr: 'pipe' });
  let childLog = '';
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    childLog += String(chunk);
    if (childLog.length > CHILD_LOG_CAP) childLog = childLog.slice(-CHILD_LOG_CAP);
  });
  const client = new Client({ name: 'swipium-verify', version: '0.0.0' });
  const result: VerifyResult = {
    ok: false,
    status: 'failed',
    version: SWIPIUM_VERSION,
    tools: { count: 0, expected: EXPECTED.length, missing: [], names: [] },
    prompts: { count: 0, expected: PROMPT_NAMES.length, missing: [], names: [] },
    schemaHash: 'unknown',
    doctor: { ran: false },
    warnings: [],
  };
  try {
    await client.connect(transport);
    result.version = client.getServerVersion()?.version ?? SWIPIUM_VERSION;
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    result.tools = { count: names.length, expected: EXPECTED.length, missing: EXPECTED.filter((t) => !names.includes(t)), names };

    // Prompts are the third MCP capability, so confirm they inject too (best-effort: a client
    // that doesn't support prompts will throw, which we tolerate).
    let promptNames: string[] = [];
    try {
      const { prompts } = await client.listPrompts();
      promptNames = prompts.map((p) => p.name);
    } catch {
      /* prompts unsupported by this transport/client: not fatal */
    }
    result.prompts = {
      count: promptNames.length,
      expected: PROMPT_NAMES.length,
      missing: [...PROMPT_NAMES].filter((p) => !promptNames.includes(p)),
      names: promptNames,
    };

    let failedChecks: DoctorCheck[] = [];
    try {
      const d = await client.callTool({ name: 'qa_doctor', arguments: {} });
      result.doctor.ran = !d.isError;
      const sc = d.structuredContent as (DoctorResult & { schemaHash?: string; ready?: boolean; checks?: DoctorCheck[] }) | undefined;
      if (sc?.schemaHash) result.schemaHash = sc.schemaHash;
      if (typeof sc?.ready === 'boolean') result.doctor.ready = sc.ready;
      const platforms = platformStatus(sc);
      if (platforms) result.platforms = platforms;
      failedChecks = (sc?.checks ?? []).filter((c) => c && c.ok === false && !c.optional);
    } catch {
      /* doctor failure is reported below */
    }
    result.warnings = failedChecks.map((c) => ({
      name: c.name ?? 'unknown',
      detail: c.detail ?? '',
      ...(c.fix ? { fix: c.fix } : {}),
      ...(c.platform ? { platform: c.platform } : {}),
    }));

    // An unsupported Node runtime (node check fails) is a verify failure; other failed required
    // doctor checks (adb, xcodebuild, devices...) are warnings.
    const nodeFailed = failedChecks.some((c) => c.name === 'node');
    if (result.tools.missing.length) result.error = `missing tools: ${result.tools.missing.join(', ')}`;
    else if (!result.doctor.ran) result.error = 'qa_doctor errored';
    else if (nodeFailed) result.error = 'unsupported Node.js runtime (see the node check)';
    result.ok = !result.error;
    result.status = !result.ok ? 'failed' : failedChecks.length || result.doctor.ready === false ? 'warnings' : 'ok';
  } catch (e) {
    result.error = `could not start/inspect the server: ${String(e)}`;
  } finally {
    try {
      await client.close();
    } catch {
      /* already closed */
    }
  }
  return { result, childLog };
}

/** The human-readable verdict lines. When one platform works, the failed checks of the other are not
 *  this user's problem: its status line says it is not set up, and --verbose lists the checks. */
export function formatVerifyText(r: VerifyResult, verbose = false): string {
  // The server did not start, or tools are missing: nothing else is worth listing.
  if (r.error && (!r.tools.count || r.tools.missing.length)) return `❌ verify FAILED: ${r.error}\n`;
  const unusedPlatform = (w: { platform?: string }): boolean => !!r.platforms && r.doctor.ready === true && !!w.platform;
  const relevant = r.warnings.filter((w) => !unusedPlatform(w));
  const hidden = verbose ? 0 : r.warnings.length - relevant.length;
  const green = r.ok && r.doctor.ready !== false && !relevant.length;
  const head = green ? '✅ verify OK' : r.ok ? '⚠ verify OK with warnings' : '❌ verify FAILED';
  const lines = [
    `${head}: server starts, ${r.tools.count} tools inject (all ${r.tools.expected} expected present), schema ${r.schemaHash}, qa_doctor ${r.doctor.ran ? 'ran' : 'ERRORED'}${r.doctor.ready === false ? ' (environment NOT ready)' : ''}.`,
    ...(r.platforms ? platformLines(r.platforms, false).map((l) => `  ${l}`) : []),
    ...(verbose ? r.warnings : relevant).map((w) => `  [fail] ${w.name}: ${w.detail}${w.fix ? ` -> ${w.fix}` : ''}`),
    ...(hidden ? [`  (run with --verbose for what ${r.platforms?.android.status === 'not_ready' ? 'Android' : 'iOS'} still needs)`] : []),
    `tools: ${r.tools.names.join(', ')}`,
    r.prompts.missing.length
      ? `⚠ prompts: ${r.prompts.count}/${r.prompts.expected} present (missing: ${r.prompts.missing.join(', ')})`
      : `prompts: all ${r.prompts.expected} present (${r.prompts.names.join(', ')})`,
  ];
  return `${lines.join('\n')}\n`;
}

/** The --json verdict (tool and prompt name lists are left out; the counts and missing lists stay). */
export function formatVerifyJson(r: VerifyResult): string {
  const { tools, prompts, ...rest } = r;
  const { names: _t, ...toolSummary } = tools;
  const { names: _p, ...promptSummary } = prompts;
  return `${JSON.stringify({ ...rest, tools: toolSummary, prompts: promptSummary }, null, 2)}\n`;
}

/** Runs verify, prints the verdict and sets the exit status. `format` replaces the text verdict
 *  (`init --apply` prints a shorter one). Returns the verdict, or undefined when verify did not run. */
export async function runVerify(
  args: string[] = [],
  server?: VerifyServer,
  format: (r: VerifyResult) => string = (r) => formatVerifyText(r, args.includes('--verbose')),
): Promise<VerifyResult | undefined> {
  const parsed = parseVerifyArgs(args);
  if (parsed.help) {
    process.stdout.write(VERIFY_USAGE);
    return undefined;
  }
  if (parsed.error) {
    process.stderr.write(`swipium verify: ${parsed.error}\n\n${VERIFY_USAGE}`);
    process.exitCode = 2;
    return undefined;
  }
  const { result, childLog } = await collectVerify(server);
  // The server's own log lines: noise on success, the first thing to read on failure.
  if (childLog.trim() && (parsed.verbose || !result.ok)) {
    process.stderr.write(`--- swipium server stderr ---\n${childLog}${childLog.endsWith('\n') ? '' : '\n'}--- end of server stderr ---\n`);
  }
  process.stdout.write(parsed.json ? formatVerifyJson(result) : format(result));
  if (!result.ok) process.exitCode = 1;
  return result;
}
