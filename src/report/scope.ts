// "Tested: launch and login. Not covered: the rest of the app." One line at the top of every report,
// so a SHIP is never read as "the whole app works". Built from the outcomes that count (latest
// attempt per workflow). It says "not covered", because "not tested" is the verdict of a run that
// never exercised the app. Only Swipium's own checks are "tested"; agent notes are listed apart.

export interface ReportScope {
  tested: string[];
  /** Ran and did not pass (failed, or blocked before it could). */
  notPassed: string[];
  /** Workflows only an agent note speaks for. */
  agentNotes: string[];
  text: string;
}

interface ScopeNote {
  workflow: string;
  outcome: string;
  origin?: string;
  source?: string;
}

const NAMES: Record<string, string> = { launch_smoke: 'launch', first_run: 'first run', login: 'login', create_account: 'sign-up' };
const MAX_NAMES = 5;

function list(names: string[]): string {
  const shown = names.slice(0, MAX_NAMES);
  const more = names.length - shown.length;
  const all = more > 0 ? [...shown, `${more} more`] : shown;
  return all.length < 2 ? (all[0] ?? '') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`;
}

/** `notes`: the outcomes that count (latestAttempts). `screensExplored`: guided exploration, if any. */
export function reportScope(notes: ScopeNote[], screensExplored = 0): ReportScope {
  const isAgent = (n: ScopeNote) => n.source === 'qa_note' || n.origin === 'agent';
  const own = notes.filter((n) => !isAgent(n) && n.origin !== 'explore' && n.origin !== 'flow_note');
  const name = (n: ScopeNote) =>
    n.origin === 'flow' ? `flow "${n.workflow}"` : Object.prototype.hasOwnProperty.call(NAMES, n.workflow) ? NAMES[n.workflow] : n.workflow;
  const uniq = (xs: string[]) => [...new Set(xs)];
  const failedName = (n: ScopeNote) => n.outcome === 'fail' || n.outcome === 'blocked';
  const notPassed = uniq(own.filter(failedName).map(name));
  const tested = uniq(own.filter((n) => n.outcome === 'pass').map(name)).filter((n) => !notPassed.includes(n));
  // The login is part of the first run: name the login, and the first run only when it differs.
  for (const xs of [tested, notPassed]) {
    if (xs.some((x) => x === NAMES.login || x === NAMES.create_account) && xs.includes(NAMES.first_run))
      xs.splice(xs.indexOf(NAMES.first_run), 1);
  }
  if (screensExplored > 0) tested.push(`${screensExplored} explored screen${screensExplored === 1 ? '' : 's'}`);
  const agentNotes = uniq(notes.filter((n) => isAgent(n) && n.outcome !== 'not_applicable').map((n) => n.workflow));
  const text = [
    `Tested: ${tested.length ? list(tested) : 'nothing'}.`,
    notPassed.length ? `Tried, did not pass: ${list(notPassed)}.` : '',
    'Not covered: the rest of the app.',
    agentNotes.length ? `Agent notes, not checked by Swipium: ${list(agentNotes)}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return { tested, notPassed, agentNotes, text };
}
