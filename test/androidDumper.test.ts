// Opt-in persistent Android dumper (SWIPIUM_ANDROID_DUMPER=agent). The adb seam (lib/spawn.run)
// is mocked; a local TCP server stands in for the forwarded on-device agent.

import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RunResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
const res = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false });
const runMock = vi.hoisted(() => vi.fn());
// `app_process` launches go through child_process.spawn: `onAgentLaunch` stands in for the device
// (a fake child that prints READY); every other spawn is the real one.
const agentLaunch = vi.hoisted(() => ({ onAgentLaunch: undefined as undefined | (() => void) }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const spawn = ((cmd: string, args: readonly string[], opts: unknown) => {
    if (cmd !== 'adb' || !args.some((a) => a.includes('app_process')) || !agentLaunch.onAgentLaunch)
      return (actual.spawn as (...a: unknown[]) => unknown)(cmd, args, opts);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      unref: () => undefined,
      kill: () => true,
    });
    agentLaunch.onAgentLaunch();
    setImmediate(() => child.stdout.write('READY\n'));
    return child;
  }) as unknown as typeof actual.spawn;
  return { ...actual, spawn };
});

vi.mock('../src/lib/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/spawn.js')>();
  return { ...actual, run: runMock };
});

const dumper = await import('../src/drivers/androidDumper.js');
const { DirectDriver } = await import('../src/drivers/DirectDriver.js');
const { parseSnapshot } = await import('../src/snapshot/parse.js');
const { runWithConsentScope } = await import('../src/consent/consent.js');

// Real agent output from emulator-5554 (API 36) on the Settings home screen. It was
// byte-identical to `adb exec-out uiautomator dump /dev/tty` on the same screen.
const AGENT_XML = readFileSync(new URL('./fixtures/android-agent-settings.xml', import.meta.url), 'utf8');
const EXEC_OUT_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="exec" resource-id="" class="android.widget.TextView" package="p" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]" /></hierarchy>`;

