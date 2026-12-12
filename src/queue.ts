import { randomBytes } from "node:crypto";
import { RpcTarget } from "capnweb";
import { z } from "zod";
import { commandExitCode } from "./commands/one-shot.js";
import { errorMessage, printable, strictlyPrintable } from "./errors.js";
import { peerNamePattern, queueFiles } from "./peer-files.js";
import { explainDenial, publicKeySchema } from "./peers.js";
import { commandSchema, MAX_TIMEOUT_MS } from "./platform.js";
import type { ExecResult, ExecSink, RunOptions } from "./shell.js";

/**
 * Commands queued with cns run --when-online or --at, which this device's daemon runs over its
 * standing link to the device once it is up and the time has come (docs/adr/0012-queued-commands.md).
 * The daemon is the only one that reads or writes the queue, one private file per command.
 */

/** Waiting and running commands at once. */
export const MAX_QUEUED = 100;
/** Finished commands kept, newest first, for at most KEEP_FINISHED_MS. */
export const MAX_FINISHED = 100;
export const KEEP_FINISHED_MS = 7 * 24 * 60 * 60 * 1000;
/** What is kept of each stream: its last bytes. */
export const MAX_OUTPUT_BYTES = 64 * 1024;
/** A device too busy to fork a shell for a command, as when this device's commands hold all its forks, is asked again this much later, or when its link is back. */
export const BUSY_RETRY_MS = 15_000;
/** A timer for --at looks at the clock at least this often, so a sleep or a clock change delays a command by a minute at most. */
const CLOCK_CHECK_MS = 60_000;

const idSchema = z.string().regex(/^[0-9a-f]{8}$/);
/**
 * A job is one command queued for several devices at once: an entry for each, under one job ID.
 * A job's ID starts with j, which is not a hex digit, so no command's ID is ever a job's.
 */
const jobSchema = z.string().regex(/^j[0-9a-f]{7}$/);
/** Whether `id` is shaped as a job's ID rather than a command's. */
export const isJobId = (id: string) => jobSchema.safeParse(id).success;
/** A caller's own name for what it queues, so that queuing it again queues nothing new (cns agent --key). */
const keySchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/, "A key is 1-128 letters, digits and . _ : -, and starts with a letter or digit.");
const states = ["waiting", "running", "exited", "failed", "interrupted", "cancelled"] as const;
const queuedSchema = z.object({
  id: idSchema,
  /** The job it was queued in, with the same command for other devices; none when queued alone. */
  job: jobSchema.optional(),
  /** The device's name here when it was queued. */
  device: z.string().regex(peerNamePattern),
  /** The key it was queued for: only a link that authenticated as this key gets it. */
  publicKey: publicKeySchema,
  command: commandSchema,
  cwd: z.string().optional(),
  timeoutMs: z.int().min(0).max(MAX_TIMEOUT_MS).optional(),
  /** Not before this time, in milliseconds since the epoch. */
  at: z.number().optional(),
  queuedAt: z.number(),
  /** The key it was queued under, if any: no other command is queued under it while this one is kept. */
  key: keySchema.optional(),
  state: z.enum(states),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  /** As cns run would exit: 124 for a timeout, 128 + N for signal N. */
  exitCode: z.int().optional(),
  timedOut: z.boolean().optional(),
  /** Why it failed, was interrupted or was cancelled. */
  note: z.string().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
});
export type QueuedCommand = z.infer<typeof queuedSchema>;

/** What cns run --when-online and --at ask the daemon: no variables, so no secret value is ever kept. */
const requestSchema = z.strictObject({
  publicKey: publicKeySchema,
  command: commandSchema,
  cwd: z.string().min(1).optional(),
  timeoutMs: z.int().min(0).max(MAX_TIMEOUT_MS).optional(),
  at: z.int().positive().optional(),
  key: keySchema.optional(),
});
export type QueueRequest = z.infer<typeof requestSchema>;

/** What cns run DEVICE,DEVICE (or --all) --when-online and --at ask the daemon: one command for each device, as one job. */
const jobRequestSchema = z.strictObject({
  ...requestSchema.omit({ publicKey: true }).shape,
  publicKeys: z.array(publicKeySchema).min(1).max(MAX_QUEUED),
});
export type QueueJobRequest = z.infer<typeof jobRequestSchema>;
/** A queued command as cns queue lists it: without its output. */
export type ListedCommand = Omit<QueuedCommand, "stdout" | "stderr">;

