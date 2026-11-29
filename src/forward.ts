import dns from "node:dns";
import net from "node:net";
import os from "node:os";
import { RpcTarget } from "capnweb";
import { z } from "zod";
import { errorMessage } from "./errors.js";
import { destination, ipOf, leftFromCard, localNetworks, networkText, type Interfaces } from "./local-networks.js";

/*
 * cns forward (docs/adr/0011-port-forwarding.md): each TCP connection to the forwarding device's
 * port is carried to a port on localhost on the paired device, over the link both already hold.
 * Bytes cross as awaited calls of at most FORWARD_CHUNK_BYTES, each way. A call is answered once
 * its bytes are written to the socket at the other end; with at most CONNECTION_WINDOW calls
 * unanswered per connection, and FORWARD_WINDOW per forward, a full window pauses the socket
 * that is read, so TCP slows the program at either end, and a forward never queues more than
 * 512 KiB in front of keystrokes on the link.
 */

/** Bytes in one call at most, as for exec. */
export const FORWARD_CHUNK_BYTES = 64 * 1024;
/** Calls one connection may have unanswered in each direction: 256 KiB. */
export const CONNECTION_WINDOW = 4;
/** Calls one forward may have unanswered in each direction, over all its connections: 512 KiB. */
export const FORWARD_WINDOW = 8;
/** TCP connections one forward carries at once. */
export const MAX_FORWARD_CONNECTIONS = 32;
/** Forwards one paired device holds on a device at once, over all its links. */
export const MAX_FORWARDS = 8;
/** How long a device tries to reach the port, on 127.0.0.1 and then ::1. */
export const CONNECT_MS = 10_000;

export const portSchema = z.int().min(1).max(65535);

/** What one end of a connection calls on the other: write or data, and end. */
interface Far { send(data: Uint8Array): PromiseLike<unknown>; end(): unknown }

