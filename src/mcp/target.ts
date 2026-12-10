import type { RpcStub } from "capnweb";
import { connectControl } from "../commands/daemon.js";
import type { PeerController, PeerSummary } from "../console.js";
import { openDeviceLink } from "../device-link.js";
import type { GrantedShell, SecretSummary, WithSecrets } from "../granted-shell.js";
import { fingerprint, loadIdentity } from "../identity.js";
import { reachablePeers } from "../peers.js";
import type { PtySessionInfo, PtySessionOptions, RunOptions, RunResult, ShellApi } from "../shell.js";
import { plain, type RemoteNamedPty } from "../terminal.js";

/**
 * The file calls the file tools and copy_files make, which the `files` grant covers on a paired
 * device, and the skill calls the skill tools make, which `skills` or `files` covers.
 */
export type PeerFiles = Pick<ShellApi, "stat" | "readdir" | "mkdir" | "glob" | "readFile" | "writeFile" | "skills" | "skillFiles" | "readSkillFile"
  | "writeFileAt" | "hashFile" | "renameFile">;

/** The controller calls the tools make; terminals need a local TTY and are left out. */
export type ToolController = Pick<PeerController, "peers" | "info" | "ptySessions" | "ptySession"> & {
  /** `secrets` names mesh secrets the peer reads, which it sets as the command's variables. */
  run(id: string, command: string, options: WithSecrets<RunOptions>): Promise<RunResult>;
  startPtySession(id: string, name: string, options: WithSecrets<PtySessionOptions>): Promise<PtySessionInfo>;
  /** The peer's files and skills, for the length of one call: closing the link releases them. */
  files(id: string): Promise<PeerFiles>;
  /** The mesh secrets the peer reads, by name and never by value; it needs the shell grant there. */
  secrets(id: string): Promise<SecretSummary[]>;
};

/** One connection, opened for one tool call. Closing it ends the call's remote work. */
export interface Link {
  controller: ToolController;
  /** The ID of the peer to use: `requested`, else the only one connected. */
  peer(requested: string | undefined): Promise<string>;
  /**
   * Every device this connection may reach, whether or not it answers now, for a tool that asks
   * them all, such as find_files; without it, the peers the controller lists.
   */
  devices?(): Promise<Reachable[]>;
  /** Set once the connection has broken, unless close() broke it. */
  readonly lost: boolean;
  close(): void;
}

/** A device a Link may reach, by name. */
export interface Reachable {
  name: string;
  /** What it lets this device use, as saved here, when that is known. */
  grants?: readonly string[];
  /** Why it cannot be reached now, when that is known without asking it. */
  away?: string;
  /** For a member of a mesh rather than a device paired directly, where that is known: the mesh, whose grants cns mesh allow sets. */
  mesh?: string;
}

/** Where the tools' peers are: one paired device, or the devices linked to the local daemon. */
export interface McpTarget {
  /** For messages, such as the paired device's name. */
  readonly label: string;
  /** This device's name for the paired device the tools reach, when there is one. */
  readonly device?: string;
  /** The working directory for commands and sessions that do not name one. */
  readonly cwd?: string;
  open(signal: AbortSignal): Promise<Link>;
  /** What to run when the peer `name` cannot be reached through this target, for an error that names it. */
  unreachable?(name: string): string;
  /**
   * `error`, from a call copy_files made, explained when it came from a local daemon too old to
   * pass on the calls a copy writes with (writeFileAt, hashFile and renameFile); else `error`.
   */
  olderDaemon?(error: unknown): unknown;
}

/** The ID the one paired device of a `cns mcp DEVICE` server has. */
export const DEVICE_PEER = "p1";
/** Tool calls in progress at once; each holds a connection. */
export const MAX_CALLS = 16;

