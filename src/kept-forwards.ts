import type net from "node:net";
import path from "node:path";
import { z } from "zod";
import { keptCarrying } from "./commands/forward.js";
import { Gone, listen, overLink, type LoopDevice, type LoopState } from "./commands/link-loop.js";
import type { DeviceLink } from "./device-link.js";
import { errorMessage, printable, strictlyPrintable } from "./errors.js";
import { portSchema } from "./forward.js";
import { peerNamePattern, readPrivateFile, writeAtomically } from "./peer-files.js";
import { publicKeySchema } from "./peers.js";
import { RETRY_MAX_MS, RETRY_MIN_MS } from "./shell-recovery.js";

/*
 * Forwards this device's daemon keeps (cns forward --keep, docs/adr/0020-kept-forwards.md). Each
 * is cns forward's own loop (link-loop.ts) run in the daemon, over its standing link to the
 * device, so the device checks its grant for each connection as it does for cns forward, and a
 * device asleep is never woken. They are saved in one private file beside the daemon's state,
 * written whole or not at all, holding names, keys and ports and nothing secret, so the daemon
 * starts them again each time it starts. The daemon is the file's only writer.
 */

/** Forwards one daemon keeps at most. */
export const MAX_KEPT = 64;
/** How long cns forward --keep waits for the device's answer, when the daemon has a link to it. */
export const KEEP_WAIT_MS = 5000;
/** The largest kept forwards' file the daemon reads: MAX_KEPT forwards take less than a quarter of it. */
const MAX_FILE_BYTES = 64 * 1024;
/** The most of one message a forward puts in the daemon's log, or in --list's why. */
const MAX_SAID = 1024;
/** Words that can be a paired device's, made safe for a log a terminal shows: no control characters, and short. */
const clean = (text: string) => strictlyPrintable(text).slice(0, MAX_SAID);

const keptSchema = z.strictObject({
  /** The device's name here when the forward was kept. */
  device: z.string().regex(peerNamePattern),
  /** The key it was kept for: only a link that authenticated as it, while it is paired here, carries it. */
  publicKey: publicKeySchema,
  /** The port on localhost on the device. */
  port: portSchema,
  /** The port on 127.0.0.1 here. */
  local: portSchema,
  keptAt: z.number(),
});
export type Kept = z.infer<typeof keptSchema>;
const fileSchema = z.strictObject({ version: z.literal(1), forwards: z.array(keptSchema).max(MAX_KEPT) });

/** What cns forward --keep asks the daemon. */
const requestSchema = z.strictObject({ publicKey: publicKeySchema, port: portSchema, local: portSchema });
export type KeepRequest = z.infer<typeof requestSchema>;

/** A kept forward and what it does now, since when, as cns forward --list shows it. */
export type KeptForward = Kept & LoopState & { since: number };
/** What cns forward --keep gets: the forward kept, or why the device refused it, which then is not kept, with the exit status. */
export type KeepResult = { kept: KeptForward; already?: boolean } | { refused: string; code: number };

/** The file that holds a daemon's kept forwards, beside its state: ~/.cns/daemon-forwards.json by default. */
export function keptForwardsFile(state: string): string {
  return path.join(path.dirname(state), `${path.basename(state, ".json")}-forwards.json`);
}

/** What the kept forwards need from the daemon (peer.ts). */
export interface KeptHost {
  /** keptForwardsFile of the daemon's state. */
  file: string;
  /** The device paired here with this key, unless it was removed here. */
  paired(publicKey: string): LoopDevice | undefined;
  /** Whether the daemon has a standing link to the device that has answered. */
  online(publicKey: string): boolean;
  /** Why the device last refused the daemon's dial to it, until a link to it answers: the device's words, maybe. */
  refused(publicKey: string): string | undefined;
  /** That link, for one forward to use until it closes it, or undefined without one. */
  standing(publicKey: string): DeviceLink | undefined;
  /** A line for the daemon's log. */
  say(message: string): void;
}

