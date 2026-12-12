import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { newBunWebSocketRpcSession, RpcTarget, type BunWebSocketTransport } from "capnweb";
import { makePrivateDirectory } from "./config.js";
import { generateIdentity } from "./identity.js";
import { parseAt, type PeerConfig } from "./options.js";
import { queueFiles } from "./peer-files.js";
import { savePairedPeer } from "./peers.js";
import { launchCli } from "./test-support.js";
import { plain } from "./color.js";
import { cancelLines, details, jobTable, queueCancel, queueRun } from "./commands/queue-cli.js";
import { CommandQueue, isJobId, lateBy, MAX_QUEUED, type QueuedCommand, type QueuedShell, type QueueHost } from "./queue.js";
import type { ExecResult, ExecSink, RunOptions } from "./shell.js";

const encoder = new TextEncoder();
const exited = (exitCode: number): ExecResult => ({ exitCode, signal: null, signalNumber: null, timedOut: false, elapsedMs: 1 });

/**
 * The daemon as the queue sees it: devices paired by key, links up or not, and shells whose exec
 * runs a few scripted commands. `hang` runs until its shell is released; `drop(key)` ends a link
 * with its commands, as a lost connection does.
 */
class Daemon implements QueueHost {
  pairs = new Map<string, string>();
  linked = new Set<string>();
  said: string[] = [];
  ran: Array<{ command: string; options: RunOptions }> = [];
  running = 0;
  mostAtOnce = 0;
  refusal: string | undefined;
  /** Called while a shell is forked, before it is handed over. */
  forking: ((publicKey: string) => void) | undefined;
  /** What ends each shell's hanging command: a lost link fails it, a release kills it. */
  #releases = new Map<string, Array<(how: "lost" | "released") => void>>();
  device(name: string): string {
    const { publicKey } = generateIdentity();
    this.pairs.set(publicKey, name);
    return publicKey;
  }
  /** When each device's link settles, if not as soon as it is up. */
  settles = new Map<string, number>();
  settledAt(publicKey: string) { return this.linked.has(publicKey) ? this.settles.get(publicKey) ?? 0 : undefined; }
  paired(publicKey: string) { return this.pairs.get(publicKey); }
  say(message: string) { this.said.push(message); }
  drop(publicKey: string) {
    this.linked.delete(publicKey);
    for (const release of this.#releases.get(publicKey) ?? []) release("lost");
  }
  /** Shells asked for over an up link, refused or not. */
  forks = 0;
  async fork(publicKey: string): Promise<QueuedShell | undefined> {
    if (!this.linked.has(publicKey)) return undefined;
    this.forks++;
    if (this.refusal) throw new Error(this.refusal);
    this.forking?.(publicKey);
    let release!: (how: "lost" | "released") => void;
    // As a real fork does: released, its command is killed and reports so; a lost link fails the call.
    const released = new Promise<ExecResult>((resolve, reject) => {
      release = (how) => how === "lost" ? reject(new Error("The link ended.")) : resolve({ exitCode: null, signal: "SIGKILL", signalNumber: 9, timedOut: false, elapsedMs: 1 });
    });
    released.catch(() => {});
    this.#releases.set(publicKey, [...this.#releases.get(publicKey) ?? [], release]);
    return {
      exec: async (sink: ExecSink, command: string, options: RunOptions) => {
        this.ran.push({ command, options });
        this.mostAtOnce = Math.max(this.mostAtOnce, ++this.running);
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (command === "hang") { await sink.output("stdout", encoder.encode("started\n")); return await released; }
          if (command === "big") {
            await sink.output("stdout", encoder.encode(`x${"é".repeat(40000)}y`));
            return exited(0);
          }
          await sink.output("stdout", encoder.encode(`ran ${command}\n`));
          await sink.output("stderr", encoder.encode("note\n"));
          return exited(command === "fail" ? 3 : 0);
        } finally { this.running--; }
      },
      [Symbol.dispose]: () => release("released"),
    };
  }
}

/** A private configuration directory for the queue, and a daemon whose queues start there. */
function setup(t: TestContext) {
  const parent = mkdtempSync(path.join(os.tmpdir(), "cns-queue-"));
  const dir = path.join(parent, "config");
  makePrivateDirectory(dir);
  const previous = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = dir;
  const queues: CommandQueue[] = [];
  t.after(() => {
    for (const queue of queues) queue.stop();
    if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous;
    rmSync(parent, { recursive: true, force: true });
  });
  const daemon = new Daemon();
  /** A daemon starting: it loads the queue saved there. */
  const start = () => { const queue = new CommandQueue(daemon); queue.start(); queues.push(queue); return queue; };
  return { dir, daemon, start };
}

