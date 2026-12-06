// -*- mode: Bluespec; -*-
/**
 * A command gets only the secrets it was given.
 *
 * `cns secret run --only NPM_TOKEN -- CMD` starts CMD with one secret in its environment. CMD and
 * everything it starts must not be able to ask the cns daemon for anything else. Before it starts
 * CMD, the cns process that runs it (the runner) registers a run with the daemon, as its own
 * (pid, start time). For every request the daemon walks the caller's ancestry with what the OS
 * shows: a pid's start time and its parent's pid. The walk starts at the caller's parent, looks
 * each parent up by pid, and
 * - stops, outside, at a pid that is gone, or whose process started after the one it came from
 *   (that pid was reused), or past init;
 * - stops, inside, at a process that is a registered runner, matched on pid and start time.
 * Every request from inside is refused: read, list, unlock, lock, approve and register. The
 * runner itself is not inside its own run, so it can end it.
 *
 * The model: pids 1..4, where 1 is init (it never exits and adopts orphans); start times 0..5,
 * each process later than the one before; pids reused after an exit; children reparented to
 * init when their parent exits; at most two runs, ended by their runner. A runner that exits
 * leaves its record in the daemon's table (the daemon may notice late, or never). The daemon reads
 * one pid per step, so processes start and exit in the middle of a walk. One request at a time.
 *
 * Ghost truth: gBorn, the runs a process was truly started inside (inherited; the runner's
 * children get its run), and gParent, the process that started it. A process is attached to a
 * live run when every link of its true chain of ancestors up to that run's runner is intact: the
 * parent still alive and the child not reparented. gVerdict and gServed hold what the step that
 * led to a state decided or served, with the truth at that moment, so the rules check every
 * decision and every answer when it happens.
 *
 * Rules
 * - attachedIsRefused: when the daemon decides about a caller attached to a live run, it decides
 *   the caller is inside a run.
 * - noFalseTaint: when the daemon decides a caller is inside run r, the caller was truly started
 *   inside r. Pid reuse never pulls an outsider in.
 * - deadRunTaintsNobody: when the daemon decides a caller is inside run r, r has not ended and its
 *   runner is still the process that registered it.
 * - neverServedInside: no request the daemon serves comes from a caller attached to a live run at
 *   that moment (the log keeps its newest entry; every entry is checked when it is the newest).
 *
 * Limit: the rules speak of attached processes. A process whose link to the runner is broken is
 * init's, and the daemon serves it as any caller. A double fork does that (the process between it
 * and the runner exits: doubleForkTest), and so does killing the runner (`kill $PPID`:
 * runnerKilledTest). A command that sets out to get more can do either and pipe what it gets back
 * to the rest of the run; anything an outside server starts for it (tmux, launchd, systemd-run,
 * ssh localhost) is outside too. The feature stops a command from asking by default or by
 * mistake; it does not contain a command that means to escape.
 *
 * What the implementation must keep, which the model takes as given
 * - The caller is named when the daemon accepts the connection, as (pid, start): macOS gives the
 *   peer's audit token, Linux SO_PEERPIDFD. A pid read later may already be someone else's.
 * - The runner registers before it starts anything and starts nothing until the daemon answers.
 *   Otherwise a registrar's older children are refused (found below), and CMD may ask before the
 *   run exists and be served (a daemon that answers requests side by side allows it; the model
 *   answers them one at a time).
 * - "Started after" means strictly after. A start time has a resolution (Linux: 10 ms ticks), and
 *   a child often starts in its parent's tick (found below).
 *
 * Left out: which secrets a run holds, the store, what a reply contains, connections passed to
 * another process (answered as their opener), subreapers, ptrace, other users' processes.
 *
 * Checked by removing each guard once (the checker then finds the breach):
 * - the walk does not stop at a pid that started after the process it came from -> noFalseTaint.
 *   Z, an outsider's child, asks; the daemon reads Z's parent pid; that parent exits; the runner
 *   starts CMD, which gets the pid; the walk goes on through CMD to the runner and refuses Z.
 * - a runner is matched on pid alone -> noFalseTaint, deadRunTaintsNobody. The runner exits
 *   before its registration is answered; an unrelated process gets its pid; that process's child
 *   is refused as inside a run whose runner is gone.
 * - ending a run leaves the daemon's record -> deadRunTaintsNobody. The runner starts CMD and
 *   ends its run; CMD is still decided inside it.
 * - the walk checks only the first parent -> attachedIsRefused. CMD's child asks and is decided
 *   outside.
 * - register is served whatever the walk decides -> neverServedInside. CMD registers a run.
 * Checked by changing the environment instead (each is a rule above):
 * - a process with children registers -> noFalseTaint: the older children are refused.
 * - the runner starts CMD before the daemon answers -> noFalseTaint: CMD, started before the run
 *   existed, is refused once it does.
 * - start times may tie (a coarse clock) and the walk stops at "same tick or later" ->
 *   attachedIsRefused: CMD starts in the runner's tick and the walk stops at the runner.
 * - start times may tie, with the walk as specified ("later" only) -> attachedIsRefused, but the
 *   trace is about naming: an outsider asks and exits, and CMD gets its pid in the same tick, so
 *   (pid, start) names both processes, for the daemon and for the ghost. The model does not
 *   settle ties further: (pid, start) must name one process, as a pidfd or audit token does.
 */
