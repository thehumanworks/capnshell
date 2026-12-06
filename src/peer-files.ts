import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkConfigDirectory, checkPrivateDirectory, configDirectory, isPrivateFile, makePrivateDirectory } from "./config.js";
import { retriesRenames } from "./files.js";

// One private file per paired device, named by this user's alias for it. peers.ts reads
// and writes the JSON records; this module only handles the files. Meshes (mesh.ts) keep
// their state the same way, in a directory of their own.
export const peerNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const namePattern = peerNamePattern;

/**
 * Open without waiting, so that a FIFO saved where a record belongs is refused rather than waited
 * on. Windows has no such files there, and no such flag: Node leaves it out of fs.constants there.
 */
const NO_WAIT = process.platform === "win32" ? 0 : constants.O_NONBLOCK ?? 0;

/**
 * Make a rename in a directory last through a crash or power loss: on POSIX the name is the
 * directory's to keep, so the directory is synced too. Windows cannot open a directory for that,
 * and NTFS logs the rename itself. The rename has taken effect by then, so a directory that cannot
 * be synced, as on some network file systems, leaves the save made rather than reported as failed.
 */
export function syncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = openSync(directory, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* Made, if less certain to survive a power loss. */ }
}

/**
 * Rename `from` over `to`, as replaceFile (files.ts) does but synchronously: on Windows, where a
 * virus scanner or indexer briefly holds a file just written, and under WSL (retriesRenames), a
 * rename refused as busy or denied is tried a few more times over about a second and a half.
 */
