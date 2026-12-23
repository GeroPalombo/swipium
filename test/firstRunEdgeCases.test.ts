// Logins that look fine and are not, and healthy apps that look broken: what runFirstRun says about
// them, on Android and on a WDA-shaped driver.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ID, EMAIL, onFakeTime, PASSWORD, SeededApp, type SeededOptions } from './helpers/seededApp.js';
import type { NodeSpec } from './actFixFake.js';

const fakeHome = mkdtempSync(join(tmpdir(), 'swipium-fr-edges-home-'));
process.env.HOME = fakeHome;

const { SessionStore } = await import('../src/session/store.js');
const { registerFirstRun } = await import('../src/tools/firstRun.js');
const { runFirstRun } = await import('../src/firstRun/firstRunRunner.js');
type TestNote = import('../src/session/store.js').TestNote;
type Session = import('../src/session/store.js').Session;

const roots: string[] = [fakeHome];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** The same app as WebDriverAgent shows it: iOS classes, bundle ids, and isRunning = "in front". */
class SeededIosApp extends SeededApp {
  override readonly kind = 'wda' as never;
  override async foregroundOwner() {
    const fg = await super.foregroundOwner();
    return fg.startsWith(APP_ID) ? APP_ID : /chrome/.test(fg) ? 'com.apple.SafariViewService' : 'com.apple.springboard';
  }
  override async isRunning() {
    return (await this.foregroundOwner()) === APP_ID;
  }
  override async dumpXml() {
    return (await super.dumpXml())
      .replace(/class="android\.widget\.EditText"([^>]*password="true")/g, 'class="XCUIElementTypeSecureTextField"$1')
      .replace(/android\.widget\.EditText/g, 'XCUIElementTypeTextField')
      .replace(/android\.widget\.Button/g, 'XCUIElementTypeButton')
      .replace(/android\.widget\.TextView/g, 'XCUIElementTypeStaticText')
      .replace(/android\.widget\.ProgressBar/g, 'XCUIElementTypeActivityIndicator')
      .replace(/android\.widget\.FrameLayout/g, 'XCUIElementTypeApplication');
  }
}

async function go(
  o: SeededOptions,
  App: typeof SeededApp = SeededApp,
  prepare?: (s: ReturnType<InstanceType<typeof SessionStore>['create']>) => void,
) {
  const app = new App(o);
  const root = mkdtempSync(join(tmpdir(), 'swipium-fr-edges-'));
  roots.push(root);
  const sessions = new SessionStore();
  const session = sessions.create(root);
  session.appId = APP_ID;
  session.driver = app;
  session.inputValues.set('SWIPIUM_TEST_EMAIL', EMAIL);
  session.inputValues.set('SWIPIUM_TEST_PASSWORD', PASSWORD);
  session.secrets.add(PASSWORD);
  prepare?.(session);
  const { value } = await onFakeTime(() => runFirstRun(sessions, session, app, { mode: 'until_home' }));
  const note = (w: string): TestNote | undefined => session.notes.filter((n) => n.workflow === w).at(-1);
  return { app, session, value, login: note('login'), firstRun: note('first_run') };
}

const text = (t: string, y = 100): NodeSpec => ({
  cls: 'android.widget.TextView',
  text: t,
  bounds: [40, y, 1040, y + 60],
  clickable: false,
});
const button = (t: string, y = 800): NodeSpec => ({ text: t, bounds: [40, y, 1040, y + 80] });
const field = (t: string, y = 300): NodeSpec => ({ cls: 'android.widget.EditText', text: t, bounds: [40, y, 1040, y + 80] });
const lands = (...custom: NodeSpec[]): SeededOptions => ({ after: 'custom', custom });

const PLATFORMS = [
  ['Android', SeededApp],
  ['iOS', SeededIosApp],
] as Array<[string, typeof SeededApp]>;

