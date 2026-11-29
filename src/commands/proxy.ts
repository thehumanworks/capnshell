import type net from "node:net";
import type { RpcStub } from "capnweb";
import { z } from "zod";
import { errorMessage } from "../errors.js";
import { hostPort, type NetworkProxy } from "../forward.js";
import type { ShellApi } from "../shell.js";
import { methodReply, readGreeting, readRequest, REPLY, requestReply } from "../socks.js";
import { linkFailure, portOf } from "./forward.js";
import { overLink } from "./link-loop.js";

/** The port cns proxy listens on unless told: SOCKS's own. */
export const PROXY_PORT = 1080;
/** How long a client has to send its SOCKS greeting and request. */
export const REQUEST_MS = 10_000;
/** Networks cns proxy names when it starts at most. */
const SHOWN = 64;
const networksSchema = z.array(z.string().max(64)).max(SHOWN);

/** The device's local networks, as cns proxy names them when it starts: the first SHOWN, and how many more. */
export function networksText(got: unknown): string {
  const networks = networksSchema.parse(Array.isArray(got) ? got.slice(0, SHOWN) : got);
  const more = Array.isArray(got) && got.length > SHOWN ? ` and ${got.length - SHOWN} more` : "";
  return networks.length ? `${networks.join(", ")}${more}` : "none now";
}

/** What a failure to reach the device's proxy means, or undefined when it is worth trying again. */
export const proxyFailure = (error: unknown, device: string, first: boolean) => linkFailure(error, device, first, "use its local networks", "proxy");

/**
 * Read a SOCKS5 CONNECT from `socket`, answering its greeting: the host and port it asks for,
 * or undefined once the socket was answered and closed: a request for BIND or UDP ASSOCIATE gets
 * reply 7, an unknown address type 8, a client that offers no plain method 255, and SOCKS4,
 * anything else and silence for REQUEST_MS are closed. Bytes after the request stay to be read.
 */
export function handshake(socket: net.Socket): Promise<{ host: string; port: number } | undefined> {
  return new Promise((resolve) => {
    let data = Buffer.alloc(0);
    let greeted = false;
    let settled = false;
    const done = (to: { host: string; port: number } | undefined, last?: Uint8Array) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", read);
      socket.off("close", closed);
      socket.pause();
      if (!to && last && !socket.destroyed) socket.end(last, () => socket.destroy());
      else if (!to) socket.destroy();
      resolve(to);
    };
    const read = (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      if (!greeted) {
        const greeting = readGreeting(data);
        if (greeting === "more") return;
        if (greeting === "close") return done(undefined);
        if (!greeting.noAuthentication) return done(undefined, methodReply(false));
        socket.write(methodReply(true));
        greeted = true;
        data = data.subarray(greeting.length);
      }
      const request = readRequest(data);
      if (request === "more") return;
      if (request === "close") return done(undefined);
      if ("reply" in request) return done(undefined, requestReply(request.reply));
      done({ host: request.host, port: request.port });
      // Once paused and no longer read here, so that it waits for the tunnel.
      if (data.length > request.length) socket.unshift(data.subarray(request.length));
    };
    const closed = () => done(undefined);
    const timer = setTimeout(closed, REQUEST_MS);
    socket.on("data", read);
    socket.once("close", closed);
    socket.resume();
  });
}

/** The SOCKS reply for a connection the device did not open: what it said, else 2 for a grant it lacks, else 1. */
export function replyFor(error: unknown): number {
  const reply = (error as { reply?: unknown } | null | undefined)?.reply;
  if (reply === REPLY.notAllowed || reply === REPLY.hostUnreachable || reply === REPLY.refused) return reply;
  return /^Permission denied/.test(errorMessage(error)) ? REPLY.notAllowed : REPLY.failure;
}

/**
 * `cns proxy DEVICE [--local PORT]` (docs/adr/0015-socks-proxy.md): a SOCKS5 proxy on
 * 127.0.0.1:PORT here whose connections leave from the paired device, to hosts on its local
 * networks, over the link cns holds to it (link-loop.ts). It checks only the SOCKS syntax: the
 * device decides every destination, and resolves every name. Returns the exit status as cns
 * forward does: 4 when the device does not, or no longer, lets this one use its networks.
 */
export async function proxy(name: string, options: { local?: string }): Promise<number> {
  const local = options.local === undefined ? PROXY_PORT : portOf(options.local, "--local");
  return overLink<NetworkProxy>(name, local, {
    what: "proxy",
    instead: (other) => `cns proxy ${name} --local ${other}`,
    async open(remote: RpcStub<ShellApi>, first) {
      let handle: RpcStub<NetworkProxy> | undefined;
      let list: string;
      try {
        handle = await remote.proxy() as unknown as RpcStub<NetworkProxy>;
        list = networksText(await handle.networks());
      } catch (error) {
        handle?.[Symbol.dispose]();
        throw proxyFailure(error, name, first) ?? new Error(`${name}: ${errorMessage(error)}`, { cause: error });
      }
      return {
        handle,
        line: (via) => first ? `SOCKS5 proxy on 127.0.0.1:${local} to ${name}'s local networks (${list}), via ${via} (Ctrl-C stops)` : `reconnected to ${name} via ${via}; its local networks: ${list}`,
      };
    },
    failure: (error, first) => proxyFailure(error, name, first),
    async accept(socket) {
      const to = await handshake(socket);
      if (!to) return undefined;
      const target = hostPort(to.host, to.port);
      return {
        connect: (handle, sink) => handle.connect(to.host, to.port, sink),
        reply: (error) => requestReply(error === undefined ? REPLY.ok : replyFor(error)),
        failed: (error) => `${name} ${replyFor(error) === REPLY.notAllowed ? "refused" : "could not reach"} ${target}: ${errorMessage(error)}`,
      };
    },
    turnAway(socket) {
      void handshake(socket).then((to) => { if (to && !socket.destroyed) socket.end(requestReply(REPLY.failure), () => socket.destroy()); });
    },
  });
}
