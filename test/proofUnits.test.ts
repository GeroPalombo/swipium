// Building blocks of the fix check: flow rules, how one run is judged, crash identity, the saved
// file, and the version hash (fake adb / simctl on PATH, a fake Metro on loopback).

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseFlow } from '../src/flows/schema.js';
import type { FlowRunResult } from '../src/flows/run.js';
import { makeRedactor } from '../src/lib/redact.js';
import { clearDataProblem } from '../src/proof/reset.js';
import { valueMasker } from '../src/proof/run.js';
import {
  appConnectedToMetro,
  appFlags,
  canonicalBundleHash,
  hashDirectory,
  readVersion,
  steadyVersion,
  zipEntryNames,
} from '../src/proof/identity.js';
import { crashSignature, judgeAttempt, type AttemptFacts } from '../src/proof/judge.js';
import { fixCheckMarkdown, fixCheckView, fixChecksHtml, fixChecksOf } from '../src/proof/render.js';
import { loadProof, newProofId, newSalt, proofDecision, savePhase, type Proof, type ProofPhaseRecord } from '../src/proof/store.js';
import { emptyFinalCheck, flowAssets, frozenHash, proofFlowProblems, variableFingerprints } from '../src/proof/validate.js';
import { isGateFailure, latestAttempts } from '../src/report/export.js';
import { escapeHtml } from '../src/report/html.js';

