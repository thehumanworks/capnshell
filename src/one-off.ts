import { RpcTarget } from "capnweb";
import { z } from "zod";
import { fingerprint, type PublicKey } from "./identity.js";
import { systemClock, type Clock } from "./invites.js";
import { createTicket, MAX_INVITE_MS, readTicket, type Invite } from "./pairing.js";
import { commandSchema } from "./platform.js";
import { MAX_TIMEOUT_MS, type ExecInput, type ExecResult, type ExecSink } from "./shell.js";
import { WORDS } from "./words.js";

/**
 * One-off codes: `cns serve` lets one device that is not paired with this one run one command
 * here, once, after the person at `cns serve` allows it (ADR 0024).
 *
 * The code carries a ticket of the pairing invite's shape (pairing.ts), under its own prefix: this
 * device's key, where it can be reached, a 128-bit secret and an expiry. `cns serve` shows it as a
 * short code exchanged through the relay (pairing-code.ts, use "run"), or prints it whole with
 * --long. The other device dials an address in it, pins the key, and proves the secret in the
 * handshake (auth.ts), as a device with an invite does. The daemon then offers it a OneOffApi,
 * whose one call asks to run one command, instead of a shell or a pairing proposal. Nothing is
 * saved on either side: no peer, no grant.
 *
 * Each code is a small state machine in OneOffBook:
 *
 *   open ──ask──▶ asked ──allow──▶ running ──finished──▶ (ended)
 *     │             │  └─decline──▶ (ended)      │
 *     └─ expired    └─ undecided, left           └─ left
 *     └─ cancelled, stopped (from any state)
 *
 * While open, the secret proves a connection until the code expires. The first device to ask
 * takes the code: the secret stops working, so it runs one command at most. A code that ends
 * while its command runs ends the command too. The clock and timers are passed in, so
 * one-off.test.ts can run every state against every event without waiting.
 */

export const ONE_OFF_PREFIX = "cnsrun1:";
export const DEFAULT_ONE_OFF_MS = 5 * 60 * 1000;
export const MAX_ONE_OFF_MS = MAX_INVITE_MS;
/** How long the person at `cns serve` has to allow or decline a command once it arrives. */
export const ONE_OFF_DECISION_MS = 10 * 60 * 1000;
/** How long a device that proved a code may take to send its command before its connection ends. */
export const ONE_OFF_IDLE_MS = 60 * 1000;

/** Why a code ended without its command ending, as the other device and `cns serve` are told. */
export const ONE_OFF_ENDED = {
  expired: "The code expired before another device used it.",
  undecided: "Nobody allowed the command in time.",
  left: "The other device left before its command ended.",
  cancelled: "cns serve stopped on the device that showed the code.",
  stopped: "The daemon stopped.",
} as const;
export const ALREADY_USED = "This code was already used. Run cns serve on the other device for a new code.";
export const NOTHING_TO_RUN = "The other device left, or the code ended; nothing ran.";
export const DECLINED_ONE_OFF = "The other device declined to run the command.";

const nameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
/** What the other device asks to run: checked here, at the trust boundary, and again by the shell. */
export const runRequestSchema = z.strictObject({
  /** The name the other device gives itself, usually its hostname. Only the fingerprint is proof of who it is. */
  name: nameSchema,
  command: commandSchema,
  cwd: z.string().min(1).max(4096).optional(),
  timeoutMs: z.int().min(0).max(MAX_TIMEOUT_MS).optional(),
});
export type RunRequest = z.infer<typeof runRequestSchema>;
export interface Asked { peer: PublicKey; fingerprint: string; request: RunRequest }
/** How the command ended, as `cns serve` reports it. */
export type Ran = Pick<ExecResult, "exitCode" | "signal" | "signalNumber" | "timedOut" | "elapsedMs">;

/** A new one-off code's ticket for this device, reachable at `addresses`. */
export function createOneOff(key: PublicKey, addresses: string[], ttlMs = DEFAULT_ONE_OFF_MS, name?: string): Invite & { text: string } {
  return createTicket(ONE_OFF_PREFIX, key, addresses, ttlMs, name);
}

