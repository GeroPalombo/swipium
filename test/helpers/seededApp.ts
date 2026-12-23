// A stateful fake of the seeded login app (test/fixtures/seeded-login): same screens, same bugs,
// no device. It keeps real state (field values, focus, the pending login) and moves on with the
// clock, so tests can run the whole qa_test_this pipeline on fake timers.
// (Not a test file: vitest only collects *.test.ts.)

import { vi } from 'vitest';
import { encodePngRgb } from '../../src/lib/png.js';
import { dump, FakeDriver, type NodeSpec } from '../actFixFake.js';

export const APP_ID = 'com.example.app';
export const EMAIL = 'qa.person@example.com';
export const PASSWORD = 'Passw0rd-XYZ';

type Rect = [number, number, number, number];
type Screen = 'login' | 'loading' | 'home' | 'details' | 'otp' | 'onboarding' | 'signup' | 'splash' | 'custom' | 'crashed';

export interface SeededOptions {
  /** What the login button does. `dead`: nothing. `spinner`: a progress bar over the form that never
   *  ends. `spinner_page`: a full-screen spinner that never ends. */
  login?: 'ok' | 'dead' | 'spinner' | 'spinner_page' | 'reject' | 'reject_dialog' | 'network_error' | 'otp' | 'crash';
  /** How long the backend takes to answer. */
  loginMs?: number;
  /** While waiting: keep the form on screen (default) or show a loading page. */
  waitOn?: 'form' | 'page';
  home?: 'inbox' | 'welcome' | 'unknown';
  start?: Screen;
  /** Email on one screen, password on the next. */
  twoStep?: boolean;
  /** Which step of a two-step login is dead. */
  deadStep?: 'email' | 'password';
  crashAtLaunch?: boolean;
  crashOnDetails?: boolean;
  /** Fields without a resource-id: the typed text replaces the hint, as Android does. */
  noIds?: boolean;
  /** The first tap while the keyboard is up only closes it (React Native's default). */
  keyboardEatsTap?: boolean;
  /** Onboarding pages after the login. */
  onboardingPages?: number;
  onboardingDead?: boolean;
  /** Sign-up form: the button works, does nothing, or lands on the login screen. */
  signup?: 'ok' | 'dead' | 'to_login';
  /** Any other screen, and what a tap on it does. */
  custom?: NodeSpec[];
  /** The screen after a login that worked, in place of the home. */
  after?: Screen;
  /** Controls with this text are greyed out. */
  disabled?: string;
  /** iOS asks "Save Password?" right after the submit, on top of whatever is there. */
  savePrompt?: boolean;
  /** The submit opens a browser tab with another sign-in page. */
  ssoTab?: boolean;
  /** A splash with no spinner after the login, this long. */
  splashMs?: number;
  /** The form submits itself once the password is in. */
  autoSubmit?: boolean;
  /** What the fields hold before anyone types. */
  prefill?: { email: string; password: string };
  /** The login button is greyed out, and not clickable then (React Native, iOS). `ms`: until the
   *  form has been complete for this long (an async check); without it, for good. */
  greyed?: { ms?: number };
  /** Other controls on the login form. */
  extras?: NodeSpec[];
  /** After the submit: a dialog with this text over the form, closed with its only button. */
  failDialog?: { text: string; button?: string };
  /** The password step of a two-step login goes back to the email step. */
  bounceToEmail?: boolean;
  /** Once the email is in, an optional field without an id appears above the password. */
  extraFieldAfterEmail?: boolean;
  /** Every onboarding page has the same tree (the tips are pictures). */
  picturePages?: boolean;
  /** A two-step field shows the wait as text only, forever: no spinner, no control. */
  stuckText?: string;
  /** Once a login was submitted the UI tree can't be read: an animation that never goes idle. `ms`:
   *  for this long; without it, for good. */
  unreadable?: { ms?: number };
  /** Onboarding pages wrap around after this many and never end. */
  carousel?: number;
  /** Onboarding pages differ only in a sentence longer than a signature label. */
  longTips?: boolean;
  /** The form is a web page, and the page goes blank after the submit. */
  webForm?: boolean;
  /** The tap on the login button never gets an answer from the device. */
  submitTapFails?: boolean;
  /** The dialog's only button does nothing. */
  dialogStuck?: boolean;
}

