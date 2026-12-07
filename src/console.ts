import readline from "node:readline";
import type { RpcStub } from "capnweb";
import { formatSessions } from "./commands/one-shot.js";
import { errorMessage } from "./errors.js";
import {
  MAX_TIMEOUT_MS, type ExecInput, type ExecOptions, type ExecResult, type ExecSink, type PtyOptions, type PtySessionInfo, type PtySessionOptions, type PtySink, type RunOptions, type RunResult, type ShellApi, type ShellInfo,
} from "./shell.js";
import { attachSession, attachTerminal, type RemoteNamedPty, type RemotePty } from "./terminal.js";

export interface PeerSummary {
  id: string;
  info: ShellInfo;
  /** Set for an authenticated paired device; `daemon` for the daemons' standing link rather than one command's connection. */
  peer?: { name: string; fingerprint: string; daemon: boolean; via: "direct" | "relay" };
}
/** A peer's file operations, as cns cp uses them. */
export type RemoteFiles = Pick<RpcStub<ShellApi>, "stat" | "readdir" | "mkdir" | "readFile" | "writeFile" | "writeFileAt" | "hashFile" | "renameFile">;

/** A daemon's standing link, lent to one local command; see PeerController.lend. */
export interface LentLink {
  /** A fork of the device's shell, or the shell itself when the device grants no shell. */
  shell: RpcStub<ShellApi>;
  via: "direct" | "relay";
}

export interface PeerController {
  peers(): Promise<PeerSummary[]>;
  /**
   * Lend a local command the daemon's standing link to the paired device with `publicKey`,
   * so the command need not dial it: undefined when there is no such link. `lost` runs if
   * the link ends before `released` aborts, which the borrower does when it is done.
   */
  lend?(publicKey: string, released: AbortSignal, lost: () => void): Promise<LentLink | undefined>;
  info(id: string): Promise<ShellInfo>;
  /** Aborting `signal` kills the command. */
  run(id: string, command: string, options: RunOptions, signal?: AbortSignal): Promise<RunResult>;
  openPty(id: string, sink: PtySink, options: PtyOptions): Promise<RemotePty>;
  ptySessions(id: string): Promise<PtySessionInfo[]>;
  startPtySession(id: string, name: string, options: PtySessionOptions): Promise<PtySessionInfo>;
  ptySession(id: string, name: string): Promise<RemoteNamedPty>;
  /**
   * A fork of the peer's shell with its own command limit, for callers that use the
   * whole ShellApi: commands, files and sessions. Releasing it kills its commands.
   */
  shell(id: string): Promise<RpcStub<ShellApi>>;
}

/** What one-shot commands such as cns run and cns cp use on the connection they made. */
export interface ConnectionController extends PeerController {
  /**
   * Like run, but stream the output to `sink` as it arrives and, with `input`, feed the
   * command's standard input from it.
   */
  exec(id: string, sink: ExecSink, command: string, options: ExecOptions, input?: ExecInput): Promise<ExecResult>;
  /** The peer's file operations on this connection. Unlike `shell`, they need only the files grant. */
  files(id: string): RemoteFiles;
}

const help = `
  Type a shell command to execute it on the selected peer.
    :peers             List connected peers.
    :use ID            Select a peer explicitly.
    :info              Show the selected peer's platform, shell and process ID.
    :cwd [PATH]        Show/set its remote working directory (absolute, no quotes).
    :timeout [MS]      Show/set its deadline; 0 disables it (the default).
    :shell [COMMAND]     Open an interactive terminal (login shell or COMMAND) on it.
    :sessions          List its named PTY sessions (started with cns shell --name).
    :attach NAME       Attach to a named session; Ctrl-] detaches and leaves it running.
    :help              Show this help.
    :quit              Exit this console; the daemon keeps running.
  Each command starts a fresh shell without persistent state; use :shell for TUIs.
`;

