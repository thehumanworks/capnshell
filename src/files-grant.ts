import { constants, type Dirent } from "node:fs";
import { open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { configDirectory } from "./config.js";
import { skillsDirectory } from "./skills.js";
import { ConfigFolderRefusal, moveRule, pathStyle, reachRule, sourceRule } from "./files-grant-rules.js";

/*
 * The files grant kept out of the cns configuration folder, on the disk: the paths a paired device
 * gives are resolved to real paths here, and src/files-grant-rules.ts decides on them
 * (specs/filesgrant.qnt). GrantedShell runs every granted file operation through this module.
 *
 * Checking and acting are one step. Every check, and the act that follows it, runs under one lock
 * for the whole daemon (exclusively), so that no other granted file operation moves anything in
 * between: a read, a write, a listing, a rename each runs whole under it, and each is bounded (a
 * chunk of at most 4 MiB, one folder's names, one rename). Two are not: a hash checks and opens
 * the file under the lock and reads it from that handle after, and a glob checks and reads each
 * folder under the lock, one at a time. The act uses the path the check resolved, the real path
 * of its folder and its last name, never the path as given, so that it reaches what was checked.
 */

const code = (error: unknown) => error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
const missing = (error: unknown) => code(error) === "ENOENT";
/** Links followed at most, as the systems' own limits are about. */
const MAX_LINKS = 40;

/** Where a path a paired device gave leads, found on the disk. */
export interface Reached {
  /** What to act on: the real path of its folder, and its last name as given, so that a link there is still that link. */
  entry: string;
  /** What it leads to: the real path of `entry`, or for a name not there yet, or a link to one, where it would be made. */
  target: string;
}

/** realpath of `file`, or when it is not there, the real path of the nearest folder above it that is, with the rest of the names after it. */
async function realOrMade(file: string): Promise<string> {
  const rest: string[] = [];
  for (let at = file; ; at = path.dirname(at)) {
    try { return path.join(await realpath(at), ...rest); }
    catch (error) {
      if (!missing(error) || path.dirname(at) === at) throw error;
      rest.unshift(path.basename(at));
    }
  }
}

/** What `entry`, whose folder is a real path, leads to: its real path, or where a write through it would make a file. */
async function leadsTo(entry: string): Promise<string> {
  let at = entry;
  for (let links = 0; links <= MAX_LINKS; links++) {
    try { return await realpath(at); }
    catch (error) { if (!missing(error)) throw error; }
    // Not there, or a link to something that is not: follow the link to the name it would make.
    let text: string;
    try { text = await readlink(at); }
    catch (error) {
      if (missing(error) || code(error) === "EINVAL" || code(error) === "UNKNOWN") return at;
      throw error;
    }
    // Joined, not resolved: a .. after a link in it is the link's target's, as the system takes it.
    const next = path.isAbsolute(text) ? text : `${path.dirname(at)}${path.sep}${text}`;
    try { at = path.join(await realpath(path.dirname(next)), path.basename(next)); }
    catch (error) {
      if (!missing(error)) throw error;
      // Its folder is not there either, so nothing can be made through it.
      return path.resolve(next);
    }
  }
  throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, ${entry}`), { code: "ELOOP" });
}

const endsInSeparator = (file: string) => file.endsWith("/") || (path.sep === "\\" && file.endsWith("\\"));

/**
 * Where the absolute path `file` leads. With `create`, as for mkdir -p, folders that are not there
 * yet count by their names after the nearest one that is; otherwise a missing folder fails as the
 * operation would (ENOENT).
 */
export async function reach(file: string, { create = false }: { create?: boolean } = {}): Promise<Reached> {
  const name = path.basename(file);
  // A root, and a path that ends in a separator, . or .., name what they lead to: there is no entry apart from it.
  if (file === path.parse(file).root || name === "." || name === ".." || endsInSeparator(file)) {
    const real = create ? await realOrMade(file) : await realpath(file);
    return { entry: real, target: real };
  }
  const folder = create ? await realOrMade(path.dirname(file)) : await realpath(path.dirname(file));
  const entry = path.join(folder, name);
  return { entry, target: await leadsTo(entry) };
}

/** The configuration folder's real path now: where it is, or would be made. */
export async function configFolder(): Promise<string> {
  return await realOrMade(configDirectory());
}

/** Guard 1 for `file`: where to act, unless it reaches into the configuration folder, which is refused. */
export async function confined(file: string, options: { create?: boolean } = {}): Promise<Reached> {
  const reached = await reach(file, options);
  if (reachRule(await configFolder(), [reached.entry, reached.target], pathStyle())) throw new ConfigFolderRefusal("inside", file);
  return reached;
}

/**
 * Guards 1 and 2 for a rename or move of what `source` names, the entry itself as rename(2)
 * moves it, to the name `destination`: where each is, unless the move is refused.
 */
export async function confinedMove(source: string, destination: string): Promise<{ source: Reached; destination: string }> {
  const config = await configFolder();
  const from = await reach(source);
  const early = sourceRule(config, [from.entry, from.target], pathStyle());
  if (early) throw new ConfigFolderRefusal(early, source);
  const to = path.join(await realpath(path.dirname(destination)), path.basename(destination));
  const rule = moveRule(config, [from.entry, from.target], to, pathStyle());
  if (rule) throw new ConfigFolderRefusal(rule, rule === "into" ? destination : source);
  return { source: from, destination: to };
}

let last: Promise<unknown> = Promise.resolve();
/**
 * Run `work`, a granted file operation's check and act, after every one that started before it
 * has ended, so that none moves anything between another's check and its act. The lock is this
 * process's: the daemon's, the one process that answers paired devices' file operations.
 */
export function exclusively<T>(work: () => Promise<T>): Promise<T> {
  const turn = last.then(work);
  last = turn.catch(() => {});
  return turn;
}

/** A path a device gave that the call itself takes: an absolute path, of a length files.ts accepts. Anything else is left for the call to refuse. */
const checkable = (file: unknown): file is string => typeof file === "string" && file.length > 0 && file.length <= 32768 && path.isAbsolute(file);
/** A folder above it is not there, or not a folder: the call fails on its own, with its own message. */
const notThere = (error: unknown) => missing(error) || code(error) === "ENOTDIR";

/**
 * Where a granted operation on `file` acts: the entry guard 1 allows, which throws
 * ConfigFolderRefusal otherwise. A value that is not a path, or a path whose folder is not there,
 * is left as it is for the call, which then fails as it always did.
 */
export async function grantedPath<T>(file: T, options: { create?: boolean } = {}): Promise<T | string> {
  if (!checkable(file)) return file;
  try { return (await confined(file, options)).entry; }
  catch (error) { if (notThere(error)) return file; throw error; }
}

/** Guards 1 and 2 for a rename or move between two paths a device gave; a value that is not a path is left for the call. */
export async function grantedMove<S, D>(source: S, destination: D): Promise<{ source: S | string; destination: D | string }> {
  if (!checkable(source) || !checkable(destination)) return { source, destination };
  try {
    const moved = await confinedMove(source, destination);
    return { source: moved.source.entry, destination: moved.destination };
  } catch (error) { if (notThere(error)) return { source, destination }; throw error; }
}

/**
 * Write the partial copy `file` to disk, before the rename that puts it in place waits for other
 * file operations: the rename syncs it again, which is then quick. Anything wrong, the rename finds.
 */
export async function settle(file: unknown): Promise<void> {
  try {
    const at = await exclusively(() => grantedPath(file));
    if (!checkable(at)) return;
    const handle = await open(at, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { await handle.sync(); } finally { await handle.close(); }
  } catch { /* The rename says what is wrong, if anything is. */ }
}

/**
 * Guard 1 for a skill's file, as readSkillFile finds it, or for a skill's folder, which
 * skillFiles lists with all it holds: a folder that holds the configuration folder is refused
 * too. A skill or file that is not there is left for the call, which says so.
 */
export async function confinedSkill(name: unknown, file: unknown, root = skillsDirectory()): Promise<void> {
  if (typeof name !== "string" || (file !== undefined && typeof file !== "string")) return;
  let reached: Reached;
  try { reached = await reach(path.join(root, name, ...(file ?? "").split("/").filter(Boolean))); }
  catch { return; }
  const config = await configFolder();
  const shown = file === undefined ? name : `${name}/${file}`;
  if (reachRule(config, [reached.entry, reached.target], pathStyle())) throw new ConfigFolderRefusal("inside", shown);
  if (file === undefined && sourceRule(config, [reached.target], pathStyle())) throw new ConfigFolderRefusal("holds", shown, "list");
}

/**
 * One folder of a glob a paired device asked for, as readdir gives it, read under the lock once its
 * real path is checked; the configuration folder, met on the way down, reads as empty.
 */
export function listForGlob(directory: string): Promise<Dirent[]> {
  return exclusively(async () => {
    const real = await realpath(directory);
    if (reachRule(await configFolder(), [real], pathStyle())) return [];
    return await readdir(real, { withFileTypes: true });
  });
}
