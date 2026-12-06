// -*- mode: Bluespec; -*-
/**
 * Locking secrets on a device: `cns secret protect`, `unlock`, `lock`.
 *
 * Today every copy of a secret on a device is sealed to the device's identity key, and that key
 * sits beside the copies as text. Whoever copies the configuration folder can open them all.
 *
 * `cns secret protect` gives the device a second key pair, for secrets only (secp256k1, made
 * and used with @dotenvx/primitives, so it works the same on every system and needs no
 * keychain). The private half is kept wrapped under a passphrase, or handed to the daemon in a
 * variable (CNS_SECRETS_KEY) on a machine nobody types at. Every copy on disk is sealed again,
 * to the public half. From then on:
 * - locked: the daemon does not hold the private half. Nothing stored can be read. Copies can
 *   still arrive and be stored, because sealing needs only the public half.
 * - unlocked (`cns secret unlock`): the daemon holds it in memory, for a set time.
 *
 * The model: one device, two secrets, and what is on its disk. A copy says which key it is
 * sealed to: 0 the identity key, 1 or 2 a secrets key this device made (2 after a reset), 9 a
 * key it never had. Other devices send copies sealed to any of these, good (the sealed key opens
 * the value) or not. Every step is saved before the next and the daemon can stop between any
 * two; `lock` stands for stopping, a crash and the timer as well.
 *
 * Rules
 * - atRest: once protected, everything stored is sealed to the secrets key. So a copy of the
 *   disk, identity key included, opens nothing.
 * - nothingLost: everything stored is sealed to a key the device can still get: the identity,
 *   or a secrets key whose wrapped private half is on disk. This holds at every step of
 *   `protect` and `unprotect`, so stopping halfway loses nothing.
 * - protectLosesNothing: every secret the device held when `protect` began is still held.
 * - readsNeedUnlock: once `protect` has begun, nothing is read while locked.
 * - lockedHoldsNothing: while locked, the daemon holds no opened value.
 * - keptAlwaysOpens: a copy that cannot be checked never replaces one that can be read. What
 *   arrives while locked waits, and is checked at the next unlock.
 * - autoLock: the device is never unlocked for longer than the set time.
 * - oneKey: a protected device has exactly one secrets key, and its wrapped private half is on
 *   disk; a device that is not protected has none.
 *
 * Left out, and limits
 * - A forgotten passphrase is a `reset`: a new key, and every copy sealed to the old one is
 *   dropped, to be sent again by another reader. A secret only this device could read is lost.
 *   `protect` says so before it asks for the passphrase.
 * - With the key in a variable, "wrapped on disk" reads "with whoever set the variable", and the
 *   set time of a daemon started with it is while it runs (autoLock with an unbounded TIMEOUT);
 *   `cns secret unlock --for` with the variable sets one. A restart cns does itself is `lock`
 *   followed by `unlock` with the same key, for the time left: the old daemon hands the key to
 *   the restart and locks, and the new one is unlocked with it (commands/secrets-restart.ts). A
 *   passphrase device's restart is `lock` alone.
 * - Which key other devices seal to, and what a thief with the identity key can make them do,
 *   is `trust.qnt`.
 * - A program running as the user while the device is unlocked can ask the daemon as the user
 *   does. `taint.qnt` narrows that for commands cns starts.
 *
 * Checked by removing each guard once (the checker then finds the breach):
 * - finish `protect` without every copy sealed again -> atRest
 * - seal copies again without the wrapped key on disk -> nothingLost, oneKey
 * - sealing a copy again drops it -> protectLosesNothing
 * - `unprotect` deletes the key while copies wait in the inbox -> nothingLost, atRest
 * - read a not yet re-sealed copy while locked -> readsNeedUnlock, lockedHoldsNothing
 * - `lock` leaves opened values in memory -> lockedHoldsNothing
 * - locked: keep an arriving copy without checking -> keptAlwaysOpens
 * - time passes the limit while unlocked -> autoLock
 */
module protect {
  pure val IDENTITY = 0
  pure val FOREIGN = 9
  pure val SECRETS = Set(0, 1)
  pure val TIMEOUT = 2
  pure val MAXCLOCK = 3
  /// How many secrets keys the model lets the device make.
  pure val MAXKEYS = 2

  type Phase = Plain | Protecting | Protected | Unprotecting
  /// What is kept for one secret. Version 0: nothing.
  type Copy = { version: int, sealed: int }
  /// A copy another device sends. `good`: the sealed key opens the value.
  type Arrival = { secret: int, version: int, sealed: int, good: bool }
  type Decision = Keep | Wait | Drop

