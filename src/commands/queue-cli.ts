import { fstatSync } from "node:fs";
import { errorMessage, printable, strictlyPrintable } from "../errors.js";
import { columns, paint } from "../color.js";
import { localDay, localTime, type PeerConfig } from "../options.js";
import { isJobId, lateBy, MAX_OUTPUT_BYTES, MAX_QUEUED, outcome, type QueuedCommand, type QueueJobRequest, type QueueRequest } from "../queue.js";
import { connectControl, type ControlConnection } from "./daemon.js";

/** The local daemon, which keeps the queue and runs it, or an error that says to start it. */
async function daemon(state?: string): Promise<ControlConnection> {
  try { return await connectControl(state); }
  catch (error) {
    const none = error instanceof Error && "code" in error && error.code === "ENOENT";
    throw new Error(`${none ? "No daemon runs on this device" : errorMessage(error)}. This device's daemon keeps queued commands and runs them: start it with cns up, then run this again.`, { cause: error });
  }
}

const BEFORE_JOBS = "before cns run queued one command for several devices";

/** A call to the daemon's queue, or an error that says to restart a daemon from before it. */
async function ask<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); }
  catch (error) {
    // A daemon from before keys refuses a request that has one, and queues nothing.
    if (/Unrecognized key/.test(errorMessage(error)) && /\bkey\b/.test(errorMessage(error))) {
      throw new Error("This device's daemon runs a cns from before cns agent --key, so nothing was queued. Restart it on this cns with cns daemon restart, then run this again.", { cause: error });
    }
    const missing = /'(queue\w*)' is not a function/.exec(errorMessage(error))?.[1];
    if (missing === undefined) throw error;
    // Jobs came later than the queue: a daemon may have the one and not the other.
    const before = /Job$/.test(missing) ? BEFORE_JOBS : "before cns queue";
    throw new Error(`This device's daemon runs a cns from ${before}. Restart it on this cns with cns daemon restart, then run this again.`, { cause: error });
  }
}

/** Input that cns run would forward to the command: a pipe, a file or a socket, not a terminal or /dev/null. */
function pipedInput(config: Pick<PeerConfig, "stdin">): boolean {
  if (config.stdin === false || process.stdin.isTTY) return false;
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isFile() || stat.isSocket();
  } catch { return false; }
}

const when = (time: number) => `${localDay(new Date(time))} ${localTime(new Date(time))}`;

/** `cns run --when-online` or `--at`: hand the command to this device's daemon and print its ID. */
export async function queueRun(config: Pick<PeerConfig, "expect" | "command" | "cwd" | "timeoutMs" | "stdin" | "fleet"> & { queue?: { at?: number; key?: string } }): Promise<number> {
  if (pipedInput(config)) throw new Error("A queued command runs later, without input, and cns keeps nothing piped to it. Pass -n to queue it without input, or run it now without --when-online and --at.");
  const at = config.queue?.at;
  const key = config.queue?.key;
  const fields = {
    command: config.command!,
    ...config.cwd === undefined ? {} : { cwd: config.cwd }, ...config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }, ...at === undefined ? {} : { at },
    ...key === undefined ? {} : { key },
  };
  // The same key again: the daemon queued nothing new, and the ID printed is the first one's.
  const again = (id: string) => `cns: the key ${key} was queued before, as ${id}, so nothing new was queued. cns queue ${id} shows how it went; to run it again, give another key.`;
  const runs = (device: string, online: boolean) => at !== undefined ? `runs on ${device} at ${when(at)}, or once it is online after that`
    : online ? `runs on ${device} now, over this device's link to it` : `runs on ${device} once it is online`;
  if (config.fleet && config.fleet.length > MAX_QUEUED) {
    throw new Error(`At most ${MAX_QUEUED} commands wait at once, and this names ${config.fleet.length} devices, so nothing was queued. Name at most ${MAX_QUEUED} devices, as in cns run studio,nas -n --when-online -- command.`);
  }
  const control = await daemon();
  try {
    if (config.fleet) {
      // Several devices: one command for each, as one job, which the daemon queues all or none of.
      const request: QueueJobRequest = { publicKeys: config.fleet.map((device) => device.publicKey), ...fields };
      const { job, queued, existing } = await ask(() => control.remote.queueAddJob(request)).catch((error: unknown) => {
        // The daemon may have queued some or all of it before the connection was lost.
        if (!/^(Peer closed WebSocket|WebSocket connection failed)/.test(errorMessage(error))) throw error;
        throw new Error(`The connection to this device's daemon was lost while it queued the job (${errorMessage(error)}). Run cns queue to see what was queued before running the command again.`, { cause: error });
      });
      process.stdout.write(`${job}\n`);
      if (existing) { console.error(again(job)); return 0; }
      console.error([
        `cns: queued job ${job}, one command for ${queued.length === 1 ? "its one device" : `each of ${queued.length} devices`}:`,
        ...queued.map(({ id, device, online }) => `cns:   ${id} ${runs(strictlyPrintable(device), online)}.`),
        `cns: cns queue ${job} shows how each went; cns queue cancel ${job} cancels those that have not ended.`,
      ].join("\n"));
      return 0;
    }
    const request: QueueRequest = { publicKey: config.expect.publicKey, ...fields };
    const { id, device, online, existing } = await ask(() => control.remote.queueAdd(request));
    process.stdout.write(`${id}\n`);
    if (existing) { console.error(again(id)); return 0; }
    console.error(`cns: queued ${id}: it ${runs(device, online)}. cns queue ${id} shows how it went; cns queue cancel ${id} cancels it.`);
    return 0;
  } finally { control.close(); }
}

