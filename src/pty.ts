import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal as Screen } from "@xterm/headless";
import { RpcTarget } from "capnweb";
import treeKill from "tree-kill";
import { z } from "zod";
import { encodeKeys, MAX_KEYS } from "./keys.js";
import { KeyboardModes } from "./kitty-keyboard.js";
import { redraw } from "./redraw.js";
import { bash, commandSchema, MAX_TIMEOUT_MS, optionsSchema, powershell, powershellArgs } from "./platform.js";
import { programEnv } from "./program-env.js";

export const MAX_PTY_INPUT_BYTES = 64 * 1024;
// Bun cannot pause PTY reads. A caller that stops acknowledging output ends its
// session rather than growing this process's memory without bound.
export const MAX_PTY_BACKLOG_BYTES = 8 * 1024 * 1024;
const PTY_CHUNK_BYTES = 64 * 1024;
/** Unnamed PTYs per connection. */
export const MAX_PTYS = 4;
/** Named PTY sessions per process, running or finished. */
export const MAX_NAMED_PTYS = 16;
/**
 * How long a named session stays listed after its program ends, so its final screen and
 * exit status can still be read. Then it is removed, as `kill` would.
 */
export const FINISHED_SESSION_MS = 60 * 60 * 1000;
/** Lines of scrollback each PTY's screen keeps for capture(). */
export const MAX_SCREEN_HISTORY = 1000;
/**
 * What a screen answers yes to when a program asks for terminfo capabilities by name
 * (XTGETTCAP, names in hex): `Tc` and `RGB`, 24-bit colour. Neovim asks for these.
 */
const CAPABILITIES = new Set(["Tc", "RGB"].map((name) => Buffer.from(name).toString("hex").toUpperCase()));
const MAX_WAITERS = 8;
const MAX_VIEWERS = 8;

const dimension = z.int().min(1).max(1000);
/** What a program in a PTY runs; a named session's options are checked with it before anything starts it. */
export const programOptionsSchema = optionsSchema.extend({
  /** Omit to start the executing user's login shell. */
  command: commandSchema.optional(),
  cols: dimension.default(80),
  rows: dimension.default(24),
  term: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/, "term must be a terminfo name.").default("xterm-256color"),
});
export const ptyOptionsSchema = programOptionsSchema.extend({
  /** Push raw output to the sink. Disable when the caller only reads the screen. */
  stream: z.boolean().default(true),
  /**
   * Answer terminal queries (cursor position, device attributes) from the screen.
   * Enable when no real terminal receives the output to answer them.
   */
  respond: z.boolean().default(false),
});
export type PtyOptions = z.input<typeof ptyOptionsSchema>;
export type PtySessionOptions = z.input<typeof programOptionsSchema>;
export const sessionNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  "Session names have 1-64 letters, digits, '.', '_' or '-', and start with a letter or digit.");
const captureOptionsSchema = z.strictObject({
  /** Scrollback lines to include above the visible screen. */
  history: z.int().min(0).max(MAX_SCREEN_HISTORY).default(0),
});
export type CaptureOptions = z.input<typeof captureOptionsSchema>;
const waitOptionsSchema = captureOptionsSchema.extend({
  text: z.string().min(1).max(4096),
  /** Zero waits until the text appears or the program ends. */
  timeoutMs: z.int().min(0).max(MAX_TIMEOUT_MS).default(0),
});
export type WaitOptions = z.input<typeof waitOptionsSchema>;
const keysSchema = z.array(z.string().max(MAX_PTY_INPUT_BYTES)).min(1).max(MAX_KEYS);
const keysOptionsSchema = z.strictObject({ literal: z.boolean().default(false) });
export type KeysOptions = z.input<typeof keysOptionsSchema>;
const attachOptionsSchema = z.strictObject({
  /** Resize the session to the viewer's terminal first. */
  cols: dimension.optional(),
  rows: dimension.optional(),
  /** The viewer's own terminal answers queries, so the screen stops answering them. */
  answers: z.boolean().default(false),
  /**
   * The viewer's terminal speaks the kitty keyboard protocol and the viewer passes it on:
   * while it is attached, the screen tells programs that ask that their terminal speaks it,
   * and the viewer's redraw starts with the keyboard mode the program has set.
   */
  keyboard: z.boolean().default(false),
});
export type AttachOptions = z.input<typeof attachOptionsSchema>;
const ptyInputSchema = z.union([z.string(), z.instanceof(Uint8Array)])
  .refine((data) => Buffer.byteLength(data) <= MAX_PTY_INPUT_BYTES, `PTY input must be at most ${MAX_PTY_INPUT_BYTES} bytes per write.`);

