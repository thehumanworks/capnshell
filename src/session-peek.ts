import { z } from "zod";
import { plain, type Paint } from "./color.js";
import { shorten, strictlyPrintable } from "./errors.js";
import { MAX_REASON_CHARS, notesEverywhere, type DeviceSessions } from "./fleet-sessions.js";
import { allowHint } from "./peers.js";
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

/**
 * The fields of a listed session the view reads, with the types it needs. Every cns that lists
 * sessions sends them all, outputBytes included: both came in the same release.
 */
const peekable = z.array(z.looseObject({
  name: z.string().max(64), pid: z.number(), startedAt: z.string().max(64), running: z.boolean(), outputBytes: z.number(),
  exit: z.looseObject({ exitCode: z.number().nullable(), signal: z.string().max(64).nullable(), timedOut: z.boolean() }).nullable(),
}));

/**
 * A device's list of sessions, checked: an answer that is not a list of sessions is an error,
 * which makes the device one that did not answer. Whatever a device put in the fields this
 * device fills in itself (lines, error, hint) is dropped.
 */
export function peekableSessions(answer: unknown): PtySessionInfo[] {
  const parsed = peekable.safeParse(answer);
  if (!parsed.success) throw new Error("its answer was not a list of sessions");
  return parsed.data.map(({ lines: _lines, error: _error, hint: _hint, ...session }) => session as unknown as PtySessionInfo);
}

/** A refusal to show a screen for want of sessions:view, exactly as a paired device words it. */
const VIEW_DENIED = /^Permission denied: sessions:view not granted to [A-Za-z0-9][A-Za-z0-9_-]{0,63}\.$/;

/**
 * Why a session's screen is not shown, and for a refusal for want of sessions:view, what to run
 * on `device` to allow it. The device chose the message, so a refusal is said in this device's
 * own words: the grant is always sessions:view and the name it gives this device is NAME, never
 * what the message says. Another refusal is not repeated. Other errors show cleaned and cut.
 */
export function screenRefusal(message: string, device: string): { error: string; hint?: string } {
  if (VIEW_DENIED.test(message)) {
    const fixed = allowHint("Permission denied: sessions:view not granted to NAME.", device);
    const hint = fixed && /cns peer grant NAME /.test(fixed) ? `${fixed}, NAME being its name for this device.` : fixed;
    return { error: "sessions:view is not granted to this device", ...hint ? { hint: strictlyPrintable(hint) } : {} };
  }
  if (/^Permission denied/.test(message)) return { error: "the device refused to show it" };
  return { error: strictlyPrintable(shorten(message, MAX_REASON_CHARS)) };
}

/** What --watch remembers of a session: the bytes it had written, and since when that has not changed. */
export interface Seen { output: number; since: number }

/** A session's key in what --watch remembers: a session started later under its name is another. */
export const seenKey = (device: string, session: Pick<PtySessionInfo, "name" | "pid" | "startedAt">) =>
  JSON.stringify([device, session.name, session.pid, session.startedAt]);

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
      const output = session.outputBytes;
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
 * The lines --watch draws: a title, the view and the notes, in `rows` lines. When they do not
 * fit, the view is cut, with a line that says how many of its lines are not shown; the notes,
 * which say which devices did not answer, stay.
 */
export function watchScreen(title: string, view: readonly string[], notes: readonly string[], { width, rows }: { width: number; rows: number }): string[] {
  const head = [cut(title, width), "", ...view];
  const tail = notes.map((note) => cut(note, width));
  if (head.length + tail.length <= rows) return [...head, ...tail];
  const kept = Math.max(0, rows - tail.length - 1);
  const more = view.length - Math.max(0, kept - 2);
  const said = cut(`${more} more line${more === 1 ? "" : "s"} not shown: make the window taller, or use fewer --lines.`, width);
  return [...head.slice(0, kept), said, ...tail].slice(0, rows);
}

/**
 * What --watch shows, kept as each device answers. tick() asks each device whose last ask has
 * ended, so one that never answers holds back no other: its last answer stays, or "asking..."
 * before its first. `now` is the clock, and `changed` is called as each answer comes in.
 */
export class Watch {
  readonly started: number;
  #results = new Map<string, PeekedDevice>();
  #pending = new Set<string>();
  #seen = new Map<string, Seen>();
  #devices: readonly string[];
  #ask: (device: string) => Promise<PeekedDevice>;
  #now: () => number;
  #changed: () => void;
  constructor(devices: readonly string[], ask: (device: string) => Promise<PeekedDevice>, { now = Date.now, changed = () => {} }: { now?: () => number; changed?: () => void } = {}) {
    this.#devices = devices;
    this.#ask = ask;
    this.#now = now;
    this.#changed = changed;
    this.started = now();
  }

  /** Ask again each device that is not still being asked. */
  tick() {
    for (const device of this.#devices) {
      if (this.#pending.has(device)) continue;
      this.#pending.add(device);
      void this.#ask(device).then((result) => {
        this.#seen = remember(this.#seen, [result], this.#now());
        this.#results.set(device, result);
      }, () => { /* Stopping: the ask was abandoned. */ }).finally(() => {
        this.#pending.delete(device);
        this.#changed();
      });
    }
  }

  /** The lines to draw now. */
  lines(title: string, { width, rows, p = plain }: { width: number; rows: number; p?: Paint }): string[] {
    const results = this.#devices.flatMap((device) => this.#results.get(device) ?? []);
    const now = this.#now();
    const view = formatPeek(results, { width, p, mark: (device, session) => idleMark(this.#seen.get(seenKey(device, session)), session, now, this.started) });
    const asking = this.#devices.filter((device) => !this.#results.has(device)).map((device) => `${device}: asking for its sessions...`);
    const notes = [...results.length ? notesEverywhere(results) : [], ...asking].map((note) => strictlyPrintable(note));
    return watchScreen(title, view, notes, { width, rows });
  }
}