const F = {
  email: [40, 300, 1040, 400] as Rect,
  password: [40, 440, 1040, 540] as Rect,
  submit: [40, 600, 1040, 700] as Rect,
  moved: [40, 720, 1040, 820] as Rect,
  action: [40, 900, 1040, 1000] as Rect,
  back: [40, 1100, 1040, 1200] as Rect,
};
const label = (text: string, y: number): NodeSpec => ({
  cls: 'android.widget.TextView',
  text,
  bounds: [40, y, 1040, y + 60],
  clickable: false,
});
const progress: NodeSpec = { cls: 'android.widget.ProgressBar', bounds: [500, 760, 580, 840], clickable: false };
const WEB_VIEW: NodeSpec = { cls: 'android.webkit.WebView', bounds: [0, 0, 1080, 1900], clickable: false };
const inside = (r: Rect, x: number, y: number) => x >= r[0] && x < r[2] && y >= r[1] && y < r[3];

const BROWSER = 'com.android.chrome';
const NOT_NOW: Rect = [560, 1000, 960, 1100];
const promptButton = (text: string, b: Rect) =>
  `<node class="XCUIElementTypeButton" package="${APP_ID}" text="${text}" resource-id="" content-desc="" bounds="[${b[0]},${b[1]}][${b[2]},${b[3]}]" clickable="true" enabled="true"/>`;
const SAVE_PROMPT = dump([]).replace(
  '</node></hierarchy>',
  `<node class="XCUIElementTypeAlert" package="${APP_ID}" text="" resource-id="" content-desc="Save Password?" bounds="[100,600][980,1200]" clickable="false" enabled="true">${promptButton('Save Password', [120, 1000, 540, 1100])}${promptButton('Not Now', NOT_NOW)}</node></node></hierarchy>`,
);

/** Every adb round trip costs a little time, like on a device. */
const latency = () => new Promise<void>((r) => setTimeout(r, 150));

export class SeededApp extends FakeDriver {
  screen: Screen;
  values = { email: '', password: '' };
  step: 'both' | 'email' | 'password';
  focused?: 'email' | 'password';
  error?: string;
  dialog?: string;
  page = 0;
  /** One entry per press of a login (or sign-up) button that reached the app, with what the form held. */
  submissions: Array<{ kind: string; email: string; password: string; at: number }> = [];
  /** Text typed so far per field, before any clear. */
  typed: Array<{ field?: string; text: string }> = [];
  shots = 0;
  secureShots = 0;
  private pending?: { at: number; run: () => void };

  constructor(readonly o: SeededOptions = {}) {
    super('');
    this.screen = o.start ?? 'login';
    this.step = o.twoStep ? 'email' : 'both';
    if (o.prefill) this.values = { ...o.prefill };
    if (o.crashAtLaunch) this.crash();
  }

  private crash() {
    this.screen = 'crashed';
    this.ime = false;
  }
  private get launcher() {
    this.advance();
    return this.screen === 'crashed';
  }
  private advance() {
    if (!this.pending || Date.now() < this.pending.at) return;
    const { run } = this.pending;
    this.pending = undefined;
    run();
  }
  private later(ms: number, run: () => void) {
    this.pending = { at: Date.now() + ms, run };
  }

  private filledAt?: number;
  private get greyedOut() {
    if (!this.o.greyed) return false;
    const full = this.values.email && this.values.password;
    if (full) this.filledAt ??= Date.now();
    return !full || this.o.greyed.ms === undefined || Date.now() - this.filledAt! < this.o.greyed.ms;
  }

