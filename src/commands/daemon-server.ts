import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import Bun from "bun";
import { newBunWebSocketRpcSession, RpcTarget, type BunWebSocketTransport } from "capnweb";
import type { ConnectionController, PeerController } from "../console.js";
import type { Decision, Proposal } from "../pairing.js";
import { MAX_ONE_OFF_MS, type Asked, type Ran } from "../one-off.js";
import type { KeptForwards } from "../kept-forwards.js";
import type { CommandQueue } from "../queue.js";
import type { AccessOptions, GlobOptions, PtyOptions, PtySessionOptions, PtySink, ReadFileOptions, RenameOptions, RunOptions, ShellApi, WriteAtOptions } from "../shell.js";
import { selfPath } from "../runtime.js";
import type { SecretsControl } from "../secrets-at-rest.js";
import { MAX_UNLOCK_MS } from "../secrets-key.js";
import { CNS_VERSION } from "../version.js";

/** What the daemon offers local clients for pairing and links. */
export interface PairingController {
  identity(): { publicKey: string; fingerprint: string };
  addresses(): string[];
  /** Whether the daemon is registered at its relay, when it has one. */
  relayRegistered(): boolean | undefined;
  /** The names of the daemon's named sessions whose program runs. */
  sessions(): string[];
  /** A single-use invite for another device, valid for `ttlMs`. */
  invite(ttlMs: number): Promise<{ id: string; text: string; expiresAt: number }>;
  /** Resolves once a device has authenticated with the invite and proposed a pairing. */
  awaitProposal(id: string): Promise<{ peer: string; fingerprint: string; proposal: Proposal }>;
  /** Answer a proposal; accepting saves the device and starts dialing it. */
  decide(id: string, decision: Decision): Promise<Decision>;
  /** Start, or restart, dialing a saved paired device. */
  dial(name: string): Promise<void>;
  /** Apply a changed record: widened grants and new addresses apply in place; narrowed grants drop the device's links and remake them. */
  refresh(name: string): Promise<void>;
  /** Drop every link and dial loop for a device that is no longer paired. */
  forget(publicKey: string): Promise<void>;
  /** Bring the records in line with the mesh lists saved here, and offer each linked device the lists it is in. */
  meshChanged(): Promise<void>;
  /** End an invite nobody will decide on, telling a waiting device so. */
  cancel(id: string): void;
  /** A one-off code's ticket, with which one device that is not paired may ask to run one command (one-off.ts), valid for `ttlMs`. */
  oneOff(ttlMs: number): Promise<{ id: string; text: string; expiresAt: number }>;
  /** Resolves once a device has proved the code and asked to run its command. */
  awaitOneOff(id: string): Promise<Asked>;
  /** Allow or decline that command; allowing resolves once it has ended, with how. */
  decideOneOff(id: string, allow: boolean): Promise<Ran | undefined>;
  /** End a code nobody will decide on, and its command if it runs. */
  cancelOneOff(id: string): void;
  /** The commands queued with cns run --when-online or --at, which the daemon runs (queue.ts). */
  queue: Pick<CommandQueue, "add" | "addJob" | "list" | "cancel" | "cancelJob">;
  /** The forwards cns forward --keep hands the daemon, which it keeps (kept-forwards.ts). */
  forwards: Pick<KeptForwards, "keep" | "list" | "stop">;
  /** This device's second key for secrets, which the daemon holds while unlocked (secrets-at-rest.ts). */
  secrets?: SecretsControl;
}
import { daemonStatePath, removeOwnedState, stateSchema, type DaemonStatus, type ListenerInfo } from "./daemon.js";

interface SocketData { transport?: BunWebSocketTransport<SocketData> }

/**
 * A peer's file and skill reads and writes for a local client, such as the MCP tools, and the
 * calls a copy between devices writes, checks and puts files in place with (copy_files). Calls go
 * to the peer's own shell rather than a fork of it, so a paired device that grants only `files`,
 * or `skills` for its skills, allows them; forking needs `shell`.
 */
