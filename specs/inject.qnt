// -*- mode: Bluespec; -*-
/**
 * inject.qnt: fill a config file from a template.
 *
 * `cns secret inject -i config.tpl -o config.json` replaces each `{{ cns://MESH/NAME }}` and
 * writes the result: first to a private temporary file (mode 0600) in the same folder, then
 * renamed over the target in one step, then noted in a ledger (target path, size,
 * modification time) so that a later inject knows the file is its own. An existing target
 * is replaced only if the ledger says inject wrote it and it has not changed since, or with
 * `--force`. If any reference does not resolve, nothing is written.
 *
 * Modelled: one target, absent or present. A present target has a content tag ("old": a
 * complete file inject did not produce, such as the user's; "new": a complete file inject
 * produced; "partial": a file cut off mid-write), a mode (600 or 644), whether it holds secret
 * values, and a stamp that changes whenever anyone writes it (size and modification time in
 * the real ledger; a fresh number here). The ledger holds the stamp inject noted, or 0. The
 * temporary file is absent or present, with a content tag and a mode. A run of inject, with
 * --force or not and with references that resolve or not, goes resolve -> write temp (it is
 * partial) -> finish temp (complete and flushed) -> check the ledger and rename -> note in the
 * ledger, and can crash between any two steps: the run is gone, files stay as they are. The
 * user can create, edit or delete the target at any moment, also while a run is under way.
 *
 * "Check the ledger and rename" is one atomic step here. In the code it is a stat and then a
 * rename, and a user's write that lands between the two is replaced: that window is a
 * stated limit of the feature.
 *
 * Design rules, kept as guards: nothing is written until every reference resolved; the
 * temporary file is created with mode 0600 and a new run removes a leftover one first; the
 * rename moves only a complete, flushed temporary file; the rename replaces an existing
 * target only when the ledger's stamp equals the target's, or with --force (otherwise the run
 * refuses and removes its temporary file); the renamed file keeps the temporary file's mode;
 * and the ledger notes the stamp of the file the run wrote (taken from the temporary file
 * before the rename, which keeps size and modification time), not a fresh look at the path.
 * That last guard is a change to the design as first described: noting what the path holds
 * after the rename adopts a user's edit that lands between the rename and the note, and the
 * next unforced run then replaces that edit (see the mutation checks).
 *
 * Rules:
 *   neverPartial      the target is always absent or complete (old or new), never partial.
 *   alwaysPrivate     every file that holds secret values (the temporary file, a target inject
 *                     wrote) has mode 0600, in every state.
 *   noClobber         an unforced run never replaced a target that inject did not write or that
 *                     changed since inject wrote it.
 *   nothingOnFailure  a run whose references did not resolve wrote no temporary file and no target.
 *   crashSafe         the first three rules hold, and a run that crashed between the rename and
 *                     the ledger makes the next unforced run refuse (the safe direction). Because
 *                     crash is a step of the model and every rule is checked in every reachable
 *                     state, the rules hold after a crash at any step and any number of re-runs.
 *
 * Left out: the template's syntax, the folder's own permissions, symbolic and hard links at
 * the target, several inject runs at once, and power loss (a crash here is the process
 * ending; the flush before the rename is what makes the same hold after power loss).
 *
 * Limits the feature has:
 *   - The window between the ledger check and the rename, above.
 *   - Stamps here are unique. The real (size, modification time) is not: an edit of the same
 *     size within one tick of the file system's clock looks unchanged, and noClobber fails.
 *     Adding the inode and the change time (ctime, which no user tool sets back) narrows that.
 *   - After a crash between the rename and the note, the file inject wrote is no longer
 *     known as its own: the next run needs --force.
 *   - A crash leaves the temporary file, mode 0600, holding secret values until the next
 *     run removes it.
 *   - A user who edits the target in place keeps its mode; one who copies it elsewhere or
 *     changes its mode is outside the model.
 *
 * Mutation checks (guard removed -> rule that failed):
 *   - the rename does not wait for the temporary file to be complete -> neverPartial, crashSafe
 *   - a new run reuses a leftover temporary file instead of removing it -> neverPartial, crashSafe
 *   - the temporary file is created with the default mode and set to 0600 after writing
 *     -> alwaysPrivate, crashSafe
 *   - the rename keeps the old target's mode -> alwaysPrivate, crashSafe
 *   - the check asks only whether the ledger has an entry, not whether the stamp matches
 *     -> noClobber, crashSafe
 *   - the check ignores the ledger -> noClobber, crashSafe
 *   - the temporary file is written while references resolve (streaming) -> nothingOnFailure
 *   - the ledger notes what the path holds after the rename (the design as first described)
 *     -> noClobber, crashSafe: run, resolve, write, finish, rename, user edits, note; run,
 *     resolve, write, finish, rename replaces the user's edit
 */
