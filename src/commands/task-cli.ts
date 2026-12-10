import { AuthError } from "../auth.js";
import { columns, paint } from "../color.js";
import { openDeviceLink } from "../device-link.js";
import { errorMessage, printable, shorten, strictlyPrintable } from "../errors.js";
import { ensureIdentity } from "../identity.js";
import type { PeerConfig } from "../options.js";
import { parseOptions } from "../peer-commands.js";
import { explainDenial, getPeer, resolvePeer } from "../peers.js";
import { addJob, findJob, jobNameProblem, pairingProblem, readJobs, removeJob, savedJobsFile, type SavedJob } from "../saved-jobs.js";
import { secureReady } from "../secure.js";
import { describeExit } from "../session-text.js";
import type { PtySessionInfo } from "../shell.js";
import { plain, type RemoteNamedPty } from "../terminal.js";
import { listAll } from "./sessions-everywhere.js";
import { openOrWake } from "./wake.js";

/**
 * cns task: jobs saved on this device (saved-jobs.ts), each started as the named session of its
 * own name on its device, with the calls cns shell DEVICE --name NAME makes, and joined as cns
 * shell DEVICE --attach NAME joins one. cns task lists them with what cns sessions asks each device.
 */

/** The command as one line of a table, as cns queue shows one: each character as itself, cut at 60. */
const shown = (command: string) => {
  const line = strictlyPrintable(command);
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};

/** `cns task add NAME DEVICE [--cwd DIR] -- COMMAND`. */
export function taskAdd(name: string, device: string, command: string | undefined, { cwd, state }: { cwd?: string; state?: string }): void {
  const problem = jobNameProblem(name);
  if (problem) throw new Error(problem);
  if (command === undefined || !command.trim()) throw new Error(`task add needs the job's command after --: cns task add ${printable(name)} ${printable(device)} -- COMMAND.`);
  // A paired device, not one removed here (resolvePeer): the job keeps its key, and starts only on it.
  const job = addJob(savedJobsFile(state), { name, device, ...cwd === undefined ? {} : { cwd }, command }, resolvePeer);
  console.error(`cns: saved the job ${job.name} for ${job.device}. cns task ${job.name} starts it, or joins it when it runs.`);
}

/** `cns task rm NAME`: the job is no longer saved; a session it runs as keeps running. */
export function taskRemove(name: string, { state }: { state?: string }): void {
  const job = removeJob(savedJobsFile(state), name);
  console.error(`cns: removed the saved job ${job.name}. A session ${job.name} that runs on ${job.device} keeps running: cns kill ${job.device} ${job.name} ends it.`);
}

type Listed = { name: string; device: string; cwd: string | null; command: string; state: "running" | "ended" | "not-started" | "unknown"; status: string; reason?: string };

/**
 * `cns task` and `cns task list`: every saved job, with its device and whether it runs now, asked
 * of each device as cns sessions asks it, at once and within its time. Exit 1 when a job's state is
 * not known, as for a device that could not be asked; else 0.
 */
export async function taskList({ json = false, state }: { json?: boolean; state?: string }): Promise<number> {
  const jobs = readJobs(savedJobsFile(state));
  if (!jobs.length) {
    if (json) process.stdout.write("[]\n");
    else console.error("No jobs are saved. cns task add NAME DEVICE [--cwd DIR] -- COMMAND saves one.");
    return 0;
  }
  // Only the devices that jobs name, each as paired here now under the job's key.
  const problems = new Map(jobs.map((job) => [job.name, problemOf(job)]));
  const asked = [...new Set(jobs.filter((job) => problems.get(job.name) === undefined).map((job) => job.device))];
  const results = asked.length ? await listAll(asked.map((device) => getPeer(device)!)) : [];
  const listed: Listed[] = jobs.map((job) => {
    const base = { name: job.name, device: job.device, cwd: job.cwd ?? null, command: job.command };
    const problem = problems.get(job.name);
    if (problem) return { ...base, state: "unknown", status: "unknown", reason: problem };
    const result = results.find((each) => each.device === job.device)!;
    if (result.state !== "listed") return { ...base, state: "unknown", status: "unknown", reason: strictlyPrintable(result.reason) };
    const session = result.sessions.find((each) => each.name === job.name);
    if (!session) return { ...base, state: "not-started", status: "not started" };
    if (session.running) return { ...base, state: "running", status: "running" };
    return { ...base, state: "ended", status: session.exit ? strictlyPrintable(describeExit(session.exit)) : "ended" };
  });
  if (json) process.stdout.write(JSON.stringify(listed, null, 2) + "\n");
  else {
    const p = paint(process.stdout);
    const rows = listed.map((job) => [job.name, job.device, job.status, job.cwd === null ? "-" : strictlyPrintable(job.cwd), shown(job.command)].map((cell, column) => column < 3 ? strictlyPrintable(cell) : cell));
    console.log(columns([["NAME", "DEVICE", "STATUS", "FOLDER", "COMMAND"], ...rows], p, (cell, column) => column === 2 && cell === "running" ? "green" : undefined));
    // Once for each device that could not be asked, and once for each job whose pairing changed.
    for (const result of results) {
      if (result.state !== "listed") console.error(`cns: ${result.device}: ${result.state === "not-granted" ? "not listed" : result.state}: ${strictlyPrintable(result.reason)}; its jobs are shown as unknown.`);
    }
    for (const [, problem] of problems) if (problem) console.error(`cns: ${problem}`);
  }
  return listed.some((job) => job.state === "unknown") ? 1 : 0;
}

