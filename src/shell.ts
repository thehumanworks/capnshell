import { spawn, type ChildProcess } from "node:child_process";
import type { Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import { RpcTarget } from "capnweb";
import treeKill from "tree-kill";
import { CNS_VERSION } from "./version.js";
import {
  accessPath, globFiles, hashFile, makeDirectory, moveFile, readDirectory, readFileChunk, renameFile, setModified, statPath, writeFileAt, writeWholeFile,
  type AccessOptions, type GlobOptions, type MoveOptions, type ReadFileOptions, type RenameOptions, type WriteAtOptions,
} from "./files.js";
import { listSkillFiles, listSkills, readSkillFile } from "./skills.js";
import { NetworkProxy, PortForward, portSchema } from "./forward.js";
import { bash, commandSchema, optionsSchema, powershell, powershellArgs, type RunOptions } from "./platform.js";
import { filterFor } from "./concealed-output.js";
import type { BrokerOption, SandboxBroker } from "./broker-sandbox.js";
import { programEnv } from "./program-env.js";
import {
  HandleScope, MAX_PTYS, openUnnamedPty, ptyOptionsSchema, PtyRegistry,
  type PtyOptions, type PtySession, type PtySessionOptions, type PtySink, type SessionHost,
} from "./pty.js";

export { MAX_TIMEOUT_MS, type RunOptions } from "./platform.js";
export {
  listedName, MAX_DIRECTORY_ENTRIES, MAX_FILE_CHUNK_BYTES, MAX_GLOB_RESULTS, MAX_NAME_LENGTH, MAX_WRITE_BYTES, NAME_RULE,
  type AccessOptions, type DirectoryEntry, type FileChunk, type FileHash, type FileKind, type FileStat, type GlobOptions, type MoveOptions,
  type ReadFileOptions, type RenameOptions, type WriteAtOptions,
} from "./files.js";
export {
  FINISHED_SESSION_MS, MAX_NAMED_PTYS, MAX_PTY_BACKLOG_BYTES, MAX_PTY_INPUT_BYTES, MAX_SCREEN_HISTORY, sessionNameSchema,
  type AttachOptions, type CaptureOptions, type KeysOptions, type PtyExit, type PtyOptions, type PtyScreen,
  type PtySessionInfo, type PtySessionOptions, type PtySink, type PtyWait, type WaitOptions,
  HandleScope, NamedPty, PtyAttachment, PtyRegistry, PtySession, type SessionHandle, type SessionHost,
} from "./pty.js";

/** ShellApi's hashFile and glob with a check of their own (files-grant.ts), for GrantedShell alone. */
export const hashThrough = Symbol("hashThrough");
export const globThrough = Symbol("globThrough");

export const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * The mesh secrets this device opened for a command, by the options object it runs with: run
 * conceals their values in what the command prints (ADR 0027). Only code here sets them
 * (granted-shell.ts), never a caller: the variables a caller sends in `env` are the caller's to
 * conceal, as only it knows which are secrets and which are literals such as LOG_LEVEL=debug.
 */
const ownSecrets = new WeakMap<object, Readonly<Record<string, string>>>();

/** `options`, whose `env` holds `secrets`, this device's own: run conceals them. */
export function concealing<T extends object>(options: T, secrets: Readonly<Record<string, string>>): T {
  ownSecrets.set(options, secrets);
  return options;
}

/** Forks per shell that have not been released. */
export const MAX_FORKS = 32;
/** Commands running at once per shell. */
export const MAX_COMMANDS = 4;
/** Bytes per exec sink call at most. */
export const MAX_EXEC_CHUNK_BYTES = 64 * 1024;
/** Why a closed shell's named-session handles and attachments stop working. */
export const HANDLES_REVOKED = "The shell that issued this PTY session handle has closed.";

export interface ShellInfo {
  platform: NodeJS.Platform;
  name: string;
  shell: "PowerShell" | "Bash";
  hostname: string;
  cwd: string;
  pid: number;
  /** The cns version the peer runs; absent from releases before it was reported. */
  version?: string;
  /** Calls the peer answers that older releases do not, so a caller can tell without trying them (FEATURES). */
  features?: string[];
}

/**
 * The calls this release answers that earlier ones did not: hashFile, renameFile and writeFileAt's
 * `part`, with which cns cp continues a partial copy on this device, moveFile, with which
 * cns mount renames a file or an empty folder, and exec's `broker` option (cns run --broker).
 */
export const FEATURES = ["hashFile", "renameFile", "moveFile", "broker"];
/** exec's options: run's, and `broker`, the routes and channel of cns run --broker (broker-sandbox.ts). */
export type ExecOptions = RunOptions & { broker?: BrokerOption };

/** `options` without `broker` and with `variables` added, still concealing what `options` conceals. */
function withVariables(options: ExecOptions, variables: Readonly<Record<string, string>>): RunOptions {
  const { broker: _, ...rest } = options;
  const env = (rest.env ?? {}) as Record<string, string>;
  const twice = Object.keys(variables).find((name) => Object.hasOwn(env, name));
  if (twice) throw new Error(`${twice} is given both as a variable and by --broker; give it once.`);
  const next = { ...rest, env: { ...env, ...variables } };
  const secrets = ownSecrets.get(options);
  return secrets ? concealing(next, secrets) : next;
}
export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Signal numbers differ across operating systems; report the executor's value. */
  signalNumber: number | null;
  timedOut: boolean;
  truncated: boolean;
  elapsedMs: number;
}
/** How an exec command ended; its output went to the sink. */
export type ExecResult = Omit<RunResult, "stdout" | "stderr" | "truncated">;
/** Receives a command's output as it is produced. Each call is awaited before the next: acknowledging is the flow control. */
export interface ExecSink {
  output(stream: "stdout" | "stderr", data: Uint8Array): void | Promise<void>;
}
/**
 * Supplies a command's standard input when the command's side asks for it. `read`
 * resolves with the next chunk of up to MAX_EXEC_CHUNK_BYTES, or null at the end of
 * the input. Each read is awaited, and the command's pipe drained, before the next:
 * asking is the flow control.
 */
