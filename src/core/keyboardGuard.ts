// Soft keyboard obstruction guard (shared by qa_act and the flow runner). The IME window is not in
// the app's UI dump, so a tap on a point under the keyboard would land on a KEY (typing a stray
// character, or leaving focus in the previous field). When a known keyboard frame covers the target,
// hide the keyboard, re-resolve the target and proceed only when it is uncovered.

import type { Driver } from '../drivers/Driver.js';
import { sleepOrCancel } from '../lib/abortScope.js';
import { noteScreenMutation, snapshotNow } from '../snapshot/fresh.js';
import type { Session } from '../session/store.js';
import { reresolveRef, resolveTarget, type Point, type ResolveError } from './target.js';

/** A reported IME frame taller than this fraction of the screen is not a keyboard rect (older
 * builds size the IME window near full-screen; accessory bars/suggestion strips can inflate it),
 * so it is treated as UNKNOWN rather than as "the keyboard covers everything". */
export const IME_MAX_HEIGHT_FRACTION = 0.55;
/** Warning attached when the keyboard is up but its area could not be determined. */
export const IME_UNKNOWN_AREA_WARNING = 'keyboard is up; could not determine its area; tapped without hiding it';

export type Rect = [number, number, number, number];

/** Keyboard state for the obstruction check: shown? and, when KNOWN, where. `rect` is absent
 * when the backend cannot report a plausible frame. Callers must not guess (a bottom-40%
 * guess hid the keyboard for targets that were actually above it: accessory bars, chips). */
export async function keyboardArea(d: Driver): Promise<{ shown: boolean; rect?: Rect }> {
  let frame: Rect | null;
  if (d.imeState) {
    // One round trip for shown + frame (Android: one adb shell; WDA: one keyboard lookup).
    const st = await d.imeState().catch(() => ({ shown: false, frame: null }));
    if (!st.shown) return { shown: false };
    frame = st.frame;
  } else {
    if (!(await d.imeShown().catch(() => false))) return { shown: false };
    frame = d.imeFrame ? await d.imeFrame().catch(() => null) : null;
  }
  if (!frame) return { shown: true };
  const size = await d.screenSize().catch(() => null);
  if (size && frame[3] - frame[1] > size.height * IME_MAX_HEIGHT_FRACTION) return { shown: true };
  return { shown: true, rect: frame };
}

export function inRect(r: Rect | undefined, x: number, y: number): boolean {
  return !!r && x >= r[0] && x < r[2] && y >= r[1] && y < r[3];
}

type TargetArg = Parameters<typeof resolveTarget>[1];

/** After the keyboard hid, the layout may shift: re-find the SAME node (class/id/text/desc,
 * nearest to its old position) in a fresh dump (core/target.ts reresolveRef). */
async function reresolveAfterKeyboard(session: Session, t: Point, target: TargetArg): Promise<Point | ResolveError> {
  noteScreenMutation(session); // the keyboard hid: the stored snapshot is stale
  if (!t.ref || !target?.ref) return resolveTarget(session, target); // text/id re-dump + re-match
  const old = session.lastSnapshot?.fullByRef.get(t.ref);
  if (!old) {
    await snapshotNow(session, session.driver!);
    return { error: `${t.ref} is no longer on screen after hiding the keyboard; re-run qa_snapshot.` };
  }
  return reresolveRef(session, t.ref, old, { context: ' after hiding the keyboard' });
}

/** Is the resolved target a key of the on-screen keyboard (WDA: an XCUIElementTypeKey, or any
 *  node inside the XCUIElementTypeKeyboard)? Such a tap is deliberate typing, not an obstruction. */
export function isKeyboardKey(session: Session, t: Point): boolean {
  const snap = session.lastSnapshot;
  const node = t.ref ? snap?.fullByRef.get(t.ref) : undefined;
  if (!snap || !node) return false;
  if (/^XCUIElementType(?:Key|Keyboard)$/.test(node.cls)) return true;
  return snap.allNodes.some((m) => m.cls === 'XCUIElementTypeKeyboard' && m.dfs < node.dfs && m.subtreeEnd >= node.dfs);
}

/** The guard refused the tap (failure code KEYBOARD_OBSTRUCTION). `extra` holds the structured
 *  fields qa_act adds to its error result. */
export interface KeyboardBlocked {
  blocked: { what: string; changedState: boolean; nextSteps: string[]; extra: Record<string, unknown> };
}

export interface KeyboardClear {
  t: Point;
  imeUp: boolean;
  warning?: string;
  hidKeyboard?: boolean;
}

const HIDE_KEYBOARD_STEP =
  'Dismiss the keyboard (qa_clear_overlay strategy:"hide_keyboard", or press enter to submit), scroll the target above it, then retry.';

/** A tap on a point under the soft keyboard lands on a KEY (typing a stray character).
 * Only when a KNOWN keyboard frame contains the target's center: hide the keyboard (never a
 * blind BACK), re-resolve the target, and proceed when it is uncovered, else blocked
 * (KEYBOARD_OBSTRUCTION). When the frame is UNKNOWN (no/implausible frame) the keyboard is NOT
 * hidden: the tap proceeds with a warning. Returns the (possibly re-resolved) point, whether the
 * IME is up at tap time, and an optional warning for the result. */
export async function guardKeyboard(session: Session, d: Driver, t: Point, target: TargetArg): Promise<KeyboardClear | KeyboardBlocked> {
  const kb = await keyboardArea(d);
  if (!kb.shown) return { t, imeUp: false };
  if (!kb.rect) return { t, imeUp: true, warning: IME_UNKNOWN_AREA_WARNING };
  if (!inRect(kb.rect, t.x, t.y)) return { t, imeUp: true };
  const hid = d.hideKeyboard ? await d.hideKeyboard().catch(() => false) : false;
  if (!hid) {
    return {
      blocked: {
        what: `Target at (${t.x},${t.y}) is covered by the soft keyboard and this backend could not hide it. Nothing was tapped.`,
        changedState: false,
        nextSteps: [HIDE_KEYBOARD_STEP],
        extra: { blockedByOverlay: true, obstructedBy: { type: 'keyboard', bounds: kb.rect } },
      },
    };
  }
  await sleepOrCancel(300); // let the layout reflow after the IME hides
  const again = await reresolveAfterKeyboard(session, t, target);
  if ('error' in again)
    return {
      blocked: {
        what: `The soft keyboard was hidden (it covered the target), but ${again.error} Nothing was tapped.`,
        changedState: true,
        nextSteps: ['Run qa_snapshot to see the screen with the keyboard hidden, then retry.'],
        extra: { keyboardHidden: true },
      },
    };
  const after = await keyboardArea(d);
  if (after.shown && after.rect && inRect(after.rect, again.x, again.y)) {
    return {
      blocked: {
        what: `The soft keyboard was hidden, but the target at (${again.x},${again.y}) is still covered by it. Nothing was tapped.`,
        changedState: true,
        nextSteps: [HIDE_KEYBOARD_STEP],
        extra: { blockedByOverlay: true, keyboardHidden: true, obstructedBy: { type: 'keyboard', bounds: after.rect } },
      },
    };
  }
  return {
    t: again,
    imeUp: after.shown,
    hidKeyboard: true,
    ...(after.shown && !after.rect ? { warning: IME_UNKNOWN_AREA_WARNING } : {}),
  };
}
