import { randomBytes, timingSafeEqual } from "node:crypto";
import sodium from "libsodium-wrappers-sumo";
import { z } from "zod";
import { closeSocket, openSocket } from "./connect.js";
import { printable } from "./errors.js";
import {
  b64, calculateGenerator, channelId, codePassword, formatCode, PairingCodeError, parseJson, randomWords, relayToHostSchema, replySchema,
  ROOM_PING_MS, sampleScalar, scalarMult, scalarMultVfy, sealedAnswer, secretForCode, sessionKeys, type PairingCode,
} from "./pairing-code.js";
import { ROOM_GUEST_MS, roomEndpoint } from "./relay-hub.js";
import { MAX_VALUE_BYTES, secretNamePattern } from "./secrets.js";
import { attempt, exit, MAX_FAILED_TRIES, revoke, send, startOffer, tick, type Offer, type OfferStatus, type Try } from "./send-offer.js";

/**
 * `cns secret send` and `cns secret receive` on the wire: one secret, handed to a machine that
 * is not paired, through a relay room with the CPace exchange of pairing codes
 * (pairing-code.ts), under a use of its own, `secret` (protocol cns-secret-code-1). The rules
 * of the offer are send-offer.ts; this file runs them as the room's messages arrive.
 *
 * The sender hosts the room as hostCode does, with three differences the rules ask for: every
 * failed exchange counts, not only a wrong code (a reply it cannot read, a receiver that
 * leaves before replying, one the relay ends for taking too long); the value is spent as it
 * leaves; and the sender holds the value only until the offer ends, then wipes it.
 *
 * Wire, after the hello and reply of pairing-code.ts:
 *   sender   -> receiver: { t: "invite", tag, nonce, box }  box seals the payload below
 *                         or { t: "wrong", left }
 *   receiver -> sender:   { t: "got" }                       once the payload opened and read
 *
 * The payload is a buffer, never a string, so both sides can wipe it: a version byte (1), the
 * name's length in one byte, the name in ASCII, then the value as it is.
 */

/** How long the sender waits, once the value left, for the receiver to say it arrived. */
export const ACK_MS = 5_000;
const PAYLOAD_VERSION = 1;
const gotSchema = z.strictObject({ t: z.literal("got") });

/** The payload that crosses, sealed: built in a buffer the caller wipes. */
export function packSecret(name: string, value: Uint8Array): Buffer {
  if (!secretNamePattern.test(name)) throw new Error(`${printable(name).slice(0, 32)} is not a secret's name.`);
  const label = Buffer.from(name, "ascii");
  const payload = Buffer.alloc(2 + label.length + value.length);
  payload[0] = PAYLOAD_VERSION;
  payload[1] = label.length;
  label.copy(payload, 2);
  payload.set(value, 2 + label.length);
  return payload;
}

/** The name and a copy of the value in `payload`, which the caller wipes; the value is the caller's to wipe too. */
export function unpackSecret(payload: Uint8Array): { name: string; value: Uint8Array } {
  // The code was spent as the payload left, so these say what to do next.
  if (payload[0] !== PAYLOAD_VERSION) throw new Error("The other machine sent the secret in a form this cns cannot read. Upgrade cns here, then ask for a new code.");
  const length = payload[1] ?? 0;
  const name = Buffer.from(payload.subarray(2, 2 + length)).toString("latin1");
  // A copy, also of a Buffer, whose slice would share the payload's memory.
  const value = Uint8Array.from(payload.subarray(2 + length));
  if (!secretNamePattern.test(name) || value.length === 0 || value.length > MAX_VALUE_BYTES) {
    value.fill(0);
    throw new Error("The other machine sent something that is not a secret. Ask for a new code.");
  }
  return { name, value };
}

/** How an offer ended. */
export interface OfferEnd {
  status: Exclude<OfferStatus, "alive">;
  /** Failed tries counted. */
  failed: number;
  /** With "spent": whether the receiver said the value arrived. */
  confirmed?: boolean;
  /** With "revoked" because the relay connection was lost: the relay's reason, if it gave one. */
  lost?: string;
}

