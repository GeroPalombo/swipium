// qa_act and flow runner fixes around observation and the act loop:
//  - a post-action read where every dump failed is an observation failure, never ok:true with
//    every element "removed", and the stored snapshot is kept;
//  - the no-change budget counts consecutive no-change actions;
//  - flow `tap` and `inputText into` hide the soft keyboard when it covers the target;
//  - wait refuses a `for` with nothing to wait for and always reads the screen once;
//  - target.index out of range / invalid is an error, never the first match;
//  - scroll untilVisible clamps maxScrolls and stops at a time limit.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buttonScreen, dump, FakeDriver, harness, structured, textOf, type NodeSpec } from './actFixFake.js';
import { settle } from '../src/snapshot/settle.js';
import { SCROLL_MAX_SCROLLS, SCROLL_UNTIL_VISIBLE_MAX_MS } from '../src/tools/act.js';

type H = Awaited<ReturnType<typeof harness>>;
let h: H | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

/** A driver whose dumps start failing once `broken` is set. */
function breakableDumps(d: FakeDriver, message: string): { breakNow: () => void } {
  let broken = false;
  const orig = d.dumpXml.bind(d);
  d.dumpXml = async (o) => {
    if (broken) {
      d.rec('dumpXml', o);
      throw new Error(message);
    }
    return orig(o);
  };
  return {
    breakNow: () => {
      broken = true;
    },
  };
}

describe('a post-action read where no dump succeeded', () => {
  it('settle throws the last dump error instead of returning an empty screen', async () => {
    const d = new FakeDriver(buttonScreen('Home', 6));
    breakableDumps(d, 'uiautomator dump failed: could not get idle state').breakNow();
    await expect(settle(d, { timeoutMs: 300 })).rejects.toThrow(/uiautomator dump failed/);
  });

  it('settle still returns the last good dump when a later dump fails', async () => {
    const d = new FakeDriver(buttonScreen('Home', 6));
    const b = breakableDumps(d, 'uiautomator dump failed');
    const orig = d.dumpXml;
    let n = 0;
    d.dumpXml = async (o) => {
      if (++n === 2) b.breakNow();
      return orig(o);
    };
    const s = await settle(d, { timeoutMs: 400 });
    expect(s.xml).toContain('Home item 0');
    expect(s.parsed?.elements.length).toBeGreaterThan(0);
  });

  it('qa_act tap reports an observation failure and keeps the stored snapshot', async () => {
    h = await harness('act-dumpfail');
    const d = new FakeDriver(buttonScreen('Home', 6));
    const id = await h.start(d);
    await h.call('qa_snapshot', { sessionId: id });
    const b = breakableDumps(d, 'WDA GET /source timed out after 1500ms');
    d.onTap = () => b.breakNow();
    const r = await h.call('qa_act', { sessionId: id, action: 'tap', target: { text: 'Home item 2' }, timeoutMs: 1000 });
    const s = structured(r);
    expect(s.ok).toBe(false);
    expect(s.failureCode).toBe('SNAPSHOT_FAILED');
    expect(s.changedState).toBe(true);
    expect(s.removed).toBeUndefined();
    expect(textOf(r)).toContain('observing the result failed');
    const session = h.sessions.get(id)!;
    // Never replaced by an empty snapshot from the failed read.
    expect(session.lastSnapshot?.fullByRef.size).toBeGreaterThan(0);
    // A failed /source read is a failed tree dump: visual-fallback for this screen.
    expect(session.mode).toBe('visual-fallback');
  }, 20_000);

  it('a flow step whose settle never read a tree fails with SNAPSHOT_FAILED', async () => {
    h = await harness('flow-dumpfail');
    const d = new FakeDriver(buttonScreen('Home', 6));
    const id = await h.start(d);
    await h.call('qa_snapshot', { sessionId: id });
    const b = breakableDumps(d, 'uiautomator dump failed');
    d.onTap = () => b.breakNow();
    const run = structured(
      await h.call('qa_flow_run', { sessionId: id, flowYaml: 'name: df\nsteps:\n  - tap: "Home item 2"\n  - tap: "Home item 3"\n' }),
    );
    expect(run.passed).toBe(false);
    expect(run.failureCode).toBe('SNAPSHOT_FAILED');
    expect(run.failedAtStep).toBe(0);
  }, 30_000);
});

