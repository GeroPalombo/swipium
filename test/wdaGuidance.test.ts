// WebDriverAgent setup guidance: the calls the skill shows are valid qa_wda / qa_ios calls, setup
// without WebDriverAgent names the install command, and WDA_UNREACHABLE points at setup.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { harness, structured } from './actFixFake.js';
import { wdaInstallCommand } from '../src/lib/wda.js';
import { SKILL_MD } from '../src/skills/content.js';
import { blockerFixAction } from '../src/orchestration/testThis/terminal.js';
import { typedBlockerFromCode } from '../src/orchestration/envelope.js';

const UDID = '11111111-2222-3333-4444-555555555555';
vi.mock('../src/lib/wda.js', async (original) => ({
  ...(await original<typeof import('../src/lib/wda.js')>()),
  xcodeAvailable: async () => ({ available: true, version: 'Xcode 26' }),
  checkWda: async () => ({ reachable: false, ready: false, error: 'ECONNREFUSED' }),
  discoverAppiumWdaProjects: () => [],
}));

let h: Awaited<ReturnType<typeof harness>>;
beforeAll(async () => {
  h = await harness('wda-guidance');
});
afterAll(async () => {
  await h.close();
});

describe('the skill example', () => {
  const calls = [...SKILL_MD.matchAll(/(qa_wda|qa_ios) \{([^}]*action:[^}]*)\}/g)];

  it('every qa_wda call passes sessionId, action and device', () => {
    expect(calls.map((c) => /action:"(\w+)"/.exec(c[2])?.[1])).toEqual(['list', 'setup', 'attach']);
    for (const c of calls) expect(c[2]).toMatch(/^sessionId, /);
    for (const c of calls.filter((x) => x[1] === 'qa_wda')) expect(c[2]).toContain('device:"<simulator UDID>"');
  });

  it('setup reaches the WebDriverAgent lookup, and a missing one gives the install command', async () => {
    const s = await h.call('qa_start_session', {});
    const sessionId = String(structured(s).sessionId);
    const bare = structured(await h.call('qa_wda', { sessionId, action: 'setup' }));
    expect(bare.failureCode).toBe('NO_DEVICE');
    expect(JSON.stringify(bare.nextSteps)).toContain('device:');
    const res = structured(await h.call('qa_wda', { sessionId, action: 'setup', device: UDID }));
    expect(res.failureCode).toBe('NO_ARTIFACT');
    expect(JSON.stringify(res.nextSteps)).toContain('appium driver install xcuitest');
  }, 20_000);
});

describe('WDA_UNREACHABLE', () => {
  it('qa_explain_blocker names qa_wda setup and the install command', async () => {
    const r = structured(await h.call('qa_explain_blocker', { failureCode: 'WDA_UNREACHABLE' }));
    expect(JSON.stringify(r)).toContain('qa_wda setup');
    expect(JSON.stringify(r)).toContain(wdaInstallCommand());
  });

  it('the recommended call for a hung WDA is still stop; a visual-only blocker gets setup', () => {
    expect(blockerFixAction(typedBlockerFromCode('WDA_UNREACHABLE'), 's')).toMatchObject({ tool: 'qa_wda', args: { action: 'stop' } });
    expect(blockerFixAction(typedBlockerFromCode('BACKEND_UNSUPPORTED'), 's')).toMatchObject({ tool: 'qa_wda', args: { action: 'setup' } });
  });

  it('the install command skips Appium when its CLI is there', () => {
    expect(wdaInstallCommand(true)).toBe('appium driver install xcuitest');
  });
});
