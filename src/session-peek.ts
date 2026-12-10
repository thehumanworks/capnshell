import { plain, type Paint } from "./color.js";
import { strictlyPrintable } from "./errors.js";
import type { DeviceSessions } from "./fleet-sessions.js";
import { describeExit } from "./session-text.js";
import type { PtySessionInfo } from "./shell.js";
import { cellWidth } from "./switcher.js";

/*
 * `cns sessions --peek` and `--watch` as pure functions: which lines of a screen to show, how they
 * are cleaned and cut, and how the view reads. Every screen, name and message here comes from
 * another device, so each line is cleaned with strictlyPrintable and cut to a width: nothing a
 * device sends can move the cursor, change colors or add a line. commands/sessions-everywhere.ts
 * does the asking and the drawing. The MCP server does not import this file.
 */

/** Screen lines shown per session unless --lines says otherwise. */
export const PEEK_LINES = 5;
/** The most screen lines --lines shows per session. */
export const MAX_PEEK_LINES = 50;
/** The most sessions whose screens are read and shown per device; a device running cns holds at most 16. */
export const MAX_PEEK_SESSIONS = 16;
/** The widest a line is kept, in columns, before a terminal's width cuts it again; --json keeps this. */
export const MAX_PEEK_COLS = 500;
/** How often --watch asks every device again. */
export const WATCH_MS = 2000;
/** --watch marks a session whose output has not changed for this long. */
export const IDLE_MS = 60_000;

/** A listed session with what --peek read of its screen: its last lines, or why they could not be read. */
export type PeekedSession = PtySessionInfo & { lines?: string[]; error?: string };

/** A device's sessions with their screens; `hint` says what to run on the device to let this one view them. */
export type PeekedDevice =
  | Exclude<DeviceSessions, { state: "listed" }>
  | (Omit<Extract<DeviceSessions, { state: "listed" }>, "sessions"> & { sessions: PeekedSession[]; hint?: string });

/**
 * `text` cleaned and cut to at most `width` columns, ending in … when cut. Only a bounded start
 * of the text is looked at, so a line of megabytes costs no more than a short one, and a cut
 * never splits a surrogate pair.
 */