module inject {
  pure val PRIVATE = 600
  pure val DEFAULT = 644
  /** Stamps are 1, 2, ...; a write needs one below this, which keeps the model finite. */
  pure val MAX_STAMP = 6

  type File = { present: bool, content: str, mode: int, stamp: int, secrets: bool }
  type Temp = { present: bool, content: str, mode: int }
  pure val NO_FILE: File = { present: false, content: "old", mode: DEFAULT, stamp: 0, secrets: false }
  pure val NO_TEMP: Temp = { present: false, content: "partial", mode: PRIVATE }

  var target: File
  /** The stamp inject noted for the target, or 0. */
  var ledger: int
  var temp: Temp
  var nextStamp: int
  /** The run: "idle", "resolving", "resolved", "writing", "written", "renamed", "failed" or "refused". */
  var phase: str
  var force: bool
  var refsResolve: bool
  /** The stamp of the file this run renamed into place. */
  var wrote: int
  // Ghosts.
  /** The target's content was put there by inject's rename, and nobody wrote it since. */
  var gByInject: bool
  /** An unforced run replaced a target inject did not write or that changed since. */
  var gClobbered: bool
  /** This run's references did not resolve. */
  var gRunFailed: bool
  /** This run wrote a temporary file or the target. */
  var gRunWrote: bool
  /** The target was renamed by a run that crashed before noting it, and nobody wrote it since. */
  var gLostNote: bool
  /** An unforced run replaced such a target. */
  var gReplacedLostNote: bool

  // ---- Rules ----
  val neverPartial = target.present implies (target.content == "old" or target.content == "new")
  val alwaysPrivate = (temp.present implies temp.mode == PRIVATE)
    and ((target.present and target.secrets) implies target.mode == PRIVATE)
  val noClobber = not(gClobbered)
  val nothingOnFailure = gRunFailed implies not(gRunWrote)
  val crashSafe = neverPartial and alwaysPrivate and noClobber and not(gReplacedLostNote)
  val allRules = neverPartial and alwaysPrivate and noClobber and nothingOnFailure and crashSafe

  action init = {
    nondet startsWithFile = Set(true, false).oneOf()
    initWith(startsWithFile)
  }

  /** The target is absent, or a file the user wrote. */
  action initWith(startsWithFile: bool): bool = all {
    target' = if (startsWithFile) { present: true, content: "old", mode: DEFAULT, stamp: 1, secrets: false } else NO_FILE,
    ledger' = 0,
    temp' = NO_TEMP,
    nextStamp' = 2,
    phase' = "idle",
    force' = false,
    refsResolve' = true,
    wrote' = 0,
    gByInject' = false,
    gClobbered' = false,
    gRunFailed' = false,
    gRunWrote' = false,
    gLostNote' = false,
    gReplacedLostNote' = false,
  }

  action keepRun = all { phase' = phase, force' = force, refsResolve' = refsResolve, wrote' = wrote }
  action keepGhosts = all {
    gByInject' = gByInject, gClobbered' = gClobbered, gRunFailed' = gRunFailed, gRunWrote' = gRunWrote,
    gLostNote' = gLostNote, gReplacedLostNote' = gReplacedLostNote,
  }

  // ---- A run of inject ----

  action startRun(withForce: bool, resolves: bool): bool = all {
    phase == "idle",
    phase' = "resolving",
    force' = withForce,
    refsResolve' = resolves,
    wrote' = 0,
    gRunFailed' = false,
    gRunWrote' = false,
    target' = target, ledger' = ledger, temp' = temp, nextStamp' = nextStamp,
    gByInject' = gByInject, gClobbered' = gClobbered, gLostNote' = gLostNote, gReplacedLostNote' = gReplacedLostNote,
  }

