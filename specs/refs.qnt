// -*- mode: Bluespec; -*-
/**
 * refs.qnt: name the variable; keep references in a file.
 *
 * `cns secret run --env GH_TOKEN=cns://home/GITHUB_PAT --env-file .env.tpl -- CMD`. A
 * binding is `VAR=literal` or `VAR=cns://MESH/NAME` (a reference). cns resolves every
 * reference first, in one pass, and only then starts the command with exactly the named
 * variables; a later binding of the same variable wins over an earlier one. If any reference
 * does not resolve (no such secret, not readable by this device, or secrets are locked),
 * nothing starts and no value is handed over.
 *
 * Modelled: two variables, two secrets and two literal values. Every request of one to three
 * bindings, every set of secrets this device can read, and locked or not, are initial
 * states. A run goes Idle -> Resolving (one binding at a time, in order) -> Started or
 * Failed. Secrets can be locked or unlocked at any moment, also while a run resolves. The
 * environment handed to the command holds only the request's variables; a ghost records
 * which secrets' values the command got.
 *
 * Design rules, kept as guards: a reference resolves only if this device can read the secret
 * and secrets are not locked; one that does not resolve fails the run, and the values
 * resolved so far are dropped; the command starts only after the last binding resolved; the
 * environment is built from the bindings in order, so the later one wins; and the start
 * checks the lock again: a run with a reference that finds secrets locked at its start fails.
 * That last guard is a change to the design as first described (resolve, then start): a
 * lock that lands after the last reference resolved and before the start would otherwise
 * start the command with secret values while secrets are locked.
 *
 * Rules:
 *   allOrNothing      the command started only if every reference in the request resolved.
 *   nothingOnFailure  a failed run started nothing and handed over no secret value.
 *   onlyNamed         the command got exactly the secrets the winning bindings reference,
 *                     never another secret this device can read.
 *   lastWins          each variable holds the value of its last binding, and the
 *                     environment holds no variable the request does not name.
 *   lockedMeansNo     no request with a reference starts while secrets are locked.
 *
 * Left out: meshes (a reference names a secret here), the .env file's syntax, the rest of the
 * caller's environment, and what the command does with its variables.
 *
 * Limits the feature has:
 *   - The check of the lock and the start are one step here; in the code they are two, and a
 *     lock in between still starts the command.
 *   - Locking does not take back values a command already has: one that started a moment
 *     before the lock keeps them.
 *   - A reference that a later binding overrides is still resolved, so a missing or locked
 *     secret fails the run even though the command would not get it.
 *
 * Mutation checks (guard removed -> rule that failed):
 *   - a reference that does not resolve is left empty and the run goes on (as envsubst does)
 *     -> allOrNothing, onlyNamed, lastWins
 *   - a failed run still starts the command with what resolved before the failure ->
 *     allOrNothing, nothingOnFailure, onlyNamed, lastWins
 *   - the first binding of a variable wins -> onlyNamed, lastWins
 *   - every secret the device can read is also handed over under its own name (what
 *     `cns secret run` without --only does today) -> onlyNamed, lastWins
 *   - resolving does not check the lock, alone -> none: the start's check catches it
 *   - the start does not check the lock again (the design as first described) ->
 *     lockedMeansNo: begin, resolve GH_TOKEN=cns://GITHUB_PAT, lock, start
 *   - neither resolving nor the start checks the lock -> lockedMeansNo
 */
module refs {
  type Binding = { variable: str, ref: bool, text: str }

  pure val VARS = Set("GH_TOKEN", "NPM_TOKEN")
  pure val SECRETS = Set("GITHUB_PAT", "NPM_PUBLISH")
  pure val LITERALS = Set("x", "y")
  /** Each secret's value; no literal equals one. */
  pure val VALUE: str -> str = Map("GITHUB_PAT" -> "ghp-value", "NPM_PUBLISH" -> "npm-value")

  pure val BINDINGS: Set[Binding] =
    VARS.map(v => LITERALS.map(l => { variable: v, ref: false, text: l })).flatten()
      .union(VARS.map(v => SECRETS.map(s => { variable: v, ref: true, text: s })).flatten())
  pure val REQUESTS: Set[List[Binding]] =
    BINDINGS.map(a => [a])
      .union(tuples(BINDINGS, BINDINGS).map(t => [t._1, t._2]))
      .union(tuples(BINDINGS, BINDINGS, BINDINGS).map(t => [t._1, t._2, t._3]))

