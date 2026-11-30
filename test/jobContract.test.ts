// qa_job_status job contract: every job kind, in every terminal way it can end (done, failed,
// cancelled, crashed, rehydrated after a server restart), carries terminal, state, startedAt,
// endedAt, durationMs and failureCode, derived at read time. A completed qa_test_this result
// says to relay its inline reportHead (no further call) and the text carries that head once.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { buttonScreen, FakeDriver, harness, structured, textOf } from './actFixFake.js';
import { createFinisher } from '../src/orchestration/testThis/terminal.js';
import { failCrashedJob } from '../src/orchestration/jobCrash.js';
import { NO_TOOL_CALL } from '../src/orchestration/envelope.js';
import { jobContract, RECOMMENDED_JOB_WAIT_MS } from '../src/tools/jobs.js';
import type { JobRecord, Session } from '../src/session/store.js';
import type { ExecuteArgs } from '../src/orchestration/testThis/types.js';

let h: Awaited<ReturnType<typeof harness>>;
beforeAll(async () => {
  h = await harness('job-contract');
});
afterAll(async () => {
  await h.close();
});

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

async function status(sessionId: string, jobId: string, waitMs = 0): Promise<{ res: CallToolResult; s: Record<string, unknown> }> {
  const res = await h.call('qa_job_status', { sessionId, jobId, waitMs });
  return { res, s: structured(res) };
}

async function waitForJob(sessionId: string, jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 60; i++) {
    const { s } = await status(sessionId, jobId, 2000);
    if (s.status !== 'running') return s;
  }
  throw new Error('job did not finish');
}

function finisherFor(session: Session, job: JobRecord) {
  return createFinisher({
    sessions: h.sessions,
    session,
    job,
    a: { requiredOutputs: ['reportUri'], releaseGate: false } as unknown as ExecuteArgs,
    attempted: [],
    artifacts: [],
    getSuiteForReport: () => undefined,
    upd: (patch) => h.sessions.updateJobIfRunning(session, job, patch),
  });
}

describe('jobContract (read-time derivation)', () => {
  const base = { jobId: 'j', kind: 'k', startedAt: 1_000, artifactUris: [] } as const;
  const rows: Array<{ name: string; job: JobRecord; want: Partial<ReturnType<typeof jobContract>> }> = [
    {
      name: 'running: not terminal, no end, duration so far, no code',
      job: { ...base, status: 'running' },
      want: { terminal: false, state: 'running', endedAt: null, durationMs: 4_000, failureCode: null },
    },
    {
      name: 'done without result.state: completed',
      job: { ...base, status: 'done', endedAt: 3_000 },
      want: { terminal: true, state: 'completed', durationMs: 2_000, failureCode: null },
    },
    {
      name: 'done with result.state and a code (budget stop)',
      job: { ...base, status: 'done', endedAt: 3_000, result: { state: 'completed_with_findings', failureCode: 'BUDGET_EXHAUSTED' } },
      want: { state: 'completed_with_findings', failureCode: 'BUDGET_EXHAUSTED' },
    },
    {
      name: 'failed: result.failureCode wins over the error prefix',
      job: { ...base, status: 'failed', endedAt: 3_000, error: 'BUILD_FAILED: x', result: { failureCode: 'GRADLE_FAILED' } },
      want: { state: 'failed', failureCode: 'GRADLE_FAILED' },
    },
    {
      name: 'failed: the CODE: prefix of error',
      job: { ...base, status: 'failed', endedAt: 3_000, error: 'NO_DEVICE: no driver bound' },
      want: { failureCode: 'NO_DEVICE' },
    },
    {
      name: 'failed without any code: UNKNOWN',
      job: { ...base, status: 'failed', endedAt: 3_000, error: 'Error: boom' },
      want: { failureCode: 'UNKNOWN' },
    },
    {
      name: 'cancelled without an error: CANCELLED',
      job: { ...base, status: 'cancelled', endedAt: 3_000 },
      want: { terminal: true, state: 'cancelled', failureCode: 'CANCELLED' },
    },
    {
      name: 'old terminal record without endedAt: endedAt and durationMs null',
      job: { ...base, status: 'failed', error: 'x' },
      want: { endedAt: null, durationMs: null, failureCode: 'UNKNOWN' },
    },
  ];
  for (const r of rows)
    it(r.name, () => {
      const c = jobContract(r.job, 5_000);
      expect(c).toMatchObject(r.want);
      expect(c.startedAt).toBe(new Date(1_000).toISOString());
    });
});

