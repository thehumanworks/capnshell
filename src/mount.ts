import path from "node:path";
import type { RpcStub } from "capnweb";
import { errorMessage } from "./errors.js";
import { isConfigRefusal } from "./files-grant-rules.js";
import { listedName, MAX_DIRECTORY_ENTRIES, MAX_FILE_CHUNK_BYTES, MAX_WRITE_BYTES, partName, partOfPath, type DirectoryEntry, type FileChunk, type FileStat } from "./files.js";
import type { ShellApi, ShellInfo } from "./shell.js";
import { plain } from "./terminal.js";
import { describeVersion } from "./version.js";
import { DavError, type Resource, type Store } from "./webdav.js";

/*
 * cns mount's drive over a paired device's files calls (docs/adr/0018-mount.md): the calls cns cp
 * makes, each checked against the files grant there, and moveFile for a rename. This side checks
 * names and links, keeps listings for a moment, saves through partial copies and keeps Finder's
 * own files in memory.
 */

/** The calls a mount makes on the device. */
export type MountFiles = Pick<RpcStub<ShellApi>, "stat" | "readdir" | "readFile" | "writeFileAt" | "renameFile" | "mkdir" | "setModified" | "moveFile">;
/**
 * Make `call` over the link to the device, once there is one (commands/mount.ts), with that link's
 * handshake. `again`: it changes nothing, so it is made again on a new link when its own dropped.
 */
export type Use = <T>(call: (files: MountFiles, info: Pick<ShellInfo, "features" | "version">) => PromiseLike<T>, again?: boolean) => Promise<T>;

export interface MountOptions {
  /** The device's name here. */
  device: string;
  /** The folder on the device, as an absolute path there. */
  root: string;
  /** The device's platform, whose names and separators its paths have. */
  platform: string;
  use: Use;
  /** Say a line on stderr. */
  say(message: string): void;
  /** How long a stat or listing is kept, for tests. */
  keepMs?: number;
}

/** How long a stat or a listing is kept: Finder asks for a folder many times a second. */
const KEEP_MS = 2000;
/** Stats in flight at once for one listing. */
const STATS_AT_ONCE = 64;
/** What Finder's own files may hold in the mount's memory. */
const OVERLAY_FILE_BYTES = 1024 * 1024;
const OVERLAY_BYTES = 16 * 1024 * 1024;
/**
 * Names Finder writes beside each file and in each folder: from Finder, kept in memory and never
 * on the device, whose own are hidden from it. `folds`: the device takes names that differ only in
 * case for one.
 */
export const finderName = (name: string, folds = false) => (folds ? name.toLowerCase() === ".ds_store" : name === ".DS_Store") || name.startsWith("._");
/** Finder, by its User-Agent: WebDAVFS, or WebDAVLib on recent macOS. */
export const finderAgent = (userAgent: string | null) => /\bWebDAV(FS|Lib)\//.test(userAgent ?? "");
/** A partial copy's name (partName), which the drive never shows, in any case: a folder on any device may take two cases for one. */
const PART = /^\..+\.cns-part$/i;

/** The quoting a line is written in: a POSIX shell's (bash, zsh) or PowerShell's. */
export type Shell = "Bash" | "PowerShell";
/** The shell a line is pasted into here: fish quotes as bash does, but reads \\ and \' inside single quotes. */
export type LocalShell = Shell | "Fish";
/**
 * One word for `shell`: as it is where no character in it means anything there, else in single
 * quotes, inside which neither reads anything. `always`: quoted even so, as a PowerShell string
 * passed to a .NET method must be.
 */
