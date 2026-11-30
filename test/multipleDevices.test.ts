// 2.4.1 device safety: several equally eligible emulators (or booted simulators) for the chosen
// platform and nothing chosen (no `device`, no session-bound device, no SWIPIUM_DEVICE pin) is
// MULTIPLE_DEVICES in qa_test_this / qa_test_feature / qa_resolve_target, never "the first one"
// (same rule as qa_bundletool and qa_prepare_target). Exactly one eligible device, a bound session,
// a pin, an explicit device, or a platform filter that leaves one candidate still resolve. A second
// session on the same Android emulator in this server gets the same warning as on a shared iOS
// simulator. Hermetic: adb / simctl / spawn are mocked, nothing boots or installs.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

const fakeHome = mkdtempSync(join(tmpdir(), 'swipium-multidev-home-'));
process.env.HOME = fakeHome;
process.env.SWIPIUM_DISABLE_DEVICE_DISCOVERY = '1';

const env = vi.hoisted(() => ({
  online: [] as string[],
  avds: [] as string[],
  sims: [] as Array<{ udid: string; name: string; state: string; runtime: string }>,
  avdNames: {} as Record<string, string>,
}));

vi.mock('../src/lib/android.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/android.js')>()),
  which: vi.fn(async (bin: string) => bin === 'adb' || bin === 'emulator'),
  firstLine: vi.fn(async () => null),
  adbDevices: vi.fn(async () => [...env.online]),
  listAvds: vi.fn(async () => [...env.avds]),
  findAapt2: vi.fn(() => null),
  apkPackageId: vi.fn(async () => 'com.example.app'),
  waitForBoot: vi.fn(async () => true),
}));
vi.mock('../src/lib/simctl.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/simctl.js')>()),
  simctlAvailable: vi.fn(async () => env.sims.length > 0),
  listSimulators: vi.fn(async () => env.sims),
}));
// getprop: emulator-N > qemu emulator, anything else > a physical phone; `emu avd name` > env.avdNames.
vi.mock('../src/lib/spawn.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/spawn.js')>()),
  run: vi.fn(async (_bin: string, args: string[]) => {
    const serial = args[0] === '-s' ? args[1] : '';
    if (args.includes('emu') && args.includes('avd')) {
      const name = env.avdNames[serial];
      return name
        ? { code: 0, stdout: `${name}\nOK\n`, stderr: '', timedOut: false }
        : { code: 1, stdout: '', stderr: 'KO', timedOut: false };
    }
    if (args.includes('getprop')) {
      const emu = /^emulator-/.test(serial);
      return {
        code: 0,
        stdout: `[ro.kernel.qemu]: [${emu ? '1' : '0'}]\n[ro.hardware]: [${emu ? 'ranchu' : 'qcom'}]\n[sys.boot_completed]: [1]\n`,
        stderr: '',
        timedOut: false,
      };
    }
    return { code: 1, stdout: '', stderr: 'mocked', timedOut: false };
  }),
}));

const { createServer } = await import('../src/server.js');
const { planTarget } = await import('../src/core/targetPlan.js');
const { bootstrapFeatureExecution } = await import('../src/featureTesting/executionBootstrap.js');
const { prepareAndroid } = await import('../src/services/prepareAndroid.js');
const { SessionStore } = await import('../src/session/store.js');
const { DirectDriver } = await import('../src/drivers/DirectDriver.js');
type Store = import('../src/session/store.js').SessionStore;
type McpServer = import('@modelcontextprotocol/server').McpServer;

const tmp = mkdtempSync(join(tmpdir(), 'swipium-multidev-'));
let client: Client;
let sessions: Store;
let server: McpServer;

const SIM_A = { udid: '0A0A0A0A-1111-4111-8111-000000000001', name: 'iPhone 16', state: 'Booted', runtime: 'iOS 18.0' };
const SIM_B = { udid: '0B0B0B0B-2222-4222-8222-000000000002', name: 'iPhone 15', state: 'Booted', runtime: 'iOS 18.0' };

async function call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}
const sc = (r: CallToolResult) => (r.structuredContent ?? {}) as Record<string, unknown>;

