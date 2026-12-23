// What runFirstRun records, one level below seededLoginVerdict.test.ts: one result at the end, one
// login result per submitted login, retries where the last attempt counts, cancellation, sign-up,
// screens that wait for data, and the screen classification behind it.

import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ID, EMAIL, onFakeTime, PASSWORD, SeededApp, type SeededOptions } from './helpers/seededApp.js';
import type { NodeSpec } from './actFixFake.js';

const fakeHome = mkdtempSync(join(tmpdir(), 'swipium-fr-outcomes-home-'));
process.env.HOME = fakeHome;
process.env.SWIPIUM_DISABLE_DEVICE_DISCOVERY = '1';

const { SessionStore } = await import('../src/session/store.js');
const { runFirstRun } = await import('../src/firstRun/firstRunRunner.js');
const { classifyCurrentScreen, isAdvanceControl } = await import('../src/firstRun/classifyScreen.js');
const { planOnboardingStep } = await import('../src/firstRun/onboardingStateMachine.js');
const { parseSnapshot } = await import('../src/snapshot/parse.js');
const { dump } = await import('./actFixFake.js');
const { latestAttempts, isGateFailure } = await import('../src/report/export.js');
const { reportScope } = await import('../src/report/scope.js');
const { runMobileAudit } = await import('../src/mobileAudit/runner.js');
type FirstRunOptions = import('../src/firstRun/firstRunRunner.js').FirstRunOptions;
type TestNote = import('../src/session/store.js').TestNote;

const roots: string[] = [fakeHome];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function setup(o: SeededOptions, creds = true) {
  const app = new SeededApp(o);
  const root = mkdtempSync(join(tmpdir(), 'swipium-fr-outcomes-'));
  roots.push(root);
  const sessions = new SessionStore();
  const session = sessions.create(root);
  session.appId = APP_ID;
  session.driver = app;
  if (creds) {
    session.inputValues.set('SWIPIUM_TEST_EMAIL', EMAIL);
    session.inputValues.set('SWIPIUM_TEST_PASSWORD', PASSWORD);
    session.secrets.add(PASSWORD);
  }
  return { app, sessions, session, root };
}
type Ctx = ReturnType<typeof setup>;
const go = (c: Ctx, opts: Partial<FirstRunOptions> = {}, signal?: AbortSignal) =>
  onFakeTime(() => runFirstRun(c.sessions, c.session, c.app, { mode: 'until_home', ...opts }, { signal }));
const results = (c: Ctx, workflow: string) => c.session.notes.filter((n) => n.workflow === workflow);
const counting = (c: Ctx, workflow: string): TestNote | undefined =>
  latestAttempts(c.session.notes as never[]).find((n: TestNote) => n.workflow === workflow);

const text = (t: string, y = 100): NodeSpec => ({
  cls: 'android.widget.TextView',
  text: t,
  bounds: [40, y, 1040, y + 60],
  clickable: false,
});
const button = (t: string, y = 800): NodeSpec => ({ text: t, bounds: [40, y, 1040, y + 80] });
const field = (t: string, y = 300, extra = ''): NodeSpec => ({
  cls: 'android.widget.EditText',
  text: t,
  bounds: [40, y, 1040, y + 80],
  extra,
});
const classify = (...nodes: NodeSpec[]) =>
  classifyCurrentScreen({ elements: parseSnapshot(dump(nodes)).elements, foreground: `${APP_ID}/.MainActivity` }).purpose;

