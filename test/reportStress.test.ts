// Report limits under stress, through the real builders (2.4.1):
//  - step cap: a qa_note range never reaches back past the previous note when the cap dropped that
//    note's step, and report.json ranges only point at steps it holds;
//  - report.html image budget with big, huge-header, corrupt and missing screenshots;
//  - the <= 2 KB summary / report head with long, non-ASCII and emoji text (no split surrogate pair);
//  - HTML escaping of hostile names in both layouts; JUnit and GitHub summary with hostile, huge input;
//  - render time of a large report, and JUnit case naming with thousands of same-named cases.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XMLValidator } from 'fast-xml-parser';
import { dump, FakeDriver, harness, structured, type NodeSpec } from './actFixFake.js';
import { encodePngRgb } from '../src/lib/png.js';
import { renderReportHtml } from '../src/report/html.js';
import { buildAgentSummary } from '../src/report/summary.js';
import { buildReportHead } from '../src/report/head.js';
import { GITHUB_SUMMARY_FULL_REPORT, GITHUB_SUMMARY_MAX_BYTES, toGithubSummary, toJUnit, type ReportData } from '../src/report/export.js';
import { outcomeEvidence } from '../src/services/report.js';
import type { StepRecord, TestNote } from '../src/session/store.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HOSTILE = `</style><script>alert(1)</script>"'><img src=x onerror=alert(2)>&amp;`;
const EMOJI = '😀'.repeat(300);

let h: Awaited<ReturnType<typeof harness>>;
const dirs: string[] = [];
beforeAll(async () => {
  h = await harness('report-stress');
});
afterAll(async () => {
  await h.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function report(over: Record<string, unknown>): ReportData {
  return {
    sessionId: 's1',
    coverage: 'smoke',
    executiveSummary: { risk: 'block', reasons: ['2 workflow(s) failed'], nextAction: 'Fix it' },
    nativeHealth: 'OK',
    appHealth: 'OK',
    findings: [],
    highSeverityCount: 0,
    testOutcomes: [],
    outcomeTally: {},
    environmentChanges: [],
    guardrailOverrides: [],
    finalNetwork: 'online',
    networkRestore: 'unchanged',
    authState: 'unknown',
    artifacts: [],
    phaseTimings: { totalMs: 1000 },
    ...over,
  } as unknown as ReportData;
}

const step = (i: number, result: StepRecord['result'], source: StepRecord['source'] = 'act'): StepRecord => ({
  i,
  at: i,
  durationMs: 1,
  source,
  action: 'tap',
  result,
});

describe('step cap and outcome ranges', () => {
  it('a qa_note range stops at the previous note even after the cap dropped its step', async () => {
    const LOGIN: NodeSpec[] = [{ cls: 'android.widget.TextView', text: 'Welcome', bounds: [40, 100, 1040, 180], clickable: false }];
    const id = await h.start(new FakeDriver(dump(LOGIN)));
    const s = h.sessions.get(id)!;
    s.driver = undefined; // no checkpoint capture
    // Early failures fill the timeline; the cap keeps them and drops passing steps (note steps too).
    for (let k = 0; k < 480; k++) h.sessions.addStep(s, { source: 'flow', action: 'tap', result: 'failed', durationMs: 1 });
    await h.call('qa_note', { sessionId: id, workflow: 'w0', outcome: 'pass' });
    for (let w = 1; w < 20; w++) {
      for (let k = 0; k < 9; k++) h.sessions.addStep(s, { source: 'act', action: 'tap', result: 'ok', durationMs: 1 });
      await h.call('qa_note', { sessionId: id, workflow: `w${w}`, outcome: 'pass' });
    }
    expect(s.steps).toHaveLength(500);
    expect(s.steps.slice(0, 480).every((st) => st.result === 'failed')).toBe(true);
    for (let w = 1; w < 20; w++) {
      const [prev, cur] = [s.notes[w - 1].stepRange!, s.notes[w].stepRange!];
      expect(cur[0]).toBe(prev[1] + 1);
      expect(cur[1] - cur[0]).toBe(9);
    }

    const r = structured(await h.call('qa_report', { sessionId: id, format: 'json' })) as unknown as ReportData;
    const held = new Set(s.steps.map((st) => st.i)); // inline JSON leaves steps out; report.json copies these
    const outs = r.testOutcomes;
    expect(outs).toHaveLength(20);
    expect(outs[0].contradicted).toBe(true); // w0 really covers the failed flow steps
    expect(outs.slice(1).filter((o) => o.contradicted)).toEqual([]);
    for (const o of outs) if (o.stepRange) expect(held.has(o.stepRange[0]) && held.has(o.stepRange[1])).toBe(true);
  });

  it('report ranges are narrowed to the steps the timeline still holds', () => {
    const steps = [step(0, 'failed', 'flow'), step(7, 'ok'), step(8, 'ok'), step(20, 'ok')];
    const note = (stepRange: [number, number], at: number): TestNote => ({ at, workflow: `n${at}`, outcome: 'pass', stepRange });
    const out = outcomeEvidence({ artifacts: [], findings: [], steps }, [note([1, 6], 6), note([3, 9], 9), note([0, 0], 10)]);
    expect(out[0].stepRange).toBeUndefined(); // every covered step was dropped
    expect(out[0].contradicted).toBe(false);
    expect(out[1].stepRange).toEqual([7, 8]);
    expect(out[2].stepRange).toEqual([0, 0]);
    expect(out[2].contradicted).toBe(true);
  });
});

describe('report.html image budget', () => {
  it('embeds until 8 MB, then lists paths; huge, corrupt and missing images never throw', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'swipium-stress-html-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'screenshots'));
    const noise = new Uint8Array(480 * 1000 * 3);
    let x = 2463534242;
    for (let k = 0; k < noise.length; k++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      noise[k] = x & 0xff;
    }
    const big = encodePngRgb(480, 1000, noise); // ~1.9 MB as base64, 480 px wide already
    const bomb = Buffer.from(encodePngRgb(1, 1, new Uint8Array(3)));
    bomb.writeUInt32BE(20000, 16); // IHDR claims 20000 x 20000
    bomb.writeUInt32BE(20000, 20);
    const files: Record<string, Buffer> = {
      'bomb.png': bomb,
      'corrupt.png': big.subarray(0, 300),
      'large.png': encodePngRgb(2000, 2000, new Uint8Array(2000 * 2000 * 3)),
    };
    for (let k = 0; k < 8; k++) files[`n${k}.png`] = big;
    for (const [name, buf] of Object.entries(files)) writeFileSync(join(dir, 'screenshots', name), buf);
    const names = ['bomb.png', 'corrupt.png', 'missing.png', 'large.png', ...Array.from({ length: 8 }, (_, k) => `n${k}.png`)];
    const arts = names.map((n) => ({ uri: `swipium://session/s1/screenshot/${n}`, kind: 'screenshot', path: `screenshots/${n}` }));
    const r = report({
      testOutcomes: arts.map((a, k) => ({ workflow: `W${k}`, outcome: 'fail', evidence: [a.uri] })),
      artifacts: arts,
    });
    const html = await renderReportHtml(r, { sessionDir: dir });
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html.trimEnd().endsWith('</html>')).toBe(true);
    const imgs = html.match(/<img /g)?.length ?? 0;
    expect(imgs).toBe(5); // large.png + four noise images fit in 8 MB
    expect(html.length).toBeLessThan(8 * 1024 * 1024 + 200 * 1024);
    expect(html).toMatch(/bomb\.png<\/code> \(could not embed this image\)/);
    expect(html).toMatch(/corrupt\.png<\/code> \(could not embed this image\)/);
    expect(html).toMatch(/evidence not available<\/span> <span class="file"><code>screenshots\/missing\.png/);
    expect(html).toMatch(/n7\.png<\/code> \(not embedded: report image budget of 8 MB reached\)/);
    expect(html).toContain('4 image(s) were not embedded because the report reached its image budget');
  });
});

