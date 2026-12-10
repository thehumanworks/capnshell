import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { access, lstat, mkdir, open, readdir, rename, stat, utimes, writeFile, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

/** Bytes one readFile call returns at most. Larger files are read in several calls. */
export const MAX_FILE_CHUNK_BYTES = 1024 * 1024;
/** Bytes one writeFile call accepts. Larger files are not written over RPC. */
export const MAX_WRITE_BYTES = 4 * 1024 * 1024;
/** Entries readdir returns at most. */
export const MAX_DIRECTORY_ENTRIES = 10_000;
/**
 * The longest name a device's listing may hold, in UTF-16 units (a string's length). No file system
 * cns runs on stores a longer one: ext4, APFS and most others hold 255 bytes of UTF-8, never more
 * units than bytes; NTFS and HFS+ 255 units; OpenZFS with its longname feature 1023 bytes. A
 * longer name is one a device made up, as one that would fill an agent's context could be.
 */
export const MAX_NAME_LENGTH = 1024;
/** Whether `name`, from a device's listing, is a name a file system could hold that long: anything else is left out. */
export const listedName = (name: unknown): name is string => typeof name === "string" && name.length <= MAX_NAME_LENGTH;
/** What listedName leaves out, for messages. */
export const NAME_RULE = `longer than ${MAX_NAME_LENGTH} characters, or not text`;
/** Paths glob returns at most. */
export const MAX_GLOB_RESULTS = 10_000;
/** Entries one glob looks at, at most: many times a large project, so that only a search of most of a disk ends early. */
export const MAX_GLOB_ENTRIES = 1_000_000;

// RPC callers are not necessarily TypeScript: validate at the trust boundary.
const pathSchema = z.string().min(1).max(32768)
  .refine((value) => path.isAbsolute(value), "path must be an absolute path on the executing peer.");
const readOptionsSchema = z.strictObject({
  offset: z.int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  length: z.int().min(1).max(MAX_FILE_CHUNK_BYTES).default(MAX_FILE_CHUNK_BYTES),
});
const writeAtOptionsSchema = z.strictObject({
  offset: z.int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  /** Empty the file before writing, as the first part of a new copy does. */
  truncate: z.boolean().default(false),
  /** Permission bits for a file this call creates, less the umask; an existing file keeps its own. */
  mode: z.int().min(0).max(0o777).optional(),
  /**
   * The file is a partial copy (cns cp): never written through a link, and only a regular file with
   * no other name that this call creates or that is this user's (openRegular), which renameFile then
   * puts in place.
   */
  part: z.boolean().default(false),
});
const lengthSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional();
const renameOptionsSchema = z.strictObject({
  /** Refuse unless the partial copy holds exactly this many bytes once it is on disk. */
  size: z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  /** When nothing is at `to` yet: the permission bits the copy may keep, its source's. */
  mode: z.int().min(0).max(0o777).optional(),
});
const moveOptionsSchema = z.strictObject({
  /** Replace a regular file this user may write at `to`; never a folder. */
  overwrite: z.boolean().default(false),
});
/** A path below a root, its parts separated by `/`. */
const relativeSchema = z.string().min(1).max(32768);
const accessOptionsSchema = z.strictObject({ write: z.boolean().default(false) });
const globOptionsSchema = z.strictObject({
  /** Glob patterns, relative to cwd, whose matches are left out. */
  ignore: z.array(z.string().min(1).max(1024)).max(64).default([]),
  limit: z.int().min(1).max(MAX_GLOB_RESULTS).default(MAX_GLOB_RESULTS),
  /** Include matching directories too, with a trailing slash. */
  directories: z.boolean().default(false),
});
const globPatternSchema = z.string().min(1).max(1024);
const dataSchema = z.instanceof(Uint8Array, { message: "data must be a Uint8Array." })
  .refine((data) => data.byteLength <= MAX_WRITE_BYTES, `writeFile accepts at most ${MAX_WRITE_BYTES} bytes.`);

export type ReadFileOptions = z.input<typeof readOptionsSchema>;
export type WriteAtOptions = z.input<typeof writeAtOptionsSchema>;
export type RenameOptions = z.input<typeof renameOptionsSchema>;
export type MoveOptions = z.input<typeof moveOptionsSchema>;
/** A hash of the start of a file, or all of it. */
export interface FileHash {
  /** SHA-256, as lowercase hex. */
  sha256: string;
  /** How many bytes it covers: fewer than asked for when the file is shorter. */
  bytes: number;
}
/** How long one hashFile call may take. */
export const HASH_TIME_LIMIT_MS = 10 * 60 * 1000;
export type AccessOptions = z.input<typeof accessOptionsSchema>;
export type GlobOptions = z.input<typeof globOptionsSchema>;
export type FileKind = "file" | "directory" | "symlink" | "other";
export interface FileStat {
  /** The kind of the path's target; `symlink` only for a dangling link. */
  kind: FileKind;
  /** The path itself is a symbolic link. */
  symlink: boolean;
  size: number;
  mtimeMs: number;
  /** Permission bits. */
  mode: number;
}
export interface DirectoryEntry { name: string; kind: FileKind }
export interface FileChunk {
  data: Uint8Array;
  /** The file's size when the chunk was read. */
  size: number;
  /** The chunk ends at the end of the file. */
  eof: boolean;
}

function kindOf(stats: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileKind {
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  if (stats.isSymbolicLink()) return "symlink";
  return "other";
}

const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** The name a copy to a file named `name` has until it is whole (cns cp): hidden, and short enough for any file system. */
export function partName(name: string): string {
  return `.${Buffer.byteLength(name) <= 200 ? name : createHash("sha256").update(name).digest("hex").slice(0, 40)}.cns-part`;
}

/** Why a partial copy's name is not written to. cns cp then writes its file in place. */
export const inTheWay = (file: string) => new Error(`${file} is in the way of the partial copy: it is not a file of this user's.`);

export interface OpenRegularOptions {
  /** Permission bits for a file `flags` creates, less the umask. */
  mode?: number;
  /**
   * Only a file with no other name that this call creates, or that is this user's: so a file another
   * user put in a folder both may write, as /tmp, is not written to, even by its folder's owner.
   */
  own?: boolean;
  /** The error for a file that is not one to open. */
  refused: () => Error;
  /** O_NOFOLLOW, or 0 where there is none (Windows), for tests. */
  noFollow?: number;
  /** How what is at the path is looked at without O_NOFOLLOW, for tests. */
  look?: typeof lstat;
  /** This process's effective user, who creates files, for tests. */
  uid?: number;
}

/**
 * Open `file` itself, never through a link, and only when it is a regular file. Where there is no
 * O_NOFOLLOW (Windows), what is at the path is looked at before and after it is opened, and the file
 * opened must be that both times, so a link put there meanwhile is not written through.
 * `flags` should not hold O_TRUNC, which would empty a file before it is checked.
 */
export async function openRegular(file: string, flags: number, { mode = 0o666, own = false, refused, noFollow = NO_FOLLOW, uid = process.geteuid?.(), look = lstat }: OpenRegularOptions): Promise<FileHandle> {
  const before = noFollow ? undefined : await look(file).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  const code = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;
  // Without blocking, so that a pipe with no writer is refused rather than waited on.
  const opening = (how: number) => open(file, how | noFollow | (constants.O_NONBLOCK ?? 0), mode)
    .catch((error: unknown) => { throw code(error) === "ELOOP" || code(error) === "EMLINK" ? refused() : error; });
  // A file this call creates is its own, whoever the file system says owns it. One already there
  // is opened without O_CREAT, so nothing is created through a link that appears meanwhile.
  const creates = (flags & constants.O_CREAT) !== 0;
  let created = creates;
  let handle: FileHandle;
  try {
    handle = await opening(creates ? flags | constants.O_EXCL : flags);
  } catch (error) {
    if (!creates || code(error) !== "EEXIST") throw error;
    created = false;
    handle = await opening(flags & ~constants.O_CREAT);
  }
  try {
    const found = await handle.stat();
    const after = noFollow ? undefined : await look(file);
    const another = [before, after].some((seen) => seen !== undefined && (seen.dev !== found.dev || seen.ino !== found.ino));
    const theirs = !created && uid !== undefined && found.uid !== uid;
    if (!found.isFile() || another || (own && (found.nlink > 1 || theirs))) throw refused();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Refuse a file this user may not write, as writing it would be, by opening it to write without
 * changing it. Replacing a file needs only its folder to be writable, so a partial copy is put in
 * place only over a file it could have been written into. A program that is running cannot be
 * opened to write (ETXTBSY) but may be replaced, as installers do: the rename gives the path a new
 * file and leaves the running one as it is.
 */
export async function writable(file: string): Promise<void> {
  try {
    await (await openRegular(file, constants.O_WRONLY, { refused: () => new Error(`Cannot replace ${file}: it is not a regular file.`) })).close();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ETXTBSY")) throw error;
  }
}

/**
 * Give a partial copy the permission bits it is to have, where its file system keeps them. FAT and
 * exFAT refuse (EPERM or ENOTSUP), and the copy keeps the bits it was made with, as a file written
 * in place does.
 */
export async function setPartMode(handle: Pick<FileHandle, "chmod">, mode: number): Promise<void> {
  try { await handle.chmod(mode); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && (error.code === "EPERM" || error.code === "ENOTSUP"))) throw error;
  }
}

/** Whether renames are tried again when refused as busy: on Windows, and under WSL, whose Windows drives refuse them as Windows does. */
export const retriesRenames = (platform: string = process.platform, release: string = os.release()) =>
  platform === "win32" || (platform === "linux" && /microsoft/i.test(release));

/**
 * Rename `from` over `to`. On Windows, where a virus scanner or indexer briefly holds a file just
 * written, a rename refused as busy or denied is tried a few more times over about a second and a
 * half, and under WSL too (retriesRenames).
 */
export async function replaceFile(from: string, to: string, { windows = retriesRenames(), move = rename } = {}): Promise<void> {
  for (let wait = 50; ; wait *= 2) {
    try { return await move(from, to); }
    catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (!windows || wait > 800 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Describe a path, following a symbolic link to its target when it has one. */
export async function statPath(file: string): Promise<FileStat> {
  const target = pathSchema.parse(file);
  const link = await lstat(target);
  if (!link.isSymbolicLink()) {
    return { kind: kindOf(link), symlink: false, size: link.size, mtimeMs: link.mtimeMs, mode: link.mode & 0o7777 };
  }
  try {
    const stats = await stat(target);
    return { kind: kindOf(stats), symlink: true, size: stats.size, mtimeMs: stats.mtimeMs, mode: stats.mode & 0o7777 };
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return { kind: "symlink", symlink: true, size: link.size, mtimeMs: link.mtimeMs, mode: link.mode & 0o7777 };
  }
}

/** Resolve when the path can be read (and written, with `write`); reject with the system error otherwise. */
export async function accessPath(file: string, options: AccessOptions = {}): Promise<void> {
  const { write } = accessOptionsSchema.parse(options);
  await access(pathSchema.parse(file), write ? constants.R_OK | constants.W_OK : constants.R_OK);
}

export async function readDirectory(directory: string): Promise<DirectoryEntry[]> {
  const entries = await readdir(pathSchema.parse(directory), { withFileTypes: true });
  return entries.slice(0, MAX_DIRECTORY_ENTRIES).map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
}

export async function makeDirectory(directory: string): Promise<void> {
  await mkdir(pathSchema.parse(directory), { recursive: true });
}

/**
 * Files and symbolic links under `cwd` whose path relative to it matches `pattern`,
 * as absolute paths, and with `directories` matching directories with a trailing
 * separator. Hidden entries are included and links are not followed. A
 * directory is not entered when an ignore pattern ending in `/**` covers all of it,
 * as one ignoring every node_modules directory does; unreadable directories below `cwd` are skipped.
 * The walk ends, with an error, once `stopped` says nobody waits for it any more, or once it has looked
 * at `entries` entries, which a search of most of a disk would. `list` reads one folder, as readdir
 * does; a paired device's glob gets one that leaves out the cns configuration folder (files-grant.ts).
 */
export async function globFiles(pattern: string, cwd: string, options: GlobOptions = {},
  { stopped = () => false, entries: budget = MAX_GLOB_ENTRIES, list = (directory: string) => readdir(directory, { withFileTypes: true }) }:
  { stopped?: () => boolean; entries?: number; list?: (directory: string) => Promise<Dirent[]> } = {}): Promise<string[]> {
  const root = pathSchema.parse(cwd);
  const { ignore, limit, directories } = globOptionsSchema.parse(options);
  const glob = new Bun.Glob(globPatternSchema.parse(pattern));
  const ignored = ignore.map((entry) => new Bun.Glob(entry));
  const pruned = ignore.filter((entry) => entry.endsWith("/**")).map((entry) => new Bun.Glob(entry.slice(0, -3)));
  const results: string[] = [];
  const pending = [""];
  let seen = 0;
  for (let index = 0; index < pending.length && results.length < limit; index++) {
    if (stopped()) throw new Error("This shell session is closed.");
    const next = pending[index]!;
    let entries;
    try { entries = await list(path.join(root, next)); }
    catch (error) {
      if (next === "") throw error;
      continue;
    }
    seen += entries.length;
    if (seen > budget) throw new Error(`The search stopped after looking at ${budget} entries under ${root}: search a smaller folder, or leave large ones out.`);
    for (const entry of entries) {
      const relative = next ? `${next}/${entry.name}` : entry.name;
      const matches = () => glob.match(relative) && !ignored.some((match) => match.match(relative));
      if (entry.isDirectory()) {
        if (pruned.some((directory) => directory.match(relative))) continue;
        pending.push(relative);
        if (directories && matches()) results.push(`${path.join(root, relative)}${path.sep}`);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && matches()) {
        results.push(path.join(root, relative));
      }
      if (results.length >= limit) break;
    }
  }
  return results;
}

/** Read up to `length` bytes of a file from `offset`. */
export async function readFileChunk(file: string, options: ReadFileOptions = {}): Promise<FileChunk> {
  const target = pathSchema.parse(file);
  const { offset, length } = readOptionsSchema.parse(options);
  const handle = await open(target, "r");
  try {
    const stats = await handle.stat();
    if (stats.isDirectory()) throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read ${target}`), { code: "EISDIR" });
    const wanted = Math.max(0, Math.min(length, stats.size - offset));
    const buffer = Buffer.alloc(wanted);
    let read = 0;
    while (read < wanted) {
      const { bytesRead } = await handle.read(buffer, read, wanted - read, offset + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    const data = new Uint8Array(buffer.buffer, buffer.byteOffset, read);
    return { data, size: stats.size, eof: offset + read >= stats.size };
  } finally {
    await handle.close();
  }
}

/**
 * Replace a file's contents with up to MAX_WRITE_BYTES, in place, as a local
 * writeFile does: links are followed and the file keeps its inode, owner and
 * permissions; a new file gets the default permissions. The data arrives whole
 * before anything is written, so a broken connection never leaves part of it.
 */
export async function writeWholeFile(file: string, data: Uint8Array): Promise<void> {
  await writeFile(pathSchema.parse(file), dataSchema.parse(data));
}

/**
 * Write up to MAX_WRITE_BYTES into a file at `offset`, creating it when it is missing,
 * so a larger file can be sent in several calls: the first with `truncate`, the rest
 * at increasing offsets. Links are followed and an existing file keeps its inode,
 * owner and permissions. Unlike writeWholeFile, a broken connection between calls
 * leaves the file partly written.
 */
export async function writeFileAt(file: string, data: Uint8Array, options: WriteAtOptions = {}): Promise<void> {
  const target = pathSchema.parse(file);
  const bytes = dataSchema.parse(data);
  const { offset, truncate, mode, part } = writeAtOptionsSchema.parse(options);
  // A partial copy is created only from its start, so one that went missing partway is not made again with a hole.
  const handle = part
    ? await openRegular(target, constants.O_WRONLY | (truncate ? constants.O_CREAT : 0), { mode: mode ?? 0o666, own: true, refused: () => inTheWay(target) })
    : await open(target, constants.O_WRONLY | constants.O_CREAT | (truncate ? constants.O_TRUNC : 0), mode ?? 0o666);
  try {
    // A partial copy is emptied only once it is known to be one.
    if (part && truncate) await handle.truncate(0);
    for (let written = 0; written < bytes.byteLength;) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.byteLength - written, offset + written);
      written += bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

/** Open `file` to hash it: a regular file itself, never through a link. `shown` is the path as it was asked for. */
export const openToHash = (file: string, shown = file): Promise<FileHandle> =>
  openRegular(file, constants.O_RDONLY, { refused: () => new Error(`Cannot hash ${shown}: it is a link, or not a regular file.`) });

/**
 * The SHA-256 of a regular file's first `length` bytes, or of all of it, read in parts so that a
 * large file is not held at once. As with readFile, no more is read than the size the opened file
 * reports, so a `length` beyond it hashes only up to it, and a file that reports none, such as
 * /proc/PID/environ, hashes as empty. A link or anything but a regular file is refused, and a hash
 * is stopped once `stopped` says nobody waits for it any more, or once it has taken longer than
 * HASH_TIME_LIMIT_MS by `now`. cns cp asks for it to check that a partial copy holds what its source
 * starts with, without either crossing the link. `opened` opens it: a paired device's hash opens
 * the file only once files-grant.ts has checked where it is, and is then read from that handle.
 */
export async function hashFile(file: string, length?: number,
  { stopped = () => false, now = Date.now, opened = openToHash }: { stopped?: () => boolean; now?: () => number; opened?: (file: string) => Promise<FileHandle> } = {}): Promise<FileHash> {
  const target = pathSchema.parse(file);
  const wanted = lengthSchema.parse(length);
  const handle = await opened(target);
  try {
    const { size } = await handle.stat();
    const end = Math.min(wanted ?? size, size);
    const hasher = createHash("sha256");
    const buffer = Buffer.alloc(MAX_FILE_CHUNK_BYTES);
    const deadline = now() + HASH_TIME_LIMIT_MS;
    let bytes = 0;
    while (bytes < end) {
      if (stopped()) throw new Error("This shell session is closed.");
      if (now() > deadline) throw new Error(`Hashing ${target} took longer than ${HASH_TIME_LIMIT_MS / 60_000} minutes, so it was stopped.`);
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - bytes), bytes);
      if (!bytesRead) break;
      hasher.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    return { sha256: hasher.digest("hex"), bytes };
  } finally {
    await handle.close();
  }
}

/**
 * Put a partial copy (cns cp) in place: rename `from`, which must be partName(`to`)'s name beside
 * `to`, over `to`. `from` must be a regular file with no other name and this user's (openRegular),
 * and `to` nothing yet or a regular file this user may write, never a link or a directory. The copy
 * is synced to disk first, checked against `size`, and given `to`'s permission bits, or for a new
 * file `from`'s within `mode`, where its file system keeps them (setPartMode).
 */
export async function renameFile(from: string, to: string, options: RenameOptions = {}): Promise<void> {
  const part = path.resolve(pathSchema.parse(from));
  const target = path.resolve(pathSchema.parse(to));
  const { size, mode = 0o777 } = renameOptionsSchema.parse(options);
  const expected = path.join(path.dirname(target), partName(path.basename(target)));
  if (part !== expected) throw new Error(`renameFile puts a partial copy in place beside its file: for ${target} that is ${expected}, not ${part}.`);
  const existing = await lstat(target).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  if (existing && !existing.isFile()) {
    throw new Error(`Cannot replace ${target}: it is ${existing.isDirectory() ? "a directory" : existing.isSymbolicLink() ? "a link" : "not a regular file"}.`);
  }
  // Not another user's file, nor a read-only one, which writeFileAt would be refused.
  if (existing) await writable(target);
  const handle = await openRegular(part, constants.O_RDWR, { own: true, refused: () => inTheWay(part) });
  try {
    await handle.sync();
    const found = await handle.stat();
    if (size !== undefined && found.size !== size) throw new Error(`${part} holds ${found.size} bytes, not ${size}, so it was not put in place.`);
    await setPartMode(handle, existing ? existing.mode & 0o777 : found.mode & mode);
  } finally {
    await handle.close();
  }
  await replaceFile(part, target);
}

/**
 * A Windows device name, such as NUL, COM1 or CONIN$, alone or with any extension: Windows opens
 * the device for it, never a file. cns cp, cns open and cns mount all go by it.
 */
export const WINDOWS_DEVICE = /^(con|prn|aux|nul|(com|lpt)[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)(\.|$)/i;

/**
 * Whether `name` can be one part of a path on a device that runs `platform`: not empty, `.` or
 * `..`, and without `/` or NUL; on Windows also without `\ : * ? " < > |` or a control character,
 * a trailing dot or space, or CON, PRN, AUX, NUL, COM1-9 or LPT1-9 with any extension, so that
 * none names another folder, a drive, a device or an NTFS stream.
 */
export function partOfPath(name: string, platform: string = process.platform): boolean {
  if (!name || name === "." || name === ".." || /[/\0]/.test(name)) return false;
  return platform !== "win32" || !(/[\\:*?"<>|\x00-\x1f]|[. ]$/.test(name) || WINDOWS_DEVICE.test(name));
}

/** A refusal whose message starts with its code, as the system's errors do, so a caller can tell it over RPC. */
const refusal = (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), { code });

/**
 * `root` joined with `relative`, whose parts partOfPath allows, once each folder below `root` on
 * the way is a real one (lstat), never a link or a Windows junction. `root` itself is followed.
 */
async function below(root: string, relative: string): Promise<string> {
  const parts = relative.split("/");
  if (!parts.every((part) => partOfPath(part))) throw refusal("EINVAL", `${relative} is not a path below ${root}: its parts must be names, without . or .. or an empty one.`);
  let at = root;
  for (const part of parts.slice(0, -1)) {
    at = path.join(at, part);
    const found = await lstat(at);
    if (!found.isDirectory()) throw refusal(found.isSymbolicLink() ? "ELOOP" : "ENOTDIR", `${at} is ${found.isSymbolicLink() ? "a link" : "not a folder"}, which a move does not go through.`);
  }
  return path.join(at, parts.at(-1)!);
}

/**
 * Rename `from` to `to`, both below `root` (cns mount's MOVE): one rename within one root, never a
 * copy. `from` is a regular file this user may write (writable, as renameFile's target is) or an
 * empty folder that is this user's and that it may write; `to` is missing or, with `overwrite`, a regular file this user may write, never a
 * folder. Every folder below `root` on both paths must be a real one (below). A name that differs
 * only in case or Unicode form, on a file system that ignores either, is the same entry and may be
 * renamed. Disks are never crossed (EXDEV), and on Windows a busy rename is tried again (replaceFile).
 */
export async function moveFile(root: string, from: string, to: string, options: MoveOptions = {}): Promise<void> {
  const base = path.resolve(pathSchema.parse(root));
  const { overwrite } = moveOptionsSchema.parse(options);
  if (!(await stat(base)).isDirectory()) throw refusal("ENOTDIR", `${base} is not a folder.`);
  const source = await below(base, relativeSchema.parse(from));
  const target = await below(base, relativeSchema.parse(to));
  const moving = await lstat(source);
  if (moving.isDirectory()) {
    if ((await readdir(source)).length) throw refusal("ENOTEMPTY", `${source} is a folder that holds files or folders: a move takes a file or an empty folder.`);
    // Another user's empty folder, in a folder this one may write, is not this one's to rename, and then to make again as its own.
    // On Windows, whose stat names no owner, the folder's ACL decides, as for any rename there.
    const user = process.geteuid?.();
    if (user !== undefined) {
      if (moving.uid !== user) throw refusal("EACCES", `${source} is another user's folder, which a move does not take.`);
      // Its owner's write bit: access() would ask for the real user, not the effective one.
      if (!(moving.mode & 0o200)) throw refusal("EACCES", `${source} is a folder this user may not write, which a move does not take.`);
    }
  } else if (moving.isFile()) await writable(source);
  else throw refusal("EPERM", `${source} is ${moving.isSymbolicLink() ? "a link" : "not a regular file"}, which a move does not take.`);
  const there = await lstat(target).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  const same = (a: string, b: string) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
  // The same entry under another case or form, as a Mac's or Windows' file system finds it: a rename of its name.
  const itself = there !== undefined && there.ino !== 0 && there.ino === moving.ino && there.dev === moving.dev && same(source, target);
  if (there && !itself) {
    if (!overwrite) throw refusal("EEXIST", `${target} exists already.`);
    if (moving.isDirectory() || !there.isFile()) throw refusal("EISDIR", `Cannot replace ${target}: a move puts a folder only where nothing is, and replaces only a regular file.`);
    if (there.ino !== 0 && there.ino === moving.ino && there.dev === moving.dev) throw refusal("EEXIST", `${target} is another name of the file ${source}.`);
    await writable(target);
  }
  try { await replaceFile(source, target); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EXDEV") throw refusal("EXDEV", `${source} and ${target} are on different disks, which a move does not cross.`);
    throw error;
  }
}

/** Set a file's modification time, following links, so that a copy can keep its source's. */
export async function setModified(file: string, mtimeMs: number): Promise<void> {
  const target = pathSchema.parse(file);
  const time = z.number().min(0).max(8.64e15).parse(mtimeMs);
  await utimes(target, new Date(), new Date(time));
}