describe('qa_job_status contract per job kind and ending', () => {
  const expectContract = (s: Record<string, unknown>, want: Record<string, unknown>) => {
    expect(s).toMatchObject(want);
    expect(String(s.startedAt)).toMatch(ISO);
    if (s.terminal) {
      expect(String(s.endedAt)).toMatch(ISO);
      expect(typeof s.durationMs).toBe('number');
    }
  };

  it('qa_test_this completed: done / completed, relay reportHead (no call), head once in the text', async () => {
    const id = await h.start(new FakeDriver(buttonScreen('Home', 3)));
    const session = h.sessions.get(id)!;
    h.sessions.milestone(session, 'app_launch_end');
    const job = h.sessions.createJob(session, 'test_this:execute');
    await finisherFor(session, job)('completed', undefined, 'run completed');
    const { res, s } = await status(id, job.jobId);
    expectContract(s, { status: 'done', terminal: true, state: 'completed', failureCode: null, error: undefined });
    const result = s.result as Record<string, unknown>;
    expect(result.nextRecommendedAction).toEqual({
      tool: NO_TOOL_CALL,
      args: { reportHtmlPath: result.reportHtmlPath },
      why: expect.stringMatching(/^Relay reportHead .* reportHtmlPath .*No further Swipium calls are needed\.$/),
    });
    const head = String(result.reportHead);
    const text = textOf(res);
    // Once in the text (the summary), not again in the JSON fence; the fence says where it went.
    expect(text.split(head.split('\n')[0]).length - 1).toBe(1);
    expect(text).toContain('"renderedAbove"');
    expect(text).toContain('result.reportHead');
    // qa_status then says no call is needed instead of re-reading report.md.
    const st = structured(await h.call('qa_status', { sessionId: id }));
    expect((st.nextBestAction as { tool: string }).tool).toBe(NO_TOOL_CALL);
  });

  it('qa_test_this blocked: failed / blocked, failureCode and a coded error', async () => {
    const id = await h.start(new FakeDriver(buttonScreen('Home', 3)));
    const session = h.sessions.get(id)!;
    const job = h.sessions.createJob(session, 'test_this:execute');
    await finisherFor(session, job)('blocked', 'INSTALL_FAILED', '❌ Prepare failed: adb said no', { appLaunched: false });
    const { s } = await status(id, job.jobId);
    expectContract(s, {
      status: 'failed',
      terminal: true,
      state: 'blocked',
      failureCode: 'INSTALL_FAILED',
      error: 'INSTALL_FAILED: Prepare failed: adb said no',
    });
  });

  it('qa_explore and qa_test_feature run to done', async () => {
    const id = await h.start(new FakeDriver(buttonScreen('Settings', 3)));
    const session = h.sessions.get(id)!;
    const ex = structured(await h.call('qa_explore', { sessionId: id, maxScreens: 1, maxActions: 1 }));
    expect(String(ex.summary ?? '')).toContain(`waitMs:${RECOMMENDED_JOB_WAIT_MS}`);
    expectContract(await waitForJob(id, String(ex.jobId)), { status: 'done', terminal: true, kind: 'explore' });

    mkdirSync(join(session.root, 'src', 'screens'), { recursive: true });
    writeFileSync(join(session.root, 'src', 'screens', 'SettingsScreen.tsx'), 'export function SettingsScreen() { return null; }\n');
    const ft = structured(
      await h.call('qa_test_feature', { sessionId: id, feature: 'settings', mode: 'execute', maxScreens: 1, maxActions: 1 }),
    );
    const done = await waitForJob(id, String(ft.jobId));
    expectContract(done, { status: 'done', terminal: true });
    expect(done.state).toBe((done.result as { state: string }).state);
  });

  it('cancelled by qa_job_cancel: CANCELLED, coded error', async () => {
    const id = await h.start(new FakeDriver(buttonScreen('Home', 3)));
    const job = h.sessions.createJob(h.sessions.get(id)!, 'build:android');
    const running = (await status(id, job.jobId)).s;
    expectContract(running, { status: 'running', terminal: false, state: 'running', endedAt: null, failureCode: null });
    expect(structured(await h.call('qa_job_cancel', { sessionId: id, jobId: job.jobId })).cancelled).toBe(true);
    expectContract((await status(id, job.jobId)).s, {
      status: 'cancelled',
      terminal: true,
      state: 'cancelled',
      failureCode: 'CANCELLED',
      error: 'CANCELLED: cancelled by qa_job_cancel',
    });
  });

  it('crashed worker: failed / UNKNOWN', async () => {
    const id = await h.start(new FakeDriver(buttonScreen('Home', 3)));
    const session = h.sessions.get(id)!;
    const job = h.sessions.createJob(session, 'explore');
    failCrashedJob(h.sessions, session, job, 'explore', new Error('boom'));
    expectContract((await status(id, job.jobId)).s, { status: 'failed', terminal: true, state: 'failed', failureCode: 'UNKNOWN' });
  });

  it('running when the server restarted: rehydrated as failed / UNKNOWN with an end time', async () => {
    const id = await h.start(new FakeDriver(buttonScreen('Home', 3)));
    const job = h.sessions.createJob(h.sessions.get(id)!, 'test_feature');
    h.sessions.flushAll();
    // A fresh store instance simulates the restart: state.json reloads with the job still "running".
    const { SessionStore } = await import('../src/session/store.js');
    const reloaded = new SessionStore().get(id)!.jobs.get(job.jobId)!;
    expect(reloaded.status).toBe('failed');
    expect(reloaded.error).toMatch(/server restarted/);
    const c = jobContract(reloaded);
    expect(c).toMatchObject({ terminal: true, state: 'failed', failureCode: 'UNKNOWN' });
    expect(c.endedAt).toMatch(ISO);
    expect(typeof c.durationMs).toBe('number');
  });
});