async function eventually(check: () => boolean, label: string, ms = 5000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) assert.fail(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const stateOf = (queue: CommandQueue, id: string) => queue.list(id)[0]!.state;

test("a command queued for an offline device waits on disk, privately, and runs once its link is up", async (t) => {
  const { dir, daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const queue = start();
  const queued = queue.add({ publicKey: studio, command: "make test", cwd: "/srv/app", timeoutMs: 5000 });
  assert.match(queued.id, /^[0-9a-f]{8}$/);
  assert.deepEqual([queued.device, queued.online], ["studio", false]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(queue.list().map((entry) => [entry.id, entry.state]), [[queued.id, "waiting"]]);
  assert.equal(daemon.ran.length, 0);
  if (process.platform !== "win32") {
    assert.equal(statSync(path.join(dir, "queue")).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, "queue", queued.id)).mode & 0o777, 0o600);
  }

  // The link comes up: the daemon's link event runs it, with the options it was queued with.
  daemon.linked.add(studio);
  queue.linked(studio);
  await eventually(() => stateOf(queue, queued.id) === "exited", "it runs");
  const [entry] = queue.list(queued.id);
  assert.deepEqual([entry!.exitCode, entry!.stdout, entry!.stderr], [0, "ran make test\n", "note\n"]);
  assert.ok(entry!.startedAt! >= entry!.queuedAt && entry!.endedAt! >= entry!.startedAt!);
  assert.deepEqual(daemon.ran, [{ command: "make test", options: { cwd: "/srv/app", timeoutMs: 5000 } }]);
  assert.equal("stdout" in queue.list()[0]!, false, "the list leaves output out");
  assert.ok(daemon.said.includes(`Queued command ${queued.id} for studio, to run once it is online.`), daemon.said.join("\n"));
  assert.ok(daemon.said.includes(`Queued command ${queued.id} for studio: exit 0.`), daemon.said.join("\n"));

  // Online already: it runs at once. A device's commands run one at a time, in the order queued.
  const failing = queue.add({ publicKey: studio, command: "fail" });
  assert.equal(failing.online, true);
  daemon.drop(studio);
  const later = ["one", "two", "three"].map((command) => queue.add({ publicKey: studio, command }).id);
  daemon.linked.add(studio);
  queue.linked(studio);
  queue.linked(studio);
  await eventually(() => later.every((id) => stateOf(queue, id) === "exited"), "all three run");
  assert.equal(queue.list(failing.id)[0]!.exitCode, 3);
  assert.deepEqual(daemon.ran.slice(1).map((run) => run.command), ["fail", "one", "two", "three"]);
  assert.equal(daemon.mostAtOnce, 1);
});

test("a command waits until its device's link has settled, as a link just made may yet be replaced", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const queue = start();
  const queued = queue.add({ publicKey: studio, command: "make" });
  daemon.settles.set(studio, Date.now() + 300);
  daemon.linked.add(studio);
  queue.linked(studio);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(stateOf(queue, queued.id), "waiting", "not on a link that may yet be replaced");
  // It is replaced, as when both devices dialed at once: the new link settles later.
  const settled = Date.now() + 300;
  daemon.settles.set(studio, settled);
  queue.linked(studio);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(stateOf(queue, queued.id), "waiting");
  await eventually(() => stateOf(queue, queued.id) === "exited", "it runs once the link has settled, with no other link event");
  assert.ok(queue.list(queued.id)[0]!.startedAt! >= settled);
});

test("--at waits for its time, and then for the device if it is offline", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  daemon.linked.add(studio);
  const queue = start();
  const at = Date.now() + 400;
  const soon = queue.add({ publicKey: studio, command: "uptime", at });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(stateOf(queue, soon.id), "waiting", "not before its time, though the device is online");
  await eventually(() => stateOf(queue, soon.id) === "exited", "it runs at its time");
  assert.ok(queue.list(soon.id)[0]!.startedAt! >= at);

  const offline = queue.add({ publicKey: nas, command: "backup", at: Date.now() + 100 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(stateOf(queue, offline.id), "waiting", "past its time, it waits for the device");
  daemon.linked.add(nas);
  queue.linked(nas);
  await eventually(() => stateOf(queue, offline.id) === "exited", "it runs once the device is online");
  queue.stop();

  // Late by a minute or more, as when the device was offline then: the log and cns queue say how late.
  const minute = 60 * 1000;
  queueFiles.create("0123abcd", JSON.stringify({ id: "0123abcd", device: "nas", publicKey: nas, command: "true", at: Date.now() - 12 * minute - 5000, queuedAt: Date.now() - 20 * minute, state: "waiting" }));
  const restarted = start();
  await eventually(() => stateOf(restarted, "0123abcd") === "exited", "it runs");
  assert.ok(daemon.said.includes("Running queued command 0123abcd on nas, 12 min after its --at time."), daemon.said.join("\n"));
  assert.match(details(restarted.list("0123abcd")[0]!), /^Ran: {5}.* to .*, 12 min after its --at time$/m);
  assert.doesNotMatch(details(restarted.list(soon.id)[0]!), /after its --at time/);
  assert.deepEqual([lateBy({ at: 0, startedAt: 59_999 }), lateBy({ at: 0, startedAt: 150 * minute }), lateBy({ at: 0, startedAt: 3 * 24 * 60 * minute }), lateBy({ startedAt: 5 * minute })], [undefined, "2 h", "3 days", undefined]);
});

test("cancel cancels a waiting command and ends a running one; a finished or unknown one is refused", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const queue = start();
  const waiting = queue.add({ publicKey: studio, command: "never" });
  const cancelled = await queue.cancel(waiting.id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.note, "Cancelled with cns queue cancel before it ran.");
  daemon.linked.add(studio);
  queue.linked(studio);

  const running = queue.add({ publicKey: studio, command: "hang" });
  await eventually(() => stateOf(queue, running.id) === "running", "it runs");
  const ended = await queue.cancel(running.id);
  assert.equal(ended.state, "cancelled");
  assert.match(ended.note!, /ended it on the device/);
  assert.equal(queue.list(running.id)[0]!.stdout, "started\n", "what it printed is kept");
  assert.deepEqual(daemon.ran.map((run) => run.command), ["hang"], "the cancelled command never ran");

  await assert.rejects(queue.cancel(running.id), /has ended already \(cancelled\), so there is nothing to cancel/);
  await assert.rejects(queue.cancel("0123abcd"), /No queued command has the ID 0123abcd\. cns queue lists them\./);
  assert.throws(() => queue.list("../peers/studio"), /No queued command has the ID/);
});