  pure def refsOf(req: List[Binding]): Set[str] =
    req.foldl(Set(), (s, b) => if (b.ref) s.union(Set(b.text)) else s)
  pure def hasRef(req: List[Binding]): bool = req.foldl(false, (acc, b) => acc or b.ref)
  pure def varsOf(req: List[Binding]): Set[str] = req.foldl(Set(), (s, b) => s.union(Set(b.variable)))
  /** The binding that wins for `v`: the last one that names it. */
  pure def winner(req: List[Binding], v: str): Binding =
    req.foldl(req[0], (w, b) => if (b.variable == v) b else w)
  pure def valueOf(b: Binding): str = if (b.ref) VALUE.get(b.text) else b.text
  pure def winningRefs(req: List[Binding]): Set[str] =
    varsOf(req).filter(v => winner(req, v).ref).map(v => winner(req, v).text)

  var request: List[Binding]
  var readable: Set[str]
  var locked: bool
  /** "idle", "resolving", "started" or "failed". */
  var phase: str
  /** The next binding to resolve. */
  var cursor: int
  /** The value each binding resolved to, in order. */
  var resolved: List[str]
  /** The environment the command got. */
  var env: str -> str
  // Ghosts.
  /** Secrets whose reference resolved. */
  var gResolvedRefs: Set[str]
  /** Secrets whose value the command got. */
  var gHanded: Set[str]
  var gStarted: bool
  /** A request with a reference started while secrets were locked. */
  var gStartedLocked: bool

  // ---- Rules ----
  val allOrNothing = gStarted implies refsOf(request).subseteq(gResolvedRefs)
  val nothingOnFailure = phase == "failed" implies (gHanded == Set() and not(gStarted))
  val onlyNamed = gStarted implies gHanded == winningRefs(request)
  val lastWins = gStarted implies (env.keys() == varsOf(request)
    and varsOf(request).forall(v => env.get(v) == valueOf(winner(request, v))))
  val lockedMeansNo = not(gStartedLocked)
  val allRules = allOrNothing and nothingOnFailure and onlyNamed and lastWins and lockedMeansNo

  action init = {
    nondet req = REQUESTS.oneOf()
    nondet canRead = SECRETS.powerset().oneOf()
    nondet isLocked = Set(true, false).oneOf()
    initWith(req, canRead, isLocked)
  }

  action initWith(req: List[Binding], canRead: Set[str], isLocked: bool): bool = all {
    request' = req,
    readable' = canRead,
    locked' = isLocked,
    phase' = "idle",
    cursor' = 0,
    resolved' = [],
    env' = Map(),
    gResolvedRefs' = Set(),
    gHanded' = Set(),
    gStarted' = false,
    gStartedLocked' = false,
  }

  action keepGhosts = all { gResolvedRefs' = gResolvedRefs, gHanded' = gHanded, gStarted' = gStarted, gStartedLocked' = gStartedLocked }

  action begin = all {
    phase == "idle",
    phase' = "resolving",
    cursor' = 0,
    resolved' = [],
    request' = request, readable' = readable, locked' = locked, env' = env, keepGhosts,
  }

  /** Resolve the next binding: a literal as it is, a reference only if readable and not locked. */
  action resolveOne = all {
    phase == "resolving",
    cursor < request.length(),
    val b = request[cursor]
    if (not(b.ref)) all {
      resolved' = resolved.append(b.text),
      cursor' = cursor + 1,
      phase' = phase,
      gResolvedRefs' = gResolvedRefs,
    } else if (readable.contains(b.text) and not(locked)) all {
      resolved' = resolved.append(VALUE.get(b.text)),
      cursor' = cursor + 1,
      phase' = phase,
      gResolvedRefs' = gResolvedRefs.union(Set(b.text)),
    } else all {
      // One reference that does not resolve fails the run; what resolved is dropped.
      resolved' = [],
      cursor' = cursor,
      phase' = "failed",
      gResolvedRefs' = gResolvedRefs,
    },
    request' = request, readable' = readable, locked' = locked, env' = env,
    gHanded' = gHanded, gStarted' = gStarted, gStartedLocked' = gStartedLocked,
  }

