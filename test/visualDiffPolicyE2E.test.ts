// `visual_diff` in .swipium/policy.json, end to end through the real recording path (2.3.5 known
// issue): a failed assertImage in qa_flow_run, or in a saved flow qa_smoke replays, records a note
// the release gate reads as a visual comparison, so warnOn:["visual_diff"] only warns. A failed
// assertVisible and an agent qa_note fail with the same policy still block. Checked on every gate
// surface: `swipium report --fail-on-gate` (renderReport), JUnit, GitHub summary and report.html.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dump, FakeDriver, harness } from './actFixFake.js';
import { encodePngRgb } from '../src/lib/png.js';
import type { Session } from '../src/session/store.js';
import type { ReportData } from '../src/report/export.js';

// A failing flow target polls FLOW_TARGET_WAIT_MS (5 s) on the real clock before it gives up; these
// tests only need the failure, so a short wait keeps them fast. The polling itself is unchanged.
vi.mock('../src/core/target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/target.js')>()),
  FLOW_TARGET_WAIT_MS: 300,
}));

let h: Awaited<ReturnType<typeof harness>>;
beforeAll(async () => {
  h = await harness('visual-diff-policy');
});
afterAll(async () => {
  await h.close();
});

function solidPng(size: number, rgb: [number, number, number]): Buffer {
  const px = new Uint8Array(size * size * 3);
  for (let i = 0; i < px.length; i += 3) px.set(rgb, i);
  return encodePngRgb(size, size, px);
}

/** The device screen is all red; the template (all blue) is never on it. */
class BlackScreenFake extends FakeDriver {
  override async screenshot() {
    return solidPng(64, [0, 0, 0]);
  }
}

const HOME = dump([{ cls: 'android.widget.TextView', text: 'Home', bounds: [40, 100, 1040, 180], clickable: false }]);
const IMAGE_FLOW = 'name: logo\nsteps:\n  - assertImage: { template: logo.png }\n';
const VISIBLE_FLOW = 'name: logo\nsteps:\n  - assertVisible: "Not on this screen"\n';

async function start(): Promise<{ id: string; session: Session; fake: BlackScreenFake }> {
  const fake = new BlackScreenFake(HOME);
  const id = await h.start(fake);
  const session = h.sessions.get(id)!;
  session.driver = fake;
  // Each session gets a fresh .swipium (flows from an earlier test must not replay here).
  const root = join(session.root, `case-${id}`);
  mkdirSync(join(root, '.swipium', 'flows'), { recursive: true });
  session.root = root;
  writeFileSync(join(root, 'logo.png'), solidPng(16, [255, 255, 255]));
  writeFileSync(join(root, '.swipium', 'policy.json'), JSON.stringify({ blockOn: ['native_crash'], warnOn: ['visual_diff'] }));
  return { id, session, fake };
}

async function gate(session: Session) {
  const { generateSessionReport } = await import('../src/services/report.js');
  const { renderReport } = await import('../src/cli/report.js');
  const res = await generateSessionReport(h.sessions, session, { includeCurrentDump: false });
  const data = res.report as unknown as ReportData;
  const cli = await renderReport(data, 'json', session.root);
  const junit = await renderReport(data, 'junit', session.root);
  const summary = await renderReport(data, 'github-summary', session.root);
  const html = await renderReport(data, 'html', session.root);
  return { data, cli, junit, summary, html };
}

function expectWarnedOnly(g: Awaited<ReturnType<typeof gate>>, workflow: string) {
  const failed = g.data.testOutcomes.find((n) => n.workflow === workflow && n.outcome === 'fail' && !n.superseded)!;
  expect(failed).toBeTruthy();
  expect(failed.visualStep).toBe(true);
  for (const out of [g.cli, g.junit, g.summary, g.html]) expect(out.block).toBe(false);
  const decision = (JSON.parse(g.cli.body) as { releaseGate: { warned: string[]; blocked: string[] } }).releaseGate;
  expect(decision.blocked).toEqual([]);
  expect(decision.warned.some((w) => w.startsWith(`${workflow}:`))).toBe(true);
  // JUnit: a warned failure is not a <failure>/<error> that fails CI.
  expect(g.junit.body).not.toMatch(/<failure|<error/);
  expect(g.summary.body).toContain('PASS');
}

function expectBlocked(g: Awaited<ReturnType<typeof gate>>, workflow: string) {
  for (const out of [g.cli, g.junit, g.summary, g.html]) expect(out.block).toBe(true);
  const decision = (JSON.parse(g.cli.body) as { releaseGate: { blocked: string[] } }).releaseGate;
  expect(decision.blocked.some((b) => b.startsWith(`${workflow}:`))).toBe(true);
  expect(g.junit.body).toMatch(/<failure|<error/);
  expect(g.summary.body).toContain('BLOCK');
}

describe('warnOn:["visual_diff"] through the real recording path', () => {
  it('qa_flow_run: a failed assertImage only warns', async () => {
    const { id, session } = await start();
    await h.call('qa_flow_run', { sessionId: id, flowYaml: IMAGE_FLOW });
    const note = session.notes.find((n) => n.workflow === 'logo')!;
    expect(note).toMatchObject({ outcome: 'fail', origin: 'flow', visualStep: true });
    expectWarnedOnly(await gate(session), 'logo');
  }, 30_000);

  it('qa_smoke: a saved flow with a failed assertImage only warns', async () => {
    const { runSmoke } = await import('../src/services/smoke.js');
    const { session, fake } = await start();
    writeFileSync(join(session.root, '.swipium', 'flows', 'logo.yaml'), IMAGE_FLOW);
    await runSmoke(h.sessions, session, fake, { launch: true });
    const note = session.notes.find((n) => n.workflow === 'logo')!;
    expect(note).toMatchObject({ outcome: 'fail', origin: 'flow', visualStep: true });
    expectWarnedOnly(await gate(session), 'logo');
  }, 60_000);

  it('qa_flow_run: a failed assertVisible still blocks', async () => {
    const { id, session } = await start();
    await h.call('qa_flow_run', { sessionId: id, flowYaml: VISIBLE_FLOW });
    const note = session.notes.find((n) => n.workflow === 'logo')!;
    expect(note.outcome).toBe('fail');
    expect(note.visualStep).toBeUndefined();
    expectBlocked(await gate(session), 'logo');
  }, 30_000);

  it('qa_smoke: a saved flow with a failed assertVisible still blocks', async () => {
    const { runSmoke } = await import('../src/services/smoke.js');
    const { session, fake } = await start();
    writeFileSync(join(session.root, '.swipium', 'flows', 'logo.yaml'), VISIBLE_FLOW);
    await runSmoke(h.sessions, session, fake, { launch: true });
    expectBlocked(await gate(session), 'logo');
  }, 60_000);

  it('an agent qa_note fail still blocks', async () => {
    const { id, session } = await start();
    await h.call('qa_note', { sessionId: id, workflow: 'Logo shown', outcome: 'fail', reason: 'logo looks wrong' });
    expectBlocked(await gate(session), 'Logo shown');
  }, 30_000);
});