test("the queue survives a restart: a waiting command still runs, and one that was running is interrupted, never run twice", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  daemon.linked.add(nas);
  const first = start();
  const waiting = first.add({ publicKey: studio, command: "later" });
  const running = first.add({ publicKey: nas, command: "hang" });
  await eventually(() => stateOf(first, running.id) === "running", "it runs");
  // The daemon stops before the command ends, as when it crashes; the command's result never comes.
  first.stop();

  const second = start();
  const interrupted = second.list(running.id)[0]!;
  assert.equal(interrupted.state, "interrupted");
  assert.match(interrupted.note!, /stopped while it ran\. A queued command runs at most once, so it was not run again\./);
  assert.equal(stateOf(second, waiting.id), "waiting");
  daemon.linked.add(studio);
  second.linked(studio);
  second.linked(nas);
  await eventually(() => stateOf(second, waiting.id) === "exited", "the waiting command runs after the restart");
  assert.deepEqual(daemon.ran.map((run) => run.command), ["hang", "later"]);

  // The link ends while a command runs: interrupted too, and not run again when it is back.
  const dropped = second.add({ publicKey: nas, command: "hang" });
  await eventually(() => stateOf(second, dropped.id) === "running", "it runs");
  daemon.drop(nas);
  await eventually(() => stateOf(second, dropped.id) === "interrupted", "the link ended");
  assert.match(second.list(dropped.id)[0]!.note!, /^The link to nas ended while it ran\./);
  daemon.linked.add(nas);
  second.linked(nas);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(daemon.ran.map((run) => run.command), ["hang", "later", "hang"]);
});

test("a command is bound to its device's key: removed or paired again as another device, it is cancelled, never sent", async (t) => {
  const { daemon, start } = setup(t);
  const old = daemon.device("studio");
  const queue = start();
  const queued = queue.add({ publicKey: old, command: "deploy" });
  // studio is removed, and another device paired under its name.
  daemon.pairs.delete(old);
  const other = daemon.device("studio");
  daemon.linked.add(other);
  queue.linked(other);
  assert.equal(stateOf(queue, queued.id), "waiting", "cns queue only reads: the daemon cancels it when it forgets the device");
  queue.changed();
  const entry = queue.list(queued.id)[0]!;
  assert.equal(entry.state, "cancelled");
  assert.equal(entry.note, "studio was removed here, or paired again as another device, since this was queued, so it was not sent.");
  assert.ok(daemon.said.includes(`Queued command ${queued.id} for studio: cancelled. ${entry.note}`), daemon.said.join("\n"));

  // Checked again last, once its shell is forked: a pairing that ends meanwhile, with nothing to
  // say so, still stops it. Only the log and the file are read, as cns queue could check again.
  const nas = daemon.device("nas");
  const unsent = queue.add({ publicKey: nas, command: "backup" });
  daemon.forking = (publicKey) => daemon.pairs.delete(publicKey);
  daemon.linked.add(nas);
  queue.linked(nas);
  await eventually(() => daemon.said.some((line) => line.startsWith(`Queued command ${unsent.id} for nas: cancelled.`)), "cancelled before it is sent");
  assert.equal(JSON.parse(queueFiles.read(unsent.id)!).state, "cancelled");
  assert.deepEqual(daemon.ran, []);
  daemon.forking = undefined;

  // Only a paired key, and no variables: a secret's value never reaches the disk.
  assert.throws(() => queue.add({ publicKey: generateIdentity().publicKey, command: "true" }), /has no pairing with that device/);
  assert.throws(() => queue.add({ publicKey: other, command: "true", env: { API_KEY: "sk-value" } }), /env/);

  // A device that does not let this one run commands refuses it, and it is not tried again. The
  // note says what to run there, and shows the device's text only as plain characters.
  daemon.refusal = "Permission denied: shell not granted to laptop.";
  const refused = queue.add({ publicKey: other, command: "true" });
  await eventually(() => stateOf(queue, refused.id) === "failed", "refused");
  assert.equal(queue.list(refused.id)[0]!.note, "Permission denied: shell not granted to laptop. To allow it, run on studio: cns peer grant laptop shell");
  daemon.refusal = "Refused\u202e\u001b[2J by studio";
  const garbled = queue.add({ publicKey: other, command: "true" });
  await eventually(() => stateOf(queue, garbled.id) === "failed", "refused");
  assert.equal(queue.list(garbled.id)[0]!.note, "Refused??[2J by studio");

  // A device that is only busy for now gets it later: when the link is back, or a little later.
  daemon.refusal = "Too many forked shells; release some first.";
  const busy = queue.add({ publicKey: other, command: "later" });
  await eventually(() => daemon.said.some((line) => line.startsWith(`Queued command ${busy.id} waits, as studio said: Too many forked shells`)), "it waits");
  assert.equal(stateOf(queue, busy.id), "waiting");
  // Asked again and still busy, it says so once: a device that stays busy does not fill the log.
  const asked = daemon.forks;
  for (let again = 1; again <= 2; again++) {
    queue.linked(other);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(daemon.forks, asked + again, "asked again");
  }
  assert.equal(daemon.said.filter((line) => line.startsWith(`Queued command ${busy.id} waits`)).length, 1, daemon.said.join("\n"));
  daemon.refusal = undefined;
  queue.linked(other);
  await eventually(() => stateOf(queue, busy.id) === "exited", "it runs once the device can take it");
});

