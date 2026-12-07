import { auditPath, followAuditLog, readAuditLog, type AuditEntry } from "../audit.js";
import { strictlyPrintable } from "../errors.js";
import { describeExit } from "../session-text.js";

export interface AuditOptions { peer?: string; since?: string; limit?: string; json?: boolean; follow?: boolean; secrets?: boolean }

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** The time --since names: so long before `now`, such as 30m, or a date and time. */
export function sinceTime(value: string, now = Date.now()): number {
  const ago = /^(\d+)([smhd])$/.exec(value.trim());
  const time = ago ? now - Number(ago[1]) * UNITS[ago[2]!]! : Date.parse(value);
  if (Number.isNaN(time)) throw new Error("--since takes a time ago, such as 30m, 2h or 7d, or a date such as 2026-11-28 or 2026-11-28T09:00Z.");
  return time;
}

/** How long something took, roughly. */
function span(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 2 * 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 2 * 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}

function result(entry: AuditEntry, live: boolean): string {
  // An upgrade's check, or a secret's read, which says how it ended.
  if (typeof entry.outcome === "string" && entry.phase !== "start") return entry.outcome;
  if (entry.error !== undefined) return "failed";
  // A read whose outcome the log did not take may have handed its value over: only its start is sure.
  if (entry.phase === "start" && entry.action === "secret.read") return live ? "started" : "may have been released";
  // Still running, or its daemon stopped first; or, as --follow prints it, just started.
  if (entry.phase === "start") return live ? "started" : "no end recorded";
  if (entry.exitCode === undefined && entry.signal === undefined) return "ok";
  const exit = describeExit({ exitCode: entry.exitCode ?? null, signal: entry.signal ?? null, timedOut: entry.timedOut === true });
  const took = entry.end ? Date.parse(entry.end) - Date.parse(entry.start) : NaN;
  return Number.isNaN(took) ? exit : `${exit} after ${span(took)}`;
}

/** What each purpose of a secret's read (ReadPurpose) was, as the one who asked typed it. */
const PURPOSES: Record<string, string> = {
  get: "cns secret get", run: "cns secret run", "remote-run": "cns run --secret", tool: "cns daemon, for a paired device's program",
  inject: "cns secret inject", send: "cns secret send", broker: "cns run --broker",
};

/** Who asked for a secret's value: what it was for, then the processes that started the one that read it, nearest first. */
export function askedBy(entry: AuditEntry): string {
  const purpose = typeof entry.purpose === "string" ? PURPOSES[entry.purpose] ?? entry.purpose : "unknown";
  const callers = Array.isArray(entry.callers) ? entry.callers.slice(1).map((caller) => typeof caller?.name === "string" ? caller.name : "unknown") : [];
  return [purpose, ...callers].join(" <- ");
}

/** A secret as cns names it: MESH:NAME. */
const secretOf = (entry: AuditEntry) => typeof entry.mesh === "string" ? `${entry.mesh}:${entry.target}` : entry.target;

/** The target as people read it: a command with where it ran, the secrets and variable names it got, and why it failed. */
function target(entry: AuditEntry): string {
  if (entry.action === "secret.read") return `${secretOf(entry)} for ${askedBy(entry)}${entry.error === undefined ? "" : `: ${entry.error}`}`;
  const program = entry.action === "session.start" ? `${entry.target}: ${entry.command ?? "(login shell)"}`
    : entry.action === "net.proxy" && typeof entry.connections === "number" ? `${entry.target}: ${entry.connections} connections, ${Number(entry.refused) || 0} refused`
    : entry.action === "file.move" && typeof entry.to === "string" ? `${entry.target} -> ${entry.to}` : entry.target;
  const given = ([["secrets", entry.secrets], ["variables", entry.variables]] as const)
    .flatMap(([label, names]) => Array.isArray(names) && names.length ? [`${label} ${names.join(", ")}`] : []);
  const why = entry.error ?? (typeof entry.reason === "string" ? entry.reason : undefined);
  return `${program}${entry.cwd ? ` (in ${entry.cwd})` : ""}${given.length ? ` with ${given.join(" and ")}` : ""}${why === undefined ? "" : `: ${why}`}`;
}

/**
 * Entries as a table, every value made safe to print: a device chose the commands and paths.
 * `widths`, the columns' widths, grows to fit them. `live` rows, which --follow prints as they are
 * written, come without the header and line up with the rows printed before with the same `widths`.
 */