function word(value: string, shell: Shell, always = false): string {
  if (!always && (shell === "Bash" ? /^[\w./:@%+=,-]+$/ : /^[\w./\\:-]+$/).test(value) && !value.startsWith("-")) return value;
  // PowerShell also ends a string at the typographic single quotes; doubling escapes each.
  return shell === "Bash" ? `'${value.replaceAll("'", "'\\''")}'` : `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

/** A word for the device's shell; `always` quoted. */
export type Quote = (value: string, always?: boolean) => string;

/**
 * The command a device on `platform` runs to move `from` to `to`, for runLine: on Windows,
 * Directory.Move, which reads no wildcards, and whose arguments are PowerShell strings.
 */
export const moveCommand = (platform: string, from: string, to: string) => (quote: Quote) => platform === "win32"
  ? `[System.IO.Directory]::Move(${quote(from, true)}, ${quote(to, true)})` : `mv -- ${quote(from)} ${quote(to)}`;
/** The command a device on `platform` runs to delete `target`, with all it holds when it is a `folder`, for runLine. */
export const removeCommand = (platform: string, target: string, folder: boolean) => (quote: Quote) => platform === "win32"
  ? `Remove-Item -LiteralPath ${quote(target)}${folder ? " -Recurse" : ""}` : `rm ${folder ? "-r " : ""}-- ${quote(target)}`;

/**
 * The shell a line pasted here meets: PowerShell on Windows, unless a POSIX shell runs there, as
 * Git Bash, MSYS2 and Cygwin do (MSYSTEM, or a SHELL that names one); elsewhere bash or zsh, or
 * fish where SHELL names it.
 */
export function localShell(platform: string = process.platform, env: Record<string, string | undefined> = process.env): LocalShell {
  if (/(^|[\\/])fish(\.exe)?$/i.test(env.SHELL ?? "")) return "Fish";
  return platform === "win32" && !env.MSYSTEM && !/(^|[\\/])(ba|da|k|mk|z)?sh(\.exe)?$/i.test(env.SHELL ?? "") ? "PowerShell" : "Bash";
}

/**
 * The line to paste here that does on `device`, with cns run and the shell grant, what the drive
 * does not: `command` is written with `quote`, a word for the device's shell, and the whole of it
 * is one word for `here`, this device's shell, which cns run hands to the device's shell as it is.
 * Undefined where no line would do exactly that: a name with control or format characters, which
 * stderr cannot show as they are, a " for PowerShell here, which Windows PowerShell 5.1 passes
 * to a program unescaped, or a backslash for fish, which reads one inside single quotes.
 */
export function runLine(device: string, platform: string, command: (quote: Quote) => string, here: LocalShell = localShell()): string | undefined {
  const line = command((value, always) => word(value, platform === "win32" ? "PowerShell" : "Bash", always));
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line) || (here === "PowerShell" && line.includes('"')) || (here === "Fish" && line.includes("\\"))) return undefined;
  return `cns run ${device} -- ${word(line, here === "PowerShell" ? "PowerShell" : "Bash")}`;
}

/** A device's drive (mountStore), which also says how to delete a file there, as it does not. */
export interface MountView extends Store {
  /** How to delete what `names` name: `To delete it, run: LINE` (as a refused DELETE says it). */
  deleting(names: string[]): Promise<string>;
}

/**
 * The drive over a paired device's folder `root`, through `use`: as Finder sees it, with its own
 * files in memory, or as any other client, which sees and writes the device's own.
 */
export function mountStore({ device, root, platform, use, say, keepMs = KEEP_MS }: MountOptions): (finder: boolean) => MountView {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const at = (names: string[]) => names.length ? paths.join(root, ...names) : root;
  const key = (names: string[]) => names.join("/");
  // A Mac's and Windows' file systems take A.txt and a.txt for one file, as they usually are, and so
  // may a folder on any device (WSL's /mnt/c, ext4 casefold, FAT or NTFS drives on Linux). Names in
  // any case and form only serialize saves and drop what was kept, which never vouches for a path.
  const folds = platform === "darwin" || platform === "win32";
  const fold = (text: string) => text.normalize("NFC").toLowerCase();
  const isPart = (name: string) => PART.test(name);
  const said = new Set<string>();
  const once = (what: string, message: string) => { if (!said.has(what)) { said.add(what); say(message); } };
  /** What to run instead, as `To delete it, run: LINE`, or where no line is safe to paste, to do it on the device. */
  const instead = (what: string, command: (quote: Quote) => string) => {
    const line = runLine(device, platform, command);
    return line ? `To ${what}, run: ${line}` : `Its name cannot be written on a command line here as it is: ${what} on ${device} itself.`;
  };

  /** What a refusal from the device means for the client. */
  const failure = (error: unknown) => {
    if (error instanceof DavError) return error;
    const message = errorMessage(error);
    const status = /^ENOENT\b/.test(message) ? 404 : /^ENOTDIR\b/.test(message) ? 409 : /^EEXIST\b/.test(message) ? 412
      : /^(ENOSPC|EDQUOT)\b/.test(message) ? 507 : /^(EINVAL|ENAMETOOLONG)\b/.test(message) ? 400
      : /^(EACCES|EPERM|EISDIR|ENOTEMPTY|ELOOP|EROFS|EBUSY|ETXTBSY|EXDEV)\b|^Cannot replace|in the way of the partial copy|^Permission denied/.test(message) ? 403 : 502;
    return new DavError(status, `${device}: ${message}`);
  };
  const call = <T>(operation: (files: MountFiles, info: Pick<ShellInfo, "features" | "version">) => PromiseLike<T>, again = false): Promise<T> =>
    use(operation, again).catch((error: unknown) => { throw failure(error); });
  const handshake = () => use((_, info) => Promise.resolve({ features: info.features ?? [], version: info.version }), true);

  // Each name the URL gives must be one the device can hold, and partial copies stay hidden.
  const checked = (names: string[]) => {
    for (const name of names) {
      if (isPart(name)) throw new DavError(404, `${name} is a partial copy, which the drive does not show.`);
      if (!partOfPath(name, platform)) throw new DavError(400, `${JSON.stringify(name)} is not a name ${device} can hold.`);
    }
    return names;
  };

  // Stats and listings for KEEP_MS, dropped for what this mount changes, and once past it.
  const kept = new Map<string, { until: number; value: Promise<unknown> }>();
  let swept = Date.now();
  const cached = <T>(what: string, load: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    if (now - swept > keepMs) {
      swept = now;
      for (const [each, entry] of kept) if (entry.until <= now) kept.delete(each);
    }
    const hit = kept.get(what);
    if (hit && hit.until > now) return hit.value as Promise<T>;
    const value = load();
    const held = { until: Date.now() + keepMs, value };
    kept.set(what, held);
    value.catch(() => { if (kept.get(what) === held) kept.delete(what); });
    return value;
  };
  // Kept by the exact name, as a volume that tells cases apart may hold a folder and a link that
  // differ only in case; dropped in any case, so a change to A.txt also drops what a.txt had.
  const forget = (names: string[]) => {
    const [it, parent] = [fold(key(names)), fold(key(names.slice(0, -1)))];
    for (const each of [...kept.keys()]) {
      const named = fold(each.slice(5));
      if (named === it || named.startsWith(`${it}/`) || (each.startsWith("list:") && named === parent)) kept.delete(each);
    }
  };
  /** The device's stat of `names`, kept; `fresh`, asked again. */
  const look = (names: string[], fresh = false) => {
    if (fresh) kept.delete(`stat:${key(names)}`);
    return cached(`stat:${key(names)}`, () => call<FileStat>((files) => plain(files.stat(at(names))), true)
      .catch((error: unknown) => { if (error instanceof DavError && (error.status === 404 || error.status === 409)) return undefined; throw error; }));
  };

  /**
   * The device's stat of what `names` name, once each folder on the way was found a real one, all
   * asked at once; undefined when it, or a folder on the way, is missing. A link or a special file
   * on the way or at the end is 403: the device's calls would follow it out of the folder.
   * `fresh`: what `names` name is asked again; the folders on the way may be the ones kept.
   */
  async function find(names: string[], fresh = false): Promise<FileStat | undefined> {
    const seen = await Promise.all([[], ...names.map((_, index) => names.slice(0, index + 1))].map((each, index) => look(each, fresh && index === names.length)));
    for (const [index, found] of seen.entries()) {
      if (!found) return undefined;
      // The root may be a link, as the folder cns cp reads may be; nothing below it is followed.
      if (index && (found.symlink || (found.kind !== "file" && found.kind !== "directory"))) {
        throw new DavError(403, `${at(names.slice(0, index))} on ${device} is ${found.symlink ? "a link" : "not a file or a folder"}, which the drive does not follow or show.`);
      }
      if (index < seen.length - 1 && found.kind !== "directory") return undefined;
    }
    return seen.at(-1);
  }
  /** What the device's stat says, as the drive shows it: a size or time that is not one is not shown. */
  const resource = (name: string, found: FileStat): Resource => {
    const { size, mtimeMs } = found;
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(mtimeMs) || Math.abs(mtimeMs) > 8.64e15) {
      throw new DavError(502, `${device} gave a size or time for ${name} that is not one.`);
    }
    return { name, folder: found.kind === "directory", size, mtimeMs: Math.floor(mtimeMs) };
  };
  const existing = async (names: string[]) => {
    const found = await find(names);
    if (!found) throw new DavError(404, `There is nothing at ${at(names)} on ${device}.`);
    return found;
  };
  // ADR 0017 has not decided how a paired device's files are removed (its removeFile). Until it
  // has, a delete is refused with the command that does it with the shell grant; a device that
  // lists removeFile would then get it here, by root and name, as moveFile is.
  const deleting = async (names: string[]) => instead("delete it", removeCommand(platform, at(names), (await existing(names)).kind === "directory"));
  const folder = async (names: string[]) => {
    if ((await find(names))?.kind !== "directory") throw new DavError(409, `There is no folder ${at(names)} on ${device} to hold it.`);
  };

  // Finder's own files, in memory.
  const overlay = new Map<string, { data: Uint8Array; mtimeMs: number }>();
  let held = 0;
  const finderFile = (names: string[]) => {
    const file = overlay.get(key(names));
    if (!file) throw new DavError(404, `There is no ${names.at(-1)} here.`);
    return file;
  };
  async function keep(names: string[], body: ReadableStream<Uint8Array> | null, check?: (found: Resource | undefined) => void): Promise<boolean> {
    await folder(names.slice(0, -1));
    const old = overlay.get(key(names));
    check?.(old && { name: names.at(-1)!, folder: false, size: old.data.byteLength, mtimeMs: old.mtimeMs });
    const full = () => new DavError(507, `Finder's ._ and .DS_Store files stay in cns mount's memory, at most 1 MiB each and 16 MiB in all, and never reach ${device}: this one does not fit.`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (body) for await (const chunk of body) {
      if ((size += chunk.byteLength) > OVERLAY_FILE_BYTES) throw full();
      chunks.push(chunk);
    }
    if (held - (old?.data.byteLength ?? 0) + size > OVERLAY_BYTES) throw full();
    held += size - (old?.data.byteLength ?? 0);
    overlay.set(key(names), { data: new Uint8Array(Buffer.concat(chunks)), mtimeMs: Date.now() });
    return !old;
  }

  /** A save: into the partial copy beside the file, 4 MiB per call, then put in place whole (ADR 0013). */
  async function save(names: string[], body: ReadableStream<Uint8Array> | null, check?: (found: Resource | undefined) => void): Promise<boolean> {
    try { return await saved(names, body, check); }
    catch (error) {
      // What went missing once the save began, its partial copy or its folder, was taken by another writer: never a 404 for the name saved.
      if (!(error instanceof DavError && error.status === 404)) throw error;
      forget(names);
      throw new DavError(409, `Another program changed ${at(names.slice(0, -1))} on ${device} while ${names.at(-1)} was saved there, so it was not saved: save it again.`);
    }
  }
  async function saved(names: string[], body: ReadableStream<Uint8Array> | null, check?: (found: Resource | undefined) => void): Promise<boolean> {
    const parent = names.slice(0, -1);
    await folder(parent);
    const current = await find(names);
    if (current?.kind === "directory") throw new DavError(405, `${at(names)} on ${device} is a folder.`);
    const file = at(names);
    const part = paths.join(at(parent), partName(names.at(-1)!));
    const { features, version } = await handshake();
    let target = file;
    if (features.includes("renameFile")) target = part;
    else {
      once("in place", `${device} runs ${describeVersion(version)}, which cannot put a save in place whole, so saves are written in place there, and one cut off leaves the file half written; update it: cns upgrade ${device}`);
      check?.(current && resource(names.at(-1)!, current));
    }
    let offset = 0;
    const flush = async (data: Uint8Array) => {
      const first = { offset: 0, truncate: true, mode: 0o666 };
      // `part` only where it is one: a cns without renameFile refuses an option it does not know.
      const partial = target === part ? { part: true } : {};
      try { await call((files) => files.writeFileAt(target, data, offset ? { offset, ...partial } : { ...first, ...partial })); }
      catch (error) {
        // No partial copy can be made there, as in a folder this user may not write that holds a file it may: in place, as by cns cp.
        if (target !== part || offset || !(error instanceof DavError && /: (EACCES|EPERM)\b|in the way of the partial copy/.test(error.message))) throw error;
        say(`saved ${file} on ${device} in place, as no partial copy can be made beside it (${error.message})`);
        check?.(current && resource(names.at(-1)!, current));
        target = file;
        await call((files) => files.writeFileAt(target, data, first));
      }
      offset += data.byteLength;
    };
    let pending: Uint8Array[] = [];
    let size = 0;
    if (body) for await (const chunk of body) {
      pending.push(chunk);
      size += chunk.byteLength;
      while (size >= MAX_WRITE_BYTES) {
        const all = Buffer.concat(pending);
        await flush(new Uint8Array(all.buffer, all.byteOffset, MAX_WRITE_BYTES));
        pending = [all.subarray(MAX_WRITE_BYTES)];
        size -= MAX_WRITE_BYTES;
      }
    }
    if (size || !offset) await flush(new Uint8Array(Buffer.concat(pending)));
    if (target === part) {
      if (check) check(await call<FileStat>((files) => plain(files.stat(file))).then((found) => resource(names.at(-1)!, found), (error: unknown) => {
        if (error instanceof DavError && error.status === 404) return undefined;
        throw error;
      }));
      await call((files) => files.renameFile(part, file, { size: offset }));
    }
    forget(names);
    return !current;
  }
  // One save per name, in any case, at a time: the next waits for it, so the last to end wins, whole.
  const saving = new Map<string, Promise<unknown>>();

  const view = (finder: boolean): MountView => {
    const finders = (names: string[]) => finder && names.length > 0 && finderName(names.at(-1)!, folds);
    return {
      async stat(names, fresh) {
        checked(names);
        if (finders(names)) {
          const file = overlay.get(key(names));
          return file && { name: names.at(-1)!, folder: false, size: file.data.byteLength, mtimeMs: file.mtimeMs };
        }
        const found = await find(names, fresh);
        return found && resource(names.at(-1) ?? "", found);
      },
      async list(names) {
        checked(names);
        const entries = await cached(`list:${key(names)}`, () => call<DirectoryEntry[]>((files) => plain(files.readdir(at(names))), true));
        if (entries.length >= MAX_DIRECTORY_ENTRIES) once(`full:${key(names)}`, `${at(names)} on ${device} holds ${MAX_DIRECTORY_ENTRIES} entries or more: the drive shows the first ${MAX_DIRECTORY_ENTRIES} that ${device} lists.`);
        // Links, pipes and devices are left out, and so are partial copies, names no file system holds and, from Finder, the device's own ._ and .DS_Store files.
        const shown = entries.filter((each) => listedName(each.name) && (each.kind === "file" || each.kind === "directory") && !isPart(each.name) && !(finder && finderName(each.name, folds)) && partOfPath(each.name, platform));
        const found: Resource[] = [];
        for (let index = 0; index < shown.length; index += STATS_AT_ONCE) {
          // What the device does not describe, as its cns configuration folder in a home folder, is not shown.
          const stats = await Promise.all(shown.slice(index, index + STATS_AT_ONCE).map((each) => look([...names, each.name])
            .catch((error: unknown) => { if (error instanceof DavError && isConfigRefusal(error.message)) return undefined; throw error; })));
          stats.forEach((each, offset) => { if (each && !each.symlink && (each.kind === "file" || each.kind === "directory")) found.push(resource(shown[index + offset]!.name, each)); });
        }
        const prefix = names.length ? `${key(names)}/` : "";
        if (finder) for (const [name, file] of overlay) {
          if (name.startsWith(prefix) && !name.slice(prefix.length).includes("/")) found.push({ name: name.slice(prefix.length), folder: false, size: file.data.byteLength, mtimeMs: file.mtimeMs });
        }
        return found;
      },
      async read(names, start, end, expected) {
        checked(names);
        if (finders(names)) {
          const data = finderFile(names).data.subarray(start, end);
          return new ReadableStream({ start(controller) { controller.enqueue(data); controller.close(); } });
        }
        const file = at(names);
        const part = (offset: number, again: boolean) => call<FileChunk>((files) => plain(files.readFile(file, { offset, length: Math.min(MAX_FILE_CHUNK_BYTES, end - offset) })), again);
        /** Whether a part is of the file the headers promised: of its size, and not empty before its end. */
        const whole = (chunk: FileChunk) => chunk.data instanceof Uint8Array && chunk.data.byteLength > 0 && chunk.data.byteLength <= end - offset && chunk.size === expected.size;
        let offset = start;
        // The first part before the headers go: a link that drops meanwhile is waited for, and the part read again.
        let next: Promise<FileChunk> | undefined = start < end ? Promise.resolve(await part(start, true)) : undefined;
        if (next && !whole(await next)) {
          forget(names);
          throw new DavError(503, `${file} on ${device} changed as it was read: read it again.`, { "Retry-After": "1" });
        }
        let parts = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!next) return controller.close();
            try {
              const chunk = await next;
              // Another size than the headers promised: the client sees the read cut off, never a mix of two files.
              if (!whole(chunk)) throw new Error("it changed while it was read");
              offset += chunk.data.byteLength;
              parts++;
              // The last of several parts goes once the file is still the one the read began with, also where it kept its size.
              if (offset >= end && parts > 1) {
                const now = await look(names, true);
                if (!now || now.size !== expected.size || Math.floor(now.mtimeMs) !== expected.mtimeMs) throw new Error("it changed while it was read");
              }
              controller.enqueue(chunk.data);
              // The next part is asked for while this one is sent.
              next = offset < end ? part(offset, false) : undefined;
              next?.catch(() => {});
            } catch (error) {
              next = undefined;
              forget(names);
              say(`a read of ${file} on ${device} was cut off: ${errorMessage(error)}`);
              // With no reason, so Bun says nothing of its own.
              controller.error();
            }
          },
          cancel() { next = undefined; },
        }, { highWaterMark: 0 });
      },
      async write(names, body, check) {
        checked(names);
        if (!names.length) throw new DavError(405, "The drive's root is a folder.");
        if (finders(names)) return await keep(names, body, check);
        const name = fold(key(names));
        const turn = (saving.get(name) ?? Promise.resolve()).catch(() => {}).then(() => save(names, body, check));
        saving.set(name, turn);
        try { return await turn; } finally { if (saving.get(name) === turn) saving.delete(name); }
      },
      async mkdir(names) {
        checked(names);
        if (!names.length) throw new DavError(405, "The drive's root is a folder already.");
        if (finders(names)) throw new DavError(403, `${names.at(-1)} is a name Finder keeps for its own files.`);
        await folder(names.slice(0, -1));
        if (await find(names)) throw new DavError(405, `${at(names)} on ${device} exists already.`);
        await call((files) => files.mkdir(at(names)));
        forget(names);
      },
      async move(from, to, overwrite) {
        checked(from);
        checked(to);
        if (!from.length || !to.length) throw new DavError(403, "The drive's root stays where it is.");
        if (finders(from) || finders(to)) {
          if (!finders(from) || !finders(to)) throw new DavError(403, `Finder's ._ and .DS_Store files stay in cns mount's memory: they are not renamed to or from other names.`);
          const file = finderFile(from);
          const replaced = overlay.get(key(to));
          if (replaced && !overwrite) throw new DavError(412, `${to.at(-1)} exists already.`);
          held -= replaced?.data.byteLength ?? 0;
          overlay.delete(key(from));
          overlay.set(key(to), file);
          return replaced !== undefined;
        }
        const source = await existing(from);
        await folder(to.slice(0, -1));
        const there = await find(to);
        // Another case of its own name, on a device that takes the two for one.
        const itself = there !== undefined && folds && fold(key(from)) === fold(key(to));
        if (there && !itself && !overwrite) throw new DavError(412, `${at(to)} on ${device} exists already.`);
        if (there?.kind === "directory" && !itself) throw new DavError(403, `${at(to)} on ${device} is a folder, which a move does not replace.`);
        const { features, version } = await handshake();
        if (!features.includes("moveFile")) {
          const why = `${device} runs ${describeVersion(version)}, which cannot rename or move files; update it: cns upgrade ${device}`;
          once("moveFile", why);
          throw new DavError(403, why);
        }
        try { await call((files) => files.moveFile(root, key(from), key(to), { overwrite })); }
        catch (error) {
          if (!(error instanceof DavError && /: ENOTEMPTY\b/.test(error.message))) throw error;
          const why = `did not move ${at(from)} on ${device}: the drive moves a file or an empty folder, and this folder holds files. ${instead("move it", moveCommand(platform, at(from), at(to)))}`;
          say(why);
          throw new DavError(403, why);
        } finally {
          forget(from);
          forget(to);
        }
        // Finder's files in a folder moved go with it.
        if (source.kind === "directory") {
          for (const [name, file] of [...overlay]) {
            if (!name.startsWith(`${key(from)}/`)) continue;
            overlay.delete(name);
            overlay.set(`${key(to)}${name.slice(key(from).length)}`, file);
          }
        }
        return there !== undefined && !itself;
      },
      async remove(names) {
        checked(names);
        if (finders(names)) {
          held -= finderFile(names).data.byteLength;
          overlay.delete(key(names));
          return;
        }
        if (!names.length) throw new DavError(403, "The drive's root stays.");
        const why = `did not delete ${at(names)} on ${device}: cns mount does not delete files yet. ${await deleting(names)}`;
        say(why);
        throw new DavError(403, why);
      },
      async deleting(names) {
        checked(names);
        // Finder's own are in memory here, not on the device, whose own may have the same name.
        if (finders(names)) { finderFile(names); return "The drive deletes this one, as Finder's own files are in its memory."; }
        return await deleting(names);
      },
      async touch(names, mtimeMs) {
        checked(names);
        if (finders(names)) { finderFile(names).mtimeMs = mtimeMs; return; }
        await existing(names);
        await call((files) => files.setModified(at(names), mtimeMs));
        forget(names);
      },
    };
  };
  const views = [view(false), view(true)];
  return (finder) => views[Number(finder)]!;
}

/** A paired device's folder on a drive of several (devicesStore), as commands/mount.ts keeps it. */
export interface DeviceFolder {
  /** When its link came up, while it has one: the drive's top level lists only such folders. */
  readonly since: number | undefined;
  /** Its folder as Finder or another client sees it (mountStore); throws a DavError that says why when it cannot be used now. */
  view(finder: boolean): MountView;
}

/**
 * The drive of cns mount --all: at its top level a folder for each device in `folders`, by its
 * name here, while it has a link, and each that device's own drive (mountStore). The top level is
 * read-only: nothing is saved or made there, and no device's folder is renamed or deleted. Its
 * time is that of the last change to the folders it lists, so a client that keeps a listing asks
 * again. A move between two devices' folders is 502, as RFC 4918 answers a move to another server,
 * so nothing is half moved; a copy reads from one and saves on the other, whole, as any save.
 */
export function devicesStore(folders: () => ReadonlyMap<string, DeviceFolder>): (finder: boolean) => Store {
  const top = (what: string) => new DavError(403, `${what}: the drive's top level is a folder for each device, which stays as it is. Save, make folders and move files inside those.`);
  let shown: string | undefined;
  let changed = Date.now();
  /** The folders the top level lists now, those with a link; once they are not the ones it listed before, its time is now. */
  const listed = () => {
    const now = [...folders()].filter(([, folder]) => folder.since !== undefined);
    const names = now.map(([name]) => name).sort().join("/");
    if (names !== shown) [shown, changed] = [names, Date.now()];
    return now;
  };
  const view = (finder: boolean): Store => {
    /** The drive of the device whose folder `names` start with, and the names inside it; undefined for a name that is no device's here. */
    const inside = (names: string[]) => {
      const folder = folders().get(names[0]!);
      return folder && { store: folder.view(finder), rest: names.slice(1) };
    };
    /** As inside, for a request that needs the device: one that is not on the drive is `status`. */
    const within = (names: string[], status = 404) => {
      const found = inside(names);
      if (!found) throw new DavError(status, `There is no device ${names[0]} on this drive: its top level has a folder for each device it holds.`);
      return found;
    };
    return {
      async stat(names, fresh) {
        if (!names.length) {
          listed();
          return { name: "", folder: true, size: 0, mtimeMs: changed };
        }
        const found = inside(names);
        return found && await found.store.stat(found.rest, fresh);
      },
      async list(names) {
        if (!names.length) return listed().map(([name, folder]) => ({ name, folder: true, size: 0, mtimeMs: folder.since! }));
        const { store, rest } = within(names);
        return await store.list(rest);
      },
      async read(names, start, end, expected) {
        const { store, rest } = within(names);
        return await store.read(rest, start, end, expected);
      },
      async write(names, body, check) {
        if (names.length < 2) throw top(`/${names.join("/")} is not saved`);
        const { store, rest } = within(names, 409);
        return await store.write(rest, body, check);
      },
      async mkdir(names) {
        if (names.length < 2) throw top(`/${names.join("/")} is not made`);
        const { store, rest } = within(names, 409);
        await store.mkdir(rest);
      },
      async move(from, to, overwrite) {
        if (from.length < 2 || to.length < 2) throw top(`/${from.join("/")} is not moved`);
        const { store, rest } = within(from);
        if (from[0] !== to[0]) throw new DavError(502, `cns mount moves files within one device's folder, so nothing is half moved: copy ${from.at(-1)} to ${to[0]}, which the drive does, then delete the original. ${await store.deleting(rest)}`);
        return await store.move(rest, to.slice(1), overwrite);
      },
      async remove(names) {
        if (names.length < 2) throw top(`/${names.join("/")} is not deleted`);
        const { store, rest } = within(names);
        await store.remove(rest);
      },
      async touch(names, mtimeMs) {
        if (!names.length) throw top("/ keeps its time");
        const { store, rest } = within(names);
        await store.touch(rest, mtimeMs);
      },
    };
  };
  const views = [view(false), view(true)];
  return (finder) => views[Number(finder)]!;
}