test("what cns queue shows of a saved command is plain characters, and a file with a device name that cannot be one, or another command's ID, is not loaded", (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const saved = { id: "0123abcd", device: "studio", publicKey: studio, command: "true", queuedAt: Date.now(), state: "waiting" };
  queueFiles.create("0123abcd", JSON.stringify({ ...saved, device: "stu\u202edio" }));
  queueFiles.create("89abcdef", JSON.stringify(saved));
  const queue = start();
  assert.deepEqual(queue.list(), []);
  assert.ok(daemon.said.some((line) => line.startsWith("Queued command 0123abcd cannot be read, so it is left as it is:")), daemon.said.join("\n"));
  assert.ok(daemon.said.includes("Queued command 89abcdef cannot be read, so it is left as it is: it holds the command with the ID 0123abcd"), daemon.said.join("\n"));
  const shown = details({ ...saved, device: "stu\u202edio", state: "failed", endedAt: Date.now(), note: "no\u2066te\u0007" } as QueuedCommand);
  assert.match(shown, /^Device: {2}stu\?dio$/m);
  assert.match(shown, /^Note: {4}no\?te\?$/m);
});

test("the queue keeps the last 64 KiB of each stream, at most 100 waiting, and finished commands for a week, 100 at most", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  daemon.linked.add(studio);
  const queue = start();
  const big = queue.add({ publicKey: studio, command: "big" });
  await eventually(() => stateOf(queue, big.id) === "exited", "it runs");
  const entry = queue.list(big.id)[0]!;
  // 80002 bytes, of which the last 65536 are kept, less half a character.
  assert.equal(entry.stdout, `${"é".repeat(32767)}y`);
  assert.match(details(entry), /\n--- stdout \(only its last 64 KiB are kept\)\n/);
  assert.match(details(entry), /\n--- stderr: none\n$/);

  const nas = daemon.device("nas");
  for (let index = 0; index < MAX_QUEUED; index++) queue.add({ publicKey: nas, command: `job ${index}` });
  assert.throws(() => queue.add({ publicKey: nas, command: "one more" }), /^Error: 100 commands are queued already\. cns queue lists them; cns queue cancel ID cancels one\.$/);
  queue.stop();

  // Finished commands from 8 days ago go, and beyond the newest 100.
  const day = 24 * 60 * 60 * 1000;
  const finished = (id: string, endedAt: number) => queueFiles.create(id, JSON.stringify({ id, device: "nas", publicKey: nas, command: "true", queuedAt: endedAt, state: "exited", endedAt, exitCode: 0 }));
  finished("0000000a", Date.now() - 8 * day);
  for (let index = 0; index < 100; index++) finished(`1000${String(index).padStart(4, "0")}`, Date.now() - day + index);
  const restarted = start();
  const kept = restarted.list().filter((saved) => saved.state === "exited").map((saved) => saved.id);
  assert.equal(kept.length, 100);
  assert.ok(!kept.includes("0000000a") && !kept.includes("10000000") && kept.includes(big.id));
  assert.equal(queueFiles.exists("0000000a"), false);
});

