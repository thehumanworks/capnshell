import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { RemoteFiles } from "../console.js";
import { errorMessage, shorten, strictlyPrintable } from "../errors.js";
import {
  hashFile, listedName, MAX_DIRECTORY_ENTRIES, MAX_NAME_LENGTH, openRegular, partName, partOfPath, replaceFile, setPartMode, writable, type FileKind, type ReadFileOptions, type RenameOptions, type WriteAtOptions,
} from "../files.js";
import { isConfigRefusal } from "../files-grant-rules.js";
import { pasteWord } from "../paste.js";
import { explainDenial } from "../peers.js";
import { MAX_WRITE_BYTES, type ShellInfo } from "../shell.js";
import { RETRY_MAX_MS, RETRY_MIN_MS } from "../shell-recovery.js";
import { plain } from "../terminal.js";

/** One end of a copy: a path on this device, or on the paired device `device` names. */
export interface CopyEnd {
  /** As typed: on this device relative to the working directory, on a paired device after the colon. */
  path: string;
  /** The paired device's name; absent for a path on this device. */
  device?: string;
}

/** What cns cp copies: a file, or with `recursive` a directory, between any two ends. */
export interface CopyRequest {
  source: CopyEnd;
  destination: CopyEnd;
  recursive: boolean;
  /** -T: copy to the destination itself, never into it (CopyOptions). */
  noTargetDirectory?: boolean;
}

/** A size as people read it: 512 B, 1.5 KiB, 18.4 MiB. */
export function size(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return unit ? `${value.toFixed(1)} ${units[unit]}` : `${Math.round(value)} B`;
}

/** The peer's path style, from the platform its handshake reported. */
const pathsOf = (info: Pick<ShellInfo, "platform">) => info.platform === "win32" ? path.win32 : path.posix;

/** Where `value` points on the peer, whose home is `info.cwd`: scp's rules, plus ~ and ~/ for that home. */
export function remotePath(info: Pick<ShellInfo, "platform" | "cwd">, value: string): string {
  const paths = pathsOf(info);
  if (value === "~") return info.cwd;
  if (/^~[\\/]/.test(value) && (info.platform === "win32" || value[1] === "/")) return paths.join(info.cwd, value.slice(2));
  return paths.isAbsolute(value) ? value : paths.join(info.cwd, value);
}

const missing = (error: unknown) => /^ENOENT\b/.test(errorMessage(error));

/** Bytes a local read asks for at once; a remote read returns what its peer allows. */
const LOCAL_CHUNK_BYTES = MAX_WRITE_BYTES;
/** Files of a directory copied at once, so many small files are not one round trip after another. */
export const PARALLEL_FILES = 8;

interface Reader {
  /** Bytes from `offset`; `eof` once the end of the file is reached. */
  read(offset: number): Promise<{ data: Uint8Array; eof: boolean }>;
  close(): Promise<void>;
}
interface Writer {
  write(data: Uint8Array, offset: number): Promise<void>;
  close(): Promise<void>;
  /**
   * A partial copy (openWrite's `partOf`) is whole at `size` bytes: make it durable, check that it
   * holds that many, give it the permission bits of the file it replaces (or for a new file the
   * source's), rename it over that file, and close it.
   */
  finish?(size: number): Promise<void>;
}

/** What a path is, following links; `link` when the path itself is one. */
export interface Described { kind: FileKind; mode: number; size: number; mtimeMs: number; link?: boolean }

/** The file operations a copy uses on one device. */
export interface Side {
  /** For messages: `studio:` for a paired device, nothing for this one. */
  readonly prefix: string;
  readonly paths: typeof path.posix;
  /** The largest write this side accepts at once. */
  readonly writeLimit: number;
  /** An absolute path for `value` as typed. */
  resolve(value: string): string;
  /** `value` as typed names a directory to copy into, as `dir/` and an empty remote path do. */
  directoryIntent(value: string): boolean;
  /** What the path is, following links, with its permission bits; undefined when nothing is there. */
  stat(target: string): Promise<Described | undefined>;
  /** A directory's entries; a link is reported as a link. */
  list(directory: string): Promise<Array<{ name: string; kind: FileKind }>>;
  /** Create a directory and its missing parents. */
  mkdir(directory: string): Promise<void>;
  openRead(file: string): Promise<Reader>;
  /**
   * Write `file` from `at`. From 0 it is created or emptied, and a new file gets `mode`, less the
   * umask; from further on it must exist. `partOf`: `file` is the partial copy partFor gave for
   * that file, which the writer's `finish` replaces.
   */
  openWrite(file: string, mode: number, options?: { at?: number; partOf?: string }): Promise<Writer>;
  /**
   * Where a copy to `file` is written until it is whole, a hidden name beside it that the
   * writer's `finish` renames over it; undefined to write `file` in place. A paired device is
   * written in place until it can rename and hash a file itself (docs/adr/0013-resumable-copies.md).
   */
  partFor?(file: string): Promise<string | undefined>;
  /**
   * The SHA-256 of `file`'s first `length` bytes, worked out where it is; undefined when it is
   * shorter. A device without it cannot have a partial copy continued from or to it.
   */
  hash?(file: string, length: number): Promise<string | undefined>;
}