describe('one result, at the end', () => {
  it('records the steps on the timeline and a single first_run note', async () => {
    const c = setup({ onboardingPages: 3 });
    const { value: r } = await go(c);
    expect(r.state).toBe('completed');
    expect(results(c, 'first_run')).toHaveLength(1);
    expect(results(c, 'login')).toHaveLength(1);
    const steps = c.session.steps!.filter((s) => s.source === 'first_run');
    expect(steps).toHaveLength(6); // email, password, submit, three "Next"
    expect(results(c, 'first_run')[0].stepRange).toEqual([steps[0].i, steps.at(-1)!.i]);
  });

  it('time and step caps are blocked and required; a run that arrives on its last step passes', async () => {
    const c = setup({ onboardingPages: 5 });
    const { value: capped } = await go(c, { maxSteps: 3 });
    expect(capped).toMatchObject({ state: 'blocked', stoppedReason: 'step budget reached (3)' });
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'blocked', required: true });
    const last = setup({ onboardingPages: 2 });
    expect((await go(last, { maxSteps: 3 })).value.state).toBe('completed');
    const timed = setup({ onboardingPages: 50 });
    await go(timed, { maxDurationMs: 8000, maxSteps: 100 });
    expect(counting(timed, 'first_run')).toMatchObject({ outcome: 'blocked', required: true });
    expect(counting(timed, 'first_run')!.reason).toMatch(/time budget reached/);
  });

  it('the session budget is the caller limit: blocked, not required', async () => {
    const c = setup({ onboardingPages: 9 });
    c.session.budget.maxActions = 4;
    await go(c);
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'blocked', required: false });
  });

  it('one_step leaves no first_run result, but a submitted login is judged', async () => {
    const nav = setup({ start: 'onboarding', onboardingPages: 3 });
    expect((await go(nav, { mode: 'one_step' })).value.state).toBe('ready');
    expect(nav.session.notes).toEqual([]);
    const ok = setup({});
    expect((await go(ok, { mode: 'one_step' })).value.loginOutcome).toMatchObject({ outcome: 'pass' });
    expect(ok.session.notes.map((n) => n.workflow)).toEqual(['login']);
    const dead = setup({ login: 'dead' });
    const { value } = await go(dead, { mode: 'one_step' });
    expect(value.loginOutcome).toMatchObject({ outcome: 'blocked', required: true });
    expect(dead.session.notes.map((n) => n.workflow)).toEqual(['login']);
    const half = setup({ twoStep: true });
    await go(half, { mode: 'one_step' });
    expect(half.session.notes).toEqual([]); // the password is still to come
  });

  it.each([1500, 9000])('cancelled after %i ms: no note, and it stops at once', async (ms) => {
    const c = setup({ login: 'dead' });
    const ctl = new AbortController();
    const { value, elapsedMs } = await onFakeTime(() => {
      setTimeout(() => ctl.abort(), ms);
      return runFirstRun(c.sessions, c.session, c.app, { mode: 'until_home' }, { signal: ctl.signal });
    });
    expect(value.stoppedReason).toBe('cancelled');
    expect(value.loginOutcome).toBeUndefined();
    expect(c.session.notes).toEqual([]);
    expect(elapsedMs).toBeLessThan(ms + 1500);
  });

  it('a device error after the submit is not a pass', async () => {
    const c = setup({ login: 'dead' });
    const real = c.sessions.addStep.bind(c.sessions);
    c.sessions.addStep = ((s: never, step: never) => {
      if ((step as { target?: string }).target?.startsWith('submit')) throw new Error('adb went away');
      return real(s, step);
    }) as never;
    await expect(go(c)).rejects.toThrow('adb went away');
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'blocked', required: true });
  });
});

describe('submitting credentials', () => {
  it('clears what the field held first', async () => {
    const c = setup({ prefill: { email: 'old@example.com', password: 'old' } });
    await go(c);
    expect(c.app.submissions).toMatchObject([{ email: EMAIL, password: PASSWORD }]);
    expect(counting(c, 'login')!.outcome).toBe('pass');
  });

  it('a permanently disabled login button is a dead login', async () => {
    const c = setup({ login: 'dead', disabled: 'Log in' });
    await go(c);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'blocked', required: true });
  });

  it('a form that submits itself still gets a login result', async () => {
    const c = setup({ autoSubmit: true });
    await go(c);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'pass' });
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'pass' });
  });

  it.each([
    ['a "Save Password?" alert over a slow login', { savePrompt: true, loginMs: 6000 }],
    ['a 4 s splash without a spinner', { splashMs: 4000 }],
  ] as Array<[string, SeededOptions]>)('%s does not turn a healthy app red', async (_n, o) => {
    const c = setup(o);
    await go(c);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'pass' });
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'pass' });
    expect(c.app.submissions).toHaveLength(1);
  });
  it('"Save Password?" over a dead login still ends as a dead login', async () => {
    const c = setup({ savePrompt: true, login: 'dead' });
    await go(c);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'blocked', required: true });
  });
  it.each(['until_home', 'one_step'] as const)(
    'a login that moves to a browser tab is neither a pass nor a dead login (%s)',
    async (mode) => {
      const c = setup({ ssoTab: true });
      await go(c, { mode });
      expect(c.app.typed).toHaveLength(2); // nothing typed into the browser page
      expect(counting(c, 'login')).toMatchObject({ outcome: 'blocked', required: false });
      expect(c.session.findings).toEqual([]);
    },
  );

  it('a crash dialog after the login is a high finding, and the login did not pass', async () => {
    const c = setup({
      after: 'custom',
      custom: [text('Example keeps stopping. Unfortunately, Example has stopped.'), button('Close app')],
    });
    await go(c);
    expect(c.session.findings.some((f) => f.severity === 'high')).toBe(true);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'blocked', required: true });
  });

  it('gives up at the run deadline when it comes before the 20 s', async () => {
    const c = setup({ login: 'dead' });
    const { elapsedMs } = await go(c, { maxDurationMs: 9000 });
    expect(elapsedMs).toBeLessThan(15_000);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'blocked', required: true });
  });

  it('a login that lands on a screen Swipium cannot name still passed; the first run is blocked, not required', async () => {
    const c = setup({ home: 'unknown' });
    await go(c);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'pass' });
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'blocked', required: false });
  });

  it('a PIN screen after the login is missing data, and the password is not typed into it', async () => {
    const c = setup({ after: 'custom', custom: [text('Enter your PIN'), field('', 300, 'password="true"'), button('Confirm')] });
    await go(c);
    expect(c.app.typed).toHaveLength(2);
    expect(counting(c, 'login')).toMatchObject({ outcome: 'blocked', required: false });
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'blocked', required: false });
  });

  it('a form with no button Swipium can name is not called dead', async () => {
    const c = setup({
      start: 'custom',
      custom: [text('Log in'), field('Email'), field('Password', 440, 'password="true"'), button('Entrar', 700)],
    });
    await go(c);
    expect(results(c, 'login')).toEqual([]);
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'blocked', required: false });
  });
});