let server: net.Server | undefined;
let requests: string[] = [];
async function fakeAgent(answer: (line: string) => string): Promise<number> {
  requests = [];
  server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (c) => {
      buf += c.toString();
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      requests.push(line);
      sock.end(answer(line));
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return (server!.address() as net.AddressInfo).port;
}

beforeEach(() => {
  runMock.mockReset();
  process.env.SWIPIUM_ANDROID_DUMPER = 'agent';
});
afterEach(async () => {
  agentLaunch.onAgentLaunch = undefined;
  delete process.env.SWIPIUM_ANDROID_DUMPER;
  delete process.env.SWIPIUM_CONSENT_PREAPPROVE;
  vi.restoreAllMocks();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

describe('android dumper helpers', () => {
  it('is opt-in by env only', () => {
    expect(dumper.androidDumperEnabled({})).toBe(false);
    expect(dumper.androidDumperEnabled({ SWIPIUM_ANDROID_DUMPER: 'exec-out' })).toBe(false);
    expect(dumper.androidDumperEnabled({ SWIPIUM_ANDROID_DUMPER: 'Agent' })).toBe(true);
  });

  it('ships the prebuilt dex jar where agentJarPath points', () => {
    expect(existsSync(dumper.agentJarPath())).toBe(true);
  });

  it('validates responses', () => {
    expect(dumper.parseAgentResponse(AGENT_XML)).toBe(AGENT_XML);
    expect(() => dumper.parseAgentResponse('ERR java.lang.IllegalStateException: null root node\n')).toThrow(/null root/);
    expect(() => dumper.parseAgentResponse('<?xml version="1.0"?><hierarchy rotation="0">')).toThrow(/incomplete/);
  });

  it('agent XML parses with the snapshot parser like a uiautomator dump', () => {
    const p = parseSnapshot(AGENT_XML);
    expect(p.total).toBeGreaterThan(20);
    expect(p.screen).toEqual([1080, 2400]);
    expect(p.elements.some((e) => /Battery/.test(JSON.stringify(e)))).toBe(true);
  });
});

describe('DirectDriver.dumpXml with SWIPIUM_ANDROID_DUMPER=agent', () => {
  it('serves the dump from a running agent (reused after PING)', async () => {
    const port = await fakeAgent((l) => (l === 'PING' ? 'PONG\n' : l.startsWith('DUMP') ? AGENT_XML : 'ERR\n'));
    runMock.mockImplementation((_c: string, args: string[]) => Promise.resolve(res(args.includes('forward') ? `${port}\n` : '')));
    const d = new DirectDriver('emulator-agent-ok');
    expect(await d.dumpXml()).toBe(AGENT_XML);
    expect(requests).toEqual(['PING', 'DUMP 250 2000']);
    // No uiautomator / exec-out call was made.
    expect(runMock.mock.calls.some(([, a]) => (a as string[]).includes('exec-out'))).toBe(false);
  });

  it('falls back to exec-out on agent failure, stops the agent, then cools down', async () => {
    const port = await fakeAgent((l) =>
      l === 'PING' ? 'PONG\n' : l === 'QUIT' ? 'BYE\n' : 'ERR java.lang.IllegalStateException: null root node\n',
    );
    runMock.mockImplementation((_c: string, args: string[]) => {
      if (args.includes('forward') && !args.includes('--remove')) return Promise.resolve(res(`${port}\n`));
      if (args.includes('exec-out')) return Promise.resolve(res(EXEC_OUT_XML));
      return Promise.resolve(res(''));
    });
    const d = new DirectDriver('emulator-agent-bad');
    expect(await d.dumpXml()).toBe(EXEC_OUT_XML);
    expect(requests).toEqual(['PING', 'DUMP 250 2000', 'QUIT']);
    const calls = runMock.mock.calls.map(([, a]) => (a as string[]).join(' '));
    expect(calls.some((c) => c.includes('forward --remove'))).toBe(true);
    expect(calls.some((c) => c.includes('rm -f /data/local/tmp/swipium-dumper.jar'))).toBe(true);
    // Cooldown: the next dump goes straight to exec-out.
    requests = [];
    expect(await d.dumpXml()).toBe(EXEC_OUT_XML);
    expect(requests).toEqual([]);
  });

  it('falls back when the agent cannot be started (push fails)', async () => {
    process.env.SWIPIUM_CONSENT_PREAPPROVE = 'android_dumper_push';
    runMock.mockImplementation((_c: string, args: string[]) => {
      if (args.includes('forward') && !args.includes('--remove')) return Promise.resolve(res('1\n')); // nothing listens
      if (args.includes('push')) return Promise.reject(new Error('adb: error: failed to copy'));
      if (args.includes('exec-out')) return Promise.resolve(res(EXEC_OUT_XML));
      return Promise.resolve(res(''));
    });
    expect(await new DirectDriver('emulator-agent-nopush').dumpXml()).toBe(EXEC_OUT_XML);
    // The failed start removes the forward it created (no leaked `adb forward` entries).
    const calls = runMock.mock.calls.map(([, a]) => (a as string[]).join(' '));
    expect(calls).toContain('-s emulator-agent-nopush forward --remove tcp:1');
  });

  it('never touches the agent when the env is unset', async () => {
    delete process.env.SWIPIUM_ANDROID_DUMPER;
    runMock.mockImplementation(() => Promise.resolve(res(EXEC_OUT_XML)));
    expect(await new DirectDriver('emulator-agent-off').dumpXml()).toBe(EXEC_OUT_XML);
    expect(runMock.mock.calls.map(([, a]) => (a as string[]).join(' '))).toEqual([
      '-s emulator-agent-off exec-out uiautomator dump /dev/tty',
    ]);
  });
});

describe('jar push consent (android_dumper_push)', () => {
  type Answer = 'approved' | 'declined' | 'cancelled' | 'unavailable';

  /** adb seam for a device with no agent running yet: PING fails until the (fake) app_process
   *  launch, sha256sum answers `remoteSha`, push is counted, exec-out serves EXEC_OUT_XML. */
  async function device(remoteSha = '') {
    const state = { pushed: 0, started: false };
    const port = await fakeAgent((l) =>
      l === 'PING' ? (state.started ? 'PONG\n' : 'NOPE\n') : l.startsWith('DUMP') ? AGENT_XML : 'BYE\n',
    );
    agentLaunch.onAgentLaunch = () => (state.started = true);
    runMock.mockImplementation(async (_c: string, args: string[]) => {
      if (args.includes('forward') && !args.includes('--remove')) return res(`${port}\n`);
      if (args.includes('sha256sum')) return res(remoteSha ? `${remoteSha}  /data/local/tmp/swipium-dumper.jar\n` : '');
      if (args.includes('push')) {
        state.pushed++;
        return res('1 file pushed');
      }
      if (args.includes('exec-out')) return res(EXEC_OUT_XML);
      return res('');
    });
    return state;
  }

  /** Run a dump inside a tool call whose client answers the consent prompt with `answer`. */
  function dumpWithPrompt(d: InstanceType<typeof DirectDriver>, provider: (...a: unknown[]) => Promise<Answer>) {
    return runWithConsentScope(undefined, () => d.dumpXml(), { provider });
  }

  const warns = () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    return () =>
      spy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('not pushing the jar without consent'))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
  };

  it('granted in the prompt: pushes the jar and dumps through the agent', async () => {
    const st = await device();
    const provider = vi.fn(async () => 'approved' as Answer);
    const d = new DirectDriver('emulator-consent-ok');
    expect(await dumpWithPrompt(d, provider)).toBe(AGENT_XML);
    expect(provider).toHaveBeenCalledTimes(1);
    const [req] = provider.mock.calls[0] as unknown as [{ action: string; risk: string; exactCommand: string; affects: unknown }];
    expect(req).toMatchObject({ action: 'android_dumper_push', risk: 'low', affects: { device: 'emulator-consent-ok' } });
    expect(req.exactCommand).toMatch(/^adb -s emulator-consent-ok push .*swipium-dumper\.jar \/data\/local\/tmp\/swipium-dumper\.jar$/);
    expect(st.pushed).toBe(1);
    await dumper.stopAndroidDumper('emulator-consent-ok');
  });

  it('a second push to the same device does not re-prompt', async () => {
    const st = await device();
    const provider = vi.fn(async () => 'approved' as Answer);
    const d = new DirectDriver('emulator-consent-twice');
    expect(await dumpWithPrompt(d, provider)).toBe(AGENT_XML);
    // Stopping the agent removes the jar, so the next dump has to push it again: no new prompt.
    await dumper.stopAndroidDumper('emulator-consent-twice');
    st.started = false;
    expect(await dumpWithPrompt(d, provider)).toBe(AGENT_XML);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(st.pushed).toBe(2);
    await dumper.stopAndroidDumper('emulator-consent-twice');
  });

  it('declined: falls back to uiautomator dump with one warning, no push, never asks again', async () => {
    const st = await device();
    const get = warns();
    const provider = vi.fn(async () => 'declined' as Answer);
    const d = new DirectDriver('emulator-consent-no');
    expect(await dumpWithPrompt(d, provider)).toBe(EXEC_OUT_XML);
    expect(await dumpWithPrompt(d, provider)).toBe(EXEC_OUT_XML);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(st.pushed).toBe(0);
    const calls = runMock.mock.calls.map(([, a]) => (a as string[]).join(' '));
    // Nothing written or removed on the device (no failure cleanup), and the agent is off now:
    // the second dump went straight to exec-out.
    expect(calls.some((c) => c.includes('rm -f'))).toBe(false);
    expect(calls.filter((c) => c.includes('forward tcp:0'))).toHaveLength(1);
    expect(dumper.androidDumperUsable('emulator-consent-no')).toBe(false);
    const w = get();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ level: 'warn', serial: 'emulator-consent-no', outcome: 'declined' });
  });

  it('no way to ask (no elicitation, not pre-approved): falls back with a pre-approval hint', async () => {
    const st = await device();
    const get = warns();
    const d = new DirectDriver('emulator-consent-none');
    expect(await d.dumpXml()).toBe(EXEC_OUT_XML);
    expect(await d.dumpXml()).toBe(EXEC_OUT_XML); // cooling down: straight to exec-out
    expect(st.pushed).toBe(0);
    const w = get();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ outcome: 'unavailable' });
    expect(String(w[0].hint)).toContain('SWIPIUM_CONSENT_PREAPPROVE=android_dumper_push');
  });

  it('pre-approved by the operator: pushes without prompting', async () => {
    process.env.SWIPIUM_CONSENT_PREAPPROVE = 'android_dumper_push';
    const st = await device();
    const provider = vi.fn(async () => 'declined' as Answer);
    expect(await dumpWithPrompt(new DirectDriver('emulator-consent-pre'), provider)).toBe(AGENT_XML);
    expect(provider).not.toHaveBeenCalled();
    expect(st.pushed).toBe(1);
    await dumper.stopAndroidDumper('emulator-consent-pre');
  });

  it('a byte-identical jar already on the device needs no push and no prompt', async () => {
    const sha = createHash('sha256').update(readFileSync(dumper.agentJarPath())).digest('hex');
    const st = await device(sha);
    const provider = vi.fn(async () => 'declined' as Answer);
    expect(await dumpWithPrompt(new DirectDriver('emulator-consent-same'), provider)).toBe(AGENT_XML);
    expect(provider).not.toHaveBeenCalled();
    expect(st.pushed).toBe(0);
    await dumper.stopAndroidDumper('emulator-consent-same');
  });

  it('a different jar on the device is replaced, so it asks', async () => {
    const st = await device('0'.repeat(64));
    const provider = vi.fn(async () => 'declined' as Answer);
    expect(await dumpWithPrompt(new DirectDriver('emulator-consent-other'), provider)).toBe(EXEC_OUT_XML);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(st.pushed).toBe(0);
  });
});

