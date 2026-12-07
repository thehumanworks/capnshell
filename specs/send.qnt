// -*- mode: Bluespec; -*-
/**
 * send.qnt: hand a secret to an outsider, once.
 *
 * `cns secret send NPM_TOKEN` prints a one-time code (42-orbit-canyon-velvet) and waits;
 * `cns secret receive 42-orbit-canyon-velvet` on another machine prints the value. No
 * pairing, nothing saved on either side. The code is exchanged with a PAKE (CPace, as
 * pairing-code.ts runs it), so a guess costs one exchange with the sender.
 *
 * Modelled: one offer, with a clock that ends it at EXPIRES_AT, one open, a count of failed
 * tries, and whether the sender still holds the value in memory. Two receivers, so two can
 * race. A receiver's try is one exchange: the right code, a wrong code (a clean mismatch), or
 * a garbled one (any other failure of the exchange: garbage, a closed connection, a timeout).
 * The right code reserves the open. The sender then sends the value, sealed under the
 * exchange's key, in one message (send); the message arrives (arrive) or the connection
 * drops first (drop). A reservation can be lost before the value was sent (interrupt): it is
 * released, the open is not spent, and that is no strike. While one receiver holds the
 * reservation, another with the right code is told the offer is in use. The sender can
 * revoke, or exit (Ctrl-C), at any time; time can pass the expiry.
 *
 * Design rules, kept as guards:
 *   - every failed try counts, the clean mismatch and the garbled exchange alike;
 *   - three failed tries end the offer;
 *   - an ended offer (spent, expired, revoked, sender gone, three strikes) answers nothing,
 *     and the sender wipes the value as it ends;
 *   - the open is spent when the value leaves the sender, not when the receiver has it.
 *     This last rule is a change to the first design, which spent the open when the
 *     transfer completed and released it when the transfer was interrupted: the sender
 *     cannot tell a transfer whose last message was lost from one whose acknowledgement
 *     was lost, so that design delivers twice (see the mutation checks below).
 *
 * Rules:
 *   atMostOnce          the value reached at most one receiver, at most once.
 *   noDeliveryAfterEnd  no receiver gets the value from an offer that ended before it got
 *                       it, except by the very transfer that spent it.
 *   everyFailureCounts  the offer's count of failed tries equals the failed tries made.
 *   threeStrikes        once three tries failed, the offer is not alive.
 *   nothingKept         when the offer is not alive, the sender holds no value.
 *
 * Left out: the relay and its rooms, the PAKE's cryptography (a try is right or it is not),
 * more than one open, and what the receiver does with the value. The expiry timer fires on
 * the tick that reaches EXPIRES_AT, in the same step.
 *
 * Limits the feature has:
 *   - The open is spent when the sealed value leaves. If that message is lost, the receiver
 *     has nothing and the sender needs a new code: the safe direction, at one more code.
 *   - Cut-off exchanges count, so anyone who can reach the relay can end an offer: the relay
 *     gives out the lowest free room number, so a live code's room is easy to find, and three
 *     joins that leave mid-exchange end it. That is denial of service, never disclosure.
 *   - pairing-code.ts today counts only clean mismatches: a guest that leaves mid-exchange
 *     or sends a reply it cannot parse costs nothing. In its CPace order the host's first
 *     message tells a guest nothing about the code, so that is not a guessing oracle today,
 *     but `cns secret send` must count them to keep everyFailureCounts.
 *
 * Mutation checks (guard removed -> rule that failed):
 *   - a garbled exchange is not counted -> everyFailureCounts, threeStrikes
 *   - a wrong code is not counted -> everyFailureCounts, threeStrikes
 *   - the third failure does not end the offer -> threeStrikes
 *   - revoke does not wipe the value -> nothingKept
 *   - send without its alive check, alone -> none: ending the offer also drops the
 *     reservation and wipes the value, so there is nothing to send
 *   - send without its alive check, and revoke keeps the value and the reservation ->
 *     noDeliveryAfterEnd, nothingKept
 *   - the open is spent when the receiver acknowledges, and an interrupt after the send
 *     releases the reservation (the first design) -> atMostOnce: r1 right, send, arrive,
 *     interrupt (the acknowledgement was lost), r2 right, send, arrive; and
 *     noDeliveryAfterEnd: r1 right, send, revoke, arrive
 *   - the right code reserves even while another receiver holds the reservation -> none:
 *     spending at the send already stops a second delivery; the in-use answer only keeps
 *     a second receiver from taking over the first one's turn
 */
module send {
  pure val RECEIVERS = Set("r1", "r2")
  pure val NOBODY = "nobody"
  /** A try: the right code, a clean wrong-code answer, or any other failed exchange. */
  pure val CODES = Set("right", "wrong", "garbled")
  pure val EXPIRES_AT = 3
  pure val MAX_FAILS = 3
  /** Ghost counters stop here, so that a broken model still has finitely many states. */
  pure val GHOST_CAP = 4

