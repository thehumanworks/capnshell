// -*- mode: Bluespec; -*-
/**
 * Which key the mesh seals to for a device: `cns secret protect` seen from the other devices,
 * and `cns secret trust`.
 *
 * A protected device has a secrets key (`protect.qnt`). Other devices must seal for it to that
 * key and not to its identity key, or a thief who copied the identity file could pose as the
 * device and be sent secrets it can open. So which key belongs to a device has to be settled by
 * someone other than the device:
 * - the device announces its secrets key, signed with its identity;
 * - the mesh's admin device endorses the first key a device announces, by itself;
 * - any later change (a new key after a lost passphrase, or going back to no key) is endorsed
 *   only when a person on the admin device runs `cns secret trust DEVICE`, which shows the old
 *   and the new key's fingerprints;
 * - an endorsement carries a number that only grows. A member seals to the key in the newest
 *   endorsement it has heard, and never takes an older one in its place.
 *
 * The model: one device, its owner, the admin, one member on this cns, one member on an older
 * cns, and a thief who copies the device's identity key at some moment. Keys: 0 no secrets key
 * (seal to the identity), 1 and 3 keys the owner made, 2 the thief's own. The thief can send
 * anything the identity can sign, ask any member for copies as the device, and show a member
 * any endorsement that ever existed. It never learns a passphrase.
 *
 * Rules
 * - protectedStaysProtected: once the member has heard that the device has a key of the
 *   owner's, nothing it seals for the device afterwards is opened by the thief, unless the
 *   owner chose to unprotect.
 * - memberNeverGoesBack: the number of the endorsement a member goes by never falls.
 * - memberFollowsAdmin: a member goes by an endorsement the admin made, or by none.
 * - onlyFirstIsAutomatic: every endorsement after a device's first was made by a person, and
 *   no two carry the same number.
 * - ownersKeyStays: once a key of the owner's is endorsed, every later endorsement is the
 *   owner's too.
 *
 * Assumption
 * - The person who runs `cns secret trust` compares the fingerprint with the one the device in
 *   their hands shows, and trusts only that. The model lets the person trust only the owner's
 *   announcement; remove that and ownersKeyStays breaks.
 *
 * Limits, each shown by a scenario below
 * - A member on an older cns seals to the identity key, so a thief with that key opens what it
 *   sends. `cns secret protect` names those members.
 * - A member that has not yet heard the endorsement seals to the identity until it does. It
 *   hears it from the admin, the device or any member that has.
 * - If the identity was copied before the device was ever protected, the thief can announce a
 *   key first. The owner's `protect` then reports that another key is endorsed, and a person
 *   settles it with `cns secret trust`. A member that never heard the newer endorsement can
 *   still be shown the older one.
 * - The admin's own identity is the root of the mesh, as before: whoever holds it can add
 *   devices and endorse keys.
 * - An endorsement belongs to one mesh; a device in two meshes is endorsed in each.
 *
 * Checked by removing each guard once (the checker then finds the breach):
 * - a member takes an older endorsement -> memberNeverGoesBack, protectedStaysProtected
 * - the admin endorses a second key by itself -> onlyFirstIsAutomatic, ownersKeyStays, protectedStaysProtected
 * - a person trusts whatever was announced -> ownersKeyStays, protectedStaysProtected
 * - a member seals to the key the asking device names -> protectedStaysProtected
 */
module trust {
  pure val IDENTITY = 0
  pure val THIEFS = 2
  pure val MAXSERIAL = 3

  type Who = Owner | Thief
  /// An announcement. It is signed with the device's identity whoever sent it: `sender` is ghost.
  type Request = { key: int, sender: Who }
  /// The admin's signed statement. Serial 0: none yet. `byPerson` and `owners` are ghost.
  type Endorsement = { key: int, serial: int, byPerson: bool, owners: bool }
  type Maker = Upgraded | Old
  /// A copy sealed for the device. `protected` is ghost: made after the member heard of a key of the owner's, the owner not having unprotected.
  type Copy = { maker: Maker, sealed: int, protected: bool }

  pure val NONE: Endorsement = { key: IDENTITY, serial: 0, byPerson: false, owners: false }

  /// The key the owner's device holds: 0, then 1, then 3 after a reset.
  var ownerKey: int
  /// The thief has a copy of the device's identity key.
  var stolen: bool
  var requests: Set[Request]
  /// The admin's newest endorsement for the device.
  var endorsed: Endorsement
  /// The endorsement the member goes by.
  var view: Endorsement
  var copies: Set[Copy]

  /// Ghost: every endorsement ever made, the highest number the member went by, whether it has
  /// heard of a key of the owner's, whether the owner unprotected, what the thief opened.
  var gPast: Set[Endorsement]
  var gViewHigh: int
  var gMemberKnows: bool
  var gUnprotected: bool
  var gOpened: Set[Copy]

  pure def larger(a: int, b: int): int = if (a > b) a else b

