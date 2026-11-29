import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { makePrivateDirectory } from "./config.js";
import { generateIdentity } from "./identity.js";
import { parseAt } from "./options.js";
import { queueFiles } from "./peer-files.js";
import { details } from "./commands/queue-cli.js";
import { CommandQueue, lateBy, MAX_QUEUED, type QueuedCommand, type QueuedShell, type QueueHost } from "./queue.js";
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