const LOGIN = `name: login
steps:
  - assertVisible: "Sign in"
  - inputText: { into: "Password", text: "\${SWIPIUM_TEST_PASSWORD}" }
  - tap: "Log in"
  - waitForVisible: "Welcome"
teardown:
  - restartApp
`;
const problems = (yaml: string, secrets: string[] = []) => {
  const { flow, errors } = parseFlow(yaml);
  expect(errors).toEqual([]);
  return proofFlowProblems(flow!, yaml, secrets);
};
const withSteps = (...steps: string[]) => `name: f\nsteps:\n${steps.map((s) => `  - ${s}`).join('\n')}\n`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'swipium-proof-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('flow rules', () => {
  it('accepts a flow that starts and ends on a visible check', () => {
    expect(problems(LOGIN)).toEqual([]);
    expect(
      problems(withSteps('prepareTarget', 'waitForVisible: "Home"', 'tap: "Pay"', 'assertVisible: "Paid"', 'assertNotVisible: "Error"')),
    ).toEqual([]);
  });
  it.each([
    ['no starting check', withSteps('tap: "Pay"', 'assertVisible: "Paid"'), /must start/],
    ['a negative starting check', withSteps('assertNotVisible: "x"', 'tap: "Pay"', 'assertVisible: "Paid"'), /must start/],
    ['only one check', withSteps('assertVisible: "Home"'), /must end/],
    ['ends on an action', withSteps('assertVisible: "Home"', 'assertVisible: "Pay"', 'tap: "Pay"'), /must end/],
    ['ends on assertNotVisible', withSteps('assertVisible: "Home"', 'tap: "Pay"', 'assertNotVisible: "Error"'), /must end/],
    ['ends on assertVisual', withSteps('assertVisible: "Home"', 'tap: "Pay"', 'assertVisual: "looks paid"'), /must end/],
    ['a screen ref', withSteps('assertVisible: "Home"', 'tap: "@e3"', 'assertVisible: "Paid"'), /refs/],
  ])('refuses %s', (_n, yaml, re) => expect(problems(yaml).join('\n')).toMatch(re));

  it.each([
    [
      'a value typed into a password field',
      withSteps('assertVisible: "a"', 'inputText: { into: "Password", text: "correcthorse" }', 'assertVisible: "b"'),
    ],
    [
      'a value typed after tapping a password field',
      withSteps('assertVisible: "a"', 'tap: "Password"', 'inputText: "correcthorse"', 'assertVisible: "b"'),
    ],
    ['a secret step', withSteps('assertVisible: "a"', 'inputText: { text: "correcthorse", secret: true }', 'assertVisible: "b"')],
    ['a token in a URL', withSteps('assertVisible: "a"', 'openUrl: "app://x?token=correcthorse"', 'assertVisible: "b"')],
    ['a comment', `# password: correcthorse\n${withSteps('assertVisible: "a"', 'tap: "x"', 'assertVisible: "b"')}`],
  ])('refuses a literal secret in %s without echoing it', (_n, yaml) => {
    const p = problems(yaml).join('\n');
    expect(p).toMatch(/secret/);
    expect(p).not.toContain('correcthorse');
  });
  it('refuses a value this session knows is secret, wherever it is', () => {
    const p = problems(withSteps('assertVisible: "a"', 'tap: "x"', 'assertVisible: "zebra-crossing-9"'), ['zebra-crossing-9']);
    expect(p.join()).toMatch(/secret/);
    expect(p.join()).not.toContain('zebra');
  });
  it.each([
    ['the text of the first check', withSteps('assertVisible: "Sign in to Acme"', 'tap: "x"', 'assertVisible: "sign in"'), /first screen/],
    [
      'text the flow types',
      withSteps('assertVisible: "a"', 'inputText: { into: "Email", text: "${E}" }', 'tap: "x"', 'assertVisible: "${E}"'),
      /types itself/,
    ],
    [
      'one check that says something',
      withSteps('assertVisible: "a"', 'tap: "x"', 'assertVisible: "a"', 'assertVisible: "Paid"'),
      undefined,
    ],
  ])('a final check on %s', (_n, yaml, re) => {
    const found = emptyFinalCheck(parseFlow(yaml).flow!, (s) => s.replace('${E}', 'me@x.co'));
    if (re) expect(found).toMatch(re);
    else expect(found).toBeUndefined();
    expect(found ?? '').not.toContain('me@x.co');
  });
  it('puts variable names back in place of their values', () => {
    const mask = valueMasker(parseFlow(withSteps('assertVisible: "a"', 'inputText: "${E}"', 'assertVisible: "b"')).flow!, { E: 'me@x.co' });
    expect(mask('"me@x.co" not visible')).toBe('"${E}" not visible');
  });
  it('hashes the images a flow compares against, and refuses a missing one or one outside the project', () => {
    const flow = parseFlow(withSteps('assertVisible: "a"', 'assertImage: "ok.png"', 'assertVisible: "b"')).flow!;
    expect(() => flowAssets(dir, flow)).toThrow(/ok\.png/);
    writeFileSync(join(dir, 'ok.png'), 'one');
    const one = flowAssets(dir, flow);
    writeFileSync(join(dir, 'ok.png'), 'two');
    expect(flowAssets(dir, flow)[0].sha256).not.toBe(one[0].sha256);
    rmSync(join(dir, 'ok.png'));
    symlinkSync('/etc/hosts', join(dir, 'ok.png'));
    expect(() => flowAssets(dir, flow)).toThrow(/ok\.png/);
  });
  it('fingerprints only non-secret variables, and never their values', () => {
    const flow = parseFlow(
      withSteps('assertVisible: "a"', 'inputText: "${EMAIL}"', 'inputText: "${PASSWORD}"', 'inputText: "${HIDDEN}"', 'assertVisible: "b"'),
    ).flow!;
    const vars: Record<string, string> = { EMAIL: 'a@b.co', PASSWORD: 'pw-value', HIDDEN: 'known-secret' };
    const f = variableFingerprints(flow, (n) => vars[n], 's', new Set(['known-secret']));
    expect(Object.keys(f)).toEqual(['EMAIL']);
    expect(JSON.stringify(f)).not.toContain('a@b.co');
  });
});

