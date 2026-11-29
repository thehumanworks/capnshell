import net from "node:net";
import type { RpcStub } from "capnweb";
import { AuthError } from "../auth.js";
import { openDeviceLink, type DeviceLink } from "../device-link.js";
import { errorMessage, strictlyPrintable } from "../errors.js";
import { carry, CONNECT_MS, endWith, Flow, MAX_FORWARD_CONNECTIONS, type ForwardSink, type Tunnel } from "../forward.js";
import { ensureIdentity } from "../identity.js";
import { resolvePeer } from "../peers.js";
import { secureReady } from "../secure.js";
import { RETRY_MAX_MS, RETRY_MIN_MS } from "../shell-recovery.js";
import type { ShellApi } from "../shell.js";
import { openOrWake } from "./wake.js";

/*
 * The loop cns forward and cns proxy share (docs/adr/0011-port-forwarding.md): a listener on
 * 127.0.0.1 here, and a link to the device with the command's handle on it, which comes back
 * after it is lost while the listener stays. This device's daemon runs it too, for the forwards
 * it keeps (kept-forwards.ts, docs/adr/0020-kept-forwards.md).
 */

/** Say `message` on stderr, as cns forward and cns proxy say everything: it can hold the device's words. */
export const say = (message: string) => { process.stderr.write(`cns: ${strictlyPrintable(message)}\n`); };

/** A failure that ends the command, with its exit status. */
export class Final extends Error {
  constructor(message: string, readonly code: number) { super(message); }
}

/** The device is no longer saved here as itself: removed here, or another device saved under its name. It ends a kept forward too. */
export class Gone extends Final {}

/** Kept: the link went while the device was asked for the forward, which is no refusal. */
class LinkLost extends Error {}

/** The port to suggest in place of `local`: 10000 above it, or below it near the top. */
export const otherPort = (local: number) => local + 10000 <= 65535 ? local + 10000 : local - 10000;

/** Listen on 127.0.0.1 only, at `local`; `instead` is the command to suggest with another port. */
export function listen(local: number, instead: (port: number) => string): Promise<net.Server> {
  const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true });
  const other = otherPort(local);
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      const hint = `Pick another: ${instead(other)}`;
      if (error.code === "EADDRINUSE") reject(new Error(`Port ${local} is in use on this device. ${hint}`));
      else if (error.code === "EACCES" || error.code === "EPERM") reject(new Error(`This device does not let cns listen on port ${local}: ports below 1024 need administrator rights on Linux, and Windows reserves some ranges. ${hint}`));
      else reject(new Error(`Cannot listen on 127.0.0.1:${local}: ${errorMessage(error)}`));
    });
    server.listen({ host: "127.0.0.1", port: local }, () => resolve(server));
  });
}

/** The command's handle on the device: it connects, and is released. */
interface Handle { connect(...args: never[]): unknown; [Symbol.dispose](): void }
/** One link to the device and the command's handle on it, with the connections it carries. */
export interface Linked<H extends Handle> { link: DeviceLink; handle: RpcStub<H>; flow: Flow; tunnels: Set<Tunnel>; via: string }

/** What one new local connection reaches on the device, once it has said. */
export interface Accepted<H extends Handle> {
  connect(handle: RpcStub<H>, sink: ForwardSink): PromiseLike<unknown>;
  /** The bytes the connection gets first, of the error when it cannot be carried: cns proxy's SOCKS reply. */
  reply?: (error?: unknown) => Uint8Array;
  /** What to say when the device does not open it. */
  failed?: (error: unknown) => string;
}

/** What cns forward or cns proxy does over the loop. */
export interface Carrying<H extends Handle> {
  /** "forward" or "proxy", for what the command says. */
  what: string;
  /** Whether its first link may wake a device that does not answer, as cns wake would: cns forward, unless --no-wake. */
  wake?: boolean;
  /** The command again with another local port, to suggest when this one cannot be used. */
  instead: (local: number) => string;
  /** The command's handle on `remote`, and the line that says it is linked, `via` some path. */
  open(remote: RpcStub<ShellApi>, first: boolean): Promise<{ handle: RpcStub<H>; line: (via: string) => string }>;
  /** What a failure to reach the device means, or undefined when it is worth trying again. */
  failure(error: unknown, first: boolean): Final | undefined;
  /** What a new connection reaches, or undefined once it was answered and closed. */
  accept(socket: net.Socket): Promise<Accepted<H> | undefined>;
}