  var phase: Phase
  /// The device's secrets key, 0 when it has none.
  var secretsKey: int
  /// Secrets keys whose private half is on disk, wrapped under the passphrase.
  var wrapped: Set[int]
  /// Whether the daemon holds the private half in memory.
  var unlocked: bool
  var unlockedAt: int
  var clock: int
  var kept: int -> Copy
  /// Arrived while locked, not yet checked.
  var inbox: Set[Arrival]
  /// Secrets whose opened value the daemon holds in memory.
  var cache: Set[int]

  /// Ghost: how many keys were made, the secrets held when `protect` began, whether a reset happened.
  var gMade: int
  var gHeldAtProtect: Set[int]
  var gReset: bool
  /// Ghost: something was read while locked; a copy was kept whose key does not open its value.
  var gReadLocked: bool
  var gKeptBad: bool

  pure val NOTHING: Copy = { version: 0, sealed: IDENTITY }

  /// The key new copies are stored under.
  def storeUnder = if (phase == Protecting or phase == Protected) secretsKey else IDENTITY

  /// Whether the device can open something sealed to `k` right now.
  def canOpen(k: int): bool = k == IDENTITY or (k == secretsKey and secretsKey != 0 and unlocked)

  def held = SECRETS.filter(s => kept.get(s).version > 0)

