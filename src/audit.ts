import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, renameSync, writeSync, type Stats } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { configDirectory, isPrivateFile } from "./config.js";
import { errorMessage } from "./errors.js";

/*
 * The audit log: one JSON line for each thing a paired device did on this device, which the
 * daemon appends to audit.log in the configuration directory (granted-shell.ts writes them), and
 * for each check of cns upgrade --auto, which the daemon makes on its own (auto-upgrade.ts), and
 * for each read of a secret's value on this device, which the process that reads it writes
 * before it opens the value (secret-reads.ts). It keeps command lines, paths, session names,
 * secret names and process names, never file contents, typed input, environment variables or
 * secret values.
 */

/**
 * What an entry records. file.stat and file.list appear only for a refusal by the configuration
 * folder's rules (files-grant.ts); secret.read is a read of a secret's value on this device itself
 * (secret-reads.ts), whoever asked.
 */
export type AuditAction = "run" | "terminal" | "session.start" | "session.attach" | "session.end" | "session.kill" | "file.read" | "file.write" | "file.mkdir" | "file.hash" | "file.rename" | "file.move" | "file.stat" | "file.list" | "skill.read" | "port.forward" | "net.proxy" | "mesh.join" | "upgrade" | "secret.read";

export interface AuditEntry {
  /** When it started, as an ISO time. */
  start: string;
  /** When it ended, for a command, a terminal, a session's end and a forward. */
  end?: string;
  /**
   * "start" on the line a command, terminal or forward gets as it starts. The line that ends it follows,
   * with the same action, target and start; without one, it is still running or its daemon stopped.
   */
  phase?: "start";
  /** Shared by a command's, terminal's or forward's start line and the line that ends it. */
  id?: string;
  /** The device's name on this device, when it acted; "this device" for what the daemon did on its own, such as an upgrade. */
  peer: string;
  /** The device's key fingerprint, which a rename does not change. */
  fingerprint: string | null;
  action: AuditAction;
  /** The command line, path, session name, skill/file, localhost:PORT, "local networks" for a proxy, or the mesh a device joined. */
  target: string;
  /** Where file.move put what `target` named. */
  to?: string;
  /** Where a program ran, when the device chose. */
  cwd?: string;
  /** The program a session started; none for a login shell. */
  command?: string;
  /** The mesh secrets a program got here, by name. */
  secrets?: string[];
  /** The names of the variables the device gave a program, such as secrets cns run --secret opened there; never their values. */
  variables?: string[];
  exitCode?: number | null;
  signal?: string;
  timedOut?: boolean;
  /** On a forward's or a proxy's end line: the TCP connections it carried, the bytes the device sent on them, and those that came back. */
  connections?: number;
  bytesIn?: number;
  bytesOut?: number;
  /** On a proxy's end line: how many destinations it refused, and the first 16 distinct HOST:PORT it reached. */
  refused?: number;
  destinations?: string[];
  /** Why it failed, such as a grant the device lacks. */
  error?: string;
  /** For secret.read: the secret's mesh; `target` is its name. */
  mesh?: string;
  /** For secret.read: what the value was read for: get, run, remote-run (cns run --secret), tool (a program a paired device started here), inject, send or broker (a request cns run --broker passed on). */
  purpose?: string;
  /** For secret.read: the process that read it, then the one that started that one, and so on up; "unknown" where the system tells nothing. */
  callers?: { pid: number; name: string }[];
  /** How an upgrade's check ended: upgraded, current, skipped, left alone or failed; for secret.read, released or refused. */
  outcome?: string;
  /** Why an upgrade's check skipped it or left it alone. */
  reason?: string;
}
export type AuditLog = (entry: AuditEntry) => void;

/** Past this size the log moves to audit.log.1, replacing the one there, so the two take at most twice this. */
export const AUDIT_MAX_BYTES = 10 * 1024 * 1024;
/** Characters kept of one value: as many as a command holds, so that a few long values cannot push the rest out. */
const MAX_FIELD = 8192;