export function renameRetrying(from: string, to: string, { windows = retriesRenames(), move = renameSync } = {}): void {
  for (let wait = 50; ; wait *= 2) {
    try { return move(from, to); }
    catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (!windows || wait > 800 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      // A synchronous write waits where it is.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/**
 * Write `content` to `target` whole or not at all: to a private temporary file beside it, whose
 * name starts with a dot, which is synced and then renamed over `target` (renameRetrying), so a
 * crash leaves either version whole. On Windows the file has its directory's ACL, as the
 * daemon's state does.
 */
export function writeAtomically(target: string, content: string): void {
  const directory = path.dirname(target);
  const temporary = path.join(directory, `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameRetrying(temporary, target);
    syncDirectory(directory);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * A private regular file's contents, opened without following a link or waiting (NO_WAIT);
 * undefined when there is none. `what` names it in the error for a file that is not private, or
 * holds more than `most` bytes, which is refused before it is read.
 */
export function readPrivateFile(target: string, what: string, most?: number): string | undefined {
  let fd: number;
  try { fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | NO_WAIT); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!isPrivateFile(stats)) throw new Error(`${what} must be a private file owned by your user: ${target}`);
    if (most !== undefined && stats.size > most) throw new Error(`${what} holds ${stats.size} bytes, more than the ${most} cns writes there at most: ${target}`);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** A private directory under the configuration directory, holding one private file per name. */
function privateFiles(directory: () => string, what: string) {
  /** The configuration directory and this one are private and on a trusted path. */
  const checkDirectories = () => { checkConfigDirectory(); checkPrivateDirectory(directory()); };
  /** The file for a name, after validating the name. */
  const file = (name: string) => {
    if (!namePattern.test(name)) throw new Error(`A ${what} name must contain 1-64 letters, numbers, underscores or hyphens and start with a letter or number.`);
    return path.join(directory(), name);
  };
  /** Create the directory if needed, with the default configuration directory. */
  const prepare = () => {
    checkConfigDirectory(true); // A custom configuration directory must already exist.
    makePrivateDirectory(directory());
    checkDirectories();
  };
  /** A file's contents, which must be a private regular file; undefined when there is none. Opened without waiting (NO_WAIT). */
  const read = (name: string): string | undefined => {
    const target = file(name);
    try { checkDirectories(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return readPrivateFile(target, `A saved ${what}`);
  };
  /**
   * A file's contents without the private-file check, through a link too: a regular file of at
   * most 64 KiB, else undefined. Only for what narrows access, such as keeping a device out.
   */
  const readLoosely = (name: string): string | undefined => {
    let fd: number;
    try { checkDirectories(); fd = openSync(file(name), constants.O_RDONLY | NO_WAIT); } catch { return undefined; }
    try {
      const stats = fstatSync(fd);
      return stats.isFile() && stats.size <= 65536 ? readFileSync(fd, "utf8") : undefined;
    } catch { return undefined; } finally { closeSync(fd); }
  };
  return {
    checkDirectories, file, prepare, read, readLoosely,
    /** Create a private file that must not exist yet. */
    create(name: string, content: string): void {
      const target = file(name);
      prepare();
      const fd = openSync(target, "wx", 0o600);
      try { writeFileSync(fd, content); } finally { closeSync(fd); }
    },
    /**
     * Replace a file's contents. The new contents go to a private temporary file that is
     * then renamed over the old one, so a crash leaves either version whole. The temporary
     * name starts with a dot, which `names` never lists.
     */
    rewrite(name: string, content: string): void {
      const target = file(name);
      if (read(name) === undefined) throw new Error(`Unknown ${what}: ${name}`);
      writeAtomically(target, content);
    },
    /** Whether any file, valid or not, is saved under this name. */
    exists(name: string): boolean {
      const target = file(name);
      try { checkDirectories(); lstatSync(target); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    },
    /**
     * Every saved name, sorted; [] when nothing has been saved yet. Files whose names
     * cannot be names, such as .DS_Store or a temporary file, are left out.
     */
    names(): string[] {
      const saved = directory(); // Fail closed on unsupported platforms even when config is absent.
      try { checkDirectories(); return readdirSync(saved).filter((name) => namePattern.test(name)).sort(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    },
    /** Remove a saved file. */
    remove(name: string): void { const target = file(name); checkDirectories(); unlinkSync(target); },
  };
}

/** The directory of saved peers, one file per name. */
export function peersDirectory(): string {
  return path.join(configDirectory(), "peers");
}
const peers = privateFiles(peersDirectory, "peer");
/** The configuration and peers directories are private and on a trusted path. */
export const checkPeerDirectories: () => void = peers.checkDirectories;
/** The file for a saved peer name, after validating the name. */
export const peerFile: (name: string) => string = peers.file;
/** Create the peers directory if needed, with the default configuration directory. */
export const preparePeersDirectory: () => void = peers.prepare;
/** Create a private peer file that must not exist yet. */
export const createPeerFile: (name: string, content: string) => void = peers.create;
/** Replace a saved peer file's contents, whole or not at all. */
export const rewritePeerFile: (name: string, content: string) => void = peers.rewrite;
/** Whether any file, valid or not, is saved under this name. */
export const peerFileExists: (name: string) => boolean = peers.exists;
/** Read a saved peer's file, which must be a private regular file; undefined when there is none. */
export const readPeerFile: (name: string) => string | undefined = peers.read;
/** Read a saved peer's file even when it is not private or is a link, for keeping its device out only; undefined when there is none to read. */
export const readPeerFileLoosely: (name: string) => string | undefined = peers.readLoosely;
/** The names of every saved peer, sorted; [] when nothing has been saved yet. */
export const peerNames: () => string[] = peers.names;
/** Remove a saved peer's file. */
export const removePeerFile: (name: string) => void = peers.remove;

/** The meshes this device has made or joined, one file per mesh name (mesh.ts). */
export const meshFiles = privateFiles(() => path.join(configDirectory(), "meshes"), "mesh");
/** The last member list version of each mesh this device ran and deleted, one file per mesh name (mesh.ts). */
export const endedMeshFiles = privateFiles(() => path.join(configDirectory(), "meshes-ended"), "mesh");
/** The join token of each mesh this device runs that has one, one file per mesh name, holding the token's private key (mesh.ts). */
export const joinTokenFiles = privateFiles(() => path.join(configDirectory(), "mesh-tokens"), "mesh");
/** The mesh secrets this device keeps, one file per secret, named by its id (secrets.ts). */
export const secretFiles = privateFiles(() => path.join(configDirectory(), "secrets"), "secret");
/** Copies of secrets that arrived sealed to this device's secrets key while it was locked, waiting for the next unlock (secrets-at-rest.ts). */
export const secretInboxFiles = privateFiles(() => path.join(configDirectory(), "secrets-inbox"), "waiting secret");
/** Which secrets key each member of a mesh announced and its admin endorsed, one file per mesh name (secrets-trust.ts). */
export const trustFiles = privateFiles(() => path.join(configDirectory(), "secrets-trust"), "mesh");
/** The devices removed here, which no mesh gives a record, one file per fingerprint (peers.ts). */
export const revokedFiles = privateFiles(() => path.join(configDirectory(), "revoked"), "revoked device");
/** The commands queued for paired devices, one file per command, named by its id (queue.ts). */
export const queueFiles = privateFiles(() => path.join(configDirectory(), "queue"), "queued command");
/** What cns secret inject wrote at each target, one file per target, named by a hash of the target's path (inject-file.ts). */
export const injectNotes = privateFiles(() => path.join(configDirectory(), "inject"), "inject note");
/** This device's own settings that its daemon reads, one file each in the configuration directory itself, such as auto-upgrade (auto-upgrade.ts). */
export const settingFiles = privateFiles(configDirectory, "setting");

export function validatePeerUrl(value: string): string {
  const parsed = new URL(value);
  if (!['ws:', 'wss:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    throw new Error("Use a ws:// or wss:// URL without credentials or a fragment.");
  }
  return parsed.href;
}
