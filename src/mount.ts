import path from "node:path";
import type { RpcStub } from "capnweb";
import { errorMessage } from "./errors.js";
import { MAX_DIRECTORY_ENTRIES, MAX_FILE_CHUNK_BYTES, MAX_WRITE_BYTES, partName, partOfPath, type DirectoryEntry, type FileChunk, type FileStat } from "./files.js";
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
/** Names Finder writes beside each file and in each folder: kept in memory, never on the device, whose own are hidden. */
export const finderName = (name: string) => name === ".DS_Store" || name.startsWith("._");
/** A partial copy's name (partName), which the drive never shows. */
const PART = /^\..+\.cns-part$/;

/** A Store over a paired device's folder `root`, through `use`. */
export function mountStore({ device, root, platform, use, say, keepMs = KEEP_MS }: MountOptions): Store {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const at = (names: string[]) => names.length ? paths.join(root, ...names) : root;
  const key = (names: string[]) => names.join("/");
  const said = new Set<string>();
  const once = (what: string, message: string) => { if (!said.has(what)) { said.add(what); say(message); } };
  /** A command that does on the device, with the shell grant, what the drive does not: in its shell's quoting. */
  const quote = (value: string) => platform === "win32" ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", `'\\''`)}'`;
  const run = (bash: string, powershell: string) => `cns run ${device} -- ${platform === "win32" ? powershell : bash}`;

  /** What a refusal from the device means for the client. */
  const failure = (error: unknown) => {
    if (error instanceof DavError) return error;
    const message = errorMessage(error);
    const status = /^ENOENT\b/.test(message) ? 404 : /^ENOTDIR\b/.test(message) ? 409 : /^EEXIST\b/.test(message) ? 412
      : /^(ENOSPC|EDQUOT)\b/.test(message) ? 507 : /^(EINVAL|ENAMETOOLONG)\b/.test(message) ? 400
      : /^(EACCES|EPERM|EISDIR|ENOTEMPTY|ELOOP|EROFS|EBUSY|ETXTBSY|EXDEV)\b|^Cannot replace|in the way of the partial copy/.test(message) ? 403 : 502;
    return new DavError(status, `${device}: ${message}`);
  };
  const call = <T>(operation: (files: MountFiles, info: Pick<ShellInfo, "features" | "version">) => PromiseLike<T>, again = false): Promise<T> =>
    use(operation, again).catch((error: unknown) => { throw failure(error); });
  const handshake = () => use((_, info) => Promise.resolve({ features: info.features ?? [], version: info.version }), true);

  // Each name the URL gives must be one the device can hold, and partial copies stay hidden.
  const checked = (names: string[]) => {
    for (const name of names) {
      if (PART.test(name)) throw new DavError(404, `${name} is a partial copy, which the drive does not show.`);
      if (!partOfPath(name, platform)) throw new DavError(400, `${JSON.stringify(name)} is not a name ${device} can hold.`);
    }
    return names;
  };

  // Stats and listings for KEEP_MS, dropped for what this mount changes.
  const kept = new Map<string, { until: number; value: Promise<unknown> }>();
  const cached = <T>(what: string, load: () => Promise<T>): Promise<T> => {
    const hit = kept.get(what);
    if (hit && hit.until > Date.now()) return hit.value as Promise<T>;
    const value = load();
    const held = { until: Date.now() + keepMs, value };
    kept.set(what, held);
    value.catch(() => { if (kept.get(what) === held) kept.delete(what); });
    return value;
  };
  const forget = (names: string[]) => {
    const [it, parent] = [key(names), key(names.slice(0, -1))];
    for (const each of [...kept.keys()]) {
      const named = each.slice(5);
      if (named === it || named.startsWith(`${it}/`) || each === `list:${parent}`) kept.delete(each);
    }
  };
  const look = (names: string[]) => cached(`stat:${key(names)}`, () => call<FileStat>((files) => plain(files.stat(at(names))), true)
    .catch((error: unknown) => { if (error instanceof DavError && (error.status === 404 || error.status === 409)) return undefined; throw error; }));

  /**
   * The device's stat of what `names` name, once each folder on the way was found a real one, all
   * asked at once; undefined when it, or a folder on the way, is missing. A link or a special file
   * on the way or at the end is 403: the device's calls would follow it out of the folder.
   */
  async function find(names: string[]): Promise<FileStat | undefined> {
    const seen = await Promise.all([[], ...names.map((_, index) => names.slice(0, index + 1))].map(look));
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
  const resource = (name: string, found: FileStat): Resource => ({ name, folder: found.kind === "directory", size: found.size, mtimeMs: found.mtimeMs });
  const existing = async (names: string[]) => {
    const found = await find(names);
    if (!found) throw new DavError(404, `There is nothing at ${at(names)} on ${device}.`);
    return found;
  };
  const folder = async (names: string[]) => {
    if ((await find(names))?.kind !== "directory") throw new DavError(409, `There is no folder ${at(names)} on ${device} to hold it.`);
  };

  // Finder's own files, in memory.
  const overlay = new Map<string, { data: Uint8Array; mtimeMs: number }>();
  let held = 0;
  const finders = (names: string[]) => names.length > 0 && finderName(names.at(-1)!);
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
  // One save per name at a time: the next waits for it, so the last to end wins, whole.
  const saving = new Map<string, Promise<unknown>>();

  return {
    async stat(names) {
      checked(names);
      if (finders(names)) {
        const file = overlay.get(key(names));
        return file && { name: names.at(-1)!, folder: false, size: file.data.byteLength, mtimeMs: file.mtimeMs };
      }
      const found = await find(names);
      return found && resource(names.at(-1) ?? "", found);
    },
    async list(names) {
      checked(names);
      const entries = await cached(`list:${key(names)}`, () => call<DirectoryEntry[]>((files) => plain(files.readdir(at(names))), true));
      if (entries.length >= MAX_DIRECTORY_ENTRIES) once(`full:${key(names)}`, `${at(names)} on ${device} holds ${MAX_DIRECTORY_ENTRIES} entries or more: the drive shows the first ${MAX_DIRECTORY_ENTRIES} that ${device} lists.`);
      // Links, pipes and devices are left out, and so are partial copies and the device's own ._ and .DS_Store files.
      const shown = entries.filter((each) => (each.kind === "file" || each.kind === "directory") && !PART.test(each.name) && !finderName(each.name) && partOfPath(each.name, platform));
      const found: Resource[] = [];
      for (let index = 0; index < shown.length; index += STATS_AT_ONCE) {
        const stats = await Promise.all(shown.slice(index, index + STATS_AT_ONCE).map((each) => look([...names, each.name])));
        stats.forEach((each, offset) => { if (each && !each.symlink && (each.kind === "file" || each.kind === "directory")) found.push(resource(shown[index + offset]!.name, each)); });
      }
      const prefix = names.length ? `${key(names)}/` : "";
      for (const [name, file] of overlay) {
        if (name.startsWith(prefix) && !name.slice(prefix.length).includes("/")) found.push({ name: name.slice(prefix.length), folder: false, size: file.data.byteLength, mtimeMs: file.mtimeMs });
      }
      return found;
    },
    async read(names, start, end) {
      checked(names);
      if (finders(names)) {
        const data = finderFile(names).data.subarray(start, end);
        return new ReadableStream({ start(controller) { controller.enqueue(data); controller.close(); } });
      }
      const file = at(names);
      const part = (offset: number, again: boolean) => call<FileChunk>((files) => plain(files.readFile(file, { offset, length: Math.min(MAX_FILE_CHUNK_BYTES, end - offset) })), again);
      let offset = start;
      // The first part before the headers go: a link that drops meanwhile is waited for, and the part read again.
      let next: Promise<FileChunk> | undefined = start < end ? Promise.resolve(await part(start, true)) : undefined;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!next) return controller.close();
          try {
            const chunk = await next;
            offset += chunk.data.byteLength;
            // Less than the headers promised: the client sees the read cut off, never a short file.
            if (!chunk.data.byteLength) throw new Error("it became shorter while it was read");
            controller.enqueue(chunk.data);
            // The next part is asked for while this one is sent.
            next = offset < end ? part(offset, false) : undefined;
            next?.catch(() => {});
          } catch (error) {
            next = undefined;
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
      const name = key(names);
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
      const itself = there !== undefined && key(from).toLowerCase() === key(to).toLowerCase();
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
        const why = `did not move ${at(from)} on ${device}: the drive moves a file or an empty folder, and this folder holds files. To move it, run: ${run(`mv -- ${quote(at(from))} ${quote(at(to))}`, `Move-Item -LiteralPath ${quote(at(from))} -Destination ${quote(at(to))}`)}`;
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
      const found = await existing(names);
      // ADR 0017 has not decided how a paired device's files are removed (its removeFile). Until it
      // has, a delete is refused with the command that does it with the shell grant; a device that
      // lists removeFile would then get it here, by root and name, as moveFile is.
      const recursive = found.kind === "directory";
      const command = run(`rm ${recursive ? "-r " : ""}-- ${quote(at(names))}`, `Remove-Item -LiteralPath ${quote(at(names))}${recursive ? " -Recurse" : ""}`);
      const why = `did not delete ${at(names)} on ${device}: cns mount does not delete files yet. To delete it, run: ${command}`;
      say(why);
      throw new DavError(403, why);
    },
    async touch(names, mtimeMs) {
      checked(names);
      if (finders(names)) { finderFile(names).mtimeMs = mtimeMs; return; }
      await existing(names);
      await call((files) => files.setModified(at(names), mtimeMs));
      forget(names);
    },
  };
}