module taint {
  // ------------------------------------------------------------------ bounds
  pure val INIT = 1                 // init (launchd, systemd): never exits, adopts orphans
  pure val PIDS = Set(1, 2, 3, 4)
  pure val MAXCLOCK = 5             // start times are 0..5; init started at 0
  pure val RUNS = Set(1, 2)         // run ids: at most two runs are ever registered
  pure val NONE = 0                 // no pid, no run
  pure val GOON = -1                // a hop that found an ordinary ancestor: walk on
  pure val KINDS = Set("read", "list", "unlock", "lock", "approve", "register")

  // ------------------------------------------------------------------ types
  /// What the OS shows for one pid: whether a process holds it, when that process started, its parent's pid.
  type Proc = { alive: bool, start: int, ppid: int }
  /// One process, as opposed to one pid: pids are reused, (pid, start) is not.
  type Instance = { pid: int, start: int }
  /// The daemon's record of a run: "free" (id unused), "active" or "ended".
  type Run = { status: str, pid: int, start: int }
  /// The request the daemon is handling. phase "idle" | "walk" | "decided".
  /// next: the pid it reads next; last: the start time of the process it read last.
  type Walk = { phase: str, kind: str, pid: int, start: int, next: int, last: int, verdict: int }
  /// Ghost: what was true when the daemon decided.
  type Verdict = { made: bool, runId: int, attached: Set[int], born: Set[int], live: Set[int] }
  type Served = { kind: str, attached: bool }
  /// Ghost: a run as it truly is. runner NOBODY: not registered yet, or ended.
  type GhostRun = { runner: Instance, ended: bool }

  pure val DEAD: Proc = { alive: false, start: 0, ppid: NONE }
  pure val NOBODY: Instance = { pid: NONE, start: 0 }
  pure val IDLE: Walk = { phase: "idle", kind: "", pid: NONE, start: 0, next: NONE, last: 0, verdict: NONE }
  pure val NOVERDICT: Verdict = { made: false, runId: NONE, attached: Set(), born: Set(), live: Set() }
  pure val NOTHING: Served = { kind: "", attached: false }
  pure val FREE: Run = { status: "free", pid: NONE, start: 0 }
  pure val ENDED: Run = { status: "ended", pid: NONE, start: 0 }

  // ------------------------------------------------------------------ state
  // The OS
  var clock: int                    // start time of the newest process
  var procs: int -> Proc
  // The daemon
  var runs: int -> Run
  var walk: Walk
  // Ghost truth
  var gParent: int -> Instance      // the process that started this one, NOBODY once that link is broken
  var gBorn: int -> Set[int]        // the runs this process was truly started inside
  var gCallerBorn: Set[int]         // gBorn of the caller of the request in hand, kept from when it asked
  var gRuns: int -> GhostRun        // each run's runner and whether it has ended, apart from the daemon's table
  var gVerdict: Verdict             // the daemon's latest decision, with the truth at that moment
  var gServed: Served               // the newest entry of the log of served requests

  // ------------------------------------------------------------------ helpers
  def isInstance(i: Instance): bool =
    PIDS.contains(i.pid) and procs.get(i.pid).alive and procs.get(i.pid).start == i.start

  /// Ghost: the run was registered, has not been ended, and its runner is still that same process.
  def runLive(r: int): bool =
    gRuns.get(r).runner != NOBODY and not(gRuns.get(r).ended) and isInstance(gRuns.get(r).runner)

  def liveRuns: Set[int] = RUNS.filter(r => runLive(r))

  /// Ghost: the link from c to the process that started it is intact (that parent is alive and c was not reparented).
  def linkIntact(c: int): bool =
    val par = gParent.get(c)
    par.pid != NONE and isInstance(par) and procs.get(c).ppid == par.pid

