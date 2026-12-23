// The end of `swipium init --apply` and the per-platform part of `swipium verify`: readiness per
// platform from qa_doctor's result, the right command to run Swipium again, the client's next step,
// one prompt, and a warning (exit 1) when the kept config tests another project.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { VerifyResult } from '../src/cli/verify.js';

const verify = vi.hoisted(() => ({ result: undefined as unknown }));
vi.mock('../src/cli/verify.js', async (original) => ({
  ...(await original<typeof import('../src/cli/verify.js')>()),
  runVerify: vi.fn(async (_args: string[], _server: unknown, format: (r: unknown) => string) => {
    process.stdout.write(format(verify.result));
    if (!(verify.result as VerifyResult).ok) process.exitCode = 1;
    return verify.result;
  }),
}));

const { runVerify, formatVerifyText } = await import('../src/cli/verify.js');
const { platformStatus, platformLines } = await import('../src/cli/platformStatus.js');
const { cliCommand, nextStepsText, sameDir, setupStatusText, smokePrompt } = await import('../src/cli/initEnding.js');
const { codexPinnedRoot, runInit } = await import('../src/cli/init.js');
const { TOOL_NAMES } = await import('../src/version.js');

type Doctor = NonNullable<Parameters<typeof platformStatus>[0]>;
const INSTALL = 'npm install -g appium && appium driver install xcuitest';
const fail = (platform: string, name: string, fix = `fix ${name}`) => ({ platform, name, ok: false, detail: `${name} detail`, fix });
const NO_ANDROID = ['adb', 'emulator+avd', 'android-target'].map((n) => fail('android', n));
const NO_IOS = ['xcodebuild', 'simctl', 'ios-simulator'].map((n) => fail('ios', n));

const androidOnly: Doctor = { platformReady: { android: true, ios: false }, avds: ['Pixel_8', 'Tablet'], checks: NO_IOS };
const iosOnly: Doctor = { platformReady: { android: false, ios: true }, checks: NO_ANDROID, wda: { installCommand: INSTALL } };
const neither: Doctor = { platformReady: { android: false, ios: false }, checks: [...NO_ANDROID, ...NO_IOS] };
const linux: Doctor = { platformReady: { android: true, ios: null }, devicesOnline: ['emulator-5554'], checks: [] };

function result(doctor: Doctor, over: Partial<VerifyResult> = {}): VerifyResult {
  const warnings = (doctor.checks ?? []).map((c) => ({ name: c.name!, detail: c.detail!, fix: c.fix, platform: c.platform }));
  return {
    ok: true,
    status: warnings.length ? 'warnings' : 'ok',
    version: '9.9.9',
    tools: { count: TOOL_NAMES.length, expected: TOOL_NAMES.length, missing: [], names: [...TOOL_NAMES] },
    prompts: { count: 0, expected: 0, missing: [], names: [] },
    schemaHash: 'h',
    doctor: { ran: true, ready: !!(doctor.platformReady?.android || doctor.platformReady?.ios) },
    platforms: platformStatus(doctor),
    warnings,
    ...over,
  };
}

async function init(args: string[]): Promise<{ code: unknown; out: string }> {
  const out: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
    out.push(String(c));
    return true;
  });
  const prev = process.exitCode;
  process.exitCode = undefined;
  try {
    await runInit(args);
    return { code: process.exitCode, out: out.join('') };
  } finally {
    process.exitCode = prev;
    spy.mockRestore();
  }
}

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `swipium-${p}-`));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(runVerify).mockClear();
});

describe('platform status', () => {
  it('Android ready names the emulator or AVD; no emulator and no AVD is not confirmed (it may be a phone)', () => {
    expect(platformStatus(linux)!.android).toMatchObject({ status: 'ready', detail: 'emulator-5554 is online' });
    expect(platformStatus(androidOnly)!.android.detail).toBe('AVD Pixel_8 and 1 more, booted when a run needs it');
    const phone = platformStatus({ platformReady: { android: true, ios: null }, devicesOnline: ['R5CT1234'], checks: [] })!;
    expect(phone.android.status).toBe('unverified');
    expect(platformLines(phone, true)[0]).toMatch(/^Android: not confirmed\. R5CT1234 is online .*refuses physical phones/);
  });

  it('iOS: full, visual only with the exact command, or not available on this OS', () => {
    const ios = (wda: Doctor['wda']) => platformStatus({ ...iosOnly, wda })!.ios;
    expect(ios({ status: { ready: true } }).status).toBe('full');
    expect(ios({ setupProject: '/x/WebDriverAgent.xcodeproj' }).status).toBe('full');
    expect(ios({ setupProject: null, installCommand: 'appium driver install xcuitest' })).toMatchObject({
      status: 'visual_only',
      installCommand: 'appium driver install xcuitest',
    });
    const lines = platformLines(platformStatus(iosOnly)!, true);
    expect(lines.at(-1)!.trim()).toBe(INSTALL);
    expect(platformLines(platformStatus(linux)!, true).at(-1)).toBe('iOS: not available on this OS (the iOS Simulator needs macOS)');
  });

  it('a missing platform is one calm line when the other works, and lists root causes with fixes when neither does', () => {
    expect(platformLines(platformStatus(iosOnly)!, true)[0]).toBe(
      'Android: not set up (only needed to test Android apps). Missing: adb, an emulator with an AVD',
    );
    const lines = platformLines(platformStatus(neither)!, true).join('\n');
    expect(lines).toContain('fix adb');
    expect(lines).toContain('fix xcodebuild');
    // Consequences of a missing emulator or Xcode are not repeated.
    expect(lines).not.toMatch(/fix (android-target|simctl|ios-simulator)/);
  });

  it('is undefined for a doctor result without per-platform verdicts', () => {
    expect(platformStatus({ checks: [] })).toBeUndefined();
  });
});

