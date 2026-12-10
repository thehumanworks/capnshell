import assert from "node:assert/strict";
import test from "node:test";
import { generateIdentity } from "../identity.js";
import type { SavedJob } from "../saved-jobs.js";
import type { PtySessionInfo } from "../shell.js";
import { jobStates, LeftAsItIs, startJob, type JobSessions } from "./task-cli.js";

const job: SavedJob = { name: "watch", device: "studio", publicKey: generateIdentity().publicKey, command: "bun run watch", savedAt: 1 };
const exit = { exitCode: 0, signal: null, signalNumber: null, timedOut: false, elapsedMs: 5, error: null };

/** A device whose session `watch` exists already and is described as `info`, as a device may describe it; what was asked of it is in `calls`. */
function device(info: Record<string, unknown> | undefined) {
  const calls: string[] = [];
  let taken = info !== undefined;
  const sessions: JobSessions = {
    async start() { calls.push("start"); if (taken) throw new Error("A PTY session named watch already exists. Kill it first."); taken = true; },
    async open() {
      calls.push("open");
      return { info: async () => info as unknown as PtySessionInfo, kill: async () => { calls.push("kill"); taken = false; }, close: () => calls.push("close") };
    },
  };
  return { sessions, calls };
}

test("a job that is not running starts; one that runs is left as it is", async () => {
  const fresh = device(undefined);
  assert.deepEqual(await startJob(fresh.sessions, job, "studio"), { state: "started" });
  assert.deepEqual(fresh.calls, ["start"]);
  const running = device({ name: "watch", running: true, command: job.command });
  assert.equal((await startJob(running.sessions, job, "studio")).state, "running");
  assert.deepEqual(running.calls, ["start", "open", "close"]);
});

test("the job's own ended run is removed and the job started again", async () => {
  const ended = device({ name: "watch", running: false, exit, command: job.command });
  assert.deepEqual(await startJob(ended.sessions, job, "studio"), { state: "restarted", ended: "exited 0" });
  assert.deepEqual(ended.calls, ["start", "open", "kill", "start", "close"]);
});

test("any other session of the job's name, or an answer that says less, is never killed, and cns says what to run", async () => {
  const next = "cns screen studio watch shows it, and cns kill studio watch ends it; then cns task watch starts the job.";
  for (const [info, said] of [
    [{ name: "watch", running: false, exit, command: "make other" }, `The session watch on studio has ended, but it ran "make other", not this job, so it was left as it is. ${next}`],
    [{ name: "watch", running: false, exit, command: null }, `The session watch on studio has ended, but it ran a login shell, not this job, so it was left as it is. ${next}`],
    [{ name: "watch", running: false, command: job.command }, `The session watch on studio has ended, but it ran this job's command, but did not say how it ended, so it was left as it is. ${next}`],
    [{ name: "watch", exit, command: job.command }, `studio did not say whether the session watch runs, so it was left as it is. ${next}`],
    [{ name: "watch", running: "yes", exit, command: job.command }, `studio did not say whether the session watch runs, so it was left as it is. ${next}`],
  ] as const) {
    const { sessions, calls } = device(info);
    await assert.rejects(startJob(sessions, job, "studio"), (error: Error) => error instanceof LeftAsItIs && error.message === said, JSON.stringify(info));
    assert.deepEqual(calls, ["start", "open", "close"], JSON.stringify(info));
  }
});

test("a device's answer that is no list of sessions shows its jobs as unknown, and long exit text is cut to a line", () => {
  const jobs: SavedJob[] = [job, { ...job, name: "build", device: "nas" }, { ...job, name: "dev", device: "lf" }];
  const { listed, unknown } = jobStates(jobs, new Map(), [
    { device: "studio", state: "listed", sessions: { not: "a list" } as unknown as PtySessionInfo[] },
    { device: "nas", state: "listed", sessions: [null] as unknown as PtySessionInfo[] },
    { device: "lf", state: "listed", sessions: [{ name: "dev", running: false, exit: { ...exit, exitCode: "9".repeat(1_000_000) } } as unknown as PtySessionInfo] },
  ]);
  assert.deepEqual(listed.map(({ name, state }) => [name, state]), [["watch", "unknown"], ["build", "unknown"], ["dev", "ended"]]);
  assert.deepEqual([...unknown], [["studio", "its answer was not a list of sessions"], ["nas", "its answer was not a list of sessions"]]);
  assert.ok(listed[2]!.status.length <= 210, listed[2]!.status.slice(0, 50));
});

test("a device's command in the message is one short line", async () => {
  const { sessions } = device({ name: "watch", running: false, exit, command: `\u001b[2J${"x".repeat(1_000_000)}` });
  await assert.rejects(startJob(sessions, job, "studio"), (error: Error) => error.message.length < 600 && !error.message.includes("\u001b"));
});
