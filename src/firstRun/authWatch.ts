// Did the login go through? Pure helpers the first-run runner uses after it presses the submit
// button: is the same form still up, is the app still loading, did it refuse the data. PURE: they
// read an observed screen, never the device.

import { subtreeLabel, type RawNode } from '../snapshot/parse.js';
import type { SnapshotElement } from '../drivers/Driver.js';
import { classifyCurrentScreen, requiredInputsFor } from './classifyScreen.js';
import { isSubmitLabel, SIGN_IN_LINK_EXACT, type AuthIntent } from './authStateMachine.js';
import type { InputRequirement, ScreenPurpose } from './types.js';

/** What the helpers need of an observation. */
export interface WatchedScreen {
  elements: SnapshotElement[];
  visibleText: string;
  foreground: string;
  nodes?: RawNode[];
  /** The UI tree could not be read (different from a tree that is empty). */
  dumpFailed?: boolean;
}

/** A form as it was when its submit button was pressed. */
export interface AuthSubmission {
  at: number;
  intent: AuthIntent;
  /** A password went with it (false: the email step of a two-step login). */
  secure: boolean;
  hadConfirm: boolean;
  fieldIds: string[];
  fieldCount: number;
  labels: Set<string>;
  text: string;
  /** The app the form was in (a web login can live in a browser tab). */
  owner: string;
  /** The form itself was drawn by a web page whose fields could be read: when that page goes blank,
   *  it is loading or broken. A native form that gives way to a web view did go away. */
  inCanvas: boolean;
  /** The app was seen refusing the data (kept: a snackbar or an alert goes away). */
  rejected?: boolean;
}

const LOGIN_COPY = /\b(sign\s?in|log\s?in)\b/i;
const REGISTER_COPY = /\b(sign\s?up|register|create\s+(an?\s+|your\s+)?account)\b/i;

const PIN_COPY = /\b(?:pin|pass\s?code|unlock\s+code|security\s+question)\b/i;

/** After a login the app asks for a different secret (a PIN, a passcode): past the login form, but
 *  nothing Swipium has a value for. */
export function asksForAnotherSecret(s: WatchedScreen, sub: AuthSubmission): boolean {
  // A home that offers to set one up is not asking for it.
  return !hasControl(s, SIGN_OUT) && PIN_COPY.test(s.visibleText) && !PIN_COPY.test(sub.text) && !LOGIN_COPY.test(s.visibleText);
}

const SIGN_OUT = /^(?:log|sign)\s?out$/i;
const RETRY = /^(?:retry|try again|reload|refresh)$/i;
const SIGN_IN_AGAIN = /^(?:log|sign)\s?in again$/i;
const hasControl = (s: WatchedScreen, re: RegExp) => s.elements.some((e) => e.clickable && re.test((e.text || e.label || '').trim()));

const ownerOf = (foreground: string) => foreground.split('/')[0];

const isSecret = (f: InputRequirement) => f.field === 'password' || f.field === 'confirm_password';
const fieldId = (f: InputRequirement) => (f.locator?.strategy === 'id' ? (f.locator.value ?? '') : '');

/** The fixed words of a screen: field values and hints left out, so typing doesn't change them. */
function staticLabels(elements: SnapshotElement[]): Set<string> {
  const fields = new Set(requiredInputsFor(elements).map((f) => f.ref));
  return new Set(
    elements
      .filter((e) => !fields.has(e.ref))
      .map((e) => (e.label || e.text || '').trim().toLowerCase())
      .filter(Boolean),
  );
}

export function captureSubmission(s: WatchedScreen, intent: AuthIntent, at = Date.now()): AuthSubmission {
  const fields = requiredInputsFor(s.elements);
  const canvases = (s.nodes ?? []).filter((n) => CANVAS_CLS.test(n.cls));
  return {
    at,
    intent,
    secure: fields.some(isSecret),
    hadConfirm: fields.some((f) => f.field === 'confirm_password'),
    fieldIds: fields.map(fieldId),
    fieldCount: fields.length,
    labels: staticLabels(s.elements),
    text: s.visibleText,
    owner: ownerOf(s.foreground),
    inCanvas: fields.some(
      (f) => !!f.bounds && canvases.some((c) => c.bounds.every((v, i) => (i < 2 ? v <= f.bounds![i] : v >= f.bounds![i]))),
    ),
  };
}

