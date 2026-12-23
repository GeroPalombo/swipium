// What qa_test_this says about the seeded login app, end to end: smoke, first run, exploration,
// report and release gate are the real ones; only the install step and the device are fake. A dead
// login button and an endless spinner used to end as SHIP here.

import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ID, EMAIL, onFakeTime, PASSWORD, SeededApp, type SeededOptions } from './helpers/seededApp.js';

const fakeHome = mkdtempSync(join(tmpdir(), 'swipium-seeded-home-'));
process.env.HOME = fakeHome;
process.env.SWIPIUM_DISABLE_DEVICE_DISCOVERY = '1';

let app: SeededApp;
vi.mock('../src/services/prepareAndroid.js', () => ({
  prepareAndroid: vi.fn(async (_s: unknown, session: { driver?: unknown; device?: string; appId?: string }) => {
    session.driver = app;
    session.device = 'emulator-5554';
    session.appId = APP_ID;
    return { ok: true, resultText: 'launched' };
  }),
}));

const { SessionStore } = await import('../src/session/store.js');
const { runExecutePipeline } = await import('../src/orchestration/testThis/pipeline.js');
const { resolveGoalFlags } = await import('../src/orchestration/goal.js');
const { reportPolicyVerdicts, toJUnit, toGithubSummary, toSarif, toMarkdown } = await import('../src/report/export.js');
const { applyPolicy, loadPolicy } = await import('../src/report/policy.js');
type ReportData = import('../src/report/export.js').ReportData;
type ExecuteArgs = import('../src/orchestration/testThis/types.js').ExecuteArgs;
type TestNote = import('../src/session/store.js').TestNote;
type TestGoal = import('../src/orchestration/goal.js').TestGoal;

const roots: string[] = [];
afterAll(() => {
  for (const r of [fakeHome, ...roots]) rmSync(r, { recursive: true, force: true });
});

interface RunOptions {
  creds?: boolean;
  likelyAuth?: boolean;
  policy?: Record<string, unknown>;
  /** Notes an earlier run of the session left. */
  notes?: TestNote[];
  /** A password was typed with qa_act before this run. */
  typedByAgent?: boolean;
}

async function run(
  goal: TestGoal,
  seeded: SeededOptions,
  { creds = true, likelyAuth = true, policy, notes = [], typedByAgent }: RunOptions = {},
) {
  app = new SeededApp(seeded);
  const root = mkdtempSync(join(tmpdir(), 'swipium-seeded-'));
  roots.push(root);
  if (policy) {
    mkdirSync(join(root, '.swipium'), { recursive: true });
    writeFileSync(join(root, '.swipium', 'policy.json'), JSON.stringify(policy));
  }
  const sessions = new SessionStore();
  const session = sessions.create(root);
  if (creds) {
    session.inputValues.set('SWIPIUM_TEST_EMAIL', EMAIL);
    session.inputValues.set('SWIPIUM_TEST_PASSWORD', PASSWORD);
    session.secrets.add(PASSWORD);
    session.inputs.push(
      { varName: 'SWIPIUM_TEST_EMAIL', secret: false, source: 'env', at: 0 } as never,
      { varName: 'SWIPIUM_TEST_PASSWORD', secret: true, source: 'env', at: 0 } as never,
    );
  }
  session.notes.push(...notes);
  if (typedByAgent) sessions.markAuth(session, { loginPerformed: true, loginPerformedAt: 1 });
  const flags = resolveGoalFlags(goal);
  const job = sessions.createJob(session, 'test_this:execute');
  const args = {
    mode: 'execute',
    scan: { framework: 'native-android', likelyAuth, metroNeed: 'no', appId: APP_ID },
    art: { best: { path: join(root, 'app.apk'), type: 'apk', appId: APP_ID }, candidates: [] },
    target: {
      selected: 'android-emulator',
      device: 'emulator-5554',
      willBoot: false,
      reason: 'test',
      alternatives: [],
      preconditions: [],
    },
    isAndroid: true,
    isIosReal: false,
    isAab: false,
    needBuild: false,
    effectiveApk: join(root, 'app.apk'),
    goal,
    releaseGate: flags.releaseGate,
    requiredOutputs: flags.requiredOutputs,
    artifactChoice: null,
    targetChoice: null,
    generateSuite: flags.generateSuite,
    explore: flags.explore,
    stopOnNeedsInput: flags.stopOnNeedsInput,
    workaroundLog: () => [],
  } as unknown as ExecuteArgs;
  const { elapsedMs } = await onFakeTime(() => runExecutePipeline(sessions, session, job, args));
  const result = session.jobs.get(job.jobId)!.result as Record<string, unknown>;
  const rec = sessions.findArtifact(String(result.reportUri))!.rec;
  const raw = readFileSync(rec.path, 'utf8');
  const report = JSON.parse(raw) as ReportData & { scope?: { text: string } };
  const gate = applyPolicy(reportPolicyVerdicts(report), loadPolicy(root));
  const texts = () => session.artifacts.filter((a) => a.mime !== 'image/png').map((a) => ({ a, body: readFileSync(a.path, 'utf8') }));
  const outcome = (workflow: string) => report.testOutcomes.filter((o) => o.workflow === workflow && !o.superseded).at(-1);
  return { app, session, sessions, result, report, raw, gate, elapsedMs, outcome, texts, risk: report.executiveSummary.risk };
}