function androidApp(): string {
  const root = join(tmp, `android-${Math.random().toString(36).slice(2)}`);
  const files: Record<string, string> = {
    'settings.gradle': "include ':app'",
    'build.gradle': '',
    'app/build.gradle': "android { defaultConfig { applicationId 'com.example.app' } }",
    'app/build/outputs/apk/debug/app-debug.apk': 'PK-fake-apk',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

beforeAll(async () => {
  const ctx = createServer();
  sessions = ctx.sessions;
  server = ctx.server;
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'multidev-test', version: '0' });
  await Promise.all([ctx.server.connect(st), client.connect(ct)]);
});
beforeEach(() => {
  env.online = [];
  env.avds = [];
  env.sims = [];
  env.avdNames = {};
});
afterEach(() => {
  delete process.env.SWIPIUM_DEVICE;
  process.env.SWIPIUM_DISABLE_DEVICE_DISCOVERY = '1';
});
afterAll(async () => {
  await client.close();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('planTarget: several equally eligible devices and nothing chosen', () => {
  const base = { android: { online: [] as string[], avds: [] as string[] }, ios: { bootedSimulators: [], availableSimulators: [] } };

  it('two online emulators > MULTIPLE_DEVICES naming both (serial + AVD name), SWIPIUM_DEVICE and device', () => {
    const plan = planTarget({
      ...base,
      android: { online: ['emulator-5554', 'emulator-5556'], avds: [], avdNames: { 'emulator-5554': 'Pixel_7' } },
    });
    expect(plan.selected).toBeNull();
    expect(plan.device).toBeUndefined();
    expect(plan.blocked?.failureCode).toBe('MULTIPLE_DEVICES');
    expect(plan.blocked?.detail).toContain('emulator-5554 (Pixel_7)');
    expect(plan.blocked?.detail).toContain('emulator-5556');
    expect(plan.blocked?.detail).toMatch(/Pass device/);
    expect(plan.blocked?.detail).toContain('SWIPIUM_DEVICE');
    expect(plan.candidates?.map((c) => c.device)).toEqual(['emulator-5554', 'emulator-5556']);
  });

  it('two booted simulators > MULTIPLE_DEVICES naming UDID and name', () => {
    const plan = planTarget({
      ...base,
      requestedPlatform: 'ios',
      ios: {
        bootedSimulators: [
          { udid: SIM_A.udid, name: SIM_A.name },
          { udid: SIM_B.udid, name: SIM_B.name },
        ],
        availableSimulators: [],
      },
    });
    expect(plan.blocked?.failureCode).toBe('MULTIPLE_DEVICES');
    expect(plan.blocked?.detail).toContain(`${SIM_A.udid} (iPhone 16)`);
    expect(plan.blocked?.detail).toContain(`${SIM_B.udid} (iPhone 15)`);
  });

  it('exactly one emulator (a physical phone is not eligible) > that emulator', () => {
    const plan = planTarget({ ...base, android: { online: ['emulator-5554', 'R58M123ABC'], avds: [] } });
    expect(plan.blocked).toBeUndefined();
    expect(plan.device).toBe('emulator-5554');
  });

  it('a requested device (explicit, bound session or pin) among several > that device', () => {
    const plan = planTarget({
      ...base,
      requestedDevice: 'emulator-5556',
      android: { online: ['emulator-5554', 'emulator-5556'], avds: [] },
    });
    expect(plan.blocked).toBeUndefined();
    expect(plan.device).toBe('emulator-5556');
  });

  it('a platform filter that leaves one candidate resolves; one Android + one iOS without a platform keeps the Android default', () => {
    const inputs = {
      android: { online: ['emulator-5554'], avds: [] },
      ios: { bootedSimulators: [{ udid: SIM_A.udid, name: SIM_A.name }], availableSimulators: [] },
    };
    expect(planTarget({ ...inputs, requestedPlatform: 'android' }).device).toBe('emulator-5554');
    expect(planTarget({ ...inputs, requestedPlatform: 'ios' }).device).toBe(SIM_A.udid);
    expect(planTarget(inputs).device).toBe('emulator-5554');
    // Two emulators, but the iOS filter leaves one simulator.
    const iosOnly = planTarget({ ...inputs, android: { online: ['emulator-5554', 'emulator-5556'], avds: [] }, requestedPlatform: 'ios' });
    expect(iosOnly.device).toBe(SIM_A.udid);
  });
});

describe('qa_test_this with two emulators online', () => {
  it('nothing chosen > MULTIPLE_DEVICES listing both, nothing bound, re-call steps per device and SWIPIUM_DEVICE', async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    env.avdNames = { 'emulator-5554': 'Pixel_7', 'emulator-5556': 'Pixel_9' };
    const r = await call('qa_test_this', { projectRoot: androidApp(), mode: 'plan', goal: 'smoke' });
    expect(r.isError).toBe(true);
    const s = sc(r);
    expect(s.failureCode).toBe('MULTIPLE_DEVICES');
    expect(String(s.what)).toContain('emulator-5554 (Pixel_7)');
    expect(String(s.what)).toContain('emulator-5556 (Pixel_9)');
    const steps = JSON.stringify(s.nextSteps);
    expect(steps).toContain('\\"device\\":\\"emulator-5554\\"');
    expect(steps).toContain('\\"device\\":\\"emulator-5556\\"');
    expect(steps).toContain('SWIPIUM_DEVICE');
    expect(sessions.get(String(s.sessionId))?.device).toBeUndefined();
  });

  it('execute mode is refused the same way, before any consent', async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    const r = await call('qa_test_this', { projectRoot: androidApp(), goal: 'smoke' });
    expect(sc(r).failureCode).toBe('MULTIPLE_DEVICES');
    expect(sc(r).requiresConsent).toBeUndefined();
  });

  it('explicit device > that device', async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    const r = await call('qa_test_this', { projectRoot: androidApp(), mode: 'plan', goal: 'smoke', device: 'emulator-5556' });
    expect(r.isError).toBeFalsy();
    expect((sc(r).target as { device?: string }).device).toBe('emulator-5556');
  });

  it('SWIPIUM_DEVICE pin > the pinned emulator', async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    process.env.SWIPIUM_DEVICE = 'emulator-5556';
    const r = await call('qa_test_this', { projectRoot: androidApp(), mode: 'plan', goal: 'smoke' });
    expect(r.isError).toBeFalsy();
    expect((sc(r).target as { device?: string }).device).toBe('emulator-5556');
  });

  it("a session already bound to one of them > the session's device", async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    const root = androidApp();
    const sessionId = sc(await call('qa_start_session', { projectRoot: root })).sessionId as string;
    sessions.get(sessionId)!.device = 'emulator-5556';
    const r = await call('qa_test_this', { sessionId, projectRoot: root, mode: 'plan', goal: 'smoke' });
    expect(r.isError).toBeFalsy();
    expect((sc(r).target as { device?: string }).device).toBe('emulator-5556');
  });

  it('exactly one emulator (plus a physical phone) > that emulator', async () => {
    env.online = ['R58M123ABC', 'emulator-5554'];
    const r = await call('qa_test_this', { projectRoot: androidApp(), mode: 'plan', goal: 'smoke' });
    expect(r.isError).toBeFalsy();
    expect((sc(r).target as { device?: string }).device).toBe('emulator-5554');
  });

  it('one Android emulator + one booted iOS simulator with platform:"android" > the emulator', async () => {
    env.online = ['emulator-5554'];
    env.sims = [SIM_A];
    const r = await call('qa_test_this', { projectRoot: androidApp(), mode: 'plan', goal: 'smoke', platform: 'android' });
    expect(r.isError).toBeFalsy();
    expect((sc(r).target as { device?: string }).device).toBe('emulator-5554');
  });
});