/** The submit handed over to another app (a browser tab for single sign-on). */
export function movedToAnotherApp(s: WatchedScreen, sub: AuthSubmission): boolean {
  const now = ownerOf(s.foreground);
  return !!now && now !== 'unknown' && sub.owner !== 'unknown' && now !== sub.owner;
}

/** Is the form that was submitted still on screen? A later step of the same flow (the password after
 *  the email, "confirm your password", the login after a sign-up) is not. */
export function stillOnForm(s: WatchedScreen, sub: AuthSubmission): boolean {
  const fields = requiredInputsFor(s.elements);
  if (!fields.length) return false;
  const secure = fields.some(isSecret);
  if (secure !== sub.secure) return false;
  if (!sub.hadConfirm && fields.some((f) => f.field === 'confirm_password')) return false;
  const now = staticLabels(s.elements);
  const kept = [...sub.labels].filter((l) => now.has(l)).length;
  const sameWords = !sub.labels.size || kept / sub.labels.size >= 0.5;
  if (sub.intent === 'login' && sub.secure) {
    // Any password form right after a login is the login, whatever changed around it, unless the
    // screen now asks for something else (a code, a new password).
    if (sameWords) return true;
    if (asksForAnotherSecret(s, sub)) return false;
    const purpose = classifyCurrentScreen(s).purpose;
    return purpose !== 'otp_or_email_verification' && !(purpose === 'credential_setup' && !LOGIN_COPY.test(s.visibleText));
  }
  const toLogin =
    REGISTER_COPY.test(sub.text) && !REGISTER_COPY.test(s.visibleText) && LOGIN_COPY.test(s.visibleText) && sub.intent === 'create_account';
  if (toLogin) return false;
  const ids = fields.map(fieldId);
  const sameFields = fields.length === sub.fieldCount && ids.every((id, i) => id === sub.fieldIds[i]);
  return sameFields && sameWords;
}

const BUSY_CLS = /ProgressBar|ActivityIndicator|Lottie/i;
const BUSY_TEXT = /^\s*(?:loading|please wait|signing (?:you )?in|logging (?:you )?in|just a (?:moment|second)|cargando)\b/i;
/** Screens that are a destination: a spinner on them is content loading, not the login. */
const REACHED: ReadonlySet<ScreenPurpose> = new Set([
  'home',
  'feature',
  'settings',
  'onboarding',
  'paywall',
  'permissions_prompt',
  'otp_or_email_verification',
  'error',
]);

export function hasBusyIndicator(s: WatchedScreen): boolean {
  return (s.nodes ?? []).some((n) => BUSY_CLS.test(n.cls) || n.attrs.indeterminate === 'true' || BUSY_TEXT.test(n.text || n.desc));
}

const CANVAS_CLS = /WebView|SurfaceView|TextureView/i;

/** Nothing readable, but a web view or a canvas draws the screen: it may show anything. */
export function isUnreadableCanvas(s: WatchedScreen): boolean {
  return !s.elements.some((e) => e.clickable || (e.text || e.label || '').trim()) && (s.nodes ?? []).some((n) => CANVAS_CLS.test(n.cls));
}

/** A blank tree, a few words with nothing to act on (a splash, "Preparing your workspace"), or a
 *  spinner with hardly anything else. */
export function isLoadingScreen(s: WatchedScreen): boolean {
  if (s.dumpFailed) return false;
  if (!s.elements.some((e) => e.clickable || (e.text || e.label || '').trim())) return true;
  if (!s.elements.some((e) => e.clickable || e.role === 'scrollable') && s.elements.length <= 3)
    return hasBusyIndicator(s) || !REACHED.has(classifyCurrentScreen(s).purpose);
  if (!hasBusyIndicator(s) || s.elements.filter((e) => e.clickable).length > 2) return false;
  return !REACHED.has(classifyCurrentScreen(s).purpose);
}

