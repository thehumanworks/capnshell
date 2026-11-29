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
 * after it is lost while the listener stays.
 */

/** Say `message` on stderr, as cns forward and cns proxy say everything: it can hold the device's words. */
export const say = (message: string) => { process.stderr.write(`cns: ${strictlyPrintable(message)}\n`); };

/** A failure that ends the command, with its exit status. */
export class Final extends Error {
  constructor(message: string, readonly code: number) { super(message); }
}

/** Listen on 127.0.0.1 only, at `local`; `instead` is the command to suggest with another port. */
export function listen(local: number, instead: (port: number) => string): Promise<net.Server> {
  const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true });
  const other = local + 10000 <= 65535 ? local + 10000 : local - 10000;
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
 * Listen on 127.0.0.1:`local` here, and carry each TCP connection to the device saved as `name`
 * as `how` says, over the local daemon's link to it, else one of this command's own
 * (openDeviceLink). When the link is lost, its connections close and the listener stays: it
 * reconnects with cns shell's backoff, and a new connection waits up to CONNECT_MS for it.
 * Returns the exit status: what `how.failure` says, 3 when the device is no longer saved here as
 * itself, 1 for another failure at first, and 130, 143 or 129 after Ctrl-C or another signal.
 */
export async function overLink<H extends Handle>(name: string, local: number, how: Carrying<H>): Promise<number> {
  const Name = `${how.what[0]!.toUpperCase()}${how.what.slice(1)}`;
  const { publicKey } = resolvePeer(name);
  /**
   * The device as it is saved here now. Read again for each link and each connection: a device
   * unpaired or removed here meanwhile, or another device saved under its name, is not reached.
   */
  const saved = () => {
    let device: ReturnType<typeof resolvePeer>;
    try { device = resolvePeer(name); } catch (error) { throw new Final(errorMessage(error), 3); }
    if (device.publicKey !== publicKey) throw new Final(`${name} is saved here for another device now; start cns ${how.what} again to reach it.`, 3);
    return device;
  };
  const { identity } = ensureIdentity();
  await secureReady();
  const finished = Promise.withResolvers<undefined>();
  const stopping = new AbortController();
  let code: number | undefined;
  /** End the command with `exit`, saying why when there is a message. */
  const finish = (exit: number, message?: string) => {
    if (code !== undefined) return;
    if (message) say(message);
    code = exit;
    stopping.abort();
    finished.resolve(undefined);
  };
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  const handlers = Object.entries(signals).map(([signal, exit]) => {
    const handler = () => finish(exit);
    // A platform that lacks one of these signals never sends it.
    try { process.once(signal, handler); } catch {}
    return [signal, handler] as const;
  });
  let linked: Linked<H> | undefined;
  /** New connections waiting for a link. */
  const waiting = new Set<() => void>();
  let open = 0;
  const server = await listen(local, how.instead).catch((error: unknown) => {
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
  });

  /** Carry one local connection to the device. */
  async function accepted(socket: net.Socket) {
    // A reset shows as the connection closing.
    socket.on("error", () => {});
    if (open >= MAX_FORWARD_CONNECTIONS) {
      socket.destroy();
      say(`refused a connection to 127.0.0.1:${local}: ${MAX_FORWARD_CONNECTIONS} connections are open through this ${how.what} already, as many as it carries.`);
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
      const why = `the link to ${name} did not come back within ${CONNECT_MS / 1000} seconds.`;
      if (!socket.destroyed && code === undefined) say(`closed a new connection: ${why}`);
      if (target.reply) endWith(socket, target.reply(new Error(why)));
      else socket.destroy();
      return;
    }
    try { await carry({ connect: (sink) => target.connect(at.handle, sink) }, socket, at.flow, at.tunnels, target.reply); }
    catch (error) {
      // A connection that a lost link took is reported with the link.
      if (at !== linked || !at.link.open) return;
      const final = how.failure(error, false);
      if (final) return finish(final.code, final.message);
      say(target.failed ? target.failed(error) : `${name}: ${errorMessage(error)}`);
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
    try { link = await openOrWake(name, (signal, lend) => openDeviceLink(device, identity, signal, undefined, { lend }), stopping.signal, first && how.wake === true); }
    catch (error) { throw error instanceof AuthError ? error : new Error(`Cannot connect to ${name}: ${errorMessage(error)}`, { cause: error }); }
    try {
      const { handle, line } = await how.open(link.remote, first);
      const via = link.lent ? `this device's daemon (${link.via === "relay" ? "through the relay" : "directly"})` : link.via === "relay" ? "the relay" : "a direct link";
      return { link, handle, flow: new Flow(), tunnels: new Set(), via, line: line(via) };
    } catch (error) { link.remote[Symbol.dispose](); link.close(`${Name} refused`); throw error; }
  }
  try {
    let first = true;
    let wait = RETRY_MIN_MS;
    for (;;) {
      if (code !== undefined) return code;
      let next: (Linked<H> & { line: string }) | undefined;
      const reaching = reach(first);
      try { next = await Promise.race([reaching, finished.promise]); }
      catch (error) {
        if (code !== undefined) return code;
        const final = how.failure(error, first);
        if (final) { finish(final.code, final.message); return final.code; }
        // Nothing was carried yet: say what failed, in words that may be the device's, and stop.
        if (first) { finish(1, errorMessage(error)); return 1; }
        await Promise.race([new Promise((resolve) => setTimeout(resolve, wait)), finished.promise]);
        wait = Math.min(RETRY_MAX_MS, wait * 2);
        continue;
      }
      // Stopped while reaching the device: a link that comes later ends at once.
      if (!next) { void reaching.then((late) => end(late, `${Name} ended`), () => {}); return code!; }
      linked = next;
      wait = RETRY_MIN_MS;
      say(next.line);
      first = false;
      for (const wake of [...waiting]) wake();
      await Promise.race([next.link.done, finished.promise]);
      linked = undefined;
      const lost = next.tunnels.size;
      end(next, "The link to the device was lost.");
      if (code !== undefined) return code;
      say(`the link to ${name} was lost; ${lost} connection${lost === 1 ? "" : "s"} closed; reconnecting (Ctrl-C stops)`);
    }
  } finally {
    code ??= 1;
    if (linked) end(linked, `${Name} ended`);
    for (const wake of [...waiting]) wake();
    server.close();
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}