export function cut(text: string, width: number): string {
  if (width <= 0) return "";
  const source = String(text);
  // A column holds at least one UTF-16 unit, but for combining marks, which a terminal stacks.
  let head = source.slice(0, width * 4 + 4);
  if (head.length < source.length && /[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  const chars = [...strictlyPrintable(head)];
  if (head.length === source.length && chars.reduce((sum, char) => sum + cellWidth(char), 0) <= width) return chars.join("");
  let used = 0;
  let out = "";
  for (const char of chars) {
    const cells = cellWidth(char);
    if (used + cells > width - 1) break;
    out += char;
    used += cells;
  }
  return `${out}…`;
}

/**
 * The last `count` lines of a screen's text, without its trailing blank lines, each cleaned and
 * cut to `width` columns. Lines are found from the end, so a screen of thousands of lines costs
 * little more than the lines shown.
 */
export function lastLines(text: string, count: number, width = MAX_PEEK_COLS): string[] {
  const screen = String(text);
  const lines: string[] = [];
  let end = screen.length;
  while (end >= 0 && lines.length < count) {
    const start = end > 0 ? screen.lastIndexOf("\n", end - 1) : -1;
    const line = screen.slice(start + 1, end);
    end = start < 0 ? -1 : start;
    if (!lines.length && !/\S/.test(line)) continue;
    lines.unshift(cut(line, width));
  }
  return lines;
}

/** What --watch remembers of a session: its output, as its byte count or its screen, and since when it has not changed. */
export interface Seen { output: string; since: number }

/** A session's key in what --watch remembers: a session started later under its name is another. */
export const seenKey = (device: string, session: Pick<PtySessionInfo, "name" | "pid" | "startedAt">) =>
  JSON.stringify([device, session.name, session.pid, session.startedAt]);

/** What tells whether a session's output changed: the bytes it has written, or its screen from a device that does not count them. */
export const outputOf = (session: PeekedSession) => typeof session.outputBytes === "number" ? `bytes:${session.outputBytes}` : `screen:${(session.lines ?? []).join("\n")}`;

/**
 * `seen` after a round at `now`: each shown session's output, and since when it has not changed.
 * A session gone from its device's list is forgotten; a device that did not answer keeps its own.
 */
export function remember(seen: ReadonlyMap<string, Seen>, results: readonly PeekedDevice[], now: number): Map<string, Seen> {
  const next = new Map<string, Seen>();
  const listed = new Set<string>();
  for (const result of results) {
    if (result.state !== "listed") continue;
    listed.add(result.device);
    for (const session of result.sessions.slice(0, MAX_PEEK_SESSIONS)) {
      const key = seenKey(result.device, session);
      const output = outputOf(session);
      const before = seen.get(key);
      next.set(key, before && before.output === output ? before : { output, since: now });
    }
  }
  for (const [key, value] of seen) if (!next.has(key) && !listed.has(JSON.parse(key)[0])) next.set(key, value);
  return next;
}

const minutes = (ms: number) => { const whole = Math.floor(ms / 60_000); return `${whole} minute${whole === 1 ? "" : "s"}`; };

/**
 * The mark for a running session with no new output for IDLE_MS, or undefined. Output that has
 * not changed since the watch began at `started` may have stopped long before: the mark says so.
 */
export function idleMark(seen: Seen | undefined, session: Pick<PeekedSession, "running">, now: number, started: number): string | undefined {
  if (!seen || !session.running || now - seen.since < IDLE_MS) return undefined;
  return seen.since <= started ? `no new output since this watch started, ${minutes(now - started)} ago` : `no new output for ${minutes(now - seen.since)}`;
}

/** How the view is drawn: the terminal's width, colors, and for --watch, each session's idle mark. */
export interface PeekView {
  width: number;
  p?: Paint;
  mark?: (device: string, session: PeekedSession) => string | undefined;
}

/**
 * The view of every listed device's sessions: a line naming each session's device, name and
 * status, then its screen's last lines, indented. A device that holds more sessions than
 * MAX_PEEK_SESSIONS says how many are not shown, and one that would not show screens says what
 * to run there. Each line fits `width` columns.
 */
export function formatPeek(results: readonly PeekedDevice[], { width, p = plain, mark }: PeekView): string[] {
  const out: string[] = [];
  const indent = "  ";
  const inner = Math.max(1, width - indent.length);
  for (const result of results) {
    if (result.state !== "listed") continue;
    const shown = result.sessions.slice(0, MAX_PEEK_SESSIONS);
    for (const session of shown) {
      const status = session.exit ? describeExit(session.exit) : "running";
      const idle = mark?.(result.device, session);
      // An idle session's line is yellow, so the one waiting on a question stands out.
      const head = cut([result.device, session.name, status, ...idle ? [idle] : []].join("  "), width);
      out.push(idle ? p.yellow(head) : p.bold(head));
      if (session.error !== undefined) out.push(indent + p.dim(cut(`screen not shown: ${session.error}`, inner)));
      else if (!session.lines?.length) out.push(indent + p.dim("(blank screen)"));
      else for (const line of session.lines) out.push(indent + cut(line, inner));
    }
    const more = result.sessions.length - shown.length;
    if (more > 0) out.push(cut(`${result.device}: ${more} more session${more === 1 ? "" : "s"} not shown; cns sessions ${result.device} lists them all.`, width));
    if (result.hint) out.push(p.yellow(cut(`${result.device}: ${result.hint}`, width)));
  }
  return out;
}

/**
 * The lines --watch draws: a title, the view and the notes, cut to `rows` lines, the last of
 * which then says how many more are not shown.
 */
export function watchScreen(title: string, view: readonly string[], notes: readonly string[], { width, rows }: { width: number; rows: number }): string[] {
  const lines = [cut(title, width), "", ...view, ...notes.map((note) => cut(note, width))];
  if (lines.length <= rows) return lines;
  const kept = Math.max(0, rows - 1);
  const more = lines.length - kept;
  return [...lines.slice(0, kept), cut(`${more} more line${more === 1 ? "" : "s"} not shown: make the window taller, or use fewer --lines.`, width)];
}