/** The device's shell, forked on the daemon's link for one command: releasing it ends the command there. */
export interface QueuedShell extends Disposable {
  exec(sink: ExecSink, command: string, options: RunOptions): Promise<ExecResult>;
}

/** What the queue needs from the daemon (peer.ts). */
export interface QueueHost {
  /**
   * When the daemon's standing link to the device with this key, which has answered, has been up
   * long enough not to be replaced under a command (link-rules.ts settledAt); undefined without one.
   */
  settledAt(publicKey: string): number | undefined;
  /** A fork of the device's shell on that link, or undefined without one. */
  fork(publicKey: string): Promise<QueuedShell | undefined>;
  /** The device's name while this key is paired here and not removed, else undefined. */
  paired(publicKey: string): string | undefined;
  /** A line for the daemon's log. */
  say(message: string): void;
}

/** Keeps the last MAX_OUTPUT_BYTES of each stream. */
class TailSink extends RpcTarget implements ExecSink {
  #kept = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  #cut = { stdout: false, stderr: false };
  output(stream: "stdout" | "stderr", data: Uint8Array): void {
    if (stream !== "stdout" && stream !== "stderr") return;
    const both = Buffer.concat([this.#kept[stream], data]);
    const cut = Math.max(0, both.length - MAX_OUTPUT_BYTES);
    if (cut) this.#cut[stream] = true;
    this.#kept[stream] = both.subarray(cut);
  }
  /** What was kept, as text; after a cut it starts at a whole UTF-8 character. */
  result(): Pick<QueuedCommand, "stdout" | "stderr"> {
    const text = (stream: "stdout" | "stderr") => {
      const kept = this.#kept[stream];
      let start = 0;
      while (this.#cut[stream] && start < 3 && (kept[start]! & 0xc0) === 0x80) start++;
      return kept.subarray(start).toString("utf8");
    };
    return { stdout: text("stdout"), stderr: text("stderr") };
  }
}

/** Why the device refused or failed a command, safe to keep and show, with what to do about a missing grant. */
const refusal = (error: unknown, device: string) => explainDenial(strictlyPrintable(errorMessage(error)).slice(0, 1024), device);

/** A command without its output. */
const bare = ({ stdout: _stdout, stderr: _stderr, ...entry }: QueuedCommand): ListedCommand => entry;
const finished = (entry: QueuedCommand) => entry.state !== "waiting" && entry.state !== "running";
const STOPPED = "The daemon here stopped while it ran. A queued command runs at most once, so it was not run again.";
const CANCELLED = "Cancelled with cns queue cancel while it ran, which ended it on the device.";

/** How a finished command ended, for the daemon's log and cns queue. */
export function outcome(entry: Pick<QueuedCommand, "state" | "exitCode" | "timedOut">): string {
  if (entry.state !== "exited") return entry.state;
  return entry.timedOut ? "timed out" : `exit ${entry.exitCode}`;
}

/**
 * How long after its --at time a command started, such as "12 min", when that was a minute or
 * more, as when the device was offline then; undefined otherwise. Worked out from the saved times,
 * so that it is shown beside whatever else the note says.
 */
export function lateBy(entry: Pick<QueuedCommand, "at" | "startedAt">): string | undefined {
  if (entry.at === undefined || entry.startedAt === undefined) return undefined;
  const minutes = Math.floor((entry.startedAt - entry.at) / 60_000);
  if (minutes < 1) return undefined;
  return minutes < 120 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / (24 * 60))} days`;
}

/** The queue a daemon keeps, loaded with start() and fed the daemon's link events. */
export class CommandQueue {
  #host: QueueHost;
  #entries = new Map<string, QueuedCommand>();
  /** Devices, by key, with a queued command on its way: one at a time each, in the order queued. */
  #busy = new Set<string>();
  /** Running commands, by id: ending one releases its shell, which ends it on the device. */
  #running = new Map<string, { cancel(): void; done: Promise<void> }>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Devices, by key, whose commands wait for their link to settle, or for the device to be less busy, by a timer. */
  #waking = new Map<string, ReturnType<typeof setTimeout>>();
  /** Commands, by id, whose device said it was busy: the log says so once for each, not at every try. */
  #saidBusy = new Set<string>();
  #stopped = false;
  constructor(host: QueueHost) { this.#host = host; }

  /** Load the saved queue. A command that was running when the daemon stopped is interrupted: it never runs twice. */
  start(): void {
    for (const id of queueFiles.names()) {
      let entry: QueuedCommand;
      try {
        entry = queuedSchema.parse(JSON.parse(queueFiles.read(id) ?? "null"));
        if (entry.id !== id) throw new Error(`it holds the command with the ID ${entry.id}`);
      } catch (error) { this.#host.say(`Queued command ${id} cannot be read, so it is left as it is: ${errorMessage(error)}`); continue; }
      this.#entries.set(id, entry);
      if (entry.state === "running") this.#end(entry, "interrupted", { note: STOPPED });
    }
    this.changed();
    this.#prune();
    this.#arm();
    // A link may have come up while the queue loaded.
    for (const entry of this.#entries.values()) if (entry.state === "waiting") void this.#pump(entry.publicKey);
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    for (const timer of this.#waking.values()) clearTimeout(timer);
    this.#waking.clear();
  }

  /** The daemon's standing link to the device with this key has answered: run what waits for it. */
  linked(publicKey: string): void { void this.#pump(publicKey); }

  /**
   * Pairings changed: a waiting command whose key is no longer paired here, as after cns peer
   * remove or pairing again as another device, is cancelled. Called at start and when the daemon
   * forgets a device; each command's key is checked again just before it is sent.
   */
  changed(): void {
    for (const entry of this.#entries.values()) {
      if (entry.state !== "waiting" || this.#host.paired(entry.publicKey) !== undefined) continue;
      this.#end(entry, "cancelled", { note: `${entry.device} was removed here, or paired again as another device, since this was queued, so it was not sent.` });
    }
  }

  /** Queue a command; it runs at once when the device is online and its time has come. */
  add(request: unknown): { id: string; device: string; online: boolean; existing?: true } {
    const { publicKey, ...fields } = requestSchema.parse(request);
    const held = this.#held([publicKey], fields, false);
    const [entry] = held ?? this.#queue([publicKey], fields);
    return { id: entry!.id, device: entry!.device, online: this.#online(publicKey), ...held ? { existing: true } : {} };
  }

  /**
   * Queue one command for each of several devices, as one job: all of them, or, when a device is
   * not paired here or the queue has no room for every one, none.
   */
  addJob(request: unknown): { job: string; queued: Array<{ id: string; device: string; online: boolean }>; existing?: true } {
    const { publicKeys, ...fields } = jobRequestSchema.parse(request);
    const queued = (entries: QueuedCommand[]) => entries.map((entry) => ({ id: entry.id, device: entry.device, online: this.#online(entry.publicKey) }));
    const held = this.#held(publicKeys, fields, true);
    if (held) return { job: held[0]!.job!, queued: queued(held), existing: true };
    let job: string;
    do job = `j${randomBytes(4).toString("hex").slice(1)}`; while ([...this.#entries.values()].some((entry) => entry.job === job));
    return { job, queued: queued(this.#queue(publicKeys, fields, job)) };
  }

  /**
   * The commands kept under the request's key, waiting, running or finished, when it is the same
   * request: the same command, folder and timeout for the same devices, alone or as a job. They
   * are returned and nothing is queued, so a caller that asks twice, as after a lost answer, runs
   * its command once. The first request's --at stands. Another request under the key is refused.
   * A finished command is forgotten after KEEP_FINISHED_MS, and its key with it.
   */
  #held(publicKeys: string[], { key, command, cwd, timeoutMs }: Omit<QueueRequest, "publicKey">, asJob: boolean): QueuedCommand[] | undefined {
    if (key === undefined) return undefined;
    const held = [...this.#entries.values()].filter((entry) => entry.key === key).sort((a, b) => a.device.localeCompare(b.device));
    if (!held.length) return undefined;
    const same = held.length === publicKeys.length && new Set(publicKeys).size === publicKeys.length
      && held.every((entry) => publicKeys.includes(entry.publicKey) && entry.command === command && entry.cwd === cwd && entry.timeoutMs === timeoutMs && (entry.job !== undefined) === asJob);
    if (!same) throw new Error(`The key ${key} names another queued command, ${held[0]!.job ?? held[0]!.id}, so nothing was queued. cns queue ${held[0]!.job ?? held[0]!.id} shows it; give this one a key of its own.`);
    return held;
  }

  /** Save an entry for each device, or none: when a file cannot be written, those written before it are removed. */
  #queue(publicKeys: string[], fields: Omit<QueueRequest, "publicKey">, job?: string): QueuedCommand[] {
    if (new Set(publicKeys).size !== publicKeys.length) throw new Error("A device is named twice, so nothing was queued. Name each device once.");
    const devices = publicKeys.map((publicKey) => this.#host.paired(publicKey));
    if (devices.includes(undefined)) {
      throw new Error(`This device's daemon has no pairing with ${job ? "one of those devices" : "that device"}, or it was removed here${job ? ", so nothing was queued" : ""}. cns peers lists the paired devices.`);
    }
    const waiting = [...this.#entries.values()].filter((entry) => !finished(entry)).length;
    if (waiting + publicKeys.length > MAX_QUEUED) {
      throw new Error(job
        ? `${waiting} commands are queued already and at most ${MAX_QUEUED} wait at once, so there is no room for one on each of these ${publicKeys.length} devices, and nothing was queued. cns queue lists them; cns queue cancel ID cancels one.`
        : `${MAX_QUEUED} commands are queued already. cns queue lists them; cns queue cancel ID cancels one.`);
    }
    const { command, cwd, timeoutMs, at, key } = fields;
    const queuedAt = Date.now();
    const entries: QueuedCommand[] = [];
    try {
      publicKeys.forEach((publicKey, index) => {
        let id: string;
        do id = randomBytes(4).toString("hex"); while (this.#entries.has(id) || queueFiles.exists(id));
        const entry: QueuedCommand = {
          id, ...job === undefined ? {} : { job }, device: devices[index]!, publicKey, command, ...cwd === undefined ? {} : { cwd },
          ...timeoutMs === undefined ? {} : { timeoutMs }, ...at === undefined ? {} : { at }, queuedAt, ...key === undefined ? {} : { key }, state: "waiting",
        };
        queueFiles.create(id, JSON.stringify(entry) + "\n");
        entries.push(entry);
      });
    } catch (error) {
      // An entry written and not removed would load at the next start and run: it stays in the
      // queue, where it is listed and can be cancelled, and the error says so.
      const left = entries.filter((entry) => {
        try { queueFiles.remove(entry.id); return false; }
        catch (removing) { this.#host.say(`Queued command ${entry.id}: cannot remove it after its job ${job} failed to queue: ${errorMessage(removing)}`); return true; }
      });
      const why = errorMessage(error).replace(/\.?$/, ".");
      if (left.length) {
        for (const entry of left) this.#entries.set(entry.id, entry);
        this.#arm();
        throw new Error(`The command could not be saved for every device (${why}) and ${left.length === 1 ? "1 command" : `${left.length} commands`} of job ${job} written before that could not be removed. They wait and run unless cancelled: cns queue ${job} lists them; cns queue cancel ${job} cancels them.`, { cause: error });
      }
      throw new Error(`The command could not be saved, so nothing was queued: ${why} This device's daemon writes the queue in ~/.cns/queue; once it can, run the command again.`, { cause: error });
    }
    for (const entry of entries) {
      this.#entries.set(entry.id, entry);
      this.#host.say(`Queued command ${entry.id}${job ? ` in job ${job}` : ""} for ${entry.device}, to run ${at === undefined ? "once it is online" : `at ${new Date(at).toISOString()}, or once it is online after that`}.`);
    }
    this.#arm();
    for (const publicKey of publicKeys) void this.#pump(publicKey);
    return entries;
  }

  /** Every command, oldest first, without output; the one with `id`, with its output; or a job's commands, by device, without it. */
  list(id?: string): QueuedCommand[] {
    if (typeof id === "string" && isJobId(id)) return this.#job(id).map(bare);
    if (id !== undefined) return [{ ...this.#get(id) }];
    return [...this.#entries.values()].sort((a, b) => a.queuedAt - b.queuedAt).map(bare);
  }

  /** Cancel a waiting command, or end a running one on its device. */
  async cancel(id: string): Promise<ListedCommand> {
    const entry = this.#get(id);
    const running = this.#running.get(entry.id);
    if (running) {
      running.cancel();
      await running.done;
    } else if (entry.state === "waiting") {
      this.#end(entry, "cancelled", { note: "Cancelled with cns queue cancel before it ran." });
      if (entry.state === "waiting") throw new Error(`${entry.id} could not be cancelled, as this device's daemon cannot write to ~/.cns/queue; its log says why.`);
    } else {
      throw new Error(`${entry.id} has ended already (${outcome(entry)}), so there is nothing to cancel.`);
    }
    return bare(entry);
  }

  /**
   * Cancel each of a job's commands that has not ended, as cancel() does one; those that have
   * ended are left alone. Says for each, by device, whether it was cancelled, or why not.
   */
  async cancelJob(job: string): Promise<Array<{ entry: ListedCommand; cancelled: boolean; error?: string }>> {
    return Promise.all(this.#job(job).map(async (entry) => {
      if (finished(entry)) return { entry: bare(entry), cancelled: false };
      try { return { entry: await this.cancel(entry.id), cancelled: true }; }
      catch (error) { return { entry: bare(entry), cancelled: false, error: errorMessage(error) }; }
    }));
  }

  #get(id: string): QueuedCommand {
    const entry = typeof id === "string" && idSchema.safeParse(id).success ? this.#entries.get(id) : undefined;
    if (!entry) throw new Error(`No queued command has the ID ${printable(String(id)).slice(0, 64)}. cns queue lists them.`);
    return entry;
  }

  /** A job's commands, by device. */
  #job(job: string): QueuedCommand[] {
    const entries = typeof job === "string" && isJobId(job) ? [...this.#entries.values()].filter((entry) => entry.job === job) : [];
    if (!entries.length) throw new Error(`No queued job has the ID ${printable(String(job)).slice(0, 64)}. cns queue lists them.`);
    return entries.sort((a, b) => a.device.localeCompare(b.device));
  }

  #online(publicKey: string): boolean { return this.#host.settledAt(publicKey) !== undefined; }

  /**
   * Run what is due for one device, one command at a time, while its link is up. A link that has
   * just come up may yet be replaced, as when both devices dialed at once, which would end its
   * command: what is due waits until it has settled.
   */
  async #pump(publicKey: string): Promise<void> {
    if (this.#busy.has(publicKey)) return;
    this.#busy.add(publicKey);
    try {
      for (let next = this.#next(publicKey); next && !this.#stopped; next = this.#next(publicKey)) {
        const settled = this.#host.settledAt(publicKey);
        if (settled === undefined) break;
        if (settled > Date.now()) { this.#wake(publicKey, settled); break; }
        if (!await this.#run(next)) break;
      }
    } catch (error) {
      this.#host.say(`Queued commands: ${errorMessage(error)}`);
    } finally {
      this.#busy.delete(publicKey);
    }
  }

  /** Run the device's commands again at `at`. */
  #wake(publicKey: string, at: number): void {
    clearTimeout(this.#waking.get(publicKey));
    const timer = setTimeout(() => { this.#waking.delete(publicKey); void this.#pump(publicKey); }, at - Date.now());
    timer.unref?.();
    this.#waking.set(publicKey, timer);
  }

  #next(publicKey: string): QueuedCommand | undefined {
    const now = Date.now();
    return [...this.#entries.values()].filter((entry) => entry.publicKey === publicKey && entry.state === "waiting" && (entry.at ?? 0) <= now)
      .sort((a, b) => a.queuedAt - b.queuedAt)[0];
  }

  /**
   * Run one command. False when nothing was sent and the device's next command should wait: its link
   * went away, or how this one ended could not be saved, which would otherwise have it tried again at once.
   */
  async #run(entry: QueuedCommand): Promise<boolean> {
    let shell: QueuedShell | undefined;
    try { shell = await this.#host.fork(entry.publicKey); }
    catch (error) {
      // Nothing was sent. A device that does not let this one run commands says so here; one that
      // is busy for now gets it later.
      if (!this.#online(entry.publicKey)) return false;
      if (/^Too many /.test(errorMessage(error))) {
        if (!this.#saidBusy.has(entry.id)) {
          this.#saidBusy.add(entry.id);
          this.#host.say(`Queued command ${entry.id} waits, as ${entry.device} said: ${refusal(error, entry.device)} It is tried again every ${BUSY_RETRY_MS / 1000} seconds, and when the link is back.`);
        }
        this.#wake(entry.publicKey, Date.now() + BUSY_RETRY_MS);
        return false;
      }
      this.#end(entry, "failed", { note: refusal(error, entry.device) });
      return entry.state !== "waiting";
    }
    if (!shell) return false;
    const forked = shell;
    if (entry.state !== "waiting" || this.#stopped) { forked[Symbol.dispose](); return true; }
    // Bound to its key, checked last before it is sent: a device removed, or paired again as
    // another device, also while the shell was forked, never gets it.
    if (this.#host.paired(entry.publicKey) === undefined) { forked[Symbol.dispose](); this.changed(); return entry.state !== "waiting"; }
    // At most once: it is on disk as running before the command is sent.
    try { this.#save(entry, { state: "running", startedAt: Date.now() }); }
    catch (error) { forked[Symbol.dispose](); throw error; }
    const late = lateBy(entry);
    this.#host.say(`Running queued command ${entry.id} on ${entry.device}${late ? `, ${late} after its --at time` : ""}.`);
    const sink = new TailSink();
    let cancelled = false;
    let settle!: () => void;
    this.#running.set(entry.id, { cancel: () => { cancelled = true; forked[Symbol.dispose](); }, done: new Promise((resolve) => { settle = resolve; }) });
    try {
      const options: RunOptions = { ...entry.cwd === undefined ? {} : { cwd: entry.cwd }, ...entry.timeoutMs === undefined ? {} : { timeoutMs: entry.timeoutMs } };
      const result = await forked.exec(sink, entry.command, options);
      // Releasing the shell kills the command, which then reports the signal: it was cancelled, not an exit.
      if (cancelled) this.#end(entry, "cancelled", { note: CANCELLED, ...sink.result() });
      else this.#end(entry, "exited", { exitCode: commandExitCode(result), ...result.timedOut ? { timedOut: true } : {}, ...sink.result() });
    } catch (error) {
      // The session's broken-link callbacks run before its calls fail, so a lost link shows as offline here.
      const state = cancelled ? "cancelled" : !this.#stopped && this.#online(entry.publicKey) ? "failed" : "interrupted";
      this.#end(entry, state, {
        note: cancelled ? CANCELLED
          : state === "failed" ? refusal(error, entry.device)
          : this.#stopped ? STOPPED
          : `The link to ${entry.device} ended while it ran. A queued command runs at most once, so it was not run again.`,
        ...sink.result(),
      });
    } finally {
      this.#running.delete(entry.id);
      forked[Symbol.dispose]();
      settle();
    }
    return true;
  }

  /** Write a change to disk, then take it here: a change that cannot be saved is not made. */
  #save(entry: QueuedCommand, change: Partial<QueuedCommand>): void {
    queueFiles.rewrite(entry.id, JSON.stringify({ ...entry, ...change }) + "\n");
    Object.assign(entry, change);
  }

  #end(entry: QueuedCommand, state: Exclude<QueuedCommand["state"], "waiting" | "running">, fields: Partial<QueuedCommand>): void {
    this.#saidBusy.delete(entry.id);
    try { this.#save(entry, { state, endedAt: Date.now(), ...fields }); }
    catch (error) { this.#host.say(`Queued command ${entry.id}: cannot save how it ended (${outcome({ ...entry, state, ...fields })}): ${errorMessage(error)}`); return; }
    this.#host.say(`Queued command ${entry.id} for ${entry.device}: ${outcome(entry)}${entry.note && state !== "exited" ? `. ${entry.note}` : "."}`);
    this.#prune();
  }

  /** Forget finished commands past KEEP_FINISHED_MS, and all but the newest MAX_FINISHED. */
  #prune(): void {
    const now = Date.now();
    const ended = [...this.#entries.values()].filter(finished).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    ended.forEach((entry, index) => {
      if (index < MAX_FINISHED && now - (entry.endedAt ?? 0) < KEEP_FINISHED_MS) return;
      try { queueFiles.remove(entry.id); this.#entries.delete(entry.id); }
      catch (error) { this.#host.say(`Queued command ${entry.id}: cannot remove it: ${errorMessage(error)}`); }
    });
  }

  /** Wake for the next --at time, or a minute from now when that is later. */
  #arm(): void {
    clearTimeout(this.#timer);
    const now = Date.now();
    const next = Math.min(...[...this.#entries.values()].flatMap((entry) => entry.state === "waiting" && entry.at !== undefined && entry.at > now ? [entry.at] : []));
    if (this.#stopped || !Number.isFinite(next)) return;
    this.#timer = setTimeout(() => {
      const due = Date.now();
      for (const entry of this.#entries.values()) if (entry.state === "waiting" && (entry.at ?? 0) <= due) void this.#pump(entry.publicKey);
      this.#arm();
    }, Math.min(next - now, CLOCK_CHECK_MS));
    this.#timer.unref?.();
  }
}