describe.each(PLATFORMS)('%s: a broken login is blocked and required', (_p, App) => {
  it.each([
    ['dead button', { login: 'dead' }],
    ['spinner over the form', { login: 'spinner' }],
    ['full-screen spinner', { login: 'spinner_page' }],
    ['button greyed out for good', { greyed: {} }],
    [
      'button greyed out, next to a help link that works',
      { greyed: {}, extras: [button("Can't log in?", 1300)], custom: [text('Help center'), button('Contact us')] },
    ],
    ['error dialog with words Swipium does not know', { failDialog: { text: 'Oops! We hit a snag.' } }],
    ['error dialog in another language', { failDialog: { text: 'Algo sali\u00f3 mal', button: 'Aceptar' } }],
    ['error dialog that mentions the profile', { failDialog: { text: 'Could not load your profile' } }],
    ['error dialog with only a retry', { failDialog: { text: 'Could not load your profile', button: 'Retry' } }],
    ['a wait shown as words, forever', { stuckText: 'Preparing your workspace' }],
    ['a wait that reads as a home', { stuckText: 'Loading your profile' }],
    ['an error that mentions the account', lands(text('Something went wrong loading your account'), button('Try again'))],
    ['a maintenance page', lands(text('We are down for maintenance'), button('Refresh'))],
    ['a session that expired at once', lands(text('Your session has expired'), button('Sign in again'))],
    ['a password step that goes back to the email', { twoStep: true, bounceToEmail: true }],
  ] as Array<[string, SeededOptions]>)('%s', async (_n, o) => {
    const r = await go(o, App);
    expect(r.login).toMatchObject({ outcome: 'blocked', required: true });
    expect(r.firstRun).toMatchObject({ outcome: 'blocked', required: true });
    // Each credential goes in once.
    expect(r.app.typed.map((t) => t.text)).toEqual([EMAIL, PASSWORD]);
  });
});

describe.each(PLATFORMS)('%s: a healthy login passes', (_p, App) => {
  it.each([
    ['plain', {}],
    ['a button enabled by an async check', { greyed: { ms: 1500 } }],
    ['tabs named like the button above the form', { extras: [button('Log in', 180), button('Sign up', 240)] }],
    ['a form that submits itself, then loads', { autoSubmit: true, loginMs: 3000 }],
    ['a notice to close on the way', lands(text('Welcome! Your profile is ready'), button('Go to dashboard'))],
    ['onboarding pages that only change the picture', { onboardingPages: 6, picturePages: true }],
  ] as Array<[string, SeededOptions]>)('%s', async (_n, o) => {
    const r = await go(o, App);
    expect(r.login).toMatchObject({ outcome: 'pass' });
    expect(r.firstRun).toMatchObject({ outcome: 'pass' });
  });

  it.each([
    ['an email field on the home', lands(text('Inbox'), field('Email'), button('Continue'), button('Orders', 1000))],
    ['a small home with an "Error log"', lands(text('Error log'), button('Reports'), button('Log out', 1000))],
    ['a home that offers a PIN', lands(text('Dashboard'), button('Set up a PIN'), button('Log out', 1000))],
    ['another service to sign in to', lands(text('Shipment 42'), button('Sign in to Google Calendar', 300), button('Details'))],
    ['a biometric offer', lands(text('Use fingerprint to unlock Example?'), button('Enable', 700), button('Not now'))],
    ['a home in another language', lands(text('Bandeja de entrada'), button('Mis pedidos'), button('Cerrar sesi\u00f3n', 1000))],
  ] as Array<[string, SeededOptions]>)('%s: not a failed login, and nothing more is typed', async (_n, o) => {
    const r = await go(o, App);
    expect(r.login).toMatchObject({ outcome: 'pass' });
    expect(r.firstRun?.required).toBeFalsy();
    expect(r.app.typed).toHaveLength(2);
  });

  it.each([
    ['no internet over the tabs', lands(text('No internet connection'), button('Retry'), button('Home', 1000), button('Profile', 1200))],
    ['a suspended account', lands(text('Your account has been suspended'), button('Contact support'))],
  ] as Array<[string, SeededOptions]>)('%s: not a pass, not a dead login', async (_n, o) => {
    expect((await go(o, App)).login).toMatchObject({ outcome: 'blocked', required: false });
  });

  it('a sign-in sheet of another app is not a crash', async () => {
    const r = await go({ ssoTab: true }, App);
    expect(r.login).toMatchObject({ outcome: 'blocked', required: false });
    expect(r.session.findings).toEqual([]);
  });

  it('a home drawn in a web view without a tree is unproven, not a dead login', async () => {
    const r = await go(lands({ cls: 'android.webkit.WebView', bounds: [0, 0, 1080, 1900], clickable: false }), App);
    expect(r.login).toMatchObject({ outcome: 'blocked', required: false });
    expect(r.firstRun).toMatchObject({ outcome: 'blocked', required: false });
  });
});