describe('judging one run', () => {
  const flow = parseFlow(LOGIN).flow!;
  const run = (x: Partial<FlowRunResult> = {}): FlowRunResult => ({
    name: 'login',
    passed: true,
    steps: [],
    nativeHealth: 'ok',
    appHealth: 'ok',
    durationMs: 1,
    counters: {} as FlowRunResult['counters'],
    ...x,
  });
  const failAt = (index: number, kind: string, failureCode: string, phase: 'setup' | 'main' = 'main') =>
    run({
      passed: false,
      failedAtStep: index,
      reason: 'nope',
      failureCode: failureCode as FlowRunResult['failureCode'],
      steps: [{ index, phase, kind, summary: kind, ok: false }],
    });
  const judge = (result: FlowRunResult, x: Partial<AttemptFacts> = {}) =>
    judgeAttempt({ flow, result, findings: [], reset: 'none', ...x }, 'com.example.app');
  const finding = (kind: string, severity = 'high', evidence?: string) => ({
    at: 0,
    kind,
    severity,
    detail: kind,
    ...(evidence ? { evidence } : {}),
  });

  it('a failed final check is a failure tied to its step', () => {
    const a = judge(failAt(3, 'waitForVisible', 'ASSERTION_FAILED'));
    expect(a.outcome).toBe('fail');
    expect(a.key).toBe(judge(failAt(3, 'waitForVisible', 'ASSERTION_FAILED')).key);
  });
  it.each([
    ['the starting check', failAt(0, 'assertVisible', 'ASSERTION_FAILED'), /expected screen/],
    ['a tap', failAt(2, 'tap', 'ELEMENT_NOT_FOUND'), /assertVisible/],
    ['typing', failAt(1, 'inputText', 'ELEMENT_NOT_FOUND'), /assertVisible/],
    ['an ambiguous check', failAt(3, 'waitForVisible', 'AMBIGUOUS_SELECTOR'), /could not run/],
    ['a missing variable', failAt(1, 'inputText', 'MISSING_FIXTURE'), /nope/],
    ['the budget', failAt(2, 'tap', 'BUDGET_EXHAUSTED'), /budget/],
    ['the device', run({ passed: false, nativeHealth: 'device_offline' }), /device/],
    ['unreadable health', run({ nativeHealth: undefined, appHealth: undefined }), /health/],
    ['another app in front', run({ nativeHealth: 'wrong_foreground_app' }), /another app/],
    ['an unknown error screen', run({ appHealth: 'error' }), /error/],
  ])('%s is inconclusive', (_n, r, re) => {
    const j = judge(r);
    expect(j.outcome).toBe('inconclusive');
    expect(j.reason).toMatch(re);
  });
  it('a pass needs healthy layers; a degraded app is still a pass', () => {
    expect(judge(run()).outcome).toBe('pass');
    expect(judge(run({ appHealth: 'degraded' })).outcome).toBe('pass');
  });
  it.each([
    ['a crash dialog', { findings: [finding('native_crash')] }],
    ['a RedBox', { findings: [finding('rn_redbox', 'high', 'TypeError')] }],
    ['a new crash log', { newCrash: 'FATAL EXCEPTION: main\njava.lang.IllegalStateException: x\nat com.example.app.Main.run(Main.kt:1)' }],
    ['a dead process', { processGone: true }],
  ])('%s fails even a flow that passed, or one stopped at its first step', (_n, x) => {
    expect(judge(run(), x).outcome).toBe('fail');
    expect(judge(failAt(0, 'assertVisible', 'ASSERTION_FAILED'), x).outcome).toBe('fail');
  });
  it('a pass is worth nothing when the final check was already true, and never hides a failure', () => {
    for (const phase of ['before', 'after'] as const) {
      expect(judge(run(), { phase, finalAtStart: true }).outcome).toBe('inconclusive');
      expect(judge(run(), { phase, finalAtStart: 'unknown' }).outcome).toBe('inconclusive');
    }
    expect(judge(run(), { phase: 'before', finalAtStart: true, processGone: true }).outcome).toBe('inconclusive');
    expect(judge(run(), { phase: 'after', finalAtStart: true, processGone: true }).outcome).toBe('fail');
  });
  it('a pass on the screen of another app is inconclusive even as a medium finding', () => {
    expect(judge(run(), { findings: [finding('wrong_foreground_app', 'medium')] }).outcome).toBe('inconclusive');
  });
  it('a missing JS bundle is the environment, not the app', () => {
    expect(judge(run(), { findings: [finding('expo_dev_launcher')] }).outcome).toBe('inconclusive');
  });
  it('a dead device beats a dead process', () => {
    expect(judge(run({ nativeHealth: 'wda_unreachable' }), { processGone: true }).outcome).toBe('inconclusive');
  });
});

