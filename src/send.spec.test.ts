import { describe, expect, test } from "bun:test";
import { attempt, exit, interrupt, isAlive, MAX_FAILED_TRIES, revoke, send, startOffer, tick, type Offer, type Try } from "./send-offer.js";
import { specTraces, type SpecStep } from "./spec-trace.js";

// specs/send.qnt, as the code runs it (docs/adr/0026-formal-rules-in-quint.md).
//
// Compared after every step, model variable = code:
//   clock, status, opensLeft, failed, holding  = the offer's fields of the same names
//   reservedBy                                 = offer.reservedBy, "nobody" when there is none
//   inFlight, holders                          = the network and the receivers: the receiver the
//                                                value is on its way to, as `send` hands it out,
//                                                and those it reached, kept here
// Not compared: the ghosts gFailedTries, gDeliveries, gSentLate and gLateDelivery, which are
// history the code does not keep; the rules they stand for are checked on the code's state below.

/** The model's EXPIRES_AT: the model's clock counts ticks from 0. */
const EXPIRES_AT = 3;
const NOBODY = "nobody";

interface World { offer: Offer; inFlight: string; holders: string[] }

function apply(world: World, step: SpecStep): World {
  const { offer } = world;
  switch (step.action) {
    case "attempt": return { ...world, offer: attempt(offer, String(step.picks.r), String(step.picks.code) as Try).offer };
    case "send": {
      const sent = send(offer);
      if (!sent) throw new Error("The model sent the value where the code would not.");
      return { ...world, offer: sent.offer, inFlight: sent.to };
    }
    case "arrive": return { ...world, inFlight: NOBODY, holders: [...new Set([...world.holders, world.inFlight])].sort() };
    case "drop": return { ...world, inFlight: NOBODY };
    case "interrupt": return { ...world, offer: interrupt(offer) };
    case "revoke": return { ...world, offer: revoke(offer) };
    case "exit": return { ...world, offer: exit(offer) };
    case "tick": return { ...world, offer: tick(offer, offer.clock + 1) };
    default: throw new Error(`The model took an action the code has no counterpart for: ${step.action}`);
  }
}

const observed = ({ offer, inFlight, holders }: World): Record<string, unknown> => ({
  clock: offer.clock, status: offer.status, opensLeft: offer.opensLeft, failed: offer.failed, holding: offer.holding,
  reservedBy: offer.reservedBy ?? NOBODY, inFlight, holders,
});
const expected = (state: SpecStep["state"]) => ({
  clock: state.clock, status: state.status, opensLeft: state.opensLeft, failed: state.failed, holding: state.holding,
  reservedBy: state.reservedBy, inFlight: state.inFlight, holders: [...state.holders as string[]].sort(),
});

describe("specs/send.qnt: the model's runs, replayed against the offer's rules", () => {
  for (const trace of specTraces("send")) {
    test(trace.file, () => {
      let world: World = { offer: startOffer(0, EXPIRES_AT), inFlight: NOBODY, holders: [] };
      for (const [index, step] of trace.steps.entries()) {
        if (index > 0) world = apply(world, step);
        const where = `${trace.file}, step ${index} (${step.action}${step.action === "attempt" ? ` ${step.picks.r} ${step.picks.code}` : ""})`;
        expect({ where, ...observed(world) }).toEqual({ where, ...expected(step.state) });
        // The rules, on what the code holds: nothingKept, threeStrikes, and at most one holder.
        expect(isAlive(world.offer) || !world.offer.holding).toBe(true);
        expect(world.offer.failed < MAX_FAILED_TRIES || !isAlive(world.offer)).toBe(true);
        expect(world.holders.length).toBeLessThanOrEqual(1);
      }
    });
  }
});