/**
 * What a kept forward is doing, as cns forward --list shows it: carrying over a link, waiting for
 * one, or refused and why. A forward waiting is listed with why the device last refused the
 * daemon's link, when it did; the loop never sets that.
 */
export type LoopState = { state: "listening"; via: string } | { state: "waiting"; why?: string } | { state: "error"; why: string; code?: number };

/** A paired device, as the loop reaches it. */
export type LoopDevice = { name: string; publicKey: string; addresses: readonly string[] };

/**
 * How this device's daemon runs the loop for a forward it keeps (kept-forwards.ts), in place of a
 * command's own process: ended by `signal` rather than by a signal to the process, over the
 * daemon's standing link alone, which never wakes a device, and saying everything to its log.
 * Only Gone ends it by itself: anything else the device refuses is said, and asked again once a
 * program connects.
 */
export interface Keeping {
  /** Listening on 127.0.0.1 already. */
  server: net.Server;
  /** Aborted to end it: cns forward --stop, or the daemon stopping. */
  signal: AbortSignal;
  /** A line for the daemon's log. */
  say(message: string): void;
  /** The device as it is paired here now; throws Gone once it is not. */
  saved(): LoopDevice;
  /** The daemon's standing link to the device, once it has one that answered; rejects only once `signal` aborts. */
  link(signal: AbortSignal): Promise<DeviceLink>;
  /** What it is doing now. */
  state(state: LoopState): void;
}

/**
 * Listen on 127.0.0.1:`local` here, and carry each TCP connection to the device saved as `name`
 * as `how` says, over the local daemon's link to it, else one of this command's own
 * (openDeviceLink). When the link is lost, its connections close and the listener stays: it
 * reconnects with cns shell's backoff, and a new connection waits up to CONNECT_MS for it.
 * Returns the exit status: what `how.failure` says, 3 when the device is no longer saved here as
 * itself, 1 for another failure at first, and 130, 143 or 129 after Ctrl-C or another signal.
 * With `keeping`, this device's daemon runs it for a kept forward: it returns 0 once stopped,
 * and 3 once the device is Gone.
 */