describe('crash identity', () => {
  const crash = (pid: number, line: number, type = 'java.lang.NullPointerException', frame = 'com.example.app.Login.submit') =>
    [
      `12-01 10:00:0${pid % 10}.123  ${pid}  ${pid} E AndroidRuntime: FATAL EXCEPTION: main`,
      `12-01 10:00:00.123  ${pid}  ${pid} E AndroidRuntime: Process: com.example.app, PID: ${pid}`,
      `12-01 10:00:00.123  ${pid}  ${pid} E AndroidRuntime: ${type}: value ${pid} was null`,
      `12-01 10:00:00.123  ${pid}  ${pid} E AndroidRuntime: \tat android.os.Handler.dispatch(Handler.java:1)`,
      `12-01 10:00:00.123  ${pid}  ${pid} E AndroidRuntime: \tat ${frame}(Login.kt:${line})`,
    ].join('\n');
  const id = (b: string) => crashSignature(b, 'com.example.app').id;
  it('survives another pid, time, message value and line number', () => expect(id(crash(1234, 10))).toBe(id(crash(987, 55))));
  it('changes with the exception or the app frame', () => {
    expect(id(crash(1, 1))).not.toBe(id(crash(1, 1, 'java.lang.IllegalStateException')));
    expect(id(crash(1, 1))).not.toBe(id(crash(1, 1, undefined, 'com.example.app.Home.load')));
  });
  it('tells two JS errors apart by message', () => {
    const js = (m: string) =>
      `FATAL EXCEPTION: mqt\ncom.facebook.react.common.JavascriptException: ${m}, js engine: hermes, stack:\nat com.facebook.react.X.y(X.java:1)`;
    expect(id(js('undefined is not a function'))).not.toBe(id(js("Property 'a' doesn't exist")));
  });
  it('reads a native crash', () => {
    const b =
      'Fatal signal 11 (SIGSEGV), code 1, fault addr 0x0\nsignal 11 (SIGSEGV), code 1\n#00 pc 0001234  /data/app/x/lib/arm64/libpay.so (pay_now+12)';
    expect(crashSignature(b, 'com.example.app').label).toContain('libpay.so pay_now');
  });
});

const hash = (n: string) => n.repeat(64).slice(0, 64);
const record = (outcomes: Array<'pass' | 'fail'>, version: string, at: string): ProofPhaseRecord => ({
  at,
  sessionId: 's1',
  device: 'emulator-5554',
  deviceLabel: 'emulator-5554',
  deviceKey: 'android:x',
  version: { known: true, kind: 'apk', hash: hash(version) },
  attempts: outcomes.map((outcome) => ({
    outcome,
    evidenceUris: [],
    durationMs: 1,
    reason: 'typed hunter-22',
    ...(outcome === 'fail' ? { key: 'assert:1' } : {}),
  })),
  variables: {},
});
function draft(): Proof {
  const p: Proof = {
    schemaVersion: 1,
    proofId: newProofId(),
    createdAt: 'now',
    flowName: 'login',
    flowYaml: LOGIN,
    assets: [],
    flowHash: '',
    platform: 'android',
    appId: 'com.example.app',
    reset: 'none',
    salt: newSalt(),
    runs: [],
    warnings: [],
  };
  p.flowHash = frozenHash(p);
  return p;
}
const redact = makeRedactor(['hunter-22']);

