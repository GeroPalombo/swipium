// Per-platform readiness for `swipium verify` and the end of `swipium init --apply`, derived from
// qa_doctor's structured result: is Android usable, and is iOS fully automated, visual only, or not
// available here. Pure: no process or device access.

import { wdaInstallCommand } from '../lib/wda.js';

/** A failed qa_doctor check that keeps a platform from being usable. */
export interface PlatformProblem {
  name: string;
  detail: string;
  fix?: string;
}

export interface AndroidStatus {
  /** unverified: a device is online that may be a phone (Swipium refuses those) and there is no AVD. */
  status: 'ready' | 'unverified' | 'not_ready';
  detail: string;
  missing: PlatformProblem[];
}

export interface IosStatus {
  /** full: WebDriverAgent runs or is installed. visual_only: no WebDriverAgent that qa_wda setup can
   *  use. unavailable: this OS has no iOS Simulator. */
  status: 'full' | 'visual_only' | 'not_ready' | 'unavailable';
  detail: string;
  missing: PlatformProblem[];
  /** visual_only: the shell command that installs WebDriverAgent. */
  installCommand?: string;
}

export interface PlatformStatus {
  android: AndroidStatus;
  ios: IosStatus;
}

interface DoctorRow {
  name?: string;
  ok?: boolean;
  optional?: boolean;
  detail?: string;
  fix?: string;
  platform?: string;
}

/** The parts of qa_doctor's structuredContent this module reads. */
export interface DoctorResult {
  checks?: DoctorRow[];
  platformReady?: { android?: boolean | null; ios?: boolean | null };
  devicesOnline?: string[];
  avds?: string[];
  wda?: { status?: { ready?: boolean }; setupProject?: string | null; installCommand?: string };
}

/** Failed required rows of one platform, minus the ones that only repeat an earlier failure
 *  (no emulator means no target; no Xcode means no simctl and no simulators). */
function missingFor(doctor: DoctorResult, platform: 'android' | 'ios'): PlatformProblem[] {
  const failed = (doctor.checks ?? []).filter((c) => c.platform === platform && c.ok === false && !c.optional);
  const names = new Set(failed.map((c) => c.name));
  const implied = (name: string | undefined): boolean =>
    (name === 'android-target' && names.has('emulator+avd')) ||
    (name === 'simctl' && names.has('xcodebuild')) ||
    (name === 'ios-simulator' && (names.has('simctl') || names.has('xcodebuild')));
  return failed
    .filter((c) => !implied(c.name))
    .map((c) => ({ name: c.name ?? 'unknown', detail: c.detail ?? '', ...(c.fix ? { fix: c.fix } : {}) }));
}

function androidStatus(doctor: DoctorResult): AndroidStatus {
  const missing = missingFor(doctor, 'android');
  if (!doctor.platformReady?.android) return { status: 'not_ready', detail: 'not set up', missing };
  const online = doctor.devicesOnline ?? [];
  const avds = doctor.avds ?? [];
  const emulator = online.find((d) => /^emulator-\d+$/.test(d));
  if (emulator) return { status: 'ready', detail: `${emulator} is online`, missing };
  if (avds.length) {
    const more = avds.length > 1 ? ` and ${avds.length - 1} more` : '';
    return { status: 'ready', detail: `AVD ${avds[0]}${more}, booted when a run needs it`, missing };
  }
  return {
    status: 'unverified',
    detail: `${online[0] ?? 'a device'} is online but there is no AVD. Swipium refuses physical phones; if that is one, create an emulator in Android Studio`,
    missing,
  };
}

function iosStatus(doctor: DoctorResult): IosStatus {
  const ready = doctor.platformReady?.ios;
  // qa_doctor leaves iOS out (null) only where there is no iOS Simulator: any OS but macOS.
  if (ready === null || ready === undefined)
    return { status: 'unavailable', detail: 'not available on this OS (the iOS Simulator needs macOS)', missing: [] };
  const missing = missingFor(doctor, 'ios');
  if (!ready) return { status: 'not_ready', detail: 'not set up', missing };
  if (doctor.wda?.status?.ready) return { status: 'full', detail: 'WebDriverAgent is running', missing };
  if (doctor.wda?.setupProject)
    return { status: 'full', detail: 'WebDriverAgent is installed; the agent starts it with qa_wda setup', missing };
  return {
    status: 'visual_only',
    detail: 'launch, screenshots and image checks',
    missing,
    installCommand: doctor.wda?.installCommand ?? wdaInstallCommand(),
  };
}

/** Undefined when the doctor result carries no per-platform verdict. */
export function platformStatus(doctor: DoctorResult | undefined): PlatformStatus | undefined {
  return doctor?.platformReady ? { android: androidStatus(doctor), ios: iosStatus(doctor) } : undefined;
}

export const androidUsable = (p: PlatformStatus): boolean => p.android.status !== 'not_ready';
export const iosUsable = (p: PlatformStatus): boolean => p.ios.status === 'full' || p.ios.status === 'visual_only';

const LABELS: Record<string, string> = {
  'emulator+avd': 'an emulator with an AVD',
  'android-target': 'an online emulator or bootable AVD',
  xcodebuild: 'Xcode',
  simctl: 'the iOS Simulator tools',
  'ios-simulator': 'an iOS simulator',
};

function notSetUp(name: string, missing: PlatformProblem[], otherUsable: boolean, fixes: boolean): string[] {
  const list = missing.map((m) => LABELS[m.name] ?? m.name).join(', ');
  const head = `${name}: not set up${otherUsable ? ` (only needed to test ${name} apps)` : ''}${list ? `. Missing: ${list}` : ''}`;
  return [head, ...(fixes && !otherUsable ? missing.filter((m) => m.fix).map((m) => `  ${LABELS[m.name] ?? m.name}: ${m.fix}`) : [])];
}

/** One short block per platform. A platform that is not set up is a single calm line when the other
 *  one works; when neither does, `fixes` adds one line per missing piece. */
export function platformLines(p: PlatformStatus, fixes: boolean): string[] {
  const { android, ios } = p;
  const lines: string[] = [];
  if (android.status === 'not_ready') lines.push(...notSetUp('Android', android.missing, iosUsable(p), fixes));
  else lines.push(`Android: ${android.status === 'ready' ? `ready (${android.detail})` : `not confirmed. ${android.detail}`}`);

  if (ios.status === 'not_ready') lines.push(...notSetUp('iOS', ios.missing, androidUsable(p), fixes));
  else if (ios.status === 'unavailable') lines.push(`iOS: ${ios.detail}`);
  else if (ios.status === 'full') lines.push(`iOS: ready, full automation (${ios.detail})`);
  else {
    lines.push(`iOS: visual only (${ios.detail}). Reading the UI tree, tapping and typing need WebDriverAgent. Install it with:`);
    lines.push(`  ${ios.installCommand}`);
  }
  return lines;
}