/** Why the job may not start on its device as paired here now (pairingProblem), also when the device's record cannot be read. */
function problemOf(job: SavedJob): string | undefined {
  try { return pairingProblem(job, getPeer(job.device)); }
  catch (error) { return `The record of ${job.device} here cannot be read (${printable(errorMessage(error))}). cns peers says more.`; }
}

/** What starting found: the job was started, started again after its program ended, or runs already. */
type Started = { state: "started" } | { state: "restarted"; ended: string } | { state: "running"; info: PtySessionInfo };

/**
 * `cns task NAME`: start the job as the session NAME on its device, or find it running there. At a
 * terminal, and without -d, then join it as cns shell DEVICE --attach NAME does; otherwise return.
 */
export async function taskStart(name: string, { detached = false, state, wake = true }: { detached?: boolean; state?: string; wake?: boolean }): Promise<number> {
  const job = findJob(savedJobsFile(state), name);
  const problem = pairingProblem(job, getPeer(job.device));
  if (problem) throw new Error(problem);
  const expect = resolvePeer(job.device);
  const terminal = !!(process.stdin.isTTY && process.stdout.isTTY);
  const started = await ensureRunning(job, expect, terminal, wake);
  const device = job.device;
  if (started.state === "running" && started.info.command !== job.command) {
    console.error(`cns: the session ${job.name} on ${device} runs ${JSON.stringify(strictlyPrintable(started.info.command ?? "a login shell"))}, not the saved command; cns kill ${device} ${job.name} ends it, so that cns task ${job.name} starts the job.`);
  }
  if (!terminal || detached) {
    const what = started.state === "running" ? `${job.name} already runs on ${device}`
      : started.state === "restarted" ? `started ${job.name} again on ${device}, as its program had ended (${started.ended})`
      : `started ${job.name} on ${device}`;
    console.error(`cns: ${what}. cns screen ${device} ${job.name} shows it; cns shell ${device} --attach ${job.name} joins it.`);
    return 0;
  }
  if (started.state === "restarted") console.error(`[cns: started ${job.name} again on ${device}, as its program had ended (${started.ended})]`);
  // Joined as cns shell DEVICE --attach NAME joins a session, with its detach key and its words.
  const config = parseOptions(["shell", device, "--attach", job.name]) as PeerConfig;
  const { attachPaired } = await import("./paired-shell.js");
  const outcome = await attachPaired({ ...config, wake: false });
  return typeof outcome === "number" ? outcome : 1;
}

/**
 * Start the job as its session on the device, as cns shell DEVICE --name NAME starts one. A
 * session of that name that runs is left as it is. One whose program has ended is removed first,
 * as cns kill removes it, its final screen with it, since the device starts no session under a
 * name it still holds. Refusals keep the device's words and the grant to give there.
 */
async function ensureRunning(job: SavedJob, expect: ReturnType<typeof resolvePeer>, terminal: boolean, wake: boolean): Promise<Started> {
  const { identity } = ensureIdentity();
  await secureReady();
  // Ctrl-C stops waiting for the device: while connecting, and once connected, by closing the link under the call.
  const stopped = new AbortController();
  let link: Awaited<ReturnType<typeof openDeviceLink>> | undefined;
  const stop = () => { stopped.abort(); link?.close("Stopped"); };
  process.once("SIGINT", stop);
  try {
    link = await openOrWake(expect.name, (signal, lend) => openDeviceLink(expect, identity, signal, undefined, { lend }), stopped.signal, wake);
  } catch (error) {
    process.off("SIGINT", stop);
    if (stopped.signal.aborted) throw new Error(`Stopped before ${expect.name} answered; nothing was started.`);
    if (error instanceof AuthError) throw error;
    throw new Error(`Cannot connect to ${expect.name}: ${printable(errorMessage(error))}`, { cause: error });
  }
  const { remote } = link;
  const options = { command: job.command, ...job.cwd === undefined ? {} : { cwd: job.cwd }, ...terminal ? { cols: process.stdout.columns, rows: process.stdout.rows } : {} };
  const start = async () => {
    using session = await remote.startPtySession(job.name, options);
    void session;
  };
  try {
    try { await start(); return { state: "started" }; }
    catch (error) { if (!/already exists/.test(errorMessage(error))) throw error; }
    const handle = await remote.ptySession(job.name) as unknown as RemoteNamedPty;
    try {
      const info = await plain(handle.info());
      if (info.running) return { state: "running", info };
      await plain(handle.kill());
      await start();
      return { state: "restarted", ended: info.exit ? strictlyPrintable(describeExit(info.exit)) : "ended" };
    } finally { handle[Symbol.dispose](); }
  } catch (error) {
    if (stopped.signal.aborted) throw new Error(`Stopped while ${expect.name} was starting the job, which may have started: cns task shows whether it runs.`);
    if (error instanceof AuthError) throw error;
    // The device's words, made safe to print, with the grant to give there when it refused.
    throw new Error(explainDenial(printable(shorten(errorMessage(error), 1000)), expect.name), { cause: error });
  } finally {
    process.off("SIGINT", stop);
    remote[Symbol.dispose]();
    link.close("Task started");
  }
}