export interface ExecInput {
  read(): Uint8Array | null | undefined | Promise<Uint8Array | null | undefined>;
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    treeKill(child.pid, "SIGKILL", (error) => { if (error) child.kill(); });
  } else {
    // The detached spawn gives this command its own POSIX process group.
    // Signal the group atomically rather than racing a userspace PID-tree walk.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) child.kill("SIGKILL");
    }
  }
}

// Only these prototype methods are exported. Internal state uses JS #private fields.
/** This machine, as a peer's handshake describes it. */
export function localShellInfo(): ShellInfo {
  return {
    platform: process.platform,
    name: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : process.env.WSL_DISTRO_NAME ? "wsl" : process.platform,
    shell: process.platform === "win32" ? "PowerShell" : "Bash",
    hostname: os.hostname(),
    cwd: os.homedir(),
    pid: process.pid,
    version: CNS_VERSION,
    features: [...FEATURES],
  };
}

export class ShellApi<H extends SessionHost = PtyRegistry> extends RpcTarget {
  #children = new Set<ChildProcess>();
  #ptys = new Set<PtySession>();
  #forks = new Set<ShellApi<H>>();
  #forwards = new Set<PortForward | NetworkProxy>();
  /** The named-session handles and attachments this shell issued; closing it revokes them. */
  #handles = new HandleScope();
  #registry: H;
  #closed = false;
  /** The last hashFile call: each waits for the one before, so a session reads one file at a time to hash it. */
  #hashing: Promise<unknown> = Promise.resolve();
  #released = Promise.withResolvers<void>();
  /** Set on forks, which close with their parent and cannot fork again. */
  #onClose?: () => void;
  /** Who named sessions started through this shell belong to; see PtySessionInfo.owner. */
  #owner: string | null;

