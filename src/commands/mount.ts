import { randomBytes } from "node:crypto";
import { AuthError } from "../auth.js";
import { openDeviceLink, type DeviceLink } from "../device-link.js";
import { errorMessage } from "../errors.js";
import type { FileStat } from "../files.js";
import { ensureIdentity } from "../identity.js";
import { finderAgent, mountStore, type MountFiles, type Use } from "../mount.js";
import { splitRemote } from "../options.js";
import { resolvePeer } from "../peers.js";
import { secureReady } from "../secure.js";
import { RETRY_MAX_MS, RETRY_MIN_MS } from "../shell-recovery.js";
import type { ShellInfo } from "../shell.js";
import { plain } from "../terminal.js";
import { davHandler, DavError } from "../webdav.js";
import { infoSchema } from "./connect-device.js";
import { remotePath } from "./copy.js";
import { linkFailure, portOf } from "./forward.js";
import { Final, otherPort, say } from "./link-loop.js";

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

/**
 * `cns mount DEVICE:PATH [--local PORT]` (docs/adr/0018-mount.md): serve that folder as a WebDAV
 * drive on 127.0.0.1:PORT here, behind a password made for this mount, over the daemon's link to
 * the device or one of its own. Each request is the files calls cns cp makes, and moveFile for a
 * rename, checked there against the files grant. A link lost is reached again, as cns forward's.
 * Returns the exit status: 1 when the first attempt fails, 3 when the device no longer accepts this
 * one or was removed here, 4 when it no longer lets it use its files, 130, 143 or 129 on a signal.
 */
