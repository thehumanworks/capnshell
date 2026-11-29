import { formatIp } from "./local-networks.js";

/*
 * SOCKS5 (RFC 1928) as cns proxy speaks it (docs/adr/0015-socks-proxy.md): no authentication and
 * CONNECT only. Pure: each reader takes what the client sent so far and says what it holds.
 */

/** The reply codes cns proxy sends. */
export const REPLY = { ok: 0, failure: 1, notAllowed: 2, networkUnreachable: 3, hostUnreachable: 4, refused: 5, unsupportedCommand: 7, unsupportedAddress: 8 } as const;

/** What a client's first bytes hold: the greeting's length and whether it offers no authentication, more to come, or a close. */
export type Greeting = { length: number; noAuthentication: boolean } | "more" | "close";

/** Read the greeting: version 5, a count of methods, the methods. SOCKS4, or anything else, is closed. */
export function readGreeting(data: Uint8Array): Greeting {
  if (!data.length) return "more";
  if (data[0] !== 5) return "close";
  if (data.length < 2) return "more";
  const count = data[1]!;
  if (data.length < 2 + count) return "more";
  return { length: 2 + count, noAuthentication: data.subarray(2, 2 + count).includes(0) };
}

/** The answer to a greeting: no authentication, or none acceptable (255). */
export const methodReply = (noAuthentication: boolean) => Uint8Array.of(5, noAuthentication ? 0 : 0xff);

/**
 * What a request holds: CONNECT to a host, as a name (its bytes as Latin-1, which the device then
 * checks) or an IP literal, and a port; a reply to close with, for BIND, UDP ASSOCIATE or another
 * address type; more to come; or a close for anything that is not SOCKS5.
 */
export type Request = { length: number; host: string; port: number } | { reply: number } | "more" | "close";

export function readRequest(data: Uint8Array): Request {
  if (data.length && data[0] !== 5) return "close";
  if (data.length < 4) return "more";
  if (data[1] !== 1) return { reply: REPLY.unsupportedCommand };
  const type = data[3]!;
  const at = type === 3 ? 5 : 4;
  const size = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? data[4] ?? 0 : -1;
  if (size < 0) return { reply: REPLY.unsupportedAddress };
  if (type === 3 && data.length < 5) return "more";
  if (type === 3 && size === 0) return "close";
  const length = at + size + 2;
  if (data.length < length) return "more";
  const address = data.subarray(at, at + size);
  const host = type === 3 ? String.fromCharCode(...address)
    : formatIp({ v6: type === 4, value: address.reduce((value, byte) => (value << 8n) | BigInt(byte), 0n) });
  return { length, host, port: (data[length - 2]! << 8) | data[length - 1]! };
}

/** A reply to a request, with 0.0.0.0:0 as the bound address, which clients do not use. */
export const requestReply = (code: number) => Uint8Array.of(5, code, 0, 1, 0, 0, 0, 0, 0, 0);
