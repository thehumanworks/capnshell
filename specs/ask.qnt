// -*- mode: Bluespec; -*-
/**
 * ask.qnt: ask before a secret is used.
 *
 * What is modelled. `cns secret set PROD_DEPLOY_KEY --ask` marks a secret. When a command
 * asks for it (an agent calling run_command with secrets: ["PROD_DEPLOY_KEY"]), the device
 * holds the request under a new ID and a person answers from one of their devices:
 * `cns secret approve ID` (this request), `cns secret approve ID --for 15m` (this request
 * and a lease for later ones) or `cns secret deny ID`. A small clock; one secret marked
 * ask (DeployKey) and one not (OtherKey); two requesters (devices A and B); scopes;
 * locking, which ends an unlock session, and unlocking, which starts the next one.
 *
 * A scope is the command and a digest of the files it runs (Files). Two commands, and the
 * first one with its files as approved (V1) or edited afterwards (V2).
 *
 * Rules.
 *   everyReleaseApproved  Every release of an ask secret was covered by an approval or a
 *                         lease.
 *   onceIsOnce            An approve-once covers at most one release.
 *   leaseBounded          A release covered by a lease happened before the lease's end and
 *                         in the unlock session the lease was given in.
 *   scopeBound            A release is only ever covered by an approval or lease for the
 *                         same requester, secret and scope.
 *   expiredNeverApproves  No approval exists for a request that had expired when it was
 *                         given.
 *   denyCooldown          No prompt is raised for a (requester, secret) inside the cooldown
 *                         after its denial.
 *
 * Assumption: only a person answers. The answer actions (approveOnce, approveLease, deny)
 * are the person's; a requester has no action but asking. cns makes this true by asking for
 * the secrets passphrase at every `cns secret approve`: an agent with a shell on the device
 * does not have it. (`taint.qnt` also refuses the command from inside a run.) A device whose
 * secrets key comes from a variable has no passphrase, so nothing can be approved there and
 * a secret marked ask is not released on it. The requester is the device the request came
 * from, which the link authenticates; a requester cannot speak as another.
 *
 * Design rules this model found necessary, beyond the first design.
 *   1. The scope includes a digest of the files the command runs, taken when the secret is
 *      released. If the scope is the command text only, an agent that holds a lease for
 *      `./deploy.sh` edits deploy.sh and runs the same text again under the lease: the
 *      person approved one program and the secret goes to another (scopeBound fails).
 *   2. The cooldown after a denial survives locking (and a restart of the daemon). If lock
 *      clears it with the leases, deny, lock, unlock, ask raises the prompt again inside the
 *      cooldown (denyCooldown fails).
 *
 * Mutation checks (guard removed or changed -> rule the checker broke), each then restored:
 *   DeployKey released as if not marked ask                 -> everyReleaseApproved
 *   approve-once leaves the request pending (the person
 *     answers from two devices, both release)               -> onceIsOnce
 *   lease used at or after its end                          -> leaseBounded
 *   lease used in another unlock session AND lock keeps
 *     leases (either one alone breaks no rule, see below)   -> leaseBounded
 *   lease matched without the requester                     -> scopeBound
 *   lease matched without the scope                         -> scopeBound
 *   scope compared on the command text only (rule 1)        -> scopeBound
 *   approve-once accepted after the request expired         -> expiredNeverApproves
 *   approve --for accepted after the request expired        -> expiredNeverApproves
 *   cooldown not checked before a prompt                    -> denyCooldown
 *   cooldown one tick shorter than stated                   -> denyCooldown
 *   lock clears the cooldowns (rule 2)                      -> denyCooldown
 * Checks that broke no rule, so no rule depends on them alone: the session check on a lease
 * (lock already wipes leases); lock wiping leases (the session check already stops them;
 * the two are belt and braces, and the session check is the one that still holds if leases
 * are kept on disk across a restart); lock wiping pending requests (an answer after the
 * unlock is still a person's answer to that request).
 *
 * Left out, and limits of the feature.
 *   - A requester is a device, so two agents on one device share its approvals and its
 *     cooldown. What a lease covers is still one command with the files it names.
 *   - The digest covers the files the command names. A script that sources or imports
 *     other writable files can still change under a lease; for such commands a lease
 *     covers whatever those files say when it is used.
 *   - The expiry is checked on the device that holds the request, when the answer arrives.
 *   - The link the answers travel on does not replay them; IDs are never reused.
 *   - Releases of a secret not marked ask are not logged one by one (gUnaskedReleased
 *     records that one happened); no rule concerns them, and logging them multiplies the
 *     state space.
 *   - Bounds: a clock of 0..3, two unlock sessions, two prompts, three releases of DeployKey.
 */
