import http from "node:http";
import type net from "node:net";
import { RpcTarget } from "capnweb";
import { z } from "zod";
import {
  BODY_CHUNK_BYTES, listenerAdmits, MAX_ROUTES, placeholderPattern, routeNamePattern, sandboxVariables,
  type BodySource, type BrokerRelayApi, type BrokerReply, type WireRoute,
} from "./broker.js";
import { errorMessage } from "./errors.js";
import { senderOutsideRun } from "./loopback-sender.js";
import { variableName } from "./refs.js";

/**
 * The broker on the device that runs the command, the sandbox (docs/adr/0032-brokering-a-key-to-another-device.md):
 * a listener on 127.0.0.1 for one run, whose URL and placeholders the command gets as variables.
 * It lets in only connections from processes of the run (loopback-sender.ts) and carries each
 * request, as it was written, to home over the link the command came on, where it is checked and
 * the key added. It ends with the command.
 */

/** Systems where the listener can tell which process connected; on others --broker starts nothing. */
export const BROKER_PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "linux"];

/**
 * Why the broker cannot run on `device`, whose system is `platform`, or undefined: its listener
 * runs only where loopback-sender.ts can tell which process connected.
 */
export const brokerUnsupported = (platform: NodeJS.Platform = process.platform, device = "this device"): string | undefined => BROKER_PLATFORMS.includes(platform) ? undefined
  : `--broker needs a device on macOS or Linux, and ${device} runs ${platform === "win32" ? "Windows" : platform}, so nothing was started there.`;

const wireRouteSchema = z.strictObject({
  name: z.string().regex(routeNamePattern),
  variable: z.string().regex(variableName),
  placeholder: z.string().regex(placeholderPattern),
});
/** The `broker` option of exec: the run's routes and its channel to home. */
export const brokerOptionSchema = z.strictObject({
  routes: z.array(wireRouteSchema).min(1).max(MAX_ROUTES),
  relay: z.custom<BrokerRelayApi>((value) => value !== null && (typeof value === "object" || typeof value === "function"), "broker.relay must be the run's channel to home."),
});
export interface BrokerOption { routes: WireRoute[]; relay: BrokerRelayApi }

/** Connections the listener holds at once. */
const MAX_CONNECTIONS = 64;

