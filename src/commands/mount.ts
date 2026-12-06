import { randomBytes } from "node:crypto";
import { AuthError } from "../auth.js";
import { openDeviceLink, type DeviceLink } from "../device-link.js";
import { errorMessage } from "../errors.js";
import type { FileStat } from "../files.js";
import { ensureIdentity, type Identity } from "../identity.js";
import { devicesStore, finderAgent, mountStore, type DeviceFolder, type MountFiles, type MountView, type Use } from "../mount.js";
import { splitRemote } from "../options.js";
import { reachablePeers, resolvePeer } from "../peers.js";
import { secureReady } from "../secure.js";
import { RETRY_MAX_MS, RETRY_MIN_MS } from "../shell-recovery.js";
import type { ShellInfo } from "../shell.js";
import { plain } from "../terminal.js";
import { davHandler, DavError, type Store } from "../webdav.js";
import { infoSchema } from "./connect-device.js";
import { remotePath } from "./copy.js";
import { linkFailure, portOf } from "./forward.js";
import { Final, Gone, otherPort, say } from "./link-loop.js";

/** The port cns mount listens on unless told: RFC 4918's number. */
export const MOUNT_PORT = 4918;
/** How long a request waits for a link before it gets 503. */
export const LINK_WAIT_MS = 10_000;

/** One link to the device, with its handshake. */
interface Linked { link: DeviceLink; info: ShellInfo; via: string }

/** Whether `error` came from `at` ending rather than from the call: a file system's or a grant's refusal never does. */
async function dropped(at: Linked, error: unknown): Promise<boolean> {
  if (!at.link.open) return true;
  if (/^(E[A-Z]{2,}\b|Permission denied)/.test(errorMessage(error))) return false;
  await new Promise((resolve) => setTimeout(resolve, 250));
  return !at.link.open;
}

/** The device saved here as `name` now, which must be the one saved with `publicKey`: one removed here, or another saved under its name, is not reached. */
function savedAs(name: string, publicKey: string) {
  let device: ReturnType<typeof resolvePeer>;
  try { device = resolvePeer(name); } catch (error) { throw new Gone(errorMessage(error), 3); }
  if (device.publicKey !== publicKey) throw new Gone(`${name} is saved here for another device now; run cns mount again to reach it.`, 3);
  return device;
}

/** A device's folder on the drive, as linkFolder keeps it. */
interface Folder extends DeviceFolder {
  readonly publicKey: string;
  /** The folder on the device, once it was reached. */
  readonly root: string | undefined;
  /** Stop reaching the device, and end the link. */
  stop(): void;
  /** Resolves when it stopped by itself, with why: see linkFolder. */
  readonly ended: Promise<Final>;
}

/**
 * Keep a link to the paired device `name`, saved here with `publicKey`, and serve its folder `path`
 * (as cp reads it) over that link, reaching it again whenever it is lost, as cns forward does. A
 * request waits up to LINK_WAIT_MS for a link. `alone` (cns mount DEVICE:PATH), it stops by itself
 * when its first attempt fails, the device refuses this one or is no longer saved here as itself.
 * Otherwise it stops only when told, as mount's refresh decides which devices are on the drive: each
 * failure is said once and the device asked again later, and while it refuses, or is not saved here
 * as itself, each request gets that at once.
 */