// The app refused the DATA (a tester's problem) vs. something else went wrong (the app's problem).
const REJECTED =
  /\b(?:(?:invalid|incorrect|(?<!went\s)wrong|unknown|bad)\s+(?:\w+\s+){0,3}?(?:e-?mail|password|passcode|credentials?|log\s?in|user\s?name|user|account|details)|(?:e-?mail|password|credentials?|user\s?name|account|user)\b[^.!?\n]{0,40}?\b(?:(?:is|are|was|were)\s+(?:invalid|incorrect|wrong|not\s+(?:valid|correct|recogni[sz]ed|registered|found))|(?:do(?:es)?\s?n[o']?t|did\s?n[o']?t|do(?:es)?\s+not|did\s+not)\s+(?:match|exist)|not\s+found|already\s+(?:exists|registered|taken|in\s+use)|is\s+taken|too\s+(?:weak|short|common))|(?:no|could\s?n[o']t\s+find\s+(?:an?|your))\s+account|account\s+(?:(?:is|was|has\s+been)\s+)?(?:locked|disabled|suspended)|too\s+many\s+(?:failed\s+)?attempts)/i;
const BROKEN =
  /\b(?:something\s+went\s+wrong|(?:network|server|connection|internal|unexpected|unknown)\s+error|error|failed|failure|time(?:d)?\s?out|(?:down\s+for|under)\s+maintenance|offline|no\s+(?:internet|connection)|try\s+again|(?:could\s?n[o']t|could\s+not|can\s?not|can't|unable\s+to)\s+(?:reach|connect|load|log|sign|complete|process))\b/i;

function newMatch(re: RegExp, now: string, before: string): boolean {
  const all = new RegExp(re.source, 'gi');
  const old = new Set([...before.matchAll(all)].map((m) => m[0].toLowerCase()));
  return [...now.matchAll(all)].some((m) => !old.has(m[0].toLowerCase()));
}

/** Copy that was not there before the submit and says the credentials were refused. */
export function showsRejection(text: string, sub: AuthSubmission): boolean {
  return newMatch(REJECTED, text, sub.text);
}

/** Copy that was not there before the submit and says the app failed. */
export function showsFailure(text: string, sub: AuthSubmission): boolean {
  return newMatch(BROKEN, text, sub.text);
}

/** The form's submit button when it is greyed out. React Native and iOS report it as not clickable,
 *  so it is looked up in the raw tree. */
export function disabledSubmit(s: WatchedScreen, intent: AuthIntent): RawNode | undefined {
  const all = s.nodes ?? [];
  return all.find((n) => !n.enabled && isSubmitLabel(subtreeLabel(n, all).trim(), intent));
}

const ACK_LABEL = /^(?:ok|okay|got it|close|dismiss|aceptar|cerrar|entendido|fermer|schlie\u00dfen|fechar)$/i;

/** A message over the app: a few words, no field, at most two controls. */
function isMessage(s: WatchedScreen): boolean {
  if (requiredInputsFor(s.elements).length) return false;
  const controls = s.elements.filter((e) => e.clickable).length;
  return controls > 0 && controls <= 2 && s.elements.length <= 5;
}

/** The only control of a message, when it just closes it (what iosAlertCancel is for iOS alerts). */
export function messageAck(s: WatchedScreen): SnapshotElement | undefined {
  if (!isMessage(s)) return undefined;
  const controls = s.elements.filter((e) => e.clickable);
  return controls.length === 1 && ACK_LABEL.test((controls[0].text || controls[0].label || '').trim()) ? controls[0] : undefined;
}

/** A message that says the app failed, whatever other words it has ("Could not load your profile"
 *  reads as a home). */
export function isFailureMessage(s: WatchedScreen, sub: AuthSubmission): boolean {
  if (!isMessage(s) || !showsFailure(s.visibleText, sub)) return false;
  return hasControl(s, RETRY) || !hasControl(s, SIGN_OUT); // "Error log" next to "Log out" is a small home
}

/** An error with a way to try again on a fuller screen ("No internet connection" over the tabs). */
export function offersRetry(s: WatchedScreen, sub: AuthSubmission): boolean {
  return hasControl(s, RETRY) && showsFailure(s.visibleText, sub);
}

/** After a login: is this the way in again (a form sent earlier, a password field, a plain "Sign in"
 *  control)? "Sign in to Google Calendar" or an email field of a signed-in screen is not. */
export function isSignInAgain(s: WatchedScreen, sent: AuthSubmission[]): boolean {
  return (
    requiredInputsFor(s.elements).some(isSecret) ||
    sent.some((f) => stillOnForm(s, f)) ||
    hasControl(s, SIGN_IN_AGAIN) ||
    s.elements.some((e) => SIGN_IN_LINK_EXACT.test(e.label || e.text || ''))
  );
}