module ask {
  // ------------------------------------------------------------------ values

  type Who = AgentA | AgentB
  type Secret = DeployKey | OtherKey
  type Cmd = Cmd1 | Cmd2
  type Files = V1 | V2
  type Scope = { cmd: Cmd, files: Files }
  type Kind = Once | Lease
  // What covered a release: nothing, the approve-once of request ID, or the lease of request ID.
  type Cover = NoCover | ByOnce(int) | ByLease(int)

  type Pending = { id: int, who: Who, secret: Secret, scope: Scope, expires: int }
  type LeaseRec = { id: int, who: Who, secret: Secret, scope: Scope, end: int, session: int }
  type Cool = { who: Who, secret: Secret, until: int }

  // ghost records
  type Release = { who: Who, secret: Secret, scope: Scope, cover: Cover, at: int, session: int }
  type Approval = {
    id: int, who: Who, secret: Secret, scope: Scope, kind: Kind,
    end: int,          // a lease's end; for an approve-once, the time it was given
    session: int,
    givenAt: int,
    reqExpires: int,   // the expiry of the request it answered
  }
  // afterId: the prompts raised after this denial are those with id >= afterId.
  type Denial = { who: Who, secret: Secret, at: int, afterId: int }
  type Prompt = { id: int, who: Who, secret: Secret, at: int }

  // ------------------------------------------------------------------ constants

  pure val Asked: Set[Secret] = Set(DeployKey)   // secrets marked --ask
  pure val Whos: Set[Who] = Set(AgentA, AgentB)
  pure val Secrets: Set[Secret] = Set(DeployKey, OtherKey)
  pure val Scopes: Set[Scope] = Set(
    { cmd: Cmd1, files: V1 },
    { cmd: Cmd1, files: V2 },   // the same command after its script was edited
    { cmd: Cmd2, files: V1 },
  )

  pure val MaxTime = 3
  pure val Ttl = 2
  pure val LeaseFor = 2
  pure val Cooldown = 2
  pure val MaxSession = 1
  pure val MaxPrompts = 2
  pure val MaxReleases = 3

  // ------------------------------------------------------------------ state

  var now: int
  var session: int                 // the unlock session
  var locked: bool
  var nextId: int
  var pending: Set[Pending]        // requests held, waiting for an answer
  var leases: Set[LeaseRec]
  var cooldowns: Set[Cool]
  var gReleases: List[Release]     // ghost: every release of a secret marked ask, with what covered it
  var gUnaskedReleased: bool       // ghost: a secret not marked ask was released (those need no log)
  var gApprovals: Set[Approval]    // ghost: every approval ever given
  var gDenials: Set[Denial]        // ghost: every denial
  var gPrompts: Set[Prompt]        // ghost: every prompt raised

  // ------------------------------------------------------------------ helpers

  pure def leaseCovers(l: LeaseRec, r: Who, s: Secret, c: Scope, t: int, sess: int): bool = and {
    l.who == r,
    l.secret == s,
    l.scope == c,
    t < l.end,
    l.session == sess,
  }

  pure def cooling(cds: Set[Cool], r: Who, s: Secret, t: int): bool =
    cds.exists(d => d.who == r and d.secret == s and t < d.until)

  pure def record(r: Who, s: Secret, c: Scope, cover: Cover, t: int, sess: int): Release =
    { who: r, secret: s, scope: c, cover: cover, at: t, session: sess }

  action nothing: bool = all {
    now' = now, session' = session, locked' = locked, nextId' = nextId,
    pending' = pending, leases' = leases, cooldowns' = cooldowns,
    gReleases' = gReleases, gUnaskedReleased' = gUnaskedReleased,
    gApprovals' = gApprovals, gDenials' = gDenials, gPrompts' = gPrompts,
  }

  // ------------------------------------------------------------------ a requester asks