/** The command as one line of a table: control characters shown as ?, cut at 60 characters. */
const shown = (command: string) => {
  const line = printable(command);
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};

/** When a command waits for, or what it did last. */
function timing(entry: QueuedCommand): string {
  if (entry.state === "waiting") return entry.at === undefined ? "when online" : `at ${when(entry.at)}`;
  if (entry.state === "running") return `since ${when(entry.startedAt ?? entry.queuedAt)}`;
  return entry.startedAt === undefined ? `ended ${when(entry.endedAt ?? entry.queuedAt)}` : `ran ${when(entry.startedAt)}`;
}

/** `cns queue [ID]`: every queued command, one line each; with an ID, that one with its output. */
export async function queueList(id: string | undefined, options: { state?: string; json?: boolean }): Promise<void> {
  const control = await daemon(options.state);
  let entries: QueuedCommand[];
  try {
    entries = await ask(() => control.remote.queueList(id)).catch((error: unknown) => {
      // A daemon from before jobs takes a job's ID for a command's it does not have.
      if (id !== undefined && isJobId(id) && errorMessage(error).startsWith(`No queued command has the ID ${id}.`)) {
        throw new Error(`This device's daemon runs a cns from ${BEFORE_JOBS}. Restart it on this cns with cns daemon restart, then run this again.`, { cause: error });
      }
      throw error;
    });
  } finally { control.close(); }
  if (options.json) {
    const listed = entries.map(asJson);
    console.log(JSON.stringify(id !== undefined && !isJobId(id) ? listed[0] : listed, null, 2));
    return;
  }
  if (id !== undefined && isJobId(id)) { console.log(jobTable(id, entries)); return; }
  if (id !== undefined) { process.stdout.write(details(entries[0]!)); return; }
  if (!entries.length) { console.error("Nothing is queued. cns run DEVICE --when-online -- COMMAND queues a command for a device that is offline."); return; }
  // The JOB column shows only when a job is listed, so that the table is as before without one.
  const jobs = entries.some((entry) => entry.job !== undefined);
  const table = [["ID", ...jobs ? ["JOB"] : [], "STATUS", "DEVICE", "WHEN", "COMMAND"],
    ...entries.map((entry) => [entry.id, ...jobs ? [entry.job ?? "-"] : [], outcome(entry), strictlyPrintable(entry.device), timing(entry), shown(entry.command)])];
  console.log(columns(table, paint(process.stdout)));
}

/** Whether only the end of a stream was kept, as its length says. */
const cut = (text: string) => Buffer.byteLength(text) > MAX_OUTPUT_BYTES - 4;

/**
 * A queued command for --json: its fields as kept, with `status` as the STATUS column words it. For
 * one command, its output too, and stdoutCut and stderrCut, true when only a stream's end was kept.
 */
export function asJson(entry: QueuedCommand): Record<string, unknown> {
  return {
    ...entry, status: outcome(entry),
    ...entry.stdout === undefined ? {} : { stdoutCut: cut(entry.stdout) }, ...entry.stderr === undefined ? {} : { stderrCut: cut(entry.stderr) },
  };
}