  private field(kind: 'email' | 'password', hint: string): NodeSpec {
    const v = this.values[kind];
    const secure = kind === 'password';
    return {
      cls: 'android.widget.EditText',
      text: v ? (secure ? '\u2022'.repeat(v.length) : v) : hint,
      id: this.o.noIds ? '' : `${APP_ID}:id/${kind}`,
      bounds: F[kind],
      extra: `password="${secure}" focused="${this.focused === kind}"`,
    };
  }

  private passwordNode(): NodeSpec {
    const n = this.field('password', 'Password');
    return this.o.extraFieldAfterEmail && this.values.email ? { ...n, bounds: F.moved } : n;
  }

  private nodes(): NodeSpec[] {
    if (this.dialog) return [label(this.dialog, 800), { text: this.o.failDialog?.button ?? 'OK', bounds: F.action }];
    switch (this.screen) {
      case 'login':
      case 'signup': {
        const signup = this.screen === 'signup';
        if (this.o.webForm && this.submissions.length) return [WEB_VIEW];
        return [
          ...(this.o.webForm ? [WEB_VIEW] : []),
          label(signup ? 'Create account' : 'Log in', 100),
          ...(this.step !== 'password' ? [this.field('email', 'Email')] : []),
          ...(this.o.extraFieldAfterEmail && this.values.email
            ? [{ cls: 'android.widget.EditText', text: 'Workspace', bounds: F.password }]
            : []),
          ...(this.step !== 'email' ? [this.passwordNode()] : []),
          {
            text: signup ? 'Create account' : this.step === 'email' ? 'Continue' : 'Log in',
            bounds: F.submit,
            ...(this.greyedOut ? { clickable: false, disabled: true } : {}),
          },
          ...(this.o.extras ?? []),
          ...(this.error ? [label(this.error, 720)] : []),
          ...(this.pending || this.spinning ? [progress] : []),
        ];
      }
      case 'loading':
        return [progress];
      case 'splash':
        return [label(this.o.stuckText ?? 'Example', 900)];
      case 'otp':
        return [
          label('Enter the code we sent you', 100),
          { cls: 'android.widget.EditText', text: 'Code', id: `${APP_ID}:id/code`, bounds: F.email },
          { text: 'Verify', bounds: F.submit },
        ];
      case 'onboarding':
        return [
          label(this.o.picturePages || this.o.longTips ? 'Get more done' : `Tip ${this.page + 1}: get more done`, 100),
          ...(this.o.longTips ? [label(`This is tip ${this.page + 1}, told in a sentence that is far too long`, 200)] : []),
          { text: 'Next', bounds: F.submit },
        ];
      case 'home':
        return this.o.home === 'welcome'
          ? [label('Welcome back', 100), { text: 'Details', bounds: F.action }, { text: 'Log out', bounds: F.back }]
          : this.o.home === 'unknown'
            ? [label('Shipment 42', 100), label('On its way', 200), { text: 'Details', bounds: F.action }]
            : [
                label('Inbox', 100),
                label('Next meeting: 10:00', 200),
                { text: 'Details', bounds: F.action },
                { text: 'Log out', bounds: F.back },
              ];
      case 'details':
        return [label('Details', 100), label('Nothing to see here', 200), { text: 'Go home', bounds: F.back }];
      default:
        return this.o.custom ?? [];
    }
  }
  private spinning = false;
  private prompt = false;
  private inBrowser = false;

  private render(): string {
    this.advance();
    if (this.prompt) return SAVE_PROMPT;
    if (this.inBrowser)
      return dump(
        [label('Sign in to Example ID', 100), this.field('password', 'Password'), { text: 'Sign in', bounds: F.submit }],
        BROWSER,
      );
    if (this.screen === 'crashed') return dump([{ text: 'Phone', bounds: F.action }], 'com.google.android.apps.nexuslauncher');
    const xml = dump(this.nodes());
    const off = this.o.disabled;
    return off ? xml.replace(new RegExp(`(text="${off}"[^>]*?)enabled="true"`, 'g'), '$1enabled="false"') : xml;
  }