  /// Ghost: every link in i's true chain of ancestors up to r's runner is intact, and r is live.
  def attachedTo(i: Instance, r: int): bool =
    isInstance(i) and runLive(r) and range(0, 3).foldl({ at: i.pid, found: false, stop: false }, (acc, _) =>
      if (acc.found or acc.stop) acc
      else if (not(linkIntact(acc.at))) acc.with("stop", true)
      else if (gParent.get(acc.at) == gRuns.get(r).runner) acc.with("found", true)
      else acc.with("at", gParent.get(acc.at).pid)
    ).found

  def attachedRuns(i: Instance): Set[int] = RUNS.filter(r => attachedTo(i, r))

  /// Ghost: the live children of p, by truth.
  def hasChildren(p: int): bool =
    PIDS.exists(q => procs.get(q).alive and gParent.get(q) == { pid: p, start: procs.get(p).start })

  /// The daemon: the active run whose runner is exactly this process, or NONE.
  def runnerAt(pid: int, start: int): int =
    RUNS.fold(NONE, (acc, r) =>
      if (acc == NONE and runs.get(r).status == "active" and runs.get(r).pid == pid and runs.get(r).start == start) r
      else acc)

  /// The lowest unused run id, or NONE.
  def freeRun: int = RUNS.fold(NONE, (acc, r) => if (runs.get(r).status == "free" and (acc == NONE or r < acc)) r else acc)

  def caller: Instance = { pid: walk.pid, start: walk.start }

  /// The daemon: what one hop of the walk finds at pid walk.next, read now.
  def seen: Proc = if (walk.next == NONE) DEAD else procs.get(walk.next)
  def hopOutcome: int =
    if (walk.next == NONE) NONE                           // went past init: outside
    else if (not(seen.alive)) NONE                        // the parent is gone; the caller is init's now
    else if (seen.start > walk.last) NONE                 // pid reused: not the parent
    else if (runnerAt(walk.next, seen.start) != NONE) runnerAt(walk.next, seen.start)
    else GOON

  // ------------------------------------------------------------------ actions
  // Every action that is not the daemon deciding or serving clears gVerdict and gServed: each
  // holds the event of the step that led to this state, so the rules check every decision and
  // every served request in the state it happened in.

  action init = all {
    clock' = 0,
    procs' = PIDS.mapBy(p => if (p == INIT) { alive: true, start: 0, ppid: NONE } else DEAD),
    runs' = RUNS.mapBy(r => FREE),
    walk' = IDLE,
    gParent' = PIDS.mapBy(p => NOBODY),
    gBorn' = PIDS.mapBy(p => Set()),
    gCallerBorn' = Set(),
    gVerdict' = NOVERDICT,
    gServed' = NOTHING,
    gRuns' = RUNS.mapBy(r => { runner: NOBODY, ended: false }),
  }

  /// OS: p starts a process, which gets the free pid c and the next start time.
  action spawn(p: int, c: int): bool = all {
    procs.get(p).alive, c != INIT, not(procs.get(c).alive), clock < MAXCLOCK,
    // a runner starts nothing until the daemon has answered its registration
    not(walk.phase != "idle" and walk.kind == "register" and caller == { pid: p, start: procs.get(p).start }),
    clock' = clock + 1,
    procs' = procs.set(c, { alive: true, start: clock + 1, ppid: p }),
    gParent' = gParent.set(c, { pid: p, start: procs.get(p).start }),
    // inherited, plus the runs p is the live runner of
    gBorn' = gBorn.set(c, gBorn.get(p).union(liveRuns.filter(r => gRuns.get(r).runner == { pid: p, start: procs.get(p).start }))),
    runs' = runs, walk' = walk, gCallerBorn' = gCallerBorn, gVerdict' = NOVERDICT, gServed' = NOTHING, gRuns' = gRuns,
  }