interface Running {
  kept: Kept;
  /** In the file: a forward cns forward --keep is still starting is not, yet. */
  saved: boolean;
  stop: AbortController;
  state: LoopState;
  since: number;
  watchers: Set<() => void>;
  done: Promise<void>;
}

const label = (kept: Kept) => `Kept forward 127.0.0.1:${kept.local} to localhost:${kept.port} on ${kept.device}`;
/** Why a forward whose device is no longer paired here as itself stopped, and what to run. */
const goneText = (kept: Kept) => `stopped, and no longer kept: ${kept.device} was removed here, or paired again as another device, since it was kept. ` +
  `To keep a forward to the device saved as ${kept.device} now: cns forward ${kept.device} ${kept.port} --keep`;
/** The forward as cns forward --list shows it: the exit status of a refusal is cns forward --keep's alone. */
const listing = (running: Running): KeptForward => {
  const { code: _code, ...state } = running.state as LoopState & { code?: number };
  return { ...running.kept, ...state, since: running.since };
};
const same = (a: LoopState, b: LoopState) => a.state === b.state && (a.state !== "listening" || a.via === (b as typeof a).via) && (a.state !== "error" || a.why === (b as typeof a).why);
/** Wait `ms`, or less once `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

/** The forwards a daemon keeps, started with start() and fed the daemon's link and pairing events. */
export class KeptForwards {
  #host: KeptHost;
  /** By the port each listens on here. */
  #running = new Map<number, Running>();
  /** Why the file could not be read at start: nothing is kept then, nor written over it. */
  #unreadable: string | undefined;
  /** What waits for a standing link, by the device's key. */
  #waiters = new Map<string, Set<() => void>>();
  /** cns forward --keep and --stop, one at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;
  /** Whether start() read the file: until then nothing is written, so that a call that comes first cannot save part of the forwards over it. */
  #started = false;
  constructor(host: KeptHost) { this.#host = host; }

  /** Start each saved forward, once; one whose device is no longer paired here as itself is dropped, and the log says so. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    let saved: Kept[];
    try {
      const text = readPrivateFile(this.#host.file, "The kept forwards' file", MAX_FILE_BYTES);
      saved = text === undefined ? [] : fileSchema.parse(JSON.parse(text)).forwards;
    } catch (error) {
      this.#unreadable = clean(errorMessage(error));
      this.#host.say(`Kept forwards: cannot read ${this.#host.file} (${this.#unreadable}), so none were started, and cns forward --keep keeps no new one. Fix or remove that file, then restart the daemon: cns daemon restart.`);
      return;
    }
    let dropped = false;
    for (const kept of saved) {
      if (this.#gone(kept)) { this.#host.say(`${label(kept)}: ${goneText(kept)}`); dropped = true; continue; }
      if (this.#running.has(kept.local) || [...this.#running.values()].some((running) => running.kept.publicKey === kept.publicKey && running.kept.port === kept.port)) {
        this.#host.say(`${label(kept)}: left out, as another kept forward in ${this.#host.file} has its port here or there.`);
        dropped = true;
        continue;
      }
      this.#run(kept, true);
    }
    if (dropped) this.#save(`cannot remove what was left out from ${this.#host.file}`);
  }

  /** End every forward, as the daemon stops: they stay saved, to start again with it. Resolves once each has closed its listener. */
  close(): Promise<void> {
    this.#closed = true;
    for (const running of this.#running.values()) running.stop.abort();
    return Promise.all([...this.#running.values()].map((running) => running.done)).then(() => {});
  }

  /** The daemon's standing link to the device with this key has answered: forwards waiting for it take it. */
  linked(publicKey: string): void {
    for (const wake of [...this.#waiters.get(publicKey) ?? []]) wake();
  }

  /**
   * Pairings changed: a forward whose device is no longer paired here as the key it was kept for,
   * as after cns peer remove or pairing again as another device, stops and is no longer kept.
   * The forward also checks this itself for each link and each connection.
   */
  changed(): void {
    for (const running of [...this.#running.values()]) {
      if (!this.#gone(running.kept)) continue;
      this.#host.say(`${label(running.kept)}: ${goneText(running.kept)}`);
      this.#forget(running);
    }
  }

  /** Whether the forward's device is no longer paired here as its key; not when the records cannot be read now, which the forward finds again for its next link or connection. */
  #gone(kept: Kept): boolean {
    try { return this.#host.paired(kept.publicKey) === undefined; } catch { return false; }
  }

  /** cns forward --keep: listen now, and keep the forward unless the device refuses it at once. */
  keep(request: unknown): Promise<KeepResult> { return this.#serially(() => this.#keep(request)); }

  /**
   * Every kept forward, by the port it listens on here, with what it does now: one waiting for
   * the link, with why the device last refused it, as after it removed this one.
   */
  list(): KeptForward[] {
    this.#readable();
    this.changed();
    return [...this.#running.values()].filter((running) => running.saved).sort((a, b) => a.kept.local - b.kept.local).map((running) => this.#listing(running));
  }

  /** The forward as --list and --keep show it. */
  #listing(running: Running): KeptForward {
    const listed = listing(running);
    if (listed.state !== "waiting") return listed;
    const refused = this.#host.refused(running.kept.publicKey);
    return refused === undefined ? listed : { ...listed, why: clean(refused) };
  }

  /** cns forward --stop DEVICE PORT: end it, and keep it no longer. */
  stop(device: unknown, port: unknown): Promise<KeptForward> { return this.#serially(() => this.#stop(device, port)); }

  #serially<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => {});
    return next;
  }

  #readable(): void {
    if (!this.#started) throw new Error("This device's daemon is still starting. Run this again in a moment.");
    if (this.#unreadable === undefined) return;
    throw new Error(`This device's daemon cannot read its kept forwards from ${this.#host.file} (${this.#unreadable}). Fix or remove that file, then restart the daemon: cns daemon restart.`);
  }

  async #keep(request: unknown): Promise<KeepResult> {
    if (this.#closed) throw new Error("This device's daemon is stopping. Run this again once it is back: cns status shows it.");
    const { publicKey, port, local } = requestSchema.parse(request);
    this.#readable();
    const device = this.#host.paired(publicKey);
    if (!device) throw new Error("This device's daemon has no pairing with that device, or it was removed here. cns peers lists the paired devices.");
    // A forward to a device removed meanwhile gives up its port first.
    this.changed();
    const { name } = device;
    const other = local + 10000 <= 65535 ? local + 10000 : local - 10000;
    const kept = [...this.#running.values()].find((running) => running.kept.publicKey === publicKey && running.kept.port === port);
    if (kept?.saved && kept.kept.local === local) return { kept: this.#listing(kept), already: true };
    if (kept) throw new Error(`Port ${port} on ${name} is kept already, on 127.0.0.1:${kept.kept.local}. To move it: cns forward --stop ${kept.kept.device} ${port}, then cns forward ${name} ${port} --local ${local} --keep`);
    const taken = this.#running.get(local);
    if (taken) throw new Error(`127.0.0.1:${local} is kept already, for port ${taken.kept.port} on ${taken.kept.device}. Pick another: cns forward ${name} ${port} --local ${other} --keep, or stop that one first: cns forward --stop ${taken.kept.device} ${taken.kept.port}`);
    if (this.#running.size >= MAX_KEPT) throw new Error(`This device's daemon keeps at most ${MAX_KEPT} forwards. Stop one first: cns forward --list shows them, and cns forward --stop DEVICE PORT ends one.`);
    // Here and now: a port in use is said to whoever asked, and nothing is kept.
    const server = await listen(local, (port2) => `cns forward ${name} ${port} --local ${port2} --keep`);
    const running = this.#run({ device: name, publicKey, port, local, keptAt: Date.now() }, false, server);
    // The device answers at once over a link that is up: a refusal then is said, and not kept.
    if (this.#host.online(publicKey)) await this.#settled(running, KEEP_WAIT_MS);
    // Removed here meanwhile, which stopped it.
    if (this.#running.get(local) !== running) return { refused: goneText(running.kept), code: 3 };
    if (running.state.state === "error") {
      const { why, code } = running.state;
      await this.#end(running);
      return { refused: why, code: code ?? 1 };
    }
    running.saved = true;
    try { this.#write(); }
    catch (error) {
      await this.#end(running);
      throw new Error(`Cannot save the kept forward in ${this.#host.file}: ${errorMessage(error)}`, { cause: error });
    }
    this.#host.say(`${label(running.kept)}: kept, with cns forward --keep.`);
    return { kept: this.#listing(running) };
  }

  async #stop(device: unknown, port: unknown): Promise<KeptForward> {
    this.#readable();
    const name = typeof device === "string" ? device : "";
    const number = portSchema.safeParse(port);
    if (!peerNamePattern.test(name) || !number.success) throw new TypeError("forwardStop takes a device's name and a port.");
    // By the device's name here now, else by the name it was kept under: after a rename, another
    // device can have that name now, and its own forward to the port is the one meant.
    const named = (kept: Kept) => { try { return this.#host.paired(kept.publicKey)?.name === name; } catch { return false; } };
    const kept = [...this.#running.values()].filter((each) => each.saved && each.kept.port === number.data);
    const running = kept.find((each) => named(each.kept)) ?? kept.find((each) => each.kept.device === name);
    if (!running) throw new Error(`No forward to port ${number.data} on ${printable(name)} is kept here. cns forward --list shows those that are.`);
    // Out of the file first: one that cannot be taken out stays kept, and running.
    this.#running.delete(running.kept.local);
    try { this.#write(); }
    catch (error) {
      this.#running.set(running.kept.local, running);
      throw new Error(`Cannot take it out of ${this.#host.file}, so it is still kept: ${errorMessage(error)}`, { cause: error });
    }
    running.stop.abort();
    await running.done;
    this.#host.say(`${label(running.kept)}: stopped, with cns forward --stop.`);
    return listing(running);
  }

  /** Start a forward: on `server`, else listening once its port is free. */
  #run(kept: Kept, saved: boolean, server?: net.Server): Running {
    const running: Running = { kept, saved, stop: new AbortController(), state: { state: "waiting" }, since: Date.now(), watchers: new Set(), done: Promise.resolve() };
    // The loop's words can be the device's: cleaned before they reach the log, --list or --keep.
    const say = (message: string) => this.#host.say(`${label(kept)}: ${clean(message)}`);
    const state = (given: LoopState) => {
      const next = given.state === "error" ? { ...given, why: clean(given.why) } : given;
      if (same(running.state, next)) return;
      running.state = next;
      running.since = Date.now();
      for (const watch of [...running.watchers]) watch();
    };
    this.#running.set(kept.local, running);
    running.done = (async () => {
      const listening = server ?? await this.#listen(kept, running.stop.signal, say, state);
      if (!listening) return;
      const code = await overLink(kept.device, kept.local, keptCarrying(kept.device, kept.port), {
        server: listening, signal: running.stop.signal, say, state,
        saved: () => {
          const device = this.#host.paired(kept.publicKey);
          if (!device) throw new Gone(goneText(kept), 3);
          return device;
        },
        link: (signal) => this.#link(kept.publicKey, signal),
      });
      // The loop found the device gone, and said so.
      if (code === 3 && !running.stop.signal.aborted) this.#forget(running);
    })().catch((error: unknown) => {
      // Not expected: said, and listed until cns forward --stop or a restart.
      say(`stopped: ${errorMessage(error)}`);
      state({ state: "error", why: `It stopped: ${errorMessage(error)}. cns daemon restart starts it again; cns forward --stop ${kept.device} ${kept.port} ends it.` });
    });
    return running;
  }

  /** Listen on the forward's port, trying again while it is in use, as after a restart; undefined once stopped. */
  async #listen(kept: Kept, signal: AbortSignal, say: (message: string) => void, state: (state: LoopState) => void): Promise<net.Server | undefined> {
    let wait = RETRY_MIN_MS;
    let said: string | undefined;
    while (!signal.aborted) {
      try {
        const server = await listen(kept.local, (other) => `cns forward --stop ${kept.device} ${kept.port}, then cns forward ${kept.device} ${kept.port} --local ${other} --keep`);
        if (signal.aborted) { server.close(); return undefined; }
        if (said !== undefined) say(`listening on 127.0.0.1:${kept.local} again.`);
        return server;
      } catch (error) {
        const why = `${errorMessage(error)}. It tries again, at most ${RETRY_MAX_MS / 1000} seconds apart, meanwhile.`;
        if (why !== said) say(why);
        said = why;
        state({ state: "error", why });
        await sleep(wait, signal);
        wait = Math.min(RETRY_MAX_MS, wait * 2);
      }
    }
    return undefined;
  }

  /** The daemon's standing link to the device, once there is one; rejects once `signal` aborts. */
  async #link(publicKey: string, signal: AbortSignal): Promise<DeviceLink> {
    for (;;) {
      signal.throwIfAborted();
      const woken = Promise.withResolvers<void>();
      const wake = () => woken.resolve();
      const waiters = this.#waiters.get(publicKey) ?? new Set();
      this.#waiters.set(publicKey, waiters);
      waiters.add(wake);
      const timer = setTimeout(wake, RETRY_MAX_MS);
      signal.addEventListener("abort", wake, { once: true });
      try {
        // After the waiter is in place, so that a link that comes meanwhile wakes it.
        const link = this.#host.standing(publicKey);
        if (link) return link;
        // linked() wakes it; the timer only finds a link whose event was missed.
        await woken.promise;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        waiters.delete(wake);
        if (!waiters.size) this.#waiters.delete(publicKey);
      }
    }
  }

  /** Until the forward is no longer waiting for its first answer, or `ms` passed. */
  #settled(running: Running, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => { if (running.state.state !== "waiting") done(); };
      const done = () => { clearTimeout(timer); running.watchers.delete(check); resolve(); };
      const timer = setTimeout(done, ms);
      running.watchers.add(check);
      check();
    });
  }

  /** End a forward that cns forward --keep started and does not keep. */
  async #end(running: Running): Promise<void> {
    if (this.#running.get(running.kept.local) === running) this.#running.delete(running.kept.local);
    running.stop.abort();
    await running.done;
  }

  /** Stop a forward whose device is gone, and take it out of the file. */
  #forget(running: Running): void {
    if (this.#running.get(running.kept.local) !== running) return;
    this.#running.delete(running.kept.local);
    running.stop.abort();
    if (running.saved) this.#save(`cannot take it out of ${this.#host.file}, so the daemon finds it there again as it starts`);
  }

  /** Write the file, or say `what` could not be done, and why. */
  #save(what: string): void {
    try { this.#write(); }
    catch (error) { this.#host.say(`Kept forwards: ${what}: ${errorMessage(error)}`); }
  }

  /** Write every saved forward to the file, whole or not at all. */
  #write(): void {
    if (!this.#started) throw new Error("The kept forwards were not read yet.");
    const forwards =[...this.#running.values()].filter((running) => running.saved).map((running) => running.kept).sort((a, b) => a.local - b.local);
    writeAtomically(this.#host.file, JSON.stringify(fileSchema.parse({ version: 1, forwards }), null, 2) + "\n");
  }
}
