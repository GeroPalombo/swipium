// Which version of the app is installed: a hash of what actually runs, read from the device. A
// React Native / Expo debug build loads its JS from Metro, so its APK or .app says nothing about the
// code under test: there the bundle Metro serves is hashed too, and only when that Metro belongs to
// this project and the app is connected to it. Whatever can't be established reads as unknown.

import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readlink, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { detectFramework } from '../context/detect.js';
import { assertAndroidAppId, deviceShellQuote, shellAppId } from '../drivers/DirectDriver.js';
import { currentSignal, isAbortError, sleepOrCancel, throwIfCancelled } from '../lib/abortScope.js';
import { METRO_PORT, sameMetroProject } from '../lib/metroState.js';
import * as sim from '../lib/simctl.js';
import { run } from '../lib/spawn.js';
import { stableHash } from '../lib/stableHash.js';
import { rnDebugAppWithoutBundle } from '../services/prepareIos.js';
import type { VersionReading } from './state.js';

export type ProofPlatform = 'android' | 'ios';

export interface IdentityTarget {
  platform: ProofPlatform;
  /** adb serial or simulator UDID. */
  device: string;
  appId: string;
  /** Project root: tells which Metro is ours. */
  root: string;
  /** Tests only. */
  metroPort?: number;
}

export interface InstalledApp {
  /** Hash of the installed APK set or .app contents. */
  hash: string;
  kind: 'apk' | 'app';
  label?: string;
  /** 'metro': the JS comes from Metro. 'unknown': it can't be told. */
  code: 'embedded' | 'metro' | 'unknown';
  /** An Expo dev client (or Expo Go): it opens a launcher, not the app, once its data is gone. */
  devClient?: boolean;
}

const unknown = (reason: string): VersionReading => ({ known: false, reason });
const isRnProject = (root: string): boolean => {
  try {
    return ['expo', 'bare-react-native'].includes(detectFramework(root));
  } catch {
    return false;
  }
};

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal: currentSignal() })) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Does the project build an Expo dev client? Read from package.json. */
function usesDevClient(root: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, unknown> | undefined>;
    return ['expo-dev-client', 'expo-dev-launcher'].some((d) => d in { ...pkg.dependencies, ...pkg.devDependencies });
  } catch {
    return false;
  }
}
const isExpoGo = (appId: string): boolean => /^host\.exp\.exponent$/i.test(appId);

// ---- Android ----

const adb = (serial: string, args: string[], timeoutMs = 30_000) =>
  run('adb', ['-s', serial, ...args], { timeoutMs, rejectOnNonZero: true, signal: currentSignal() });

const RN_ENTRY_RE = /^(?:lib\/[^/]+\/lib(?:reactnative|hermes|jscexecutor|jsc)[^/]*\.so|assets\/index\.android\.bundle)$/;

/** Entry names of a zip, from its central directory. Undefined when it can't be parsed. */
export async function zipEntryNames(path: string): Promise<string[] | undefined> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const tail = Buffer.alloc(Math.min(size, 65_557));
    await fh.read(tail, 0, tail.length, size - tail.length);
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > tail.length) return undefined;
    const count = tail.readUInt16LE(end + 10);
    const length = tail.readUInt32LE(end + 12);
    const offset = tail.readUInt32LE(end + 16);
    if (offset + length > size || length > 64 * 1024 * 1024) return undefined; // zip64 or damaged
    const dir = Buffer.alloc(length);
    await fh.read(dir, 0, length, offset);
    const names: string[] = [];
    for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50;) {
      const n = dir.readUInt16LE(p + 28);
      names.push(dir.toString('utf8', p + 46, p + 46 + n));
      p += 46 + n + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
    }
    return names.length === count ? names : undefined;
  } finally {
    await fh.close();
  }
}