describe('shutdownAndroidDumpers (server exit)', () => {
  it("removes this process's forwards, leaves another process's jar, and never blocks past the budget", async () => {
    const port = await fakeAgent((l) => (l === 'PING' ? 'PONG\n' : l.startsWith('DUMP') ? AGENT_XML : 'BYE\n'));
    runMock.mockImplementation((_c: string, args: string[]) => Promise.resolve(res(args.includes('forward') ? `${port}\n` : '')));
    expect(await new DirectDriver('emulator-agent-exit').dumpXml()).toBe(AGENT_XML);
    runMock.mockClear();
    await dumper.shutdownAndroidDumpers();
    const calls = runMock.mock.calls.map(([, a]) => (a as string[]).join(' '));
    expect(calls).toContain(`-s emulator-agent-exit forward --remove tcp:${port}`);
    // The agent was reused (an earlier process pushed the jar): its jar is not ours to delete.
    expect(calls.some((c) => c.startsWith('-s emulator-agent-exit') && c.includes('rm -f'))).toBe(false);
    // Nothing left: a second shutdown makes no adb calls.
    runMock.mockClear();
    await dumper.shutdownAndroidDumpers();
    expect(runMock.mock.calls.filter(([, a]) => (a as string[]).includes('emulator-agent-exit'))).toEqual([]);

    // A hung adb (device gone) does not hold up the exit beyond the budget.
    runMock.mockImplementation((_c: string, args: string[]) => Promise.resolve(res(args.includes('forward') ? `${port}\n` : '')));
    expect(await new DirectDriver('emulator-agent-hang').dumpXml()).toBe(AGENT_XML);
    runMock.mockImplementation(() => new Promise(() => undefined));
    const t0 = Date.now();
    await dumper.shutdownAndroidDumpers(300);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