  action keepOwner = all { ownerKey' = ownerKey, stolen' = stolen, requests' = requests }
  action keepAdmin = all { endorsed' = endorsed, gPast' = gPast, gUnprotected' = gUnprotected }
  action keepMember = all { view' = view, gViewHigh' = gViewHigh, gMemberKnows' = gMemberKnows }
  action keepCopies = all { copies' = copies, gOpened' = gOpened }

  action init = all {
    ownerKey' = 0, stolen' = false, requests' = Set(), endorsed' = NONE, view' = NONE, copies' = Set(),
    gPast' = Set(), gViewHigh' = 0, gMemberKnows' = false, gUnprotected' = false, gOpened' = Set(),
  }

  /// The owner runs `cns secret protect` (key 1), `protect --reset` (key 3) or `unprotect` (no key): the device announces it.
  action ownerAnnounces(k: int): bool = all {
    or { ownerKey == 0 and k == 1, ownerKey == 1 and k == 3, ownerKey != 0 and k == IDENTITY },
    not(requests.contains({ key: IDENTITY, sender: Owner })),
    ownerKey' = k, stolen' = stolen, requests' = requests.union(Set({ key: k, sender: Owner })),
    keepAdmin, keepMember, keepCopies,
  }

  /// The thief copies the identity key.
  action steal = all {
    not(stolen),
    stolen' = true, ownerKey' = ownerKey, requests' = requests,
    keepAdmin, keepMember, keepCopies,
  }

  /// The thief announces its own key, or "no key", signed with the device's identity.
  action thiefAnnounces(k: int): bool = all {
    stolen,
    k == THIEFS or k == IDENTITY,
    requests' = requests.union(Set({ key: k, sender: Thief })), ownerKey' = ownerKey, stolen' = stolen,
    keepAdmin, keepMember, keepCopies,
  }

  /// The admin device endorses a device's first key by itself.
  action adminEndorsesFirst(r: Request): bool = {
    val e = { key: r.key, serial: 1, byPerson: false, owners: r.sender == Owner }
    all {
      requests.contains(r),
      endorsed.serial == 0,
      r.key != IDENTITY,
      endorsed' = e, gPast' = gPast.union(Set(e)), gUnprotected' = gUnprotected,
      keepOwner, keepMember, keepCopies,
    }
  }

  /// A person on the admin device runs `cns secret trust DEVICE`.
  action personTrusts(r: Request): bool = {
    val e = { key: r.key, serial: endorsed.serial + 1, byPerson: true, owners: r.sender == Owner }
    all {
      requests.contains(r),
      endorsed.serial > 0,
      endorsed.serial < MAXSERIAL,
      r.key != endorsed.key,
      r.sender == Owner,
      endorsed' = e, gPast' = gPast.union(Set(e)), gUnprotected' = (gUnprotected or r.key == IDENTITY),
      keepOwner, keepMember, keepCopies,
    }
  }

  /// The member is shown an endorsement: by the admin, the device, another member or the thief. It takes it only if it is newer.
  action memberHears(e: Endorsement): bool = all {
    gPast.contains(e),
    e.serial > view.serial,
    view' = e,
    gViewHigh' = larger(gViewHigh, e.serial),
    gMemberKnows' = (gMemberKnows or (e.owners and e.key != IDENTITY)),
    keepOwner, keepAdmin, keepCopies,
  }

  /// The member seals a copy for the device: to the endorsed key, whoever is asking.
  action memberSeals = {
    val c = { maker: Upgraded, sealed: if (view.serial == 0) IDENTITY else view.key, protected: gMemberKnows and not(gUnprotected) }
    all { copies' = copies.union(Set(c)), gOpened' = gOpened, keepOwner, keepAdmin, keepMember }
  }

  /// A member on an older cns seals to the identity key.
  action oldMemberSeals = {
    val c = { maker: Old, sealed: IDENTITY, protected: false }
    all { copies' = copies.union(Set(c)), gOpened' = gOpened, keepOwner, keepAdmin, keepMember }
  }

  /// The thief, posing as the device, is sent a copy and opens it if it can: with the identity key, or with its own.
  action thiefOpens(c: Copy): bool = all {
    stolen,
    copies.contains(c),
    c.sealed == IDENTITY or c.sealed == THIEFS,
    gOpened' = gOpened.union(Set(c)), copies' = copies,
    keepOwner, keepAdmin, keepMember,
  }

  action step = any {
    nondet k = Set(IDENTITY, 1, 3).oneOf()
    ownerAnnounces(k),
    steal,
    nondet k = Set(IDENTITY, THIEFS).oneOf()
    thiefAnnounces(k),
    nondet r = requests.oneOf()
    adminEndorsesFirst(r),
    nondet r = requests.oneOf()
    personTrusts(r),
    nondet e = gPast.oneOf()
    memberHears(e),
    memberSeals,
    oldMemberSeals,
    nondet c = copies.oneOf()
    thiefOpens(c),
  }

  /// The owner's device sees that the endorsed key is not its own.
  val conflict = ownerKey != 0 and endorsed.serial > 0 and endorsed.key != ownerKey

  val protectedStaysProtected = gOpened.forall(c => not(c.protected))

  val memberNeverGoesBack = view.serial == gViewHigh

  val memberFollowsAdmin = view.serial == 0 or gPast.contains(view)

  val onlyFirstIsAutomatic = and {
    gPast.forall(e => e.serial == 1 or e.byPerson),
    gPast.forall(a => gPast.forall(b => a.serial != b.serial or a == b)),
    endorsed.serial == 0 or gPast.contains(endorsed),
  }

  val ownersKeyStays = gPast.forall(a => gPast.forall(b => (a.owners and b.serial > a.serial) implies b.owners))

  pure val FIRST: Endorsement = { key: 1, serial: 1, byPerson: false, owners: true }
  pure val THIEFFIRST: Endorsement = { key: THIEFS, serial: 1, byPerson: false, owners: false }
  pure val SEALEDTO1: Copy = { maker: Upgraded, sealed: 1, protected: true }

  /// Protect: the first key is endorsed with nobody typing anything, and the member seals to it. The thief is sent the copy and cannot open it.
  run protectTest = init
    .then(ownerAnnounces(1)).then(adminEndorsesFirst({ key: 1, sender: Owner })).then(memberHears(FIRST))
    .then(memberSeals)
    .expect(copies == Set(SEALEDTO1))
    .then(steal)
    .then(thiefOpens(SEALEDTO1).fail())

  /// The thief announces its own key for a protected device: the admin does not endorse it, and no person is asked to.
  run thiefAnnouncesTest = init
    .then(ownerAnnounces(1)).then(adminEndorsesFirst({ key: 1, sender: Owner })).then(memberHears(FIRST))
    .then(steal).then(thiefAnnounces(THIEFS))
    .then(adminEndorsesFirst({ key: THIEFS, sender: Thief }).fail())

  /// The thief announces "no key", to get copies sealed to the identity again: refused the same way.
  run thiefUnprotectsTest = init
    .then(ownerAnnounces(1)).then(adminEndorsesFirst({ key: 1, sender: Owner })).then(memberHears(FIRST))
    .then(steal).then(thiefAnnounces(IDENTITY))
    .then(adminEndorsesFirst({ key: IDENTITY, sender: Thief }).fail())

  /// Passphrase lost: the owner's new key waits for a person; until then the member seals to the old one.
  run resetNeedsAPersonTest = init
    .then(ownerAnnounces(1)).then(adminEndorsesFirst({ key: 1, sender: Owner })).then(memberHears(FIRST))
    .then(ownerAnnounces(3))
    .expect(conflict and view.key == 1)
    .then(personTrusts({ key: 3, sender: Owner }))
    .then(memberHears({ key: 3, serial: 2, byPerson: true, owners: true }))
    .expect(not(conflict) and view.key == 3)

  /// Identity copied before the device was protected: the thief is endorsed first. The owner sees the conflict, a person
  /// trusts the owner's key, and the member, having heard that, does not take the thief's older endorsement back.
  run stolenBeforeProtectTest = init
    .then(steal).then(thiefAnnounces(THIEFS)).then(adminEndorsesFirst({ key: THIEFS, sender: Thief }))
    .then(ownerAnnounces(1))
    .expect(conflict)
    .then(personTrusts({ key: 1, sender: Owner }))
    .then(memberHears({ key: 1, serial: 2, byPerson: true, owners: true }))
    .then(memberHears(THIEFFIRST).fail())

  /// Limit: a member on an older cns seals to the identity key, and the thief opens that.
  run oldMemberLimitTest = init
    .then(ownerAnnounces(1)).then(adminEndorsesFirst({ key: 1, sender: Owner }))
    .then(oldMemberSeals).then(steal)
    .then(thiefOpens({ maker: Old, sealed: IDENTITY, protected: false }))
    .expect(gOpened.size() == 1)

  /// Limit: a member that has not heard the endorsement yet seals to the identity key.
  run lateMemberLimitTest = init
    .then(ownerAnnounces(1)).then(adminEndorsesFirst({ key: 1, sender: Owner }))
    .then(memberSeals).then(steal)
    .then(thiefOpens({ maker: Upgraded, sealed: IDENTITY, protected: false }))
    .expect(gOpened.size() == 1)

  /// Limit: after a theft before protect, a member that never heard the newer endorsement can be shown the thief's older one.
  run olderShownFirstLimitTest = init
    .then(steal).then(thiefAnnounces(THIEFS)).then(adminEndorsesFirst({ key: THIEFS, sender: Thief }))
    .then(ownerAnnounces(1)).then(personTrusts({ key: 1, sender: Owner }))
    .then(memberHears(THIEFFIRST)).then(memberSeals)
    .then(thiefOpens({ maker: Upgraded, sealed: THIEFS, protected: false }))
    .then(memberHears({ key: 1, serial: 2, byPerson: true, owners: true })).then(memberSeals)
    .expect(copies.contains(SEALEDTO1))
}