function linkFolder(name: string, publicKey: string, path: string, { identity, alone, linked }: {
  identity: Identity;
  alone: boolean;
  /** Called with each link, `first` for the first. */
  linked(via: string, first: boolean): void;
}): Folder {
  const stopping = new AbortController();
  const ended = Promise.withResolvers<Final>();
  let current: Linked | undefined;
  let since: number | undefined;
  let root: string | undefined;
  let store: ((finder: boolean) => MountView) | undefined;
  /** Without `alone`: what was said of the last failure, while there is no link, and whether it was a refusal. */
  let away: string | undefined;
  let refused = false;
  const waiting = new Set<() => void>();
  const wake = () => { for (const done of [...waiting]) done(); };
  const stop = (final?: Final) => {
    if (stopping.signal.aborted) return;
    if (final) ended.resolve(final);
    stopping.abort();
    wake();
  };
  const failure = (error: unknown, first: boolean) => error instanceof Final ? error : linkFailure(error, name, first, "use its files");
  /** Say a failure, and with `final` answer each request with it until the next link: a device that cannot be reached is said once until it is, each new refusal once. */
  const fail = (message: string, final: boolean) => {
    if (final ? message !== away : away === undefined || refused) say(message);
    away = message;
    refused = final;
    wake();
  };

  /** The link, once there is one, waited for up to LINK_WAIT_MS unless the device refuses this one. */
  const linkFor = () => new Promise<Linked | undefined>((resolve) => {
    if (current || refused || stopping.signal.aborted) return resolve(current);
    const done = () => { clearTimeout(timer); waiting.delete(done); resolve(stopping.signal.aborted ? undefined : current); };
    const timer = setTimeout(done, LINK_WAIT_MS);
    waiting.add(done);
  });
  const use: Use = async (call, again = false) => {
    for (let tries = 0; ; tries++) {
      const at = await linkFor();
      if (!at) throw refused ? new DavError(403, away!) : new DavError(503, `The link to ${name} is not back yet; try again in a moment.`, { "Retry-After": "5" });
      try { return await call(at.link.remote as unknown as MountFiles, at.info); }
      catch (error) {
        const final = failure(error, false);
        if (final) {
          // This request is answered first; then the mount ends, or the folder is left out until the device lets this one in again.
          if (alone) setTimeout(() => stop(final), 100);
          else {
            fail(`${name}'s folder is left out: ${final.message}`, true);
            at.link.close("Mount refused");
          }
          throw new DavError(403, final.message);
        }
        if (!(await dropped(at, error))) throw error;
        if (!again || tries) throw new DavError(503, `The link to ${name} was lost; ${again ? "try" : "save"} again once it is back.`, { "Retry-After": "5" });
      }
    }
  };

  /** One link to the device, and the folder looked at over it: a device that no longer grants files says so here. */
  async function reach(first: boolean): Promise<Linked> {
    const device = savedAs(name, publicKey);
    let link: DeviceLink;
    try { link = await openDeviceLink(device, identity, stopping.signal); }
    catch (error) { throw error instanceof AuthError ? error : new Error(`Cannot connect to ${name}: ${errorMessage(error)}`, { cause: error }); }
    try {
      const reported = await link.remote.info();
      let info: ShellInfo;
      try { info = infoSchema.parse(reported) as ShellInfo; } finally { reported[Symbol.dispose]?.(); }
      root ??= remotePath(info, path);
      let found: FileStat | undefined;
      try { found = await plain(link.remote.stat(root)); }
      catch (error) {
        if (failure(error, first) || !/^E[A-Z]{2,}\b/.test(errorMessage(error))) throw error;
        if (first) throw new Final(`There is no folder ${name}:${root} to mount (${errorMessage(error)}). Name one that is there, as in cns mount ${name}:~/projects.`, 1);
      }
      if (first && found?.kind !== "directory") throw new Final(`${name}:${root} is not a folder: cns mount serves a folder, such as the one that holds it. cns cp copies a file.`, 1);
      const via = link.lent ? `this device's daemon (${link.via === "relay" ? "through the relay" : "directly"})` : link.via === "relay" ? "the relay" : "a direct link";
      return { link, info, via };
    } catch (error) {
      link.remote[Symbol.dispose]();
      link.close("Mount refused");
      throw error;
    }
  }
  const close = (at: Linked) => { at.link.remote[Symbol.dispose](); at.link.close("Mount ended"); };
  /** Wait `ms`, unless it is stopped first. */
  const pause = (ms: number) => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); stopping.signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    stopping.signal.addEventListener("abort", done, { once: true });
  });
  /** What `promise` settles with, or undefined once it is stopped first: its listener goes either way, so a device asked again for days holds nothing more. */
  const unlessStopped = <T>(promise: Promise<T>) => new Promise<T | undefined>((resolve, reject) => {
    const done = () => resolve(undefined);
    stopping.signal.addEventListener("abort", done, { once: true });
    if (stopping.signal.aborted) done();
    void promise.then(resolve, reject).finally(() => stopping.signal.removeEventListener("abort", done));
  });

  void (async () => {
    let first = true;
    let wait = RETRY_MIN_MS;
    while (!stopping.signal.aborted) {
      let next: Linked | undefined;
      const reaching = reach(first);
      try { next = await unlessStopped(reaching); }
      catch (error) {
        if (stopping.signal.aborted) break;
        const final = failure(error, first);
        if (alone && (final || first)) { stop(final ?? new Final(errorMessage(error), 1)); break; }
        if (!alone) fail(final ? `${name}'s folder is left out: ${final.message}` : `${name}'s folder is left out until it can be reached (${errorMessage(error).replace(/[.\s]*$/, "")}); cns doctor ${name} says why.`, final !== undefined);
        await pause(wait);
        wait = Math.min(RETRY_MAX_MS, wait * 2);
        continue;
      }
      // Stopped while the device was reached: a link that comes later ends at once.
      if (!next) { void reaching.then(close, () => {}); break; }
      current = next;
      since = Date.now();
      away = undefined;
      refused = false;
      wait = RETRY_MIN_MS;
      store ??= mountStore({ device: name, root: root!, platform: next.info.platform, use, say });
      linked(next.via, first);
      first = false;
      wake();
      await unlessStopped(next.link.done);
      current = since = undefined;
      close(next);
      if (stopping.signal.aborted) break;
      if (!refused) say(`the link to ${name} was lost; reconnecting${alone ? " (Ctrl-C stops)" : ""}`);
    }
  })();

  return {
    publicKey,
    get root() { return root; },
    get since() { return since; },
    view(finder) {
      if (refused) throw new DavError(403, away!);
      if (!store) throw new DavError(503, away ?? `${name} is being reached; its folder shows on the drive once it is.`, { "Retry-After": "5" });
      return store(finder);
    },
    stop: () => stop(),
    ended: ended.promise,
  };
}