/** Copy the APKs to a private temp folder, one at a time, until `read` returns true. */
async function eachPulledApk(serial: string, paths: string[], read: (local: string, path: string) => Promise<boolean>): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'swipium-apk-'));
  try {
    for (const [i, p] of paths.entries()) {
      const local = join(dir, `${i}.apk`);
      await adb(serial, ['pull', p, local], 120_000);
      if (await read(local, p)) return true;
      await rm(local, { force: true });
    }
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Does a debuggable app ship React Native? Read from the file list of its APKs. */
async function apksHaveReactNative(serial: string, paths: string[]): Promise<boolean | undefined> {
  let unreadable = false;
  const found = await eachPulledApk(serial, paths, async (local) => {
    const names = await zipEntryNames(local);
    if (!names) unreadable = true;
    return !!names?.some((n) => RN_ENTRY_RE.test(n));
  });
  return found || (unreadable ? undefined : false);
}

/** SHA-256 of each APK. Android gained `sha256sum` in 8.0; before that the files are copied and
 *  hashed here. (Old adb shells also exit 0 for a missing command, so the output decides.) */
async function apkHashes(serial: string, paths: string[]): Promise<Map<string, string>> {
  let stdout = '';
  try {
    stdout = (await adb(serial, ['shell', 'sha256sum', ...paths.map((p) => deviceShellQuote(p))], 120_000)).stdout;
  } catch (e) {
    if (isAbortError(e, currentSignal())) throw e;
  }
  const hashes = new Map<string, string>();
  for (const l of stdout.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S.*?)\s*$/.exec(l);
    if (m) hashes.set(m[2], m[1]);
  }
  const missing = paths.filter((p) => !hashes.has(p));
  if (missing.length)
    await eachPulledApk(serial, missing, async (local, p) => {
      hashes.set(p, await sha256File(local));
      return false;
    });
  return hashes;
}

/** The app's own flags in `dumpsys package`: `flags=[ ... ]` of its package entry. Permission lines
 *  use the same `flags=[` form, so only a list with an application flag counts. */
export function appFlags(info: string, appId: string): string | undefined {
  const at = info.indexOf(`Package [${appId}]`);
  const lists = [...info.slice(Math.max(0, at)).matchAll(/\b(?:pkgFlags|flags)=\[([^\]]*)\]/g)].map((m) => m[1]);
  const own = lists.filter((l) => /\b(?:DEBUGGABLE|HAS_CODE|ALLOW_CLEAR_USER_DATA|ALLOW_BACKUP)\b/.test(l));
  return own.length ? own.join(' ') : undefined;
}

const rnByHash = new Map<string, boolean>();