/** Refuse calls beyond MAX_CALLS, so a busy client cannot exhaust a device's connection slots. */
function limitCalls(open: (signal: AbortSignal) => Promise<Link>): (signal: AbortSignal) => Promise<Link> {
  let active = 0;
  return async (signal) => {
    if (active >= MAX_CALLS) throw new Error(`Too many tool calls in progress (${MAX_CALLS}); wait for some to finish.`);
    active++;
    let link: Link;
    try { link = await open(signal); }
    catch (error) {
      active--;
      throw error;
    }
    let counted = true;
    return {
      controller: link.controller,
      peer: (requested) => link.peer(requested),
      ...link.devices ? { devices: () => link.devices!() } : {},
      get lost() { return link.lost; },
      close() {
        if (counted) {
          counted = false;
          active--;
        }
        link.close();
      },
    };
  };
}

/**
 * Reach one paired device for each call as `cns run` does: over the local daemon's standing
 * link to it when there is one, else a new encrypted connection. Closing a call's connection
 * makes the device kill its commands and end its waits.
 */
export function pairedTarget(expect: { name: string; publicKey: string; addresses: string[] }, cwd?: string): McpTarget {
  return {
    label: expect.name,
    device: expect.name,
    cwd,
    unreachable: (name) => name === expect.name || name === DEVICE_PEER
      ? `cns doctor ${expect.name} shows how this device reaches it; its daemon must run there (cns up).`
      : `This server reaches only ${expect.name}: to reach every device linked to the local daemon, serve cns mcp without a device name.`,
    open: limitCalls(async (signal) => {
      // Prove this device's identity and require the saved one on the other end.
      const identity = loadIdentity();
      if (!identity) throw new Error("This device has no identity yet; run cns identity or cns up first.");
      // The local daemon's standing link to the device, lent for this call, or else an encrypted
      // channel to it at the first saved address, or the relay, that answers as it.
      const link = await openDeviceLink(expect, identity, signal);
      const { remote, via } = link;
      let closed = false;
      let lost = false;
      remote.onRpcBroken(() => { if (!closed) lost = true; });
      const controller: ToolController = {
        async peers() {
          return [{ id: DEVICE_PEER, info: await plain(remote.info()), peer: { name: expect.name, fingerprint: fingerprint(expect.publicKey), daemon: false, via } }];
        },
        async info() { return await plain(remote.info()); },
        async run(_id, command, options) { return await plain(remote.run(command, options)); },
        async ptySessions() { return await plain(remote.ptySessions()); },
        async startPtySession(_id, name, options) {
          using session = await remote.startPtySession(name, options);
          return await plain(session.info());
        },
        async ptySession(_id, name) { return await remote.ptySession(name) as unknown as RemoteNamedPty; },
        async files() { return remote as unknown as PeerFiles; },
        async secrets() { return await plain((remote as unknown as RpcStub<GrantedShell>).secretNames()); },
      };
      return {
        controller,
        get lost() { return lost; },
        async peer(requested) {
          if (requested !== undefined && requested !== DEVICE_PEER && requested !== expect.name) {
            throw new Error(`Unknown peer ${requested}. This server reaches one paired device, ${expect.name}, as peer ${DEVICE_PEER}.`);
          }
          return DEVICE_PEER;
        },
        close() {
          if (closed) return;
          closed = true;
          remote[Symbol.dispose]();
          link.close("MCP call ended");
        },
      };
    }),
  };
}

/**
 * Explain a call the local daemon does not offer: it was started by an older cns, which
 * keeps running after cns is upgraded until the daemon restarts.
 */
function olderDaemon(error: unknown, statePath: string | undefined, what = "file access"): unknown {
  if (!(error instanceof TypeError) || !/^'\w+' is not a function\.$/.test(error.message)) return error;
  const state = statePath === undefined ? "" : ` --state ${statePath}`;
  return new Error(
    `The local daemon runs an older cns than this one and does not offer ${what}. Restart it with cns daemon restart${state}; ` +
    "if it runs as a service and cns has moved, as an upgrade can do, run cns up --install instead.",
    { cause: error },
  );
}

/**
 * The ID of the daemon peer `requested` names, as an ID or a paired device's name,
 * else the only one connected.
 */
