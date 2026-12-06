/**
 * The rules of `cns secret send`: one secret, held in memory and handed over once, by a one-time
 * code, to a machine that is not paired (docs/adr/0030-sending-a-secret-with-a-one-time-code.md).
 *
 * The rules are the model specs/send.qnt. Each function here is one of its actions, takes an
 * offer and returns the next, and does nothing else: src/send-code.ts calls them as the relay's
 * messages, the expiry timer and the person's Ctrl-C arrive, and src/send.spec.test.ts replays
 * the model's runs against them.
 *
 *   attempt    a receiver ran the code exchange: the right code reserves the open; a wrong
 *              code or any other failed exchange (garbage, a connection closed in the middle,
 *              a timeout) is a failed try, and the third ends the offer
 *   send       the sealed value leaves for the receiver holding the reservation: the open is
 *              spent as it leaves, not when the receiver has it
 *   interrupt  the reservation is lost before the value was sent: released, not spent, no strike
 *   revoke     the sender ends the offer
 *   exit       the sender's process stops (Ctrl-C)
 *   tick       time passes; the offer expires at expiresAt
 *
 * An offer that ended answers nothing more and holds no value: its caller wipes the value as
 * soon as `holding` is false.
 */

/** Failed tries an offer takes; the one that reaches this ends it. */
export const MAX_FAILED_TRIES = 3;

/** "alive", or why the offer ended: the value left, the time ran out, the sender ended it, its process stopped, or three tries failed. */
export type OfferStatus = "alive" | "spent" | "expired" | "revoked" | "gone" | "strikes";

/** How a receiver's exchange went: the right code, a clean wrong-code answer, or any other failure. */
export type Try = "right" | "wrong" | "garbled";

export interface Offer {
  /** The time of the newest step, in the caller's unit: milliseconds in cns, ticks in the model. */
  readonly clock: number;
  /** When the offer expires, in the same unit. */
  readonly expiresAt: number;
  readonly status: OfferStatus;
  /** How many times the value may still leave: one, until it has. */
  readonly opensLeft: number;
  /** Failed tries counted. */
  readonly failed: number;
  /** The sender holds the value in memory. */
  readonly holding: boolean;
  /** The receiver holding the reservation, if one does. */
  readonly reservedBy?: string;
}

/** What an attempt is told: nothing (an ended offer), that the value comes next, that another receiver holds it, or that the try failed. */
export type Answer = "none" | "reserved" | "in-use" | "failed";

export function startOffer(now: number, expiresAt: number): Offer {
  return { clock: now, expiresAt, status: "alive", opensLeft: 1, failed: 0, holding: true };
}

export const isAlive = (offer: Offer): boolean => offer.status === "alive";

/** The offer ends: it answers nothing more, and the sender wipes the value and drops any reservation. */
function end(offer: Offer, status: Exclude<OfferStatus, "alive">): Offer {
  const { reservedBy: _dropped, ...rest } = offer;
  return { ...rest, status, holding: false };
}

/** Receiver `receiver` ran the exchange, and it went as `outcome` says. */
export function attempt(offer: Offer, receiver: string, outcome: Try): { offer: Offer; answer: Answer } {
  // An ended offer answers nothing: no exchange takes place, and nothing counts.
  if (!isAlive(offer)) return { offer, answer: "none" };
  if (outcome === "right") {
    if (offer.reservedBy !== undefined) return { offer, answer: offer.reservedBy === receiver ? "reserved" : "in-use" };
    return { offer: { ...offer, reservedBy: receiver }, answer: "reserved" };
  }
  // Every failed try counts, the clean mismatch and the garbled exchange alike; the third ends the offer.
  const failed = offer.failed + 1;
  return { offer: failed >= MAX_FAILED_TRIES ? end({ ...offer, failed }, "strikes") : { ...offer, failed }, answer: "failed" };
}

/**
 * The sealed value leaves for the receiver holding the reservation, which is returned with the
 * offer; undefined when it cannot leave. The open is spent here, as it leaves: a sender cannot
 * tell a transfer whose last message was lost from one whose acknowledgement was, so spending
 * it on arrival could deliver twice.
 */
export function send(offer: Offer): { offer: Offer; to: string } | undefined {
  const to = offer.reservedBy;
  if (!isAlive(offer) || to === undefined || !offer.holding || offer.opensLeft <= 0) return undefined;
  return { offer: end({ ...offer, opensLeft: offer.opensLeft - 1 }, "spent"), to };
}

/** The reserved receiver's connection ended before the value was sent: released, not spent, and no strike. */
export function interrupt(offer: Offer): Offer {
  if (offer.reservedBy === undefined) return offer;
  const { reservedBy: _released, ...rest } = offer;
  return rest;
}

/** The sender ends the offer. */
export function revoke(offer: Offer): Offer {
  return isAlive(offer) ? end(offer, "revoked") : offer;
}

/** The sender's process stops (Ctrl-C): its memory goes with it. */
export function exit(offer: Offer): Offer {
  return isAlive(offer) ? end(offer, "gone") : offer;
}

/** Time passes to `now`; an offer still alive at expiresAt expires in the same step. */
export function tick(offer: Offer, now: number): Offer {
  const later = { ...offer, clock: Math.max(offer.clock, now) };
  return isAlive(later) && later.clock >= later.expiresAt ? end(later, "expired") : later;
}