  /// OS: p exits; its children are reparented to init. Its pid is free for reuse.
  action exit(p: int): bool = all {
    p != INIT, procs.get(p).alive,
    procs' = PIDS.mapBy(q =>
      if (q == p) DEAD
      else if (procs.get(q).alive and procs.get(q).ppid == p) procs.get(q).with("ppid", INIT)
      else procs.get(q)),
    gParent' = PIDS.mapBy(q =>
      if (q == p or (procs.get(q).alive and procs.get(q).ppid == p)) NOBODY else gParent.get(q)),
    gBorn' = gBorn.set(p, Set()),
    clock' = clock, runs' = runs, walk' = walk, gCallerBorn' = gCallerBorn, gVerdict' = NOVERDICT, gServed' = NOTHING, gRuns' = gRuns,
  }

  /// Runner: ends its run (the daemon checks that the caller is that runner) and drops its record.
  action endRun(r: int): bool = all {
    runLive(r),
    runs' = runs.set(r, ENDED),
    gRuns' = gRuns.set(r, { runner: NOBODY, ended: true }),
    clock' = clock, procs' = procs, walk' = walk,
    gParent' = gParent, gBorn' = gBorn, gCallerBorn' = gCallerBorn, gVerdict' = NOVERDICT, gServed' = NOTHING,
  }

  /// Any process sends a request. The daemon takes the caller as (pid, start) and reads its parent pid.
  /// The walk treats every kind but register alike, so it carries only "register" or "query".
  action request(p: int, k: str): bool = all {
    walk.phase == "idle", p != INIT, procs.get(p).alive,
    // the runner registers before it starts anything; the model has room for two runs
    k == "register" implies (not(hasChildren(p)) and freeRun != NONE),
    walk' = { phase: "walk", kind: if (k == "register") "register" else "query", pid: p, start: procs.get(p).start,
              next: procs.get(p).ppid, last: procs.get(p).start, verdict: NONE },
    gCallerBorn' = gBorn.get(p),
    clock' = clock, procs' = procs, runs' = runs,
    gParent' = gParent, gBorn' = gBorn, gVerdict' = NOVERDICT, gServed' = NOTHING, gRuns' = gRuns,
  }

  /// Daemon: one hop of the walk, one read of one pid. The OS may change between hops.
  action hop: bool = all {
    walk.phase == "walk",
    if (hopOutcome == GOON) all {
      walk' = walk.with("next", seen.ppid).with("last", seen.start),
      gVerdict' = NOVERDICT,
    } else all {
      walk' = walk.with("phase", "decided").with("verdict", hopOutcome),
      gVerdict' = { made: true, runId: hopOutcome, attached: attachedRuns(caller), born: gCallerBorn, live: liveRuns },
    },
    clock' = clock, procs' = procs, runs' = runs,
    gParent' = gParent, gBorn' = gBorn, gCallerBorn' = gCallerBorn, gServed' = NOTHING, gRuns' = gRuns,
  }

  /// Daemon: answers request kind k. Outside a run it serves (a registration makes a run whose
  /// runner is the caller); inside one it refuses.
  action finish(k: str): bool = all {
    walk.phase == "decided",
    (k == "register") == (walk.kind == "register"),
    if (walk.verdict == NONE) all {
      gServed' = { kind: k, attached: attachedRuns(caller) != Set() },
      runs' = if (k == "register") runs.set(freeRun, { status: "active", pid: walk.pid, start: walk.start }) else runs,
      gRuns' = if (k == "register") gRuns.set(freeRun, { runner: caller, ended: false }) else gRuns,
    } else all {
      gServed' = NOTHING,
      runs' = runs,
      gRuns' = gRuns,
    },
    walk' = IDLE,
    gCallerBorn' = Set(),
    gVerdict' = NOVERDICT,
    clock' = clock, procs' = procs, gParent' = gParent, gBorn' = gBorn,
  }

  action step = any {
    { nondet p = oneOf(PIDS) nondet c = oneOf(PIDS) spawn(p, c) },
    { nondet p = oneOf(PIDS) exit(p) },
    { nondet r = oneOf(RUNS) endRun(r) },
    { nondet p = oneOf(PIDS) nondet k = oneOf(KINDS) request(p, k) },
    hop,
    { nondet k = oneOf(KINDS) finish(k) },
  }

  // ------------------------------------------------------------------ rules
  val attachedIsRefused: bool =
    (gVerdict.made and gVerdict.attached != Set()) implies gVerdict.runId != NONE

  val noFalseTaint: bool =
    gVerdict.runId != NONE implies gVerdict.born.contains(gVerdict.runId)

  val deadRunTaintsNobody: bool =
    gVerdict.runId != NONE implies gVerdict.live.contains(gVerdict.runId)

  val neverServedInside: bool = not(gServed.attached)

  // ------------------------------------------------------------------ scenarios
  // pids: 1 is init. Start times count spawns: the first process started is at 1, the next at 2...

  /// The feature: the command's requests are refused, a terminal outside the run is served.
  run featureTest =
    init
      .then(spawn(INIT, 2))                         // R, the runner: pid 2, started at 1
      .then(request(2, "register")).then(hop).then(hop).then(finish("register"))
      .expect(runs.get(1) == { status: "active", pid: 2, start: 1 })
      .then(spawn(2, 3))                            // CMD: pid 3, inside run 1
      .then(spawn(INIT, 4))                         // a terminal, outside: pid 4
      .then(request(3, "read")).then(hop)           // reads pid 2: the runner
      .expect(walk.verdict == 1 and gVerdict.attached == Set(1))
      .then(finish("read"))
      .expect(gServed == NOTHING)
      .then(request(3, "unlock")).then(hop)
      .expect(walk.verdict == 1)
      .then(finish("unlock"))
      .then(request(4, "read")).then(hop).then(hop) // reads init, then nothing
      .expect(walk.phase == "decided" and walk.verdict == NONE)
      .then(finish("read"))
      .expect(gServed == { kind: "read", attached: false })

  /// An outsider's pid, reused by the command, does not pull an outsider into the run.
  run reusedOutsiderPidTest =
    init
      .then(spawn(INIT, 2))                         // O, an outsider: pid 2, started at 1
      .then(spawn(2, 3))                            // Z, O's child: pid 3, started at 2
      .then(spawn(INIT, 4))                         // R: pid 4, started at 3
      .then(request(4, "register")).then(hop).then(hop).then(finish("register"))
      .then(request(3, "read"))                     // the daemon reads Z: parent pid 2
      .then(exit(2))                                // O exits; Z is init's now
      .then(spawn(4, 2))                            // R starts CMD, which gets pid 2, started at 4
      .then(hop)                                    // pid 2 started after Z: not Z's parent
      .expect(walk.verdict == NONE and gVerdict.born == Set())
      .then(finish("read"))
      .expect(gServed == { kind: "read", attached: false })

  /// A new process with the runner's pid is not the runner, while the daemon still lists the run.
  run reusedRunnerPidTest =
    init
      .then(spawn(INIT, 2))                         // R: pid 2, started at 1
      .then(request(2, "register")).then(hop).then(hop).then(finish("register"))
      .then(spawn(2, 3))                            // CMD: pid 3
      .then(exit(2))                                // R exits; the daemon still lists run 1 as (2, 1)
      .then(spawn(INIT, 2))                         // X, unrelated: pid 2, started at 3
      .then(spawn(2, 4))                            // X's child: pid 4, started at 4
      .then(request(4, "read")).then(hop)           // (2, 3) is not the runner (2, 1): walk on
      .expect(walk.phase == "walk" and runs.get(1).status == "active")
      .then(hop).then(hop)
      .expect(walk.verdict == NONE)
      .then(finish("read"))
      .expect(gServed == { kind: "read", attached: false })

  /// The command can not register a run of its own to get other secrets.
  run childRegistersTest =
    init
      .then(spawn(INIT, 2))                         // R
      .then(request(2, "register")).then(hop).then(hop).then(finish("register"))
      .then(spawn(2, 3))                            // CMD
      .then(request(3, "register")).then(hop)
      .expect(walk.verdict == 1)
      .then(finish("register"))
      .expect(runs.get(2) == FREE and gServed == NOTHING)

  /// The limit: once the process between it and the runner exits, a grandchild is init's and is served.
  run doubleForkTest =
    init
      .then(spawn(INIT, 2))                         // R
      .then(request(2, "register")).then(hop).then(hop).then(finish("register"))
      .then(spawn(2, 3))                            // CMD
      .then(spawn(3, 4))                            // G, CMD's child
      .then(request(4, "read")).then(hop).then(hop) // reads CMD, then R
      .expect(walk.verdict == 1)
      .then(finish("read"))
      .then(exit(3))                                // CMD exits: G is init's now
      .then(request(4, "read")).then(hop).then(hop)
      .expect(walk.verdict == NONE and gVerdict.attached == Set() and gVerdict.born == Set(1))
      .then(finish("read"))
      .expect(gServed == { kind: "read", attached: false })

  /// The same limit, shorter: the command ends its runner (kill $PPID) and is init's.
  run runnerKilledTest =
    init
      .then(spawn(INIT, 2))                         // R
      .then(request(2, "register")).then(hop).then(hop).then(finish("register"))
      .then(spawn(2, 3))                            // CMD
      .then(exit(2))                                // CMD kills R
      .then(request(3, "read")).then(hop).then(hop)
      .expect(walk.verdict == NONE and gVerdict.born == Set(1))
      .then(finish("read"))
      .expect(gServed == { kind: "read", attached: false })
}