/** The rendered terminal, as `tmux capture-pane -p` prints it. */
export interface PtyScreen {
  /** One line per row, trailing spaces removed, joined with \n. */
  text: string;
  cols: number;
  rows: number;
  /** Zero-based cursor position on the visible screen. */
  cursor: { x: number; y: number };
  /** True while a full-screen program uses the alternate screen. */
  alternateScreen: boolean;
  title: string;
}
export interface PtyWait {
  /** False when the deadline passed or the program ended first. */
  matched: boolean;
  running: boolean;
  /** The screen that matched, or the screen when waiting stopped. */
  screen: PtyScreen;
}
export interface PtyExit {
  exitCode: number | null;
  signal: string | null;
  signalNumber: number | null;
  timedOut: boolean;
  elapsedMs: number;
  /** Why the executor ended the session, when it was not the program's own exit. */
  error: string | null;
}
export interface PtySessionInfo {
  name: string;
  /** Null for a login shell. */
  command: string | null;
  cwd: string;
  pid: number;
  cols: number;
  rows: number;
  title: string;
  startedAt: string;
  running: boolean;
  exit: PtyExit | null;
  /** Callers currently attached and receiving output. */
  viewers: number;
  /** Bytes the program has written so far, the offset `output` reports. */
  outputBytes: number;
  /** Who started it: a paired device's fingerprint, or null for this machine and unpaired peers. */
  owner: string | null;
}
/**
 * Implemented by the caller and passed by reference. The executor pushes terminal
 * output to it and waits for each acknowledgement before sending more.
 */
export interface PtySink {
  /**
   * Output to show. `end` is the program's output offset after this chunk: for the redraw
   * an attachment starts with, the offset the redraw shows. A caller that reattaches can
   * tell from it how much output it did not see.
   */
  output(data: Uint8Array, end?: number): void | Promise<void>;
  exit(result: PtyExit): void | Promise<void>;
  /** A named session detached this viewer while its program keeps running. */
  detached?(reason: string): void | Promise<void>;
}
type SinkStub = PtySink & { dup?(): SinkStub; [Symbol.dispose]?(): void };

interface Viewer {
  sink: SinkStub;
  stream: boolean;
  answers: boolean;
  keyboard: boolean;
  queue: Uint8Array[];
  /** The output offset after each queued item. */
  ends: number[];
  /** The offset after the last item fully delivered. */
  lastEnd: number;
  queued: number;
  pump?: Promise<void>;
  /** Resolves once the replay, if any, is queued ahead of live output. */
  ready: Promise<void>;
  paused: boolean;
  gone: boolean;
  /** An unnamed session's only viewer owns it: losing the viewer hangs up the program. */
  owner: boolean;
}
interface Waiter { check(): void; abort(error: Error): void }

const encoder = new TextEncoder();

/** The program a PTY runs: the user's interactive shell, or one command in the platform's shell. */
function ptyProgram(command: string | undefined): string[] {
  if (process.platform === "win32") {
    return command === undefined ? [powershell(), "-NoLogo"] : [powershell(), ...powershellArgs(command, true)];
  }
  if (command !== undefined) return [bash, "--noprofile", "--norc", "-c", command];
  const shell = process.env.SHELL && path.isAbsolute(process.env.SHELL) && existsSync(process.env.SHELL) ? process.env.SHELL : bash;
  return [shell, "-l"];
}

/**
 * The process group of the session led by `pid` and the group that has its terminal, or
 * undefined when this system does not say. A shell at its prompt has its terminal; each
 * command it runs is a job, a group of its own, that has the terminal while it runs.
 */