/**
 * The devices cns mount names, each DEVICE or DEVICE:PATH. Names alone may be separated by commas,
 * as cns run takes them; a DEVICE:PATH is a word of its own, as its PATH may hold commas.
 */
export function mountList(words: readonly string[]): Array<{ name: string; path?: string }> {
  return words.flatMap((word) => {
    const remote = splitRemote(word);
    if (remote?.target.includes(",")) throw new Error(`Give each DEVICE:PATH a word of its own, as a PATH may hold commas: cns mount ${remote.target.split(",").join(" ")}:${remote.path}`);
    if (remote) return [{ name: remote.target, path: remote.path }];
    if (/[\\/:]/.test(word)) throw new Error(`cns mount serves folders of paired devices, written DEVICE:PATH, not ${word}: cns mount studio:~/projects.`);
    const names = word.split(",");
    if (names.includes("")) throw new Error("Separate the devices' names with spaces or commas: cns mount studio nas.");
    return names.map((name) => ({ name }));
  });
}

/**
 * `cns mount DEVICE:PATH [--local PORT]` (docs/adr/0018-mount.md): serve that folder as a WebDAV
 * drive on 127.0.0.1:PORT here, behind a password made for this mount, over the daemon's link to
 * the device or one of its own. Each request is the files calls cns cp makes, and moveFile for a
 * rename, checked there against the files grant. A link lost is reached again, as cns forward's.
 * Returns the exit status: 1 when the first attempt fails, 3 when the device no longer accepts this
 * one or was removed here, 4 when it no longer lets it use its files, 130, 143 or 129 on a signal.
 *
 * `cns mount --all`, or several devices, each DEVICE or DEVICE:PATH: one drive with a folder for
 * each device, its home or PATH, as cns mount DEVICE:PATH serves it, over its own link; a device
 * that cannot be reached or refuses is left out and asked again, and with --all a device paired
 * or granting files later joins, as one no longer paired leaves (devicesStore). It stops only on a
 * signal.
 */