describe('no-change budget', () => {
  async function tapLoop(pattern: boolean[]): Promise<string[]> {
    h = await harness('nochange');
    const d = new FakeDriver(buttonScreen('Home', 5));
    let screen = 0;
    const id = await h.start(d);
    await h.call('qa_snapshot', { sessionId: id });
    const out: string[] = [];
    for (const changes of pattern) {
      d.onTap = changes
        ? () => {
            screen++;
            d.xml = buttonScreen(`S${screen}`, 5);
          }
        : undefined;
      const s = structured(await h.call('qa_act', { sessionId: id, action: 'tap', target: { x: 500, y: 220 } }));
      out.push(s.ok === false ? String(s.failureCode) : `changed=${s.changed}`);
    }
    return out;
  }

  it('a no-change tap between screen changes never exhausts the budget', async () => {
    const out = await tapLoop([true, false, true, false, true, false, true, false]);
    expect(out).not.toContain('BUDGET_EXHAUSTED');
  }, 60_000);

  it('three no-change taps in a row still stop the session', async () => {
    const out = await tapLoop([true, false, false, false, true]);
    expect(out.slice(0, 4)).toEqual(['changed=true', 'changed=false', 'changed=false', 'changed=false']);
    expect(out[4]).toBe('BUDGET_EXHAUSTED');
  }, 60_000);

  it('scroll untilVisible that finds its target restarts the count', async () => {
    h = await harness('nochange-scroll');
    const d = new FakeDriver(buttonScreen('Home', 5));
    const id = await h.start(d);
    await h.call('qa_snapshot', { sessionId: id });
    const session = h.sessions.get(id)!;
    for (let i = 0; i < 2; i++) await h.call('qa_act', { sessionId: id, action: 'tap', target: { x: 500, y: 220 } });
    expect(session.counters.noChangeActions).toBe(2);
    const s = structured(
      await h.call('qa_act', { sessionId: id, action: 'scroll', direction: 'down', untilVisible: { text: 'Home item 1' } }),
    );
    expect(s.untilVisibleFound).toBe(true);
    expect(session.counters.noChangeActions).toBe(0);
  }, 60_000);
});

describe('flow steps and the soft keyboard', () => {
  const kbScreen = (bottom: NodeSpec): string => {
    const nodes: NodeSpec[] = [{ cls: 'android.widget.EditText', text: '', id: 'com.example.app:id/email', bounds: [40, 200, 1040, 280] }];
    for (let i = 0; i < 14; i++)
      nodes.push({
        cls: 'android.widget.TextView',
        text: `Row ${i}`,
        id: `com.example.app:id/r${i}`,
        bounds: [40, 300 + i * 60, 1040, 350 + i * 60],
      });
    nodes.push(bottom);
    return dump(nodes);
  };
  const keyboardUp = (d: FakeDriver, canHide = true) => {
    d.ime = true;
    d.imeRect = [0, 1200, 1080, 1920];
    if (canHide)
      (d as FakeDriver & { hideKeyboard: () => Promise<boolean> }).hideKeyboard = async () => {
        d.rec('hideKeyboard');
        d.ime = false;
        return true;
      };
  };
  const order = (d: FakeDriver) => d.calls.filter((c) => ['tapXY', 'pressXY', 'hideKeyboard', 'inputText'].includes(c.m)).map((c) => c.m);

  it('a flow tap under the keyboard hides it first, then taps the element', async () => {
    h = await harness('kbflow-tap');
    const d = new FakeDriver(
      kbScreen({ cls: 'android.widget.Button', text: 'Sign in', id: 'com.example.app:id/sign_in', bounds: [40, 1500, 1040, 1600] }),
    );
    keyboardUp(d);
    const id = await h.start(d);
    const run = structured(await h.call('qa_flow_run', { sessionId: id, flowYaml: 'name: kb\nsteps:\n  - tap: "Sign in"\n' }));
    expect(run.passed).toBe(true);
    expect(order(d)).toEqual(['hideKeyboard', 'pressXY']);
    expect(d.got('pressXY')[0].a.slice(0, 2)).toEqual([540, 1550]);
  }, 30_000);

  it('a flow tap the keyboard covers and cannot hide fails with KEYBOARD_OBSTRUCTION and taps nothing', async () => {
    h = await harness('kbflow-blocked');
    const d = new FakeDriver(
      kbScreen({ cls: 'android.widget.Button', text: 'Sign in', id: 'com.example.app:id/sign_in', bounds: [40, 1500, 1040, 1600] }),
    );
    keyboardUp(d, false);
    const id = await h.start(d);
    const run = structured(await h.call('qa_flow_run', { sessionId: id, flowYaml: 'name: kb\nsteps:\n  - tap: "Sign in"\n' }));
    expect(run.passed).toBe(false);
    expect(run.failureCode).toBe('KEYBOARD_OBSTRUCTION');
    expect(d.got('pressXY')).toHaveLength(0);
  }, 30_000);

  it('inputText into a field under the keyboard hides it before the focus tap', async () => {
    h = await harness('kbflow-into');
    const d = new FakeDriver(
      kbScreen({ cls: 'android.widget.EditText', text: '', desc: 'Note', id: 'com.example.app:id/note', bounds: [40, 1500, 1040, 1600] }),
    );
    keyboardUp(d);
    const id = await h.start(d);
    const run = structured(
      await h.call('qa_flow_run', {
        sessionId: id,
        flowYaml: 'name: kb\nsteps:\n  - inputText:\n      into: "Note"\n      text: "hello"\n',
      }),
    );
    expect(run.passed).toBe(true);
    expect(order(d)).toEqual(['hideKeyboard', 'tapXY', 'inputText']);
    expect(d.got('tapXY')[0].a).toEqual([540, 1550]);
  }, 30_000);
});