it('a crash on iOS after the login is required', async () => {
  expect((await go({ login: 'crash' }, SeededIosApp)).login).toMatchObject({ outcome: 'blocked', required: true });
});

it('the password follows its field when the form changes while it is filled', async () => {
  const r = await go({ extraFieldAfterEmail: true, noIds: true });
  expect(r.app.typed).toEqual([
    { field: 'email', text: EMAIL },
    { field: 'password', text: PASSWORD },
  ]);
  expect(r.login).toMatchObject({ outcome: 'pass' });
});

it('onboarding pictures that stop changing are still a dead control', async () => {
  const r = await go({ start: 'onboarding', onboardingDead: true, picturePages: true });
  expect(r.firstRun).toMatchObject({ outcome: 'blocked', required: true });
});

it('a password with XML characters is not in the saved tree', async () => {
  const secret = "p&'w0rd";
  const r = await go({ login: 'dead', extras: [text(`You typed ${secret}`, 1300)] }, SeededApp, (s) => {
    s.inputValues.set('SWIPIUM_TEST_PASSWORD', secret);
    s.secrets.add(secret);
  });
  const files = r.session.artifacts.filter((a) => a.mime === 'application/xml');
  expect(files.length).toBeGreaterThan(0);
  for (const a of files) expect(readFileSync(a.path, 'utf8')).not.toMatch(/w0rd/);
});

it('a run stopped by the session budget does not clear a dead onboarding found earlier', async () => {
  const r = await go({ start: 'onboarding', onboardingPages: 3 }, SeededApp, (s) => {
    s.notes.push({ at: 1, workflow: 'first_run', outcome: 'blocked', required: true, origin: 'first_run' });
    s.budget.maxActions = 0;
  });
  expect(r.session.notes).toHaveLength(2);
  expect(r.firstRun).toMatchObject({ outcome: 'blocked', required: true });
});

describe.each(PLATFORMS)('%s: a screen that can not be read after the submit', (_p, App) => {
  it('is required, unless another app is known to be in front', async () => {
    const blind = await go({ unreadable: {} }, App);
    expect(blind.login).toMatchObject({ outcome: 'blocked', required: true, category: 'mcp_limitation' });
    const sheet = await go({ unreadable: {}, ssoTab: true }, App);
    expect(sheet.login).toMatchObject({ outcome: 'blocked', required: false });
    expect(sheet.login?.reason).toMatch(/another app was in front/);
  });
});

describe('a run handed back between two screens', () => {
  const FIRST = { mode: 'until_home', pauseAfterMs: 50_000 } as const;
  it('is unfinished until the next call goes on, and the login keeps its own result', async () => {
    const app = new SeededApp({ loginMs: 15_000, onboardingPages: 20 });
    const root = mkdtempSync(join(tmpdir(), 'swipium-fr-edges-'));
    roots.push(root);
    const sessions = new SessionStore();
    const session = sessions.create(root);
    session.appId = APP_ID;
    session.driver = app;
    session.inputValues.set('SWIPIUM_TEST_EMAIL', EMAIL);
    session.inputValues.set('SWIPIUM_TEST_PASSWORD', PASSWORD);
    const { value: a, elapsedMs } = await onFakeTime(() => runFirstRun(sessions, session, app, FIRST));
    expect(a).toMatchObject({ state: 'ready', nextRecommendedTool: 'qa_first_run', loginOutcome: { outcome: 'pass' } });
    expect(elapsedMs).toBeLessThan(50_000);
    const last = () => session.notes.filter((n) => n.workflow === 'first_run').at(-1);
    expect(last()).toMatchObject({ outcome: 'blocked', required: true });
    let state: string = a.state;
    for (let i = 0; i < 5 && state === 'ready'; i++)
      state = (await onFakeTime(() => runFirstRun(sessions, session, app, FIRST))).value.state;
    expect(state).toBe('completed');
    expect(last()).toMatchObject({ outcome: 'pass' });
    expect(app.submissions).toHaveLength(1);
  });
  it('never stops in the middle of a dead login or on a dead control', async () => {
    for (const o of [{ login: 'dead' }, { start: 'onboarding', onboardingDead: true }] as SeededOptions[]) {
      const app = new SeededApp(o);
      const root = mkdtempSync(join(tmpdir(), 'swipium-fr-edges-'));
      roots.push(root);
      const sessions = new SessionStore();
      const session = sessions.create(root);
      session.appId = APP_ID;
      session.inputValues.set('SWIPIUM_TEST_EMAIL', EMAIL);
      session.inputValues.set('SWIPIUM_TEST_PASSWORD', PASSWORD);
      const { value } = await onFakeTime(() => runFirstRun(sessions, session, app, { mode: 'until_home', pauseAfterMs: 1000 }));
      expect(value.state).toBe('blocked');
      expect(session.notes.at(-1)).toMatchObject({ outcome: 'blocked', required: true });
    }
  });
});

