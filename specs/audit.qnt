// -*- mode: Bluespec; -*-
/**
 * audit.qnt: record who read a secret here.
 *
 * Every time cns opens a secret's value for someone on this device (`cns secret get`,
 * `cns secret run`, `cns secret inject`, `cns secret send`, a remote command given
 * `--secret`), it first appends an entry to the audit log, and only then releases the value.
 * If the entry cannot be written (disk full, log not writable), the value is not released.
 *
 * Modelled: three requests, each with an id, a caller (the calling process chain), a
 * secret's name and an action; one names a secret that does not exist. The log is a list of
 * entries (id, caller, name, act: the action, outcome), where outcome is "started", "released" or
 * "refused". The log can stop being writable and recover at any time. A request is begun
 * (its "started" entry is appended, or, when the log is not writable, the request fails and
 * nothing is released), then released (only when its "started" entry is in the log and the
 * secret exists) or refused (the secret does not exist: a "refused" entry, nothing
 * released), and a released request's outcome is noted when the log can take it.
 *
 * "Never a value": an entry has no field that could hold a value. Its fields are the id,
 * the caller, the secret's name, the action and the outcome; secret values do not appear in
 * the model at all, so no step can put one in the log.
 *
 * Rules:
 *   releasedWasLogged       every released request has a "started" entry that was in the
 *                           log before the value was released.
 *   failClosed              no request that began while the log was not writable was released.
 *   appendOnly              the log only grows, and no entry changes once written (the log one
 *                           step earlier is always a prefix of the log now).
 *   refusedReleasesNothing  a refused request is never released.
 *
 * Left out: what the caller does with the value, how the process chain is found, clocks and
 * times in entries, and several processes writing the log at once (O_APPEND writes of one
 * line each are taken as atomic).
 *
 * Limits the feature has:
 *   - The outcome is noted after the release, so a log that fails between the two (or a
 *     crash there) leaves a "started" entry with no outcome. A reader must take "started"
 *     without an outcome as "may have been released"; only "started" proves the read.
 *   - A refusal is noted only if the log can take it; otherwise the request shows as
 *     "started" with no outcome, which reads as "may have been released": the safe reading.
 *   - Append-only holds against cns, not against the user: the log is a file the user owns.
 *   - The log is bounded: at 10 MiB the file is set aside whole (audit.log.1, replacing the
 *     one before it), as for every other audit entry. The rules speak of the log between two
 *     such moments; within it nothing is changed or dropped. What the oldest file held is
 *     gone, and dropping part of a file would break appendOnly and releasedWasLogged (see
 *     the mutation checks).
 *   - The writer the other audit entries use (audit.ts) never reports a failure, so an
 *     action goes ahead when its entry cannot be written. Secret reads use a writer that
 *     reports it, so that the read can be refused.
 *
 * Mutation checks (guard removed -> rule that failed):
 *   - begin goes ahead when the log is not writable (fail open, as audit.ts does today), and
 *     release does not look for the "started" entry -> releasedWasLogged, failClosed
 *   - either of those two alone -> none: each guard covers the other
 *   - release does not wait for begin (released first, logged after) -> releasedWasLogged
 *   - the outcome is written over the "started" entry instead of appended -> appendOnly,
 *     releasedWasLogged
 *   - the log rotates and drops its oldest entry -> appendOnly, releasedWasLogged
 *   - release takes any request whose "started" entry exists, refused or not ->
 *     refusedReleasesNothing
 */
module audit {
  type Request = { id: int, caller: str, name: str, act: str }
  /** An entry: names only, never a value. */
  type Entry = { id: int, caller: str, name: str, act: str, outcome: str }

  pure val REQUESTS: List[Request] = [
    { id: 1, caller: "zsh>claude", name: "NPM_TOKEN", act: "get" },
    { id: 2, caller: "zsh>make", name: "GH_TOKEN", act: "run" },
    { id: 3, caller: "zsh>node", name: "STRIPE_KEY", act: "inject" },
  ]
  pure val IDS = REQUESTS.foldl(Set(), (s, r) => s.union(Set(r.id)))
  /** The secrets this device holds; STRIPE_KEY is not one of them. */
  pure val EXISTING = Set("NPM_TOKEN", "GH_TOKEN")

  pure def request(id: int): Request = REQUESTS.foldl(REQUESTS[0], (found, r) => if (r.id == id) r else found)
  pure def entry(id: int, outcome: str): Entry = {
    val r = request(id)
    { id: r.id, caller: r.caller, name: r.name, act: r.act, outcome: outcome }
  }
  pure def hasEntry(l: List[Entry], id: int, outcome: str): bool =
    l.indices().exists(i => l[i].id == id and l[i].outcome == outcome)

  var log: List[Entry]
  var writable: bool
  /** Where each request is: "new", "begun", "released", "noted", "refused" or "failed". */
  var phase: int -> str
  var released: Set[int]
  // Ghosts.
  /** The log one step earlier. */
  var gPrevLog: List[Entry]
  /** For a released request, the log's length when its value was released. */
  var gReleasedAt: int -> int
  /** Requests that began while the log was not writable. */
  var gBeganUnwritable: Set[int]
  /** Requests the device refused. */
  var gRefused: Set[int]

