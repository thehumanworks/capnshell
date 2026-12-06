import { RpcTarget } from "capnweb";
import { authExitCode } from "../auth.js";
import { filterFor, secretsOf, type OutputFilter } from "../concealed-output.js";
import { openDeviceLink, type DeviceLink } from "../device-link.js";
import { errorMessage, strictlyPrintable } from "../errors.js";
import { ensureIdentity, type Identity } from "../identity.js";
import type { ExpectedPeer, PeerConfig } from "../options.js";
import { explainDenial } from "../peers.js";
import { secureReady } from "../secure.js";
import { describeExit } from "../session-text.js";
import type { ExecResult, ExecSink } from "../shell.js";
import { plain } from "../terminal.js";
import { beforeSecrets, commandExitCode, StdioSink } from "./one-shot.js";

/**
 * `cns run DEVICE,DEVICE -- COMMAND` and `cns run --all -- COMMAND`: the command on each device
 * at once, each reached as cns run reaches one and within what it grants this device. Each line
 * of output starts with the device's name; a line per device on stderr then says how it ended.
 */

/** Devices the command runs on at once; the others wait for a place. */
export const AT_ONCE = 8;
/** A line that grows past this without a newline is printed as it is, so it cannot fill memory. */
const MAX_LINE_BYTES = 64 * 1024;
const NEWLINE = Buffer.from("\n");

export type Outcome =
  | { device: string; state: "exited"; exit: Pick<ExecResult, "exitCode" | "signal" | "signalNumber" | "timedOut"> }
  /** The device refused: it no longer accepts this one, or does not grant it shell. */
  | { device: string; state: "refused"; reason: string }
  /** No connection to the device. */
  | { device: string; state: "unreachable"; reason: string }
  /** Connected, but the command did not finish there, as when the link ended. */
  | { device: string; state: "failed"; reason: string };