const GOALS = ['smoke', 'test_login', 'release_gate'] as const;

describe('healthy app: an honest run keeps its verdict', () => {
  const cases: Array<[string, SeededOptions]> = [
    ['home "Inbox"', { home: 'inbox' }],
    ['home "Welcome back"', { home: 'welcome' }],
    ['a 6 s login, form still up', { loginMs: 6000 }],
    ['a form in a web page that is blank for 6 s', { webForm: true, loginMs: 6000 }],
    ['a 6 s login behind a loading page', { loginMs: 6000, waitOn: 'page' }],
    ['email first, then password', { twoStep: true }],
    ['fields without ids', { noIds: true }],
    ['a keyboard that eats the first tap', { keyboardEatsTap: true }],
    ['five onboarding pages after the login', { onboardingPages: 5 }],
  ];
  for (const [name, o] of cases) {
    it.each(GOALS)(`${name}: %s`, async (goal) => {
      const r = await run(goal, o);
      expect(r.gate, r.gate.reason).toMatchObject({ block: false });
      // release_gate also explores, and says so when it skipped "Log out": its headline can be CAUTION.
      if (goal !== 'release_gate') expect(r.risk, r.report.executiveSummary.reasons.join('; ')).toBe('ship');
      expect(r.outcome('login')?.outcome).toBe('pass');
      expect(r.outcome('first_run')?.outcome).toBe('pass');
      expect(r.app.submissions.filter((s) => s.kind === 'login')).toHaveLength(1);
      expect(r.app.submissions.at(-1)).toMatchObject({ email: EMAIL, password: PASSWORD });
    });
  }

  it.each(GOALS)('already logged in: %s passes the gate and claims no login', async (goal) => {
    const r = await run(goal, { start: 'home' });
    expect(r.gate.block).toBe(false);
    expect(r.outcome('first_run')?.outcome).toBe('pass');
    expect(r.outcome('login')?.outcome).not.toBe('pass');
    if (goal === 'smoke') expect(r.risk).toBe('ship');
  });

  it.each(GOALS)('no credentials: %s is CAUTION and the gate passes', async (goal) => {
    const r = await run(goal, {}, { creds: false });
    expect(r.risk).toBe('caution');
    expect(r.gate.block, r.gate.reason).toBe(false);
    expect(r.outcome('first_run')).toMatchObject({ outcome: 'blocked', category: 'missing_test_data' });
    expect(r.app.submissions).toEqual([]);
  });
});