/** A request's body, read as home asks for it, in chunks it accepts. */
class RequestBody extends RpcTarget implements BodySource {
  #chunks: AsyncIterator<Buffer>;
  #rest = Buffer.alloc(0);
  ended = false;
  constructor(request: http.IncomingMessage) {
    super();
    this.#chunks = request[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }
  async read(): Promise<Uint8Array | null> {
    while (!this.#rest.length) {
      if (this.ended) return null;
      const next = await this.#chunks.next();
      if (next.done) { this.ended = true; return null; }
      this.#rest = Buffer.from(next.value);
    }
    const chunk = this.#rest.subarray(0, BODY_CHUNK_BYTES);
    this.#rest = this.#rest.subarray(chunk.length);
    return new Uint8Array(chunk);
  }
  /** What can go with the request: the body up to one chunk, read to its end when it is no longer. */
  async first(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let size = 0;
    while (size < BODY_CHUNK_BYTES) {
      const chunk = await this.read();
      if (!chunk) break;
      parts.push(chunk);
      size += chunk.length;
    }
    const whole = Buffer.concat(parts);
    this.#rest = Buffer.concat([whole.subarray(BODY_CHUNK_BYTES), this.#rest]);
    if (this.#rest.length) this.ended = false;
    return new Uint8Array(whole.subarray(0, BODY_CHUNK_BYTES));
  }
}

/** The listener of one run. */
export class SandboxBroker {
  #server: http.Server;
  #port: number;
  #relay: BrokerRelayApi;
  /** The run's command, once it started: only its process tree is let in. */
  #root?: number;
  #closed = false;
  #sockets = new Set<net.Socket>();
  #senders = new WeakMap<net.Socket, Promise<string | undefined>>();
  #replies = new Set<BrokerReply>();
  /** The command's variables: each secret's placeholder and each route's base URL. */
  readonly variables: Record<string, string>;

  private constructor(server: http.Server, port: number, option: BrokerOption) {
    this.#server = server;
    this.#port = port;
    this.#relay = option.relay;
    this.variables = sandboxVariables(option.routes, port);
  }

  /** Open the listener for `option`, the `broker` option of exec. Throws, starting nothing, where the broker cannot run. */
  static async open(option: unknown): Promise<SandboxBroker> {
    const unsupported = brokerUnsupported();
    if (unsupported) throw new Error(unsupported);
    const parsed = brokerOptionSchema.parse(option) as BrokerOption;
    const server = http.createServer();
    server.maxConnections = MAX_CONNECTIONS;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const broker = new SandboxBroker(server, (server.address() as net.AddressInfo).port, parsed);
    server.on("connection", (socket: net.Socket) => {
      if (broker.#closed) { socket.destroy(); return; }
      broker.#sockets.add(socket);
      socket.once("close", () => broker.#sockets.delete(socket));
    });
    server.on("request", (request: http.IncomingMessage, response: http.ServerResponse) => { void broker.#handle(request, response); });
    return broker;
  }

  /** The run's command started as `pid`: connections from its process tree are let in from now on. */
  admit(pid: number | undefined): void { this.#root = pid; }

  /** Why the process at the other end of `socket` is not in the run, asked once for each connection. */
  #sender(socket: net.Socket): Promise<string | undefined> {
    let check = this.#senders.get(socket);
    if (!check) {
      const client = socket.remotePort;
      check = this.#root === undefined ? Promise.resolve("the run's command has not started")
        : client === undefined ? Promise.resolve("the connection has no port")
          : senderOutsideRun(this.#root, { client, server: this.#port }).catch((error: unknown) => `it could not be checked (${errorMessage(error)})`);
      this.#senders.set(socket, check);
    }
    return check;
  }

  async #handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const deny = (status: number, message: string) => {
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      response.end(`cns broker: ${message}\n`);
    };
    try {
      if (this.#closed) return deny(503, "the run has ended.");
      const admitted = listenerAdmits(await this.#sender(request.socket));
      if (!admitted.ok) return deny(admitted.status, `refused: ${admitted.reason}.`);
      const body = new RequestBody(request);
      const first = await body.first();
      const headers: [string, string][] = [];
      for (let at = 0; at + 1 < request.rawHeaders.length; at += 2) headers.push([request.rawHeaders[at]!, request.rawHeaders[at + 1]!]);
      let reply: BrokerReply;
      try { reply = await this.#relay.request({ method: request.method ?? "", target: request.url ?? "", headers }, first, body.ended ? undefined : body); }
      catch (error) { return deny(502, `the device that holds the key did not answer: ${errorMessage(error)}`); }
      this.#replies.add(reply);
      try { await this.#send(reply, response); }
      finally {
        this.#replies.delete(reply);
        (reply as Partial<Disposable>)[Symbol.dispose]?.();
      }
    } catch (error) {
      deny(502, errorMessage(error));
    }
  }

  /** Write home's reply: its head, then its body as it comes, as fast as the program reads it. */
  async #send(reply: BrokerReply, response: http.ServerResponse): Promise<void> {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of reply.headers) {
      const earlier = headers[name];
      headers[name] = earlier === undefined ? value : [...[earlier].flat(), value];
    }
    response.writeHead(reply.status, headers);
    if (reply.message !== undefined) { response.end(reply.message); return; }
    if (!reply.body) { response.end(); return; }
    let gone = false;
    response.once("close", () => { gone = true; });
    for (;;) {
      if (gone || this.#closed) { response.destroy(); return; }
      const chunk = await reply.body.read();
      if (chunk === null || chunk === undefined) break;
      if (!response.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = () => { response.off("drain", done); response.off("close", done); resolve(); };
          response.once("drain", done);
          response.once("close", done);
        });
      }
    }
    response.end();
  }

  /** The command has ended: the listener closes, with every connection and every reply under way. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    for (const socket of this.#sockets) socket.destroy();
    for (const reply of this.#replies) (reply as Partial<Disposable>)[Symbol.dispose]?.();
    this.#replies.clear();
    await closed;
  }
}