  pure def capped(n: int): int = if (n > GHOST_CAP) GHOST_CAP else n

  // The offer, on the sender.
  var clock: int
  /** "alive", or why it ended: "spent", "expired", "revoked", "gone" or "strikes". */
  var status: str
  var opensLeft: int
  /** Failed tries the offer counted. */
  var failed: int
  /** The sender holds the value in memory. */
  var holding: bool
  /** The receiver holding the reservation, or NOBODY. */
  var reservedBy: str
  // The network and the receivers.
  /** The receiver the sealed value is on its way to, or NOBODY. */
  var inFlight: str
  /** Receivers that have the value. */
  var holders: Set[str]
  // Ghosts.
  /** Failed exchanges that reached a live offer. */
  var gFailedTries: int
  /** Times a receiver got the value. */
  var gDeliveries: int
  /** The value on its way left an offer that had already ended. */
  var gSentLate: bool
  /** A receiver got the value from an offer that had ended for another reason first. */
  var gLateDelivery: bool

  val alive = status == "alive"

  // ---- Rules ----
  val atMostOnce = gDeliveries <= 1 and holders.size() <= 1
  val noDeliveryAfterEnd = not(gLateDelivery)
  val everyFailureCounts = failed == gFailedTries
  val threeStrikes = gFailedTries >= MAX_FAILS implies not(alive)
  val nothingKept = not(alive) implies not(holding)
  val allRules = atMostOnce and noDeliveryAfterEnd and everyFailureCounts and threeStrikes and nothingKept

  action init = all {
    clock' = 0,
    status' = "alive",
    opensLeft' = 1,
    failed' = 0,
    holding' = true,
    reservedBy' = NOBODY,
    inFlight' = NOBODY,
    holders' = Set(),
    gFailedTries' = 0,
    gDeliveries' = 0,
    gSentLate' = false,
    gLateDelivery' = false,
  }

  action keepNetwork = all {
    inFlight' = inFlight, holders' = holders, gDeliveries' = gDeliveries, gSentLate' = gSentLate, gLateDelivery' = gLateDelivery,
  }

  /** The offer ends: it answers nothing more, and the sender wipes the value and drops any reservation. */
  action endOffer(reason: str): bool = all {
    status' = reason,
    holding' = false,
    reservedBy' = NOBODY,
    opensLeft' = opensLeft,
  }

  /** Receiver `r` runs the exchange with `code`. */
  action attempt(r: str, code: str): bool =
    if (not(alive)) all {
      // An ended offer answers nothing: no exchange takes place.
      clock' = clock, status' = status, opensLeft' = opensLeft, failed' = failed, holding' = holding,
      reservedBy' = reservedBy, gFailedTries' = gFailedTries, keepNetwork,
    } else if (code == "right") all {
      // The right code reserves the open, or is told the offer is in use.
      reservedBy' = if (reservedBy == NOBODY) r else reservedBy,
      clock' = clock, status' = status, opensLeft' = opensLeft, failed' = failed, holding' = holding,
      gFailedTries' = gFailedTries, keepNetwork,
    } else all {
      // A failed try, clean or garbled: it counts, and the third ends the offer.
      gFailedTries' = capped(gFailedTries + 1),
      failed' = failed + 1,
      if (failed + 1 >= MAX_FAILS) endOffer("strikes")
      else all { status' = status, holding' = holding, reservedBy' = reservedBy, opensLeft' = opensLeft },
      clock' = clock, keepNetwork,
    }

  /** The sender sends the sealed value to the receiver holding the reservation; the open is spent as it leaves. */
  action send = all {
    alive,
    reservedBy != NOBODY,
    holding,
    opensLeft > 0,
    inFlight' = reservedBy,
    gSentLate' = not(alive),
    opensLeft' = opensLeft - 1,
    status' = "spent",
    holding' = false,
    reservedBy' = NOBODY,
    clock' = clock, failed' = failed, holders' = holders, gFailedTries' = gFailedTries,
    gDeliveries' = gDeliveries, gLateDelivery' = gLateDelivery,
  }

  /** The sealed value reaches its receiver. */
  action arrive = all {
    inFlight != NOBODY,
    holders' = holders.union(Set(inFlight)),
    inFlight' = NOBODY,
    gDeliveries' = capped(gDeliveries + 1),
    gLateDelivery' = (gLateDelivery or gSentLate or not(alive or status == "spent")),
    gSentLate' = false,
    clock' = clock, status' = status, opensLeft' = opensLeft, failed' = failed, holding' = holding,
    reservedBy' = reservedBy, gFailedTries' = gFailedTries,
  }