describe('agent summary limits', () => {
  const outs = Array.from({ length: 50 }, (_, k) => ({
    workflow: `${k} ${'ü'.repeat(31)}${EMOJI}`,
    outcome: 'fail',
    reason: `${HOSTILE} ${'ж'.repeat(41)}${EMOJI}`,
    origin: 'agent',
    source: 'qa_note',
  }));
  const findings = Array.from({ length: 50 }, (_, k) => ({
    severity: 'high',
    kind: 'crash',
    layer: 'native',
    detail: `${k} ${'é'.repeat(9)}${EMOJI}`,
  }));
  const r = report({ testOutcomes: outs, findings, executiveSummary: { risk: 'block', reasons: [EMOJI], nextAction: EMOJI } });

  it('stays within the byte budget and never splits a character', () => {
    for (const maxBytes of [2048, 2047, 2046, 2045, 1500, 1000, 700, 400]) {
      const text = buildAgentSummary(r, { reportHtmlPath: `/tmp/${'p'.repeat(80)}/report.html`, reportJsonPath: '/tmp/r.json', maxBytes });
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(maxBytes);
      expect(LONE_SURROGATE.test(text)).toBe(false);
      expect(text).not.toContain('�');
      expect(text).toContain('report.json: /tmp/r.json');
    }
    const full = buildAgentSummary(r, { reportHtmlPath: '/tmp/report.html' });
    expect(full).toContain('Failures (50):');
    expect(full).toMatch(/\+\d+ more in report\.html/);
  });

  it('the report head keeps the same limits', () => {
    const head = buildReportHead(r as unknown as Record<string, unknown>, {
      reportMdUri: 'swipium://session/s1/report/report.md',
      reportHtmlPath: '/tmp/report.html',
      reportUri: 'swipium://session/s1/report/report.json',
    });
    expect(Buffer.byteLength(head, 'utf8')).toBeLessThanOrEqual(2048);
    expect(LONE_SURROGATE.test(head)).toBe(false);
    expect(head.endsWith('report.md: swipium://session/s1/report/report.md')).toBe(true);
  });
});