test("--at takes HH:MM, the next one, or a date and time, local or with its zone, and refuses anything else", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const now = new Date(2026, 10, 28, 14, 2, 30);
    assert.equal(parseAt("18:30", now), new Date(2026, 10, 28, 18, 30).getTime());
    assert.equal(parseAt("09:00", now), new Date(2026, 10, 29, 9, 0).getTime(), "tomorrow's, as today's has passed");
    assert.equal(parseAt("14:02", now), new Date(2026, 10, 29, 14, 2).getTime());
    assert.equal(parseAt("14:02:45", now), new Date(2026, 10, 28, 14, 2, 45).getTime());
    assert.equal(parseAt("2026-12-24T18:30", now), new Date(2026, 11, 24, 18, 30).getTime());
    assert.equal(parseAt("2026-12-24 18:30:15", now), new Date(2026, 11, 24, 18, 30, 15).getTime());
    assert.equal(parseAt("2026-12-24T18:30Z", now), Date.UTC(2026, 11, 24, 18, 30));
    assert.equal(parseAt("2026-12-24T18:30+01:00", now), Date.UTC(2026, 11, 24, 17, 30));
    const forms = "--at takes HH:MM, the next time this device's clock shows it, or a date and time, such as --at 18:30 or --at 2026-11-29T18:30 (local time; add Z or +01:00 for another zone)";
    for (const text of ["6pm", "18.30", "1830", "8:30", "18:30:00:00", "tomorrow", "2026-12-24", "18:30Z", "2026/12/24 18:30", "", "18:30\n"]) {
      assert.throws(() => parseAt(text, now), { message: `${forms}. ${JSON.stringify(text.replace("\n", "?"))} is neither.` }, text);
    }
    for (const text of ["24:00", "18:60", "2026-02-30T10:00", "2026-13-01T10:00", "2026-12-24T18:30+24:00"]) {
      assert.throws(() => parseAt(text, now), { message: `${text} is not a date and time. ${forms}.` }, text);
    }
    assert.throws(() => parseAt("2026-11-28T09:00", now), { message: `2026-11-28T09:00 has passed: it is 2026-11-28 14:02 here. ${forms}.` });

    // When daylight saving time ends, 01:30 comes twice; when it starts, 02:30 never comes.
    const autumn = new Date(2026, 9, 30, 12, 0);
    assert.throws(() => parseAt("2026-11-01T01:30", autumn), { message: "2026-11-01T01:30 comes twice here, as the clocks go back: say which, --at 2026-11-01T01:30-04:00 for the first or --at 2026-11-01T01:30-05:00 for the second." });
    assert.equal(parseAt("2026-11-01T01:30-05:00", autumn), Date.UTC(2026, 10, 1, 6, 30));
    assert.throws(() => parseAt("2026-03-08T02:30", new Date(2026, 2, 1)), { message: "The clocks here skip 2026-03-08T02:30, so it never comes. Give another time, such as --at 2026-03-08T03:30." });
    // HH:MM is the next one: after the first 01:30 has gone, the second.
    assert.equal(parseAt("01:30", new Date(Date.UTC(2026, 10, 1, 5, 45))), Date.UTC(2026, 10, 1, 6, 30));
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});

test("a job queues one command for each device under one job ID, and each runs as a command queued alone does", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  daemon.linked.add(studio);
  const queue = start();
  const { job, queued } = queue.addJob({ publicKeys: [studio, nas], command: "make test", cwd: "/srv/app", timeoutMs: 5000 });
  assert.match(job, /^j[0-9a-f]{7}$/);
  assert.deepEqual(queued.map((entry) => [entry.device, entry.online]), [["studio", true], ["nas", false]]);
  for (const { id } of queued) assert.match(id, /^[0-9a-f]{8}$/);
  // Each is an ordinary entry, with its own file and its device's key, marked with the job.
  assert.deepEqual(queue.list().map((entry) => [entry.id, entry.job, entry.device, entry.publicKey]), [[queued[0]!.id, job, "studio", studio], [queued[1]!.id, job, "nas", nas]]);
  assert.ok(queueFiles.exists(queued[0]!.id) && queueFiles.exists(queued[1]!.id));
  assert.ok(daemon.said.includes(`Queued command ${queued[1]!.id} in job ${job} for nas, to run once it is online.`), daemon.said.join("\n"));

  // studio is online and runs its own at once; nas's waits for its link.
  await eventually(() => stateOf(queue, queued[0]!.id) === "exited", "studio runs it");
  assert.equal(stateOf(queue, queued[1]!.id), "waiting");
  assert.deepEqual(daemon.ran, [{ command: "make test", options: { cwd: "/srv/app", timeoutMs: 5000 } }]);
  // The job lists its commands by device, without their output.
  const listed = queue.list(job);
  assert.deepEqual(listed.map((entry) => [entry.device, entry.state]), [["nas", "waiting"], ["studio", "exited"]]);
  assert.equal("stdout" in listed[1]!, false);
  assert.equal(queue.list(queued[0]!.id)[0]!.stdout, "ran make test\n", "one entry still shows with its output");
  daemon.linked.add(nas);
  queue.linked(nas);
  await eventually(() => stateOf(queue, queued[1]!.id) === "exited", "nas runs it once online");
  assert.equal(daemon.ran.length, 2);
});