describe('verify text', () => {
  it('iOS-only: OK, no Android [fail] rows (--verbose shows them), the WebDriverAgent command', () => {
    const text = formatVerifyText(result(iosOnly));
    expect(text).toMatch(/^✅ verify OK:/);
    expect(text).not.toContain('[fail]');
    expect(text).toContain('iOS: visual only');
    expect(text).toContain(INSTALL);
    expect(formatVerifyText(result(iosOnly), true)).toContain('[fail] adb');
  });

  it('neither platform: warnings and every failed row', () => {
    const text = formatVerifyText(result(neither));
    expect(text).toMatch(/^⚠ verify OK with warnings/);
    expect(text.match(/\[fail\]/g)).toHaveLength(6);
  });
});

describe('cliCommand', () => {
  const global = '/usr/local/lib/node_modules/swipium/dist/index.js';
  const at = (self: string, over: object = {}) => cliCommand({ self, env: { PATH: '' }, exists: () => false, ...over });
  it('matches how Swipium was launched', () => {
    expect(at('/Users/me/.npm/_npx/abc/node_modules/swipium/dist/index.js')).toBe('npx -y swipium');
    expect(at(global, { env: { PATH: '', npm_command: 'exec' } })).toBe('npx -y swipium');
    const onPath = { env: { PATH: ['/a', '/usr/local/bin'].join(delimiter) }, exists: (p: string) => p.startsWith(join('/usr/local/bin')) };
    expect(at(global, onPath)).toBe('swipium');
    expect(at(global)).toBe('npx -y swipium');
    expect(at('/src/swipium/dist/index.js')).toBe('node /src/swipium/dist/index.js');
    expect(at('/my src/dist/index.js')).toBe('node "/my src/dist/index.js"');
    expect(at('/src/swipium/dist/index.js', { ...onPath, argv1: '/usr/local/bin/swipium' })).toBe('swipium'); // npm link
  });
});

describe('next steps', () => {
  const command = 'npx -y swipium';
  it('client step, one prompt for the usable platform, and the check command', () => {
    const text = nextStepsText({ clientStep: 'Restart X.', command, verify: result(iosOnly) });
    expect(text).toMatch(/1\. Restart X\.\n {2}2\. Paste this/);
    expect(text.match(/Use Swipium to smoke test/g)).toHaveLength(1);
    expect(text).toContain('smoke test this app on iOS:');
    expect(text).toContain('npx -y swipium verify');
    expect(smokePrompt(platformStatus(linux))).toContain('on Android:');
    expect(smokePrompt()).toContain('smoke test this app: call qa_test_this');
  });

  it('neither platform ready: setting one up comes first', () => {
    expect(nextStepsText({ clientStep: 'Restart X.', command, verify: result(neither) })).toMatch(/1\. Set up Android or iOS/);
  });

  it('a failed self-check gives no prompt, only the error and how to check again', () => {
    const bad = result(neither, {
      ok: false,
      error: 'unsupported Node.js runtime (see the node check)',
      warnings: [{ name: 'node', detail: 'v20 is below 22.12', fix: 'Install Node.js 22.12' }],
    });
    expect(setupStatusText(bad)).toMatch(/self-check FAILED: unsupported Node\.js[\s\S]*Install Node\.js 22\.12/);
    const next = nextStepsText({ clientStep: 'Restart X.', command, verify: bad });
    expect(next).toContain('npx -y swipium verify');
    expect(next).not.toContain('Use Swipium');
  });
});