export async function overLink<H extends Handle>(name: string, local: number, how: Carrying<H>, keeping?: Keeping): Promise<number> {
  const Name = `${how.what[0]!.toUpperCase()}${how.what.slice(1)}`;
  const tell = keeping?.say ?? say;
  let saved: () => LoopDevice;
  if (keeping) saved = keeping.saved;
  else {
    const { publicKey } = resolvePeer(name);
    /**
     * The device as it is saved here now. Read again for each link and each connection: a device
     * unpaired or removed here meanwhile, or another device saved under its name, is not reached.
     */
    saved = () => {
      let device: ReturnType<typeof resolvePeer>;
      try { device = resolvePeer(name); } catch (error) { throw new Gone(errorMessage(error), 3); }
      if (device.publicKey !== publicKey) throw new Gone(`${name} is saved here for another device now; start cns ${how.what} again to reach it.`, 3);
      return device;
    };
  }
  const identity = keeping ? undefined : ensureIdentity().identity;
  if (!keeping) await secureReady();
  const finished = Promise.withResolvers<undefined>();
  const stopping = new AbortController();
  let code: number | undefined;
  /** End the command with `exit`, saying why when there is a message. */
  const finish = (exit: number, message?: string) => {
    if (code !== undefined) return;
    if (message) tell(message);
    code = exit;
    stopping.abort();
    finished.resolve(undefined);
  };
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  // A kept forward is the daemon's: its signals stop the daemon, which stops what it keeps.
  const handlers = keeping ? [] : Object.entries(signals).map(([signal, exit]) => {
    const handler = () => finish(exit);
    // A platform that lacks one of these signals never sends it.
    try { process.once(signal, handler); } catch {}
    return [signal, handler] as const;
  });
  const stop = () => finish(0);
  keeping?.signal.addEventListener("abort", stop, { once: true });
  if (keeping?.signal.aborted) stop();
  let linked: Linked<H> | undefined;
  /** New connections waiting for a link. */
  const waiting = new Set<() => void>();
  /** Kept: why the device refused the forward or its last connection, until one is carried again. */
  let refused: string | undefined;
  /** Kept and refused: what wakes the loop, which waits for a new connection before it asks the device again. */
  const wanted = new Set<() => void>();
  let open = 0;
  const server = keeping?.server ?? await listen(local, how.instead).catch((error: unknown) => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    throw error;
  });

  /** Wait for a link, up to CONNECT_MS, unless the connection closes first. */
  const linkFor = (socket: net.Socket) => new Promise<Linked<H> | undefined>((resolve) => {
    if (linked || code !== undefined) return resolve(linked);
    const done = () => { clearTimeout(timer); waiting.delete(done); socket.off("close", done); resolve(code === undefined ? linked : undefined); };
    const timer = setTimeout(done, CONNECT_MS);
    waiting.add(done);
    socket.once("close", done);
    for (const want of [...wanted]) want();
  });

  /** Carry one local connection to the device. */
  async function accepted(socket: net.Socket) {
    // A reset shows as the connection closing.
    socket.on("error", () => {});
    if (open >= MAX_FORWARD_CONNECTIONS) {
      socket.destroy();
      tell(`refused a connection to 127.0.0.1:${local}: ${MAX_FORWARD_CONNECTIONS} connections are open through this ${how.what} already, as many as it carries.`);
      return;
    }
    open++;
    socket.once("close", () => { open--; });
    try { saved(); }
    catch (error) {
      socket.destroy();
      if (error instanceof Final) finish(error.code, error.message);
      return;
    }
    const target = await how.accept(socket);
    if (!target) return;
    const at = await linkFor(socket);
    if (!at) {
      const why = refused ?? `the link to ${name} did not come back within ${CONNECT_MS / 1000} seconds.`;
      // A kept forward's refusal was said as it came, not again for each connection it closes.
      if (!socket.destroyed && code === undefined && refused === undefined) tell(`closed a new connection: ${why}`);
      if (target.reply) endWith(socket, target.reply(new Error(why)));
      else socket.destroy();
      return;
    }
    try {
      await carry({ connect: (sink) => target.connect(at.handle, sink) }, socket, at.flow, at.tunnels, target.reply);
      // Carried again after the device refused one.
      if (keeping && refused !== undefined && at === linked) {
        refused = undefined;
        keeping.state({ state: "listening", via: at.via });
      }
    } catch (error) {
      // A connection that a lost link took is reported with the link.
      if (at !== linked || !at.link.open) return;
      const final = how.failure(error, false);
      // Kept: the device checks each connection, so the next one may be let through again.
      if (final && keeping && !(final instanceof Gone)) {
        if (final.message !== refused) tell(final.message);
        refused = final.message;
        keeping.state({ state: "error", why: final.message, code: final.code });
        return;
      }
      if (final) return finish(final.code, final.message);
      tell(target.failed ? target.failed(error) : `${name}: ${errorMessage(error)}`);
    }
  }
  server.on("connection", (socket: net.Socket) => { void accepted(socket); });

  const end = (at: Linked<H>, why: string) => {
    for (const tunnel of at.tunnels) tunnel.close(why);
    at.handle[Symbol.dispose]();
    at.link.remote[Symbol.dispose]();
    at.link.close(`${Name} ended`);
  };
  /** One link to the device and the command's handle on it. */
  async function reach(first: boolean): Promise<Linked<H> & { line: string }> {
    const device = saved();
    let link: DeviceLink;
    // Only before anything was carried: a device that sleeps later is reconnected to, as one that moved.
    try { link = keeping ? await keeping.link(stopping.signal) : await openOrWake(name, (signal, lend) => openDeviceLink(device, identity!, signal, undefined, { lend }), stopping.signal, first && how.wake === true); }
    catch (error) { throw error instanceof AuthError ? error : new Error(`Cannot connect to ${name}: ${errorMessage(error)}`, { cause: error }); }
    try {
      const { handle, line } = await how.open(link.remote, first);
      const via = link.lent && !keeping ? `this device's daemon (${link.via === "relay" ? "through the relay" : "directly"})` : link.via === "relay" ? "the relay" : "a direct link";
      return { link, handle, flow: new Flow(), tunnels: new Set(), via, line: line(via) };
    } catch (error) {
      const lost = !link.open;
      link.remote[Symbol.dispose]();
      link.close(`${Name} refused`);
      // Kept: a link that went while the device was asked is waited for again.
      throw keeping && lost ? new LinkLost(`The link to ${name} was lost.`, { cause: error }) : error;
    }
  }
  /** Wait `ms`, unless the loop ends first. */
  const pause = (ms: number) => Promise.race([new Promise((resolve) => setTimeout(resolve, ms)), finished.promise]);
  /** Kept and refused: until a new connection waits for a link, or the loop ends. */
  const wantedAgain = () => waiting.size ? Promise.resolve() : new Promise<void>((resolve) => {
    const want = () => { wanted.delete(want); resolve(); };
    wanted.add(want);
    void finished.promise.then(want);
  });
  try {
    let first = true;
    let wait = RETRY_MIN_MS;
    for (;;) {
      if (code !== undefined) return code;
      if (keeping && refused === undefined) keeping.state({ state: "waiting" });
      let next: (Linked<H> & { line: string }) | undefined;
      const reaching = reach(first);
      try { next = await Promise.race([reaching, finished.promise]); }
      catch (error) {
        if (code !== undefined) return code;
        const final = how.failure(error, first);
        if (keeping && error instanceof LinkLost) {
          await pause(wait);
          wait = Math.min(RETRY_MAX_MS, wait * 2);
          continue;
        }
        if (keeping && !(final instanceof Gone)) {
          // Refused: said once, and asked again once a program connects, after a pause that
          // doubles from RETRY_MIN_MS to RETRY_MAX_MS with each refusal in a row, so a refusal
          // fills neither log while nothing uses the port.
          const why = final?.message ?? errorMessage(error);
          if (why !== refused) tell(why);
          refused = why;
          keeping.state({ state: "error", why, code: final?.code ?? 1 });
          for (const wake of [...waiting]) wake();
          await pause(wait);
          wait = Math.min(RETRY_MAX_MS, wait * 2);
          await wantedAgain();
          continue;
        }
        if (final) { finish(final.code, final.message); return final.code; }
        // Nothing was carried yet: say what failed, in words that may be the device's, and stop.
        if (first) { finish(1, errorMessage(error)); return 1; }
        await pause(wait);
        wait = Math.min(RETRY_MAX_MS, wait * 2);
        continue;
      }
      // Stopped while reaching the device: a link that comes later ends at once.
      if (!next) { void reaching.then((late) => end(late, `${Name} ended`), () => {}); return code!; }
      linked = next;
      wait = RETRY_MIN_MS;
      refused = undefined;
      keeping?.state({ state: "listening", via: next.via });
      tell(next.line);
      first = false;
      for (const wake of [...waiting]) wake();
      await Promise.race([next.link.done, finished.promise]);
      linked = undefined;
      const lost = next.tunnels.size;
      end(next, "The link to the device was lost.");
      if (code !== undefined) return code;
      tell(`the link to ${name} was lost; ${lost} connection${lost === 1 ? "" : "s"} closed; ${keeping ? "waiting for it to come back" : "reconnecting (Ctrl-C stops)"}`);
    }
  } finally {
    code ??= 1;
    if (linked) end(linked, `${Name} ended`);
    for (const wake of [...waiting]) wake();
    for (const want of [...wanted]) want();
    server.close();
    for (const [signal, handler] of handlers) process.off(signal, handler);
    keeping?.signal.removeEventListener("abort", stop);
  }
}