  private enter() {
    if (this.o.onboardingPages) {
      this.screen = 'onboarding';
      this.page = 0;
    } else this.screen = this.o.after ?? 'home';
  }

  private submit() {
    const kind = this.screen === 'signup' ? 'signup' : this.step === 'email' ? 'email' : 'login';
    this.submissions.push({ kind, ...this.values, at: Date.now() });
    if (this.pending || this.spinning) return;
    if (kind === 'signup') {
      if (this.o.signup === 'dead') return;
      this.values = { email: '', password: '' };
      if (this.o.signup === 'to_login') this.screen = 'login';
      else this.enter();
      return;
    }
    if (kind === 'email') {
      if (this.o.deadStep !== 'email') this.step = 'password';
      return;
    }
    if (this.o.savePrompt) this.prompt = true;
    if (this.o.ssoTab) {
      this.inBrowser = true;
      this.values.password = '';
      return;
    }
    const right = this.values.email === EMAIL && this.values.password === PASSWORD;
    const mode = this.o.deadStep === 'password' ? 'dead' : (this.o.login ?? 'ok');
    const ms = this.o.loginMs ?? 300;
    const answer = (run: () => void) => {
      if (this.o.waitOn === 'page') this.screen = 'loading';
      this.later(ms, () => {
        if (this.o.waitOn === 'page') this.screen = 'login';
        run();
      });
    };
    if (mode === 'dead') return;
    if (this.o.bounceToEmail) {
      this.step = 'email';
      this.values = { email: '', password: '' };
      return;
    }
    if (this.o.failDialog) return answer(() => (this.dialog = this.o.failDialog!.text));
    if (this.o.stuckText) return void (this.screen = 'splash');
    if (mode === 'spinner') this.spinning = true;
    else if (mode === 'spinner_page') this.screen = 'loading';
    else if (mode === 'crash') answer(() => this.crash());
    else if (mode === 'otp') answer(() => (this.screen = 'otp'));
    else if (mode === 'network_error') answer(() => (this.error = 'Could not reach the server'));
    else if (mode === 'reject_dialog') answer(() => (this.dialog = 'Invalid email or password'));
    else if (mode === 'reject' || !right) answer(() => (this.error = 'Invalid email or password'));
    else
      answer(() => {
        if (!this.o.splashMs) return this.enter();
        this.screen = 'splash';
        this.later(this.o.splashMs, () => this.enter());
      });
  }