const kindOf = (stats: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileKind =>
  stats.isFile() ? "file" : stats.isDirectory() ? "directory" : stats.isSymbolicLink() ? "symlink" : "other";

export { partName };

/** A name partName gives. */
const PART = /^\..+\.cns-part$/;

/**
 * Open a partial copy: never through a link, and only one this opening creates, or with no other name
 * and this user's (openRegular), so a file someone else put there in a shared folder is not written
 * to. It is created only from its start, so one that went missing after it was checked is not made
 * again with a hole.
 */
const openPart = (file: string, mode: number, at: number) => openRegular(file, constants.O_RDWR | (at ? 0 : constants.O_CREAT), {
  mode: (mode | 0o200) & 0o777, own: true, refused: () => new NoPart(`${file} is not a file of this user's`),
}).catch((error: unknown) => { throw unmade(file, error); });

/** A partial copy this user may not create or open, as in a folder it may not write: its file may still be written in place. */
const unmade = (file: string, error: unknown) => /^(EACCES|EPERM)\b/.test(errorMessage(error))
  ? new NoPart(`no partial copy can be made beside it (${errorMessage(error)})`, { cause: error })
  : error;

/** This device's files, as this process sees them. */
export function localSide(): Side {
  const windows = process.platform === "win32";
  const described = async (target: string) => {
    try {
      const own = await lstat(target);
      return own.isSymbolicLink() ? { found: await stat(target), link: true } : { found: own, link: false };
    } catch (error) { if (missing(error)) return undefined; throw error; }
  };
  return {
    prefix: "",
    paths: path,
    writeLimit: Number.MAX_SAFE_INTEGER,
    resolve: (value) => path.resolve(value),
    directoryIntent: (value) => (windows ? /[\\/]$/ : /\/$/).test(value),
    async stat(target) {
      const at = await described(target);
      return at && { kind: kindOf(at.found), mode: at.found.mode & 0o7777, size: at.found.size, mtimeMs: at.found.mtimeMs, link: at.link };
    },
    async list(directory) {
      return (await readdir(directory, { withFileTypes: true })).map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
    },
    async mkdir(directory) { await mkdir(directory, { recursive: true }); },
    async openRead(file) {
      const handle = await open(file, "r");
      return {
        async read(offset) {
          const buffer = Buffer.alloc(LOCAL_CHUNK_BYTES);
          let read = 0;
          while (read < buffer.length) {
            const { bytesRead } = await handle.read(buffer, read, buffer.length - read, offset + read);
            if (bytesRead === 0) break;
            read += bytesRead;
          }
          return { data: new Uint8Array(buffer.buffer, buffer.byteOffset, read), eof: read < buffer.length };
        },
        close: () => handle.close(),
      };
    },
    async openWrite(file, mode, { at = 0, partOf } = {}) {
      // An existing file written in place keeps its own permission bits, as with scp.
      const handle = partOf ? await openPart(file, mode, at) : await open(file, at ? "r+" : "w", mode);
      if (partOf && !at) await handle.truncate(0).catch(async (error: unknown) => { await handle.close(); throw error; });
      // A pipe, such as /dev/stdout into another program, takes its bytes in order, without seeking.
      const seeks = partOf || (await handle.stat()).isFile();
      return {
        async write(data, offset) {
          for (let written = 0; written < data.byteLength;) {
            const { bytesWritten } = await handle.write(data, written, data.byteLength - written, seeks ? offset + written : null);
            written += bytesWritten;
          }
        },
        close: () => handle.close(),
        ...partOf && {
          async finish(size: number) {
            try {
              // Through the handle this copy wrote, so what is checked and kept is that file, whatever has its name now.
              await handle.sync();
              const written = await handle.stat();
              if (written.size !== size) {
                throw new Error(`The copy to ${partOf} came to ${written.size} bytes, not the ${size} its source had: the source changed while it was copied, or something else wrote to ${file}.`);
              }
              // The file it replaces keeps its permission bits; a new one gets the source's, less the umask.
              const existing = await lstat(partOf).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
              await setPartMode(handle, existing?.isFile() ? existing.mode & 0o777 : written.mode & mode & 0o777);
              const named = await lstat(file);
              if (named.dev !== written.dev || named.ino !== written.ino) {
                throw new Error(`${file} was replaced while the copy was written to it, so it was not put in place. Run the same cns cp again.`);
              }
            } finally {
              await handle.close();
            }
            try { await replaceFile(file, partOf); }
            catch (error) {
              throw new Error(`Cannot put the copy in place at ${partOf} (${errorMessage(error)}); it is whole in ${file}. Run the same cns cp again once ${partOf} can be replaced${windows ? " (it must not be read-only, nor open in another program)" : ""}.`, { cause: error });
            }
          },
        },
      };
    },
    async partFor(file) {
      const found = await lstat(file).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
      if (found?.isDirectory()) throw new Error(`Cannot copy a file over the directory ${file}; move it away or name another destination.`);
      // Only a file this user may write, as when it was written in place, and before anything is copied.
      if (found?.isFile()) await writable(file);
      // Only a regular file is replaced. A link, a pipe or a device is written in place, as before:
      // renaming over a link would replace the link, not its file, and over a device the device.
      return !found || found.isFile() ? path.join(path.dirname(file), partName(path.basename(file))) : undefined;
    },
    async hash(file, length) {
      const { sha256, bytes } = await hashFile(file, length);
      return bytes === length ? sha256 : undefined;
    },
  };
}

/** A refusal from `device`, with the grant to give there; other errors are left as they are. */
function explained(error: unknown, device: string): unknown {
  const message = errorMessage(error);
  const explanation = explainDenial(message, device);
  return explanation === message ? error : new Error(explanation, { cause: error });
}

/** Whether a device whose handshake is `info` hashes and renames files for cns cp (FEATURES). */
export const continuesCopies = (info: Pick<ShellInfo, "features">) => Array.isArray(info.features) && info.features.includes("hashFile") && info.features.includes("renameFile");

/**
 * The files of paired device `device`, whose file operations are `files` and handshake `info`.
 * One that hashes and renames files (continuesCopies) gets a copy under a hidden name, as this
 * device does; an older one is written in place.
 */
export function remoteSide(device: string, files: RemoteFiles, info: Pick<ShellInfo, "platform" | "cwd" | "features">): Side {
  const paths = pathsOf(info);
  const windows = info.platform === "win32";
  const call = async <T>(operation: () => Promise<T>): Promise<T> => {
    try { return await operation(); } catch (error) { throw explained(error, device); }
  };
  /** A partial copy the device will not write to or rename, as another user's: its file is written in place instead. */
  const theirs = (file: string, error: unknown) => errorMessage(error).startsWith(`${file} is in the way of the partial copy`)
    ? new NoPart(`${device}:${file} is not a file of this user's`, { cause: error })
    : error;
  const parts: Pick<Side, "partFor" | "hash"> = !continuesCopies(info) ? {} : {
    async partFor(file) {
      let found;
      try { found = await call(() => plain(files.stat(file))); } catch (error) { if (!missing(error)) throw error; }
      if (found?.kind === "directory") throw new Error(`Cannot copy a file over the directory ${device}:${file}; move it away or name another destination.`);
      // As on this device: only a regular file is replaced, and anything else written in place.
      return !found || (found.kind === "file" && !found.symlink) ? paths.join(paths.dirname(file), partName(paths.basename(file))) : undefined;
    },
    async hash(file, length) {
      const { sha256, bytes } = await call(() => plain(files.hashFile(file, length)));
      return bytes === length ? sha256 : undefined;
    },
  };
  return {
    ...parts,
    prefix: `${device}:`,
    paths,
    writeLimit: MAX_WRITE_BYTES,
    resolve: (value) => remotePath(info, value),
    directoryIntent: (value) => value === "" || value === "~" || (windows ? /[\\/]$/ : /\/$/).test(value),
    async stat(target) {
      try {
        const described = await call(() => plain(files.stat(target)));
        return { kind: described.kind, mode: described.mode, size: described.size, mtimeMs: described.mtimeMs, link: described.symlink === true };
      } catch (error) { if (missing(error)) return undefined; throw error; }
    },
    list: (directory) => call(() => plain(files.readdir(directory))),
    mkdir: (directory) => call(async () => { await files.mkdir(directory); }),
    async openRead(file) {
      return {
        read: (offset) => call(() => plain(files.readFile(file, { offset }))),
        async close() {},
      };
    },
    async openWrite(file, mode, { at = 0, partOf } = {}) {
      // From 0, the first write creates or empties the file. A partial copy is one only this user
      // writes to, even with a mode that is not writable, and the device checks that on each write.
      let started = false;
      const part = partOf ? { part: true } : {};
      return {
        write(data, offset) {
          const first = !started && !at;
          started = true;
          return call(async () => {
            try { await files.writeFileAt(file, data, first ? { offset: 0, truncate: true, mode: partOf ? (mode | 0o200) & 0o777 : mode, ...part } : { offset, ...part }); }
            catch (error) { throw partOf ? unmade(file, theirs(file, error)) : error; }
          });
        },
        async close() {},
        ...partOf && {
          async finish(size: number) {
            try { await call(async () => { await files.renameFile(file, partOf, { size, mode }); }); }
            catch (error) {
              if (error instanceof LinkLost || /^Permission denied/.test(errorMessage(error)) || missing(error)) throw error;
              if (theirs(file, error) instanceof NoPart) throw theirs(file, error);
              throw new Error(`Cannot put the copy in place at ${device}:${partOf}: ${errorMessage(error)}`, { cause: error });
            }
          },
        },
      };
    },
  };
}

/** A call's link to its device ended. `again` resolves once a new link is up, and rejects when none came in time. */
export class LinkLost extends Error {
  constructor(message: string, readonly again: () => Promise<void>) {
    super(message);
    this.name = "LinkLost";
  }
}

/** No partial copy can be made or used for a file, for the reason the message gives: copyFile writes the file in place. */
export class NoPart extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoPart";
  }
}