  /** The connection drops while the sealed value is on its way: the receiver gets nothing. */
  action drop = all {
    inFlight != NOBODY,
    inFlight' = NOBODY,
    holders' = holders, gDeliveries' = gDeliveries, gSentLate' = false, gLateDelivery' = gLateDelivery,
    clock' = clock, status' = status, opensLeft' = opensLeft, failed' = failed, holding' = holding,
    reservedBy' = reservedBy, gFailedTries' = gFailedTries,
  }

  /** The reserved receiver's connection ends before the value was sent: released, not spent, no strike. */
  action interrupt = all {
    reservedBy != NOBODY,
    reservedBy' = NOBODY,
    clock' = clock, status' = status, opensLeft' = opensLeft, failed' = failed, holding' = holding,
    gFailedTries' = gFailedTries, keepNetwork,
  }

  action revoke = all {
    alive,
    endOffer("revoked"),
    clock' = clock, failed' = failed, gFailedTries' = gFailedTries, keepNetwork,
  }

  /** The sender's process ends (Ctrl-C): its memory goes with it. */
  action exit = all {
    alive,
    endOffer("gone"),
    clock' = clock, failed' = failed, gFailedTries' = gFailedTries, keepNetwork,
  }

  /** Time passes; the expiry timer fires on the tick that reaches EXPIRES_AT. */
  action tick = all {
    clock < EXPIRES_AT,
    clock' = clock + 1,
    if (clock + 1 >= EXPIRES_AT and alive) endOffer("expired")
    else all { status' = status, holding' = holding, reservedBy' = reservedBy, opensLeft' = opensLeft },
    failed' = failed, gFailedTries' = gFailedTries, keepNetwork,
  }

  action step = {
    nondet r = RECEIVERS.oneOf()
    nondet code = CODES.oneOf()
    any { attempt(r, code), send, arrive, drop, interrupt, revoke, exit, tick }
  }

  // ---- Scenarios ----

  run happyPathTest =
    init
      .then(attempt("r1", "right"))
      .then(send)
      .then(arrive)
      .expect(holders == Set("r1") and status == "spent" and not(holding) and allRules)

  run wrongCodeThreeTimesTest =
    init
      .then(attempt("r2", "wrong"))
      .then(attempt("r2", "wrong"))
      .then(attempt("r2", "wrong"))
      .expect(status == "strikes" and not(holding) and failed == 3 and allRules)
      // Ended: even the right code now gets no answer.
      .then(attempt("r1", "right"))
      .expect(reservedBy == NOBODY and holders == Set() and allRules)

  /** The regression: garbled and cut-off exchanges are tries too, or a guesser repeats them for the code's whole life. */
  run garbledThreeTimesTest =
    init
      .then(attempt("r2", "garbled"))
      .then(attempt("r2", "garbled"))
      .then(attempt("r2", "garbled"))
      .expect(status == "strikes" and not(holding) and failed == 3 and allRules)

  run mixedFailuresTest =
    init
      .then(attempt("r2", "wrong"))
      .then(attempt("r2", "garbled"))
      .then(attempt("r1", "right"))
      .then(send)
      .then(arrive)
      .expect(holders == Set("r1") and failed == 2 and allRules)

  run interruptedThenRetriedTest =
    init
      .then(attempt("r1", "right"))
      .then(interrupt)
      .expect(alive and opensLeft == 1 and failed == 0 and holding and allRules)
      .then(attempt("r1", "right"))
      .then(send)
      .then(arrive)
      .expect(holders == Set("r1") and gDeliveries == 1 and allRules)

  run raceTest =
    init
      .then(attempt("r1", "right"))
      .then(attempt("r2", "right"))
      .expect(reservedBy == "r1" and failed == 0 and allRules)
      .then(send)
      .then(attempt("r2", "right"))
      .then(arrive)
      .expect(holders == Set("r1") and allRules)

  run lostMessageTest =
    init
      .then(attempt("r1", "right"))
      .then(send)
      .then(drop)
      .expect(holders == Set() and status == "spent" and not(holding) and allRules)

  run expiryTest =
    init
      .then(tick)
      .then(tick)
      .then(attempt("r1", "right"))
      .then(tick)
      .expect(status == "expired" and not(holding) and reservedBy == NOBODY and allRules)
      .then(attempt("r1", "right"))
      .expect(reservedBy == NOBODY and holders == Set() and allRules)

  run revokeTest =
    init
      .then(attempt("r1", "right"))
      .then(revoke)
      .expect(status == "revoked" and not(holding) and reservedBy == NOBODY and allRules)
      .then(attempt("r1", "right"))
      .expect(reservedBy == NOBODY and holders == Set() and allRules)

  run exitTest =
    init
      .then(exit)
      .expect(status == "gone" and not(holding) and allRules)
}
