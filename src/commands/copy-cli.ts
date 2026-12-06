import { authExitCode } from "../auth.js";
import { quote } from "../completion.js";
import { errorMessage, strictlyPrintable } from "../errors.js";
import type { PeerConfig } from "../options.js";
import { secureReady } from "../secure.js";
import { connectDevice } from "./connect-device.js";
import { describeVersion } from "../version.js";
import { explainDenial } from "../peers.js";
import {
  continuesCopies, copy, copySource, LinkGone, localSide, PARALLEL_FILES, relinkingSide, size,
  type CopyProgress, type CopyRequest, type Linked, type RelinkingSide, type Side,
} from "./copy.js";
import { AT_ONCE, atOnce, failure, summaryLine, type Outcome } from "./multi-run.js";
import { openOrWake } from "./wake.js";

export { size };

/** How long cns cp keeps trying to reach a device again after its link drops. */
export const RETRY_MS = Number(process.env.CNS_COPY_RETRY_MS) > 0 ? Number(process.env.CNS_COPY_RETRY_MS) : 2 * 60 * 1000;
/** The progress line is redrawn at most this often. */
export const REDRAW_MS = 250;
/** The rate is what moved over about this long. */
const RATE_MS = 5000;

/** A duration as m:ss, or h:mm:ss from an hour on. */
export function clock(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${minutes}:${pad(seconds % 60)}`;
}

/**
 * cns cp's progress line on a terminal, redrawn in place at most every REDRAW_MS: what is in
 * place, of how much for one file, and once a second has passed the rate over the last few
 * seconds and the time left. A copy done within REDRAW_MS shows nothing.
 */
export class Meter implements CopyProgress {
  readonly #write: (text: string) => void;
  readonly #now: () => number;
  readonly #started: number;
  #total: number | undefined;
  #done = 0;
  #drawn: number;
  #shown = false;
  /** When, and how much was in place then: the rate is worked out from the oldest. */
  #samples: Array<[number, number]>;
  constructor(write: (text: string) => void, now: () => number = () => performance.now()) {
    this.#write = write;
    this.#now = now;
    this.#started = this.#drawn = now();
    this.#samples = [[this.#started, 0]];
  }
  total(bytes: number) { this.#total = bytes; }
  moved(bytes: number) { this.#done += bytes; this.#draw(); }
  kept(bytes: number) {
    this.#done += bytes;
    // Bytes that did not cross now are not part of the rate.
    for (const sample of this.#samples) sample[1] += bytes;
    this.#draw();
  }
  /** The line as it would be drawn now. */
  line(now = this.#now()): string {
    const [since, from] = this.#samples[0]!;
    const rate = now - since >= 1000 ? (this.#done - from) / ((now - since) / 1000) : undefined;
    const parts = [`cns: ${size(this.#done)}${this.#total === undefined ? "" : ` of ${size(this.#total)}`}`];
    if (this.#total !== undefined) parts.push(`${this.#total ? Math.floor(Math.min(1, this.#done / this.#total) * 100) : 100}%`);
    if (rate !== undefined) parts.push(`${size(rate)}/s`);
    if (rate && this.#total !== undefined) parts.push(`${clock(Math.max(0, this.#total - this.#done) / rate * 1000)} left`);
    return parts.join("  ");
  }
  #draw(force = false) {
    const now = this.#now();
    if (!force && now - this.#drawn < REDRAW_MS) return;
    this.#drawn = now;
    this.#samples.push([now, this.#done]);
    while (this.#samples.length > 2 && now - this.#samples[1]![0] >= RATE_MS) this.#samples.shift();
    this.#write(`\r${this.line(now)}\x1b[K`);
    this.#shown = true;
  }
  /** Print `message` on a line of its own, above the progress line. */
  note(message: string) {
    this.#write(`${this.#shown ? "\r\x1b[K" : ""}${message}\n`);
    this.#shown = false;
    if (this.#now() - this.#started >= REDRAW_MS) this.#draw(true);
  }
  /** Take the line away, as before an error is printed. */
  clear() {
    if (this.#shown) this.#write("\r\x1b[K");
    this.#shown = false;
  }
  /** The copy is done: a line that was shown becomes how much was copied and how long it took. */
  end() {
    if (!this.#shown) return;
    this.#write(`\r\x1b[Kcns: copied ${size(this.#done)} in ${clock(this.#now() - this.#started)}\n`);
    this.#shown = false;
  }
}

/** A progress line for `stream` when it is a terminal; nothing for a pipe or a file. */
export function meterFor(stream: { isTTY?: boolean; write(text: string): unknown }): Meter | undefined {
  return stream.isTTY ? new Meter((text) => { stream.write(text); }) : undefined;
}

/**
 * A failure to reach a device again that trying more cannot mend: the device refused this one
 * (authExitCode, as fleet-sessions.ts reads it) or it was removed here. A connection that closed
 * or a handshake that went wrong, as a relay holding a dead registration gives, is worth trying again.
 */
export const lasting = (error: unknown) => authExitCode(error) !== 1 || /was removed from this device/.test(errorMessage(error));

/**
 * `cns cp`: copy between this device and paired devices over links of its own, or the local
 * daemon's (connectDevice), one per device. When a link drops, the copy waits for it to come
 * back for up to RETRY_MS and continues (copy.ts); it shows its progress on a terminal. Returns
 * the exit status: 1 when entries were skipped.
 */
export async function runCopy(config: PeerConfig): Promise<number> {
  const { source, destination, recursive, noTargetDirectory } = config.copy!;
  await secureReady();
  const meter = meterFor(process.stderr);
  const say = (message: string) => meter ? meter.note(`cns: ${message}`) : process.stderr.write(`cns: ${message}\n`);
  // What a copy that gave up leaves: a partial copy to continue, unless a device cannot hash and rename files.
  let continues = true;
  const hint = () => continues ? "Run the same cns cp again: it continues from the partial copy." : "Run the same cns cp again to copy it again.";
  const opened = new Map<string, RelinkingSide>();
  // A command wakes one device, once: each device's first link may wake it until a link of this command sent the packet, and a link that drops is reached again for RETRY_MS.
  let mayWake = config.wake === true;
  /** One side per device: within one device, one link serves both ends. */
  const sideOf = async (device: string | undefined): Promise<Side> => {
    if (device === undefined) return localSide();
    const known = opened.get(device);
    if (known) return known;
    const expect = device === config.expect.name ? config.expect : config.copyTo!;
    let first = true;
    const side = await relinkingSide(device, async (signal): Promise<Linked> => {
      const waking = first && mayWake;
      first = false;
      const sent = () => { mayWake = false; };
      const { remote, info, lost, close } = await connectDevice(expect, signal, (open) => openOrWake(device, open, signal, waking, { say, sent }));
      return { files: remote, info, lost, close };
    }, { retryMs: RETRY_MS, say, final: lasting, hint });
    opened.set(device, side);
    if (!continuesCopies(side.info)) {
      continues = false;
      say(cannotContinue(device, side));
    }
    return side;
  };
  const parts = new Set<string>();
  const interrupt = () => stopped(meter, parts, continues);
  process.once("SIGINT", interrupt);
  try {
    const from = await sideOf(source.device);
    const to = await sideOf(destination.device);
    const skipped = await copy(from, source.path, to, destination.path, {
      recursive, noTargetDirectory, progress: meter, parts,
      skipped: (entry, reason) => say(`skipped ${strictlyPrintable(entry)}: ${reason}`),
      note: (message) => say(strictlyPrintable(message)),
    });
    meter?.end();
    return skipped ? 1 : 0;
  } catch (error) {
    meter?.clear();
    // 3 for a device that does not accept this one, 4 for a refusal.
    process.exitCode = authExitCode(error);
    // Words from a device show as themselves.
    const message = strictlyPrintable(errorMessage(error));
    // A copy that gave up already says what to run; any other failure that left a partial copy says it here.
    const next = error instanceof LinkGone ? undefined : kept(parts, continues);
    if (!next) throw message === errorMessage(error) ? error : new Error(message, { cause: error });
    // As cli.ts prints an error, then the next step.
    process.stderr.write(`${strictlyPrintable(explainDenial(errorMessage(error)))}\ncns: ${next}\n`);
    return process.exitCode;
  } finally {
    process.off("SIGINT", interrupt);
    for (const side of opened.values()) side.close();
  }
}

/** What cns cp says of a device whose cns cannot continue a partial copy (continuesCopies). */
const cannotContinue = (device: string, side: RelinkingSide) =>
  `${device} runs ${describeVersion(side.info.version)}, which cannot continue a partial copy, so if this copy stops, running it again starts over; update cns there to continue copies`;

/** Ctrl-C ends the copy where it is, with what to run to continue it, and exits 130. */
function stopped(meter: Meter | undefined, parts: ReadonlySet<string>, continues: boolean): never {
  meter?.clear();
  const next = kept(parts, continues);
  process.stderr.write(`cns: stopped${next ? `; ${next}` : ""}\n`);
  process.exit(130);
}

/** What became of the copy to one of several devices: copied, or as cns run on several devices says of one it did not finish on. */
export type DeviceCopy = Exclude<Outcome, { state: "exited" }>
  | { device: string; state: "copied"; target: string; files: number; bytes: number; skipped: number };

/** Why the copy to one of several devices failed once it was reached, and what to run. */
export function copyFailure(device: string, error: unknown): DeviceCopy {
  // A cns from before a call cp makes, such as writeFileAt.
  if (/^'\w+' is not a function/.test(errorMessage(error))) return { device, state: "failed", reason: `${device} runs a cns too old to copy files to. Run cns upgrade ${device}.` };
  return failure(device, error, "failed");
}

/** The line that says what a device got, or why it got nothing and what to run. */
export function deviceCopyLine(outcome: DeviceCopy): string {
  if (outcome.state !== "copied") return summaryLine(outcome);
  const { device, target, files, bytes, skipped } = outcome;
  // The device chose the path: each character shows as itself.
  return strictlyPrintable(`cns: ${device}: copied ${files} file${files === 1 ? "" : "s"}, ${size(bytes)}, to ${target}${skipped ? `; ${skipped} skipped` : ""}`);
}

/** The last line: how many devices have the copy, and the cns cp that copies to the others. */
export function copiesLine(outcomes: readonly DeviceCopy[], request: CopyRequest, shell: "bash" | "pwsh" = process.platform === "win32" ? "pwsh" : "bash"): string {
  const rest = outcomes.filter((outcome) => outcome.state !== "copied").map((outcome) => outcome.device);
  const copied = `cns: copied to ${outcomes.length - rest.length} of ${outcomes.length} device${outcomes.length === 1 ? "" : "s"}`;
  if (!rest.length) return copied;
  const options = `${request.recursive ? " -r" : ""}${request.noTargetDirectory ? " -T" : ""}`;
  const again = `cns cp${options} ${quote(shell, request.source.path)} ${quote(shell, `${rest.join(",")}:${request.destination.path}`)}`;
  return strictlyPrintable(`${copied}; to try ${rest.join(", ")} again: ${again}`);
}

/**
 * `cns cp SOURCE DEVICE,DEVICE:PATH` and `cns cp --all SOURCE :PATH`: from this device to each of
 * `config.fleet`, the copy cns cp makes to one, AT_ONCE devices at a time, each over its own link
 * and within the files grant it gives this one. Once all are done, a line for each device says
 * what it got, or why not and what to run, in the order named, and a last line sums up. Returns
 * the exit status: 0 when every device got the whole copy, else 1; Ctrl-C exits 130.
 */
export async function copyToDevices(config: PeerConfig): Promise<number> {
  const request = config.copy!;
  const { source, destination, recursive, noTargetDirectory } = request;
  const devices = config.fleet!;
  const from = localSide();
  // What is wrong with the source is wrong for every device: said once, before any is reached.
  await copySource(from, source.path, { recursive });
  await secureReady();
  const meter = meterFor(process.stderr);
  const say = (message: string) => meter ? meter.note(`cns: ${message}`) : process.stderr.write(`cns: ${message}\n`);
  // An entry of the source skipped on each device is said once.
  const said = new Set<string>();
  const skipped = (entry: string, reason: string) => {
    const message = `skipped ${strictlyPrintable(entry)}: ${reason}`;
    if (!said.has(message)) say(message);
    said.add(message);
  };
  // One line for all devices, without a total, which depends on the devices that answer.
  const progress: CopyProgress | undefined = meter && { total() {}, moved: (bytes) => meter.moved(bytes), kept: (bytes) => meter.kept(bytes) };
  // All devices together copy as many files at once as one device does, and so take no more memory or open files.
  const parallel = Math.max(1, Math.floor(PARALLEL_FILES / Math.min(AT_ONCE, devices.length)));
  const parts = new Set<string>();
  let continues = true;
  const interrupt = () => stopped(meter, parts, continues);
  process.once("SIGINT", interrupt);
  let outcomes: DeviceCopy[];
  try {
    outcomes = await atOnce(devices, async (device): Promise<DeviceCopy> => {
      const { name } = device;
      // As with cns run on several devices, a device that does not answer is not woken.
      let to: RelinkingSide;
      try {
        to = await relinkingSide(name, async (signal): Promise<Linked> => {
          const { remote, info, lost, close } = await connectDevice(device, signal);
          return { files: remote, info, lost, close };
        }, { retryMs: RETRY_MS, say, final: lasting, hint: () => continuesCopies(to.info) ? "Copying to it again continues from the partial copy." : "Copying to it again starts over." });
      } catch (error) {
        return failure(name, error, "unreachable");
      }
      try {
        if (!continuesCopies(to.info)) {
          continues = false;
          say(cannotContinue(name, to));
        }
        let target = "";
        let files = 0;
        let bytes = 0;
        const skips = await copy(from, source.path, to, destination.path, {
          recursive, noTargetDirectory, progress, parts, parallel, skipped,
          note: (message) => say(strictlyPrintable(message)),
          into: (at) => { target = at; },
          copied: (_source, _target, size) => { files++; bytes += size; },
        });
        return { device: name, state: "copied", target, files, bytes, skipped: skips };
      } catch (error) {
        return copyFailure(name, error);
      } finally {
        to.close();
      }
    });
  } finally {
    process.off("SIGINT", interrupt);
  }
  meter?.end();
  for (const outcome of outcomes) process.stderr.write(`${deviceCopyLine(outcome)}\n`);
  process.stderr.write(`${copiesLine(outcomes, request)}\n`);
  return outcomes.every((outcome) => outcome.state === "copied" && !outcome.skipped) ? 0 : 1;
}

/**
 * What to run to continue from the partial copies in `parts`; when a device cannot continue them,
 * as an older source, that they are left here and copied from the start when run again.
 */
export function kept(parts: ReadonlySet<string>, continues: boolean): string | undefined {
  if (!parts.size) return undefined;
  const [part] = parts;
  if (!continues) {
    return parts.size === 1
      ? `the partial copy at ${strictlyPrintable(part!)} is left: the same cns cp run again copies the file from the start over it`
      : `${parts.size} partial copies are left beside their files: the same cns cp run again copies the files from the start over them`;
  }
  return parts.size === 1
    ? `the partial copy at ${strictlyPrintable(part!)} is kept: run the same cns cp again to continue from it`
    : `${parts.size} partial copies are kept beside their files: run the same cns cp again to continue from them`;
}