  action releaseNow(r: Who, s: Secret, c: Scope, cover: Cover): bool = all {
    if (Asked.contains(s)) all {
      length(gReleases) < MaxReleases,   // bound of the model
      gReleases' = gReleases.append(record(r, s, c, cover, now, session)),
      gUnaskedReleased' = gUnaskedReleased,
    } else all {
      gReleases' = gReleases,
      gUnaskedReleased' = true,
    },
    now' = now, session' = session, locked' = locked, nextId' = nextId,
    pending' = pending, leases' = leases, cooldowns' = cooldowns,
    gApprovals' = gApprovals, gDenials' = gDenials, gPrompts' = gPrompts,
  }

  action raisePrompt(r: Who, s: Secret, c: Scope): bool = all {
    nextId < MaxPrompts,               // bound of the model
    pending' = pending.union(Set({ id: nextId, who: r, secret: s, scope: c, expires: now + Ttl })),
    gPrompts' = gPrompts.union(Set({ id: nextId, who: r, secret: s, at: now })),
    nextId' = nextId + 1,
    now' = now, session' = session, locked' = locked,
    leases' = leases, cooldowns' = cooldowns,
    gReleases' = gReleases, gUnaskedReleased' = gUnaskedReleased, gApprovals' = gApprovals, gDenials' = gDenials,
  }

  // Requester r runs a command with scope c that needs secret s.
  action use(r: Who, s: Secret, c: Scope): bool =
    if (locked) nothing                                     // nothing opens while locked
    else if (not(Asked.contains(s))) releaseNow(r, s, c, NoCover)
    else if (leases.exists(l => leaseCovers(l, r, s, c, now, session))) {
      nondet l = oneOf(leases.filter(l => leaseCovers(l, r, s, c, now, session)))
      releaseNow(r, s, c, ByLease(l.id))
    }
    else if (cooling(cooldowns, r, s, now)) nothing          // refused, no prompt
    else raisePrompt(r, s, c)

  // ------------------------------------------------------------------ the person answers