test("a key queues its command once: the same request again returns the first, another request under it is refused", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  const queue = start();
  const request = { publicKey: studio, command: "make test", cwd: "/srv/app", timeoutMs: 5000, key: "review:42" };
  const first = queue.add(request);
  assert.equal(first.existing, undefined);
  assert.equal(JSON.parse(queueFiles.read(first.id)!).key, "review:42");
  // Asked again, as after a lost answer, also with another --at: nothing new, and the first one's ID.
  assert.deepEqual(queue.add({ ...request, at: Date.now() + 60_000 }), { ...first, existing: true });
  assert.equal(queue.list().length, 1);
  // Anything else under the key is another command: refused, with the one that holds it.
  for (const other of [{ ...request, command: "make clean" }, { ...request, cwd: "/tmp" }, { ...request, timeoutMs: 1 }, { ...request, publicKey: nas }]) {
    assert.throws(() => queue.add(other), new RegExp(`^Error: The key review:42 names another queued command, ${first.id}, so nothing was queued\\. cns queue ${first.id} shows it; give this one a key of its own\\.$`));
  }
  assert.throws(() => queue.addJob({ publicKeys: [studio], command: "make test", cwd: "/srv/app", timeoutMs: 5000, key: "review:42" }), /names another queued command/);
  assert.throws(() => queue.add({ ...request, key: "no spaces" }), /A key is 1-128 letters/);
  assert.equal(queue.list().length, 1);

  // It holds after the command ran, and after a restart: a finished run is not run again.
  daemon.linked.add(studio);
  queue.linked(studio);
  await eventually(() => stateOf(queue, first.id) === "exited", "it runs");
  queue.stop();
  const restarted = start();
  assert.deepEqual(restarted.add(request), { ...first, online: true, existing: true });
  assert.equal(daemon.ran.length, 1);
  // Without a key, the same command queues again, as before keys.
  const { key: _key, ...plain } = request;
  assert.notEqual(restarted.add(plain).id, first.id);

  // A job under a key: the same devices in any order are the same job; other devices are not.
  const job = restarted.addJob({ publicKeys: [studio, nas], command: "uptime", key: "fleet-1" });
  const again = restarted.addJob({ publicKeys: [nas, studio], command: "uptime", key: "fleet-1" });
  assert.equal(again.job, job.job);
  assert.equal(again.existing, true);
  assert.deepEqual(again.queued.map((entry) => entry.id).sort(), job.queued.map((entry) => entry.id).sort());
  assert.throws(() => restarted.addJob({ publicKeys: [studio], command: "uptime", key: "fleet-1" }), new RegExp(`names another queued command, ${job.job},`));
  assert.throws(() => restarted.add({ publicKey: studio, command: "uptime", key: "fleet-1" }), /names another queued command/);
});

