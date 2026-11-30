// `swipium init claude-desktop` and `swipium init windsurf`: user-wide JSON configs merged under
// `mcpServers` (preview by default, refuse malformed JSON, keep other servers, idempotent),
// absolute node + dist/index.js (GUI apps don't inherit the shell PATH), SWIPIUM_PROJECT_ROOT only
// with --cwd, user scope only, and no Claude Desktop on Linux. HOME is a fake (setupFakeHome.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const verifyMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/cli/verify.js', () => ({ runVerify: verifyMock }));

const { runInit, claudeDesktopConfigPath, windsurfConfigPath, desktopEntry, INIT_USAGE } = await import('../src/cli/init.js');
const { SWIPIUM_VERSION } = await import('../src/version.js');

const realPlatform = process.platform;
function setPlatform(p: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}

async function run(args: string[]): Promise<{ code: number | string | undefined; out: string; err: string }> {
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
    await runInit(args);
    return { code: process.exitCode, out: out.join(''), err: err.join('') };
  } finally {
    process.exitCode = prev;
    vi.mocked(process.stdout.write).mockRestore();
    vi.mocked(process.stderr.write).mockRestore();
  }
}

beforeEach(() => setPlatform('darwin'));
afterEach(() => {
  setPlatform(realPlatform);
  vi.restoreAllMocks();
  verifyMock.mockClear();
});

describe('config paths', () => {
  it('Claude Desktop: macOS Application Support, Windows %APPDATA%, none on Linux', () => {
    expect(claudeDesktopConfigPath('darwin', {}, '/Users/me')).toBe(
      join('/Users/me', 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    );
    expect(claudeDesktopConfigPath('win32', { APPDATA: 'C:/Users/me/AppData/Roaming' }, 'C:/Users/me')).toBe(
      join('C:/Users/me/AppData/Roaming', 'Claude', 'claude_desktop_config.json'),
    );
    expect(claudeDesktopConfigPath('linux', {}, '/home/me')).toBeNull();
  });

  it('Windsurf: ~/.codeium/windsurf/mcp_config.json', () => {
    expect(windsurfConfigPath('/home/me')).toBe(join('/home/me', '.codeium', 'windsurf', 'mcp_config.json'));
  });
});

describe('desktopEntry', () => {
  it('uses the absolute node and dist/index.js of an installed copy', () => {
    const self = '/usr/local/lib/node_modules/swipium/dist/index.js';
    expect(desktopEntry('/opt/homebrew/bin/node', undefined, self)).toEqual({
      entry: { command: '/opt/homebrew/bin/node', args: [self] },
      npxFallback: false,
    });
  });

  it('falls back to a pinned npx from the npx cache, and sets SWIPIUM_PROJECT_ROOT only when given', () => {
    const cached = '/Users/me/.npm/_npx/abc/node_modules/swipium/dist/index.js';
    const r = desktopEntry('/opt/node', '/Users/me/app', cached);
    expect(r.npxFallback).toBe(true);
    expect(r.entry).toEqual({
      command: 'npx',
      args: ['-y', `swipium@${SWIPIUM_VERSION}`],
      env: { SWIPIUM_PROJECT_ROOT: '/Users/me/app' },
    });
  });
});

describe.each([
  ['claude-desktop', () => claudeDesktopConfigPath('darwin', process.env, homedir())!],
  ['windsurf', () => windsurfConfigPath(homedir())],
] as const)('swipium init %s', (client, configPath) => {
  it('previews by default and writes nothing; says the skill is not applicable', async () => {
    const file = configPath();
    const r = await run([client]);
    expect(r.code).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(r.out).toContain(`Preview (run with --apply to merge into ${file})`);
    expect(r.out).toContain('"mcpServers"');
    expect(r.out).toContain('"command"');
    expect(r.out).toContain('No --cwd given');
    expect(r.out).toContain('Skill: not applicable');
    expect(r.out).not.toContain('${workspaceFolder}');
  });

  it('--apply merges under mcpServers, keeps other servers and keys, and is idempotent', async () => {
    const file = configPath();
    const app = mkdtempSync(join(tmpdir(), 'swipium-desktop-app-'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ globalShortcut: 'x', mcpServers: { other: { command: 'o' } } }));
    const r = await run([client, '--apply', '--cwd', app]);
    expect(r.code).toBeUndefined();
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    expect(doc.globalShortcut).toBe('x');
    expect(doc.mcpServers.other).toEqual({ command: 'o' });
    expect(doc.mcpServers.swipium.command).toMatch(/node/);
    expect(doc.mcpServers.swipium.args).toHaveLength(1);
    expect(doc.mcpServers.swipium.args[0]).toMatch(/index\.js$/);
    expect(doc.mcpServers.swipium.env).toEqual({ SWIPIUM_PROJECT_ROOT: app });
    expect(r.out).toContain(`Merged into ${file}`);
    expect(verifyMock).toHaveBeenCalledTimes(1);

    const before = readFileSync(file, 'utf8');
    const again = await run([client, '--apply', '--cwd', app]);
    expect(again.code).toBeUndefined();
    expect(again.out).toContain('Already present');
    expect(again.out).not.toContain('differs');
    expect(readFileSync(file, 'utf8')).toBe(before);

    // A different entry (no --cwd now) is left alone, and init says it differs.
    const other = await run([client, '--apply']);
    expect(other.out).toContain('differs from the expected entry');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses a file that is not plain JSON (stderr, exit 2, file untouched)', async () => {
    const file = configPath();
    mkdirSync(dirname(file), { recursive: true });
    const original = '{\n  // comment\n  "mcpServers": {}\n}\n';
    writeFileSync(file, original);
    const r = await run([client, '--apply']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/^swipium init: refusing to modify/);
    expect(readFileSync(file, 'utf8')).toBe(original);
  });

  it('refuses --scope local and project; accepts --scope user', async () => {
    for (const scope of ['local', 'project']) {
      const r = await run([client, '--scope', scope]);
      expect(r.code, scope).toBe(2);
      expect(r.err).toMatch(/^swipium init: .*only supports --scope user/);
      expect(r.out).toBe('');
    }
    expect((await run([client, '--scope', 'user'])).code).toBeUndefined();
  });
});

describe('swipium init claude-desktop on Linux', () => {
  it('refuses with a clear message (no official Linux app)', async () => {
    setPlatform('linux');
    const r = await run(['claude-desktop']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('no official Linux app');
    expect(r.out).toBe('');
  });
});

describe('init --help', () => {
  it('lists every client with where it writes, and what the scopes mean', () => {
    for (const c of ['claude ', 'codex ', 'gemini ', 'cursor ', 'vscode ', 'claude-desktop ', 'windsurf ', 'flows '])
      expect(INIT_USAGE).toContain(`  ${c}`);
    expect(INIT_USAGE).toContain('claude_desktop_config.json');
    expect(INIT_USAGE).toContain('~/.codeium/windsurf/mcp_config.json');
    expect(INIT_USAGE).toMatch(/local \(default\): private to you/);
    expect(INIT_USAGE).toMatch(/project: a file in the repository/);
  });
});