/** `value` cut to `limit` characters, marked when it was cut. */
export function clip(value: string, limit = MAX_FIELD): string {
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

export function auditPath(): string { return path.join(configDirectory(), "audit.log"); }

const notPrivate = (file: string) => new Error(`The audit log must be a private file owned by your user: ${file}. To make it one, run: chmod 600 ${file}`);

/** Open the log to append to it, created private when it is missing, and say how large it is. */
function openLog(file: string): { fd: number; size: number } {
  const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  const stat = fstatSync(fd);
  if (isPrivateFile(stat)) return { fd, size: stat.size };
  closeSync(fd);
  throw notPrivate(file);
}

/** Whether the file ends in the middle of a line, as when a write was cut short. */
function cutShort(fd: number, size: number): boolean {
  const last = Buffer.alloc(1);
  return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
}

/**
 * Append `entry` to the audit log at `file`, first moving the log whole to FILE.1 when the entry
 * would take it past `maxBytes`, and throw when it cannot be written, all of it: a secret's value
 * is read here only once its entry is written (secret-reads.ts). One line, appended with O_APPEND,
 * so that several processes may write the log at once.
 */
export function appendAudit(entry: AuditEntry, { file = auditPath(), maxBytes = AUDIT_MAX_BYTES }: { file?: string; maxBytes?: number } = {}): void {
  const clipped = JSON.stringify(entry, (_key, value: unknown) => typeof value === "string" ? clip(value) : value);
  const line = Buffer.from(`${clipped}\n`);
  let { fd, size } = openLog(file);
  try {
    if (size > 0 && size + line.length > maxBytes) {
      closeSync(fd);
      fd = -1;
      renameSync(file, `${file}.1`);
      ({ fd, size } = openLog(file));
    }
    // A line cut short ends here, so that it does not take this entry with it.
    const data = cutShort(fd, size) ? Buffer.concat([Buffer.from("\n"), line]) : line;
    const written = writeSync(fd, data);
    if (written !== data.length) throw new Error(`${written} of the entry's ${data.length} bytes were written.`);
  } finally { if (fd !== -1) closeSync(fd); }
}

/**
 * Append entries to the audit log at `file`, as appendAudit does. It never throws, so that no
 * peer's action fails because its entry could not be written: a failure is reported once, until a
 * write works again.
 */
export function auditLog({ file = auditPath(), maxBytes = AUDIT_MAX_BYTES, report = (message: string) => console.error(message) } = {}): AuditLog {
  let reported = false;
  return (entry) => {
    try {
      appendAudit(entry, { file, maxBytes });
      reported = false;
    } catch (error) {
      if (reported) return;
      reported = true;
      report(`Cannot write the audit log, so what paired devices do here goes unrecorded until it can be written (reported once until then): ${errorMessage(error)}`);
    }
  };
}

/** Open the private file at `file` to read it, or undefined when there is none. */
function openPrivate(file: string): number | undefined {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (isPrivateFile(fstatSync(fd))) return fd;
  closeSync(fd);
  throw notPrivate(file);
}

function readPrivate(file: string): string | undefined {
  const fd = openPrivate(file);
  if (fd === undefined) return undefined;
  try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
}

/** The bytes of the open file `fd` from `offset` up to `size`. */
function bytes(fd: number, offset: number, size: number): Buffer {
  const data = Buffer.alloc(Math.max(0, size - offset));
  let length = 0;
  while (length < data.length) {
    const got = readSync(fd, data, length, data.length - length, offset + length);
    if (!got) break;
    length += got;
  }
  return data.subarray(0, length);
}

const isEntry = (value: unknown): value is AuditEntry => {
  const entry = value as Partial<Record<keyof AuditEntry, unknown>> | null;
  return typeof entry === "object" && entry !== null && [entry.start, entry.peer, entry.action, entry.target].every((field) => typeof field === "string");
};

/** The entries in `text`'s lines. A line that is not an entry, such as one cut short, is skipped. */
function entries(text: string): AuditEntry[] {
  return text.split("\n").flatMap((line) => {
    try {
      const entry: unknown = JSON.parse(line);
      return isEntry(entry) ? [entry] : [];
    } catch { return []; }
  });
}

/** The entries of the audit log at `file` and of the one before it, oldest first. */
export function readAuditLog(file = auditPath()): AuditEntry[] {
  return [`${file}.1`, file].flatMap((name) => entries(readPrivate(name) ?? ""));
}

/** How often cns audit --follow looks for new entries. */
export const FOLLOW_MS = 250;

const same = (a: Stats, b: Stats) => a.ino === b.ino && a.dev === b.dev;

/**
 * Follow the audit log at `file`, as tail -F does, until `signal` aborts: `each` first gets the
 * entries readAuditLog would, then, each time there are some, those written since it last looked.
 * It looks every `intervalMs`, opening the file and reading its size, rather than with fs.watch,
 * which misses changes on network filesystems, WSL's Windows drives and some macOS setups; opening
 * it each time also has NFS check it afresh. When the file there is another one (another inode or
 * device, as after the move to FILE.1 at the size cap, or once removed and created again) or is
 * shorter than what was read (cut short in place), it is read from its start, after what was
 * written to the old one since the last look when the old one is FILE.1 now. A last line is held
 * back until its newline is written.
 */
export async function followAuditLog(file: string, each: (entries: AuditEntry[]) => void,
  { intervalMs = FOLLOW_MS, signal }: { intervalMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  /** The file read last, how far, and what followed its last newline. */
  let read: Stats | undefined;
  let offset = 0;
  let rest = Buffer.alloc(0);
  const lines = (data: Buffer) => {
    const text = Buffer.concat([rest, data]);
    const end = text.lastIndexOf(0x0a) + 1;
    rest = Buffer.from(text.subarray(end));
    return entries(text.subarray(0, end).toString("utf8"));
  };
  /** What was written to the file read last since the last look, when that file is FILE.1 now. */
  const moved = (last: Stats): Buffer => {
    const fd = openPrivate(`${file}.1`);
    if (fd === undefined) return Buffer.alloc(0);
    try {
      const old = fstatSync(fd);
      return same(old, last) ? bytes(fd, offset, old.size) : Buffer.alloc(0);
    } finally { closeSync(fd); }
  };
  let found = entries(readPrivate(`${file}.1`) ?? "");
  for (let first = true; !signal?.aborted; first = false) {
    const fd = openPrivate(file);
    if (fd !== undefined) {
      try {
        const now = fstatSync(fd);
        if (read && (!same(now, read) || now.size < offset)) {
          found = lines(moved(read));
          // A line the old file ends without never ends.
          rest = Buffer.alloc(0);
          offset = 0;
        }
        read = now;
        const data = bytes(fd, offset, now.size);
        offset += data.length;
        found = [...found, ...lines(data)];
      } finally { closeSync(fd); }
    }
    if (first || found.length) each(found);
    found = [];
    await sleep(intervalMs, undefined, { signal }).catch(() => {});
  }
}
