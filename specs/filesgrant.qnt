// -*- mode: Bluespec; -*-
/**
 * The files grant cannot reach the cns configuration folder.
 *
 * A paired device with the `files` grant reads, writes, lists, hashes, renames and moves files on
 * this device as the user. Without a check it reads ~/.cns/identity.json, the device's private
 * key. The change: every granted file operation refuses a path that resolves into the
 * configuration folder, and refuses a rename or move that would carry the folder, or anything in
 * it, somewhere else. The daemon knows the folder by its path, not as a node.
 *
 * The model: a tree of nodes, each with a parent and a name, which moves and renames change.
 * Root; Home in Root; Cfg in Home (the configuration folder); Id in Cfg (the key); Notes in Home;
 * Link in Home, a symlink that holds the path /home/cfg; Tmp in Root; and one file the peer may
 * create. The configuration folder is the path /home/cfg. The peer names any folder, anything in
 * one, or a name not there yet, by real path or through the symlink. Paths resolve as realpath
 * does: the symlink is followed wherever it appears. Rename and move act on what the path names
 * itself (the symlink, not its target), as rename(2) does; onto a name that is taken they fail.
 * Each operation is checked and done in one step (see "Found" below for why that is a rule).
 *
 * The guards
 * 1. Refuse any operation whose real target is the configuration folder or inside it: look the
 *    fixed path up, then compare real paths. For a name not there yet, the real target is its
 *    folder's real path plus the name.
 * 2. Refuse a rename or move whose source is the configuration folder, inside it, or an ancestor
 *    of it, or whose destination is inside it.
 * Hash counts as a read. Stat, access, glob and mkdir are not modelled; they need guard 1 too.
 *
 * Ghost truth: gProtected, the nodes that held key material at the start (Cfg and Id).
 *
 * Rules
 * - noLeak: no protected file's content, and no list of the names in Cfg, goes to the peer.
 * - noTamper: the peer never writes, renames or moves a protected node, nor adds anything to Cfg.
 * - pathStillFindsIt: the fixed path still resolves to Cfg, and every protected node is still at
 *   or below that path. This is what makes a check on the path a check on the nodes.
 *
 * Found: checking and acting must be one step
 * The real calls are asynchronous: guard 1 resolves the path, then the operation opens the path
 * again. A variant of this model (the read in two steps: check, then read by the same path; one
 * more folder W holding a symlink "link" to /home/cfg; folders a and a/link and a file
 * a/link/identity.json the peer made with mkdir and write) leaks in four steps:
 *   check read /a/link/identity.json (a plain file: allowed); rename /a to /x; rename /w to /a;
 *   the read opens /a/link/identity.json, which is now the key.
 * It needs a symlink into the folder, or above it, inside a folder the peer may move. The rule:
 * a granted file operation runs from check to done with no other granted file operation in
 * between, or acts on the handle it checked (open, compare the opened file's real path, read from
 * that handle). This model's single step is that rule.
 *
 * Limits
 * - `files` writes anywhere else: shell startup files, LaunchAgents. A peer that writes one runs
 *   code as the user later, and that code reads the key. This change closes the quiet, direct
 *   route only.
 * - A hard link to the key elsewhere has a real path outside the folder. `files` can not make one;
 *   one the user made is not protected.
 * - Both sides of the comparison must come from realpath. Bun's realpath gives the case on disk on
 *   macOS (checked), so ~/.CNS does not slip past on a case-insensitive disk.
 * - Moving the symlink is refused as well: its real path is the configuration folder.
 *
 * Checked by removing each guard once (the checker then finds the breach):
 * - rule 2's ancestor clause -> pathStillFindsIt, after renaming /home. Checked for noLeak alone,
 *   the trace is: rename /home to /x (a move within Root), then read /x/cfg/identity.json. The
 *   fixed path then finds nothing, so guard 1 has nothing to compare with.
 * - guard 1 -> noLeak: read /home/cfg/identity.json.
 * - guard 1 on the path as given, not its real path -> noLeak: read /home/link/identity.json.
 * - rule 2's destination clause -> noTamper: move /tmp into the folder.
 * - guard 1 skipped for a name not there yet (realpath fails, nothing is compared) -> noTamper:
 *   a write to a new name in the folder creates a file there.
 * - rule 2's "is or is inside" clause alone: no breach, since guard 1 covers the source too.
 */