describe('init --apply endings', () => {
  /** A `claude` on PATH that succeeds without writing anything. */
  function fakeClaude(): void {
    const bin = tmp('bin');
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho added\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  }

  it.skipIf(process.platform === 'win32')(
    'claude: project scope says to approve the server, local scope does not; no tool dump',
    async () => {
      fakeClaude();
      verify.result = result(iosOnly);
      const app = tmp('app');
      const project = await init(['claude', '--scope', 'project', '--apply', '--cwd', app]);
      expect(project.code).toBeUndefined();
      expect(project.out).toMatch(/Restart Claude Code in .* and approve the "swipium" server/);
      expect(project.out).toContain(INSTALL);
      expect(project.out).not.toContain('[fail]');
      expect(TOOL_NAMES.filter((t) => project.out.includes(t)).sort()).toEqual(['qa_job_status', 'qa_test_this']);
      const local = await init(['claude', '--apply', '--cwd', app]);
      expect(local.out).toContain('Restart Claude Code in');
      expect(local.out).not.toContain('approve the');
    },
  );

  it('claude already registered the same way still ends with the status and next steps', async () => {
    verify.result = result(linux);
    const app = tmp('app');
    const entry = { command: 'npx', args: ['-y', 'swipium'], env: { SWIPIUM_MAX_WAIT_MS: '110000' } };
    writeFileSync(join(app, '.mcp.json'), JSON.stringify({ mcpServers: { swipium: entry } }));
    const r = await init(['claude', '--scope', 'project', '--apply', '--cwd', app]);
    expect(r.out).toContain('(unchanged)');
    expect(r.out).toContain('Android: ready');
    // A different one ends with the replace commands instead, exit 1.
    writeFileSync(join(app, '.mcp.json'), JSON.stringify({ mcpServers: { swipium: { command: 'other' } } }));
    const other = await init(['claude', '--scope', 'project', '--apply', '--cwd', app]);
    expect(other.code).toBe(1);
    expect(other.out.trim().split('\n').at(-1)).toMatch(/^ {2}claude mcp add swipium/);
    expect(other.out).not.toContain('Use Swipium');
  });

  it('codex in a second repository: warning last, the exact line, exit 1, no self-check, config untouched', async () => {
    verify.result = result(linux);
    const home = tmp('codex');
    vi.stubEnv('CODEX_HOME', home);
    const [first, second] = [tmp('first'), tmp('second')];
    const ok = await init(['codex', '--apply', '--cwd', first]);
    expect(ok.code).toBeUndefined();
    expect(ok.out).toContain('Start a new Codex session');
    const before = readFileSync(join(home, 'config.toml'), 'utf8');
    vi.mocked(runVerify).mockClear();

    const r = await init(['codex', '--apply', '--cwd', second]);
    expect(r.code).toBe(1);
    expect(runVerify).not.toHaveBeenCalled();
    expect(r.out).toContain('⚠ WARNING: Codex is still set to test another app');
    expect(r.out).toContain(`replace\n  cwd = ${JSON.stringify(first)}\nwith\n  cwd = ${JSON.stringify(second)}\n`);
    expect(r.out).not.toMatch(/OK|Use Swipium|matches the expected/);
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(before);

    const again = await init(['codex', '--apply', '--cwd', first]);
    expect(again.code).toBeUndefined();
    expect(again.out).toContain('matches the expected settings');
  });

  it('claude-desktop and windsurf pinned to another project get the same ending', async () => {
    verify.result = result(linux);
    const [first, second] = [tmp('first'), tmp('second')];
    const file = join(homedir(), '.codeium', 'windsurf', 'mcp_config.json');
    expect((await init(['windsurf', '--apply', '--cwd', first])).code).toBeUndefined();
    const before = readFileSync(file, 'utf8');
    const r = await init(['windsurf', '--apply', '--cwd', second]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`"SWIPIUM_PROJECT_ROOT": ${JSON.stringify(second)}`);
    expect(r.out).not.toContain('Use Swipium');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

describe('codexPinnedRoot', () => {
  it('reads cwd, and a literal SWIPIUM_PROJECT_ROOT (inline, dotted or its own table) wins over it', () => {
    const head = '[mcp_servers.swipium]\ncommand = "x"\n';
    expect(codexPinnedRoot('[mcp_servers.other]\ncwd = "/a"\n')).toBeNull();
    expect(codexPinnedRoot(head)).toBeNull();
    expect(codexPinnedRoot(`${head}cwd = '/a' # app\n[mcp_servers.other]\ncwd = "/b"\n`)).toEqual({ key: 'cwd', value: '/a' });
    expect(codexPinnedRoot(`${head}# cwd = "/old"\nenv_vars = ["SWIPIUM_PROJECT_ROOT"]\ncwd = "/a"\n`)?.value).toBe('/a');
    const env = { key: 'SWIPIUM_PROJECT_ROOT', value: '/e' };
    expect(codexPinnedRoot(`${head}cwd = "/a"\nenv = { SWIPIUM_PROJECT_ROOT = "/e" }\n`)).toEqual(env);
    expect(codexPinnedRoot(`${head}env.SWIPIUM_PROJECT_ROOT = "/e"\n`)).toEqual(env);
    expect(codexPinnedRoot(`${head}\n[mcp_servers.swipium.env]\nSWIPIUM_PROJECT_ROOT = "/e"\n\n[x]\ny = 1\n`)).toEqual(env);
  });

  it('a symlink to the same directory is the same project', () => {
    const dir = tmp('real');
    mkdirSync(join(dir, 'app'));
    symlinkSync(join(dir, 'app'), join(dir, 'link'));
    expect(sameDir(join(dir, 'app'), join(dir, 'link'))).toBe(true);
    expect(sameDir(join(dir, 'app'), dir)).toBe(false);
  });
});