  /** Every reference resolves, or the run fails before it writes anything. */
  action resolve = all {
    phase == "resolving",
    phase' = if (refsResolve) "resolved" else "failed",
    gRunFailed' = not(refsResolve),
    force' = force, refsResolve' = refsResolve, wrote' = wrote,
    target' = target, ledger' = ledger, temp' = temp, nextStamp' = nextStamp,
    gByInject' = gByInject, gClobbered' = gClobbered, gRunWrote' = gRunWrote, gLostNote' = gLostNote,
    gReplacedLostNote' = gReplacedLostNote,
  }

  /** Remove any leftover temporary file, and create this run's, private from the start. */
  action writeTemp = all {
    phase == "resolved",
    temp' = { present: true, content: "partial", mode: PRIVATE },
    phase' = "writing",
    gRunWrote' = true,
    force' = force, refsResolve' = refsResolve, wrote' = wrote,
    target' = target, ledger' = ledger, nextStamp' = nextStamp,
    gByInject' = gByInject, gClobbered' = gClobbered, gRunFailed' = gRunFailed, gLostNote' = gLostNote,
    gReplacedLostNote' = gReplacedLostNote,
  }

  /** The last byte is written and flushed. */
  action finishTemp = all {
    phase == "writing",
    temp' = { ...temp, content: "new" },
    phase' = "written",
    force' = force, refsResolve' = refsResolve, wrote' = wrote,
    target' = target, ledger' = ledger, nextStamp' = nextStamp, keepGhosts,
  }

  /** Whether this run may replace what is at the target now. */
  def mayReplace = not(target.present) or force or ledger == target.stamp

  /**
   * Check the ledger and rename, as one step; or refuse and remove the temporary file. Only
   * the temporary file this run finished and flushed is renamed: the code cannot look at a
   * file and tell whether it is complete, so the guard is the run's own phase.
   */
  action renameOver = all {
    phase == "written",
    temp.present,
    nextStamp < MAX_STAMP,
    if (mayReplace) all {
      target' = { present: true, content: temp.content, mode: temp.mode, stamp: nextStamp, secrets: true },
      nextStamp' = nextStamp + 1,
      wrote' = nextStamp,
      temp' = NO_TEMP,
      phase' = "renamed",
      gByInject' = true,
      gClobbered' = (gClobbered or (target.present and not(force) and not(gByInject))),
      gReplacedLostNote' = (gReplacedLostNote or (target.present and not(force) and gLostNote)),
      gLostNote' = false,
    } else all {
      target' = target, nextStamp' = nextStamp, wrote' = wrote,
      temp' = NO_TEMP,
      phase' = "refused",
      gByInject' = gByInject, gClobbered' = gClobbered, gReplacedLostNote' = gReplacedLostNote, gLostNote' = gLostNote,
    },
    ledger' = ledger, force' = force, refsResolve' = refsResolve, gRunFailed' = gRunFailed, gRunWrote' = gRunWrote,
  }

  /** Note in the ledger the stamp of the file this run wrote. */
  action note = all {
    phase == "renamed",
    ledger' = wrote,
    phase' = "idle",
    force' = force, refsResolve' = refsResolve, wrote' = wrote,
    target' = target, temp' = temp, nextStamp' = nextStamp, keepGhosts,
  }

  /** A failed or refused run ends. */
  action finish = all {
    phase == "failed" or phase == "refused",
    phase' = "idle",
    force' = force, refsResolve' = refsResolve, wrote' = wrote,
    target' = target, ledger' = ledger, temp' = temp, nextStamp' = nextStamp, keepGhosts,
  }

  /** The run's process ends between two steps; the files stay as they are. */
  action crash = all {
    phase != "idle",
    phase' = "idle",
    gLostNote' = (gLostNote or phase == "renamed"),
    force' = force, refsResolve' = refsResolve, wrote' = wrote,
    target' = target, ledger' = ledger, temp' = temp, nextStamp' = nextStamp,
    gByInject' = gByInject, gClobbered' = gClobbered, gRunFailed' = gRunFailed, gRunWrote' = gRunWrote,
    gReplacedLostNote' = gReplacedLostNote,
  }

  // ---- The user, at any moment ----