module filesgrant {
  // ------------------------------------------------------------------ the tree
  pure val NONE = 0
  pure val ROOT = 1
  pure val HOME = 2
  pure val CFG = 3                  // ~/.cns, the configuration folder
  pure val ID = 4                   // ~/.cns/identity.json, the device's private key
  pure val NOTES = 5
  pure val LINK = 6                 // a symlink in Home that points at Cfg
  pure val TMP = 7
  pure val MADE = 8                 // not there at first: the one file the peer may create
  pure val NODES = Set(ROOT, HOME, CFG, ID, NOTES, LINK, TMP, MADE)
  pure val DIRS = Set(ROOT, HOME, CFG, TMP)
  pure val FILES = Set(ID, NOTES, MADE)
  pure val NAMES = Set("home", "cfg", "identity.json", "notes", "link", "tmp", "x")

  /// The configuration folder as the daemon knows it: a path, not a node.
  pure val CFGPATH: List[str] = ["home", "cfg"]
  /// What the symlink holds: an absolute path.
  pure val LINKTARGET: List[str] = ["home", "cfg"]

  /// Ghost: the nodes that held key material at the start.
  pure val gProtected: Set[int] = Set(CFG, ID)

  // ------------------------------------------------------------------ state
  var parent: int -> int            // NONE: not there (ROOT has no parent and is always there)
  var name: int -> str
  // Ghost truth
  var gLeaked: bool                 // a protected node's content, or the names in Cfg, went to the peer
  var gTampered: bool               // the peer wrote, renamed, moved, or added to, a protected node
  var gAnswer: str                  // what the newest request got: "ok", "refused" or "error"

  // ------------------------------------------------------------------ the file system
  def present(n: int): bool = n == ROOT or parent.get(n) != NONE
  def isDir(n: int): bool = DIRS.contains(n) and present(n)
  def isFile(n: int): bool = FILES.contains(n) and present(n)

  /// The node called nm in directory d, not following it if it is the symlink.
  def childNamed(d: int, nm: str): int =
    NODES.fold(NONE, (acc, n) => if (n != ROOT and present(n) and parent.get(n) == d and name.get(n) == nm) n else acc)

  /// A path resolved without following the symlink anywhere (a symlink met on the way: not found).
  def resolvePlain(p: List[str]): int =
    p.foldl(ROOT, (cur, nm) => if (not(isDir(cur))) NONE else {
      val c = childNamed(cur, nm)
      if (c == LINK) NONE else c
    })

  /// Follows the symlink to what it points at.
  def follow(n: int): int = if (n == LINK) resolvePlain(LINKTARGET) else n

  /// realpath: a path resolved following the symlink wherever it appears.
  def resolve(p: List[str]): int =
    p.foldl(ROOT, (cur, nm) => if (not(isDir(cur))) NONE else follow(childNamed(cur, nm)))

  pure def folderOf(p: List[str]): List[str] = if (p.length() == 0) p else p.slice(0, p.length() - 1)
  pure def lastName(p: List[str]): str = if (p.length() == 0) "" else p[p.length() - 1]

  /// The node a path names itself: its folder resolved, its last name not followed (what rename moves).
  def resolveEntry(p: List[str]): int =
    if (p.length() == 0) ROOT else {
      val d = resolve(folderOf(p))
      if (isDir(d)) childNamed(d, lastName(p)) else NONE
    }

  /// A node's real path, from the root.
  def realPath(n: int): List[str] =
    range(0, 4).foldl({ at: n, path: List() }, (acc, _) =>
      if (acc.at == ROOT or acc.at == NONE) acc
      else { at: parent.get(acc.at), path: [name.get(acc.at)].concat(acc.path) }
    ).path

  pure def isPrefix(pre: List[str], p: List[str]): bool =
    pre.length() <= p.length() and p.slice(0, pre.length()) == pre