describe('broken login: never SHIP, and the gate fails', () => {
  const cases: Array<[string, SeededOptions]> = [
    ['dead button', { login: 'dead' }],
    ['dead button, fields without ids', { login: 'dead', noIds: true }],
    ['endless spinner over the form', { login: 'spinner' }],
    ['endless full-screen spinner', { login: 'spinner_page' }],
    ['server error on the form', { login: 'network_error' }],
    ['error dialog that mentions the profile', { failDialog: { text: 'Could not load your profile' } }],
    ['button greyed out for good', { greyed: {} }],
    ['two-step login with a dead email step', { twoStep: true, deadStep: 'email' }],
    ['two-step login with a dead password step', { twoStep: true, deadStep: 'password' }],
  ];
  for (const [name, o] of cases) {
    it.each(GOALS)(`${name}: %s`, async (goal) => {
      const r = await run(goal, o);
      expect(r.risk).toBe('caution');
      expect(r.gate.block).toBe(true);
      expect(r.gate.blocked).toContain('login: REQUIRED_FLOW_NOT_PASSED');
      expect(r.outcome('login')).toMatchObject({ outcome: 'blocked', required: true, origin: 'first_run' });
      expect(r.outcome('first_run')).toMatchObject({ outcome: 'blocked', required: true });
    });
  }

  it('a later run that never submitted a login does not clear the dead one', async () => {
    const dead: TestNote = { at: 1, workflow: 'login', outcome: 'blocked', required: true, origin: 'first_run' };
    const again = await run('test_login', { start: 'home' }, { notes: [dead] });
    expect(again.gate.blocked).toContain('login: REQUIRED_FLOW_NOT_PASSED');
    const fixed = await run('test_login', {}, { notes: [dead] });
    expect(fixed.gate.block).toBe(false);
  });

  it('submits the credentials once and gives the login 20 s', async () => {
    const r = await run('smoke', { login: 'dead' });
    expect(r.app.submissions).toHaveLength(1);
    expect(r.app.typed.map((t) => t.text)).toEqual([EMAIL, PASSWORD]);
    expect(r.elapsedMs).toBeGreaterThan(20_000);
    expect(r.elapsedMs).toBeLessThan(60_000);
  });

  it('a login that crashes the app is a BLOCK, not a reached home', async () => {
    const r = await run('smoke', { login: 'crash' });
    expect(r.risk).toBe('block');
    expect(r.gate.block).toBe(true);
    expect(r.outcome('login')?.outcome).toBe('blocked');
  });

  it('a dead onboarding button is blocked and required too', async () => {
    const r = await run('smoke', { start: 'onboarding', onboardingDead: true });
    expect(r.risk).toBe('caution');
    expect(r.gate.blocked).toEqual(['first_run: REQUIRED_FLOW_NOT_PASSED']);
  });
});

describe('a submitted login nobody could confirm: CAUTION, the gate fails, and the app is not blamed', () => {
  it.each(GOALS)('the screen never goes idle after the submit: %s', async (goal) => {
    for (const login of ['ok', 'spinner_page'] as const) {
      const r = await run(goal, { login, unreadable: {} });
      expect(r.risk).toBe('caution');
      expect(r.gate.blocked).toContain('login: REQUIRED_FLOW_NOT_PASSED');
      const note = r.outcome('login') as TestNote;
      expect(note).toMatchObject({ outcome: 'blocked', required: true, category: 'mcp_limitation' });
      expect(note.reason).toMatch(/could not read the screen after submitting/);
      expect(note.recommendedSetup).toMatch(/SWIPIUM_ANDROID_DUMPER=agent/);
      expect(r.app.submissions.filter((s) => s.kind === 'login')).toHaveLength(1);
      expect(r.elapsedMs).toBeLessThan(150_000);
    }
  });

  it.each(GOALS)('a slow device that reads the home in the end passes: %s', async (goal) => {
    const r = await run(goal, { unreadable: { ms: 17_000 } });
    expect(r.outcome('login')?.outcome).toBe('pass');
    expect(r.gate.block, r.gate.reason).toBe(false);
  });

  it.each([
    ['the web page of the form goes blank', { webForm: true, login: 'dead' }],
    ['the tap on the button gets no answer', { submitTapFails: true }],
    ['a message whose only button does nothing', { failDialog: { text: 'Hmm, that is odd.' }, dialogStuck: true }],
  ] as Array<[string, SeededOptions]>)('%s', async (_n, o) => {
    const r = await run('smoke', o);
    expect(r.risk).toBe('caution');
    expect(r.gate.blocked).toContain('login: REQUIRED_FLOW_NOT_PASSED');
  });

  // Every place the run can break once the button was pressed: none may turn into a pass.
  it.each([
    ['the timeline can not be written', 'addStep'],
    ['the evidence can not be saved', 'saveArtifact'],
    ['the result can not be written', 'addNote'],
  ] as const)('the first run breaks: %s', async (_n, method) => {
    for (const name of ['Error', 'AbortError']) {
      for (const goal of ['smoke', 'test_login'] as const) {
        const real = SessionStore.prototype[method] as (...a: unknown[]) => unknown;
        let failed = 0;
        const spy = vi.spyOn(SessionStore.prototype, method as never).mockImplementation(function (this: unknown, ...a: unknown[]) {
          const inFirstRun = method !== 'addNote' || (a[1] as TestNote).origin === 'first_run';
          if (app.submissions.length && inFirstRun && failed < 2) {
            failed++;
            throw Object.assign(new Error('disk or device went away'), { name });
          }
          return real.apply(this, a);
        } as never);
        try {
          const r = await run(goal, { login: 'dead' });
          expect(failed).toBeGreaterThan(0);
          expect(r.risk).not.toBe('ship');
          expect(r.gate.block, `${method} ${name} ${goal}`).toBe(true);
        } finally {
          spy.mockRestore();
        }
      }
    }
  });
});