/** Selection belongs to a console, never to the shared daemon or another attachment. */
export function openConsole(controller: PeerController, onQuit: () => void) {
  const lines = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  const settings = new Map<string, { cwd: string; timeoutMs: number }>();
  let selected: string | undefined;
  let explicit = false;
  let selectionRequired = false;
  let closed = false;
  let inputEnded = false;
  lines.once("close", () => { inputEnded = true; });
  let busy = false;
  let revision = 0;
  const cancelled = new AbortController();

  const close = () => {
    if (closed) return;
    closed = true;
    cancelled.abort();
    lines.close();
  };

  // Readline keeps editing the prompt line from keypresses. Detach it while the
  // remote program owns the terminal, then give it back unchanged.
  async function terminal(id: string, target: { command?: string; session?: string }, options: { cwd: string; timeoutMs: number }) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(":shell and :attach require an interactive local terminal. Use cns shell with piped input.");
    const keypress = process.stdin.listeners("keypress") as ((...args: unknown[]) => void)[];
    for (const listener of keypress) process.stdin.off("keypress", listener);
    try {
      const outcome = target.session !== undefined
        ? await attachSession(controller, id, target.session, { signal: cancelled.signal })
        : await attachTerminal((sink, ptyOptions) => controller.openPty(id, sink, ptyOptions),
          { ...options, command: target.command }, { signal: cancelled.signal });
      const result = outcome.exit;
      if (!result) {
        console.log(`[detached from ${target.session}${"detached" in outcome && outcome.detached ? `: ${outcome.detached}` : ""}]`);
        return;
      }
      if (result.error) console.error(`Error: ${result.error}`);
      console.log(`\r\n[exit=${result.exitCode ?? result.signal ?? "unknown"}; ${result.elapsedMs} ms${result.timedOut ? "; TIMED OUT" : ""}]`);
    } finally {
      for (const listener of keypress) process.stdin.on("keypress", listener);
      process.stdin.resume();
    }
  }
  const quit = () => { close(); onQuit(); };
  lines.on("SIGINT", quit);

  async function peers() {
    const available = await controller.peers();
    if (selected && !available.some((peer) => peer.id === selected)) {
      selected = undefined;
      selectionRequired = true;
    }
    if (!explicit && available.length > 1) {
      selected = undefined;
      selectionRequired = true;
    }
    if (!selected && !selectionRequired && available.length === 1) selected = available[0]!.id;
    for (const peer of available) {
      if (!settings.has(peer.id)) settings.set(peer.id, { cwd: peer.info.cwd, timeoutMs: 0 });
    }
    for (const id of settings.keys()) if (!available.some((peer) => peer.id === id)) settings.delete(id);
    return available;
  }

  async function refresh() {
    const current = ++revision;
    try {
      const available = await peers();
      if (closed || inputEnded || busy || current !== revision) return;
      const peer = available.find((peer) => peer.id === selected);
      lines.setPrompt(peer ? `${peer.peer?.name ?? peer.id} (${peer.info.name})> ` : "cns (:use ID)> ");
      lines.prompt();
    } catch (error) {
      if (!closed) console.error(`Error: ${errorMessage(error)}`);
    }
  }

  // Begin reading immediately so piped commands cannot disappear during the first RPC.
  void (async () => {
    console.log(help);
    void refresh();
    for await (const raw of lines) {
      if (closed) break;
      busy = true;
      try {
        const line = raw.trim();
        if (line === ":quit") { quit(); break; }
        if (line === ":help") console.log(help);
        else if (line) {
          const available = await peers();
          if (line === ":peers") {
            console.log(available.length ? available.map(({ id, info, peer }) =>
              `${id === selected ? "*" : " "} ${id} ${peer ? `${peer.name} (paired, ${peer.fingerprint}) ` : ""}${info.hostname} ${info.platform}/${info.shell} pid=${info.pid}`).join("\n") : "No connected peers.");
          } else if (line.startsWith(":use ")) {
            const wanted = line.slice(5).trim();
            const id = available.find((peer) => peer.id === wanted)?.id ?? available.find((peer) => peer.peer?.name === wanted)?.id;
            if (!id) throw new Error(`Unknown peer ${wanted}. Use :peers, then :use ID or :use NAME.`);
            selected = id;
            explicit = true;
            console.log(`Selected ${id}.`);
          } else {
            // Capture the ID before awaiting anything. Disconnects cannot redirect this command.
            const id = selected;
            if (!id) throw new Error("Select a connected peer with :peers and :use ID.");
            const options = settings.get(id)!;
            if (line === ":info") console.log(JSON.stringify(await controller.info(id), null, 2));
            else if (line === ":cwd") console.log(options.cwd);
            else if (line.startsWith(":cwd ")) {
              options.cwd = line.slice(5).trim();
              console.log(`Remote cwd: ${options.cwd}`);
            } else if (line === ":timeout" || line.startsWith(":timeout ")) {
              if (line !== ":timeout") {
                const value = Number(line.slice(9));
                if (!Number.isInteger(value) || value < 0 || value > MAX_TIMEOUT_MS) throw new Error("Invalid timeout.");
                options.timeoutMs = value;
              }
              console.log(options.timeoutMs === 0 ? "Timeout: disabled" : `Timeout: ${options.timeoutMs} ms`);
            } else if (line === ":shell" || line.startsWith(":shell ")) {
              await terminal(id, { command: line.slice(5).trim() || undefined }, { ...options });
            } else if (line === ":sessions") {
              const sessions = await controller.ptySessions(id);
              console.log(sessions.length ? formatSessions(sessions) : "No named PTY sessions.");
            } else if (line.startsWith(":attach ")) {
              await terminal(id, { session: line.slice(8).trim() }, { ...options });
            } else if (line.startsWith(":")) throw new Error("Unknown command. Try :help.");
            else {
              const result = await controller.run(id, raw, { ...options });
              if (result.stdout) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : result.stdout + "\n");
              if (result.stderr) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : result.stderr + "\n");
              console.log(`[exit=${result.exitCode ?? result.signal ?? "unknown"}; ${result.elapsedMs} ms${result.timedOut ? "; TIMED OUT" : ""}${result.truncated ? "; OUTPUT TRUNCATED at 1 MiB" : ""}]`);
            }
          }
        }
      } catch (error) {
        if (!closed) console.error(`Error: ${errorMessage(error)}`);
      } finally { busy = false; }
      if (!closed) await refresh();
    }
    if (!closed) quit();
  })();
  return { close, refresh };
}