/** The ticket behind a whole `cnsrun1:` code; an expired one is refused here already. */
export function decodeOneOff(text: string, now = Date.now()): Invite {
  const ticket = readTicket(ONE_OFF_PREFIX, text, now);
  if (ticket === "prefix") throw new Error("A one-off code is a number and three words, or a whole cnsrun1: string, as cns serve shows it.");
  if (ticket === "unreadable") throw new Error("This one-off code is not readable. Paste the whole cnsrun1: string cns serve printed.");
  if (ticket === "invalid") throw new Error("This one-off code is not valid. Paste the whole cnsrun1: string cns serve printed.");
  if (ticket === "expired") throw new Error("This one-off code has expired. Run cns serve on the other device for a new code.");
  return ticket;
}

const wordSet = new Set(WORDS);
const prefixes = new Set(WORDS.map((word) => word.slice(0, 4)));
/**
 * Whether `text` is shaped as a one-off code: a whole cnsrun1: ticket, or a short code as cns
 * serve shows it, a number and three words from the list joined by dashes (the first four letters
 * of a word are enough, as for pairing codes). A device name never holds a colon, so the first is
 * never a name; `cns run` takes the second as a code only when no paired device has that name.
 */
export function looksLikeOneOffCode(text: string): boolean {
  if (text.startsWith(ONE_OFF_PREFIX)) return true;
  const [room, ...words] = text.toLowerCase().split("-");
  return /^[1-9][0-9]{0,5}$/.test(room ?? "") && words.length === 3
    && words.every((word) => wordSet.has(word) || (word.length >= 4 && prefixes.has(word.slice(0, 4))));
}

type Phase = "open" | "asked" | "running";
interface Entry {
  phase: Phase;
  secret: Uint8Array;
  expiresAt: number;
  timer: unknown;
  asked?: Asked;
  /** Told why when the code ends after a device asked: it ends the command if it runs. */
  stop?: (why: string) => void;
  waiters: Array<{ resolve: (value: Asked) => void; reject: (error: Error) => void }>;
  /** What the other device waits on: whether the command may run. */
  allowed: ReturnType<typeof Promise.withResolvers<boolean>>;
  /** What `cns serve` waits on once it decided: how the command ended, or undefined when it declined. */
  ended: ReturnType<typeof Promise.withResolvers<Ran | undefined>>;
}

export class OneOffBook {
  #entries = new Map<string, Entry>();
  #clock: Clock;
  #decisionMs: number;

  constructor(clock: Clock = systemClock, decisionMs = ONE_OFF_DECISION_MS) {
    this.#clock = clock;
    this.#decisionMs = decisionMs;
  }

