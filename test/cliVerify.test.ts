// `swipium verify` (alias `swipium doctor`): the child server's stderr log lines stay out of a
// passing run and are printed when verify fails or with --verbose; --json prints a
// machine-readable verdict; exit codes are unchanged. The server is a tiny fake that speaks
// newline-delimited JSON-RPC over stdio, so no build is needed.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROMPT_NAMES, TOOL_NAMES } from '../src/version.js';

const { runVerify, parseVerifyArgs, formatVerifyJson, VERIFY_USAGE } = await import('../src/cli/verify.js');
const { parseCommand } = await import('../src/cli/main.js');

const dir = mkdtempSync(join(tmpdir(), 'swipium-verify-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
});

/** A fake MCP server: logs one JSON line to stderr, then answers initialize, tools/list,
 *  prompts/list and qa_doctor. `checks` is qa_doctor's checks array. */
function fakeServer(name: string, opts: { tools?: readonly string[]; checks?: unknown[]; crash?: boolean } = {}): string {
  const file = join(dir, `${name}.mjs`);
  const tools = (opts.tools ?? TOOL_NAMES).map((t) => ({ name: t, inputSchema: { type: 'object' } }));
  const prompts = PROMPT_NAMES.map((p) => ({ name: p }));
  writeFileSync(
    file,
    `process.stderr.write(JSON.stringify({ level: 'info', msg: 'fake server started' }) + '\\n');
${opts.crash ? "process.stderr.write('boom: cannot load\\n'); process.exit(1);" : ''}
let buf = '';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    let result;
    if (m.method === 'initialize')
      result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {}, prompts: {} }, serverInfo: { name: 'swipium', version: '9.9.9' } };
    else if (m.method === 'tools/list') result = { tools: ${JSON.stringify(tools)} };
    else if (m.method === 'prompts/list') result = { prompts: ${JSON.stringify(prompts)} };
    else if (m.method === 'tools/call')
      result = { content: [{ type: 'text', text: 'ok' }], structuredContent: { schemaHash: 'abc123', ready: true, checks: ${JSON.stringify(opts.checks ?? [])} } };
    else { send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }); continue; }
    send({ jsonrpc: '2.0', id: m.id, result });
  }
});
`,
  );
  return file;
}

async function run(args: string[], script: string): Promise<{ code: number | string | undefined; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
  const prev = process.exitCode;
  process.exitCode = undefined;
  try {
    await runVerify(args, { command: process.execPath, args: [script] });
    return { code: process.exitCode, out: out.join(''), err: err.join('') };
  } finally {
    process.exitCode = prev;
  }
}

describe('swipium verify output', () => {
  it('a passing run prints only the verdict: the server log lines are not shown', async () => {
    const r = await run([], fakeServer('ok'));
    expect(r.code).toBeUndefined();
    expect(r.out).toContain('✅ verify OK');
    expect(r.out).toContain('schema abc123');
    expect(r.err).toBe('');
  });

  it('--verbose prints the server log lines on stderr', async () => {
    const r = await run(['--verbose'], fakeServer('verbose'));
    expect(r.code).toBeUndefined();
    expect(r.err).toContain('fake server started');
    expect(r.out).not.toContain('fake server started');
  });

  it('a failed start exits 1 and prints the server stderr', async () => {
    const r = await run([], fakeServer('crash', { crash: true }));
    expect(r.code).toBe(1);
    expect(r.out).toContain('❌ verify FAILED');
    expect(r.err).toContain('boom: cannot load');
  }, 20_000);

  it('--json prints a machine-readable verdict (ok, version, counts, hash, warnings)', async () => {
    const r = await run(
      ['--json'],
      fakeServer('json', { checks: [{ name: 'adb', ok: false, detail: 'adb not found', fix: 'install it' }] }),
    );
    expect(r.code).toBeUndefined();
    const v = JSON.parse(r.out);
    expect(v).toMatchObject({
      ok: true,
      status: 'warnings',
      version: '9.9.9',
      schemaHash: 'abc123',
      tools: { count: TOOL_NAMES.length, expected: TOOL_NAMES.length, missing: [] },
      prompts: { missing: [] },
      warnings: [{ name: 'adb', detail: 'adb not found', fix: 'install it' }],
    });
    expect(v.tools.names).toBeUndefined();
    expect(r.err).toBe('');
  });

  it('--json with missing tools is ok:false, exit 1, and lists them', async () => {
    const r = await run(['--json'], fakeServer('missing', { tools: TOOL_NAMES.slice(1) }));
    expect(r.code).toBe(1);
    const v = JSON.parse(r.out);
    expect(v.ok).toBe(false);
    expect(v.status).toBe('failed');
    expect(v.tools.missing).toEqual([TOOL_NAMES[0]]);
    expect(r.err).toContain('fake server started');
  });

  it('an unsupported Node runtime fails verify (exit 1)', async () => {
    const r = await run(['--json'], fakeServer('node', { checks: [{ name: 'node', ok: false, detail: 'v20' }] }));
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).error).toContain('Node.js');
  });
});

describe('swipium verify arguments', () => {
  it('parses --json, --verbose and help; anything else is a usage error', () => {
    expect(parseVerifyArgs(['--json', '--verbose'])).toEqual({ json: true, verbose: true, help: false });
    expect(parseVerifyArgs(['-h']).help).toBe(true);
    expect(parseVerifyArgs(['--quiet']).error).toBe('unknown option --quiet');
    expect(VERIFY_USAGE).toContain('--json');
    expect(VERIFY_USAGE).toContain('swipium doctor');
  });

  it('formatVerifyJson leaves out the name lists', () => {
    const json = JSON.parse(
      formatVerifyJson({
        ok: true,
        status: 'ok',
        version: '1',
        tools: { count: 1, expected: 1, missing: [], names: ['a'] },
        prompts: { count: 0, expected: 0, missing: [], names: [] },
        schemaHash: 'h',
        doctor: { ran: true, ready: true },
        warnings: [],
      }),
    );
    expect(json.tools).toEqual({ count: 1, expected: 1, missing: [] });
  });

  it('`swipium doctor` is an alias of verify and keeps its arguments', () => {
    expect(parseCommand(['doctor', '--json'])).toEqual({ kind: 'sub', cmd: 'verify', rest: ['--json'] });
  });
});
