// qa_flow_run { prove } end to end through the MCP server: a stateful fake app (its version decides
// whether login is dead, healthy or crashes) plus fake adb / xcrun for what is read from the device.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getIndex, readEvents } from '../src/issues/store.js';
import { finishReinstalls } from '../src/proof/reset.js';
import { SessionStore, type Session } from '../src/session/store.js';
import { dump, FakeDriver, harness, structured, textOf, type NodeSpec } from './actFixFake.js';

// A controlled clock: each poll pause moves the time forward at once instead of being slept, so every
// production wait and deadline runs in full and costs nothing. Child processes keep real time.
const clock = vi.hoisted(() => ({ ahead: 0 }));
vi.mock('../src/lib/abortScope.js', async (original) => {
  const real = await original<typeof import('../src/lib/abortScope.js')>();
  return {
    ...real,
    sleepOrCancel: async (ms: number, signal?: Parameters<typeof real.sleepOrCancel>[1]) => {
      real.throwIfCancelled(signal);
      clock.ahead += Math.max(0, ms);
      await new Promise((r) => setImmediate(r));
      real.throwIfCancelled(signal);
    },
  };
});
const realNow = Date.now.bind(Date);
beforeAll(() => void vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clock.ahead));
afterAll(() => void vi.restoreAllMocks());

const APP = 'com.example.app';
type Build = 'dead' | 'healthy' | 'crash' | 'flaky' | 'other_screen';

const FLOW = `name: login works
steps:
  - assertVisible: "Sign in"
  - inputText: { into: "Password", text: "\${SWIPIUM_TEST_PASSWORD}" }
  - tap: "Log in"
  - waitForVisible: { text: "Welcome", timeoutMs: 800 }
`;
const PASSWORD = 'hunter-22-zebra';
const vars = { SWIPIUM_TEST_PASSWORD: PASSWORD };

const text = (t: string, y: number): NodeSpec => ({
  cls: 'android.widget.TextView',
  text: t,
  bounds: [40, y, 1040, y + 80],
  clickable: false,
});
const button = (t: string, y: number): NodeSpec => ({ text: t, bounds: [40, y, 1040, y + 80] });
const LOGIN = dump([
  text('Sign in', 100),
  { cls: 'android.widget.EditText', desc: 'Password', bounds: [40, 300, 1040, 380], extra: 'password="true"' },
  button('Log in', 500),
]);
const HOME = dump([text('Welcome', 100), button('Log out', 900)]);
const LAUNCHER = dump([text('Apps', 100)], 'com.android.launcher3');

let bin: string;
let savedPath: string | undefined;

/** The app and its device. Installing a build changes what adb / simctl report. */
class LoginApp extends FakeDriver {
  build: Build = 'dead';
  loggedIn = false;
  running = false;
  online = true;
  launches = 0;
  clears = 0;
  crashes = 0;
  /** Called on every UI dump. */
  onDump?: () => void;
  constructor() {
    super(LAUNCHER);
    this.reflectTyping = true;
  }
  install(build: Build, sum: string) {
    this.build = build;
    writeFileSync(join(bin, 'sum'), sum.repeat(64).slice(0, 64));
    return this;
  }
  private check() {
    if (!this.online) throw new Error("adb: device 'emulator-5554' not found");
  }
  override currentDevice() {
    return 'emulator-5554' as unknown as undefined;
  }
  override async launchApp() {
    this.check();
    this.launches++;
    this.running = true;
    this.foreground = `${APP}/.MainActivity`;
    this.xml = this.loggedIn ? HOME : LOGIN;
  }
  override async terminateApp() {
    this.check();
    this.running = false;
  }
  override async clearData() {
    this.check();
    this.clears++;
    this.loggedIn = false;
    this.running = false;
  }
  override async isRunning() {
    return this.online && this.running;
  }
  override async isInstalled() {
    this.check();
    return true;
  }
  override async dumpXml() {
    this.onDump?.();
    this.check();
    return this.xml;
  }
  /** Taps arrive as tapXY or as a short pressXY; both end here. */
  override onTap = (_x: number, y: number) => {
    this.check();
    if (this.xml.includes('Log in') && y >= 500 && y <= 580) this.login();
    else if (this.xml.includes('Log out') && y >= 900 && y <= 980) {
      this.loggedIn = false;
      this.xml = LOGIN;
    }
  };
  protected login() {
    const works = this.build === 'healthy' || (this.build === 'flaky' && this.launches % 2 === 0);
    if (works) {
      this.loggedIn = true;
      this.xml = HOME;
    } else if (this.build === 'crash') {
      this.crashes++;
      this.running = false;
      this.foreground = 'com.android.launcher3/.Launcher';
      this.xml = LAUNCHER;
    }
  }
  override async logcat() {
    if (!this.crashes) return '';
    const p = `12-01 10:00:0${this.crashes}.000  ${100 + this.crashes}  ${100 + this.crashes} E AndroidRuntime: `;
    return [
      `FATAL EXCEPTION: main`,
      `Process: ${APP}, PID: ${100 + this.crashes}`,
      'java.lang.IllegalStateException: no session',
      `\tat ${APP}.Home.load(Home.kt:9)`,
    ]
      .map((l) => p + l)
      .join('\n');
  }
}