describe('qa_act wait checks the screen', () => {
  it('a `for` that names no element is INVALID_ARGUMENT (an unknown key is dropped by the schema)', async () => {
    h = await harness('wait-invalid');
    const d = new FakeDriver(buttonScreen('Loading', 6));
    const id = await h.start(d);
    for (const f of [{ label: 'Loading item 0', gone: true }, { gone: true }, {}, { settled: false }]) {
      const s = structured(await h.call('qa_act', { sessionId: id, action: 'wait', for: f, timeoutMs: 3000 }));
      expect(s.ok, JSON.stringify(f)).toBe(false);
      expect(s.failureCode).toBe('INVALID_ARGUMENT');
    }
    expect(d.got('dumpXml')).toHaveLength(0);
  });

  it('a short timeoutMs still reads the screen once', async () => {
    h = await harness('wait-short');
    const d = new FakeDriver(buttonScreen('Loading', 6));
    const id = await h.start(d);
    const found = structured(await h.call('qa_act', { sessionId: id, action: 'wait', for: { text: 'Loading item 0' }, timeoutMs: 0 }));
    expect(found).toMatchObject({ ok: true, found: true });
    const stillThere = structured(
      await h.call('qa_act', { sessionId: id, action: 'wait', for: { text: 'Loading item 0', gone: true }, timeoutMs: 100 }),
    );
    expect(stillThere).toMatchObject({ ok: false, failureCode: 'ASSERTION_FAILED' });
    const gone = structured(await h.call('qa_act', { sessionId: id, action: 'wait', for: { text: 'Nope', gone: true }, timeoutMs: 0 }));
    expect(gone).toMatchObject({ ok: true, gone: true });
  });

  it('a wait whose screen read fails reports SNAPSHOT_FAILED, not a verdict', async () => {
    h = await harness('wait-readfail');
    const d = new FakeDriver(buttonScreen('Loading', 6));
    const id = await h.start(d);
    breakableDumps(d, 'uiautomator dump failed').breakNow();
    const s = structured(
      await h.call('qa_act', { sessionId: id, action: 'wait', for: { text: 'Loading item 0', gone: true }, timeoutMs: 0 }),
    );
    expect(s).toMatchObject({ ok: false, failureCode: 'SNAPSHOT_FAILED' });
    const settled = structured(await h.call('qa_act', { sessionId: id, action: 'wait', timeoutMs: 300 }));
    expect(settled).toMatchObject({ ok: false, failureCode: 'SNAPSHOT_FAILED' });
  });
});