test("a job is all or nothing: a device not paired here, one named twice, or no room for every command queues none", (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  const queue = start();
  const { publicKey: stranger } = generateIdentity();
  assert.throws(() => queue.addJob({ publicKeys: [studio, stranger], command: "true" }),
    /^Error: This device's daemon has no pairing with one of those devices, or it was removed here, so nothing was queued\. cns peers lists the paired devices\.$/);
  assert.throws(() => queue.addJob({ publicKeys: [studio, studio], command: "true" }), /^Error: A device is named twice, so nothing was queued\. Name each device once\.$/);
  // A job takes no variables, as a single queued command takes none.
  assert.throws(() => queue.addJob({ publicKeys: [studio, nas], command: "true", env: { A: "b" } }), /Unrecognized key/);
  assert.deepEqual(queue.list(), []);
  assert.deepEqual(queueFiles.names(), []);

  for (let index = 0; index < MAX_QUEUED - 1; index++) queue.add({ publicKey: nas, command: `job ${index}` });
  assert.throws(() => queue.addJob({ publicKeys: [studio, nas], command: "one more" }),
    /^Error: 99 commands are queued already and at most 100 wait at once, so there is no room for one on each of these 2 devices, and nothing was queued\. cns queue lists them; cns queue cancel ID cancels one\.$/);
  assert.equal(queue.list().length, MAX_QUEUED - 1);
  assert.equal(queueFiles.names().length, MAX_QUEUED - 1);
  // There is room for one: a job of one device still goes in.
  assert.equal(queue.addJob({ publicKeys: [studio], command: "fits" }).queued.length, 1);
});

test("a job whose command cannot be saved for every device leaves none of them behind", (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  const queue = start();
  const create = queueFiles.create;
  let created = 0;
  queueFiles.create = (name, data) => { if (++created === 2) throw new Error("The disk is full."); create(name, data); };
  t.after(() => { queueFiles.create = create; });
  assert.throws(() => queue.addJob({ publicKeys: [studio, nas], command: "true" }),
    /^Error: The command could not be saved, so nothing was queued: The disk is full\. This device's daemon writes the queue in ~\/\.cns\/queue; once it can, run the command again\.$/);
  assert.deepEqual(queue.list(), []);
  assert.deepEqual(queueFiles.names(), []);
});

test("a command of a job that failed to queue and could not be removed stays listed, and can be cancelled", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  const queue = start();
  const { create, remove } = queueFiles;
  let created = 0;
  queueFiles.create = (name, data) => { if (++created === 2) throw new Error("The disk is full."); create(name, data); };
  queueFiles.remove = () => { throw new Error("EPERM: operation not permitted"); };
  t.after(() => { queueFiles.create = create; queueFiles.remove = remove; });
  let message = "";
  assert.throws(() => queue.addJob({ publicKeys: [studio, nas], command: "true" }), (error: Error) => { message = error.message; return true; });
  queueFiles.remove = remove;
  const job = /job (j[0-9a-f]{7})/.exec(message)?.[1];
  assert.ok(job, message);
  assert.equal(message, `The command could not be saved for every device (The disk is full.) and 1 command of job ${job} written before that could not be removed. They wait and run unless cancelled: cns queue ${job} lists them; cns queue cancel ${job} cancels them.`);
  assert.deepEqual(queue.list(job).map((entry) => [entry.device, entry.state]), [["studio", "waiting"]]);
  const [result] = await queue.cancelJob(job);
  assert.deepEqual([result!.cancelled, result!.entry.state], [true, "cancelled"]);
  // Nothing of it runs, also after a restart.
  daemon.linked.add(studio);
  start().linked(studio);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(daemon.ran, []);
});

test("cancelling a job cancels what waits, ends what runs on its device, and leaves what has ended alone", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  const pi = daemon.device("pi");
  daemon.linked.add(studio);
  daemon.linked.add(pi);
  const queue = start();
  const { job: quick } = queue.addJob({ publicKeys: [pi], command: "true" });
  await eventually(() => queue.list(quick)[0]!.state === "exited", "pi runs the first job");
  const { job, queued } = queue.addJob({ publicKeys: [studio, nas, pi], command: "hang" });
  const [onStudio, onNas, onPi] = queued.map((entry) => entry.id);
  await eventually(() => stateOf(queue, onStudio!) === "running" && stateOf(queue, onPi!) === "running", "it runs on studio and pi");
  // pi's ends on its own before the job is cancelled.
  daemon.drop(pi);
  await eventually(() => stateOf(queue, onPi!) === "interrupted", "pi's link drops");

  const results = await queue.cancelJob(job);
  assert.deepEqual(results.map(({ entry, cancelled }) => [entry.device, entry.id, entry.state, cancelled, entry.startedAt !== undefined]),
    [["nas", onNas, "cancelled", true, false], ["pi", onPi, "interrupted", false, true], ["studio", onStudio, "cancelled", true, true]]);
  assert.equal(queue.list(onNas)[0]!.note, "Cancelled with cns queue cancel before it ran.");
  assert.match(queue.list(onStudio)[0]!.note!, /ended it on the device/);
  assert.ok(results.every(({ entry }) => !("stdout" in entry)));
  // Nothing is left to cancel: each says so, and nothing changes.
  const again = await queue.cancelJob(job);
  assert.ok(again.every(({ cancelled, error }) => !cancelled && error === undefined));
  assert.deepEqual(queue.list(job).map((entry) => entry.state), ["cancelled", "interrupted", "cancelled"]);
  assert.deepEqual(cancelLines(results), [
    `nas: cancelled ${onNas}; it did not run.`,
    `pi: ${onPi} had ended already (interrupted), so it was left as it is.`,
    `studio: cancelled ${onStudio}, which was running: cns ended it on studio.`,
  ]);
});

test("an ID names one command or one job, never both, and a job's ID is refused where a command's is meant", async (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const queue = start();
  const { job, queued } = queue.addJob({ publicKeys: [studio], command: "true" });
  assert.equal(isJobId(job), true);
  assert.equal(isJobId(queued[0]!.id), false);
  for (const id of ["3f9a0c1d", "j3f9a0c1d", "J3f9a0c1", "jzzzzzzz", "j3f9a0c"]) assert.equal(isJobId(id), false, id);
  await assert.rejects(queue.cancel(job), /^Error: No queued command has the ID j[0-9a-f]{7}\. cns queue lists them\.$/);
  await assert.rejects(queue.cancelJob(queued[0]!.id), /^Error: No queued job has the ID [0-9a-f]{8}\. cns queue lists them\.$/);
  assert.throws(() => queue.list("j0000000"), /^Error: No queued job has the ID j0000000\. cns queue lists them\.$/);
});

test("queue files from before jobs load as commands queued alone, and a job's entries load with their job", (t) => {
  const { daemon, start } = setup(t);
  const studio = daemon.device("studio");
  const nas = daemon.device("nas");
  const saved = { device: "studio", publicKey: studio, command: "true", queuedAt: Date.now(), state: "waiting" };
  queueFiles.create("0123abcd", JSON.stringify({ id: "0123abcd", ...saved }));
  queueFiles.create("89abcdef", JSON.stringify({ id: "89abcdef", job: "j1234567", ...saved }));
  queueFiles.create("fedcba98", JSON.stringify({ id: "fedcba98", job: "j1234567", ...saved, device: "nas", publicKey: nas }));
  const queue = start();
  assert.deepEqual(queue.list().map((entry) => [entry.id, entry.job]).sort(), [["0123abcd", undefined], ["89abcdef", "j1234567"], ["fedcba98", "j1234567"]]);
  assert.deepEqual(queue.list("j1234567").map((entry) => entry.device), ["nas", "studio"]);
  // A job's ID that is not one is not loaded, as any other field that is not one.
  queueFiles.create("aaaabbbb", JSON.stringify({ id: "aaaabbbb", job: "3f9a0c1d", ...saved }));
  start();
  assert.ok(daemon.said.some((line) => line.startsWith("Queued command aaaabbbb cannot be read")), daemon.said.join("\n"));
});