describe("specs/send.qnt: the model's scenarios, on the offer's rules", () => {
  const start = () => startOffer(0, EXPIRES_AT);

  test("happyPathTest: the right code, then the value leaves and the offer is spent", () => {
    const tried = attempt(start(), "r1", "right");
    expect(tried.answer).toBe("reserved");
    const sent = send(tried.offer)!;
    expect(sent.to).toBe("r1");
    expect(sent.offer).toMatchObject({ status: "spent", holding: false, opensLeft: 0 });
    expect(sent.offer.reservedBy).toBeUndefined();
  });

  test("wrongCodeThreeTimesTest and garbledThreeTimesTest: three failed tries of either kind end the offer, which then answers nothing", () => {
    for (const kind of ["wrong", "garbled"] as const) {
      let offer = start();
      const answers: string[] = [];
      for (let i = 0; i < MAX_FAILED_TRIES; i++) {
        const tried = attempt(offer, "r2", kind);
        offer = tried.offer;
        answers.push(tried.answer);
      }
      expect(answers).toEqual(["failed", "failed", "failed"]);
      expect(offer).toMatchObject({ status: "strikes", holding: false, failed: 3 });
      const late = attempt(offer, "r1", "right");
      expect(late).toEqual({ offer, answer: "none" });
      expect(send(late.offer)).toBeUndefined();
    }
  });

  test("mixedFailuresTest: failures of both kinds count toward the same three", () => {
    let offer = attempt(start(), "r2", "wrong").offer;
    offer = attempt(offer, "r2", "garbled").offer;
    offer = attempt(offer, "r1", "right").offer;
    const sent = send(offer)!;
    expect([sent.to, sent.offer.failed, sent.offer.status]).toEqual(["r1", 2, "spent"]);
    expect(attempt(attempt(start(), "r2", "garbled").offer, "r2", "wrong").offer).toMatchObject({ failed: 2, status: "alive" });
  });

  test("interruptedThenRetriedTest: a reservation lost before the value left is released, with no strike", () => {
    const released = interrupt(attempt(start(), "r1", "right").offer);
    expect(released).toEqual(start());
    expect(send(released)).toBeUndefined();
    expect(send(attempt(released, "r1", "right").offer)?.to).toBe("r1");
  });

  test("raceTest: a second receiver with the right code is told the offer is in use, and gets nothing after the send", () => {
    const first = attempt(start(), "r1", "right").offer;
    const second = attempt(first, "r2", "right");
    expect(second).toEqual({ offer: first, answer: "in-use" });
    const sent = send(second.offer)!;
    expect(sent.to).toBe("r1");
    expect(attempt(sent.offer, "r2", "right").answer).toBe("none");
  });

  test("lostMessageTest: the open is spent as the value leaves, whether or not it arrives", () => {
    const sent = send(attempt(start(), "r1", "right").offer)!;
    expect(sent.offer).toMatchObject({ status: "spent", opensLeft: 0, holding: false });
    expect(attempt(sent.offer, "r2", "right").answer).toBe("none");
  });

  test("expiryTest: the tick that reaches expiresAt ends the offer and drops a reservation", () => {
    let offer = tick(tick(start(), 1), 2);
    offer = attempt(offer, "r1", "right").offer;
    expect(offer.reservedBy).toBe("r1");
    offer = tick(offer, 3);
    expect(offer).toMatchObject({ status: "expired", holding: false, clock: 3 });
    expect(offer.reservedBy).toBeUndefined();
    expect(attempt(offer, "r1", "right").answer).toBe("none");
    // In cns the clock is in milliseconds, and a late timer still expires it.
    expect(tick(startOffer(1_000, 61_000), 61_007).status).toBe("expired");
    expect(tick(startOffer(1_000, 61_000), 60_999).status).toBe("alive");
  });

  test("revokeTest and exitTest: the sender ends the offer and wipes the value; ending it again changes nothing", () => {
    const reserved = attempt(start(), "r1", "right").offer;
    const revoked = revoke(reserved);
    expect(revoked).toMatchObject({ status: "revoked", holding: false });
    expect(revoked.reservedBy).toBeUndefined();
    expect(attempt(revoked, "r1", "right").answer).toBe("none");
    expect(exit(start())).toMatchObject({ status: "gone", holding: false });
    expect(exit(revoked)).toBe(revoked);
    expect(revoke(exit(start())).status).toBe("gone");
    expect(tick(revoked, 99).status).toBe("revoked");
  });
});