async function terminalGroups(pid: number): Promise<{ own: number; foreground: number } | undefined> {
  const groups = (own: string | undefined, foreground: string | undefined) => {
    const [a, b] = [Number(own), Number(foreground)];
    return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a > 0 && b > 0 ? { own: a, foreground: b } : undefined;
  };
  try {
    if (process.platform === "linux") {
      // After the program's name, in parentheses: state ppid pgrp session tty_nr tpgid ...
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return groups(fields[2], fields[5]);
    }
    const ps = Bun.spawn(["ps", "-o", "pgid=,tpgid=", "-p", String(pid)], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [text] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
    const [own, foreground] = text.trim().split(/\s+/);
    return groups(own, foreground);
  } catch {
    return undefined;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* The group has already exited. */ }
}

/**
 * A program on a pseudo-terminal and the screen it draws. The renderer only renders:
 * it tracks the screen for whenever a caller asks. Viewers receive raw output.
 */
class Pty {
  readonly command: string | null;
  readonly cwd: string;
  readonly startedAt = new Date();
  /** Who started it, as PtySessionInfo.owner says. */
  owner: string | null = null;
  /** Bytes the program has written so far. */
  #emitted = 0;
  readonly exited: Promise<PtyExit>;
  #process: Bun.Subprocess;
  #terminal: Bun.Terminal;
  #screen: Screen;
  #serializer = new SerializeAddon();
  /** The keyboard mode the program has set with the kitty keyboard protocol: kitty-keyboard.ts. */
  #keyboard = new KeyboardModes();
  #title = "";
  #viewers = new Set<Viewer>();
  #waiters = new Set<Waiter>();
  #exit: PtyExit | null = null;
  #error: string | null = null;
  #ended = false;
  #hungUp = false;
  #disposed = false;
  #killTimer?: ReturnType<typeof setTimeout>;

  constructor(options: z.output<typeof programOptionsSchema>) {
    const { command, cwd, cols, rows, term, timeoutMs, env } = options;
    this.command = command ?? null;
    this.cwd = cwd;
    this.#screen = new Screen({ cols, rows, scrollback: MAX_SCREEN_HISTORY, allowProposedApi: true, windowOptions: { getWinSizeChars: true } });
    this.#screen.loadAddon(this.#serializer as never);
    this.#screen.onTitleChange((title) => { this.#title = title; });
    // Someone must answer queries such as cursor-position reports, or TUIs wait for them.
    const answer = (reply: string) => {
      if (![...this.#viewers].some((viewer) => viewer.answers) && !this.#ended && !this.#terminal.closed) this.#terminal.write(reply);
    };
    this.#screen.onData(answer);
    const keyboard = () => this.#screen.buffer.active.type === "alternate" ? this.#keyboard.alternate : this.#keyboard.main;
    for (const prefix of [">", "<", "="]) {
      this.#screen.parser.registerCsiHandler({ prefix, final: "u" }, (params) => {
        keyboard().apply(prefix, params.map((param) => typeof param === "number" ? param : param[0] ?? 0));
        return true;
      });
    }
    // A program takes silence, followed by the device attributes it asks for next, as a
    // terminal that does not speak the protocol: the answer when no viewer passes it on.
    this.#screen.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
      if ([...this.#viewers].some((viewer) => viewer.keyboard)) answer(`\x1b[?${keyboard().flags}u`);
      return true;
    });
    this.#screen.parser.registerEscHandler({ final: "c" }, () => { this.#keyboard.reset(); return false; });
    this.#screen.parser.registerDcsHandler({ intermediates: "+", final: "q" }, (names) => {
      for (const name of names.split(";")) answer(`\x1bP${CAPABILITIES.has(name.toUpperCase()) ? 1 : 0}+r${name}\x1b\\`);
      return true;
    });
    let eof!: () => void;
    const drained = new Promise<void>((resolve) => { eof = resolve; });
    const started = Date.now();
    try {
      this.#process = Bun.spawn(ptyProgram(command), {
        cwd,
        // Never CNS_SECRETS_KEY, whether this process has it or the caller sent it (program-env.ts).
        env: programEnv({ ...process.env, ...env, TERM: term }),
        terminal: {
          cols, rows, name: term,
          data: (_terminal, data) => this.#push(data.slice()),
          exit: () => eof(),
        },
      });
    } catch (error) {
      this.#screen.dispose();
      // posix_spawn reports a missing cwd as a missing program.
      if (!existsSync(cwd)) throw new Error(`cwd does not exist on the executing peer: ${cwd}`, { cause: error });
      throw error;
    }
    this.#terminal = this.#process.terminal!;
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      this.hangUp();
    }, timeoutMs) : undefined;
    this.exited = this.#process.exited.then(async () => {
      clearTimeout(timer);
      clearTimeout(this.#killTimer);
      // Output written just before exit can still be in the PTY buffer.
      await Promise.race([drained, new Promise((resolve) => setTimeout(resolve, 250))]);
      this.#ended = true;
      this.#terminal.close();
      const code = this.#process.signalCode;
      const signal = typeof code === "string" ? code : null;
      const exit: PtyExit = {
        exitCode: this.#process.exitCode, signal,
        signalNumber: signal ? os.constants.signals[signal as NodeJS.Signals] ?? null : null,
        timedOut, elapsedMs: Date.now() - started, error: this.#error,
      };
      this.#exit = exit;
      if (!this.#disposed) this.#screen.write("", () => { for (const waiter of [...this.#waiters]) waiter.check(); });
      for (const viewer of this.#viewers) void this.#finish(viewer, exit);
      return exit;
    });
  }

  get pid() { return this.#process.pid; }
  get exit() { return this.#exit; }
  get title() { return this.#title; }
  get size() { return { cols: this.#screen.cols, rows: this.#screen.rows }; }
  get viewers() { return [...this.#viewers].filter((viewer) => viewer.stream).length; }
  get outputBytes() { return this.#emitted; }

  /**
   * True while a program the session's shell started has the terminal, as while a command
   * runs; false while the shell has it, waiting at its prompt. Null when that cannot be told:
   * on Windows, for a session that runs a command of its own, and once the program has ended.
   */
  async busy(): Promise<boolean | null> {
    if (this.command !== null || this.#exit || process.platform === "win32") return null;
    const groups = await terminalGroups(this.pid);
    return groups && !this.#exit ? groups.foreground !== groups.own : null;
  }

  write(data: string | Uint8Array): void {
    ptyInputSchema.parse(data);
    this.#live();
    if (!this.#ended && !this.#terminal.closed) this.#terminal.write(data);
  }

  keys(keys: string[], options: KeysOptions = {}): void {
    const { literal } = keysOptionsSchema.parse(options);
    const data = encodeKeys(keysSchema.parse(keys), { literal, applicationCursor: this.#screen.modes.applicationCursorKeysMode });
    this.write(data);
  }

  resize(cols: number, rows: number): void {
    dimension.parse(cols);
    dimension.parse(rows);
    this.#live();
    if (!this.#ended && !this.#terminal.closed) {
      this.#terminal.resize(cols, rows);
      this.#screen.resize(cols, rows);
    }
  }

  /** Render the screen now. The last screen remains after the program ends. */
  async capture(options: CaptureOptions = {}): Promise<PtyScreen> {
    const { history } = captureOptionsSchema.parse(options);
    await this.#flush();
    return this.#render(history);
  }

  /**
   * Wait until the screen shows some text, checking after every chunk of output.
   * Aborting `released` ends the wait when nobody is left to receive its result.
   */
  async wait(options: WaitOptions, released?: AbortSignal): Promise<PtyWait> {
    const { text, timeoutMs, history } = waitOptionsSchema.parse(options);
    await this.#flush();
    const screen = this.#render(history);
    if (screen.text.includes(text)) return { matched: true, running: !this.#exit, screen };
    if (this.#exit) return { matched: false, running: false, screen };
    if (released?.aborted) throw releaseError(released);
    if (this.#waiters.size >= MAX_WAITERS) throw new Error("Too many callers are waiting on this PTY session.");
    return await new Promise<PtyWait>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        released?.removeEventListener("abort", onRelease);
        this.#waiters.delete(waiter);
      };
      const finish = (result: PtyWait) => {
        settle();
        resolve(result);
      };
      const waiter: Waiter = {
        check: () => {
          const current = this.#render(history);
          if (current.text.includes(text)) finish({ matched: true, running: !this.#exit, screen: current });
          else if (this.#exit) finish({ matched: false, running: false, screen: current });
        },
        abort: (error) => {
          settle();
          reject(error);
        },
      };
      const onRelease = () => waiter.abort(releaseError(released!));
      const timer = timeoutMs > 0 ? setTimeout(() => finish({ matched: false, running: !this.#exit, screen: this.#render(history) }), timeoutMs) : undefined;
      released?.addEventListener("abort", onRelease, { once: true });
      this.#waiters.add(waiter);
    });
  }

  /**
   * Add a viewer. A replay first draws the current screen, so a terminal attaching
   * mid-session shows what the program has drawn so far.
   */
  view(sink: SinkStub, { stream, answers, keyboard = false, replay, owner }: { stream: boolean; answers: boolean; keyboard?: boolean; replay: boolean; owner: boolean }): Viewer {
    this.#live();
    if (this.#viewers.size >= MAX_VIEWERS) throw new Error("Too many viewers are attached to this PTY session.");
    let ready!: () => void;
    // The replay shows exactly the output received before this viewer was added.
    const at = this.#emitted;
    const viewer: Viewer = {
      // Parameters are released after the call returns; keep our own reference.
      sink: sink.dup?.() ?? sink, stream, answers, keyboard, owner, queue: [], ends: [], lastEnd: at, queued: 0,
      ready: new Promise((resolve) => { ready = resolve; }), paused: replay, gone: false,
    };
    this.#viewers.add(viewer);
    if (replay) {
      // Writes parse in order and run their callbacks before the next one, so the
      // replay holds exactly the output received before this viewer was added.
      this.#screen.write("", () => {
        if (!viewer.gone) {
          // The redraw draws the normal screen first, and ends on the one the program is on.
          const keys = keyboard ? { before: this.#keyboard.main.replay(), after: this.#screen.buffer.active.type === "alternate" ? this.#keyboard.alternate.replay() : "" } : undefined;
          const data = encoder.encode(`${keys?.before ?? ""}${redraw(this.#screen, this.#serializer)}${keys?.after ?? ""}`);
          viewer.queue.unshift(data);
          viewer.ends.unshift(at);
          viewer.queued += data.length;
          viewer.paused = false;
          viewer.pump ??= this.#drain(viewer);
        }
        ready();
      });
    } else ready();
    if (this.#exit) void this.#finish(viewer, this.#exit);
    return viewer;
  }

  /** Stop sending output to a viewer. Its sink receives nothing further. */
  unview(viewer: Viewer): void {
    if (viewer.gone) return;
    viewer.gone = true;
    viewer.queue = [];
    viewer.ends = [];
    viewer.queued = 0;
    this.#viewers.delete(viewer);
    if (viewer.owner) this.hangUp();
    viewer.sink[Symbol.dispose]?.();
  }

  /** Hang up, as when a terminal window closes. Viewers still receive exit(). */
  hangUp(error?: string) {
    if (error && !this.#error) this.#error = error;
    if (this.#ended || this.#hungUp) return;
    this.#hungUp = true;
    if (process.platform === "win32") {
      // ConPTY has no hang-up signal, and closing it can block until its programs
      // exit on Windows before 11 24H2. End the process tree first.
      treeKill(this.#process.pid, "SIGKILL", () => { if (!this.#terminal.closed) this.#terminal.close(); });
      return;
    }
    // A PTY's process group is its session leader's. Jobs started by an interactive
    // shell receive SIGHUP from the shell and the closing terminal.
    signalGroup(this.#process.pid, "SIGHUP");
    this.#terminal.close();
    this.#killTimer = setTimeout(() => signalGroup(this.#process.pid, "SIGKILL"), 1000);
  }

  /** Hang up and free the screen once the program has ended. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const waiter of [...this.#waiters]) waiter.abort(new Error("This PTY session has been released."));
    this.hangUp();
    void this.exited.then(() => this.#screen.dispose());
  }

  #live() {
    if (this.#disposed) throw new Error("This PTY session has been released.");
  }

  async #flush() {
    this.#live();
    // Writes are parsed asynchronously; wait for everything received so far.
    await new Promise<void>((resolve) => this.#screen.write("", resolve));
    this.#live();
  }

  #render(history: number): PtyScreen {
    const buffer = this.#screen.buffer.active;
    const lines: string[] = [];
    for (let y = Math.max(0, buffer.viewportY - history); y < buffer.viewportY + this.#screen.rows; y++) {
      // trimRight keeps spaces a program wrote explicitly, as many TUIs do to clear rows.
      lines.push(buffer.getLine(y)?.translateToString(true).replace(/ +$/, "") ?? "");
    }
    return {
      text: lines.join("\n"),
      cols: this.#screen.cols, rows: this.#screen.rows,
      cursor: { x: buffer.cursorX, y: buffer.cursorY },
      alternateScreen: buffer.type === "alternate",
      title: this.#title,
    };
  }

  #push(data: Uint8Array) {
    if (this.#error) return;
    this.#emitted += data.length;
    this.#screen.write(data, this.#waiters.size ? () => { for (const waiter of [...this.#waiters]) waiter.check(); } : undefined);
    for (const viewer of this.#viewers) {
      if (!viewer.stream || viewer.gone) continue;
      viewer.queue.push(data);
      viewer.ends.push(this.#emitted);
      viewer.queued += data.length;
      if (viewer.queued > MAX_PTY_BACKLOG_BYTES) this.#lose(viewer, "PTY output backlog exceeded; the caller stopped reading.");
      else if (!viewer.paused) viewer.pump ??= this.#drain(viewer);
    }
  }

  /** A viewer that cannot keep up is dropped; an owner takes its program with it. */
  #lose(viewer: Viewer, reason: string) {
    if (viewer.gone) return;
    viewer.queue = [];
    viewer.ends = [];
    viewer.queued = 0;
    if (viewer.owner) {
      // The owner's sink still receives exit() with the reason.
      this.hangUp(reason);
      viewer.stream = false;
      return;
    }
    this.detach(viewer, reason);
  }

  /** Detach a viewer and tell its sink why; the program keeps running. */
  detach(viewer: Viewer, reason: string) {
    if (viewer.gone) return;
    viewer.gone = true;
    viewer.queue = [];
    viewer.ends = [];
    viewer.queued = 0;
    this.#viewers.delete(viewer);
    // Tell the sink before releasing its stub: a released stub cannot be called.
    void (async () => {
      try { await viewer.sink.detached?.(reason); } catch { /* The caller has gone. */ }
      finally { viewer.sink[Symbol.dispose]?.(); }
    })();
  }

  async #drain(viewer: Viewer) {
    while (viewer.queue.length && !viewer.gone) {
      // Coalesce small reads so a fast program does not cost one round trip per read.
      const chunks: Uint8Array[] = [];
      let length = 0;
      let end = viewer.lastEnd;
      while (viewer.queue.length && length + viewer.queue[0]!.length <= PTY_CHUNK_BYTES) {
        length += viewer.queue[0]!.length;
        chunks.push(viewer.queue.shift()!);
        end = viewer.lastEnd = viewer.ends.shift()!;
      }
      if (!chunks.length) {
        // Part of one large item: the offset moves only once the whole item is delivered.
        const first = viewer.queue[0]!;
        chunks.push(first.subarray(0, PTY_CHUNK_BYTES));
        viewer.queue[0] = first.subarray(PTY_CHUNK_BYTES);
        length = PTY_CHUNK_BYTES;
      }
      viewer.queued -= length;
      try {
        await viewer.sink.output(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks), end);
      } catch {
        this.#lose(viewer, "The caller stopped receiving PTY output.");
      }
    }
    viewer.pump = undefined;
  }

  async #finish(viewer: Viewer, exit: PtyExit) {
    await viewer.ready;
    // A stalled caller may never acknowledge its pending output.
    if (viewer.stream) await viewer.pump;
    if (viewer.gone) return;
    try { await viewer.sink.exit(exit); } catch { /* The caller has gone; nothing is waiting for the result. */ }
    viewer.gone = true;
    this.#viewers.delete(viewer);
    viewer.sink[Symbol.dispose]?.();
  }
}

function releaseError(released: AbortSignal): Error {
  return released.reason instanceof Error ? released.reason : new Error("This PTY session handle has been released.");
}

/** Revokes a handle. Module-private so that no RPC caller can reach it. */
const revokers = new WeakMap<object, (reason: string) => void>();
/** A handle's session accessor, which fails once the handle is revoked. */
const accessors = new WeakMap<object, () => Pty>();
/** How the program behind a handle ends and who started it, for this device's own records. */
const facts = new WeakMap<object, { exited(): Promise<PtyExit>; owner(): string | null }>();

/** Let a HandleScope revoke `handle`, such as a holder's session handle (held-sessions.ts). */
export function revocable(handle: object, revoke: (reason: string) => void, about?: { exited(): Promise<PtyExit>; owner(): string | null }): void {
  revokers.set(handle, revoke);
  if (about) facts.set(handle, about);
}

/**
 * The named-session handles and attachments a shell issued. Closing the scope, as a
 * shell does when it closes, revokes them all: their calls fail with the reason, their
 * pending waits reject with it and their viewers are detached with it. The sessions
 * themselves keep running for every other caller.
 */
export class HandleScope {
  #handles = new Set<object>();
  #closed: string | null = null;
  /** Why this scope closed, or null while it is open. */
  get closed() { return this.#closed; }
  add(handle: object) {
    if (this.#closed) revokers.get(handle)?.(this.#closed);
    else this.#handles.add(handle);
  }
  delete(handle: object) { this.#handles.delete(handle); }
  /** Revoke every handle issued in this scope. Closing again changes nothing. */
  close(reason: string) {
    if (this.#closed) return;
    this.#closed = reason;
    const handles = [...this.#handles];
    this.#handles.clear();
    for (const handle of handles) revokers.get(handle)?.(reason);
  }
}

/** Input, size and screen controls shared by every handle on a PTY. */
class PtyControls extends RpcTarget {
  #pty: () => Pty;
  #handle = new AbortController();
  #scope?: HandleScope;
  #revoked: string | null = null;
  #onRevoke?: (reason: string) => void;
  /**
   * `scope` is the issuing shell's: closing it revokes this handle. `onRevoke` lets a
   * subclass release what it holds, after the handle has stopped reaching its session.
   */
  constructor(pty: () => Pty, scope?: HandleScope, onRevoke?: (reason: string) => void) {
    super();
    this.#pty = () => {
      if (this.#revoked) throw new Error(this.#revoked);
      return pty();
    };
    this.#scope = scope;
    this.#onRevoke = onRevoke;
    revokers.set(this, (reason) => this.#revoke(reason));
    accessors.set(this, this.#pty);
    scope?.add(this);
  }
  #revoke(reason: string) {
    if (this.#revoked) return;
    this.#revoked = reason;
    this.#scope?.delete(this);
    this.#handle.abort(new Error(reason));
    this.#onRevoke?.(reason);
  }
  /** Send keystrokes or other input bytes to the program. */
  write(data: string | Uint8Array): void { this.#pty().write(data); }
  /** Send tmux-style key names such as Enter, C-c or Up, and literal text. */
  keys(keys: string[], options: KeysOptions = {}): void { this.#pty().keys(keys, options); }
  resize(cols: number, rows: number): void { this.#pty().resize(cols, rows); }
  /** Render the screen now, while the program runs or after it ends. */
  async capture(options: CaptureOptions = {}): Promise<PtyScreen> { return await this.#pty().capture(options); }
  /** Wait until the screen shows some text, the deadline passes or the program ends. */
  async wait(options: WaitOptions): Promise<PtyWait> { return await this.#pty().wait(options, this.#handle.signal); }
  /**
   * Cap'n Web calls this once the caller releases the handle or disconnects. Its
   * waits end then rather than holding one of the session's few waiter slots.
   */
  [Symbol.dispose]() {
    this.#scope?.delete(this);
    this.#handle.abort();
  }
}

/**
 * How the program behind a session or a handle on one ends, for this device's own records such
 * as the audit log. A function rather than a method, so that no RPC caller can reach it.
 */
export function programExited(handle: PtySession | SessionHandle): Promise<PtyExit> {
  const about = facts.get(handle);
  return about ? about.exited() : accessors.get(handle)!().exited;
}

/** Who started the session behind a handle, as PtySessionInfo.owner says, without asking its holder. */
export function sessionOwner(handle: SessionHandle): string | null {
  // Not `??`: a session the host started has no owner, which must not fall through to a handle in this process.
  const about = facts.get(handle);
  return about ? about.owner() : accessors.get(handle)!().owner;
}

/**
 * What a shell's callers reach a named session through: a NamedPty for a session in this
 * process, or a handle on a session's holder process (held-sessions.ts).
 */
export interface SessionHandle {
  info(): PtySessionInfo | Promise<PtySessionInfo>;
  busy(): Promise<boolean | null>;
  write(data: string | Uint8Array): void | Promise<void>;
  keys(keys: string[], options?: KeysOptions): void | Promise<void>;
  resize(cols: number, rows: number): void | Promise<void>;
  capture(options?: CaptureOptions): Promise<PtyScreen>;
  wait(options: WaitOptions): Promise<PtyWait>;
  attach(sink: PtySink, options?: AttachOptions): SessionAttachment | Promise<SessionAttachment>;
  kill(): Promise<PtyExit>;
  [Symbol.dispose](): void;
}
export type SessionAttachment = Pick<SessionHandle, "write" | "keys" | "resize" | "capture" | "wait"> & { detach(): void; [Symbol.dispose](): void };

/** Where a shell's named sessions live: PtyRegistry in this process, or HeldSessions, a holder process each. */
export interface SessionHost {
  /** Start a session, issuing its handle in `scope`. */
  startSession(name: string, options: PtySessionOptions, owner: string | null, scope: HandleScope): SessionHandle | Promise<SessionHandle>;
  openSession(name: string, scope: HandleScope): SessionHandle;
  list(): PtySessionInfo[] | Promise<PtySessionInfo[]>;
  /** The names of the sessions whose program still runs. */
  readonly running: string[];
}

/** An unnamed PTY, owned by the caller that opened it. */
export class PtySession extends PtyControls {
  #pty: Pty;
  #onRelease: () => void;
  #released = false;
  constructor(pty: Pty, onRelease: () => void) {
    super(() => pty);
    this.#pty = pty;
    this.#onRelease = onRelease;
  }
  /** Hang up, as when a terminal window closes. The sink still receives exit(). */
  close(): void { this.#pty.hangUp(); }
  /** Releasing the session hangs up and frees its screen once the program has ended. */
  [Symbol.dispose]() {
    super[Symbol.dispose]();
    if (this.#released) return;
    this.#released = true;
    this.#pty.dispose();
    if (this.#pty.exit) this.#onRelease();
    else void this.#pty.exited.then(this.#onRelease);
  }
}

/** One caller's attachment to a named session. Releasing it detaches; the program keeps running. */
export class PtyAttachment extends PtyControls {
  #pty: Pty;
  #viewer: Viewer;
  constructor(pty: () => Pty, viewer: Viewer, scope?: HandleScope) {
    super(pty, scope, (reason) => this.#pty.detach(this.#viewer, reason));
    this.#pty = pty();
    this.#viewer = viewer;
  }
  /** With a reason, the sink's detached(reason) hears it first, as when the daemon revokes the handle a holder's viewer came through. */
  detach(reason?: string): void {
    if (typeof reason === "string") this.#pty.detach(this.#viewer, reason);
    else this.#pty.unview(this.#viewer);
  }
  [Symbol.dispose]() {
    super[Symbol.dispose]();
    this.detach();
  }
}

/**
 * A handle on a named session. Releasing the handle leaves the session running.
 * Closing the scope it was issued in revokes it and the attachments made through it.
 */
export class NamedPty extends PtyControls implements SessionHandle {
  #registry: PtyRegistry;
  #name: string;
  #lookup: () => Pty;
  #scope?: HandleScope;
  constructor(registry: PtyRegistry, name: string, pty: Pty, scope?: HandleScope) {
    super(() => registry.resolve(name, pty), scope);
    this.#registry = registry;
    this.#name = name;
    this.#lookup = accessors.get(this)!;
    this.#scope = scope;
  }
  info(): PtySessionInfo { return describe(this.#name, this.#lookup()); }
  /** Whether the session's shell is running a command: true, false, or null when the device cannot tell. */
  async busy(): Promise<boolean | null> { return await this.#lookup().busy(); }
  /**
   * Receive the session's output, starting with a redraw of its current screen. A
   * finished session's sink receives its redraw and exit() at once.
   */
  attach(sink: PtySink, options: AttachOptions = {}): PtyAttachment {
    if (!sink || (typeof sink !== "object" && typeof sink !== "function")) throw new Error("A PTY sink is required.");
    const { cols, rows, answers, keyboard } = attachOptionsSchema.parse(options);
    const pty = this.#lookup();
    // The latest viewer's terminal size wins, as in tmux.
    if (cols !== undefined || rows !== undefined) pty.resize(cols ?? pty.size.cols, rows ?? pty.size.rows);
    return new PtyAttachment(this.#lookup, pty.view(sink as SinkStub, { stream: true, answers, keyboard, replay: true, owner: false }), this.#scope);
  }
  /** Hang up if still running and remove the session. Resolves with how it ended. */
  async kill(): Promise<PtyExit> { return await this.#registry.kill(this.#name, this.#lookup()); }
}

function describe(name: string, pty: Pty): PtySessionInfo {
  return {
    name, command: pty.command, cwd: pty.cwd, pid: pty.pid, ...pty.size, title: pty.title,
    startedAt: pty.startedAt.toISOString(), running: !pty.exit, exit: pty.exit, viewers: pty.viewers,
    outputBytes: pty.outputBytes, owner: pty.owner,
  };
}

/**
 * Named sessions belong to this process, not to a connection, so later commands and
 * other peers can reach them. A running session lasts until it is killed or this process
 * stops. A finished one is removed `finishedMs` after its program ended, or sooner when
 * every place is taken and a new session needs one: the session that ended first goes.
 * Sessions someone is attached to are never removed this way.
 */
export class PtyRegistry implements SessionHost {
  #sessions = new Map<string, Pty>();
  /** When each finished session's program ended, in milliseconds since the epoch. */
  #ended = new Map<Pty, number>();
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #finishedMs: number;
  #onRemoved: (pty: Pty) => void;
  #disposed = false;

  /** `onRemoved` hears of each session killed or removed after it finished, as a holder process ends then. */
  constructor({ finishedMs = FINISHED_SESSION_MS, onRemoved = () => {} }: { finishedMs?: number; onRemoved?: (pty: { exited: Promise<PtyExit> }) => void } = {}) {
    this.#finishedMs = finishedMs;
    this.#onRemoved = onRemoved;
  }

  startSession(name: string, options: PtySessionOptions, owner: string | null, scope?: HandleScope): NamedPty {
    return new NamedPty(this, name, this.start(name, options, owner), scope);
  }
  openSession(name: string, scope?: HandleScope): NamedPty { return new NamedPty(this, name, this.get(name), scope); }

  start(name: string, options: PtySessionOptions = {}, owner: string | null = null): Pty {
    sessionNameSchema.parse(name);
    const parsed = programOptionsSchema.parse(options);
    if (this.#sessions.has(name)) throw new Error(`A PTY session named ${name} already exists. Kill it first.`);
    if (this.#sessions.size >= MAX_NAMED_PTYS && !this.#evictFinished()) {
      throw new Error(`Too many named PTY sessions: all ${MAX_NAMED_PTYS} are running or in use. Kill one first.`);
    }
    const pty = new Pty(parsed);
    pty.owner = owner;
    this.#sessions.set(name, pty);
    void pty.exited.then(() => {
      if (this.#disposed || !this.#holds(pty)) return;
      this.#ended.set(pty, Date.now());
      this.#later(pty, this.#finishedMs);
    });
    return pty;
  }

  /** Remove `pty` once nobody is attached, checking again a little later while someone is. */
  #later(pty: Pty, ms: number) {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#disposed || !this.#holds(pty)) return;
      if (pty.viewers) this.#later(pty, Math.min(this.#finishedMs, 60_000));
      else this.#remove(pty);
    }, ms);
    // A finished session must not keep this process alive.
    (timer as { unref?: () => void }).unref?.();
    this.#timers.add(timer);
  }

  #holds(pty: Pty): boolean {
    for (const held of this.#sessions.values()) if (held === pty) return true;
    return false;
  }

  #remove(pty: Pty) {
    for (const [name, held] of this.#sessions) {
      if (held === pty) this.#sessions.delete(name);
    }
    this.#ended.delete(pty);
    pty.dispose();
    this.#onRemoved(pty);
  }

  /** Make room by removing the finished session that ended first and has nobody attached; false when there is none. */
  #evictFinished(): boolean {
    let oldest: Pty | undefined;
    for (const [pty, at] of this.#ended) {
      if (!pty.viewers && (oldest === undefined || at < this.#ended.get(oldest)!)) oldest = pty;
    }
    if (!oldest) return false;
    this.#remove(oldest);
    return true;
  }

  get(name: string): Pty {
    sessionNameSchema.parse(name);
    const pty = this.#sessions.get(name);
    if (!pty) throw new Error(`No PTY session named ${name}.`);
    return pty;
  }

  /** A handle only controls the session it was issued for, never a later one with its name. */
  resolve(name: string, pty: Pty): Pty {
    if (this.#sessions.get(name) !== pty) throw new Error(`PTY session ${name} no longer exists.`);
    return pty;
  }

  list(): PtySessionInfo[] {
    return [...this.#sessions].map(([name, pty]) => describe(name, pty));
  }
  get running(): string[] { return this.list().flatMap((session) => session.running ? [session.name] : []); }

  async kill(name: string, pty: Pty): Promise<PtyExit> {
    this.resolve(name, pty);
    this.#sessions.delete(name);
    this.#ended.delete(pty);
    pty.dispose();
    this.#onRemoved(pty);
    return await pty.exited;
  }

  [Symbol.dispose]() {
    this.#disposed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    for (const pty of this.#sessions.values()) pty.dispose();
    this.#sessions.clear();
    this.#ended.clear();
  }
}

/** Start an unnamed PTY whose only viewer is the caller. */
export function openUnnamedPty(sink: PtySink, options: z.output<typeof ptyOptionsSchema>, onRelease: (session: PtySession) => void): PtySession {
  const { stream, respond, ...program } = options;
  const pty = new Pty(program);
  pty.view(sink as SinkStub, { stream, answers: !respond, replay: false, owner: true });
  const session: PtySession = new PtySession(pty, () => onRelease(session));
  return session;
}