  override async tapXY(x: number, y: number) {
    this.rec('tapXY', x, y);
    await latency();
    this.advance();
    if (this.prompt) {
      if (inside(NOT_NOW, x, y)) this.prompt = false;
      return;
    }
    if (this.ime && this.o.keyboardEatsTap && !inside(F.email, x, y) && !inside(F.password, x, y)) {
      this.ime = false;
      return;
    }
    if (this.dialog) {
      if (inside(F.action, x, y) && !this.o.dialogStuck) this.dialog = undefined;
      return;
    }
    if (this.screen === 'login' || this.screen === 'signup') {
      const pw = this.passwordNode().bounds;
      if (inside(F.email, x, y) && this.step !== 'password') this.focused = 'email';
      else if (pw !== F.password && inside(F.password, x, y)) this.focused = undefined;
      else if (inside(pw, x, y) && this.step !== 'email') this.focused = 'password';
      else {
        if (inside(F.submit, x, y) && this.o.submitTapFails) throw new Error('adb shell input timed out');
        if (inside(F.submit, x, y) && !this.greyedOut) this.submit();
        else if (this.o.extras?.some((e) => e.clickable !== false && inside(e.bounds, x, y))) this.screen = 'custom';
        return;
      }
      this.ime = true;
    } else if (this.screen === 'onboarding' && inside(F.submit, x, y)) {
      if (this.o.onboardingDead) return;
      if (this.o.carousel) this.page = (this.page + 1) % this.o.carousel;
      else if (++this.page >= (this.o.onboardingPages ?? 1)) this.screen = 'home';
    } else if (this.screen === 'home' && inside(F.action, x, y)) {
      if (this.o.crashOnDetails) this.crash();
      else this.screen = 'details';
    } else if (this.screen === 'details' && inside(F.back, x, y)) this.screen = 'home';
  }
  override async inputText(text: string) {
    this.rec('inputText', text);
    await latency();
    this.typed.push({ field: this.focused, text });
    if (this.focused && (this.screen === 'login' || this.screen === 'signup')) {
      this.values[this.focused] += text;
      if (this.o.autoSubmit && this.focused === 'password') {
        this.ime = false;
        if (!this.o.loginMs) return this.enter();
        this.screen = 'loading';
        this.later(this.o.loginMs, () => this.enter());
      }
    }
  }
  override async clearFocusedText() {
    this.rec('clearFocusedText');
    await latency();
    if (this.focused) this.values[this.focused] = '';
  }
  async hideKeyboard() {
    this.rec('hideKeyboard');
    const was = this.ime;
    this.ime = false;
    return was;
  }
  override async pressKey(key: string) {
    this.rec('pressKey', key);
    if (key === 'back' && this.ime) this.ime = false;
    else if (key === 'back' && this.screen === 'details') this.screen = 'home';
  }
  override async launchApp() {
    this.rec('launchApp');
    if (this.o.crashAtLaunch) this.crash();
    else if (this.screen === 'crashed') this.screen = this.o.start ?? 'home';
  }
  override async isRunning() {
    return !this.launcher;
  }
  override async foregroundOwner() {
    await latency();
    if (this.inBrowser) return `${BROWSER}/.CustomTabActivity`;
    return this.launcher ? 'com.google.android.apps.nexuslauncher/.NexusLauncherActivity' : `${APP_ID}/.MainActivity`;
  }
  override async dumpXml(opts?: { timeoutMs?: number }) {
    this.rec('dumpXml');
    await latency();
    const sent = this.submissions.find((x) => x.kind === 'login')?.at;
    if (this.o.unreadable && sent !== undefined && Date.now() - sent < (this.o.unreadable.ms ?? Infinity)) {
      // uiautomator waits this long for a screen that never goes idle.
      await new Promise<void>((done) => setTimeout(done, Math.min(12_000, opts?.timeoutMs ?? 12_000)));
      throw new Error('uiautomator dump failed after 1 attempt(s): ERROR: could not get idle state.');
    }
    return this.render();
  }
  override async screenshot() {
    this.shots++;
    if (/password="true"/.test(this.render())) this.secureShots++;
    if (this.o.picturePages)
      return encodePngRgb(20, 20, new Uint8Array(1200).fill(this.screen === 'onboarding' ? 40 * (this.page % 6) : 255));
    return Buffer.from('not-a-real-png');
  }
}

/** Run `fn` on fake timers (Date and setTimeout only), pumping them until it settles. Real I/O keeps
 *  working because setImmediate is left alone. */
export async function onFakeTime<T>(fn: () => Promise<T>, limitMs = 20 * 60_000): Promise<{ value: T; elapsedMs: number }> {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    const t0 = Date.now();
    let settled = false;
    const p = fn().finally(() => {
      settled = true;
    });
    p.catch(() => undefined);
    const realStart = performance.now();
    while (!settled) {
      // The clock moves only while something waits on it. Moving it during real work (image or file
      // processing) made the elapsed time depend on how fast the machine is.
      if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(50);
      await new Promise<void>((r) => setImmediate(r));
      if (performance.now() - realStart > 60_000) throw new Error('the run did not settle within 60 s of real time');
      if (Date.now() - t0 > limitMs) throw new Error('fake time limit reached: the run never settled');
    }
    return { value: await p, elapsedMs: Date.now() - t0 };
  } finally {
    vi.useRealTimers();
  }
}