export interface OfferEvents {
  /** A receiver's try failed: `kind` says how, `failed` how many have so far. */
  failed?(kind: Exclude<Try, "right">, failed: number): void;
  /** The sealed value left for a receiver that typed the right code. */
  sent?(): void;
}

export interface SecretOffer {
  /** The code to show, such as 42-orbit-canyon-velvet. */
  code: string;
  /** Resolves once the offer has ended, the room is closed and the value is wiped. */
  ended: Promise<OfferEnd>;
  /** End the offer now: "exit" as the process stops (Ctrl-C), else "revoke". */
  stop(how?: "revoke" | "exit"): void;
}

/**
 * Offer the secret `name` with `value` at `relay` until `expiresAt`, and return its code.
 * The offer takes `value`: it wipes it as the offer ends, or before it throws.
 */
export async function offerSecret(relay: string, name: string, value: Uint8Array, options: { expiresAt: number; events?: OfferEvents; now?: () => number }): Promise<SecretOffer> {
  const now = options.now ?? Date.now;
  const events = options.events ?? {};
  let socket: WebSocket;
  let room: number;
  try {
    if (!secretNamePattern.test(name)) throw new Error(`${printable(name).slice(0, 32)} is not a secret's name.`);
    await sodium.ready;
    const signal = AbortSignal.timeout(ROOM_GUEST_MS);
    socket = await openSocket(roomEndpoint(relay), signal);
    const opened = socket;
    const first = await new Promise<{ data?: unknown; reason?: string }>((resolve) => {
      opened.addEventListener("message", (event) => resolve({ data: (event as MessageEvent).data }), { once: true });
      opened.addEventListener("close", (event) => resolve({ reason: (event as CloseEvent).reason }), { once: true });
      signal.addEventListener("abort", () => resolve({}), { once: true });
    });
    const given = parseJson(relayToHostSchema, first.data);
    if (given?.t !== "room") {
      closeSocket(socket);
      throw new PairingCodeError("relay", first.reason ? `The relay refused a code: ${printable(first.reason)}` : "The relay did not give a code.");
    }
    room = given.room;
  } catch (error) {
    value.fill(0);
    throw error;
  }

  const words = randomWords();
  const ci = channelId("secret", relay, room);
  const prs = codePassword(words);
  let offer = startOffer(now(), options.expiresAt);
  /** The exchange with the receiver in the room: its name for the rules, and this side's half of CPace. */
  let exchange: { receiver: string; scalar: Uint8Array; share: Uint8Array; sid: Uint8Array } | undefined;
  let receivers = 0;
  /** The value has left: what is left to hear is whether it arrived. */
  let handedOver = false;
  let lost: string | undefined;
  let finished = false;
  const ended = Promise.withResolvers<OfferEnd>();
  const relaySend = (message: unknown) => { try { socket.send(JSON.stringify(message)); } catch { /* The room is closing. */ } };
  const ping = setInterval(() => relaySend({ t: "ping" }), ROOM_PING_MS);
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let waitAck: ReturnType<typeof setTimeout> | undefined;

  const finish = (confirmed?: boolean) => {
    if (finished) return;
    finished = true;
    clearInterval(ping);
    clearTimeout(expiry);
    clearTimeout(waitAck);
    value.fill(0);
    closeSocket(socket, "Offer ended");
    ended.resolve({
      status: offer.status as OfferEnd["status"], failed: offer.failed,
      ...confirmed === undefined ? {} : { confirmed }, ...lost === undefined ? {} : { lost },
    });
  };
  /** Take the rules' next offer: wipe the value once it is no longer held, and close the room once the offer ended, unless the value just left. */
  const apply = (next: Offer) => {
    offer = next;
    if (!offer.holding) value.fill(0);
    if (offer.status !== "alive" && !handedOver) finish();
  };
  const arm = () => {
    expiry = setTimeout(() => {
      apply(tick(offer, now()));
      if (offer.status === "alive") arm();
    }, Math.max(1, options.expiresAt - now()));
  };
  arm();

  /** A receiver's exchange failed. `replied`: it is still there to be told so. */
  const fail = (receiver: string, kind: Exclude<Try, "right">, replied: boolean) => {
    const tried = attempt(offer, receiver, kind).offer;
    if (replied) {
      relaySend({ t: "send", m: JSON.stringify({ t: "wrong", left: MAX_FAILED_TRIES - tried.failed }) });
      relaySend({ t: "end", reason: kind === "wrong" ? "Wrong code." : "That was not a code exchange." });
    }
    events.failed?.(kind, tried.failed);
    apply(tried);
  };

  const onMessage = (data: unknown) => {
    if (finished) return;
    const message = parseJson(relayToHostSchema, data);
    if (!message || message.t === "pong" || message.t === "room") return;
    if (handedOver) {
      // The value left: only the receiver's word that it arrived, or its leaving, matters now.
      if (message.t === "left") finish(false);
      else if (message.t === "msg" && parseJson(gotSchema, message.m)) finish(true);
      return;
    }
    // A message that comes after the expiry, before its timer ran, is not answered.
    apply(tick(offer, now()));
    if (finished) return;
    if (message.t === "guest") {
      // The relay says a receiver left before the next joins; one that did not say so still counts.
      if (exchange) fail(exchange.receiver, "garbled", false);
      if (finished) return;
      const sid = randomBytes(16);
      const scalar = sampleScalar();
      const share = scalarMult(scalar, calculateGenerator(prs, ci, sid));
      exchange = { receiver: `receiver ${++receivers}`, scalar, share, sid };
      relaySend({ t: "send", m: JSON.stringify({ t: "hello", v: 1, sid: b64(sid), y: b64(share), use: "secret" }) });
      return;
    }
    const current = exchange;
    exchange = undefined;
    // A receiver that leaves before it replied cut its exchange off: a failed try.
    if (message.t === "left") {
      if (current) fail(current.receiver, "garbled", false);
      return;
    }
    // Anything after a receiver's reply belongs to a try already counted.
    if (!current) return;
    const reply = parseJson(replySchema, message.m);
    const k = reply ? scalarMultVfy(current.scalar, reply.y) : undefined;
    if (!reply || !k) return fail(current.receiver, "garbled", true);
    const keys = sessionKeys("secret", current.sid, k, current.share, reply.y);
    if (!timingSafeEqual(Buffer.from(reply.tag), keys.guestTag)) return fail(current.receiver, "wrong", true);
    const tried = attempt(offer, current.receiver, "right");
    apply(tried.offer);
    // The relay lets one receiver in at a time, so the right code always gets the reservation here.
    if (tried.answer !== "reserved") { relaySend({ t: "end", reason: "Another machine is taking this secret." }); return; }
    const payload = packSecret(name, value);
    const answer = sealedAnswer(keys, payload);
    payload.fill(0);
    const sent = send(offer)!;
    // Spent as it leaves: from here the value is not held, and no second receiver can have it.
    handedOver = true;
    apply(sent.offer);
    relaySend({ t: "send", m: answer });
    events.sent?.();
    waitAck = setTimeout(() => finish(false), ACK_MS);
  };
  socket.addEventListener("message", (event) => onMessage((event as MessageEvent).data));
  socket.addEventListener("close", (event) => {
    if (finished) return;
    if (handedOver) return finish(false);
    lost = (event as CloseEvent).reason ? printable((event as CloseEvent).reason) : "";
    apply(revoke(offer));
  });

  return {
    code: formatCode({ room, words }),
    ended: ended.promise,
    stop(how = "revoke") {
      if (finished) return;
      if (handedOver) return finish(false);
      apply(how === "exit" ? exit(offer) : revoke(offer));
    },
  };
}

/** Take the secret behind `code` at `relay`: its name, and its value, which the caller wipes. */
export function receiveSecret(relay: string, code: PairingCode, signal?: AbortSignal): Promise<{ name: string; value: Uint8Array }> {
  return secretForCode(relay, code, (opened) => {
    try { return unpackSecret(opened); } finally { opened.fill(0); }
  }, signal);
}