let h: Awaited<ReturnType<typeof harness>>;
let root: string;
let app: LoginApp;
let id: string;

const script = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};

beforeAll(async () => {
  h = await harness('proof');
  savedPath = process.env.PATH;
}, 60_000);
afterAll(async () => {
  process.env.PATH = savedPath;
  await h.close();
});
beforeEach(async () => {
  bin = mkdtempSync(join(tmpdir(), 'swipium-proof-bin-'));
  root = mkdtempSync(join(tmpdir(), 'swipium-proof-root-'));
  process.env.PATH = `${bin}${delimiter}${savedPath}`;
  script(
    'adb',
    `case "$*" in
*"pm path"*) echo "package:/data/app/x/base.apk";;
*sha256sum*) echo "$(cat "${bin}/sum")  /data/app/x/base.apk";;
*dumpsys*) echo "versionCode=1 versionName=1.0 flags=[ HAS_CODE ]";;
*fingerprint*) echo "google/sdk/emu:14";;
*) exit 1;;
esac`,
  );
  app = new LoginApp();
  id = await start();
});
afterEach(() => {
  rmSync(bin, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

async function start(d: LoginApp = app): Promise<string> {
  const sid = await h.start(d, { projectRoot: root });
  h.sessions.get(sid)!.device = d.currentDevice() as unknown as string;
  return sid;
}
/** Call, approve the one consent, and wait for the job. */
async function prove(args: Record<string, unknown>, sid = id) {
  const call = { sessionId: sid, variables: vars, ...args };
  const ask = structured(await h.call('qa_flow_run', call));
  expect(ask, JSON.stringify(ask)).toMatchObject({ requiresConsent: true, action: 'flow_proof_run' });
  const started = structured(await h.call('qa_flow_run', { ...call, consentId: ask.consentId, approve: true }));
  expect(started, JSON.stringify(started)).toMatchObject({ state: 'running', proofId: expect.stringMatching(/^p_/) });
  return { ask, job: await wait(started.jobId as string, sid), proofId: started.proofId as string };
}
async function wait(jobId: string, sid = id) {
  // Not waitMs: its own pauses would move the clock under the job.
  await vi.waitFor(() => expect(h.sessions.get(sid)!.jobs.get(jobId)!.status).not.toBe('running'), { timeout: 45_000, interval: 5 });
  const s = structured(await h.call('qa_job_status', { sessionId: sid, jobId }));
  expect(s.terminal).toBe(true);
  return s as Record<string, unknown> & { state: string; result: Record<string, unknown> };
}
const report = async (sid = id) => structured(await h.call('qa_report', { sessionId: sid, format: 'json' }));
const refused = async (args: Record<string, unknown>) => {
  const res = await h.call('qa_flow_run', { sessionId: id, variables: vars, ...args });
  const s = structured(res as CallToolResult);
  expect(s.requiresConsent, JSON.stringify(s)).toBeUndefined();
  return s;
};

describe('fix check on Android', () => {
  it('dead login, then healthy login: reproduced, fixed', async () => {
    app.install('dead', 'a');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(b.job).toMatchObject({ status: 'done', state: 'reproduced', result: { runs: { passed: 0, total: 2 } } });
    expect(JSON.stringify(b.job.result.failure)).toContain('Log in'); // what was on screen instead
    expect(app.clears).toBe(2);
    expect((await report()).executiveSummary).toMatchObject({ risk: 'block' });

    app.install('healthy', 'b');
    const a = await prove({ proofId: b.proofId, prove: 'after' });
    expect(a.job).toMatchObject({ status: 'done', state: 'fixed', result: { runs: { passed: 3, total: 3 } } });
    expect(app.clears).toBe(5);
    const html = readFileSync(a.job.result.reportHtmlPath as string, 'utf8');
    expect(html).toContain('Before / After');
    expect(html).toContain('does not prove the cause');
    expect(html).toContain('Text for the pull request');

    const r = await report();
    expect(r.executiveSummary).toMatchObject({ risk: 'ship' });
    expect(r.testOutcomes).toHaveLength(1);
    expect((r.testOutcomes as Array<Record<string, unknown>>)[0]).toMatchObject({ outcome: 'pass' });
    expect((r.testOutcomes as Array<Record<string, unknown>>)[0]).not.toHaveProperty('contradicted');
    expect((r.testOutcomes as Array<Record<string, unknown>>)[0]).not.toHaveProperty('flaky');
    expect(readEvents(root)).toEqual([]); // no issueId: the ledger is untouched
    const md = await h.call('qa_report', { sessionId: id, format: 'markdown' });
    expect(textOf(md)).toContain(`Fix check ${b.proofId}: fixed`);

    // Nothing saved holds the password.
    const dirs = [join(root, '.swipium'), h.sessions.get(id)!.dir];
    for (const d of dirs)
      for (const f of readdirSync(d, { recursive: true, withFileTypes: true }))
        if (f.isFile()) expect(readFileSync(join(f.parentPath, f.name)).includes(PASSWORD), f.name).toBe(false);
  }, 60_000);

  it('dead login, rebuilt but still dead: not_fixed, and the report blocks', async () => {
    app.install('dead', 'a');
    const { proofId } = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    app.install('dead', 'b');
    expect((await prove({ proofId, prove: 'after' })).job.state).toBe('not_fixed');
    expect((await report()).executiveSummary).toMatchObject({ risk: 'block' });
  }, 60_000);

  it('passes with the same binary: passes_now', async () => {
    app.install('dead', 'a');
    const { proofId } = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    app.install('healthy', 'a');
    const a = await prove({ proofId, prove: 'after' });
    expect(a.job.state).toBe('passes_now');
    expect(a.job.result.reason).toMatch(/Same app: was it a server change\?/);
  }, 60_000);

  it('without a before run: passes_now, and an older build run later makes it fixed', async () => {
    app.install('healthy', 'b');
    const a = await prove({ flowYaml: FLOW, prove: 'after', reset: 'clear_data' });
    expect(a.job.state).toBe('passes_now');
    expect(a.job.result.nextSteps).toEqual([expect.stringMatching(/older build/)]);
    app.install('dead', 'a');
    const b = await prove({ proofId: a.proofId, prove: 'before' });
    expect(b.job.state).toBe('fixed');
    const r = await report();
    expect(r.executiveSummary).toMatchObject({ risk: 'ship' });
    expect((r.testOutcomes as Array<Record<string, unknown>>)[0]).not.toHaveProperty('contradicted');
  }, 60_000);

  it('dead login, then a crash after login: different_failure', async () => {
    app.install('dead', 'a');
    const { proofId } = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    app.install('crash', 'b');
    const a = await prove({ proofId, prove: 'after' });
    expect(a.job.state).toBe('different_failure');
    expect(a.job.result.failure).toMatchObject({ reason: expect.stringMatching(/IllegalStateException at com\.example\.app\.Home\.load/) });
    expect((await report()).executiveSummary).toMatchObject({ risk: 'block' });
  }, 60_000);

  it('a crash, then a login that does nothing: never fixed when the final check was already on the first screen', async () => {
    // "Log in" is on the login screen, so it passes when the button is dead.
    const flowYaml = FLOW.replace('{ text: "Welcome", timeoutMs: 800 }', '"Log in"');
    app.install('crash', 'a');
    const b = await prove({ flowYaml, prove: 'before', reset: 'clear_data' });
    expect(b.job.state).toBe('inconclusive');
    expect(b.job.result.reason).toMatch(/already true on the first screen/);
    expect(b.job.result.nextSteps).toEqual([expect.stringMatching(/start a new fix check with flowYaml/)]);
    app.install('dead', 'b');
    expect((await prove({ proofId: b.proofId, prove: 'after' })).job.state).toBe('inconclusive');
  }, 60_000);

  it('saves no variable value, and the next call says which variables to send', async () => {
    app.install('dead', 'a');
    const flowYaml = FLOW.replace('"Welcome"', '"Welcome ${NICK}"');
    const variables = { ...vars, NICK: 'marta-lopez' };
    const b = await prove({ flowYaml, prove: 'before', reset: 'clear_data', variables });
    expect(b.job.state).toBe('reproduced');
    const saved = readFileSync(join(root, '.swipium', 'proofs', `${b.proofId}.json`), 'utf8');
    expect(saved).not.toContain('marta-lopez');
    expect(saved).toContain('Welcome ${NICK}');
    expect((b.job.result.nextSteps as string[])[0]).toMatch(/qa_prepare_target.*NICK:"\.\.\.", SWIPIUM_TEST_PASSWORD:"\.\.\."/);
  }, 60_000);

  it('an app whose window is in front did not close, even where pidof is missing', async () => {
    app.isRunning = async () => false;
    app.install('healthy', 'a');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(b.job.state).toBe('not_reproduced');
  }, 60_000);

  it('one device runs one phase at a time, also across sessions and for two approved calls', async () => {
    app.install('dead', 'a');
    const call = { sessionId: id, variables: vars, flowYaml: FLOW, prove: 'before', reset: 'clear_data' };
    const consentIds = [];
    for (let i = 0; i < 2; i++) consentIds.push(structured(await h.call('qa_flow_run', call)).consentId);
    const both = await Promise.all(consentIds.map((consentId) => h.call('qa_flow_run', { ...call, consentId, approve: true })));
    const states = both.map((r) => structured(r));
    expect(states.filter((s) => s.state === 'running')).toHaveLength(1);
    const other = await start();
    const res = structured(await h.call('qa_flow_run', { ...call, sessionId: other }));
    expect(res).toMatchObject({ failureCode: 'INVALID_ARGUMENT', what: expect.stringMatching(/emulator-5554 in session/) });
    await wait(states.find((s) => s.jobId)!.jobId as string);
  }, 60_000);

  it('the same crash twice is reproduced, and gone means fixed without a leftover finding', async () => {
    app.install('crash', 'a');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(b.job.state).toBe('reproduced');
    app.install('healthy', 'b');
    expect((await prove({ proofId: b.proofId, prove: 'after' })).job.state).toBe('fixed');
    const r = await report();
    expect(r.findings).toEqual([]);
    expect(r.executiveSummary).toMatchObject({ risk: 'ship' });
  }, 60_000);

  it('device disconnected in the middle: inconclusive', async () => {
    app.install('dead', 'a');
    let dumps = 0;
    app.onDump = () => {
      if (++dumps > 6) app.online = false;
    };
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(b.job.state).toBe('inconclusive');
    expect((await report()).executiveSummary).not.toMatchObject({ risk: 'ship' });
  }, 60_000);

  it('persisted login with reset:"none": inconclusive, never fixed', async () => {
    app.install('dead', 'a');
    const { proofId } = await prove({ flowYaml: FLOW, prove: 'before', reset: 'none' });
    app.install('healthy', 'b');
    const a = await prove({ proofId, prove: 'after' }); // the first run logs in, so the second starts at home
    expect(a.job.state).toBe('inconclusive');
    expect(a.job.result.reason).toMatch(/expected screen.*clear_data/);
    expect(app.clears).toBe(0);
  }, 90_000);

  it('persisted login with reset:"none" and a log out in teardown completes the loop', async () => {
    app.install('dead', 'a');
    const flowYaml = `${FLOW}teardown:\n  - tap: "Log out"\n`;
    const { proofId, job } = await prove({ flowYaml, prove: 'before', reset: 'none' });
    expect(job.state).toBe('reproduced');
    app.install('healthy', 'b');
    expect((await prove({ proofId, prove: 'after' })).job.state).toBe('fixed');
    expect(app.clears).toBe(0);
  }, 60_000);

  it('server restarted between the phases: same result, once the variables are sent again', async () => {
    app.install('dead', 'a');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    // A new server process: a fresh store over the same home, and a new session for the project.
    (h.sessions as unknown as { flushAll(): void }).flushAll();
    expect(new SessionStore().get(id)?.notes.some((n) => n.proofId === b.proofId)).toBe(true);
    (h.sessions as unknown as { sessions: Map<string, Session> }).sessions.clear();
    const sid = await start(app);
    app.install('healthy', 'b');
    const miss = structured(await h.call('qa_flow_run', { sessionId: sid, proofId: b.proofId, prove: 'after' }));
    expect(miss).toMatchObject({ failureCode: 'MISSING_FIXTURE', state: 'inconclusive' });
    const a = await prove({ proofId: b.proofId, prove: 'after' }, sid);
    expect(a.job.state).toBe('fixed');
    // The before evidence was copied into this session, so the report shows both sides.
    expect(readFileSync(a.job.result.reportHtmlPath as string, 'utf8')).not.toContain('evidence not available');
  }, 60_000);

  it('a flow that passes only sometimes: flaky', async () => {
    app.install('flaky', 'a');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(b.job.state).toBe('flaky');
  }, 60_000);

  it('closes the issue it was given, only when fixed', async () => {
    const logged = structured(
      await h.call('qa_issue_log', {
        projectRoot: root,
        mode: 'log',
        title: 'Login is dead',
        summary: 'Log in does nothing',
        category: 'app_bug',
        severity: 'high',
        platform: 'android',
      }),
    );
    const issueId = getIndex(root, new Date().toISOString()).records[0]?.issueId;
    expect(issueId, JSON.stringify(logged)).toBeTruthy();
    const state = () => getIndex(root, new Date().toISOString()).records[0].state;
    expect(await refused({ flowYaml: FLOW, prove: 'before', issueId: 'ISSUE-nope' })).toMatchObject({ failureCode: 'INVALID_ARGUMENT' });
    app.install('dead', 'a');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data', issueId });
    expect(state()).toBe('open');
    app.install('healthy', 'b');
    const a = await prove({ proofId: b.proofId, prove: 'after' });
    expect(a.job.result.issue).toMatchObject({ issueId, updated: true });
    expect(readEvents(root).map((e) => e.eventType)).toEqual(expect.arrayContaining(['fixed']));
    expect(state()).not.toBe('open');
  }, 60_000);

  it('cancelling stops the phase and saves nothing', async () => {
    app.install('dead', 'a');
    const call = { sessionId: id, variables: vars, flowYaml: FLOW, prove: 'before', reset: 'clear_data' };
    const ask = structured(await h.call('qa_flow_run', call));
    const s = structured(await h.call('qa_flow_run', { ...call, consentId: ask.consentId, approve: true }));
    expect(await refused({ flowYaml: FLOW, prove: 'before' })).toMatchObject({
      failureCode: 'INVALID_ARGUMENT',
      what: expect.stringMatching(/Job/),
    });
    await h.call('qa_job_cancel', { sessionId: id, jobId: s.jobId });
    expect((await wait(s.jobId as string)).status).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 500));
    expect(existsSync(join(root, '.swipium', 'proofs'))).toBe(false);
    expect(h.sessions.get(id)!.notes).toEqual([]);
  }, 60_000);

  it('cancelling a phase that already failed does not hide the failure', async () => {
    app.install('dead', 'a');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    app.install('dead', 'b');
    const call = { sessionId: id, variables: vars, proofId: b.proofId, prove: 'after' };
    const ask = structured(await h.call('qa_flow_run', call));
    const from = app.launches;
    const job: { id?: string } = {};
    app.onDump = () => {
      if (app.launches === from + 2 && job.id) h.sessions.cancelJob(h.sessions.get(id)!, job.id);
    };
    const s = structured(await h.call('qa_flow_run', { ...call, consentId: ask.consentId, approve: true }));
    job.id = s.jobId as string;
    expect((await wait(job.id)).status).toBe('cancelled');
    app.onDump = undefined;
    const saved = () => JSON.parse(readFileSync(join(root, '.swipium', 'proofs', `${b.proofId}.json`), 'utf8'));
    await vi.waitFor(() => expect(saved().runs).toHaveLength(2));
    expect(saved().runs[1]).toMatchObject({ phase: 'after', verdict: 'failed' });
    expect(saved().after).toBeUndefined();
    // The same build passes now: intermittent, not fixed.
    app.install('healthy', 'b');
    const a = await prove({ proofId: b.proofId, prove: 'after' });
    expect(a.job.result.state).toBe('flaky');
  }, 60_000);
});

describe('refused before anything runs', () => {
  beforeEach(() => void app.install('dead', 'a'));
  afterEach(() => {
    expect(app.launches).toBe(0);
    expect(app.clears).toBe(0);
  });
  it.each([
    ['proofId without prove', { proofId: 'p_12345678' }, 'INVALID_ARGUMENT'],
    ['another flow with a proofId', { proofId: 'p_12345678', flowYaml: FLOW, prove: 'after' }, 'INVALID_ARGUMENT'],
    ['an unknown proofId', { proofId: 'p_12345678', prove: 'after' }, 'INVALID_ARGUMENT'],
    ['a traversal', { proofId: '../../x', prove: 'after' }, 'INVALID_ARGUMENT'],
    ['plan mode', { flowYaml: FLOW, prove: 'before', mode: 'plan' }, 'INVALID_ARGUMENT'],
    ['a flow for another app', { flowYaml: `appId: com.other.app\n${FLOW}`, prove: 'before', reset: 'clear_data' }, 'INVALID_ARGUMENT'],
    [
      'a flow with no starting check',
      { flowYaml: 'name: x\nsteps:\n  - tap: "a"\n  - assertVisible: "b"\n', prove: 'before' },
      'INVALID_FLOW',
    ],
    ['a missing variable', { flowYaml: FLOW, prove: 'before', variables: {} }, 'MISSING_FIXTURE'],
  ])('%s', async (_n, args, failureCode) => {
    expect(await refused(args)).toMatchObject({ ok: false, failureCode });
  });
  it('not enough budget for the whole phase', async () => {
    h.sessions.get(id)!.counters.actions = 58;
    expect(await refused({ flowYaml: FLOW, prove: 'before' })).toMatchObject({ failureCode: 'BUDGET_EXHAUSTED', state: 'inconclusive' });
  });
  it('clearing the data of a React Native debug build', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '1' } }));
    script('adb', readFileSync(join(bin, 'adb'), 'utf8').replace('HAS_CODE', 'DEBUGGABLE HAS_CODE'));
    expect(await refused({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' })).toMatchObject({ failureCode: 'BUNDLE_LOSS_REFUSED' });
  });
  it('the consent says exactly what will be deleted, and how often', async () => {
    const ask = structured(
      await h.call('qa_flow_run', { sessionId: id, variables: vars, flowYaml: FLOW, prove: 'after', reset: 'clear_data' }),
    );
    expect(ask).toMatchObject({ requiresConsent: true, risk: 'high' });
    expect(ask.exactCommand).toContain(`adb -s emulator-5554 shell pm clear ${APP} (3x`);
    expect(JSON.stringify(ask)).not.toContain(PASSWORD);
  });
});

