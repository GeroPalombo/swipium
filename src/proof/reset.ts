// How the app is brought back to a known start before every repetition. It only ever touches the app
// under test. iOS has no "clear data", so the app is reinstalled there: a verified copy of the
// installed .app is made first, and nothing is uninstalled without it.

import { constants, existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { assertAndroidAppId } from '../drivers/DirectDriver.js';
import type { Driver } from '../drivers/Driver.js';
import { invalidateWdaPageSource } from '../drivers/WdaDriver.js';
import { runWithSignal, throwIfCancelled } from '../lib/abortScope.js';
import * as sim from '../lib/simctl.js';
import type { Session, SessionStore } from '../session/store.js';
import { noteScreenMutation } from '../snapshot/fresh.js';
import { appConnectedToMetro, hashDirectory, metroBundleHash, readInstalledApp, type IdentityTarget } from './identity.js';

export type ProofReset = 'none' | 'clear_data';

/** What a phase will run on the device, for the consent text. */
export function resetCommands(reset: ProofReset, t: Pick<IdentityTarget, 'platform' | 'device' | 'appId'>, times: number): string[] {
  const each = `${times}x, before each repetition`;
  if (reset === 'none') return [`relaunch ${t.appId} (${each}; app data is kept)`];
  return t.platform === 'android'
    ? [`adb -s ${t.device} shell pm clear ${t.appId} (${each}; DELETES the app's data and permissions)`]
    : [
        `xcrun simctl uninstall ${t.device} ${t.appId}, then reinstall the same .app (${each}; DELETES the app's data and permissions)`,
        'a copy of the installed .app is made and checked first',
      ];
}

export interface ClearDataProblem {
  what: string;
  code: 'BUNDLE_LOSS_REFUSED' | 'UNSAFE_ACTION_REFUSED';
  /** How to make clear_data work here, when something can be done about it. */
  fix?: string;
}

/** Why data can't be cleared here, checked before anything is touched. Undefined when it can.
 *  A plain React Native debug build downloads its JS from Metro's default address on every launch, so
 *  it survives a wipe as long as this project's Metro serves it and the app is using that Metro now.
 *  An Expo dev client opens its launcher instead of the app after a wipe, so it is always refused. */
export async function clearDataProblem(t: IdentityTarget): Promise<ClearDataProblem | undefined> {
  if (t.platform === 'ios' && /^com\.apple\./.test(t.appId))
    return { what: `${t.appId} is a system app and cannot be reinstalled`, code: 'UNSAFE_ACTION_REFUSED' };
  const code = 'BUNDLE_LOSS_REFUSED' as const;
  try {
    if (t.platform === 'android') assertAndroidAppId(t.appId);
    const app = await readInstalledApp(t);
    if (app.code === 'embedded') return undefined;
    if (app.code === 'unknown')
      return {
        what: 'it could not be told where this debug build loads its code from, so clearing its data can leave it without a bundle',
        code,
      };
    if (app.devClient)
      return { what: 'this is an Expo development build: without its data it opens the dev launcher instead of the app', code };
    const metro = await metroBundleHash(t);
    if ('why' in metro)
      return {
        what: `this debug build loads its code from Metro, and ${metro.why}`,
        code,
        fix: "Start this project's Metro (qa_metro), then retry.",
      };
    if (!(await appConnectedToMetro(t, 2000)))
      return {
        what: "this debug build loads its code from Metro, and the app on this device is not connected to this project's Metro",
        code,
        fix: 'Open the app (qa_app_control { action:"launch" }), check that it loads, then retry.',
      };
    return undefined;
  } catch (e) {
    throwIfCancelled();
    return {
      what: `the installed app could not be read (${String((e as Error)?.message ?? e).slice(0, 160)})`,
      code: 'UNSAFE_ACTION_REFUSED',
    };
  }
}

export interface Resetter {
  /** Bring the app to its starting state and launch it. */
  start(): Promise<void>;
  /** Remove the private .app copy, unless the app could not be put back (then its path is returned). */
  finish(): Promise<string | undefined>;
}

/** Reinstalls in progress: a server that is shutting down waits for them (src/server.ts). */
const reinstalling = new Set<Promise<void>>();
export async function finishReinstalls(maxMs = 30_000): Promise<void> {
  if (!reinstalling.size) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.allSettled([...reinstalling]), new Promise((r) => (timer = setTimeout(r, maxMs)))]);
  clearTimeout(timer);
}

const COPY_NOTE = '.app copy: ';
/** The .app copy a killed server left behind for this app, so it can be installed again. */
export function leftoverCopy(sessions: SessionStore, appId: string): string | undefined {
  const found = sessions
    .list()
    .flatMap((s) => s.envChanges)
    .filter((c) => c.includes(` clear_data ${appId} by reinstall`))
    .map((c) => c.slice(c.indexOf(COPY_NOTE) + COPY_NOTE.length, -1));
  return found.reverse().find((p) => existsSync(p));
}

/** Must run inside the job's abort scope. Throws before touching the app when it can't be reset safely. */
export async function prepareReset(
  sessions: SessionStore,
  session: Session,
  driver: Driver,
  t: IdentityTarget,
  reset: ProofReset,
): Promise<Resetter> {
  const launch = async () => {
    throwIfCancelled();
    if (driver.relaunchCleanTask) await driver.relaunchCleanTask(t.appId);
    else {
      await driver.terminateApp(t.appId);
      await driver.launchApp(t.appId);
    }
    noteScreenMutation(session);
  };
  if (reset === 'none') return { start: launch, finish: async () => undefined };

  if (t.platform === 'android')
    return {
      start: async () => {
        throwIfCancelled();
        await driver.clearData(t.appId);
        sessions.addEnvChange(session, `clear_data ${t.appId} (fix check)`);
        await launch();
      },
      finish: async () => undefined,
    };

  const source = await sim.appContainer(t.device, t.appId);
  if (!source) throw new Error(`the installed .app of ${t.appId} was not found, so it cannot be reinstalled. Nothing was changed`);
  const dir = join(session.dir, `fix-check-app-${randomBytes(4).toString('hex')}`);
  const copy = join(dir, basename(source));
  let away = false; // uninstalled and not yet back
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Copy-on-write where the disk supports it (APFS): a large app then takes no extra space.
    await cp(source, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE });
    if ((await hashDirectory(copy)) !== (await hashDirectory(source))) throw new Error('the copy of the installed .app is not identical');
    if ((await sim.bundleIdFromApp(copy)) !== t.appId) throw new Error('the copied .app has another bundle id');
    throwIfCancelled();
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }

  const install = async () => {
    try {
      await sim.installApp(t.device, copy);
    } catch {
      await sim.installApp(t.device, copy);
    }
    away = false;
  };
  return {
    start: async () => {
      throwIfCancelled();
      // A cancel never lands between the two halves: once the app is gone it is always put back.
      const work = runWithSignal(undefined, async () => {
        sessions.addEnvChange(session, `clear_data ${t.appId} by reinstall (fix check; ${COPY_NOTE}${copy})`);
        sessions.persistNow(session);
        await sim.terminateApp(t.device, t.appId).catch(() => undefined);
        away = true;
        try {
          await sim.uninstallApp(t.device, t.appId);
        } finally {
          await install();
        }
        invalidateWdaPageSource(t.device);
      });
      reinstalling.add(work);
      await work.finally(() => reinstalling.delete(work));
      await launch();
    },
    finish: async () => {
      if (away) await runWithSignal(undefined, install).catch(() => undefined);
      if (away) return copy;
      await rm(dir, { recursive: true, force: true });
      return undefined;
    },
  };
}