describe('the saved file', () => {
  const file = (p: Proof) => join(dir, '.swipium', 'proofs', `${p.proofId}.json`);

  it('round-trips, redacts, stays private and is git-ignored', () => {
    mkdirSync(join(dir, '.git'));
    const p = draft();
    savePhase(dir, p, 'before', record(['fail', 'fail'], 'a', '1'), [], redact);
    const raw = readFileSync(file(p), 'utf8');
    expect(raw).not.toContain('hunter-22');
    expect(lstatSync(file(p)).mode & 0o077).toBe(0);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.swipium/');
    const loaded = loadProof(dir, p.proofId);
    expect('proof' in loaded && proofDecision(loaded.proof).state).toBe('reproduced');
  });

  it.each(['../../etc/passwd', 'p_1', 'p_1234567g', 'p_12345678/../x', ''])('refuses the id %j', (id) => {
    expect(loadProof(dir, id)).toHaveProperty('error');
  });

  it('refuses a missing, damaged, renamed, edited or linked file', () => {
    const p = draft();
    expect(loadProof(dir, p.proofId)).toMatchObject({ error: expect.stringMatching(/no fix check/) });
    savePhase(dir, p, 'before', record(['fail', 'fail'], 'a', '1'), [], redact);
    const good = readFileSync(file(p), 'utf8');
    const other = newProofId();
    writeFileSync(join(dir, '.swipium', 'proofs', `${other}.json`), good);
    expect(loadProof(dir, other)).toMatchObject({ error: expect.stringMatching(/damaged/) });
    writeFileSync(file(p), good.replace('Welcome', 'Sign in'));
    expect(loadProof(dir, p.proofId)).toMatchObject({ error: expect.stringMatching(/changed after the first run/) });
    writeFileSync(file(p), good.slice(0, 40));
    expect(loadProof(dir, p.proofId)).toMatchObject({ error: expect.stringMatching(/damaged/) });
    expect(() =>
      savePhase(dir, { ...p, before: record(['fail', 'fail'], 'a', '1') }, 'after', record(['pass', 'pass', 'pass'], 'b', '2'), [], redact),
    ).toThrow();
    rmSync(file(p));
    writeFileSync(join(dir, 'outside.json'), good);
    symlinkSync(join(dir, 'outside.json'), file(p));
    expect(loadProof(dir, p.proofId)).toMatchObject({ error: expect.stringMatching(/symlink/) });
  });

  it('never writes through a linked proofs folder', () => {
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    mkdirSync(join(dir, '.swipium'));
    symlinkSync(outside, join(dir, '.swipium', 'proofs'));
    const p = draft();
    expect(() => savePhase(dir, p, 'before', record(['fail', 'fail'], 'a', '1'), [], redact)).toThrow(/symlink/);
    expect(existsSync(join(outside, `${p.proofId}.json`))).toBe(false);
  });

  const play = (...runs: Array<['before' | 'after', Array<'pass' | 'fail'>, string]>) => {
    let p = draft();
    for (const [i, [phase, outcomes, version]] of runs.entries())
      p = savePhase(dir, p, phase, record(outcomes, version, String(i)), [], redact);
    return proofDecision(p).state;
  };
  const F2 = ['fail', 'fail'] as Array<'pass' | 'fail'>;
  const F3 = ['fail', 'fail', 'fail'] as Array<'pass' | 'fail'>;
  const P3 = ['pass', 'pass', 'pass'] as Array<'pass' | 'fail'>;
  it('either phase can run first', () => {
    expect(play(['after', P3, 'b'], ['before', F2, 'a'])).toBe('fixed');
    expect(play(['before', F2, 'a'], ['after', P3, 'b'])).toBe('fixed');
  });
  it('a second try on a new build can be fixed; retrying the same build until it passes cannot', () => {
    expect(play(['before', F2, 'a'], ['after', F3, 'b'], ['after', P3, 'c'])).toBe('fixed');
    expect(play(['before', F2, 'a'], ['after', F3, 'b'], ['after', P3, 'b'])).toBe('flaky');
  });
  it('a version that passed as after and failed as before is intermittent, whatever comes next', () => {
    expect(play(['after', P3, 'a'], ['before', F2, 'a'], ['after', P3, 'b'])).toBe('passes_now');
    expect(play(['before', F2, 'b'], ['before', F2, 'a'], ['after', P3, 'b'])).toBe('passes_now');
    expect(play(['before', F2, 'a'], ['after', P3, 'a'])).toBe('passes_now');
  });
  it('a before version that has also passed is not proof of the bug', () => {
    expect(play(['before', ['pass', 'pass'], 'a'], ['before', F2, 'a'], ['after', P3, 'b'])).toBe('passes_now');
  });
});

describe('the report verdict', () => {
  it('a fixed check never replaces a required login that did not pass, or a failure the agent noted', () => {
    const notes = [
      { workflow: 'login', outcome: 'blocked' as const, origin: 'first_run', required: true },
      { workflow: 'login', outcome: 'fail' as const, origin: 'agent' },
      { workflow: 'login', outcome: 'pass' as const, origin: 'flow', proofId: 'p_12345678' },
    ];
    expect(latestAttempts(notes).filter(isGateFailure)).toHaveLength(2);
  });
});

