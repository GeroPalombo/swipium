// sliceChars never cuts an emoji (a surrogate pair) in half, and step labels recorded on the
// session use it, so a 200-char target or a 120-char screen title never ends on U+FFFD.
// Hermetic: HOME is a temp dir (test/setupFakeHome.ts), no device discovery.

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SWIPIUM_DISABLE_DEVICE_DISCOVERY = '1';

const { sliceChars } = await import('../src/lib/text.js');
const { SessionStore } = await import('../src/session/store.js');

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const hasLoneSurrogate = (s: string): boolean => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

describe('sliceChars', () => {
  it('drops the high half of a pair at the cut instead of keeping it alone', () => {
    expect(sliceChars('ab😀', 3)).toBe('ab');
    expect(sliceChars('ab😀', 4)).toBe('ab😀');
    expect(sliceChars('abc', 2)).toBe('ab');
    expect(sliceChars('abc', 0)).toBe('');
    expect(sliceChars('abc', -1)).toBe('');
  });
});

describe('step labels', () => {
  it('cut target and screen without splitting an emoji', () => {
    const root = mkdtempSync(join(tmpdir(), 'swipium-slice-'));
    roots.push(root);
    const store = new SessionStore();
    const s = store.create(root);
    const step = store.addStep(s, {
      durationMs: 1,
      source: 'act',
      action: 'tap',
      target: 'x'.repeat(199) + '😀'.repeat(10),
      screen: 'y'.repeat(119) + '🎉'.repeat(10),
      result: 'ok',
    });
    expect(step.target).toBe('x'.repeat(199));
    expect(step.screen).toBe('y'.repeat(119));
    expect(hasLoneSurrogate(step.target ?? '')).toBe(false);
    expect(hasLoneSurrogate(step.screen ?? '')).toBe(false);
  });
});