export function formatAudit(entries: readonly AuditEntry[], { widths = [], live = false }: { widths?: number[]; live?: boolean } = {}): string {
  const table = [...live ? [] : [["STARTED (UTC)", "PEER", "ACTION", "RESULT", "TARGET"]], ...entries.map((entry) => [
    entry.start.slice(0, 19).replace("T", " "), entry.peer, entry.action, result(entry, live), target(entry),
  ].map(strictlyPrintable))];
  for (const row of table) row.forEach((cell, index) => { widths[index] = Math.max(cell.length, widths[index] ?? 0); });
  return table.map((row) => row.map((cell, index) => index === row.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  ")).join("\n");
}

/**
 * Reads of secrets on this device as a table, as cns audit --secrets prints them: when, how each
 * ended, which secret, and who asked. `widths` and `live` as for formatAudit.
 */
export function formatSecretReads(entries: readonly AuditEntry[], { widths = [], live = false }: { widths?: number[]; live?: boolean } = {}): string {
  const table = [...live ? [] : [["TIME (UTC)", "ACTION", "RESULT", "SECRET", "ASKED BY"]], ...entries.map((entry) => [
    entry.start.slice(0, 19).replace("T", " "), entry.action, result(entry, live), secretOf(entry),
    `${askedBy(entry)}${entry.error === undefined ? "" : ` (${entry.error})`}`,
  ].map(strictlyPrintable))];
  for (const row of table) row.forEach((cell, index) => { widths[index] = Math.max(cell.length, widths[index] ?? 0); });
  return table.map((row) => row.map((cell, index) => index === row.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  ")).join("\n");
}

/**
 * `value` as JSON that is safe to print: a device chose the text, and JSON leaves DEL, the C1
 * controls, format characters and line separators as they are, so they come escaped as \uXXXX.
 * The C0 controls JSON escapes itself; a newline left is one of the layout's.
 */
export function printableJson(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => character === "\n" ? character
    : character.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
}

/** One entry per action: a command's or a terminal's start line is left out once the line that ends it, with the same id, is there. */
function oncePerAction(entries: readonly AuditEntry[]): AuditEntry[] {
  const ended = new Set(entries.flatMap((entry) => entry.phase !== "start" && typeof entry.id === "string" ? [entry.id] : []));
  return entries.filter((entry) => entry.phase !== "start" || typeof entry.id !== "string" || !ended.has(entry.id));
}

/**
 * `cns audit`: the newest entries of this device's audit log, newest first: what paired devices
 * did here, and the reads of secrets' values here. `--peer` takes a device's name here or its
 * fingerprint; `--since` keeps what ended since then, or, for what has no end, started since then;
 * `--secrets` keeps the reads of secrets, in a table of their own. `--follow` goes on, as follow() does.
 */
export function audit(options: AuditOptions): void | Promise<void> {
  const limit = options.limit === undefined ? 50 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit takes a number of entries, such as 100.");
  const since = options.since === undefined ? undefined : sinceTime(options.since);
  const matches = (entry: AuditEntry) => (options.peer === undefined || entry.peer === options.peer || entry.fingerprint === options.peer)
    && (since === undefined || Date.parse(entry.end ?? entry.start) >= since)
    && (!options.secrets || entry.action === "secret.read");
  const format = options.secrets ? formatSecretReads : formatAudit;
  if (options.follow) return follow(options.json === true, matches, limit, format);
  const entries = oncePerAction(readAuditLog()).filter(matches).reverse().slice(0, limit);
  if (options.json) { console.log(printableJson(entries, 2)); return; }
  if (entries.length) { console.log(format(entries)); return; }
  const filtered = options.peer !== undefined || since !== undefined;
  if (options.secrets) {
    console.error(filtered ? "No reads of secrets match. Run cns audit --secrets without --peer and --since to see them all."
      : `No read of a secret recorded yet in ${auditPath()}: cns records there each read of a secret's value on this device.`);
    return;
  }
  console.error(filtered ? "No entries match. Run cns audit without --peer and --since to see them all."
    : `Nothing recorded yet in ${auditPath()}: the daemon records there what paired devices do on this device.`);
}

/**
 * `cns audit --follow`: the entries cns audit shows, but oldest first, then each new one that
 * matches as the daemon writes it. A signal such as Ctrl-C's ends it as it ends any program, with
 * nothing to undo; its output closing, as under `| head`, ends it at the next entry with 141, the
 * status SIGPIPE gives. A cancelled `cns run` ends it with the rest of the command: the daemon there
 * kills the command's process group, or its process tree on Windows.
 */
async function follow(json: boolean, matches: (entry: AuditEntry) => boolean, limit: number, format = formatAudit): Promise<void> {
  const closed = new AbortController();
  const close = () => { process.exitCode = 141; closed.abort(); };
  // console.log drops what a closed pipe refuses; write says so.
  const print = (text: string) => { process.stdout.write(`${text}\n`, (error) => { if (error) close(); }); };
  process.stdout.on("error", close);
  // As wide as the widest action, session.attach, and most results, such as exited 0 after 12s,
  // so that rows printed later line up after a backlog of short ones; for reads of secrets, the widest result.
  const widths = format === formatSecretReads ? [0, 11, 22] : [0, 0, 14, 18];
  let first = true;
  try {
    await followAuditLog(auditPath(), (entries) => {
      const shown = first ? oncePerAction(entries).filter(matches).slice(-limit) : entries.filter(matches);
      if (json) for (const entry of shown) print(printableJson(entry));
      else if (first || shown.length) print(format(shown, { widths, live: !first }));
      first = false;
    }, { signal: closed.signal });
  } finally { process.stdout.off("error", close); }
}