async function installedAndroidApp(t: IdentityTarget): Promise<InstalledApp> {
  assertAndroidAppId(t.appId);
  const listed = await adb(t.device, ['shell', 'pm', 'path', shellAppId(t.appId)]);
  const paths = listed.stdout
    .split('\n')
    .map((l) => l.trim().replace(/^package:/, ''))
    .filter(Boolean)
    .sort();
  if (!paths.length || paths.some((p) => !p.startsWith('/') || !p.endsWith('.apk'))) throw new Error('pm path listed no APK');
  const hashes = await apkHashes(t.device, paths);
  if (paths.some((p) => !hashes.has(p))) throw new Error('the installed APKs could not be hashed');
  // The install folder is random per install, so only the file names count.
  const hash = stableHash(paths.map((p) => [basename(p), hashes.get(p)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));

  const info = (await adb(t.device, ['shell', 'dumpsys', 'package', shellAppId(t.appId)])).stdout;
  const name = /\bversionName=(\S+)/.exec(info)?.[1];
  const code = /\bversionCode=(\d+)/.exec(info)?.[1];
  const label = name ? `${name}${code ? ` (${code})` : ''}` : undefined;
  const flags = appFlags(info, t.appId);
  let source: InstalledApp['code'] = 'embedded';
  if (flags === undefined || /\bDEBUGGABLE\b/.test(flags)) {
    let rn: boolean | undefined = isRnProject(t.root) || rnByHash.get(hash);
    if (rn === undefined) {
      rn = await apksHaveReactNative(t.device, paths);
      if (rn !== undefined) rnByHash.set(hash, rn);
    }
    if (rn === undefined || (flags === undefined && rn)) source = 'unknown';
    else source = rn ? 'metro' : 'embedded';
  }
  const devClient = isExpoGo(t.appId) || usesDevClient(t.root) || /expo-dev-launcher|expo\.modules\.devlauncher/i.test(info);
  return { hash, kind: 'apk', label, code: source, devClient };
}

// ---- iOS ----

const MAX_APP_FILES = 100_000;

/** Hash of a folder: relative paths, file contents and link targets, in a fixed order. */
export async function hashDirectory(root: string): Promise<string> {
  const h = createHash('sha256');
  let files = 0;
  const walk = async (rel: string): Promise<void> => {
    const names = (await readdir(join(root, rel))).sort();
    for (const n of names) {
      throwIfCancelled();
      if (++files > MAX_APP_FILES) throw new Error('the app has too many files to hash');
      const r = rel ? `${rel}/${n}` : n;
      const st = await lstat(join(root, r));
      if (st.isSymbolicLink()) h.update(`l\0${r}\0${await readlink(join(root, r))}\0`);
      else if (st.isDirectory()) {
        h.update(`d\0${r}\0`);
        await walk(r);
      } else if (st.isFile()) h.update(`f\0${r}\0${st.mode & 0o111 ? 'x' : '-'}\0${await sha256File(join(root, r))}\0`);
      else throw new Error('the app holds a special file');
    }
  };
  await walk('');
  if (!files) throw new Error('the installed app is empty');
  return h.digest('hex');
}

async function installedIosApp(t: IdentityTarget): Promise<InstalledApp> {
  const app = await sim.appContainer(t.device, t.appId);
  if (!app) throw new Error('the simulator has no installed .app for this bundle id');
  const hash = await hashDirectory(app);
  const plist = async (key: string) => {
    const r = await run('plutil', ['-extract', key, 'raw', '-o', '-', join(app, 'Info.plist')], { timeoutMs: 8000 }).catch(() => undefined);
    return r?.code === 0 ? r.stdout.trim() || undefined : undefined;
  };
  const [name, build] = await Promise.all([plist('CFBundleShortVersionString'), plist('CFBundleVersion')]);
  const top = await readdir(app);
  const embedded = top.includes('main.jsbundle');
  const dev = top.some((n) => n === 'EXDevLauncher.bundle' || n.endsWith('.debug.dylib'));
  const rn = isRnProject(t.root) || embedded || rnDebugAppWithoutBundle(app);
  return {
    hash,
    kind: 'app',
    label: name ? `${name}${build ? ` (${build})` : ''}` : undefined,
    // A debug build with an embedded bundle still prefers Metro when one is running.
    code: !rn || (embedded && !dev) ? 'embedded' : 'metro',
    devClient: isExpoGo(t.appId) || usesDevClient(t.root) || top.includes('EXDevLauncher.bundle'),
  };
}

export async function readInstalledApp(t: IdentityTarget): Promise<InstalledApp> {
  return t.platform === 'android' ? installedAndroidApp(t) : installedIosApp(t);
}

// ---- Metro ----

const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;

interface LocalResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** GET from loopback only. Redirects are not followed; size and time are bounded. */
function getLocal(
  port: number,
  path: string,
  opts: { timeoutMs: number; maxBytes: number; headers?: Record<string, string> },
): Promise<LocalResponse> {
  const get = (host: string) =>
    new Promise<LocalResponse>((resolve, reject) => {
      const outer = currentSignal();
      const limit = AbortSignal.timeout(opts.timeoutMs);
      const req = request(
        { host, port, path, method: 'GET', headers: opts.headers, signal: outer ? AbortSignal.any([outer, limit]) : limit },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > opts.maxBytes) req.destroy(new Error('the response is too large'));
            else chunks.push(c);
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end();
    });
  return get('127.0.0.1').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ECONNREFUSED') return get('::1');
    throw e;
  });
}

const MODULE_RE = /\},(\d+),(\[[\d,\s]*\]|\{[^\n]*\}),"([^"\n]+)"\);\s*$/;

/** Hash of a dev bundle that does not depend on the Metro process that served it. Metro numbers
 *  modules in the order a process first meets them, so a restart changes every id for the same code.
 *  Ids are replaced by module paths and the modules sorted. Undefined for any other bundle format. */