/** One device's output, as lines that each start with its name; the command's bytes are left as they are. */
export class PrefixedLines {
  #prefix: Buffer;
  #rest = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  constructor(device: string) { this.#prefix = Buffer.from(`${strictlyPrintable(device)}: `); }
  /** What to write for `data`: every line it completes. */
  push(stream: "stdout" | "stderr", data: Uint8Array): Buffer {
    const text = Buffer.concat([this.#rest[stream], data]);
    const parts: Uint8Array[] = [];
    let start = 0;
    for (let end = text.indexOf(0x0a); end >= 0; end = text.indexOf(0x0a, start)) {
      parts.push(this.#prefix, text.subarray(start, end + 1));
      start = end + 1;
    }
    let rest = text.subarray(start);
    if (rest.length >= MAX_LINE_BYTES) {
      parts.push(this.#prefix, rest, NEWLINE);
      rest = rest.subarray(rest.length);
    }
    this.#rest[stream] = Buffer.from(rest);
    return Buffer.concat(parts);
  }
  /** What to write once the command has ended: its last line, when that had no newline. */
  end(stream: "stdout" | "stderr"): Buffer {
    const rest = this.#rest[stream];
    this.#rest[stream] = Buffer.alloc(0);
    return rest.length ? Buffer.concat([this.#prefix, rest, NEWLINE]) : rest;
  }
}

/** A device's output to this process's stdout and stderr, through `filter` when it got secrets, and `lines`; written before it is acknowledged. */
class DeviceSink extends RpcTarget implements ExecSink {
  #lines: PrefixedLines;
  #stdio: StdioSink;
  #filter: OutputFilter | undefined;
  constructor(lines: PrefixedLines, stdio: StdioSink, filter?: OutputFilter) {
    super();
    this.#lines = lines;
    this.#stdio = stdio;
    this.#filter = filter;
  }
  async output(stream: "stdout" | "stderr", data: Uint8Array): Promise<void> {
    const lines = this.#lines.push(stream, this.#filter ? this.#filter.write(stream, data) : data);
    if (lines.length) await this.#stdio.output(stream, lines);
  }
}

/** A refusal, with the command that allows it, or else `otherwise`: a closed connection is no refusal. */
export function failure(device: string, error: unknown, otherwise: "unreachable" | "failed"): Exclude<Outcome, { state: "exited" }> {
  const message = errorMessage(error);
  if (authExitCode(error) !== 1) return { device, state: "refused", reason: explainDenial(message, device) };
  return { device, state: otherwise, reason: message };
}

/** The line that says how the command ended on a device. */
export function summaryLine(outcome: Outcome): string {
  const { device } = outcome;
  const said = outcome.state === "exited" ? describeExit(outcome.exit)
    : outcome.state === "unreachable" ? `unreachable: ${outcome.reason.replace(/[.\s]*$/, ".")} Run cns doctor ${device} to see why.`
    : `${outcome.state}: ${outcome.reason}`;
  // Devices chose much of it: each character shows as itself.
  return strictlyPrintable(`cns: ${device}: ${said}`);
}

/** `work` on each of `devices`, AT_ONCE at a time, until `signal` aborts; each result where its device was. */
export async function atOnce<T, R>(devices: readonly T[], work: (device: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, devices.length) }, async () => {
    while (next < devices.length && !signal?.aborted) {
      const at = next++;
      results[at] = await work(devices[at]!);
    }
  }));
  return results;
}

/** 0 when the command exited 0 on every device, else 1. */
export const fleetExitCode = (outcomes: readonly Outcome[]) =>
  outcomes.every((outcome) => outcome.state === "exited" && commandExitCode(outcome.exit) === 0) ? 0 : 1;

async function runOn(device: ExpectedPeer, config: PeerConfig, identity: Identity, stdio: StdioSink, signal: AbortSignal): Promise<Outcome> {
  let link: DeviceLink;
  try { link = await openDeviceLink(device, identity, signal); }
  catch (error) { return failure(device.name, error, "unreachable"); }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    link.remote[Symbol.dispose]();
    link.close();
  };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  const lines = new PrefixedLines(device.name);
  const { command, cwd, timeoutMs } = config;
  // Only a command that names secrets sends the option, so every other command still runs on a device with an older cns.
  const env = config.env ? { env: config.env } : {};
  // This device opened the secrets it sent, so it conceals them in each device's output; the literals of --env are shown (ADR 0027).
  const filter = filterFor(secretsOf(config.env, config.secretVariables));
  try {
    // Input is never forwarded: each command's stdin is closed, as with -n. A link that ends rejects the call.
    const exit = await plain(link.remote.exec(new DeviceSink(lines, stdio, filter), command!, { cwd, timeoutMs, ...env }));
    return { device: device.name, state: "exited", exit };
  } catch (error) {
    return failure(device.name, config.env ? beforeSecrets(error, device.name) : error, "failed");
  } finally {
    signal.removeEventListener("abort", close);
    close();
    for (const stream of ["stdout", "stderr"] as const) {
      const held = filter ? lines.push(stream, filter.end(stream)) : Buffer.alloc(0);
      const last = Buffer.concat([held, lines.end(stream)]);
      if (last.length) await stdio.output(stream, last).catch(() => {});
    }
  }
}

/**
 * Run `config.command` on each of `config.fleet`, AT_ONCE at a time, and return the exit status:
 * 0 when it exited 0 on every device, else 1; 141 when this process's output closed, as with
 * `| head`, and 130 or 143 when SIGINT or SIGTERM stopped it, which end the command everywhere.
 */
export async function runOnDevices(config: PeerConfig): Promise<number> {
  const devices = config.fleet!;
  const { identity } = ensureIdentity();
  await secureReady();
  const stdio = new StdioSink();
  const stop = new AbortController();
  let stopped: number | undefined;
  const interrupt = () => { stopped ??= 130; stop.abort(); };
  const terminate = () => { stopped ??= 143; stop.abort(); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  let outcomes: Outcome[];
  try {
    outcomes = await atOnce(devices, async (device) => {
      const outcome = await runOn(device, config, identity, stdio, stop.signal);
      // Nobody reads the output any more: end the command everywhere, as SIGPIPE would.
      if (stdio.broken) stop.abort();
      return outcome;
    }, stop.signal);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
  if (stdio.broken) return 141;
  if (stopped !== undefined) return stopped;
  for (const outcome of outcomes) process.stderr.write(summaryLine(outcome) + "\n");
  return fleetExitCode(outcomes);
}