  // ---- Rules ----
  val releasedWasLogged = released.forall(id =>
    log.indices().exists(i => i < gReleasedAt.get(id) and log[i].id == id and log[i].outcome == "started"))
  val failClosed = released.intersect(gBeganUnwritable) == Set()
  val appendOnly = gPrevLog.length() <= log.length() and gPrevLog.indices().forall(i => gPrevLog[i] == log[i])
  val refusedReleasesNothing = released.intersect(gRefused) == Set()
  val allRules = releasedWasLogged and failClosed and appendOnly and refusedReleasesNothing

  action init = all {
    log' = [],
    writable' = true,
    phase' = IDS.mapBy(_ => "new"),
    released' = Set(),
    gPrevLog' = [],
    gReleasedAt' = IDS.mapBy(_ => -1),
    gBeganUnwritable' = Set(),
    gRefused' = Set(),
  }

  /** Append the "started" entry; when it cannot be written, the request fails and nothing is released. */
  action begin(id: int): bool = all {
    phase.get(id) == "new",
    if (writable) all {
      log' = log.append(entry(id, "started")),
      phase' = phase.set(id, "begun"),
      gBeganUnwritable' = gBeganUnwritable,
    } else all {
      log' = log,
      phase' = phase.set(id, "failed"),
      gBeganUnwritable' = gBeganUnwritable.union(Set(id)),
    },
    gPrevLog' = log,
    writable' = writable, released' = released, gReleasedAt' = gReleasedAt, gRefused' = gRefused,
  }

  /** Release the value: only for a begun request whose "started" entry is in the log, and a secret that exists. */
  action release(id: int): bool = all {
    phase.get(id) == "begun",
    hasEntry(log, id, "started"),
    EXISTING.contains(request(id).name),
    released' = released.union(Set(id)),
    phase' = phase.set(id, "released"),
    gReleasedAt' = gReleasedAt.set(id, log.length()),
    gPrevLog' = log,
    log' = log, writable' = writable, gBeganUnwritable' = gBeganUnwritable, gRefused' = gRefused,
  }

  /** The secret does not exist: refuse, and log the refusal if the log can take it. */
  action refuse(id: int): bool = all {
    phase.get(id) == "begun",
    not(EXISTING.contains(request(id).name)),
    log' = if (writable) log.append(entry(id, "refused")) else log,
    phase' = phase.set(id, "refused"),
    gRefused' = gRefused.union(Set(id)),
    gPrevLog' = log,
    writable' = writable, released' = released, gReleasedAt' = gReleasedAt, gBeganUnwritable' = gBeganUnwritable,
  }

  /** Note a released request's outcome, once the log can take it. */
  action note(id: int): bool = all {
    phase.get(id) == "released",
    writable,
    log' = log.append(entry(id, "released")),
    phase' = phase.set(id, "noted"),
    gPrevLog' = log,
    writable' = writable, released' = released, gReleasedAt' = gReleasedAt, gBeganUnwritable' = gBeganUnwritable,
    gRefused' = gRefused,
  }

  /** The log stops being writable (disk full, permissions) or becomes writable again. */
  action logFails = all {
    writable,
    writable' = false,
    gPrevLog' = log,
    log' = log, phase' = phase, released' = released, gReleasedAt' = gReleasedAt,
    gBeganUnwritable' = gBeganUnwritable, gRefused' = gRefused,
  }

  action logRecovers = all {
    not(writable),
    writable' = true,
    gPrevLog' = log,
    log' = log, phase' = phase, released' = released, gReleasedAt' = gReleasedAt,
    gBeganUnwritable' = gBeganUnwritable, gRefused' = gRefused,
  }

  action step = {
    nondet id = IDS.oneOf()
    any { begin(id), release(id), refuse(id), note(id), logFails, logRecovers }
  }

  // ---- Scenarios ----

  run getLoggedThenReleasedTest =
    init
      .then(begin(1))
      .expect(log == [entry(1, "started")] and released == Set() and allRules)
      .then(release(1))
      .then(note(1))
      .expect(log == [entry(1, "started"), entry(1, "released")] and released == Set(1) and allRules)

  run unwritableRefusesTest =
    init
      .then(logFails)
      .then(begin(1))
      .expect(phase.get(1) == "failed" and log == [] and allRules)
      .then(logRecovers)
      // A failed request stays failed: release needs a begun one.
      .then(begin(2))
      .then(release(2))
      .expect(released == Set(2) and phase.get(1) == "failed" and allRules)

  run refusedIsLoggedTest =
    init
      .then(begin(3))
      .then(refuse(3))
      .expect(log == [entry(3, "started"), entry(3, "refused")] and released == Set() and allRules)

  run logFailsAfterReleaseTest =
    init
      .then(begin(2))
      .then(release(2))
      .then(logFails)
      // The value is out, and its outcome waits for the log: "started" alone must read as "may have been released".
      .expect(log == [entry(2, "started")] and released == Set(2) and not(writable) and allRules)

  run interleavedTest =
    init
      .then(begin(1))
      .then(begin(2))
      .then(logFails)
      .then(begin(3))
      .then(release(2))
      .then(release(1))
      .then(logRecovers)
      .then(note(1))
      .expect(released == Set(1, 2) and phase.get(3) == "failed" and log.length() == 3 and allRules)
}