export async function mount(folder: string, options: { local?: string }): Promise<number> {
  const remote = splitRemote(folder);
  if (!remote || remote.target.includes(",")) throw new Error("mount serves a folder of one paired device, written DEVICE:PATH: cns mount studio:~/projects.");
  const name = remote.target;
  const local = options.local === undefined ? MOUNT_PORT : portOf(options.local, "--local");
  const { publicKey } = resolvePeer(name);
  /** The device as it is saved here now: one removed here, or another saved under its name, is not reached. */
  const saved = () => {
    let device: ReturnType<typeof resolvePeer>;
    try { device = resolvePeer(name); } catch (error) { throw new Final(errorMessage(error), 3); }
    if (device.publicKey !== publicKey) throw new Final(`${name} is saved here for another device now; run cns mount again to reach it.`, 3);
    return device;
  };
  const { identity } = ensureIdentity();
  await secureReady();
  const password = randomBytes(16).toString("base64url");
  const failure = (error: unknown, first: boolean) => error instanceof Final ? error : linkFailure(error, name, first, "use its files");

  let code: number | undefined;
  const finished = Promise.withResolvers<undefined>();
  const stopping = new AbortController();
  let current: Linked | undefined;
  const waiting = new Set<() => void>();
  const finish = (exit: number, message?: string) => {
    if (code !== undefined) return;
    if (message) say(message);
    code = exit;
    stopping.abort();
    for (const wake of [...waiting]) wake();
    finished.resolve(undefined);
  };
  const handlers = Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }).map(([signal, exit]) => {
    const handler = () => finish(exit);
    // A platform that lacks one of these signals never sends it.
    try { process.once(signal, handler); } catch {}
    return [signal, handler] as const;
  });

  /** The link, once there is one, waiting up to LINK_WAIT_MS. */
  const linkFor = () => new Promise<Linked | undefined>((resolve) => {
    if (current || code !== undefined) return resolve(current);
    const done = () => { clearTimeout(timer); waiting.delete(done); resolve(code === undefined ? current : undefined); };
    const timer = setTimeout(done, LINK_WAIT_MS);
    waiting.add(done);
  });
  const use: Use = async (call, again = false) => {
    for (let tries = 0; ; tries++) {
      const at = await linkFor();
      if (!at) throw new DavError(503, `The link to ${name} is not back yet; try again in a moment.`, { "Retry-After": "5" });
      try { return await call(at.link.remote as unknown as MountFiles, at.info); }
      catch (error) {
        const final = failure(error, false);
        if (final) {
          // This request is answered first; then the mount ends.
          setTimeout(() => finish(final.code, final.message), 100);
          throw new DavError(403, final.message);
        }
        if (!(await dropped(at, error))) throw error;
        if (!again || tries) throw new DavError(503, `The link to ${name} was lost; ${again ? "try" : "save"} again once it is back.`, { "Retry-After": "5" });
      }
    }
  };

  const ready = Promise.withResolvers<(request: Request) => Promise<Response>>();
  let looked = Date.now();
  let server: ReturnType<typeof Bun.serve>;
  try {
    // Loopback only: a file manager here reaches it, nothing on the network does.
    server = Bun.serve({
      hostname: "127.0.0.1", port: local, reusePort: false, idleTimeout: 255, maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      fetch: async (request) => (await ready.promise)(request),
    });
  } catch (error) {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    const hint = `Pick another: cns mount ${folder} --local ${otherPort(local)}`;
    throw new Error((error as { code?: unknown }).code === "EADDRINUSE" ? `Port ${local} is in use on this device. ${hint}` : `Cannot listen on 127.0.0.1:${local}: ${errorMessage(error)}. ${hint}`, { cause: error });
  }

  let root: string | undefined;
  /** One link to the device, and the folder looked at over it: a device that no longer grants files says so here. */
  async function reach(first: boolean): Promise<Linked> {
    const device = saved();
    let link: DeviceLink;
    try { link = await openDeviceLink(device, identity, stopping.signal); }
    catch (error) { throw error instanceof AuthError ? error : new Error(`Cannot connect to ${name}: ${errorMessage(error)}`, { cause: error }); }
    try {
      const reported = await link.remote.info();
      let info: ShellInfo;
      try { info = infoSchema.parse(reported) as ShellInfo; } finally { reported[Symbol.dispose]?.(); }
      root ??= remotePath(info, remote!.path);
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
  const pause = (ms: number) => Promise.race([new Promise((resolve) => setTimeout(resolve, ms)), finished.promise]);

  try {
    let first = true;
    let wait = RETRY_MIN_MS;
    for (;;) {
      if (code !== undefined) return code;
      let next: Linked | undefined;
      const reaching = reach(first);
      try { next = await Promise.race([reaching, finished.promise]); }
      catch (error) {
        if (code !== undefined) return code;
        const final = failure(error, first);
        if (final) { finish(final.code, final.message); return final.code; }
        if (first) { finish(1, errorMessage(error)); return 1; }
        await pause(wait);
        wait = Math.min(RETRY_MAX_MS, wait * 2);
        continue;
      }
      // Stopped while the device was reached: a link that comes later ends at once.
      if (!next) { void reaching.then(close, () => {}); return code!; }
      current = next;
      wait = RETRY_MIN_MS;
      if (first) {
        const url = `http://127.0.0.1:${local}/`;
        const store = mountStore({ device: name, root: root!, platform: next.info.platform, use, say });
        // A device removed here, or another saved under its name, is not reached: looked at once a second, once a request is let in.
        const admit = () => {
          if (Date.now() - looked <= 1000) return;
          try { saved(); looked = Date.now(); }
          catch (error) {
            const final = error as Final;
            setTimeout(() => finish(final.code, final.message), 100);
            throw new DavError(403, final.message);
          }
        };
        ready.resolve(davHandler({ store: (request) => store(finderAgent(request.headers.get("User-Agent"))), password, port: local, say, admit }));
        process.stdout.write([
          `Drive:    ${url}  (user: cns, password: ${password})`,
          "macOS:    Finder > Go > Connect to Server, then the drive's URL",
          `Windows:  net use * ${url} /user:cns *`,
          `Linux:    dav://127.0.0.1:${local}/ in GNOME Files, webdav://127.0.0.1:${local}/ in Dolphin`,
          "",
        ].join("\n"));
        say(`serving ${name}:${root} via ${next.via} (Ctrl-C stops; eject the drive first)`);
      } else say(`reconnected to ${name} via ${next.via}`);
      first = false;
      for (const wake of [...waiting]) wake();
      await Promise.race([next.link.done, finished.promise]);
      current = undefined;
      close(next);
      if (code !== undefined) return code;
      say(`the link to ${name} was lost; reconnecting (Ctrl-C stops)`);
    }
  } finally {
    code ??= 1;
    if (current) close(current);
    for (const wake of [...waiting]) wake();
    void server.stop(true);
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}