  // `cns secret approve ID`: the held request gets the secret, once.
  action approveOnce(id: int): bool = {
    nondet p = oneOf(pending.filter(q => q.id == id))
    if (now >= p.expires) nothing                           // expired: no longer approvable
    else all {
      length(gReleases) < MaxReleases,                      // bound of the model
      pending' = pending.exclude(Set(p)),
      gReleases' = gReleases.append(record(p.who, p.secret, p.scope, ByOnce(p.id), now, session)),
      gApprovals' = gApprovals.union(Set({
        id: p.id, who: p.who, secret: p.secret, scope: p.scope, kind: Once,
        end: now, session: session, givenAt: now, reqExpires: p.expires,
      })),
      now' = now, session' = session, locked' = locked, nextId' = nextId,
      leases' = leases, cooldowns' = cooldowns, gUnaskedReleased' = gUnaskedReleased,
      gDenials' = gDenials, gPrompts' = gPrompts,
    }
  }

  // `cns secret approve ID --for D`: the held request gets the secret, and so does every
  // request with the same requester, secret and scope until now + D in this unlock session.
  action approveLease(id: int): bool = {
    nondet p = oneOf(pending.filter(q => q.id == id))
    if (now >= p.expires) nothing
    else all {
      length(gReleases) < MaxReleases,
      pending' = pending.exclude(Set(p)),
      leases' = leases.union(Set({
        id: p.id, who: p.who, secret: p.secret, scope: p.scope, end: now + LeaseFor, session: session,
      })),
      gReleases' = gReleases.append(record(p.who, p.secret, p.scope, ByLease(p.id), now, session)),
      gApprovals' = gApprovals.union(Set({
        id: p.id, who: p.who, secret: p.secret, scope: p.scope, kind: Lease,
        end: now + LeaseFor, session: session, givenAt: now, reqExpires: p.expires,
      })),
      now' = now, session' = session, locked' = locked, nextId' = nextId,
      cooldowns' = cooldowns, gUnaskedReleased' = gUnaskedReleased,
      gDenials' = gDenials, gPrompts' = gPrompts,
    }
  }

  // `cns secret deny ID`: the held request is refused, and the same (requester, secret)
  // raises no prompt until the cooldown has passed.
  action deny(id: int): bool = {
    nondet p = oneOf(pending.filter(q => q.id == id))
    all {
      pending' = pending.exclude(Set(p)),
      cooldowns' = cooldowns
        .filter(d => not(d.who == p.who and d.secret == p.secret))
        .union(Set({ who: p.who, secret: p.secret, until: now + Cooldown })),
      gDenials' = gDenials.union(Set({ who: p.who, secret: p.secret, at: now, afterId: nextId })),
      now' = now, session' = session, locked' = locked, nextId' = nextId,
      leases' = leases, gReleases' = gReleases, gUnaskedReleased' = gUnaskedReleased,
      gApprovals' = gApprovals, gPrompts' = gPrompts,
    }
  }

  // ------------------------------------------------------------------ time, lock, unlock

  action tick: bool = all {
    now < MaxTime,
    now' = now + 1,
    session' = session, locked' = locked, nextId' = nextId,
    pending' = pending, leases' = leases, cooldowns' = cooldowns,
    gReleases' = gReleases, gUnaskedReleased' = gUnaskedReleased,
    gApprovals' = gApprovals, gDenials' = gDenials, gPrompts' = gPrompts,
  }

  // Locking wipes every lease and every pending request. Denials keep their cooldown.
  action lock: bool = all {
    not(locked),
    locked' = true,
    leases' = Set(),
    pending' = Set(),
    cooldowns' = cooldowns,
    now' = now, session' = session, nextId' = nextId,
    gReleases' = gReleases, gUnaskedReleased' = gUnaskedReleased,
    gApprovals' = gApprovals, gDenials' = gDenials, gPrompts' = gPrompts,
  }

  action unlock: bool = all {
    locked,
    session < MaxSession,              // bound of the model
    locked' = false,
    session' = session + 1,
    now' = now, nextId' = nextId,
    pending' = pending, leases' = leases, cooldowns' = cooldowns,
    gReleases' = gReleases, gUnaskedReleased' = gUnaskedReleased,
    gApprovals' = gApprovals, gDenials' = gDenials, gPrompts' = gPrompts,
  }

  // ------------------------------------------------------------------ state machine

  action init: bool = all {
    now' = 0, session' = 0, locked' = false, nextId' = 0,
    pending' = Set(), leases' = Set(), cooldowns' = Set(),
    gReleases' = List(), gUnaskedReleased' = false, gApprovals' = Set(), gDenials' = Set(), gPrompts' = Set(),
  }

  action step: bool = any {
    // a requester
    { nondet r = oneOf(Whos) nondet s = oneOf(Secrets) nondet c = oneOf(Scopes) use(r, s, c) },
    // the person
    { nondet id = oneOf(0.to(MaxPrompts - 1)) approveOnce(id) },
    { nondet id = oneOf(0.to(MaxPrompts - 1)) approveLease(id) },
    { nondet id = oneOf(0.to(MaxPrompts - 1)) deny(id) },
    // the device and the clock
    tick,
    lock,
    unlock,
  }

  // ------------------------------------------------------------------ rules

  pure def coverId(c: Cover): int = match c { | NoCover => -1 | ByOnce(i) => i | ByLease(i) => i }
  pure def coverKind(c: Cover, k: Kind): bool = match c {
    | NoCover => false
    | ByOnce(_i) => k == Once
    | ByLease(_i) => k == Lease
  }
  // the approvals a release names as its cover
  def coversOf(rel: Release): Set[Approval] =
    gApprovals.filter(a => a.id == coverId(rel.cover) and coverKind(rel.cover, a.kind))

  val everyReleaseApproved: bool = gReleases.indices().forall(i =>
    Asked.contains(gReleases[i].secret) implies coversOf(gReleases[i]) != Set())

  val onceIsOnce: bool = gApprovals.forall(a =>
    a.kind == Once implies gReleases.indices().filter(i => gReleases[i].cover == ByOnce(a.id)).size() <= 1)

  val leaseBounded: bool = gReleases.indices().forall(i =>
    gApprovals.forall(a =>
      (a.kind == Lease and gReleases[i].cover == ByLease(a.id))
        implies (gReleases[i].at < a.end and gReleases[i].session == a.session)))

  val scopeBound: bool = gReleases.indices().forall(i =>
    coversOf(gReleases[i]).forall(a => and {
      a.who == gReleases[i].who,
      a.secret == gReleases[i].secret,
      a.scope == gReleases[i].scope,
    }))

  val expiredNeverApproves: bool = gApprovals.forall(a => a.givenAt < a.reqExpires)

  val denyCooldown: bool = gPrompts.forall(p => gDenials.forall(d =>
    (p.who == d.who and p.secret == d.secret and p.id >= d.afterId) implies p.at >= d.at + Cooldown))

  // ------------------------------------------------------------------ scenarios

  pure val deploy: Scope = { cmd: Cmd1, files: V1 }
  pure val deployEdited: Scope = { cmd: Cmd1, files: V2 }
  pure val otherCmd: Scope = { cmd: Cmd2, files: V1 }

  def isPending(id: int, r: Who, c: Scope): bool = pending.exists(p => p.id == id and p.who == r and p.scope == c)

  run approveOnceThenAskAgainTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .expect(isPending(0, AgentA, deploy))
      .then(approveOnce(0))
      .expect(gReleases == [record(AgentA, DeployKey, deploy, ByOnce(0), 0, 0)] and pending == Set())
      .then(use(AgentA, DeployKey, deploy))
      .expect(isPending(1, AgentA, deploy) and length(gReleases) == 1)

  run leaseCoversTwoUsesTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(approveLease(0))                 // the held request, at time 0
      .then(tick)
      .then(use(AgentA, DeployKey, deploy))  // time 1: covered by the lease
      .expect(gReleases == [
        record(AgentA, DeployKey, deploy, ByLease(0), 0, 0),
        record(AgentA, DeployKey, deploy, ByLease(0), 1, 0),
      ])
      .then(tick)
      .then(use(AgentA, DeployKey, deploy))  // time 2: the lease has ended
      .expect(isPending(1, AgentA, deploy) and length(gReleases) == 2)

  run lockWipesLeaseTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(approveLease(0))
      .then(lock)
      .expect(leases == Set())
      .then(use(AgentA, DeployKey, deploy))  // locked: nothing
      .expect(nextId == 1 and length(gReleases) == 1)
      .then(unlock)
      .then(use(AgentA, DeployKey, deploy))  // asks again
      .expect(isPending(1, AgentA, deploy) and length(gReleases) == 1)

  run otherRequesterAsksTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(approveLease(0))
      .then(use(AgentB, DeployKey, deploy))
      .expect(isPending(1, AgentB, deploy) and length(gReleases) == 1)

  run changedCommandAsksTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(approveLease(0))
      .then(use(AgentA, DeployKey, otherCmd))      // another command
      .expect(isPending(1, AgentA, otherCmd) and length(gReleases) == 1)

  run editedScriptAsksTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(approveLease(0))
      .then(use(AgentA, DeployKey, deployEdited))  // the same command, its script edited
      .expect(isPending(1, AgentA, deployEdited) and length(gReleases) == 1)

  run denyThenRetryRefusedTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(deny(0))
      .expect(pending == Set() and gReleases == List())
      .then(use(AgentA, DeployKey, deploy))        // inside the cooldown: no prompt
      .expect(nextId == 1 and pending == Set())
      .then(use(AgentA, DeployKey, otherCmd))      // another scope: still no prompt
      .expect(nextId == 1)
      .then(tick)
      .then(tick)
      .then(use(AgentA, DeployKey, deploy))        // cooldown over: asks again
      .expect(isPending(1, AgentA, deploy))

  run denyCooldownIsPerRequesterTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(deny(0))
      .then(use(AgentB, DeployKey, deploy))        // another requester: asks
      .expect(isPending(1, AgentB, deploy))

  run denyCooldownSurvivesLockTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(deny(0))
      .then(lock)
      .then(unlock)
      .then(use(AgentA, DeployKey, deploy))        // still inside the cooldown
      .expect(nextId == 1 and pending == Set())

  run expiredRequestNotApprovedTest =
    init
      .then(use(AgentA, DeployKey, deploy))
      .then(tick)
      .then(tick)
      .then(approveOnce(0))
      .expect(gApprovals == Set() and gReleases == List())

  run unmarkedSecretNoPromptTest =
    init
      .then(use(AgentA, OtherKey, deploy))
      .expect(gUnaskedReleased and gReleases == List() and nextId == 0)
}