  action userCreate = all {
    not(target.present),
    nextStamp < MAX_STAMP,
    target' = { present: true, content: "old", mode: DEFAULT, stamp: nextStamp, secrets: false },
    nextStamp' = nextStamp + 1,
    gByInject' = false,
    gLostNote' = false,
    ledger' = ledger, temp' = temp, keepRun,
    gClobbered' = gClobbered, gRunFailed' = gRunFailed, gRunWrote' = gRunWrote, gReplacedLostNote' = gReplacedLostNote,
  }

  /** An edit in place: complete content of the user's, same mode, the secrets it held stay. */
  action userEdit = all {
    target.present,
    nextStamp < MAX_STAMP,
    target' = { ...target, content: "old", stamp: nextStamp },
    nextStamp' = nextStamp + 1,
    gByInject' = false,
    gLostNote' = false,
    ledger' = ledger, temp' = temp, keepRun,
    gClobbered' = gClobbered, gRunFailed' = gRunFailed, gRunWrote' = gRunWrote, gReplacedLostNote' = gReplacedLostNote,
  }

  action userDelete = all {
    target.present,
    target' = NO_FILE,
    gByInject' = false,
    gLostNote' = false,
    ledger' = ledger, temp' = temp, nextStamp' = nextStamp, keepRun,
    gClobbered' = gClobbered, gRunFailed' = gRunFailed, gRunWrote' = gRunWrote, gReplacedLostNote' = gReplacedLostNote,
  }

  action step = {
    nondet withForce = Set(true, false).oneOf()
    nondet resolves = Set(true, false).oneOf()
    any {
      startRun(withForce, resolves), resolve, writeTemp, finishTemp, renameOver, note, finish, crash,
      userCreate, userEdit, userDelete,
    }
  }

  // ---- Scenarios ----

  action fullRun(withForce: bool): bool =
    startRun(withForce, true).then(resolve).then(writeTemp).then(finishTemp).then(renameOver)

  run firstInjectCreatesTest =
    initWith(false)
      .then(fullRun(false))
      .then(note)
      .expect(target.present and target.content == "new" and target.mode == PRIVATE
        and ledger == target.stamp and not(temp.present) and allRules)

  run secondInjectReplacesItsOwnTest =
    initWith(false)
      .then(fullRun(false)).then(note)
      .then(fullRun(false))
      .expect(phase == "renamed" and target.stamp == 3 and allRules)
      .then(note)
      .expect(ledger == 3 and allRules)

  run userEditRefusedTest =
    initWith(false)
      .then(fullRun(false)).then(note)
      .then(userEdit)
      .then(fullRun(false))
      .expect(phase == "refused" and target.content == "old" and target.stamp == 3
        and not(temp.present) and allRules)

  run foreignFileRefusedTest =
    initWith(true)
      .then(fullRun(false))
      .expect(phase == "refused" and target.stamp == 1 and target.mode == DEFAULT and allRules)

  run forceReplacesTest =
    initWith(true)
      .then(fullRun(true))
      .expect(phase == "renamed" and target.content == "new" and target.mode == PRIVATE and allRules)
      .then(note)
      .then(userEdit)
      .then(fullRun(true))
      .expect(phase == "renamed" and target.content == "new" and allRules)

  run missingReferenceWritesNothingTest =
    initWith(false)
      .then(startRun(false, false))
      .then(resolve)
      .expect(phase == "failed" and not(temp.present) and not(target.present) and allRules)
      .then(finish)
      .expect(phase == "idle" and allRules)

  run crashAfterTempLeavesTargetTest =
    initWith(true)
      .then(startRun(true, true)).then(resolve).then(writeTemp)
      .then(crash)
      .expect(target.content == "old" and target.stamp == 1 and temp.present
        and temp.mode == PRIVATE and allRules)
      // The next run removes the leftover and starts its own.
      .then(fullRun(true))
      .expect(target.content == "new" and not(temp.present) and allRules)

  run crashBeforeNoteRefusesTest =
    initWith(false)
      .then(fullRun(false)).then(note)
      .then(fullRun(false))
      .then(crash)
      .expect(gLostNote and ledger == 2 and target.stamp == 3 and allRules)
      .then(fullRun(false))
      .expect(phase == "refused" and target.stamp == 3 and allRules)

  run editBetweenRenameAndNoteTest =
    initWith(false)
      .then(fullRun(false))
      .then(userEdit)
      .then(note)
      .expect(ledger == 2 and target.stamp == 3 and allRules)
      .then(fullRun(false))
      .expect(phase == "refused" and target.content == "old" and allRules)
}