  /** The environment from the bindings in order: a later binding of a variable replaces an earlier one. */
  pure def buildEnv(req: List[Binding], values: List[str]): str -> str =
    range(0, req.length()).foldl(Map(), (m, i) => m.put(req[i].variable, values[i]))
  pure def handed(e: str -> str): Set[str] = SECRETS.filter(s => e.keys().exists(k => e.get(k) == VALUE.get(s)))

  /** All bindings resolved: start the command, unless secrets were locked meanwhile and the request has a reference. */
  action start = all {
    phase == "resolving",
    cursor == request.length(),
    if (locked and hasRef(request)) all {
      phase' = "failed",
      resolved' = [],
      env' = env,
      keepGhosts,
    } else {
      val e = buildEnv(request, resolved)
      all {
        phase' = "started",
        resolved' = resolved,
        env' = e,
        gHanded' = handed(e),
        gStarted' = true,
        gStartedLocked' = (gStartedLocked or (locked and hasRef(request))),
        gResolvedRefs' = gResolvedRefs,
      }
    },
    cursor' = cursor, request' = request, readable' = readable, locked' = locked,
  }

  action lock = all {
    not(locked),
    locked' = true,
    request' = request, readable' = readable, phase' = phase, cursor' = cursor, resolved' = resolved, env' = env, keepGhosts,
  }

  action unlock = all {
    locked,
    locked' = false,
    request' = request, readable' = readable, phase' = phase, cursor' = cursor, resolved' = resolved, env' = env, keepGhosts,
  }

  action step = any { begin, resolveOne, start, lock, unlock }

  // ---- Scenarios ----

  pure val GH_REF = { variable: "GH_TOKEN", ref: true, text: "GITHUB_PAT" }
  pure val NPM_REF = { variable: "NPM_TOKEN", ref: true, text: "NPM_PUBLISH" }

  run twoReferencesStartTest =
    initWith([GH_REF, NPM_REF], SECRETS, false)
      .then(begin)
      .then(resolveOne)
      .then(resolveOne)
      .then(start)
      .expect(phase == "started"
        and env == Map("GH_TOKEN" -> "ghp-value", "NPM_TOKEN" -> "npm-value")
        and gHanded == SECRETS and allRules)

  run oneMissingFailsAllTest =
    initWith([GH_REF, NPM_REF], Set("GITHUB_PAT"), false)
      .then(begin)
      .then(resolveOne)
      .then(resolveOne)
      .expect(phase == "failed" and resolved == [] and gHanded == Set() and not(gStarted) and allRules)

  run literalOnlyStartsWhileLockedTest =
    initWith([{ variable: "GH_TOKEN", ref: false, text: "x" }], SECRETS, true)
      .then(begin)
      .then(resolveOne)
      .then(start)
      .expect(phase == "started" and env == Map("GH_TOKEN" -> "x") and gHanded == Set() and allRules)

  run referenceWhileLockedFailsTest =
    initWith([GH_REF], SECRETS, true)
      .then(begin)
      .then(resolveOne)
      .expect(phase == "failed" and not(gStarted) and allRules)

  run lockAfterResolvingFailsTest =
    initWith([GH_REF], SECRETS, false)
      .then(begin)
      .then(resolveOne)
      .then(lock)
      .then(start)
      .expect(phase == "failed" and gHanded == Set() and not(gStarted) and allRules)

  run duplicateTakesLaterTest =
    initWith([GH_REF, { variable: "GH_TOKEN", ref: false, text: "y" }], SECRETS, false)
      .then(begin)
      .then(resolveOne)
      .then(resolveOne)
      .then(start)
      .expect(phase == "started" and env == Map("GH_TOKEN" -> "y") and gHanded == Set() and allRules)

  run onlyTheNamedSecretTest =
    initWith([NPM_REF], SECRETS, false)
      .then(begin)
      .then(resolveOne)
      .then(start)
      .expect(phase == "started" and gHanded == Set("NPM_PUBLISH") and env.keys() == Set("NPM_TOKEN") and allRules)
}
