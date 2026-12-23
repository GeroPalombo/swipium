// How the app is brought back to a known start before every repetition. It only ever touches the app
// under test. iOS has no "clear data", so the app is reinstalled there: a verified copy of the
// installed .app is made first, and nothing is uninstalled without it.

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
import { hashDirectory, readInstalledApp, type IdentityTarget } from './identity.js';

export type ProofReset = 'none' | 'clear_data';

/** What a phase will run on the device, for the consent text. */
export function resetCommands(reset: ProofReset, t: Pick<IdentityTarget, 'platform' | 'device' | 'appId'>, times: number): string[] {
  const each = `${times}x, before each repetition`;
  if (reset === 'none') return [`relaunch ${t.appId} (${each}; app data is kept)`];
  return t.platform === 'android'
    ? [`adb -s ${t.device} shell pm clear ${t.appId} (${each}; DELETES the app's data and permissions)`]
    : [
        `xcrun simctl uninstall ${t.device} ${t.appId}, then reinstall the same .app (${each}; DELETES the app's data)`,
        'a copy of the installed .app is made and checked first',
      ];
}

/** Why data can't be cleared here, checked before anything is touched. Undefined when it can. */
export async function clearDataProblem(
  t: IdentityTarget,
): Promise<{ what: string; code: 'BUNDLE_LOSS_REFUSED' | 'UNSAFE_ACTION_REFUSED' } | undefined> {
  if (t.platform === 'ios' && /^com\.apple\./.test(t.appId))
    return { what: `${t.appId} is a system app and cannot be reinstalled`, code: 'UNSAFE_ACTION_REFUSED' };
  try {
    if (t.platform === 'android') assertAndroidAppId(t.appId);
    const app = await readInstalledApp(t);
    if (app.code !== 'embedded')
      return {
        what: 'this debug build loads its code from Metro (or it could not be ruled out), and clearing its data can leave it without a bundle',
        code: 'BUNDLE_LOSS_REFUSED',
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
    await cp(source, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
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
      await runWithSignal(undefined, async () => {
        sessions.addEnvChange(session, `clear_data ${t.appId} by reinstall (fix check; .app copy: ${copy})`);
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