/** One forward's calls that are unanswered, in each direction, over all its connections. */
export class Flow {
  sending = 0;
  receiving = 0;
  #waiting = new Set<() => void>();
  wait(wake: () => void) { this.#waiting.add(wake); }
  forget(wake: () => void) { this.#waiting.delete(wake); }
  answered() {
    this.sending--;
    for (const wake of [...this.#waiting]) { this.#waiting.delete(wake); wake(); }
  }
}

/**
 * One forwarded TCP connection at one end: its socket here, and the other end over the link,
 * which it sends to once started. What the socket reads goes out in order, then its end; while
 * the window is full the socket is paused. What comes in is answered once the socket took it,
 * and more than the window allows closes the connection.
 */
export class Tunnel {
  readonly socket: net.Socket;
  #flow: Flow;
  #far?: Far;
  /** What the socket read and has not been sent, then null for its end. */
  #queue: Array<Uint8Array | null> = [];
  #sending = 0;
  #receiving = 0;
  #error?: string;
  #gone = false;
  #closed = Promise.withResolvers<string | undefined>();
  /** Bytes the socket read, and bytes written to it. */
  read = 0;
  written = 0;
  /**
   * Resolves once the socket has closed: with why, or, when it closed cleanly, with undefined
   * once all it read has been sent too, so that what follows comes after it on the link.
   */
  readonly closed = this.#closed.promise;

  constructor(socket: net.Socket, flow: Flow) {
    this.socket = socket;
    this.#flow = flow;
    // Nothing is read before start: until then there is nobody to send it to.
    socket.pause();
    socket.on("data", (data: Buffer) => {
      this.read += data.length;
      for (let at = 0; at < data.length; at += FORWARD_CHUNK_BYTES) {
        this.#queue.push(new Uint8Array(data.buffer, data.byteOffset + at, Math.min(FORWARD_CHUNK_BYTES, data.length - at)));
      }
      this.#pump();
    });
    socket.on("end", () => { this.#queue.push(null); this.#pump(); });
    socket.on("error", (error) => { this.#error ??= errorMessage(error); });
    socket.once("close", (hadError) => {
      this.#gone = true;
      if (hadError) this.#error ??= "The connection failed.";
      this.#finish();
    });
  }

  /** Send what the socket reads to `far`. */
  start(far: Far) {
    this.#far = far;
    this.#pump();
  }

  /** Once the socket has closed: at once after a failure, else once the queue is sent. */
  #finish() {
    if (!this.#gone) return;
    if (this.#error !== undefined) { this.#queue = []; this.#flow.forget(this.#pump); }
    if (!this.#queue.length) this.#closed.resolve(this.#error);
  }

  #pump = () => {
    const far = this.#far;
    if (!far || this.#error !== undefined) return;
    while (this.#queue.length) {
      const next = this.#queue[0]!;
      if (next !== null && (this.#sending >= CONNECTION_WINDOW || this.#flow.sending >= FORWARD_WINDOW)) break;
      this.#queue.shift();
      // The end follows the data on the link, in order, without waiting for its answers. Each
      // call runs in a microtask, in order, so one the other end broke fails as a rejection,
      // which closes this connection, and never throws in the socket's handler.
      if (next === null) { void Promise.resolve().then(() => far.end()).catch((error: unknown) => this.close(errorMessage(error))); continue; }
      this.#sending++;
      this.#flow.sending++;
      Promise.resolve().then(() => far.send(next)).then(() => { this.#sending--; this.#flow.answered(); this.#pump(); },
        (error: unknown) => { this.#sending--; this.#flow.answered(); this.close(errorMessage(error)); });
    }
    if (!this.#queue.length) { this.socket.resume(); this.#finish(); return; }
    this.socket.pause();
    // An answer to one of its own calls pumps again; one to another connection's does when the forward was full.
    if (this.#sending < CONNECTION_WINDOW) this.#flow.wait(this.#pump);
  };

  /**
   * Write what the other end sent: answered once the socket has taken it. With `after`, as before
   * cns proxy's reply, written once that settles, and counted toward the windows meanwhile.
   */
  receive(data: unknown, after?: Promise<void>): Promise<void> {
    if (!(data instanceof Uint8Array) || data.byteLength > FORWARD_CHUNK_BYTES) return this.#refuse(`A forwarded chunk is a Uint8Array of at most ${FORWARD_CHUNK_BYTES} bytes.`);
    if (this.socket.destroyed) return Promise.resolve();
    if (!this.socket.writable) return this.#refuse("The other end sent bytes after its end.");
    if (this.#receiving >= CONNECTION_WINDOW || this.#flow.receiving >= FORWARD_WINDOW) {
      return this.#refuse(`The other end sent more than ${CONNECTION_WINDOW} chunks unanswered on one connection, or ${FORWARD_WINDOW} on one forward.`);
    }
    this.#receiving++;
    this.#flow.receiving++;
    const write = () => new Promise<void>((resolve) => {
      if (this.socket.destroyed) return resolve();
      this.written += data.byteLength;
      this.socket.write(data, () => resolve());
    });
    return (after ? after.then(write) : write()).finally(() => { this.#receiving--; this.#flow.receiving--; });
  }

  #refuse(reason: string): Promise<never> {
    this.close(reason);
    return Promise.reject(new Error(reason));
  }

  /** The other end sends nothing more: half-close the socket, once what it sent is written. */
  ended() { this.socket.end(); }

  /** Write `last`, then close the socket, sending nothing it read: a refusal, for `reason`. */
  closeWith(last: Uint8Array, reason: string) {
    this.#error ??= reason;
    this.#queue = [];
    endWith(this.socket, last);
  }

  /** Close the socket at once, and stop sending, for `reason` when there is one. */
  close(reason?: string) {
    if (reason) this.#error ??= reason;
    this.socket.destroy();
    // A socket that had closed already has nothing to send now.
    this.#finish();
  }
}

/** Write `last` to `socket`, then close it: what a refused connection gets, such as cns proxy's SOCKS reply. */
export function endWith(socket: net.Socket, last: Uint8Array) {
  if (!socket.destroyed) socket.end(last, () => socket.destroy());
}

/** What a device calls on the forwarding device's end of a connection. */
export interface ForwardSink {
  /** Bytes from the port, at most FORWARD_CHUNK_BYTES. */
  data(data: Uint8Array): void | Promise<void>;
  /** The port sends nothing more. */
  end(): void | Promise<void>;
  /** The device's socket closed: with why, or undefined when it closed cleanly. */
  closed(reason?: string): void | Promise<void>;
}
type SinkStub = ForwardSink & { dup?(): SinkStub; [Symbol.dispose]?(): void };

/** One connection to the port, as the forwarding device holds it. Releasing it closes the connection. */
export class PortConnection extends RpcTarget {
  #tunnel: Tunnel;
  constructor(tunnel: Tunnel) { super(); this.#tunnel = tunnel; }
  /** Bytes for the port, at most FORWARD_CHUNK_BYTES; answered once they are written. */
  write(data: Uint8Array) { return this.#tunnel.receive(data); }
  /** Nothing more comes for the port: half-close the connection. */
  end() { this.#tunnel.ended(); }
  [Symbol.dispose]() { this.#tunnel.close("The forwarding device closed the connection."); }
}

export interface ForwardStats { connections: number; bytesIn: number; bytesOut: number }

/** Forwards each paired device holds here, by its fingerprint, over all its links. */
const held = new Map<string | null, number>();

/**
 * What the device holds for one forward or proxy: its connections, their windows and what they
 * carried. It counts toward the MAX_FORWARDS of `owner`, the device's fingerprint, until closed.
 */
class Carrier {
  #owner: string | null;
  #flow = new Flow();
  #tunnels = new Set<Tunnel>();
  #connecting = 0;
  closed = false;
  #stats: ForwardStats = { connections: 0, bytesIn: 0, bytesOut: 0 };
  #ended = Promise.withResolvers<ForwardStats>();
  readonly ended = this.#ended.promise;

  constructor(owner: string | null) {
    const count = held.get(owner) ?? 0;
    if (count >= MAX_FORWARDS) throw new Error(`A device holds at most ${MAX_FORWARDS} forwards here at once; stop one of the others first.`);
    held.set(owner, count + 1);
    this.#owner = owner;
  }

  /** Open a connection that `dial` makes. What it sends goes to `sink`. */
  async open(sink: ForwardSink, dial: () => Promise<net.Socket>): Promise<PortConnection> {
    const given = sink as Partial<Record<keyof ForwardSink, unknown>> | null | undefined;
    if (!given || (typeof given !== "object" && typeof given !== "function") || typeof given.data !== "function" || typeof given.end !== "function" || typeof given.closed !== "function") {
      throw new Error("A forward sink has data, end and closed.");
    }
    if (this.closed) throw new Error("This forward has ended.");
    if (this.#tunnels.size + this.#connecting >= MAX_FORWARD_CONNECTIONS) throw new Error(`A forward carries at most ${MAX_FORWARD_CONNECTIONS} connections at once.`);
    // Parameters are released after the call returns; keep our own reference.
    const far = (sink as SinkStub).dup?.() ?? sink as SinkStub;
    this.#connecting++;
    let socket: net.Socket;
    try { socket = await dial(); }
    catch (error) { far[Symbol.dispose]?.(); throw error; }
    finally { this.#connecting--; }
    if (this.closed) { socket.destroy(); far[Symbol.dispose]?.(); throw new Error("This forward has ended."); }
    const tunnel = new Tunnel(socket, this.#flow);
    this.#tunnels.add(tunnel);
    this.#stats.connections++;
    tunnel.start({ send: (data) => Promise.resolve(far.data(data)), end: () => far.end() });
    void tunnel.closed.then((reason) => {
      this.#tunnels.delete(tunnel);
      this.#stats.bytesIn += tunnel.written;
      this.#stats.bytesOut += tunnel.read;
      void Promise.resolve().then(() => far.closed(reason)).catch(() => {}).finally(() => far[Symbol.dispose]?.());
    });
    return new PortConnection(tunnel);
  }

  /** Close every connection, once: false when it was closed already. */
  close(): boolean {
    if (this.closed) return false;
    this.closed = true;
    const count = held.get(this.#owner) ?? 1;
    if (count > 1) held.set(this.#owner, count - 1); else held.delete(this.#owner);
    const closing = [...this.#tunnels].map((tunnel) => { tunnel.close("The forward ended."); return tunnel.closed; });
    void Promise.all(closing).then(() => this.#ended.resolve({ ...this.#stats }));
    return true;
  }
}

/**
 * A forward to `port` on localhost on this device, which a paired device holds: connect opens a
 * connection. Releasing it closes its connections, and `ended` then gives what it carried. It
 * counts toward the MAX_FORWARDS of `owner`, the device's fingerprint, until then.
 */
export class PortForward extends RpcTarget {
  #port: number;
  #carrier: Carrier;
  #onClose: (forward: PortForward) => void;
  /** What the forward carried, once it has ended and its connections have closed. */
  readonly ended: Promise<ForwardStats>;

  constructor(port: number, owner: string | null, onClose: (forward: PortForward) => void = () => {}) {
    super();
    this.#carrier = new Carrier(owner);
    this.ended = this.#carrier.ended;
    this.#port = port;
    this.#onClose = onClose;
  }

  /** Open a connection to the port: 127.0.0.1, else ::1. What the port sends goes to `sink`. */
  connect(sink: ForwardSink): Promise<PortConnection> { return this.#carrier.open(sink, () => dialLocal(this.#port)); }

  [Symbol.dispose]() { if (this.#carrier.close()) this.#onClose(this); }
}

/** A connection to `host`, an IP literal, on `port`, or why not by `deadline`: with the code ETIMEDOUT then. */
function connectBy(host: string, port: number, deadline: number): Promise<net.Socket> {
  const socket = net.connect({ host, port, allowHalfOpen: true });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); }, Math.max(0, deadline - Date.now()));
    socket.once("connect", () => { clearTimeout(timer); resolve(socket); });
    socket.once("error", (error) => { clearTimeout(timer); socket.destroy(); reject(error); });
  });
}

/** A connection to `port` on localhost here, on 127.0.0.1 or else ::1, as many services listen on only one of them. */
async function dialLocal(port: number): Promise<net.Socket> {
  const deadline = Date.now() + CONNECT_MS;
  const codes: unknown[] = [];
  for (const host of ["127.0.0.1", "::1"]) {
    try { return await connectBy(host, port, deadline); }
    catch (error) {
      if (Date.now() >= deadline) throw new Error(`port ${port} there did not answer within ${CONNECT_MS / 1000} seconds.`);
      codes.push((error as NodeJS.ErrnoException).code ?? errorMessage(error));
    }
  }
  if (codes[0] === "ECONNREFUSED") throw new Error(`nothing listens on port ${port} there. Start the service, then connect again.`);
  throw new Error(`port ${port} there cannot be reached (${codes.join(", ")}).`);
}

/** The longest name cns proxy resolves: letters, digits, -, _ and ., as DNS and hosts files write them. */
const NAME = /^[A-Za-z0-9_.-]{1,253}$/;
/** Allowed addresses of one name tried at most. */
export const MAX_ADDRESSES = 8;
/** Distinct destinations a proxy's audit entry names at most. */
export const MAX_DESTINATIONS = 16;
/** Names one proxy resolves at once at most. */
export const MAX_LOOKUPS = MAX_FORWARD_CONNECTIONS;

export interface ProxyStats extends ForwardStats { refused: number; destinations: string[] }
/** How a proxy reaches the network here; tests pass their own. */
export interface Reach {
  interfaces(): Interfaces;
  lookup(name: string): Promise<Array<{ address: string }>>;
  connect(address: string, port: number, deadline: number): Promise<net.Socket>;
}
const here: Reach = {
  interfaces: () => os.networkInterfaces(),
  lookup: (name) => dns.promises.lookup(name, { all: true }),
  connect: connectBy,
};

/** A refused destination, with the SOCKS reply cns proxy gives for it: 1 failure, 2 not allowed, 4 unreachable or not resolved, 5 refused. */
const refusal = <R extends 1 | 2 | 4 | 5>(message: string, reply: R) => Object.assign(new Error(message), { reply });
/** Why a connection to `target` failed on this device, with its SOCKS reply: 5 refused there, else 4. */
export function dialFailure(error: unknown, target: string, platform = process.platform): Error & { reply: 4 | 5 } {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ECONNREFUSED") return refusal(`nothing listens on ${target} there.`, 5);
  if (code === "ETIMEDOUT") return refusal(`${target} did not answer within ${CONNECT_MS / 1000} seconds there.`, 4);
  // macOS 15 and later may keep a program off the local network until it is allowed, as for cns wake.
  const hint = platform === "darwin" && (code === "EHOSTUNREACH" || code === "EPERM")
    ? " macOS may keep cns off the local network there: allow what runs it in System Settings > Privacy & Security > Local Network." : "";
  return refusal(`${target} cannot be reached there (${code ?? errorMessage(error)}).${hint}`, 4);
}
/** HOST:PORT, with an IPv6 literal in brackets. */
export const hostPort = (host: string, port: number) => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/**
 * cns proxy's handle on this device (docs/adr/0015-socks-proxy.md): connections to hosts on its
 * private local networks, and to the device itself only on a port `itself` allows. A name is
 * resolved here, every address it resolves to is checked, and the checked literal is dialed, so
 * nothing resolves twice. A connection to a local network must leave from the card on it. It
 * counts as one of the owner's forwards, with a forward's windows and limits.
 */
export class NetworkProxy extends RpcTarget {
  #carrier: Carrier;
  #itself: (port: number) => string | undefined;
  #onClose: (proxy: NetworkProxy) => void;
  #reach: Reach;
  #refused = 0;
  #destinations = new Set<string>();
  /** Lookups that have not ended, those that took too long included. */
  #lookups = 0;
  /** What the proxy carried, once it has ended and its connections have closed. */
  readonly ended: Promise<ProxyStats>;

  constructor(owner: string | null, itself: (port: number) => string | undefined, onClose: (proxy: NetworkProxy) => void = () => {}, reach = here) {
    super();
    this.#carrier = new Carrier(owner);
    this.ended = this.#carrier.ended.then((stats) => ({ ...stats, refused: this.#refused, destinations: [...this.#destinations] }));
    this.#itself = itself;
    this.#onClose = onClose;
    this.#reach = reach;
  }

  /** The local networks here now, such as 192.168.1.0/24. */
  networks(): string[] { return [...new Set(localNetworks(this.#reach.interfaces()).map(networkText))]; }

  /** Open a connection to `host`, a name or an IP literal, on `port`. What it sends goes to `sink`. */
  connect(host: string, port: number, sink: ForwardSink): Promise<PortConnection> {
    return this.#carrier.open(sink, () => this.#dial(host, port)).catch((error: unknown) => {
      if ((error as { reply?: unknown }).reply === 2) this.#refused++;
      throw error;
    });
  }

  async #dial(host: string, port: number): Promise<net.Socket> {
    const deadline = Date.now() + CONNECT_MS;
    if (!portSchema.safeParse(port).success || typeof host !== "string" || (!ipOf(host) && !NAME.test(host))) {
      throw refusal("cns proxy takes a port from 1 to 65535, and an IP address or a name of at most 253 characters: letters, digits, -, _ and dots.", 2);
    }
    const interfaces = this.#reach.interfaces();
    const literal = ipOf(host) !== undefined;
    let addresses = [host];
    if (!literal) {
      if (this.#lookups >= MAX_LOOKUPS) throw refusal(`${MAX_LOOKUPS} names are still resolving there for this proxy; try again once one has.`, 1);
      // A lookup cannot be cancelled: one that took too long keeps its place until it ends.
      this.#lookups++;
      const lookup = (async () => this.#reach.lookup(host))();
      void lookup.then(() => { this.#lookups--; }, () => { this.#lookups--; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(refusal(`${host} did not resolve within ${CONNECT_MS / 1000} seconds there.`, 4)), CONNECT_MS); });
      try { addresses = (await Promise.race([lookup, late])).map((found) => found.address); }
      catch (error) { throw (error as { reply?: unknown }).reply ? error : refusal(`${host} does not resolve there.`, 4); }
      finally { clearTimeout(timer); }
      if (!addresses.length) throw refusal(`${host} does not resolve there.`, 4);
    }
    const checked = addresses.map((address) => ({ address, verdict: destination(address, port, interfaces, this.#itself) }));
    const allowed = checked.flatMap(({ verdict }) => "dial" in verdict ? [verdict] : []).slice(0, MAX_ADDRESSES);
    if (!allowed.length) {
      const [first] = checked;
      const why = first && "why" in first.verdict ? first.verdict.why : "";
      throw refusal(literal ? `${host} is ${why}` : `it resolves to ${first!.address}${checked.length > 1 ? ` and ${checked.length - 1} more, none allowed` : ""}, ${why}`, 2);
    }
    let failure: Error | undefined;
    for (const { dial, networks } of allowed) {
      let socket: net.Socket;
      try { socket = await this.#reach.connect(dial, port, deadline); }
      catch (error) {
        failure = dialFailure(error, hostPort(dial, port));
        if (Date.now() >= deadline) break;
        continue;
      }
      if (networks.length && !leftFromCard(socket.localAddress, networks, interfaces)) {
        socket.destroy();
        failure = refusal(`the route to ${dial} there leaves from ${socket.localAddress ?? "another address"}, not from the card on ${networkText(networks[0]!)}, as a VPN's route that covers that network would.`, 2);
        continue;
      }
      if (this.#destinations.size < MAX_DESTINATIONS) this.#destinations.add(hostPort(host, port));
      return socket;
    }
    throw failure!;
  }

  [Symbol.dispose]() { if (this.#carrier.close()) this.#onClose(this); }
}

/**
 * The forwarding device's end of one connection: the device calls it with what the port sends,
 * and `closed` tells the forwarding device the device's socket closed.
 */
class ForwardEnd extends RpcTarget implements ForwardSink {
  #tunnel: Tunnel;
  #closed: (reason: string | undefined) => void;
  /** Settles once the connection may be written to: for cns proxy, once its SOCKS reply is. */
  #open: Promise<void>;
  constructor(tunnel: Tunnel, closed: (reason: string | undefined) => void, open: Promise<void>) {
    super();
    this.#tunnel = tunnel;
    this.#closed = closed;
    this.#open = open;
  }
  data(data: Uint8Array) { return this.#tunnel.receive(data, this.#open); }
  end() { return this.#open.then(() => this.#tunnel.ended()); }
  closed(reason?: string) { this.#closed(typeof reason === "string" ? reason : undefined); }
}

/** A connection to the port as the forwarding device holds it: a stub of the device's PortConnection. */
interface HeldConnection { write(data: Uint8Array): PromiseLike<unknown>; end(): unknown; [Symbol.dispose](): void }

/**
 * Carry `socket`, a connection to the forwarding device's port, through `forward`, the device's
 * forward: in `tunnels` until it closes. A connection that closed cleanly here waits for the
 * device to say its socket closed too; one that failed is dropped there at once. Rejects when
 * the device does not open the connection, which is then closed here. With `reply`, as for cns
 * proxy, the socket first gets what it says: of the error, when the device did not open it, and
 * then closes; else of undefined, before anything the device sends.
 */
export async function carry(forward: { connect(sink: ForwardSink): PromiseLike<unknown> }, socket: net.Socket, flow: Flow, tunnels: Set<Tunnel>,
  reply?: (error?: unknown) => Uint8Array): Promise<void> {
  const tunnel = new Tunnel(socket, flow);
  const replied = Promise.withResolvers<void>();
  // What the device sent before it opened is let go, unwritten, when it does not open.
  replied.promise.catch(() => {});
  if (!reply) replied.resolve();
  let held: HeldConnection | undefined;
  let done = false;
  const release = () => { done = true; held?.[Symbol.dispose](); held = undefined; };
  const sink = new ForwardEnd(tunnel, (reason) => { if (reason !== undefined) tunnel.close(reason); release(); }, replied.promise);
  tunnels.add(tunnel);
  void tunnel.closed.then((reason) => { tunnels.delete(tunnel); if (reason !== undefined) release(); });
  let opened: HeldConnection;
  try { opened = await forward.connect(sink) as HeldConnection; }
  catch (error) {
    if (reply) tunnel.closeWith(reply(error ?? new Error("The device did not open the connection.")), "The device did not open the connection.");
    else tunnel.close("The device did not open the connection.");
    replied.reject(new Error("The device did not open the connection."));
    throw error;
  }
  if (done) { opened[Symbol.dispose](); replied.reject(new Error("The connection closed before it opened.")); return; }
  held = opened;
  if (reply) socket.write(reply());
  replied.resolve();
  tunnel.start({ send: (data) => opened.write(data), end: () => opened.end() });
}