describe('rendering', () => {
  it('escapes run text in HTML and Markdown, and skips a malformed saved block', async () => {
    const p = draft();
    p.flowName = '<img src=x> @team | `x`';
    const saved = savePhase(dir, p, 'before', record(['fail', 'fail'], 'a', '1'), ['<script>alert(1)</script>'], redact);
    const view = fixCheckView(saved);
    const html = await fixChecksHtml([view], escapeHtml, async () => '');
    expect(html).not.toMatch(/<img|<script/);
    const md = fixCheckMarkdown(view);
    expect(md.split('<details>')[0]).not.toMatch(/<img|<script|@team/);
    expect(md).toContain('does not prove the cause');
    expect(fixChecksOf({ fixChecks: [view, { state: 'fixed' }, null] })).toHaveLength(1);
    expect(fixChecksOf({ fixChecks: 'x' })).toEqual([]);
  });
});

/** A dev bundle as Metro writes it: ids are handed out in the order `order` lists the modules. */
function bundle(order: string[], bodies: Record<string, string>, deps: Record<string, string[]>, port = 1): string {
  const id = (m: string) => order.indexOf(m);
  return [
    'var __DEV__=true;',
    ...order.map((m) => `__d(function (g, r, i, a, m, e, d) {\n  ${bodies[m]}\n},${id(m)},[${deps[m].map(id).join(',')}],"${m}");`),
    `__r(${id('index.js')});`,
    `//# sourceMappingURL=http://127.0.0.1:${port}/index.map`,
  ].join('\n');
}
const DEPS = { 'index.js': ['a.js', 'b.js'], 'a.js': [], 'b.js': [] };
const BODIES = { 'index.js': 'r(d[0]); r(d[1]);', 'a.js': 'return 1;', 'b.js': 'return 2;' };

describe('Metro bundle hash', () => {
  it('ignores the module ids a Metro process happens to hand out, and nothing else', () => {
    const base = canonicalBundleHash(bundle(['index.js', 'a.js', 'b.js'], BODIES, DEPS));
    expect(base).toBeTruthy();
    expect(canonicalBundleHash(bundle(['b.js', 'index.js', 'a.js'], BODIES, DEPS, 2))).toBe(base);
    expect(canonicalBundleHash(bundle(['index.js', 'a.js', 'b.js'], { ...BODIES, 'a.js': 'return 3;' }, DEPS))).not.toBe(base);
    expect(canonicalBundleHash(bundle(['index.js', 'a.js', 'b.js'], BODIES, { ...DEPS, 'index.js': ['b.js', 'a.js'] }))).not.toBe(base);
  });
  it('gives up on a format it does not know', () => {
    expect(canonicalBundleHash('console.log(1)')).toBeUndefined();
    expect(canonicalBundleHash('__d(function(){},0,[]);__r(0);')).toBeUndefined();
  });
});