describe('qa_act wait by native selector', () => {
  const sel = { using: 'accessibility id', value: 'banner' };
  async function withExists(name: string, exists: (using: string, value: string) => Promise<boolean>) {
    h = await harness(name);
    const d = new FakeDriver(buttonScreen('Home', 3));
    (d as unknown as { existsBySelector: typeof exists }).existsBySelector = exists;
    return { id: await h.start(d) };
  }

  it('a WDA that cannot answer is WDA_UNREACHABLE, never gone:true', async () => {
    const { id } = await withExists('wait-native-down', async () => {
      throw new Error('WDA unreachable: fetch failed');
    });
    const s = structured(await h!.call('qa_act', { sessionId: id, action: 'wait', for: { selector: sel, gone: true }, timeoutMs: 1000 }));
    expect(s).toMatchObject({ ok: false, failureCode: 'WDA_UNREACHABLE' });
  });

  it('a selector WDA rejects is INVALID_SELECTOR', async () => {
    const { id } = await withExists('wait-native-invalid', async () => {
      throw new Error('invalid selector: WDA rejected predicate string=name ==');
    });
    const s = structured(await h!.call('qa_act', { sessionId: id, action: 'wait', for: { selector: sel }, timeoutMs: 1000 }));
    expect(s).toMatchObject({ ok: false, failureCode: 'INVALID_SELECTOR' });
  });

  it('timeoutMs 0 still checks once', async () => {
    let calls = 0;
    const { id } = await withExists('wait-native-zero', async () => {
      calls++;
      return true;
    });
    const s = structured(await h!.call('qa_act', { sessionId: id, action: 'wait', for: { selector: sel }, timeoutMs: 0 }));
    expect(s).toMatchObject({ ok: true, found: true });
    expect(calls).toBe(1);
  });
});

describe('target.index', () => {
  async function twoDeletes() {
    h = await harness('index');
    const nodes: NodeSpec[] = [0, 1].map((i) => ({
      cls: 'android.widget.Button',
      text: 'Delete',
      id: `com.example.app:id/del${i}`,
      bounds: [40, 200 + i * 100, 1040, 280 + i * 100],
    }));
    for (let i = 0; i < 14; i++)
      nodes.push({
        cls: 'android.widget.TextView',
        text: `Row ${i}`,
        id: `com.example.app:id/r${i}`,
        bounds: [40, 500 + i * 60, 1040, 550 + i * 60],
      });
    const d = new FakeDriver(dump(nodes));
    const id = await h.start(d);
    await h.call('qa_snapshot', { sessionId: id });
    d.calls = [];
    return { d, id };
  }
  const taps = (d: FakeDriver) => d.calls.filter((c) => c.m === 'tapXY' || c.m === 'pressXY');

  it('an index past the matches is ELEMENT_NOT_FOUND naming the match count, and taps nothing', async () => {
    const { d, id } = await twoDeletes();
    const r = await h!.call('qa_act', { sessionId: id, action: 'tap', target: { text: 'Delete', index: 5 } });
    expect(structured(r)).toMatchObject({ ok: false, failureCode: 'ELEMENT_NOT_FOUND' });
    expect(textOf(r)).toContain('2 element(s) matched');
    expect(taps(d)).toHaveLength(0);
  });

  it('a negative or fractional index is INVALID_ARGUMENT', async () => {
    const { d, id } = await twoDeletes();
    for (const index of [-1, 0.5]) {
      const s = structured(await h!.call('qa_act', { sessionId: id, action: 'tap', target: { text: 'Delete', index } }));
      expect(s, String(index)).toMatchObject({ ok: false, failureCode: 'INVALID_ARGUMENT' });
    }
    expect(taps(d)).toHaveLength(0);
  });

  it('an index in range taps that match', async () => {
    const { d, id } = await twoDeletes();
    const s = structured(await h!.call('qa_act', { sessionId: id, action: 'tap', target: { text: 'Delete', index: 1 } }));
    expect(s.ok).toBe(true);
    expect(taps(d)[0].a.slice(0, 2)).toEqual([540, 340]);
  });
});

describe('scroll untilVisible bounds', () => {
  it('clamps maxScrolls with a note and stops at the time limit', async () => {
    h = await harness('scroll-bound');
    let n = 0;
    const d = new FakeDriver(buttonScreen('Feed0', 6));
    // Every swipe "takes" 20 s of wall clock, so the time limit is reached after a few swipes.
    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    d.onSwipe = () => {
      n++;
      offset += 20_000;
      d.xml = buttonScreen(`Feed${n}`, 6);
    };
    const id = await h.start(d);
    const r = await h.call('qa_act', {
      sessionId: id,
      action: 'scroll',
      direction: 'down',
      untilVisible: { text: 'never' },
      maxScrolls: 40,
      timeoutMs: 1000,
    });
    const s = structured(r);
    expect(String(s.notes)).toContain(`maxScrolls 40 clamped to ${SCROLL_MAX_SCROLLS}`);
    expect(s.untilVisibleFound).toBe(false);
    expect(s.scrollTimedOut).toBe(true);
    expect(n).toBe(Math.ceil(SCROLL_UNTIL_VISIBLE_MAX_MS / 20_000));
    expect(String(s.warnings)).toContain('scroll limit was reached');
  }, 30_000);
});