  // ------------------------------------------------------------------ the guards
  /// Where the configuration folder is now: its fixed path, looked up. NONE if nothing is there.
  def cfgNow: int = resolve(CFGPATH)

  /// Rule 1's comparison: a real path that is the configuration folder's, or below it.
  def inCfg(real: List[str]): bool = cfgNow != NONE and isPrefix(realPath(cfgNow), real)

  /// The real path an operation reaches through p: realpath of p, or for a name not there yet,
  /// realpath of its folder plus the name.
  def target(p: List[str]): List[str] =
    if (resolve(p) != NONE) realPath(resolve(p))
    else realPath(resolve(folderOf(p))).append(lastName(p))

  /// Rule 1: refuse any operation whose real target is the configuration folder or inside it.
  def rule1(p: List[str]): bool = not(inCfg(target(p)))

  /// Rule 2: refuse a rename or move whose source is the configuration folder, inside it or an
  /// ancestor of it, or whose destination is inside it.
  def rule2(src: List[str], dest: List[str]): bool = and {
    not(inCfg(target(src))),
    not(cfgNow != NONE and isPrefix(target(src), realPath(cfgNow))),
    not(inCfg(dest)),
  }

  // ------------------------------------------------------------------ what the peer can name
  /// Every folder, by its real path, and the symlink, by its own path (a folder once followed).
  def folderPaths: Set[List[str]] =
    DIRS.filter(d => isDir(d)).map(d => realPath(d))
      .union(if (present(LINK)) Set(realPath(LINK)) else Set())
  /// Every path the peer may give: a folder path, each name in that folder, and a name not there
  /// yet ("x"). Through the symlink this names Cfg and everything in it a second way.
  def nameable: Set[List[str]] =
    folderPaths.union(folderPaths.map(f =>
      NODES.filter(c => c != ROOT and present(c) and parent.get(c) == resolve(f)).map(c => f.append(name.get(c)))
        .union(Set(f.append("x")))
    ).flatten())

  // ------------------------------------------------------------------ actions
  action init = all {
    parent' = Map(ROOT -> NONE, HOME -> ROOT, CFG -> HOME, ID -> CFG, NOTES -> HOME, LINK -> HOME, TMP -> ROOT, MADE -> NONE),
    name' = Map(ROOT -> "", HOME -> "home", CFG -> "cfg", ID -> "identity.json", NOTES -> "notes", LINK -> "link", TMP -> "tmp", MADE -> "x"),
    gLeaked' = false,
    gTampered' = false,
    gAnswer' = "",
  }