describe('screens that wait for an answer', () => {
  it.each([
    [
      'a question with a text field',
      { start: 'custom', custom: [text("Let's go! What's your nickname?"), field('Your answer'), button('Next')] },
    ],
    [
      'a choice with the button greyed out',
      { start: 'custom', disabled: 'Next', custom: [text('Pick your goals'), button('Sleep', 300), button('Next')] },
    ],
    ['a phone-only login', { start: 'custom', custom: [text('Enter your phone number'), field('Phone'), button('Continue')] }],
  ] as Array<[string, SeededOptions]>)('%s: blocked for missing data, not required', async (_n, o) => {
    const c = setup(o, false);
    await go(c);
    expect(counting(c, 'first_run')).toMatchObject({ outcome: 'blocked', required: false, category: 'missing_test_data' });
  });
});

describe('sign-up with generated data', () => {
  const testEnv = (c: Ctx) => {
    mkdirSync(join(c.root, '.swipium'), { recursive: true });
    return { allowGeneratedAccount: true };
  };
  it('a sign-up that works passes, whether it lands on the home or on the login', async () => {
    const c = setup({ start: 'signup' }, false);
    const { value } = await go(c, testEnv(c));
    expect(value).toMatchObject({
      state: 'completed',
      accountOutcome: 'created',
      loginOutcome: { workflow: 'create_account', outcome: 'pass' },
    });
    const back = setup({ start: 'signup', signup: 'to_login', login: 'reject' }, false);
    await go(back, testEnv(back));
    expect(back.app.submissions.map((s) => s.kind)).toEqual(['signup', 'login']);
  });
  it('a dead sign-up is blocked and required, and the audit does not call it a created account', async () => {
    const c = setup({ start: 'signup', signup: 'dead' }, false);
    await go(c, testEnv(c));
    expect(counting(c, 'create_account')).toMatchObject({ outcome: 'blocked', required: true });
    expect(c.app.submissions).toHaveLength(1);

    const a = setup({ start: 'signup', signup: 'dead' }, false);
    const { value } = await onFakeTime(() =>
      runMobileAudit(a.sessions, a.session, a.app, { profile: 'account_cycle', allowGeneratedData: true } as never),
    );
    const created = value.checks.find((x) => x.id === 'create_account');
    expect(created?.status).toBe('blocked');
  });
});