export function resolvePeer(connected: readonly PeerSummary[], requested: string | undefined): string {
  const ids = connected.map((peer) => peer.id);
  if (requested !== undefined) {
    if (ids.includes(requested)) return requested;
    // A paired device's name selects its standing link to the daemon; a command's one-off connection offers nothing.
    const named = connected.find((peer) => peer.peer?.name === requested && peer.peer.daemon);
    if (named) return named.id;
    const hint = connected.some((peer) => peer.peer?.daemon) ? " Pass a paired device's name: its ID changes whenever it reconnects." : "";
    throw new Error(`Unknown peer ${requested}. ${ids.length ? `Connected peers: ${listPeers(connected)}.${hint}` : "No peers are connected to the daemon."}`);
  }
  if (ids.length === 1) return ids[0]!;
  throw new Error(ids.length ? `Several peers are connected (${listPeers(connected)}); pass peer to choose one.` : "No peers are connected to the daemon.");
}

/** Each peer by the name to pass as `peer`, with its ID for now: `studio (p4), p7`. */
function listPeers(connected: readonly PeerSummary[]): string {
  return connected.map((peer) => peer.peer?.daemon ? `${peer.peer.name} (${peer.id})` : peer.id).join(", ");
}

/**
 * Reach the peers connected to the local daemon. Each call reads the daemon's
 * state afresh, so a restarted daemon is found again. Closing a call's control
 * connection makes the daemon kill its commands and end its waits.
 */
export function daemonTarget(statePath?: string, cwd?: string): McpTarget {
  return {
    label: "the local daemon",
    cwd,
    unreachable: (name) => `cns doctor ${name} shows how this device reaches it; its daemon must run there (cns up), and link to this one's.`,
    olderDaemon: (error) => olderDaemon(error, statePath, "copies between devices"),
    open: limitCalls(async (signal) => {
      signal.throwIfAborted();
      const connection = await connectControl(statePath).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          const state = statePath === undefined ? "" : ` --state ${statePath}`;
          throw new Error(`No local daemon is running. Start it with cns up${state}.`, { cause: error });
        }
        throw error;
      });
      if (signal.aborted) {
        connection.close();
        throw signal.reason;
      }
      let closed = false;
      let lost = false;
      connection.remote.onRpcBroken(() => { if (!closed) lost = true; });
      const { remote } = connection;
      const forks: { [Symbol.dispose](): void }[] = [];
      return {
        controller: {
          ...connection.controller,
          async files(id) {
            // The peer's own file calls, which a paired device allows with the files grant alone.
            const files = await remote.files(id).catch((error: unknown) => { throw olderDaemon(error, statePath); });
            forks.push(files);
            return files as unknown as PeerFiles;
          },
          // Closing the connection, as cancelling the call does, kills the command.
          async run(id, command, options) {
            return await plain(remote.runWhileConnected(id, command, options));
          },
          async secrets(id) {
            // A fork of the peer's shell, which the peer needs to grant anyway.
            const shell = await remote.shell(id) as unknown as RpcStub<GrantedShell>;
            forks.push(shell);
            return await plain(shell.secretNames());
          },
        },
        get lost() { return lost; },
        async peer(requested) {
          return resolvePeer(await connection.controller.peers(), requested);
        },
        async devices() {
          // The paired devices linked to the daemon, but not a command's own connection, as the gateway's or a one-off code's is; then those paired here and not linked now.
          const linked = new Set((await connection.controller.peers()).flatMap((summary) => summary.peer?.daemon ? [summary.peer.name] : []));
          const saved = reachablePeers(() => {}).filter((entry) => !entry.gateway);
          return [
            ...[...linked].map((name) => ({ name, grants: saved.find((entry) => entry.name === name)?.grants.outgoing })),
            ...saved.filter((entry) => !linked.has(entry.name)).map((entry) => ({ name: entry.name, grants: entry.grants.outgoing, away: "not linked to this device's daemon now" })),
          ];
        },
        close() {
          if (closed) return;
          closed = true;
          for (const fork of forks.splice(0)) fork[Symbol.dispose]();
          connection.close();
        },
      };
    }),
  };
}