/** A link did not come back in time: the copy gives up, and its message says what to run. */
export class LinkGone extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LinkGone";
  }
}

/** Run `operation`, and once its link is back, again each time the link dropped under it. */
export async function relinked<T>(operation: () => Promise<T>): Promise<T> {
  for (;;) {
    try { return await operation(); }
    catch (error) {
      if (!(error instanceof LinkLost)) throw error;
      await error.again();
    }
  }
}

/** One link to a paired device, as cns cp opens it (connectDevice). */
export interface Linked {
  files: RemoteFiles;
  info: Pick<ShellInfo, "platform" | "cwd" | "version" | "features">;
  /** The link has ended. */
  lost(): boolean;
  close(): void;
}

/** A paired device's files over links that relinkingSide opens again; `info` is the first link's handshake. */
export type RelinkingSide = Side & { info: Linked["info"]; close(): void };

export interface RelinkOptions {
  /** How long to keep trying after a link drops. */
  retryMs: number;
  say(message: string): void;
  /** A failure to connect that trying again cannot mend, such as a device that no longer accepts this one. */
  final(error: unknown): boolean;
  /** Said after the reason when the link did not come back: what to run then. */
  hint: string | (() => string);
  /** How a wait between tries is made, and the time read, for tests. */
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  now?(): number;
}