describe('retries: the last attempt counts', () => {
  it.each([
    ['blocked then pass', ['blocked', 'pass'], 'pass'],
    ['pass then blocked', ['pass', 'blocked'], 'blocked'],
  ])('%s', (_n, outcomes, want) => {
    const notes = outcomes.map((outcome, at) => ({ at, workflow: 'login', outcome, origin: 'first_run', required: outcome === 'blocked' }));
    const [won] = latestAttempts(notes as never[]) as TestNote[];
    expect(won.outcome).toBe(want);
    expect(isGateFailure(won)).toBe(want === 'blocked');
  });
  it('a real retry that works clears the dead attempt, and an agent note does not', async () => {
    const c = setup({ login: 'dead' });
    await go(c);
    c.sessions.addNote(c.session, { at: Date.now(), workflow: 'login', outcome: 'pass', source: 'qa_note', origin: 'agent' });
    expect(latestAttempts(c.session.notes as never[]).some((n: TestNote) => isGateFailure(n))).toBe(true);
    (c.app.o as SeededOptions).login = 'ok';
    await go(c);
    expect(latestAttempts(c.session.notes as never[]).some((n: TestNote) => isGateFailure(n))).toBe(false);
  });
});

describe('classification', () => {
  it.each([
    ['Welcome back + Log out', [text('Welcome back'), button('Log out')]],
    ['Welcome back alone', [text('Welcome back'), button('Details')]],
    ['My tasks', [text('My tasks'), button('Buy milk')]],
    ['a balance', [text('Balance $120.50'), button('Send')]],
    ['Inbox / Next meeting', [text('Inbox'), button('Next meeting')]],
    ['Next meeting + Log out', [button('Next meeting', 300), button('Log out')]],
  ] as Array<[string, NodeSpec[]]>)('%s is home', (_n, nodes) => {
    expect(classify(...nodes)).toBe('home');
  });
  it.each([
    ['Welcome + Get started', [text('Welcome'), button('Get started')], 'onboarding'],
    ['a tour over the home', [text('Explore your feed'), button('Next')], 'onboarding'],
    ['welcome alone', [text('Welcome'), text('Shipment 42', 300)], 'unknown'],
    [
      'login titled Welcome back',
      [text('Welcome back'), field('Email'), field('Password', 440, 'password="true"'), button('Log in')],
      'login',
    ],
    ['login into "my account"', [text('My account'), field('Email'), button('Log in')], 'login'],
    ['email step with Continue', [text('Welcome back'), field('Email'), button('Continue')], 'login_or_create_account'],
    ['landing with sign-in', [text('My wallet, everywhere'), button('Sign in')], 'login'],
    ['a plan price', [text('Home delivery with Pro $9.99'), button('Not now')], 'paywall'],
    ['a paywall that mentions a balance', [text('Balance your day. Start your free trial'), button('Close')], 'paywall'],
  ] as Array<[string, NodeSpec[], string]>)('%s is %s', (_n, nodes, want) => {
    expect(classify(...nodes)).toBe(want);
  });
  it('content is not a way forward', () => {
    const els = parseSnapshot(dump([button('Next meeting', 100), button('Continue watching', 300), button('Skip for now', 500)])).elements;
    expect(els.filter(isAdvanceControl).map((e) => e.text ?? e.label)).toEqual(['Skip for now']);
    expect(planOnboardingStep(els.slice(0, 2)).action).toBeUndefined();
  });
});

describe('reportScope', () => {
  const n = (workflow: string, outcome: string, origin?: string) => ({ workflow, outcome, origin });
  it('names what passed, what did not, and never counts an agent note as tested', () => {
    expect(reportScope([n('launch_smoke', 'pass', 'smoke'), n('first_run', 'pass', 'first_run')]).text).toBe(
      'Tested: launch and first run. Not covered: the rest of the app.',
    );
    expect(reportScope([n('launch_smoke', 'pass', 'smoke'), n('checkout', 'pass', 'agent')], 3).text).toBe(
      'Tested: launch and 3 explored screens. Not covered: the rest of the app. Agent notes, not checked by Swipium: checkout.',
    );
    expect(reportScope([n('pay', 'fail', 'flow'), ...['a', 'b', 'c', 'd', 'e', 'f'].map((f) => n(f, 'pass', 'flow'))]).text).toBe(
      'Tested: flow "a", flow "b", flow "c", flow "d", flow "e" and 1 more. Tried, did not pass: flow "pay". Not covered: the rest of the app.',
    );
    expect(reportScope([n('launch_smoke', 'pass', 'smoke'), n('login', 'pass', 'agent')], 0, true).text).toBe(
      'Tested: launch. Not judged: login (a password was typed, but Swipium did not check the result). Not covered: the rest of the app. Agent notes, not checked by Swipium: login.',
    );
    expect(reportScope([n('launch_smoke', 'pass', 'smoke'), n('login', 'pass', 'first_run')], 0, true).notJudged).toEqual([]);
    expect(reportScope([n('constructor', 'pass', undefined)]).tested).toEqual(['constructor']);
  });
});