it('a login typed with qa_act is named as not judged, never as tested', async () => {
  const claim: TestNote = { at: 1, workflow: 'login', outcome: 'pass', source: 'qa_note', origin: 'agent' };
  const r = await run('smoke', { start: 'home' }, { typedByAgent: true, notes: [claim] });
  expect(r.report.scope?.text).toMatch(/^Tested: launch and first run\. Not judged: login /);
  expect(r.report.authState).toMatch(/^login_not_checked/);
  expect(r.outcome('first_run')?.outcome).toBe('pass');
  const passed = await run('smoke', {}, { typedByAgent: true });
  expect(passed.report.scope?.text).toBe('Tested: launch and login. Not covered: the rest of the app.');
  expect(passed.report.authState).toBe('login_performed');
});

describe('onboarding length', () => {
  it.each([
    ['25 pages', { onboardingPages: 25 }],
    ['pages that differ only in a long sentence', { onboardingPages: 8, longTips: true }],
  ] as Array<[string, SeededOptions]>)('%s after the login pass the gate', async (_n, o) => {
    const r = await run('smoke', o);
    expect(r.outcome('first_run')?.outcome, r.outcome('first_run')?.reason).toBe('pass');
    expect(r.gate.block).toBe(false);
  });
  it.each([2, 3, 7])('a carousel of %i pages that goes round is stopped, and the gate fails', async (carousel) => {
    const r = await run('smoke', { start: 'onboarding', carousel });
    expect(r.outcome('first_run')).toMatchObject({ outcome: 'blocked', required: true });
    expect(r.outcome('first_run')?.reason).toMatch(/the same screens keep coming back/);
    expect(r.session.steps!.filter((s) => s.source === 'first_run').length).toBeLessThan(carousel + 5);
    expect(r.gate.block).toBe(true);
  });
});

it('a stuck login says that the credentials may have been rejected', async () => {
  const r = await run('test_login', { login: 'dead' });
  expect(r.outcome('login')?.reason).toMatch(/may have rejected the test credentials/);
  expect(toJUnit(r.report, r.gate)).toMatch(/<failure message="[^"]*may have rejected the test credentials/);
});

describe('things a tester has to sort out: CAUTION, the gate passes', () => {
  it.each([
    ['OTP', { login: 'otp' }],
    ['rejected credentials', { login: 'reject' }],
    ['credentials rejected in a dialog', { login: 'reject_dialog' }],
  ] as Array<[string, SeededOptions]>)('%s', async (_name, o) => {
    for (const goal of GOALS) {
      const r = await run(goal, o);
      expect(r.risk).toBe('caution');
      expect(r.gate.block, r.gate.reason).toBe(false);
      expect(r.outcome('login')?.outcome).toBe('blocked');
      expect(r.outcome('login')?.required).toBeFalsy();
      expect(r.app.submissions.filter((s) => s.kind === 'login')).toHaveLength(1);
    }
  });
});

it('a sign-up Swipium refused to fill in is not a SHIP', async () => {
  const r = await run('smoke', { start: 'signup' }, { creds: false });
  expect(r.outcome('first_run')).toMatchObject({ outcome: 'skipped', category: 'destructive_refused' });
  expect(r.risk).toBe('caution');
  expect(r.gate.block).toBe(false);
});

describe('crashes', () => {
  it.each(GOALS)('crash at launch: %s is BLOCK', async (goal) => {
    const r = await run(goal, { crashAtLaunch: true });
    expect(r.risk).toBe('block');
    expect(r.gate.block).toBe(true);
  });

  it('crash on the second screen: smoke and test_login SHIP and say what was not tested; release_gate finds it', async () => {
    for (const goal of ['smoke', 'test_login'] as const) {
      const r = await run(goal, { crashOnDetails: true });
      expect(r.risk).toBe('ship');
      expect(r.report.scope?.text).toBe('Tested: launch and login. Not covered: the rest of the app.');
    }
    const gate = await run('release_gate', { crashOnDetails: true });
    expect(gate.risk).toBe('block');
    expect(gate.gate.block).toBe(true);
  });
});