  /**
   * Named PTY sessions live in the registry, shared by this process's connections: in this
   * process, or in a holder process each, for the daemon (held-sessions.ts).
   * `owner` marks the sessions this shell starts, such as with a paired device's
   * fingerprint. It is set here, never by a caller over RPC.
   */
  constructor(registry: H = new PtyRegistry() as SessionHost as H, { owner = null }: { owner?: string | null } = {}) {
    super();
    this.#registry = registry;
    this.#owner = owner;
  }

  info(): ShellInfo { return localShellInfo(); }

  /**
   * Start a command in a fresh noninteractive shell and resolve with how it ended once it has closed.
   * `filter` conceals the values of this device's own secrets among its variables in what it prints (`concealing`).
   */
  #start(command: string, options: RunOptions, stdin = false) {
    if (this.#closed) throw new Error("This shell session is closed.");
    // RPC callers are not necessarily TypeScript: validate at the trust boundary.
    // Stay below Windows' command-line limit after UTF-16/base64 encoding.
    commandSchema.parse(command);
    const { timeoutMs, cwd, env } = optionsSchema.parse(options);
    if (this.#children.size >= MAX_COMMANDS) throw new Error("Too many simultaneous commands.");

    const windows = process.platform === "win32";
    const executable = windows ? powershell() : bash;
    const args = windows ? powershellArgs(command, false) : ["--noprofile", "--norc", "-c", command];
    const started = Date.now();
    const child = spawn(executable, args, {
      cwd,
      // Never CNS_SECRETS_KEY, whether this process has it or the caller sent it (program-env.ts).
      env: programEnv({ ...process.env, ...env }),
      stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !windows,
    });
    this.#children.add(child);
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs) : undefined;
    const ended = new Promise<ExecResult>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.#children.delete(child);
      };
      child.once("error", (error) => {
        cleanup();
        reject(error);
      });
      child.once("close", (exitCode, signal) => {
        cleanup();
        resolve({
          exitCode,
          signal,
          signalNumber: signal ? os.constants.signals[signal] ?? null : null,
          timedOut,
          elapsedMs: Date.now() - started,
        });
      });
    });
    return { child, ended, filter: filterFor(ownSecrets.get(options)) };
  }

  async run(command: string, options: RunOptions = {}): Promise<RunResult> {
    const { child, ended, filter } = this.#start(command, options);
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    let remaining = MAX_OUTPUT_BYTES;
    let truncated = false;
    // Keep draining after the shared cap; max-buffer helpers usually kill the
    // process instead, which would change the shell's exit status and semantics.
    const capture = (chunks: Uint8Array[], data: Uint8Array) => {
      const length = Math.min(remaining, data.length);
      if (length) chunks.push(data.subarray(0, length));
      remaining -= length;
      if (length < data.length) truncated = true;
    };
    // The values are concealed before the cap, so that the cap never cuts one and shows its start.
    child.stdout!.on("data", (data: Buffer) => capture(stdout, filter ? filter.write("stdout", data) : data));
    child.stderr!.on("data", (data: Buffer) => capture(stderr, filter ? filter.write("stderr", data) : data));
    const result = await ended;
    if (filter) { capture(stdout, filter.end("stdout")); capture(stderr, filter.end("stderr")); }
    return { ...result, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), truncated };
  }

  /**
   * Run a command as `run` does, but push its output to `sink` as it is produced,
   * in chunks of up to MAX_EXEC_CHUNK_BYTES, without an output cap. Each `output`
   * call is awaited before more is read, so a slow caller slows the command rather
   * than growing this process's memory. A sink that fails kills the command.
   * With `input`, the command's standard input is a pipe fed from `input.read()`
   * until it returns null; without it, standard input is closed, as for `run`. An
   * input that fails, or sends something other than a chunk, kills the command too.
   * Releasing the shell kills the command and settles the call even while the
   * sink has not acknowledged output.
   * With `broker` (cns run --broker), a listener on loopback serves the command alone, until it
   * ends, and the command gets its URLs and placeholders as variables (broker-sandbox.ts).
   */
  async exec(sink: ExecSink, command: string, options: ExecOptions = {}, input?: ExecInput): Promise<ExecResult> {
    if (!sink || (typeof sink !== "object" && typeof sink !== "function")) throw new Error("An exec sink is required.");
    if (input !== undefined && input !== null && typeof input !== "object" && typeof input !== "function") throw new Error("An exec input must be an object with a read method.");
    let broker: SandboxBroker | undefined;
    if (options && typeof options === "object" && options.broker !== undefined) {
      if (this.#closed) throw new Error("This shell session is closed.");
      broker = await (await import("./broker-sandbox.js")).SandboxBroker.open(options.broker);
    }
    let started: { child: ChildProcess; ended: Promise<ExecResult>; filter: ReturnType<typeof filterFor> };
    try { started = this.#start(command, broker ? withVariables(options, broker.variables) : options, !!input); }
    catch (error) { await broker?.close(); throw error; }
    broker?.admit(started.child.pid);
    const { child, ended, filter } = started;
    const stdout = child.stdout!;
    const stderr = child.stderr!;
    let pending = Promise.resolve();
    let waiting = 0;
    let failure: unknown;
    let exited = false;
    const fail = (error: unknown, fallback: string) => {
      if (failure !== undefined) return;
      failure = error ?? new Error(fallback);
      killTree(child);
    };
    const forward = (stream: "stdout" | "stderr", data: Uint8Array) => {
      if (failure !== undefined) return;
      waiting++;
      stdout.pause();
      stderr.pause();
      pending = pending.then(async () => {
        for (let offset = 0; offset < data.length && failure === undefined; offset += MAX_EXEC_CHUNK_BYTES) {
          await sink.output(stream, new Uint8Array(data.buffer, data.byteOffset + offset, Math.min(MAX_EXEC_CHUNK_BYTES, data.length - offset)));
        }
      }).catch((error: unknown) => fail(error, "The exec sink failed.")).finally(() => {
        if (--waiting === 0 && failure === undefined) {
          stdout.resume();
          stderr.resume();
        }
      });
    };
    const deliver = (stream: "stdout" | "stderr", data: Uint8Array) => {
      const shown = filter ? filter.write(stream, data) : data;
      if (shown.length) forward(stream, shown);
    };
    stdout.on("data", (data: Buffer) => deliver("stdout", data));
    stderr.on("data", (data: Buffer) => deliver("stderr", data));
    if (input && child.stdin) {
      const stdin = child.stdin;
      // A command that exits, or closes its input, before reading all of it is not an error.
      stdin.on("error", () => {});
      void (async () => {
        try {
          while (!exited && failure === undefined && stdin.writable) {
            const chunk = await input.read();
            if (exited || failure !== undefined || !stdin.writable) return;
            if (chunk === null || chunk === undefined) { stdin.end(); return; }
            if (!(chunk instanceof Uint8Array) || chunk.byteLength > MAX_EXEC_CHUNK_BYTES) {
              throw new Error(`exec input chunks must be Uint8Arrays of at most ${MAX_EXEC_CHUNK_BYTES} bytes.`);
            }
            if (!stdin.write(chunk)) {
              await new Promise<void>((resolve) => {
                const done = () => { stdin.off("drain", done); stdin.off("close", done); resolve(); };
                stdin.once("drain", done);
                stdin.once("close", done);
              });
            }
          }
        } catch (error) {
          // Once the command has ended, its input no longer matters.
          if (!exited) fail(error, "The exec input failed.");
        }
      })();
    }
    let result: ExecResult;
    try {
      result = await ended;
    } finally {
      exited = true;
      child.stdin?.destroy();
      // The broker ends with the command: its URL then refuses connections, and replies under way stop.
      await broker?.close();
    }
    // The output has ended: what the filters held back goes out after the rest.
    if (filter) for (const stream of ["stdout", "stderr"] as const) { const rest = filter.end(stream); if (rest.length) forward(stream, rest); }
    // A released shell's caller is gone: do not wait on its sink.
    await Promise.race([pending, this.#released.promise]);
    if (failure !== undefined) throw failure;
    return result;
  }

  /** Describe a file or directory; a system error such as ENOENT is thrown when there is none. */
  async stat(path: string) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return statPath(path);
  }

  /** Resolve when the path is readable, and writable with `{ write: true }`. */
  async access(path: string, options: AccessOptions = {}) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return accessPath(path, options);
  }

  async readdir(path: string) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return readDirectory(path);
  }

  /** Create a directory and its missing parents. */
  async mkdir(path: string) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return makeDirectory(path);
  }

  /** Absolute paths of the files under `cwd` that match a glob pattern. */
  async glob(pattern: string, cwd: string, options: GlobOptions = {}) {
    if (this.#closed) throw new Error("This shell session is closed.");
    // A walk nobody waits for ends: the connection, or the borrower of this fork, went.
    return globFiles(pattern, cwd, options, { stopped: () => this.#closed });
  }

  /** Up to MAX_FILE_CHUNK_BYTES of a file from `offset`; read a larger file in several calls. */
  async readFile(path: string, options: ReadFileOptions = {}) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return readFileChunk(path, options);
  }

  /** Replace a file's contents in place, through links, with up to MAX_WRITE_BYTES. */
  async writeFile(path: string, data: Uint8Array) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return writeWholeFile(path, data);
  }

  /** Write up to MAX_WRITE_BYTES into a file at an offset, creating it if needed; send a larger file in several calls. */
  async writeFileAt(path: string, data: Uint8Array, options: WriteAtOptions = {}) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return writeFileAt(path, data, options);
  }

  /** The SHA-256 of a regular file's first `length` bytes, or all of it, worked out here, one file at a time. */
  async hashFile(path: string, length?: number) {
    return this[hashThrough](path, length);
  }

  /**
   * hashFile with the file opened by `opened`, and glob with each folder read by `list`: how a
   * paired device's GrantedShell has them, its paths checked first (files-grant.ts). A symbol
   * names each, so no device can call them over RPC.
   */
  async [hashThrough](path: string, length?: number, opened?: (file: string) => Promise<FileHandle>) {
    if (this.#closed) throw new Error("This shell session is closed.");
    const turn = this.#hashing.then(() => hashFile(path, length, { stopped: () => this.#closed, ...opened ? { opened } : {} }));
    this.#hashing = turn.catch(() => {});
    return turn;
  }

  async [globThrough](pattern: string, cwd: string, options: GlobOptions, list: (directory: string) => Promise<Dirent[]>) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return globFiles(pattern, cwd, options, { stopped: () => this.#closed, list });
  }

  /** Put a partial copy, written with writeFileAt's `part`, in place over the file beside it it is named for. */
  async renameFile(from: string, to: string, options: RenameOptions = {}) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return renameFile(from, to, options);
  }

  /** Rename a file, or an empty folder, within `root` (cns mount's MOVE); `from` and `to` are below it, separated by `/`. */
  async moveFile(root: string, from: string, to: string, options: MoveOptions = {}) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return moveFile(root, from, to, options);
  }

  /** Set a file's modification time, so that a copy keeps its source's. */
  async setModified(path: string, mtimeMs: number) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return setModified(path, mtimeMs);
  }

  /** This device's agent skills: the directories in ~/.agents/skills that hold a SKILL.md (skills.ts). */
  async skills() {
    if (this.#closed) throw new Error("This shell session is closed.");
    return listSkills();
  }

  /** The files of one skill, by path relative to its directory. */
  async skillFiles(name: string) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return listSkillFiles(name);
  }

  /** Up to MAX_FILE_CHUNK_BYTES of one of a skill's files from `offset`. */
  async readSkillFile(name: string, file: string, options: ReadFileOptions = {}) {
    if (this.#closed) throw new Error("This shell session is closed.");
    return readSkillFile(name, file, options);
  }

  /**
   * Start a program on a pseudo-terminal so interactive CLIs and TUIs render. Output
   * and the final status are pushed to the caller's sink; the returned session takes
   * input, resizes, renders its screen on request and hangs up. Release the session
   * when done with it: that also hangs up and frees its screen.
   */
  openPty(sink: PtySink, options: PtyOptions = {}): PtySession {
    if (this.#closed) throw new Error("This shell session is closed.");
    if (!sink || (typeof sink !== "object" && typeof sink !== "function")) throw new Error("A PTY sink is required.");
    const parsed = ptyOptionsSchema.parse(options);
    // Sessions count until released, because their screens remain capturable.
    if (this.#ptys.size >= MAX_PTYS) throw new Error("Too many PTY sessions; release finished ones first.");
    const session = openUnnamedPty(sink, parsed, (released) => this.#ptys.delete(released));
    this.#ptys.add(session);
    return session;
  }

  /**
   * Start a named PTY session without a viewer. It belongs to this process rather
   * than the connection, so later connections can reach it with ptySession(name).
   * The returned handle is this shell's: closing the shell revokes it.
   */
  startPtySession(name: string, options: PtySessionOptions = {}): ReturnType<H["startSession"]> {
    if (this.#closed) throw new Error("This shell session is closed.");
    return this.#registry.startSession(name, options, this.#owner, this.#handles) as ReturnType<H["startSession"]>;
  }

  /**
   * A handle on a named session. Releasing the handle leaves the session running.
   * Closing this shell revokes the handle and the attachments made through it.
   */
  ptySession(name: string): ReturnType<H["openSession"]> {
    if (this.#closed) throw new Error("This shell session is closed.");
    return this.#registry.openSession(name, this.#handles) as ReturnType<H["openSession"]>;
  }

  ptySessions(): ReturnType<H["list"]> {
    if (this.#closed) throw new Error("This shell session is closed.");
    return this.#registry.list() as ReturnType<H["list"]>;
  }

  /**
   * Carry TCP connections to `port` on localhost here, for cns forward (forward.ts): the handle's
   * connect(sink) opens one. Releasing the handle, or closing this shell, closes them. There is
   * no host to name, so a forward never reaches another machine.
   */
  forward(port: number): PortForward {
    if (this.#closed) throw new Error("This shell session is closed.");
    const forward = new PortForward(portSchema.parse(port), this.#owner, (ended) => this.#forwards.delete(ended));
    this.#forwards.add(forward);
    return forward;
  }

  /**
   * Carry TCP connections to hosts on this device's private local networks, for cns proxy
   * (docs/adr/0015-socks-proxy.md): the handle's connect(host, port, sink) opens one. The device
   * itself is reached on the ports for which `itself` says nothing; this shell's own caller may
   * reach every one. Releasing the handle, or closing this shell, closes them.
   */
  proxy(itself: (port: number) => string | undefined = () => undefined): NetworkProxy {
    if (this.#closed) throw new Error("This shell session is closed.");
    const proxy = new NetworkProxy(this.#owner, itself, (ended) => this.#forwards.delete(ended));
    this.#forwards.add(proxy);
    return proxy;
  }

  /**
   * Another shell on this peer with its own command limit, sharing its named sessions.
   * Releasing the fork kills the commands it started, closes its unnamed PTYs and
   * revokes the named-session handles it issued, so a caller can cancel a run without
   * closing the connection. The named sessions themselves keep running.
   */
  fork(): ShellApi<H> {
    if (this.#closed) throw new Error("This shell session is closed.");
    // One level only, so MAX_FORKS bounds what a connection can hold.
    if (this.#onClose) throw new Error("A forked shell cannot fork; fork the original shell.");
    if (this.#forks.size >= MAX_FORKS) throw new Error("Too many forked shells; release some first.");
    const fork = new ShellApi<H>(this.#registry, { owner: this.#owner });
    fork.#onClose = () => this.#forks.delete(fork);
    this.#forks.add(fork);
    return fork;
  }

  [Symbol.dispose]() {
    if (this.#closed) return;
    this.#closed = true;
    this.#released.resolve();
    for (const child of this.#children) killTree(child);
    for (const pty of this.#ptys) pty[Symbol.dispose]();
    for (const forward of this.#forwards) forward[Symbol.dispose]();
    this.#handles.close(HANDLES_REVOKED);
    for (const fork of this.#forks) fork[Symbol.dispose]();
    this.#onClose?.();
  }
}