  action keepKey = all { phase' = phase, secretsKey' = secretsKey, wrapped' = wrapped, gMade' = gMade, gHeldAtProtect' = gHeldAtProtect, gReset' = gReset }
  action keepLock = all { unlocked' = unlocked, unlockedAt' = unlockedAt, clock' = clock }
  action keepRead = all { cache' = cache, gReadLocked' = gReadLocked }

  action init = all {
    phase' = Plain, secretsKey' = 0, wrapped' = Set(), unlocked' = false, unlockedAt' = 0, clock' = 0,
    kept' = SECRETS.mapBy(s => NOTHING), inbox' = Set(), cache' = Set(),
    gMade' = 0, gHeldAtProtect' = Set(), gReset' = false, gReadLocked' = false, gKeptBad' = false,
  }

  /// Another device sends a copy. Only a newer version is of interest.
  action arrive(a: Arrival): bool = {
    val decision =
      if (canOpen(a.sealed)) (if (a.good) Keep else Drop)
      else if (a.sealed == secretsKey and secretsKey != 0) Wait
      else Drop
    all {
      a.version > kept.get(a.secret).version,
      decision == Wait implies inbox.size() < 2,
      kept' = if (decision == Keep) kept.set(a.secret, { version: a.version, sealed: storeUnder }) else kept,
      inbox' = if (decision == Wait) inbox.union(Set(a)) else inbox,
      gKeptBad' = (gKeptBad or (decision == Keep and not(a.good))),
      keepKey, keepLock, keepRead,
    }
  }

  /// Unlocked: a waiting copy is checked, then kept or dropped.
  action promote(a: Arrival): bool = {
    val wanted = a.good and a.version > kept.get(a.secret).version
    all {
      inbox.contains(a),
      canOpen(a.sealed),
      kept' = if (wanted) kept.set(a.secret, { version: a.version, sealed: storeUnder }) else kept,
      inbox' = inbox.exclude(Set(a)),
      gKeptBad' = gKeptBad,
      keepKey, keepLock, keepRead,
    }
  }

  /// `cns secret get`, `run`, `inject`: a value is opened.
  action read(s: int): bool = all {
    kept.get(s).version > 0,
    canOpen(kept.get(s).sealed),
    phase == Plain or unlocked,
    cache' = cache.union(Set(s)),
    gReadLocked' = (gReadLocked or (phase != Plain and not(unlocked))),
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepKey, keepLock,
  }

  /// `cns secret protect`, first step: the key pair is made and its wrapped private half is on disk before anything else.
  action protectStart = all {
    phase == Plain,
    gMade < MAXKEYS,
    phase' = Protecting, secretsKey' = gMade + 1, wrapped' = Set(gMade + 1), gMade' = gMade + 1,
    gHeldAtProtect' = held, gReset' = false,
    unlocked' = true, unlockedAt' = clock, clock' = clock,
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepRead,
  }

  /// One copy is sealed again, to the secrets key. It needs the public half only.
  action reseal(s: int): bool = all {
    phase == Protecting,
    wrapped.contains(secretsKey),
    kept.get(s).version > 0,
    kept.get(s).sealed == IDENTITY,
    kept' = kept.set(s, { version: kept.get(s).version, sealed: secretsKey }),
    inbox' = inbox, gKeptBad' = gKeptBad,
    keepKey, keepLock, keepRead,
  }

  action protectFinish = all {
    phase == Protecting,
    SECRETS.forall(s => kept.get(s).version == 0 or kept.get(s).sealed == secretsKey),
    phase' = Protected, secretsKey' = secretsKey, wrapped' = wrapped, gMade' = gMade, gHeldAtProtect' = gHeldAtProtect, gReset' = gReset,
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepLock, keepRead,
  }

  /// `cns secret unlock`: the right passphrase opens the wrapped key.
  action unlock = all {
    phase != Plain,
    not(unlocked),
    wrapped.contains(secretsKey),
    unlocked' = true, unlockedAt' = clock, clock' = clock,
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepKey, keepRead,
  }

  /// `cns secret lock`, the timer, a stop or a crash: memory is wiped.
  action lock = all {
    unlocked,
    unlocked' = false, unlockedAt' = unlockedAt, clock' = clock,
    cache' = Set(), gReadLocked' = gReadLocked,
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepKey,
  }

  /// Time passes. While unlocked it cannot pass the limit: the timer locks first.
  action tick = all {
    clock < MAXCLOCK,
    not(unlocked and clock - unlockedAt >= TIMEOUT),
    clock' = clock + 1, unlocked' = unlocked, unlockedAt' = unlockedAt,
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepKey, keepRead,
  }

  /// `cns secret unprotect`, first step. It needs the device unlocked.
  action unprotectStart = all {
    phase == Protected,
    unlocked,
    phase' = Unprotecting, secretsKey' = secretsKey, wrapped' = wrapped, gMade' = gMade, gHeldAtProtect' = gHeldAtProtect, gReset' = gReset,
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepLock, keepRead,
  }

  /// One copy is opened and sealed to the identity again.
  action unseal(s: int): bool = all {
    phase == Unprotecting,
    unlocked,
    kept.get(s).version > 0,
    kept.get(s).sealed == secretsKey,
    kept' = kept.set(s, { version: kept.get(s).version, sealed: IDENTITY }),
    inbox' = inbox, gKeptBad' = gKeptBad,
    keepKey, keepLock, keepRead,
  }

  /// Last step: the secrets key is deleted, once nothing needs it.
  action unprotectFinish = all {
    phase == Unprotecting,
    unlocked,
    SECRETS.forall(s => kept.get(s).sealed == IDENTITY),
    inbox == Set(),
    phase' = Plain, secretsKey' = 0, wrapped' = Set(), gMade' = gMade, gHeldAtProtect' = Set(), gReset' = gReset,
    unlocked' = false, unlockedAt' = unlockedAt, clock' = clock,
    kept' = kept, inbox' = inbox, gKeptBad' = gKeptBad,
    keepRead,
  }

  /// `cns secret protect --reset`: the passphrase is lost. A new key; what was sealed to the old one is dropped.
  action reset = all {
    phase != Plain,
    not(unlocked),
    gMade < MAXKEYS,
    phase' = Protecting, secretsKey' = gMade + 1, wrapped' = Set(gMade + 1), gMade' = gMade + 1,
    gHeldAtProtect' = gHeldAtProtect, gReset' = true,
    kept' = SECRETS.mapBy(s => if (kept.get(s).sealed == IDENTITY) kept.get(s) else NOTHING),
    inbox' = Set(),
    unlocked' = true, unlockedAt' = clock, clock' = clock,
    gKeptBad' = gKeptBad,
    keepRead,
  }

  action step = any {
    nondet s = SECRETS.oneOf()
    nondet v = Set(1, 2).oneOf()
    nondet k = Set(IDENTITY, 1, 2, FOREIGN).oneOf()
    nondet g = Set(true, false).oneOf()
    arrive({ secret: s, version: v, sealed: k, good: g }),
    nondet a = inbox.oneOf()
    promote(a),
    nondet s = SECRETS.oneOf()
    read(s),
    protectStart,
    nondet s = SECRETS.oneOf()
    reseal(s),
    protectFinish,
    unlock,
    lock,
    tick,
    unprotectStart,
    nondet s = SECRETS.oneOf()
    unseal(s),
    unprotectFinish,
    reset,
  }

  val atRest = phase == Protected implies and {
    SECRETS.forall(s => kept.get(s).version == 0 or kept.get(s).sealed == secretsKey),
    inbox.forall(a => a.sealed == secretsKey),
  }

  val nothingLost = and {
    SECRETS.forall(s => kept.get(s).version == 0 or kept.get(s).sealed == IDENTITY or wrapped.contains(kept.get(s).sealed)),
    inbox.forall(a => wrapped.contains(a.sealed)),
  }

  val protectLosesNothing = (phase != Plain and not(gReset)) implies gHeldAtProtect.subseteq(held)

  val readsNeedUnlock = not(gReadLocked)

  val lockedHoldsNothing = (phase != Plain and not(unlocked)) implies cache == Set()

  val keptAlwaysOpens = not(gKeptBad)

  val autoLock = unlocked implies clock - unlockedAt <= TIMEOUT

  val oneKey = if (phase == Plain) secretsKey == 0 and wrapped == Set() else secretsKey != 0 and wrapped == Set(secretsKey)

  /// Protect, lock, unlock, read: the secrets held before are all there.
  run protectTest = init
    .then(arrive({ secret: 0, version: 1, sealed: IDENTITY, good: true }))
    .then(arrive({ secret: 1, version: 1, sealed: IDENTITY, good: true }))
    .then(protectStart).then(reseal(0)).then(reseal(1)).then(protectFinish)
    .expect(phase == Protected and kept.get(0).sealed == 1 and kept.get(1).sealed == 1)
    .then(lock)
    .then(unlock).then(read(0)).then(read(1))
    .expect(cache == Set(0, 1))
    .then(lock)
    .expect(cache == Set())

  /// Locked, nothing is read.
  run lockedReadsNothingTest = init
    .then(arrive({ secret: 0, version: 1, sealed: IDENTITY, good: true }))
    .then(protectStart).then(reseal(0)).then(protectFinish).then(lock)
    .then(read(0).fail())

  /// Stopped halfway through `protect`: one copy sealed again, one not. Locked, neither is read; unlocked, both are.
  run stoppedHalfwayTest = init
    .then(arrive({ secret: 0, version: 1, sealed: IDENTITY, good: true }))
    .then(arrive({ secret: 1, version: 1, sealed: IDENTITY, good: true }))
    .then(protectStart).then(reseal(0)).then(lock)
    .expect(kept.get(0).sealed == 1 and kept.get(1).sealed == IDENTITY)
    .then(reseal(1)).then(protectFinish)
    .then(unlock).then(read(0)).then(read(1))
    .expect(cache == Set(0, 1))

  /// Locked: a copy from a device on an older cns (sealed to the identity) is sealed again and stored; one sealed to the secrets key waits.
  run arrivesWhileLockedTest = init
    .then(protectStart).then(protectFinish).then(lock)
    .then(arrive({ secret: 0, version: 1, sealed: IDENTITY, good: true }))
    .expect(kept.get(0) == { version: 1, sealed: 1 })
    .then(arrive({ secret: 1, version: 1, sealed: 1, good: true }))
    .expect(kept.get(1).version == 0 and inbox.size() == 1)
    .then(unlock).then(promote({ secret: 1, version: 1, sealed: 1, good: true }))
    .expect(kept.get(1) == { version: 1, sealed: 1 } and inbox == Set())

  /// Locked: a copy that will not open cannot push out the one that does.
  run badCopyWhileLockedTest = init
    .then(arrive({ secret: 0, version: 1, sealed: IDENTITY, good: true }))
    .then(protectStart).then(reseal(0)).then(protectFinish).then(lock)
    .then(arrive({ secret: 0, version: 2, sealed: 1, good: false }))
    .expect(kept.get(0).version == 1)
    .then(unlock).then(promote({ secret: 0, version: 2, sealed: 1, good: false }))
    .expect(kept.get(0).version == 1 and inbox == Set())
    .then(read(0))

  /// The timer: after the set time the clock does not move until the device locks.
  run timerTest = init
    .then(protectStart).then(protectFinish).then(tick).then(tick)
    .then(tick.fail())

  /// Unprotect: everything is sealed to the identity again and the key is gone.
  run unprotectTest = init
    .then(arrive({ secret: 0, version: 1, sealed: IDENTITY, good: true }))
    .then(protectStart).then(reseal(0)).then(protectFinish)
    .then(unprotectStart).then(unseal(0)).then(unprotectFinish)
    .expect(phase == Plain and kept.get(0) == { version: 1, sealed: IDENTITY } and wrapped == Set())
    .then(read(0))

  /// Passphrase lost: a new key; the old copies are gone and arrive again from another reader.
  run resetTest = init
    .then(arrive({ secret: 0, version: 1, sealed: IDENTITY, good: true }))
    .then(protectStart).then(reseal(0)).then(protectFinish).then(lock)
    .then(reset)
    .expect(secretsKey == 2 and kept.get(0).version == 0 and gReset)
    .then(protectFinish)
    .then(arrive({ secret: 0, version: 1, sealed: 2, good: true }))
    .then(read(0))
}