export function canonicalBundleHash(bundle: string): string | undefined {
  const text = bundle.replace(/^\/\/# source(?:MappingURL|URL)=.*$/gm, '').trimEnd();
  const parts = text.split(/^__d\(/m);
  if (parts.length < 2) return undefined;
  const last = parts.length - 1;
  const lastEnd = /"[^"\n]+"\);[^\n]*\n(?=(?:__r|require|global)\b)/.exec(parts[last]);
  let tail = '';
  if (lastEnd) {
    const cut = lastEnd.index + lastEnd[0].length;
    tail = parts[last].slice(cut);
    parts[last] = parts[last].slice(0, cut);
  }
  const modules: Array<{ body: string; deps: string; path: string }> = [];
  const pathOf = new Map<string, string>();
  for (const p of parts.slice(1)) {
    const m = MODULE_RE.exec(p);
    if (!m || pathOf.has(m[1])) return undefined;
    pathOf.set(m[1], m[3]);
    modules.push({ body: p.slice(0, m.index), deps: m[2], path: m[3] });
  }
  const named = (s: string) => s.replace(/\d+/g, (id) => pathOf.get(id) ?? id);
  // In a list every number is a module id; in the object form only the values are.
  const deps = (s: string) =>
    s.startsWith('[')
      ? named(s)
      : s.replace(/(:\s*)(\d+)|"(\d+)"(\s*:\s*")/g, (all, a, v, k, b) => (v ? `${a}${named(v)}` : `"${named(k)}"${b}`));
  return stableHash({
    head: parts[0],
    modules: modules.map((m) => `${m.path}\n${m.body}\n${deps(m.deps)}`).sort(),
    tail: tail.replace(/__r\((\d+)\)/g, (_, id: string) => `__r(${named(id)})`),
  });
}

/** Path (with query) of the bundle the app loads. Expo states it in its manifest. */
async function bundlePath(t: IdentityTarget, port: number): Promise<string> {
  const fallback = `/index.bundle?platform=${t.platform}&dev=true&minify=false`;
  const r = await getLocal(port, '/', {
    timeoutMs: 10_000,
    maxBytes: 1024 * 1024,
    headers: { 'expo-platform': t.platform, accept: 'application/expo+json,application/json' },
  }).catch((e) => {
    if (isAbortError(e, currentSignal())) throw e;
    return undefined;
  });
  if (r?.status !== 200) return fallback;
  try {
    const url = (JSON.parse(r.body) as { launchAsset?: { url?: unknown } }).launchAsset?.url;
    if (typeof url !== 'string') return fallback;
    const u = new URL(url); // only its path is used: the request always goes to loopback
    return `${u.pathname}${u.search}`;
  } catch {
    return fallback;
  }
}

export async function metroBundleHash(t: IdentityTarget): Promise<{ hash: string } | { why: string }> {
  const port = t.metroPort ?? METRO_PORT;
  try {
    const status = await getLocal(port, '/status', { timeoutMs: 5000, maxBytes: 64 * 1024 });
    if (status.status !== 200 || !/packager-status:running/.test(status.body)) return { why: `nothing on port ${port} answers as Metro` };
    const owner = status.headers['x-react-native-project-root'];
    if (typeof owner !== 'string' || !owner) return { why: 'Metro does not say which project it serves' };
    if (!sameMetroProject(owner, t.root)) return { why: 'Metro on this port belongs to another project' };
    const res = await getLocal(port, await bundlePath(t, port), { timeoutMs: 90_000, maxBytes: MAX_BUNDLE_BYTES });
    if (res.status !== 200) return { why: `Metro answered ${res.status} for the bundle` };
    const hash = canonicalBundleHash(res.body);
    return hash ? { hash } : { why: 'the Metro bundle has a format Swipium cannot compare' };
  } catch (e) {
    if (isAbortError(e, currentSignal())) throw e;
    return { why: `the Metro bundle could not be read (${String((e as Error)?.message ?? e).slice(0, 120)})` };
  }
}

/** How Metro's debugger list names our device. Android says "<model> - <release> - API <n>", iOS the
 *  simulator's name, or just "iPhone" when the app may not read it: that is only ours when no other
 *  simulator is running. */
async function metroDeviceMatcher(t: IdentityTarget): Promise<(name: string) => boolean> {
  if (t.platform === 'android') {
    const model = (await adb(t.device, ['shell', 'getprop', 'ro.product.model'])).stdout.trim();
    return (name) => !!model && (name === model || name.startsWith(`${model} - `));
  }
  const sims = await sim.listSimulators();
  const own = sims.find((s) => s.udid === t.device)?.name;
  const alone = sims.filter((s) => s.state === 'Booted').length === 1;
  return (name) => !!own && (name === own || (alone && /^(?:iPhone|iPad)$/.test(name)));
}

interface MetroPage {
  id?: unknown;
  deviceName?: unknown;
  reactNative?: { logicalDeviceId?: unknown };
}

/** Is the app on THIS device connected to this Metro? Its debugger list names every connected app.
 *  Without this a debug build may be running an older bundle than the one that was hashed. The same
 *  app on another device does not count, and two devices that look alike can't be told apart. */
export async function appConnectedToMetro(t: IdentityTarget, waitMs = 6000): Promise<boolean> {
  const port = t.metroPort ?? METRO_PORT;
  const until = Date.now() + waitMs;
  let ours: ((name: string) => boolean) | undefined;
  for (;;) {
    try {
      const r = await getLocal(port, '/json/list', { timeoutMs: 3000, maxBytes: 4 * 1024 * 1024 });
      const pages: unknown = r.status === 200 ? JSON.parse(r.body) : [];
      const own = (Array.isArray(pages) ? pages : []).filter(
        (p): p is MetroPage => !!p && typeof p === 'object' && Object.values(p).includes(t.appId),
      );
      if (own.length) {
        const isOurs = (ours ??= await metroDeviceMatcher(t));
        const matching = own.filter((p) => typeof p.deviceName === 'string' && isOurs(p.deviceName));
        const devices = new Set(matching.map((p) => String(p.reactNative?.logicalDeviceId ?? String(p.id ?? '').replace(/-[^-]*$/, ''))));
        if (devices.size === 1) return true;
      }
    } catch (e) {
      if (isAbortError(e, currentSignal())) throw e;
    }
    if (Date.now() >= until) return false;
    await sleepOrCancel(500);
  }
}

/** Read the version of the installed app. Never throws except when cancelled. */
export async function readVersion(t: IdentityTarget): Promise<VersionReading> {
  let app: InstalledApp;
  try {
    app = await readInstalledApp(t);
  } catch (e) {
    if (isAbortError(e, currentSignal())) throw e;
    return unknown(`the installed app could not be read: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  }
  if (app.code === 'unknown') return unknown('it could not be told whether this debug build loads its code from Metro');
  const label = app.label ? { label: app.label } : {};
  if (app.code === 'embedded') return { known: true, kind: app.kind, hash: app.hash, ...label };
  const bundle = await metroBundleHash(t);
  if ('why' in bundle) return unknown(`debug build that loads its code from Metro, and ${bundle.why}`);
  return { known: true, kind: 'metro', hash: stableHash([app.hash, bundle.hash]), ...label };
}

/** Two readings around a phase: the version only counts when it did not change in between. */
export function steadyVersion(start: VersionReading, end: VersionReading): VersionReading {
  if (!start.known) return start;
  if (!end.known) return end;
  return start.kind === end.kind && start.hash === end.hash ? start : unknown('the app or its bundle changed while the flow was running');
}

/** Device model and system image, so an old phone and a new one never count as the same test bed. */
export async function readDevice(platform: ProofPlatform, device: string): Promise<{ key?: string; label: string }> {
  try {
    if (platform === 'android') {
      const r = await adb(device, ['shell', 'getprop', 'ro.build.fingerprint']);
      const key = r.stdout.trim();
      return key ? { key: `android:${key}`, label: device } : { label: device };
    }
    const s = (await sim.listSimulators()).find((x) => x.udid === device);
    return s ? { key: `ios:${s.name}:${s.runtime}`, label: `${s.name} (${s.runtime})` } : { label: device };
  } catch (e) {
    if (isAbortError(e, currentSignal())) throw e;
    return { label: device };
  }
}