/** The same app on a simulator. simctl keeps the installed .app and the app's data in `sim`. */
class IosLoginApp extends LoginApp {
  override readonly kind = 'wda' as unknown as 'direct';
  private get dataFile() {
    return join(bin, 'sim', 'logged-in');
  }
  override currentDevice() {
    return 'UDID-1' as unknown as undefined;
  }
  override async launchApp() {
    if (!existsSync(join(bin, 'sim', 'Login.app'))) throw new Error('not installed');
    this.loggedIn = existsSync(this.dataFile);
    await super.launchApp();
  }
  protected override login() {
    super.login();
    if (this.loggedIn) writeFileSync(this.dataFile, '1');
  }
  override async clearData() {
    throw new Error('WDA cannot clear data');
  }
  override async logcat() {
    return '';
  }
  override install(build: Build, body: string) {
    this.build = build;
    const at = join(bin, 'sim', 'Login.app');
    rmSync(at, { recursive: true, force: true });
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'Info.plist'), APP);
    writeFileSync(join(at, 'Login'), body);
    return this;
  }
}

describe('fix check on iOS', () => {
  let ios: IosLoginApp;
  beforeEach(async () => {
    const sim = join(bin, 'sim');
    mkdirSync(sim);
    script(
      'xcrun',
      `echo "$*" >> "${bin}/calls"
case "$2" in
get_app_container) [ -d "${sim}/Login.app" ] && echo "${sim}/Login.app" || exit 1;;
uninstall) [ -f "${bin}/slow" ] && sleep 1; rm -rf "${sim}/Login.app" "${sim}/logged-in";;
install) [ -f "${bin}/broken" ] && exit 1; cp -R "$4" "${sim}/Login.app";;
list) echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-18-0":[{"udid":"UDID-1","name":"iPhone 16","state":"Booted","isAvailable":true}]}}';;
*) exit 0;;
esac`,
    );
    script('plutil', `case "$*" in *CFBundleIdentifier*) echo ${APP};; *) echo 1.0;; esac`);
    ios = new IosLoginApp();
    id = await start(ios);
  });
  const calls = () => (existsSync(join(bin, 'calls')) ? readFileSync(join(bin, 'calls'), 'utf8') : '');

  it('dead > healthy is fixed, dead > rebuilt dead is not_fixed, same .app is passes_now', async () => {
    ios.install('dead', 'one');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(b.job.state).toBe('reproduced');
    expect(calls().match(/simctl uninstall/g)).toHaveLength(2);
    ios.install('dead', 'two');
    expect((await prove({ proofId: b.proofId, prove: 'after' })).job.state).toBe('not_fixed');
    ios.install('healthy', 'three');
    expect((await prove({ proofId: b.proofId, prove: 'after' })).job.state).toBe('fixed');

    ios.install('dead', 'four');
    const c = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    ios.install('healthy', 'four');
    expect((await prove({ proofId: c.proofId, prove: 'after' })).job.state).toBe('passes_now');
    // The private copies are gone.
    expect(readdirSync(h.sessions.get(id)!.dir).filter((n) => n.startsWith('fix-check-app'))).toEqual([]);
  }, 120_000);

  it('a cancel in the middle of the reinstall still puts the app back', async () => {
    ios.install('dead', 'one');
    writeFileSync(join(bin, 'slow'), '');
    const call = { sessionId: id, variables: vars, flowYaml: FLOW, prove: 'before', reset: 'clear_data' };
    const ask = structured(await h.call('qa_flow_run', call));
    const s = structured(await h.call('qa_flow_run', { ...call, consentId: ask.consentId, approve: true }));
    await expect.poll(() => /simctl uninstall/.test(calls()), { timeout: 10_000 }).toBe(true);
    await h.call('qa_job_cancel', { sessionId: id, jobId: s.jobId });
    await expect.poll(() => /simctl install/.test(calls()), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => existsSync(join(bin, 'sim', 'Login.app', 'Login')), { timeout: 10_000 }).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls().match(/simctl uninstall/g)).toHaveLength(1);
  }, 60_000);

  it('a server that shuts down in the middle of the reinstall waits for the app to be back', async () => {
    ios.install('dead', 'one');
    writeFileSync(join(bin, 'slow'), '');
    const call = { sessionId: id, variables: vars, flowYaml: FLOW, prove: 'before', reset: 'clear_data' };
    const ask = structured(await h.call('qa_flow_run', call));
    const s = structured(await h.call('qa_flow_run', { ...call, consentId: ask.consentId, approve: true }));
    await expect.poll(() => /simctl uninstall/.test(calls()), { timeout: 10_000 }).toBe(true);
    h.sessions.cancelJob(h.sessions.get(id)!, s.jobId as string); // what the shutdown does first
    await finishReinstalls();
    expect(existsSync(join(bin, 'sim', 'Login.app', 'Login'))).toBe(true);
    expect(calls()).toMatch(/simctl install/);
  }, 60_000);

  it('a reinstall that fails is inconclusive and says where the .app copy is', async () => {
    ios.install('dead', 'one');
    writeFileSync(join(bin, 'broken'), '');
    const b = await prove({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(b.job.state).toBe('inconclusive');
    const kept = /kept at (\S+\.app)/.exec((b.job.result.warnings as string[]).join('\n'))?.[1];
    expect(kept && existsSync(join(kept, 'Login'))).toBe(true);
  }, 60_000);

  it('after a killed server left the app uninstalled, the refusal names the copy to install', async () => {
    const copy = join(root, 'Login.app');
    mkdirSync(copy);
    rmSync(join(bin, 'sim', 'Login.app'), { recursive: true, force: true });
    h.sessions.addEnvChange(h.sessions.get(id)!, `clear_data ${APP} by reinstall (fix check; .app copy: ${copy})`);
    const res = await refused({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' });
    expect(JSON.stringify(res.nextSteps)).toContain(copy);
  });

  it('refuses to clear data when the installed .app cannot be found, before uninstalling', async () => {
    rmSync(join(bin, 'sim', 'Login.app'), { recursive: true, force: true });
    expect(await refused({ flowYaml: FLOW, prove: 'before', reset: 'clear_data' })).toMatchObject({ failureCode: 'UNSAFE_ACTION_REFUSED' });
    expect(calls()).not.toContain('uninstall');
  });
});