describe('hostile text in report.html', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swipium-stress-esc-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'screenshots'));
  writeFileSync(join(dir, 'screenshots', 'a.png'), encodePngRgb(4, 4, new Uint8Array(48)));
  const shot = { uri: 'swipium://session/s1/screenshot/a.png', kind: 'screenshot', path: 'screenshots/a.png' };
  const base = {
    appId: HOSTILE,
    device: HOSTILE,
    sessionId: HOSTILE,
    executiveSummary: { risk: 'block', reasons: [HOSTILE], nextAction: HOSTILE },
    testOutcomes: [{ workflow: HOSTILE, outcome: 'fail', reason: HOSTILE, stepRange: [0, 0], evidence: [shot.uri] }],
    steps: [{ ...step(0, 'failed', 'flow'), target: HOSTILE, screen: HOSTILE, failureCode: HOSTILE, screenshotUri: shot.uri }],
    findings: [{ severity: 'high', kind: HOSTILE, layer: 'app', detail: HOSTILE, evidence: HOSTILE, screen: HOSTILE, nextStep: HOSTILE }],
    environmentChanges: [HOSTILE],
    artifacts: [shot],
  };
  const check = (html: string) => {
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('<img src=x');
    expect(html.match(/<\/style>/g)).toHaveLength(1);
    const alts = [...html.matchAll(/ alt="([^"]*)"/g)].map((m) => m[1]);
    expect(alts.length).toBeGreaterThan(0);
    for (const alt of alts) expect(alt).not.toMatch(/[<>'"]/);
    expect(html).toContain('&lt;/style&gt;&lt;script&gt;');
  };

  it('normal layout', async () => {
    check(await renderReportHtml(report(base), { sessionDir: dir }));
  });

  it('not-tested layout', async () => {
    const html = await renderReportHtml(report({ ...base, notTested: { reason: HOSTILE, failureCode: HOSTILE, reachedApp: false } }), {
      sessionDir: dir,
    });
    expect(html).toContain('NOT TESTED');
    check(html);
  });
});