describe('version of the installed app', () => {
  const APK = '/data/app/~~r4nd/base.apk';
  let path: string | undefined;
  let bin: string;
  let metro: Server | undefined;
  beforeAll(() => {
    path = process.env.PATH;
  });
  beforeEach(() => {
    bin = join(dir, 'bin');
    mkdirSync(bin);
    process.env.PATH = `${bin}${delimiter}${path}`;
  });
  afterEach(async () => {
    process.env.PATH = path;
    if (metro) await new Promise((r) => metro!.close(r));
    metro = undefined;
  });
  afterAll(() => {
    process.env.PATH = path;
  });
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const zip = (names: string[]): Buffer => {
    const central = names.map((n) => {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(n.length, 28);
      return Buffer.concat([h, Buffer.from(n)]);
    });
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(names.length, 10);
    end.writeUInt32LE(cd.length, 12);
    return Buffer.concat([cd, end]);
  };
  const adb = (o: { sum?: string; flags?: string; entries?: string[]; extra?: string } = {}) => {
    writeFileSync(join(dir, 'pull.apk'), zip(o.entries ?? ['classes.dex']));
    tool(
      'adb',
      `case "$*" in
*"pm path"*) echo "package:${APK}";;
*ro.product.model*) echo sdk_gphone64_arm64;;
*sha256sum*) echo "${o.sum ?? hash('a')}  ${APK}";;
*dumpsys*) echo "    versionCode=12 minSdk=24"; echo "    versionName=1.4.1"; echo "    flags=[ ${o.flags ?? 'HAS_CODE'} ]";;
*pull*) for last; do :; done; cp "${join(dir, 'pull.apk')}" "$last";;
${o.extra ?? ''}
*) exit 1;;
esac`,
    );
  };
  const target = (x = {}) => ({
    platform: 'android' as const,
    device: 'emulator-5554',
    appId: 'com.example.app',
    root: dir,
    metroPort: 1,
    ...x,
  });
  /** An entry of Metro's /json/list, as React Native's inspector proxy writes it. */
  const page = (deviceName: string, device: string) => ({
    id: `${device}-1`,
    title: 'React Native Bridgeless [C++ connection]',
    description: 'com.example.app',
    appId: 'com.example.app',
    deviceName,
    reactNative: { logicalDeviceId: device },
  });
  const serve = async (o: { owner?: string; body?: string; status?: number; pages?: unknown; redirect?: string }) => {
    metro = createServer((req, res) => {
      if (o.owner !== '') res.setHeader('X-React-Native-Project-Root', o.owner ?? dir);
      if (req.url === '/status') return void res.end('packager-status:running');
      if (req.url === '/json/list') return void res.end(JSON.stringify(o.pages ?? []));
      if (req.url?.startsWith('/index.bundle')) {
        if (o.redirect) return void res.writeHead(302, { location: o.redirect }).end();
        return void res.writeHead(o.status ?? 200).end(o.body ?? bundle(['index.js', 'a.js', 'b.js'], BODIES, DEPS));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => metro!.listen(0, '127.0.0.1', r));
    return (metro.address() as AddressInfo).port;
  };

  it('hashes the installed APK, whatever its install folder', async () => {
    adb();
    const a = await readVersion(target());
    expect(a).toMatchObject({ known: true, kind: 'apk', label: '1.4.1 (12)' });
    adb({ sum: hash('b') });
    const b = await readVersion(target());
    expect(b.known && a.known && a.hash !== b.hash).toBe(true);
    expect(steadyVersion(a, b)).toMatchObject({ known: false });
    expect(steadyVersion(a, a)).toEqual(a);
  });
  it('an unreadable app is unknown', async () => {
    tool('adb', 'exit 1');
    expect(await readVersion(target())).toMatchObject({ known: false });
    tool('adb', `case "$*" in *"pm path"*) echo "package:${APK}";; *) exit 1;; esac`);
    expect(await readVersion(target())).toMatchObject({ known: false });
  });
  it('without sha256sum on the device (before Android 8) it hashes a copy of the APK', async () => {
    adb({ sum: '/system/bin/sh: sha256sum: not found' });
    const a = await readVersion(target());
    expect(a).toMatchObject({ known: true, kind: 'apk' });
    writeFileSync(join(dir, 'pull.apk'), zip(['classes.dex', 'more']));
    const b = await readVersion(target());
    expect(b.known && a.known && a.hash !== b.hash).toBe(true);
  });
  it("reads the app's own flags, never those of a permission or another package", () => {
    const perms = '      android.permission.CAMERA: granted=true, flags=[ USER_SET|USER_SENSITIVE_WHEN_GRANTED]';
    const own = '  Package [com.example.app] (1a2b):\n    versionCode=1';
    expect(appFlags(`${own}\n    flags=[ DEBUGGABLE HAS_CODE ]\n    pkgFlags=[ HAS_CODE ]\n${perms}`, 'com.example.app')).toContain(
      'DEBUGGABLE',
    );
    expect(appFlags(`${own}\n${perms}`, 'com.example.app')).toBeUndefined();
    expect(
      appFlags(`  Package [com.other] (1):\n    flags=[ HAS_CODE ]\n${own}\n    flags=[ DEBUGGABLE HAS_CODE ]`, 'com.example.app'),
    ).toBe(' DEBUGGABLE HAS_CODE ');
  });
  it('a debuggable native app counts by APK; a debuggable React Native app never does', async () => {
    adb({ sum: hash('c'), flags: 'DEBUGGABLE HAS_CODE' });
    expect(await readVersion(target())).toMatchObject({ known: true, kind: 'apk' });
    adb({ sum: hash('d'), flags: 'DEBUGGABLE HAS_CODE', entries: ['lib/arm64-v8a/libhermes.so'] });
    expect(await readVersion(target())).toMatchObject({ known: false, reason: expect.stringMatching(/Metro/) });
  });
  it('a debuggable app whose APK cannot be read is unknown', async () => {
    adb({ sum: hash('e'), flags: 'DEBUGGABLE' });
    writeFileSync(join(dir, 'pull.apk'), 'not a zip');
    expect(await readVersion(target())).toMatchObject({ known: false });
    expect(await zipEntryNames(join(dir, 'pull.apk'))).toBeUndefined();
  });

  describe('React Native debug', () => {
    beforeEach(() => {
      adb({ flags: 'DEBUGGABLE' });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '1' } }));
    });
    it("hashes this project's Metro bundle", async () => {
      const metroPort = await serve({});
      expect(await readVersion(target({ metroPort }))).toMatchObject({ known: true, kind: 'metro' });
    });
    it.each([
      ['another project', { owner: '/somewhere/else' }, /another project/],
      ['a Metro that does not say whose it is', { owner: '' }, /which project/],
      ['a failed bundle', { status: 500 }, /500/],
      ['a redirect', { redirect: 'http://192.0.2.1/index.bundle' }, /302/],
      ['an unknown format', { body: 'x' }, /format/],
    ])('%s is unknown', async (_n, o, reason) => {
      const metroPort = await serve(o);
      expect(await readVersion(target({ metroPort }))).toMatchObject({ known: false, reason: expect.stringMatching(reason) });
    });
    it('the app must be connected to that Metro', async () => {
      const metroPort = await serve({ pages: [page('sdk_gphone64_arm64 - 14 - API 34', 'd1')] });
      expect(await appConnectedToMetro(target({ metroPort }), 0)).toBe(true);
      expect(await appConnectedToMetro(target({ metroPort, appId: 'com.other' }), 0)).toBe(false);
    });
    it.each([
      ['the app on another device', [page('Pixel 7 - 14 - API 34', 'd1')]],
      ['two devices of the same model', [page('sdk_gphone64_arm64 - 14 - API 34', 'd1'), page('sdk_gphone64_arm64 - 14 - API 34', 'd2')]],
      ['a Metro that does not name the device', [{ id: '0-1', description: 'com.example.app' }]],
    ])('%s does not count as connected', async (_n, pages) => {
      const metroPort = await serve({ pages });
      expect(await appConnectedToMetro(target({ metroPort }), 0)).toBe(false);
    });
    it('clear_data is allowed only while the app runs from the Metro of this project', async () => {
      const pages = [page('sdk_gphone64_arm64 - 14 - API 34', 'd1')];
      const metroPort = await serve({ pages });
      expect(await clearDataProblem(target({ metroPort }))).toBeUndefined();
      expect(await clearDataProblem(target({ metroPort: 1 }))).toMatchObject({ code: 'BUNDLE_LOSS_REFUSED', fix: expect.any(String) });
      pages.pop();
      expect(await clearDataProblem(target({ metroPort }))).toMatchObject({ what: expect.stringMatching(/not connected/) });
    });
    it('clear_data is always refused for an Expo development build', async () => {
      const metroPort = await serve({ pages: [page('sdk_gphone64_arm64 - 14 - API 34', 'd1')] });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '1', 'expo-dev-client': '1' } }));
      expect(await clearDataProblem(target({ metroPort }))).toMatchObject({ what: expect.stringMatching(/development build/) });
    });
  });

  it('hashes an iOS .app by content, not by where it is installed', async () => {
    const make = (name: string, body: string) => {
      const app = join(dir, name);
      mkdirSync(join(app, 'Frameworks'), { recursive: true });
      writeFileSync(join(app, 'Info.plist'), 'x');
      writeFileSync(join(app, 'Frameworks', 'lib'), body);
      symlinkSync('Frameworks/lib', join(app, 'link'));
      return app;
    };
    const [a, b, c] = [make('A.app', '1'), make('B.app', '1'), make('C.app', '2')];
    expect(await hashDirectory(a)).toBe(await hashDirectory(b));
    expect(await hashDirectory(a)).not.toBe(await hashDirectory(c));
    tool('xcrun', `echo "${a}"`);
    tool('plutil', 'echo 2.0');
    expect(await readVersion(target({ platform: 'ios', device: 'U' }))).toMatchObject({ known: true, kind: 'app', label: '2.0 (2.0)' });
    mkdirSync(join(a, 'EXConstants.bundle'));
    expect(await readVersion(target({ platform: 'ios', device: 'U' }))).toMatchObject({ known: false });
  });
});