  /** Where the code `id` is, or undefined once it has ended or was never made. */
  phase(id: string): Phase | undefined { return this.#entries.get(id)?.phase; }

  /** Hand out a code, which ends unused after `ttlMs`. */
  open(id: string, secret: Uint8Array, expiresAt: number, ttlMs: number): void {
    const entry: Entry = { phase: "open", secret, expiresAt, timer: undefined, waiters: [], allowed: Promise.withResolvers<boolean>(), ended: Promise.withResolvers<Ran | undefined>() };
    // Nobody may be waiting on these when the code ends.
    entry.allowed.promise.catch(() => {});
    entry.ended.promise.catch(() => {});
    entry.timer = this.#clock.set(() => this.#end(entry, ONE_OFF_ENDED.expired), ttlMs, true);
    this.#entries.set(id, entry);
  }

  /** The secret a device must prove to connect with code `id`: only while it is open and unexpired. */
  secretFor(id: string): Uint8Array | undefined {
    const entry = this.#entries.get(id);
    return entry?.phase === "open" && entry.expiresAt > this.#clock.now() ? entry.secret : undefined;
  }

  /**
   * A device that proved the secret asks to run `request`. The first one takes the code. The
   * promise resolves true once `cns serve` allowed it, false when it declined, or rejects with why
   * the code ended first. `stop` is told why if the code ends after this, and ends the command if it runs.
   */
  ask(id: string, peer: PublicKey, request: RunRequest, stop: (why: string) => void): Promise<boolean> {
    const entry = this.#entries.get(id);
    if (!entry) throw new Error(ALREADY_USED);
    if (entry.phase !== "open") throw new Error(ALREADY_USED);
    entry.phase = "asked";
    entry.asked = { peer, fingerprint: fingerprint(peer), request };
    entry.stop = stop;
    this.#clock.clear(entry.timer);
    entry.timer = this.#clock.set(() => this.#end(entry, ONE_OFF_ENDED.undecided), this.#decisionMs, false);
    for (const waiter of entry.waiters.splice(0)) waiter.resolve(entry.asked);
    return entry.allowed.promise;
  }

  /** The command asked for with code `id`, once there is one; rejects with why the code ended, if it does first. */
  awaitAsk(id: string): Promise<Asked> {
    const entry = this.#entries.get(id);
    if (!entry) return Promise.reject(new Error(NOTHING_TO_RUN));
    if (entry.asked) return Promise.resolve({ ...entry.asked });
    return new Promise((resolve, reject) => entry.waiters.push({ resolve, reject }));
  }

  /**
   * Allow or decline the command asked for with code `id`. Declining ends the code at once and
   * resolves undefined; allowing resolves with how the command ended, or rejects with why the code
   * ended first, such as the other device leaving.
   */
  decide(id: string, allow: boolean): Promise<Ran | undefined> {
    const entry = this.#entries.get(id);
    if (entry?.phase !== "asked") return Promise.reject(new Error(NOTHING_TO_RUN));
    this.#clock.clear(entry.timer);
    if (!allow) {
      this.#entries.delete(id);
      entry.allowed.resolve(false);
      entry.ended.resolve(undefined);
      return entry.ended.promise;
    }
    entry.phase = "running";
    entry.allowed.resolve(true);
    return entry.ended.promise;
  }

  /** The command of code `id` ended, with `result` or an error; the code ends with it. */
  finished(id: string, result: Ran | Error): void {
    const entry = this.#entries.get(id);
    if (entry?.phase !== "running") return;
    this.#entries.delete(id);
    if (result instanceof Error) entry.ended.reject(result);
    else entry.ended.resolve({ exitCode: result.exitCode, signal: result.signal, signalNumber: result.signalNumber, timedOut: result.timedOut, elapsedMs: result.elapsedMs });
  }

  /** The device that took code `id` left: the code ends, and its command with it. Another device leaving changes nothing. */
  left(id: string, peer: PublicKey): void {
    const entry = this.#entries.get(id);
    if (entry?.asked?.peer === peer) this.#end(entry, ONE_OFF_ENDED.left);
  }

  /** The `cns serve` waiting on code `id` went away. */
  cancel(id: string): void {
    const entry = this.#entries.get(id);
    if (entry) this.#end(entry, ONE_OFF_ENDED.cancelled);
  }

  /** The daemon is stopping: every code ends. */
  endAll(): void {
    for (const entry of [...this.#entries.values()]) this.#end(entry, ONE_OFF_ENDED.stopped);
  }

  #end(entry: Entry, why: string) {
    this.#clock.clear(entry.timer);
    for (const [id, other] of this.#entries) if (other === entry) this.#entries.delete(id);
    const error = new Error(why);
    for (const waiter of entry.waiters.splice(0)) waiter.reject(error);
    entry.allowed.reject(error);
    entry.ended.reject(error);
    const stop = entry.stop;
    entry.stop = undefined;
    stop?.(why);
  }
}

/**
 * What the daemon offers a device that proved a one-off code: one call, which asks to run one
 * command and streams its output back as `cns run` does. Every other call is refused, as an
 * RpcTarget exposes only its own methods.
 */
export class OneOffApi extends RpcTarget {
  #run: (request: RunRequest, sink: ExecSink, input?: ExecInput) => Promise<ExecResult>;
  #closed?: () => void;
  #used = false;
  /** `closed` runs once the device has gone, so its code and command end. */
  constructor(run: (request: RunRequest, sink: ExecSink, input?: ExecInput) => Promise<ExecResult>, closed?: () => void) {
    super();
    this.#run = run;
    this.#closed = closed;
  }
  async run(request: unknown, sink: ExecSink, input?: ExecInput): Promise<ExecResult> {
    if (this.#used) throw new Error(ALREADY_USED);
    this.#used = true;
    if (!sink || (typeof sink !== "object" && typeof sink !== "function")) throw new Error("A sink for the command's output is required.");
    return await this.#run(runRequestSchema.parse(request), sink, input ?? undefined);
  }
  [Symbol.dispose]() {
    const closed = this.#closed;
    this.#closed = undefined;
    closed?.();
  }
}