export async function mount(words: readonly string[], options: { local?: string; all?: boolean }): Promise<number> {
  const named = mountList(words);
  if (!named.length && !options.all) throw new Error("mount serves a paired device's folder, written DEVICE:PATH, or a folder for each device with --all: cns mount studio:~/projects, or cns mount --all.");
  const local = options.local === undefined ? MOUNT_PORT : portOf(options.local, "--local");
  // A name that is not a paired device, or one removed here, stops it before anything is reached.
  const keys = named.map(({ name }) => resolvePeer(name).publicKey);
  if (new Set(keys).size < keys.length) throw new Error("Name each device once: cns mount studio:~/projects nas.");
  const alone = !options.all && named.length === 1 && named[0]!.path !== undefined;
  /** The devices on the drive as they are saved here now, with their folders: with --all each that grants this one files, and each named. */
  const wanted = (report?: (name: string, error: unknown) => void) => {
    const found = new Map<string, { publicKey: string; path: string }>();
    if (options.all) for (const peer of reachablePeers(report)) {
      // The gateway is never dialed.
      if (!peer.gateway && peer.grants.outgoing.includes("files")) found.set(peer.name, { publicKey: peer.publicKey, path: "~" });
    }
    for (const { name, path = "~" } of named) {
      try { found.set(name, { publicKey: resolvePeer(name).publicKey, path }); } catch { /* Left out: no longer paired here. */ }
    }
    return found;
  };
  const devices = wanted();
  if (!devices.size) throw new Error("No paired device lets this one use its files; cns peers shows what each grants. To allow it, run on one: cns peer grant NAME files, with this device's name there.");
  const { identity } = ensureIdentity();
  await secureReady();
  const password = randomBytes(16).toString("base64url");

  let code: number | undefined;
  const finished = Promise.withResolvers<undefined>();
  const finish = (exit: number, message?: string) => {
    if (code !== undefined) return;
    if (message) say(message);
    code = exit;
    finished.resolve(undefined);
  };
  const handlers = Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }).map(([signal, exit]) => {
    const handler = () => finish(exit);
    // A platform that lacks one of these signals never sends it.
    try { process.once(signal, handler); } catch {}
    return [signal, handler] as const;
  });

  const ready = Promise.withResolvers<(request: Request) => Promise<Response>>();
  let server: ReturnType<typeof Bun.serve>;
  try {
    // Loopback only: a file manager here reaches it, nothing on the network does.
    server = Bun.serve({
      hostname: "127.0.0.1", port: local, reusePort: false, idleTimeout: 255, maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      fetch: async (request) => (await ready.promise)(request),
    });
  } catch (error) {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    const hint = `Pick another: cns mount ${[...options.all ? ["--all"] : [], ...words].join(" ")} --local ${otherPort(local)}`;
    throw new Error((error as { code?: unknown }).code === "EADDRINUSE" ? `Port ${local} is in use on this device. ${hint}` : `Cannot listen on 127.0.0.1:${local}: ${errorMessage(error)}. ${hint}`, { cause: error });
  }
  const serve = (store: (finder: boolean) => Store, more: { admit(): void; lanes?: boolean }) => {
    const url = `http://127.0.0.1:${local}/`;
    ready.resolve(davHandler({ store: (request) => store(finderAgent(request.headers.get("User-Agent"))), password, port: local, say, ...more }));
    process.stdout.write([
      `Drive:    ${url}  (user: cns, password: ${password})`,
      "macOS:    Finder > Go > Connect to Server, then the drive's URL",
      `Windows:  net use * ${url} /user:cns *`,
      `Linux:    dav://127.0.0.1:${local}/ in GNOME Files, webdav://127.0.0.1:${local}/ in Dolphin`,
      "",
    ].join("\n"));
  };

  const folders = new Map<string, Folder>();
  let looked = Date.now();
  try {
    if (alone) {
      const [[name, { publicKey, path }]] = [...devices];
      const folder = linkFolder(name, publicKey, path, {
        identity, alone,
        linked(via, first) {
          if (!first) return say(`reconnected to ${name} via ${via}`);
          // A device removed here, or another saved under its name, is not reached: looked at once a second, once a request is let in.
          const admit = () => {
            if (Date.now() - looked <= 1000) return;
            try { savedAs(name, publicKey); looked = Date.now(); }
            catch (error) {
              const final = error as Final;
              setTimeout(() => finish(final.code, final.message), 100);
              throw new DavError(403, final.message);
            }
          };
          serve((finder) => folder.view(finder), { admit });
          say(`serving ${name}:${folder.root} via ${via} (Ctrl-C stops; eject the drive first)`);
        },
      });
      folders.set(name, folder);
      void folder.ended.then((final) => finish(final.code, final.message));
    } else {
      /** The folders as the devices are saved here now: one no longer paired as it was leaves, one paired since joins. */
      const refresh = (now = wanted(() => {})) => {
        for (const [name, folder] of folders) {
          if (now.get(name)?.publicKey === folder.publicKey) continue;
          folder.stop();
          folders.delete(name);
          say(`${name}'s folder left the drive: ${name} is no longer paired here as it was${options.all ? ", or no longer lets this device use its files" : ""}.`);
        }
        for (const [name, { publicKey, path }] of now) {
          if (folders.has(name)) continue;
          const folder: Folder = linkFolder(name, publicKey, path, {
            identity, alone,
            linked: (via, first) => say(first ? `serving ${name}:${folder.root} as /${name}/ via ${via}` : `reconnected to ${name} via ${via}`),
          });
          folders.set(name, folder);
        }
      };
      refresh(devices);
      // Looked at once a second, once a request is let in, so a listing shows the devices as they are paired now.
      const admit = () => {
        if (Date.now() - looked <= 1000) return;
        looked = Date.now();
        refresh();
      };
      serve(devicesStore(() => folders), { admit, lanes: true });
      say(`serving a folder for each ${options.all ? "paired device that lets this one use its files" : "device named"}, once it is reached (Ctrl-C stops; eject the drive first)`);
    }
    await finished.promise;
    return code!;
  } finally {
    code ??= 1;
    for (const folder of folders.values()) folder.stop();
    void server.stop(true);
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}