it('qa_first_run stays near SWIPIUM_MAX_WAIT_MS unless the caller sets maxDurationMs', async () => {
  type Handler = (a: Record<string, unknown>) => Promise<{ structuredContent?: Record<string, unknown> }>;
  let handler!: Handler;
  const call = async (args: Record<string, unknown>) => {
    const app = new SeededApp({ onboardingPages: 28 });
    const root = mkdtempSync(join(tmpdir(), 'swipium-fr-edges-'));
    roots.push(root);
    const sessions = new SessionStore();
    const session = sessions.create(root);
    session.appId = APP_ID;
    session.driver = app;
    session.device = 'emulator-5554';
    session.inputValues.set('SWIPIUM_TEST_EMAIL', EMAIL);
    session.inputValues.set('SWIPIUM_TEST_PASSWORD', PASSWORD);
    registerFirstRun({ registerTool: (_n: string, _c: unknown, h: Handler) => (handler = h) } as never, sessions);
    return onFakeTime(() => handler({ sessionId: session.id, mode: 'continue', until: 'until_home', ...args }));
  };
  process.env.SWIPIUM_MAX_WAIT_MS = '30000';
  try {
    const short = await call({});
    expect(short.value.structuredContent).toMatchObject({ state: 'ready', nextRecommendedTool: 'qa_first_run' });
    expect(short.elapsedMs).toBeLessThan(30_000);
    expect((await call({ maxDurationMs: 200_000 })).value.structuredContent).toMatchObject({ state: 'completed' });
  } finally {
    delete process.env.SWIPIUM_MAX_WAIT_MS;
  }
});

describe('qa_first_run and the test account in the server env', () => {
  type Handler = (a: Record<string, unknown>) => Promise<{ structuredContent?: Record<string, unknown> }>;
  afterEach(() => void vi.unstubAllEnvs());
  const run = async (fixtures: Session['fixtures'] = []) => {
    vi.stubEnv('SWIPIUM_TEST_EMAIL', EMAIL);
    vi.stubEnv('SWIPIUM_TEST_PASSWORD', PASSWORD);
    let handler!: Handler;
    const app = new SeededApp({});
    const root = mkdtempSync(join(tmpdir(), 'swipium-fr-edges-'));
    roots.push(root);
    const sessions = new SessionStore();
    const session = sessions.create(root);
    session.appId = APP_ID;
    session.driver = app;
    session.device = 'emulator-5554';
    session.fixtures = fixtures;
    registerFirstRun({ registerTool: (_n: string, _c: unknown, h: Handler) => (handler = h) } as never, sessions);
    const { value } = await onFakeTime(() => handler({ sessionId: session.id, mode: 'continue', until: 'until_home' }));
    return { app, session, value };
  };
  it('logs in with it in a session that never ran qa_test_this', async () => {
    const { app, session, value } = await run();
    expect(app.submissions).toHaveLength(1);
    expect(session.notes.find((n) => n.workflow === 'login')).toMatchObject({ outcome: 'pass' });
    expect(session.secrets.has(PASSWORD)).toBe(true);
    expect(JSON.stringify(value)).not.toContain(PASSWORD);
  });
  it('leaves the account to a fixture that declares it', async () => {
    const { session } = await run([
      { name: 'account', fields: { email: { value: 'fixture@example.test' }, password: { value: 'fx-pass-1', secret: true } } },
    ]);
    expect(session.inputValues.get('SWIPIUM_TEST_EMAIL')).toBeUndefined();
    expect(session.inputs).toEqual([]);
  });
});