describe('qa_test_feature bootstrap and qa_resolve_target use the same rule', () => {
  it('qa_test_feature bootstrap with two emulators and no device > MULTIPLE_DEVICES', async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    const r = await bootstrapFeatureExecution({ server, sessions, projectRoot: androidApp(), feature: 'login', deferPrepare: true });
    expect(r.ok).toBe(false);
    const text = JSON.stringify(r);
    expect(text).toContain('MULTIPLE_DEVICES');
    expect(text).toContain('emulator-5554');
    expect(text).toContain('SWIPIUM_DEVICE');
    expect(text).not.toMatch(/avdmanager/);
  });

  it('qa_test_feature bootstrap with a device > no MULTIPLE_DEVICES', async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    const r = await bootstrapFeatureExecution({
      server,
      sessions,
      projectRoot: androidApp(),
      feature: 'login',
      device: 'emulator-5556',
      deferPrepare: true,
    });
    expect(JSON.stringify(r)).not.toContain('MULTIPLE_DEVICES');
  });

  it('qa_resolve_target with two emulators > MULTIPLE_DEVICES with candidates', async () => {
    env.online = ['emulator-5554', 'emulator-5556'];
    const r = await call('qa_resolve_target', { projectRoot: androidApp() });
    expect(sc(r).failureCode).toBe('MULTIPLE_DEVICES');
    expect((sc(r).targetPlan as { candidates?: unknown[] }).candidates).toHaveLength(2);
  });
});