/** A job: its command, then one line per device with how its command ended. */
export function jobTable(job: string, entries: readonly QueuedCommand[], color = paint(process.stdout)): string {
  const table = [["DEVICE", "STATUS", "ID", "WHEN"], ...entries.map((entry) => [strictlyPrintable(entry.device), outcome(entry), entry.id, timing(entry)])];
  return `${job}: ${printable(entries[0]!.command)}\n${columns(table, color)}`;
}

/** One queued command: what, where and when, how it ended, then the output kept of each stream. */
export function details(entry: QueuedCommand): string {
  const stamp = (time: number) => `${localDay(new Date(time))} ${localTime(new Date(time), true)}`;
  const lines = [
    `${entry.id}: ${printable(entry.command)}`,
    ...entry.job === undefined ? [] : [`Job:     ${entry.job}, with the same command for other devices (cns queue ${entry.job})`],
    `Device:  ${strictlyPrintable(entry.device)}${entry.cwd === undefined ? "" : `, in ${printable(entry.cwd)}`}${entry.timeoutMs ? `, timeout ${entry.timeoutMs} ms` : ""}`,
    `Status:  ${outcome(entry)}`,
    `Queued:  ${stamp(entry.queuedAt)}, to run ${entry.at === undefined ? "once the device is online" : `at ${stamp(entry.at)}, or once the device is online after that`}`,
    ...entry.startedAt === undefined ? [] : [`Ran:     ${stamp(entry.startedAt)}${entry.endedAt === undefined ? ", still running" : ` to ${stamp(entry.endedAt)}`}${lateBy(entry) ? `, ${lateBy(entry)} after its --at time` : ""}`],
    ...entry.startedAt === undefined && entry.endedAt !== undefined ? [`Ended:   ${stamp(entry.endedAt)}`] : [],
    ...entry.note ? [`Note:    ${strictlyPrintable(entry.note)}`] : [],
  ];
  for (const stream of ["stdout", "stderr"] as const) {
    const text = entry[stream];
    if (text === undefined) continue;
    // Only so much is kept: a stream that reached it says so.
    const kept = cut(text) ? ` (only its last ${MAX_OUTPUT_BYTES / 1024} KiB are kept)` : "";
    lines.push(`--- ${stream}${kept}${text ? "" : ": none"}`);
    if (text) lines.push(text.replace(/\n$/, ""));
  }
  return lines.join("\n") + "\n";
}

/** `cns queue cancel ID`: cancel a waiting command, or end a running one on its device. */
export async function queueCancel(id: string, options: { state?: string }): Promise<void> {
  const control = await daemon(options.state);
  try {
    if (isJobId(id)) {
      const results = await ask(() => control.remote.queueCancelJob(id));
      for (const line of cancelLines(results)) console.log(line);
      if (results.some((result) => result.error !== undefined)) throw new Error(`Not every command of job ${id} could be cancelled, as said above. cns queue ${id} shows where each stands; run cns queue cancel ${id} again to retry.`);
      if (!results.some((result) => result.cancelled)) throw new Error(`Nothing was left to cancel in job ${id}: each of its commands had ended. cns queue ${id} shows how each ended.`);
      return;
    }
    const entry = await ask(() => control.remote.queueCancel(id));
    console.log(entry.startedAt === undefined ? `Cancelled ${entry.id}; it did not run.` : `Cancelled ${entry.id}, which was running: cns ended it on ${strictlyPrintable(entry.device)}.`);
  } finally { control.close(); }
}

/** What cns queue cancel JOB did on each device, one line each. */
export function cancelLines(results: ReadonlyArray<{ entry: Pick<QueuedCommand, "id" | "device" | "state" | "exitCode" | "timedOut" | "startedAt">; cancelled: boolean; error?: string }>): string[] {
  return results.map(({ entry, cancelled, error }) => {
    const device = strictlyPrintable(entry.device);
    if (error !== undefined) return `${device}: ${entry.id} was not cancelled: ${strictlyPrintable(error)}`;
    if (!cancelled) return `${device}: ${entry.id} had ended already (${outcome(entry)}), so it was left as it is.`;
    return entry.startedAt === undefined ? `${device}: cancelled ${entry.id}; it did not run.` : `${device}: cancelled ${entry.id}, which was running: cns ended it on ${device}.`;
  });
}