/** A wait that ends early, without failing, when `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

/** `opening`, or `late()` once `signal` aborts first; a link that opens after that is closed. */
function within<T extends { close(): void }>(opening: Promise<T>, signal: AbortSignal, late: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      reject(late());
      opening.then((link) => link.close(), () => {});
    };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    opening.then(
      (link) => { signal.removeEventListener("abort", stop); resolve(link); },
      (error: unknown) => { signal.removeEventListener("abort", stop); reject(error); });
  });
}

/** A duration in whole minutes from one minute, else seconds. */
export const duration = (ms: number) => {
  const [count, unit] = ms >= 60_000 ? [Math.round(ms / 60_000), "minute"] : [Math.max(1, Math.round(ms / 1000)), "second"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

/**
 * Whether `error` came from `at` ending rather than from the call itself: a file system's or a
 * grant's refusal never does, and otherwise the link may report that it ended a moment later.
 */
async function dropped(at: Linked, error: unknown): Promise<boolean> {
  if (at.lost()) return true;
  if (/^(E[A-Z]{2,}\b|Permission denied)/.test(errorMessage(error))) return false;
  await new Promise((resolve) => setTimeout(resolve, 250));
  return at.lost();
}

/**
 * Paired device `device`'s files over a link from `connect`, and over a new one each time it
 * drops. A call on a link that dropped fails with LinkLost, whose `again` reconnects once for
 * every caller: it waits RETRY_MIN_MS after a failed try, doubling up to RETRY_MAX_MS, for up to
 * `retryMs`. After that, or a final failure, every call fails with it. The device's grants apply
 * to each call on each link, as on any.
 */
export async function relinkingSide(device: string, connect: (signal: AbortSignal) => Promise<Linked>, options: RelinkOptions): Promise<RelinkingSide> {
  const closing = new AbortController();
  const sleep = options.sleep ?? pause;
  let current: Linked | undefined = await connect(closing.signal);
  let reopening: Promise<void> | undefined;
  let failure: { error: unknown } | undefined;
  const now = options.now ?? Date.now;
  /**
   * When the link first dropped, until bytes cross again: a link that comes back only to drop
   * again before any do gets no more time.
   */
  let since: number | undefined;
  const reconnect = async () => {
    options.say(`the link to ${device} was lost; trying to reach it again for up to ${duration(options.retryMs)} (Ctrl-C stops)`);
    since ??= now();
    const deadline = since + options.retryMs;
    let error: unknown = new Error("it dropped again each time before any bytes crossed");
    for (let wait = RETRY_MIN_MS; now() < deadline; wait = Math.min(RETRY_MAX_MS, wait * 2)) {
      // Each try ends by the deadline, even one that is waiting on an answer.
      const attempt = AbortSignal.any([closing.signal, AbortSignal.timeout(Math.max(1, deadline - now()))]);
      try {
        const link = await within(connect(attempt), attempt, () => new Error(`${device} did not answer`));
        if (closing.signal.aborted) { link.close(); throw new Error("The copy ended."); }
        current = link;
        options.say(`reconnected to ${device}; continuing`);
        return;
      } catch (failed) {
        if (options.final(failed) || closing.signal.aborted) throw failed;
        error = failed;
      }
      if (now() + wait >= deadline) break;
      await sleep(wait, closing.signal);
    }
    throw new LinkGone(`The link to ${device} did not come back within ${duration(options.retryMs)} (${strictlyPrintable(errorMessage(error))}). ${typeof options.hint === "string" ? options.hint : options.hint()}`, { cause: error });
  };
  /** Wait for a link in place of `at`, which dropped: open one unless that has started. */
  const again = (at: Linked | undefined): Promise<void> => {
    if (failure) return Promise.reject(failure.error);
    if (current && current !== at) return Promise.resolve();
    if (current) {
      current = undefined;
      at?.close();
      reopening = reconnect().catch((error: unknown) => { failure = { error }; throw error; }).finally(() => { reopening = undefined; });
    }
    return reopening!;
  };
  /** Do `operation` on the current link; `moves`: it moves bytes, so its success gives the next drop a new budget. */
  const use = async <T>(operation: (files: RemoteFiles) => PromiseLike<T>, moves = false): Promise<T> => {
    if (failure) throw failure.error;
    const at = current;
    if (!at) throw new LinkLost(`The link to ${device} is being opened again.`, () => again(undefined));
    try {
      const result = await operation(at.files);
      if (moves) since = undefined;
      return result;
    } catch (error) {
      if (await dropped(at, error)) throw new LinkLost(`The link to ${device} was lost.`, () => again(at));
      throw error;
    }
  };
  const files = {
    stat: (target: string) => use((link) => link.stat(target)),
    readdir: (directory: string) => use((link) => link.readdir(directory)),
    mkdir: (directory: string) => use((link) => link.mkdir(directory)),
    readFile: (file: string, read: ReadFileOptions) => use((link) => link.readFile(file, read), true),
    writeFileAt: (file: string, data: Uint8Array, write: WriteAtOptions) => use((link) => link.writeFileAt(file, data, write), true),
    hashFile: (file: string, length?: number) => use((link) => link.hashFile(file, length)),
    renameFile: (from: string, to: string, rename?: RenameOptions) => use((link) => link.renameFile(from, to, rename)),
  } as unknown as RemoteFiles;
  return {
    ...remoteSide(device, files, current.info),
    info: current.info,
    close() { closing.abort(); current?.close(); },
  };
}

/** What copy reports as it goes, for its progress line (copy-cli.ts). */
export interface CopyProgress {
  /** The copy is one file of `bytes`. */
  total(bytes: number): void;
  /** `bytes` more crossed and are in place. */
  moved(bytes: number): void;
  /** `bytes` were in place already, from an earlier copy; negative when bytes in place are copied again. */
  kept(bytes: number): void;
}

/**
 * Whether `file` on `to` starts with the `length` bytes that `source` on `from` does, each hashed
 * on the device that holds it, never by reading it across a link. Not when either is shorter or
 * cannot be hashed there, as on an older device; a failure to hash, as one that took too long, is
 * told to `failed`.
 */
async function matches(from: Side, source: string, to: Side, file: string, length: number, failed: (reason: string) => void): Promise<boolean> {
  try {
    const [held, original] = await Promise.all([to.hash?.(file, length), from.hash?.(source, length)]);
    return held !== undefined && held === original;
  } catch (error) {
    if (error instanceof LinkLost) throw error;
    // One that is a link, or not a file, is no partial copy to continue, and copyFile says what it does instead.
    if (!/: it is a link, or not a regular file\.$/.test(errorMessage(error))) failed(errorMessage(error));
    return false;
  }
}

/**
 * How much of an earlier copy's partial file to keep: all of it when it hashes as the source's
 * start does, else none, as when a device cannot hash files.
 */
async function continuable(from: Side, source: string, size: number, to: Side, part: string, failed: (reason: string) => void): Promise<number> {
  const held = await to.stat(part);
  if (held?.kind !== "file" || !held.size || held.size > size) return 0;
  return await matches(from, source, to, part, held.size, failed) ? held.size : 0;
}

/**
 * Copy a file's bytes from `at` on, asking for the next part while the last one is written;
 * `confirmed` hears where each write the destination confirmed ends. A partial copy for
 * `partOf` is put in its place once whole, at `size` bytes.
 */
async function transfer(from: Side, source: string, to: Side, file: string, mode: number, at: number, partOf: string | undefined, size: number, confirmed: (end: number) => void) {
  const reader = await from.openRead(source);
  try {
    let offset = at;
    // Read before the destination is opened, so a source that cannot be read leaves it as it was.
    let next = Promise.resolve(await reader.read(offset));
    const writer = await to.openWrite(file, mode & 0o777, { at, partOf });
    try {
      for (;;) {
        const { data, eof } = await next;
        if (!eof && data.byteLength) {
          next = reader.read(offset + data.byteLength);
          next.catch(() => {});
        }
        for (let start = 0; start < data.byteLength; start += to.writeLimit) {
          const chunk = data.subarray(start, start + to.writeLimit);
          await writer.write(chunk, offset + start);
          confirmed(offset + start + chunk.byteLength);
        }
        offset += data.byteLength;
        if (eof || !data.byteLength) break;
      }
      // An empty source still makes a file, which a paired device creates on its first write.
      if (!offset) await writer.write(new Uint8Array(0), 0);
    } catch (error) {
      await writer.close().catch(() => {});
      throw error;
    }
    if (writer.finish) await writer.finish(size);
    else await writer.close();
  } finally {
    await reader.close();
  }
}

/**
 * Copy one file, `described` as its source was found. A destination that renames (partFor)
 * gets the bytes under a hidden name first, continuing an earlier copy's partial file when it
 * hashes as the source's start does, and has the whole copy renamed into place. When a link
 * drops, the copy waits for it to come back, then continues from the last part the destination
 * confirmed if the source's size and modification time are unchanged and the destination still
 * holds that part; otherwise the file starts over.
 */
async function copyFile(from: Side, source: string, described: Described, to: Side, target: string, { progress, parts, note, links, starting, copied }: CopyOptions, skip: (entry: string, reason: string) => void) {
  if (links === "skip" && (await relinked(() => to.stat(target)))?.link) {
    skip(source, `${to.prefix}${target} is a link, which this copy does not write through`);
    return;
  }
  starting?.(source, described.size);
  let part = to.partFor ? await relinked(() => to.partFor!(target)) : undefined;
  let into = part ?? target;
  const unchecked = (reason: string) => note?.(`${to.prefix}${target} is copied from the start, as its partial copy could not be checked against its source: ${reason}`);
  let done = part ? await relinked(() => continuable(from, source, described.size, to, part!, unchecked)) : 0;
  const holds = () => { if (part) parts?.add(`${to.prefix}${part}`); };
  if (done) holds();
  progress?.kept(done);
  for (;;) {
    try {
      await transfer(from, source, to, into, described.mode, done, part && target, described.size, (end) => {
        const crossed = end - done;
        done = end;
        holds();
        progress?.moved(crossed);
      });
      break;
    } catch (error) {
      // No partial copy can be made, or it is not this user's, as another's in a shared folder: the
      // file is written in place, as before, and not continued.
      if (part && error instanceof NoPart) {
        note?.(`${to.prefix}${target} is written in place, so if this copy stops it starts over: ${error.message}`);
        parts?.delete(`${to.prefix}${part}`);
        progress?.kept(-done);
        part = undefined;
        into = target;
        done = 0;
        continue;
      }
      if (part && missing(error) && errorMessage(error).includes(part)) {
        parts?.delete(`${to.prefix}${part}`);
        throw new Error(`The partial copy at ${to.prefix}${part} went away while this copy wrote it, as when another cns cp to ${to.prefix}${target} put its copy in place first: run one cns cp to a file at a time.`, { cause: error });
      }
      if (!(error instanceof LinkLost)) throw error;
      await error.again();
      const [now, held] = await relinked(() => Promise.all([from.stat(source), to.stat(into)]));
      const unchanged = now?.size === described.size && now.mtimeMs === described.mtimeMs;
      // Dropped once the device had put the whole copy in place, before it could say so: done, if it holds the source's bytes.
      if (part && unchanged && !held && done === described.size) {
        const placed = await relinked(() => to.stat(target));
        if (placed?.kind === "file" && placed.size === done && await relinked(() => matches(from, source, to, target, done, unchecked))) break;
      }
      if (!unchanged || !held || held.size < done) {
        progress?.kept(-done);
        done = 0;
      }
    }
  }
  if (part) parts?.delete(`${to.prefix}${part}`);
  copied?.(source, target, described.size);
}

/** Why a link is skipped where CopyOptions.links is "skip". */
const LINK_SKIPPED = "a link, which this copy does not follow";
/** Why an entry in the device's cns configuration folder, or a link into it, is not copied (files-grant.ts). */
const CONFIG_SKIPPED = "in the device's cns configuration folder, which the files grant does not reach";

/** Run at most `limit` tasks at once; `drain` waits for the rest and throws the first failure. */
function pool(limit: number) {
  const running = new Set<Promise<void>>();
  const failures: unknown[] = [];
  return {
    async add(task: () => Promise<void>) {
      if (failures.length) throw failures[0];
      while (running.size >= limit) await Promise.race(running);
      if (failures.length) throw failures[0];
      const promise: Promise<void> = task().catch((error: unknown) => { failures.push(error); })
        .finally(() => { running.delete(promise); });
      running.add(promise);
    },
    async drain() {
      await Promise.all(running);
      if (failures.length) throw failures[0];
    },
  };
}

export interface CopyOptions {
  recursive?: boolean;
  /** Told about each entry of a directory that is not copied. */
  skipped?: (path: string, reason: string) => void;
  progress?: CopyProgress;
  /** The partial copies that hold some of this copy and are not in place yet, by path with their side's prefix. */
  parts?: Set<string>;
  /** Told what the person should know of how a file is copied, such as that it is written in place. */
  note?: (message: string) => void;
  /** Files of a directory copied at once; PARALLEL_FILES unless set. */
  parallel?: number;
  /**
   * Copy to the destination itself, never into it, as GNU cp -T does: a directory there receives
   * a directory's entries, and a file there is replaced, whatever its name.
   */
  noTargetDirectory?: boolean;
  /**
   * Links: followed to the files they point to (the default), or with "skip" not copied, and each
   * told to `skipped`: one in a directory, a source that is one, and at the destination a file or
   * a directory that is one, which is not written through.
   */
  links?: "follow" | "skip";
  /** Told where on `to` the source goes, and what the source is, before anything is copied; what it throws ends the copy there. */
  into?: (target: string, source: Described) => void | Promise<void>;
  /** Told of each file and its size before any of its bytes are copied; what it throws ends the copy there, without that file. */
  starting?: (source: string, size: number) => void;
  /** Told of each file once it is whole and in place at `target`, with the size its source had. */
  copied?: (source: string, target: string, size: number) => void;
}

/** What a Windows destination cannot store as given (partOfPath on Windows), for messages. */
const WINDOWS_NAMES = "a device name such as nul or aux.txt, a name ending in a dot or a space, or one holding a control character or < > \" | ? *";

/**
 * The source at `value` on `from`, as copy takes it: its absolute path and what it is. Refused
 * when nothing is there, and but for a link that `links` skips, when it is a directory without
 * `recursive` or is not a regular file.
 */
export async function copySource(from: Side, value: string, { recursive, links }: Pick<CopyOptions, "recursive" | "links"> = {}): Promise<{ source: string; described: Described }> {
  const source = from.resolve(value);
  const described = await relinked(() => from.stat(source));
  if (!described) throw new Error(`${from.prefix}${source}: No such file or directory.`);
  if (!(described.link && links === "skip")) {
    if (described.kind === "directory" && !recursive) throw new Error(`${from.prefix}${source} is a directory; copy it with cns cp -r.`);
    if (described.kind !== "file" && described.kind !== "directory") throw new Error(`${from.prefix}${source} is not a regular file.`);
  }
  return { source, described };
}

/**
 * Copy `sourceValue` on `from` to `targetValue` on `to`, with scp's rules: a destination that
 * is a directory, or ends with /, receives the source under its own name, unless
 * `noTargetDirectory`; a directory needs `recursive`. Returns how many entries were skipped:
 * links to directories, broken links and special files, which a directory copy does not follow
 * or recreate, links where `links` is "skip", and names that are not one entry's, which a device
 * could send.
 */
export async function copy(from: Side, sourceValue: string, to: Side, targetValue: string, options: CopyOptions = {}): Promise<number> {
  const { source, described } = await copySource(from, sourceValue, options);
  let skips = 0;
  const skip = (entry: string, reason: string) => { skips++; options.skipped?.(`${from.prefix}${entry}`, reason); };
  if (described.link && options.links === "skip") {
    skip(source, LINK_SKIPPED);
    return skips;
  }
  // A name from a listing, or the source's own, is one entry's, never a path: on either side's separators, nor on Windows a stream's name.
  const separators = from.paths.sep === "\\" || to.paths.sep === "\\" ? /[\\/:\0]/ : /[/\0]/;
  // A Windows destination cannot store some other names as given: it would lose the bytes to a device or store them under another name.
  const unstorable = (name: string) => to.paths.sep === "\\" && name !== "" && name !== "." && name !== ".." && !separators.test(name) && !partOfPath(name, "win32");
  const oneName = (name: string) => name !== "" && name !== "." && name !== ".." && !separators.test(name) && !unstorable(name);
  let target = to.resolve(targetValue);
  const existing = await relinked(() => to.stat(target));
  const word = (text: string) => pasteWord(text, process.platform === "win32" ? "pwsh" : "bash");
  const r = described.kind === "directory" ? " -r" : "";
  const there = to.prefix ? `on ${to.prefix.slice(0, -1)}` : "here";
  if (!options.noTargetDirectory && (to.directoryIntent(targetValue) || existing?.kind === "directory")) {
    const name = from.paths.basename(source);
    // No name (a root) and . name the source directory itself, whose entries then go into the destination.
    if (name !== "" && name !== "." && !oneName(name)) {
      // .., or a name a device chose that is a path here, as a Linux file named a\..\..\x.bat on Windows: the copy needs a name of its own.
      const named = `give the copy a name: cns cp${r} ${word(`${from.prefix}${source}`)} ${word(`${to.prefix}${to.paths.join(target, "NEWNAME")}`)}`;
      throw new Error(name === ".."
        ? `${strictlyPrintable(`${from.prefix}${source}`)} ends in .., which is no file's name. To copy what it holds into ${strictlyPrintable(`${to.prefix}${target}`)}: cns cp${r} -T ${word(`${from.prefix}${source}`)} ${word(`${to.prefix}${target}`)}; or ${named}`
        : unstorable(name)
          ? `${strictlyPrintable(name)} is a name Windows cannot store as given ${there} (${WINDOWS_NAMES}); ${named}`
          : `${strictlyPrintable(name)} is not one file's name ${there}; ${named}`);
    }
    target = to.paths.join(target, name);
  } else {
    // The name typed for the copy itself is written as given, so on Windows it must be one Windows stores: nul would take the bytes.
    const typed = to.paths.basename(target);
    if (unstorable(typed)) {
      const T = options.noTargetDirectory ? " -T" : "";
      throw new Error(`${strictlyPrintable(typed)} is a name Windows cannot store as given ${there} (${WINDOWS_NAMES}); give the copy another name: cns cp${r}${T} ${word(`${from.prefix}${source}`)} ${word(`${to.prefix}${to.paths.join(to.paths.dirname(target), "NEWNAME")}`)}`);
    }
    if (existing && (existing.kind === "directory") !== (described.kind === "directory")) {
      throw new Error(existing.kind === "directory"
        ? `Cannot copy a file over the directory ${to.prefix}${target}; move it away or name another destination.`
        : `${to.prefix}${target} exists and is not a directory.`);
    }
  }
  if (from === to) {
    const relative = from.paths.relative(source, target);
    if (relative === "") throw new Error(`${from.prefix}${source} and ${to.prefix}${target} are the same file.`);
    if (described.kind === "directory" && relative !== ".." && !relative.startsWith(`..${from.paths.sep}`) && !from.paths.isAbsolute(relative)) {
      throw new Error(`Cannot copy ${from.prefix}${source} into itself, ${to.prefix}${target}.`);
    }
  }
  await options.into?.(target, described);
  if (described.kind === "file") {
    options.progress?.total(described.size);
    await copyFile(from, source, described, to, target, options, skip);
    return skips;
  }
  const files = pool(options.parallel ?? PARALLEL_FILES);
  // Directories are walked in order and created before their entries; their files are copied a few at a time.
  const walk = async (directory: string, into: string): Promise<void> => {
    // A directory there that is a link, as in a copy merged into an existing one, would take this one's files elsewhere.
    if (options.links === "skip" && (await relinked(() => to.stat(into)))?.link) {
      skip(directory, `${to.prefix}${into} is a link, which this copy does not write through`);
      return;
    }
    let entries;
    try { entries = await relinked(() => from.list(directory)); }
    catch (error) {
      // A folder below the source that the device keeps from the files grant, as ~/.cns in a home folder, is passed over.
      if (directory === source || !isConfigRefusal(errorMessage(error))) throw error;
      skip(directory, CONFIG_SKIPPED);
      return;
    }
    await relinked(() => to.mkdir(into));
    if (entries.length >= MAX_DIRECTORY_ENTRIES) {
      throw new Error(`${from.prefix}${directory} has ${MAX_DIRECTORY_ENTRIES} entries or more; cns cp -r copies directories with fewer.`);
    }
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      // A name no file system holds is a device's own making: skipped, and shown cut, never used as a path.
      if (!listedName(entry.name)) {
        skip(`${directory}${from.paths.sep}${shorten(String(entry.name), MAX_NAME_LENGTH)}`, `a name longer than ${MAX_NAME_LENGTH} characters, which no file system holds`);
        continue;
      }
      const child = from.paths.join(directory, entry.name);
      if (!oneName(entry.name)) {
        skip(`${directory}${from.paths.sep}${entry.name}`, unstorable(entry.name) ? `a name Windows cannot store as given (${WINDOWS_NAMES})` : "not the name of one entry");
        continue;
      }
      // An earlier copy's partial file is not copied: there it would be taken for one of this copy's own.
      if (PART.test(entry.name)) { skip(child, "a partial copy that an earlier cns cp left"); continue; }
      const copyTo = to.paths.join(into, entry.name);
      if (entry.kind === "directory") { await walk(child, copyTo); continue; }
      if (entry.kind === "symlink" && options.links === "skip") { skip(child, LINK_SKIPPED); continue; }
      if (entry.kind === "file" || entry.kind === "symlink") {
        await files.add(async () => {
          // A link to a file is copied as the file; the mode is the target's.
          let current;
          try { current = await relinked(() => from.stat(child)); }
          catch (error) {
            if (!isConfigRefusal(errorMessage(error))) throw error;
            return skip(child, CONFIG_SKIPPED);
          }
          if (current?.kind === "file") return copyFile(from, child, current, to, copyTo, options, skip);
          if (!current) skip(child, entry.kind === "symlink" ? "a broken link" : "removed during the copy");
          else skip(child, current.kind === "directory" ? "a link to a directory, which is not followed" : "not a regular file");
        });
        continue;
      }
      skip(child, "not a regular file");
    }
  };
  try {
    await walk(source, target);
  } catch (error) {
    // Let the copies in flight finish before reporting, so nothing writes after this returns.
    await files.drain().catch(() => {});
    throw error;
  }
  await files.drain();
  return skips;
}