describe('a second session on one Android emulator (same server) is warned', () => {
  function fakeDriver() {
    const d = {
      serial: undefined as string | undefined,
      kind: 'direct' as const,
      useDevice(s: string) {
        d.serial = s;
      },
      disableAnimations: async () => {},
      adbReverseMetro: async () => {},
      isInstalled: async () => true,
      installApp: async () => {},
      launchApp: async () => {},
      foregroundOwner: async () => 'com.example.app/.Main',
    };
    return d;
  }

  it('prepareAndroid onto an emulator another live session holds > warning in result and workarounds', async () => {
    env.online = ['emulator-5554'];
    const store = new SessionStore();
    const root = androidApp();
    const first = store.create(root);
    first.device = 'emulator-5554';
    first.driver = new DirectDriver('emulator-5554');
    const second = store.create(root);
    const res = await prepareAndroid(store, second, fakeDriver() as never, {
      serial: 'emulator-5554',
      needBoot: false,
      resolvedAppId: 'com.example.app',
    });
    expect(res.ok).toBe(true);
    const warning = `Warning: emulator emulator-5554 is also bound to session(s) ${first.id}; they will compete for the foreground app and input.`;
    expect(res.resultText).toContain(warning);
    expect(second.workarounds).toContain(warning);
  });

  it('no warning when the only other session on it has no live driver, or for the session itself', async () => {
    env.online = ['emulator-5554'];
    const store = new SessionStore();
    const root = androidApp();
    const stale = store.create(root);
    stale.device = 'emulator-5554'; // persisted, no driver
    const s = store.create(root);
    const args = { serial: 'emulator-5554', needBoot: false, resolvedAppId: 'com.example.app' };
    const once = await prepareAndroid(store, s, fakeDriver() as never, args);
    const again = await prepareAndroid(store, s, fakeDriver() as never, args);
    expect(once.resultText).not.toContain('Warning');
    expect(again.resultText).not.toContain('Warning');
    expect(s.workarounds.join(' ')).not.toContain('also bound');
  });

  it('qa_prepare_target bindOnly on an emulator another session holds > the same warning', async () => {
    env.online = ['emulator-5554'];
    // resolveDevice honors the hermetic guard; adb is mocked here, so let it see the fake emulator.
    delete process.env.SWIPIUM_DISABLE_DEVICE_DISCOVERY;
    const root = androidApp();
    const a = sc(await call('qa_start_session', { projectRoot: root })).sessionId as string;
    const b = sc(await call('qa_start_session', { projectRoot: root })).sessionId as string;
    const ra = await call('qa_prepare_target', { sessionId: a, device: 'emulator-5554', bindOnly: true });
    expect(ra.isError, JSON.stringify(sc(ra))).toBeFalsy();
    const rb = await call('qa_prepare_target', { sessionId: b, device: 'emulator-5554', bindOnly: true });
    expect(rb.isError).toBeFalsy();
    const text = (rb.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
    expect(text).toContain(`Warning: emulator emulator-5554 is also bound to session(s) ${a}`);
    expect(sessions.get(b)!.workarounds.join(' ')).toContain('also bound');
  });
});