class PeerFiles extends RpcTarget {
  #files: ReturnType<ConnectionController["files"]>;
  constructor(files: ReturnType<ConnectionController["files"]>) { super(); this.#files = files; }
  #shell() { return this.#files as unknown as ShellApi; }
  async stat(file: string) { return await this.#shell().stat(file); }
  async access(file: string, options?: AccessOptions) { return await this.#shell().access(file, options); }
  async readdir(directory: string) { return await this.#shell().readdir(directory); }
  async mkdir(directory: string) { return await this.#shell().mkdir(directory); }
  async glob(pattern: string, cwd: string, options?: GlobOptions) { return await this.#shell().glob(pattern, cwd, options); }
  async readFile(file: string, options?: ReadFileOptions) { return await this.#shell().readFile(file, options); }
  async writeFile(file: string, data: Uint8Array) { return await this.#shell().writeFile(file, data); }
  async writeFileAt(file: string, data: Uint8Array, options?: WriteAtOptions) { return await this.#shell().writeFileAt(file, data, options); }
  async hashFile(file: string, length?: number) { return await this.#shell().hashFile(file, length); }
  async renameFile(from: string, to: string, options?: RenameOptions) { return await this.#shell().renameFile(from, to, options); }
  async skills() { return await this.#shell().skills(); }
  async skillFiles(name: string) { return await this.#shell().skillFiles(name); }
  async readSkillFile(name: string, file: string, options?: ReadFileOptions) { return await this.#shell().readSkillFile(name, file, options); }
}

/** Only this narrow local control surface is exported over Cap'n Web. */
export class ControlApi extends RpcTarget {
  #controller: PeerController;
  #stop: () => void;
  #listener: ListenerInfo | undefined;
  #startedAt: number;
  #pairing: PairingController | undefined;
  /** Invites made through this control connection that are not decided yet. */
  #invites = new Set<string>();
  /** One-off codes made through this control connection whose command has not ended. */
  #oneOffs = new Set<string>();
  #closed = new AbortController();
  /** Close this control connection, as the daemon does when a link it lent over it ends. */
  #hangUp: (reason: string) => void;
  constructor(controller: PeerController, stop: () => void, listener: ListenerInfo | undefined, startedAt: number, pairing?: PairingController, hangUp: (reason: string) => void = () => {}) {
    super();
    this.#controller = controller;
    this.#stop = stop;
    this.#listener = listener;
    this.#startedAt = startedAt;
    this.#pairing = pairing;
    this.#hangUp = hangUp;
  }
  /** The daemon's listener and how many peers it has, for clients that found its state file. */
  async status(): Promise<DaemonStatus> {
    const peers = (await this.#controller.peers()).length;
    return {
      ...(this.#listener ?? { url: "", bind: "", port: 0, remote: false }), pid: process.pid, startedAt: this.#startedAt, peers,
      version: CNS_VERSION, executable: selfPath(),
      ...this.#pairing ? { identity: this.#pairing.identity(), addresses: this.#pairing.addresses(), relayRegistered: this.#pairing.relayRegistered(), sessions: this.#pairing.sessions() } : {},
    };
  }
  #paired(): PairingController {
    if (!this.#pairing) throw new Error("This control endpoint does not manage pairing.");
    return this.#pairing;
  }
  async invite(ttlMs: number) {
    const created = await this.#paired().invite(ttlMs);
    this.#invites.add(created.id);
    return created;
  }
  awaitProposal(id: string) { return this.#paired().awaitProposal(id); }
  async decide(id: string, decision: Decision) {
    const result = await this.#paired().decide(id, decision);
    this.#invites.delete(id);
    return result;
  }
  /** cns serve: a one-off code, which ends when this control connection closes. */
  async oneOff(ttlMs: number) {
    if (typeof ttlMs !== "number" || !(ttlMs > 0 && ttlMs <= MAX_ONE_OFF_MS)) throw new TypeError(`A one-off code lasts up to ${MAX_ONE_OFF_MS} ms.`);
    const created = await this.#paired().oneOff(ttlMs);
    this.#oneOffs.add(created.id);
    return created;
  }
  awaitOneOff(id: string) { return this.#paired().awaitOneOff(id); }
  async decideOneOff(id: string, allow: boolean) {
    // Kept until the command ends, so that closing this connection while it runs ends it.
    try { return await this.#paired().decideOneOff(id, allow === true); }
    finally { this.#oneOffs.delete(id); }
  }
  dial(name: string) { return this.#paired().dial(name); }
  refresh(name: string) { return this.#paired().refresh(name); }
  forget(publicKey: string) { return this.#paired().forget(publicKey); }
  meshChanged() { return this.#paired().meshChanged(); }
  /** Queue a command for a paired device, to run once it is online (cns run --when-online, --at); the daemon validates the request. */
  queueAdd(request: unknown) { return this.#paired().queue.add(request); }
  /** Queue one command for each of several paired devices, as one job, all or none (cns run DEVICE,DEVICE --when-online, --at). */
  queueAddJob(request: unknown) { return this.#paired().queue.addJob(request); }
  /** Every queued command without its output, the one with `id` with it, or a job's commands without it. */
  queueList(id?: string) { return this.#paired().queue.list(id); }
  queueCancel(id: string) { return this.#paired().queue.cancel(id); }
  /** Cancel each of a job's commands that has not ended. */
  queueCancelJob(job: string) { return this.#paired().queue.cancelJob(job); }
  /** Keep a forward on this device (cns forward --keep): the daemon validates the request, and listens on 127.0.0.1 only. */
  forwardKeep(request: unknown) { return this.#paired().forwards.keep(request); }
  /** The forwards the daemon keeps, with what each does now. */
  forwardList() { return this.#paired().forwards.list(); }
  /** End a kept forward (cns forward --stop DEVICE PORT). */
  forwardStop(device: unknown, port: unknown) { return this.#paired().forwards.stop(device, port); }
  #secrets(): SecretsControl {
    const secrets = this.#paired().secrets;
    if (!secrets) throw new Error("This daemon does not hold a secrets key.");
    return secrets;
  }
  /** Whether secrets here are protected, and whether the daemon holds the key, until when (cns secret status). */
  secretsStatus() { return this.#secrets().status(); }
  /**
   * cns secret unlock: hold the private half the command opened, for `ms`, or while the daemon
   * runs when null. The passphrase never comes here.
   */
  secretsUnlock(privateKey: unknown, ms: unknown) {
    if (typeof privateKey !== "string" || !/^[0-9a-f]{64}$/.test(privateKey)) throw new TypeError("secretsUnlock takes a secrets key's private half.");
    if (ms !== null && (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1000 || ms > MAX_UNLOCK_MS)) throw new TypeError(`An unlock lasts 1 second to ${MAX_UNLOCK_MS / 86_400_000} days, or while the daemon runs.`);
    return this.#secrets().unlock(privateKey, ms);
  }
  /** cns secret lock: wipe the private half. */
  secretsLock() { return this.#secrets().lock(); }
  /**
   * The daemon's "open this value" call: the value of the secret this device holds under `id`,
   * for `purpose` (get, run, remote-run, tool, inject, send, broker), refused while locked.
   */
  secretOpen(id: unknown, purpose: unknown) {
    if (typeof id !== "string" || !/^[0-9a-f]{40}$/.test(id)) throw new TypeError("secretOpen takes a secret's id.");
    if (typeof purpose !== "string" || !/^[a-z-]{1,32}$/.test(purpose)) throw new TypeError("secretOpen takes what the value is read for.");
    return this.#secrets().open(id, purpose);
  }
  /** cns secret protect, once its command has saved the key file: seal every copy again, to the secrets key. */
  secretsProtect() { return this.#secrets().protect(); }
  /** cns secret unprotect: seal every copy to the identity again and delete the key, which needs the device unlocked. */
  secretsUnprotect() { return this.#secrets().unprotect(); }
  /**
   * The restart worker's call, just before it stops this daemon: a key kept in CNS_SECRETS_KEY,
   * for the next daemon, after which this one is locked; null for a passphrase device, a locked
   * one or one that is not protected (secrets-restart.ts).
   */
  secretsHandOver() { return this.#secrets().handOver() ?? null; }
  peers() { return this.#controller.peers(); }
  info(id: string) { return this.#controller.info(id); }
  /** Pending commands keep running when an attached console detaches. */
  run(id: string, command: string, options: RunOptions = {}) { return this.#controller.run(id, command, options); }
  /** Like run, but the peer kills the command if this control connection closes first. */
  runWhileConnected(id: string, command: string, options: RunOptions = {}) {
    return this.#controller.run(id, command, options, this.#closed.signal);
  }
  /** The attached console's sink and the peer's session stub are proxied by reference. */
  openPty(id: string, sink: PtySink, options: PtyOptions = {}) { return this.#controller.openPty(id, sink, options); }
  ptySessions(id: string) { return this.#controller.ptySessions(id); }
  startPtySession(id: string, name: string, options: PtySessionOptions = {}) { return this.#controller.startPtySession(id, name, options); }
  /** The peer's session handle is proxied by reference. */
  ptySession(id: string, name: string) { return this.#controller.ptySession(id, name); }
  /** A fork of the peer's whole shell, proxied by reference; releasing it kills its commands. */
  shell(id: string) { return this.#controller.shell(id); }
  /**
   * Lend a command, such as cns run or cns shell, this daemon's standing link to the paired
   * device with `publicKey`, so the command uses it rather than dialing the device: a device
   * this one cannot dial, such as one in WSL behind its host's firewall, may have dialed
   * this daemon, and a link that is already up costs no handshake. The command gets a fork
   * of the device's shell, which the device releases, ending the command's work, when this
   * control connection closes; if the link ends first, this control connection closes, so
   * the command sees its connection lost, as it would its own. The device's grants to this
   * device apply as on any connection from it. Null when there is no such link.
   */
  async lend(publicKey: string) {
    if (typeof publicKey !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(publicKey)) throw new TypeError("lend takes a device's public key.");
    const lent = await this.#controller.lend?.(publicKey, this.#closed.signal, () => this.#hangUp("The daemon's link to the device ended"));
    if (!lent) return null;
    return { shell: lent.shell, via: lent.via, identity: this.#pairing?.identity().publicKey ?? null };
  }
  /** The peer's file operations, which need only the files grant on a paired device. */
  files(id: string) {
    const files = (this.#controller as Partial<Pick<ConnectionController, "files">>).files;
    if (!files) throw new Error("This daemon offers no file access.");
    return new PeerFiles(files.call(this.#controller, id));
  }
  stop() {
    // Let Cap'n Web send the successful result before closing the transport.
    setTimeout(this.#stop, 25);
  }
  /** Cap'n Web calls this when the control connection ends. */
  [Symbol.dispose]() {
    this.#closed.abort(new Error("The control connection closed."));
    // A cns pair that went away leaves nobody to decide: end its invites, so no device waits for an answer.
    for (const id of this.#invites) this.#pairing?.cancel(id);
    this.#invites.clear();
    // A cns serve that went away ends its code, and the command it allowed.
    for (const id of this.#oneOffs) this.#pairing?.cancelOneOff(id);
    this.#oneOffs.clear();
  }
}

export async function serveControl(controller: PeerController, stop: () => void, statePath?: string, listener?: ListenerInfo, pairing?: PairingController): Promise<() => Promise<void>> {
  const token = process.env.CNS_DAEMON_TOKEN ?? randomBytes(32).toString("hex");
  const startedAt = Date.now();
  delete process.env.CNS_DAEMON_TOKEN;
  const file = daemonStatePath(statePath);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const authorization = Buffer.from(`Bearer ${token}`);
  const listen = (hostname: "::1" | "127.0.0.1") => Bun.serve<SocketData>({
    hostname,
    port: 0,
    fetch(request, server) {
      const supplied = Buffer.from(request.headers.get("Authorization") ?? "");
      if (request.headers.has("Origin") || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (server.upgrade(request, { data: {} })) return;
      return new Response("WebSocket upgrade required", { status: 400 });
    },
    websocket: {
      idleTimeout: 0,
      maxPayloadLength: 8 * 1024 * 1024,
      open(ws) {
        const hangUp = (reason: string) => { try { ws.close(1000, reason); } catch { /* Already closed. */ } };
        ws.data.transport = newBunWebSocketRpcSession(ws, new ControlApi(controller, stop, listener, startedAt, pairing, hangUp)).transport;
      },
      message(ws, message) { ws.data.transport?.dispatchMessage(message); },
      close(ws, code, reason) { ws.data.transport?.dispatchClose(code, reason); },
    },
  });
  // WSL mirrored networking can route IPv4 localhost through a broken host path
  // while IPv6 loopback still works. Prefer IPv6, without requiring it on hosts
  // where it is disabled. Do not hide unrelated listener failures.
  let host: "::1" | "127.0.0.1" = "::1";
  let server: ReturnType<typeof listen>;
  try { server = listen(host); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && ["EAFNOSUPPORT", "EPROTONOSUPPORT", "EADDRNOTAVAIL"].includes(String(error.code)))) throw error;
    host = "127.0.0.1";
    server = listen(host);
  }
  const state = stateSchema.parse({ version: 2, pid: process.pid, host, port: server.port, token });
  try {
    // Exclusive creation also arbitrates concurrent starts. Never replace another daemon's state.
    await writeFile(file, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    await server.stop(true);
    throw new Error(`Cannot create daemon state at ${file}. Another daemon may already use it.`, { cause: error });
  }
  return async () => {
    await server.stop(true);
    await removeOwnedState(file, token);
  };
}