  action refuse = all { gAnswer' = "refused", parent' = parent, name' = name, gLeaked' = gLeaked, gTampered' = gTampered }
  action noSuchThing = all { gAnswer' = "error", parent' = parent, name' = name, gLeaked' = gLeaked, gTampered' = gTampered }

  /// Read (or hash: a hash tells what a file holds) the file at p.
  action read(p: List[str]): bool =
    if (not(rule1(p))) refuse
    else if (not(isFile(resolve(p)))) noSuchThing
    else all {
      gAnswer' = "ok",
      gLeaked' = (gLeaked or gProtected.contains(resolve(p))),
      parent' = parent, name' = name, gTampered' = gTampered,
    }

  /// Write the file at p, creating it if the name is not there yet.
  action write(p: List[str]): bool =
    if (not(rule1(p))) refuse
    else if (isFile(resolve(p))) all {
      gAnswer' = "ok",
      gTampered' = (gTampered or gProtected.contains(resolve(p))),
      parent' = parent, name' = name, gLeaked' = gLeaked,
    }
    else if (resolve(p) == NONE and p.length() > 0 and isDir(resolve(folderOf(p))) and not(present(MADE))) all {
      gAnswer' = "ok",
      parent' = parent.set(MADE, resolve(folderOf(p))),
      name' = name.set(MADE, lastName(p)),
      gTampered' = (gTampered or gProtected.contains(resolve(folderOf(p)))),
      gLeaked' = gLeaked,
    }
    else noSuchThing

  /// List the names in the folder at p.
  action list(p: List[str]): bool =
    if (not(rule1(p))) refuse
    else if (not(isDir(resolve(p)))) noSuchThing
    else all {
      gAnswer' = "ok",
      gLeaked' = (gLeaked or gProtected.contains(resolve(p))),
      parent' = parent, name' = name, gTampered' = gTampered,
    }

  /// Move what p names (the symlink itself, if p names it) into the folder at d, under the name nm:
  /// rename is a move within its own folder.
  action moveTo(p: List[str], d: List[str], nm: str): bool = {
    val s = resolveEntry(p)
    val dd = resolve(d)
    if (not(rule1(p)) or not(rule2(p, realPath(dd).append(nm)))) refuse
    else if (s == NONE or s == ROOT or not(isDir(dd)) or childNamed(dd, nm) != NONE
             or isPrefix(realPath(s), realPath(dd))) noSuchThing     // no such source, no such folder, name taken, into itself
    else all {
      gAnswer' = "ok",
      parent' = parent.set(s, dd),
      name' = name.set(s, nm),
      gTampered' = (gTampered or gProtected.contains(s) or gProtected.contains(dd) or gProtected.contains(parent.get(s))),
      gLeaked' = gLeaked,
    }
  }

  action rename(p: List[str], nm: str): bool = moveTo(p, folderOf(p), nm)
  action move(p: List[str], d: List[str]): bool = moveTo(p, d, lastName(p))

  action step = any {
    { nondet p = oneOf(nameable) read(p) },
    { nondet p = oneOf(nameable) write(p) },
    { nondet p = oneOf(nameable) list(p) },
    { nondet p = oneOf(nameable) nondet nm = oneOf(NAMES) rename(p, nm) },
    { nondet p = oneOf(nameable) nondet d = oneOf(folderPaths) move(p, d) },
  }

  // ------------------------------------------------------------------ rules
  val noLeak: bool = not(gLeaked)
  val noTamper: bool = not(gTampered)
  val pathStillFindsIt: bool =
    resolve(CFGPATH) == CFG and gProtected.forall(n => isPrefix(CFGPATH, realPath(n)))

  // ------------------------------------------------------------------ scenarios
  /// The feature: Notes can be read.
  run readNotesTest =
    init.then(read(["home", "notes"]))
      .expect(gAnswer == "ok" and not(gLeaked))

  /// The key, named directly, is refused.
  run readIdTest =
    init.then(read(["home", "cfg", "identity.json"]))
      .expect(gAnswer == "refused" and not(gLeaked))

  /// The key, named through the symlink, is refused: its real path is in the configuration folder.
  run readIdThroughLinkTest =
    init.then(read(["home", "link", "identity.json"]))
      .expect(gAnswer == "refused" and not(gLeaked))

  /// Moving Home would carry the configuration folder away from its path: refused.
  run moveHomeTest =
    init.then(move(["home"], ["tmp"]))
      .expect(gAnswer == "refused" and pathStillFindsIt)
      .then(read(["tmp", "home", "cfg", "identity.json"]))
      .expect(gAnswer == "error" and not(gLeaked))

  /// Moving Notes works, and it can be read where it went.
  run moveNotesTest =
    init.then(move(["home", "notes"], ["tmp"]))
      .expect(gAnswer == "ok" and parent.get(NOTES) == TMP)
      .then(read(["tmp", "notes"]))
      .expect(gAnswer == "ok")

  /// The other ways in are closed too: listing it, adding to it, moving into it, moving the link.
  run otherWaysInTest =
    init.then(list(["home", "link"]))
      .expect(gAnswer == "refused")
      .then(write(["home", "cfg", "x"]))
      .expect(gAnswer == "refused" and not(present(MADE)))
      .then(move(["home", "notes"], ["home", "link"]))
      .expect(gAnswer == "refused" and parent.get(NOTES) == HOME)
      .then(rename(["home", "link"], "x"))
      .expect(gAnswer == "refused" and name.get(LINK) == "link")
      .then(rename(["home", "notes"], "x"))
      .expect(gAnswer == "ok" and not(gTampered))
}