describe('JUnit and GitHub summary with hostile, huge input', () => {
  const huge = `${'A'.repeat(3001)}${EMOJI.repeat(10)}`;
  const outs = Array.from({ length: 200 }, (_, k) => ({
    workflow: `${k} ${HOSTILE} ]]> ${'😀'.repeat(1000 + (k % 2))}`,
    outcome: k % 3 ? 'fail' : 'blocked',
    reason: `${huge} \x1b[31m\x00 ${HOSTILE}`,
    missingPrecondition: HOSTILE,
    origin: 'agent',
    source: 'qa_note',
    evidence: [`swipium://session/s1/screenshot/${k}.png`],
  }));
  const r = report({ appId: HOSTILE, device: HOSTILE, testOutcomes: outs });

  it('JUnit stays well-formed XML', () => {
    const xml = toJUnit(r);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(LONE_SURROGATE.test(xml)).toBe(false);
    expect(xml).not.toContain('<script');
    expect(xml.match(/<testcase /g)).toHaveLength(200);
  });

  it('GitHub summary: capped, no split characters, still points at the HTML report', () => {
    const md = toGithubSummary(r);
    expect(Buffer.byteLength(md, 'utf8')).toBeLessThanOrEqual(GITHUB_SUMMARY_MAX_BYTES);
    expect(LONE_SURROGATE.test(md)).toBe(false);
    expect(md).not.toMatch(/<script|<img|<\/style/);
    expect(md).toContain('Summary truncated');
    expect(md.endsWith(GITHUB_SUMMARY_FULL_REPORT)).toBe(true);
  });
});

describe('render time', () => {
  it('2000 steps, 200 outcomes and 50 findings render well under a second', async () => {
    const steps = Array.from({ length: 2000 }, (_, i) => ({
      ...step(i, i % 50 === 0 ? 'failed' : 'ok', i % 3 ? 'act' : 'flow'),
      at: i * 10,
      target: `tap "${i}"`,
      ...(i % 50 === 0 ? { failureCode: 'ELEMENT_NOT_FOUND', screenshotUri: `swipium://session/s1/screenshot/f${i}.png` } : {}),
    }));
    const outs = Array.from({ length: 200 }, (_, k) => ({
      workflow: `w${k}`,
      outcome: k % 4 ? 'pass' : 'fail',
      stepRange: [k * 10, k * 10 + 9],
      origin: 'flow',
      evidence: [`swipium://session/s1/screenshot/f${k * 10}.png`],
    }));
    const findings = Array.from({ length: 50 }, (_, k) => ({
      severity: 'high',
      kind: 'crash',
      layer: 'native',
      detail: `d${k}`,
      at: k * 100,
      logUri: `swipium://session/s1/logs/l${k}.log`,
    }));
    const r = report({ steps, testOutcomes: outs, findings });
    const t0 = performance.now();
    const html = await renderReportHtml(r);
    buildAgentSummary(r);
    toJUnit(r);
    toGithubSummary(r);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(html).toContain('Step timeline (2000 steps)');
  });

  it('JUnit names thousands of same-named cases quickly and uniquely', () => {
    const outs = Array.from({ length: 4000 }, (_, k) => ({ workflow: 'explore', outcome: 'pass', origin: 'explore', at: k }));
    const t0 = performance.now();
    const xml = toJUnit(report({ testOutcomes: outs }));
    expect(performance.now() - t0).toBeLessThan(500);
    const names = [...xml.matchAll(/<testcase name="([^"]*)"/g)].map((m) => m[1]);
    expect(names).toHaveLength(4000);
    expect(new Set(names).size).toBe(4000);
    expect(names.slice(0, 3)).toEqual(['explore', 'explore #2', 'explore #3']);
  });
});