/** The queue calls of a daemon from before jobs: one command for one device. */
class QueueBeforeJobs extends RpcTarget {
  queueAdd() { return { id: "0123abcd", device: "studio", online: false }; }
  queueList(id?: string) { if (id !== undefined) throw new Error(`No queued command has the ID ${id}. cns queue lists them.`); return []; }
  queueCancel(id: string) { throw new Error(`No queued command has the ID ${id}. cns queue lists them.`); }
}

/** A daemon that answers its control calls with `api`, its state at .cns/daemon.json in a new home, which the CLI is given. */
function olderDaemon(t: TestContext, api: RpcTarget): { home: string; state: string } {
  const home = mkdtempSync(path.join(os.tmpdir(), "cns-queue-old-"));
  makePrivateDirectory(path.join(home, ".cns"));
  const server = Bun.serve<{ transport?: BunWebSocketTransport<unknown> }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) { return server.upgrade(request, { data: {} }) ? undefined : new Response("upgrade", { status: 400 }); },
    websocket: {
      open(ws) { ws.data.transport = newBunWebSocketRpcSession(ws, api).transport as BunWebSocketTransport<unknown>; },
      message(ws, message) { ws.data.transport?.dispatchMessage(message); },
      close(ws, code, reason) { ws.data.transport?.dispatchClose(code, reason); },
    },
  });
  const state = path.join(home, ".cns", "daemon.json");
  writeFileSync(state, JSON.stringify({ version: 1, pid: process.pid, port: server.port, token: "a".repeat(64) }), { mode: 0o600 });
  t.after(() => { server.stop(true); rmSync(home, { recursive: true, force: true }); });
  return { home, state };
}

test("a daemon from before jobs is told to restart when given a job, and nothing is queued; one device still queues as before", async (t) => {
  const { dir } = setup(t);
  for (const name of ["studio", "nas"]) {
    savePairedPeer(name, { publicKey: generateIdentity().publicKey, addresses: ["ws://127.0.0.1:9"], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: ["shell"] } });
  }
  const { home, state } = olderDaemon(t, new QueueBeforeJobs());
  const cli = async (args: string[]) => {
    const child = launchCli(t, args, { env: { CNS_CONFIG_DIR: dir, HOME: home, USERPROFILE: home } });
    child.child.stdin.end();
    return { code: await child.exited, stdout: child.stdout, stderr: child.stderr };
  };
  const restart = "This device's daemon runs a cns from before cns run queued one command for several devices. Restart it on this cns with cns daemon restart, then run this again.\n";
  assert.deepEqual(await cli(["run", "studio,nas", "-n", "--when-online", "--", "true"]), { code: 1, stdout: "", stderr: restart });
  assert.deepEqual(await cli(["queue", "cancel", "j1234567", "--state", state]), { code: 1, stdout: "", stderr: restart });
  assert.deepEqual(await cli(["queue", "j1234567", "--state", state]), { code: 1, stdout: "", stderr: restart });
  const one = await cli(["run", "studio", "-n", "--when-online", "--", "true"]);
  assert.deepEqual([one.code, one.stdout], [0, "0123abcd\n"], one.stderr);
});

test("a job for more devices than the queue holds is refused before the daemon is asked", async () => {
  const fleet = Array.from({ length: MAX_QUEUED + 1 }, (_, index) => ({ name: `d${index}`, publicKey: generateIdentity().publicKey, addresses: [], outgoing: [] }));
  await assert.rejects(queueRun({ role: "run", expect: fleet[0]!, fleet, command: "true", stdin: false, queue: {} } as PeerConfig),
    /^Error: At most 100 commands wait at once, and this names 101 devices, so nothing was queued\. Name at most 100 devices, as in cns run studio,nas -n --when-online -- command\.$/);
});

test("a daemon from before the queue is told to restart", async (t) => {
  const { state } = olderDaemon(t, new (class extends RpcTarget {})());
  await assert.rejects(queueCancel("0123abcd", { state }), /^Error: This device's daemon runs a cns from before cns queue\. Restart it on this cns with cns daemon restart, then run this again\.$/);
});

test("cns queue JOB shows one line per device, with how each ended", () => {
  const entry = (device: string, fields: Partial<QueuedCommand>): QueuedCommand =>
    ({ id: "0123abcd", job: "j1234567", device, publicKey: "", command: "make\u0007 test", queuedAt: 0, state: "waiting", ...fields });
  const shown = jobTable("j1234567", [entry("nas", { state: "exited", exitCode: 2, startedAt: 0, endedAt: 1 }), entry("stu‮dio", {})], plain);
  assert.match(shown, /^j1234567: make\? test\nDEVICE +STATUS +ID +WHEN\nnas +exit 2 +0123abcd +ran .+\nstu\?dio +waiting +0123abcd +when online$/);
  assert.match(details(entry("studio", {})), /^Job: {5}j1234567, with the same command for other devices \(cns queue j1234567\)$/m);
});