describe('policy', () => {
  it('warnOn required_flow_not_passed turns the gate back to a warning', async () => {
    const r = await run('release_gate', { login: 'dead' }, { policy: { blockOn: ['native_crash'], warnOn: ['required_flow_not_passed'] } });
    expect(r.gate.block).toBe(false);
    expect(r.gate.warned).toContain('login: REQUIRED_FLOW_NOT_PASSED');
    const xml = toJUnit(r.report, r.gate);
    expect(xml).toMatch(/failures="0"/);
    expect(xml).toMatch(/policy warned \(release gate not blocked\): REQUIRED_FLOW_NOT_PASSED/);
  });
  it.each([
    ['failed_required_flow in blockOn wins over warnOn', { blockOn: ['failed_required_flow'], warnOn: ['required_flow_not_passed'] }],
    ['an empty blockOn blocks everything', { blockOn: [], warnOn: ['required_flow_not_passed'] }],
    ['a policy that does not mention the code blocks', { blockOn: ['native_crash'], warnOn: ['visual_diff'] }],
  ])('%s', async (_name, policy) => {
    expect((await run('smoke', { login: 'dead' }, { policy })).gate.block).toBe(true);
  });
});

describe('evidence and exports of a dead login', () => {
  it('JUnit, job summary, SARIF, Markdown, HTML and the agent summary agree', async () => {
    const r = await run('test_login', { login: 'dead' });
    const xml = toJUnit(r.report, r.gate);
    expect(xml).toMatch(/<testcase name="login"[^]*?<failure message="[^"]*" type="REQUIRED_FLOW_NOT_PASSED">/);
    expect(xml).not.toMatch(/<skipped message="blocked: [^"]*login/);
    const gh = toGithubSummary(r.report, r.gate);
    expect(gh).toMatch(/### Failures[^]*\*\*login\*\*[^]*REQUIRED_FLOW_NOT_PASSED/);
    expect(gh).toMatch(/Tested: launch/);
    expect(JSON.parse(toSarif(r.report, r.gate)).runs[0].properties.releaseGateVerdict).toBe('block');
    expect(toMarkdown(r.report)).toMatch(/Tested: launch\. Tried, did not pass: login\. Not covered: the rest of the app\./);
    const html = readFileSync(String(r.result.reportHtmlPath), 'utf8');
    expect(html).toMatch(/REQUIRED_FLOW_NOT_PASSED/);
    expect(html).toMatch(/Tried, did not pass: login/);
    expect(String(r.result.reportHead)).toMatch(/REQUIRED_FLOW_NOT_PASSED/);
    expect(String(r.result.reportHead)).toMatch(/Tried, did not pass: login/);
  });

  it('withholds the pixels of a secure screen and attaches the redacted tree with the reason', async () => {
    const r = await run('smoke', { login: 'dead' });
    const login = r.outcome('login') as { evidence?: string[]; checkpointSkipped?: string };
    expect(r.app.secureShots).toBe(0);
    expect(login.checkpointSkipped).toMatch(/secure field/);
    expect(login.evidence?.some((u) => /\/dump\//.test(u))).toBe(true);
    const uri = login.evidence!.find((u) => /\/dump\//.test(u))!;
    const xml = readFileSync(r.sessions.findArtifact(uri)!.rec.path, 'utf8');
    expect(xml).toMatch(/EditText/);
    expect(xml).not.toContain(EMAIL);
    expect(xml).not.toContain(PASSWORD);
  });

  it('never writes the credentials into notes, steps or the job result', async () => {
    for (const o of [{ login: 'dead', noIds: true }, { login: 'reject' }, { home: 'inbox' }] as SeededOptions[]) {
      const r = await run('smoke', o);
      const said = JSON.stringify([r.session.notes, r.session.steps, r.report.testOutcomes, r.report.steps, r.result]);
      expect(said).not.toContain(PASSWORD);
      expect(said).not.toContain(EMAIL);
      for (const { body } of r.texts()) expect(body).not.toContain(PASSWORD);
    }
  });
});
