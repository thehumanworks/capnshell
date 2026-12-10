import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { stopDaemon } from "./commands/daemon.js";
import { generateIdentity } from "./identity.js";
import { cliEnvironment, cliInvocation, testDevices } from "./test-support.js";

// Prints READY and its folder, then got:LINE for each line typed, until Ctrl-D.
const program = "printf 'READY %s\\n' \"$PWD\"; while IFS= read -r line; do printf 'got:%s\\n' \"$line\"; done";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const decoder = new TextDecoder();

/** Run cns on a pseudo-terminal, as a person at a terminal would (as shell-paired.test.ts does). */
function inTerminal(t: TestContext, args: string[], env: Record<string, string>) {
  const invocation = cliInvocation(args);
  let output = "";
  let notify = () => {};
  const child = Bun.spawn([invocation.file, ...invocation.args], {
    env: cliEnvironment(env) as Record<string, string>,
    terminal: { cols: 100, rows: 30, name: "xterm-256color", data: (_terminal, data) => { output += decoder.decode(data, { stream: true }); notify(); } },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const waitFor = (needle: string, from = 0) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Waiting for ${JSON.stringify(needle)} in ${JSON.stringify(output.slice(-600))}`)), 15000);
    notify = () => { if (output.indexOf(needle, from) >= 0) { clearTimeout(timer); resolve(); } };
    notify();
  });
  return { write: (text: string) => child.terminal!.write(text), get output() { return output; }, exited: child.exited, waitFor };
}

test("cns task saves a job, starts it on its device, lists it, joins it at a terminal, starts it again once it ended, and names a device that is offline", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-task-");
  const [laptop, studio] = await Promise.all(["laptop", "studio"].map((name) => devices.device(name, { SHELL: "/bin/bash" })));
  await devices.up(studio!);
  await devices.pair(studio!, laptop!);
  const cns = (...args: string[]) => devices.cli(laptop!, args);
  const ok = async (...args: string[]) => {
    const result = await cns(...args);
    assert.equal(result.code, 0, `cns ${args.join(" ")}:\n${result.output}`);
    return result;
  };
  const listed = async (code = 0) => {
    const result = await cns("task", "--json");
    assert.equal(result.code, code, result.output);
    return JSON.parse(result.stdout) as Array<{ name: string; state: string; status: string; reason?: string }>;
  };

  // Nothing saved: a line says how to save one.
  const none = await ok("task");
  assert.deepEqual([none.stdout, none.stderr], ["", "No jobs are saved. cns task add NAME DEVICE [--cwd DIR] -- COMMAND saves one.\n"]);

  // Saved in a private file beside the daemon's state; --state names another, as for other commands.
  const elsewhere = path.join(laptop!.dir, "other.json");
  await ok("task", "add", "other", "studio", "--state", elsewhere, "--", "true");
  assert.ok(existsSync(path.join(laptop!.dir, "other-tasks.json")));
  assert.deepEqual(JSON.parse((await ok("task", "list", "--json", "--state", elsewhere)).stdout).map((job: { name: string }) => job.name), ["other"]);
  assert.equal((await ok("task", "--json")).stdout, "[]\n");

  const added = await ok("task", "add", "watch", "studio", "--cwd", studio!.dir, "--", program);
  assert.equal(added.stderr, "cns: saved the job watch for studio. cns task watch starts it, or joins it when it runs.\n");
  // In the configuration folder, CNS_CONFIG_DIR here, beside the peers.
  assert.ok(existsSync(path.join(laptop!.config!, "daemon-tasks.json")));
  const twice = await cns("task", "add", "watch", "studio", "--", "true");
  assert.deepEqual([twice.code, twice.stderr.trim()], [1, "A job named watch is saved already, for studio. To change it: cns task rm watch, then cns task add again."]);
  assert.equal((await cns("task", "add", "build", "nas", "--", "make")).code, 1);
  assert.deepEqual((await listed()).map(({ name, state }) => [name, state]), [["watch", "not-started"]]);

  // Without a terminal: started, and cns says where and how to look at it.
  const started = await ok("task", "watch");
  assert.deepEqual([started.stdout, started.stderr], ["", "cns: started watch on studio. cns screen studio watch shows it; cns shell studio --attach watch joins it.\n"]);
  assert.match((await ok("screen", "studio", "watch", "--until", "READY")).stdout, new RegExp(`READY ${studio!.dir}`));
  assert.deepEqual((await listed()).map(({ state, status }) => [state, status]), [["running", "running"]]);
  const table = await ok("task");
  assert.match(table.stdout, /^NAME +DEVICE +STATUS +FOLDER +COMMAND\nwatch +studio +running +\S+ +printf 'READY %s\\n' "\$PWD"; while IFS= read -r line; do pri…\n$/);
  // Running already: left as it is.
  const again = await ok("task", "watch", "-d");
  assert.equal(again.stderr, "cns: watch already runs on studio. cns screen studio watch shows it; cns shell studio --attach watch joins it.\n");

  // At a terminal it joins the session as cns shell --attach does, and Ctrl-] detaches.
  const terminal = inTerminal(t, ["task", "watch"], laptop!.env);
  await terminal.waitFor("session watch. Ctrl-] detaches");
  terminal.write("hello\r");
  await terminal.waitFor("got:hello");
  terminal.write("\x1d");
  assert.equal(await terminal.exited, 0, terminal.output);
  assert.match(terminal.output, /detached from watch; it keeps running on studio/);
  assert.deepEqual((await listed()).map(({ state }) => state), ["running"]);

  // Its program ends: the session keeps its final screen, and cns task starts the job again.
  await ok("keys", "studio", "watch", "C-d");
  for (let tries = 0; (await listed())[0]!.state !== "ended"; tries++) {
    if (tries > 50) assert.fail("watch did not end");
    await pause(100);
  }
  assert.equal((await listed())[0]!.status, "exited 0");
  const restarted = await ok("task", "watch");
  assert.equal(restarted.stderr, "cns: started watch again on studio, as its program had ended (exited 0). cns screen studio watch shows it; cns shell studio --attach watch joins it.\n");
  const screen = (await ok("screen", "studio", "watch", "--until", "READY")).stdout;
  assert.doesNotMatch(screen, /got:hello/);
  assert.deepEqual((await listed()).map(({ state }) => state), ["running"]);

  // An ended session of the job's name that ran another command is not the job's: it is left as it is.
  await ok("shell", "studio", "--name", "other", "--", "true");
  await ok("task", "add", "other", "studio", "--", "sleep 600");
  for (let tries = 0; (await listed()).find((job) => job.name === "other")!.state !== "ended"; tries++) {
    if (tries > 50) assert.fail("other did not end");
    await pause(100);
  }
  const foreign = await cns("task", "other");
  assert.deepEqual([foreign.code, foreign.stderr], [1, "The session other on studio has ended, but it ran \"true\", not this job, so it was left as it is. cns screen studio other shows it, and cns kill studio other ends it; then cns task other starts the job.\n"], foreign.output);
  assert.equal(JSON.parse((await ok("sessions", "studio", "--json")).stdout).find((session: { name: string }) => session.name === "other").running, false);
  await ok("kill", "studio", "other");
  await ok("task", "rm", "other");

  // A job removed is forgotten; its session keeps running, and cns says how to end it.
  await ok("task", "add", "spare", "studio", "--", "sleep 600");
  const removed = await ok("task", "rm", "watch");
  assert.equal(removed.stderr, "cns: removed the saved job watch. A session watch that runs on studio keeps running: cns kill studio watch ends it.\n");
  assert.match((await ok("sessions", "studio")).stdout, /watch/);

  // A device that does not let this one start sessions refuses, and the hint says which grant to give there.
  const phone = await devices.device("phone", { SHELL: "/bin/bash" });
  await devices.up(phone);
  await devices.pair(phone, laptop!, { hostGrants: "sessions:list" });
  await ok("task", "add", "agent", "phone", "--", "true");
  const refused = await cns("task", "agent");
  assert.deepEqual([refused.code, refused.stdout], [4, ""], refused.output);
  assert.match(refused.stderr, /^Permission denied: sessions:create not granted to laptop\. To allow it, run on phone: cns peer grant laptop sessions:create\n$/);
  assert.deepEqual((await listed()).map(({ name, state }) => [name, state]), [["spare", "not-started"], ["agent", "not-started"]]);
  await ok("task", "rm", "agent");

  // A job saved for another key than the one its device's name has now does not start there, and is shown as unknown.
  const file = path.join(laptop!.config!, "daemon-tasks.json");
  const saved = await readFile(file, "utf8");
  const other = JSON.parse(saved);
  other.jobs[0].publicKey = generateIdentity().publicKey;
  await writeFile(file, JSON.stringify(other), { mode: 0o600 });
  const changed = await cns("task", "spare", "-d");
  assert.deepEqual([changed.code, changed.stderr], [1, "The job spare was saved for the device paired as studio then, and studio is now another device, with another key, so the job does not start there. If that is the device you mean, save the job again: cns task rm spare, then cns task add spare studio -- COMMAND.\n"], changed.output);
  const changedList = await cns("task");
  assert.equal(changedList.code, 1, changedList.output);
  assert.match(changedList.stdout, /\nspare +studio +unknown +/);
  assert.match(changedList.stderr, /^cns: The job spare was saved for the device paired as studio then/);
  await writeFile(file, saved, { mode: 0o600 });

  // An offline device holds up nothing: it is named with the reason on stderr, its jobs show as unknown, exit 1.
  await stopDaemon(studio!.state);
  const offline = await cns("task");
  assert.equal(offline.code, 1, offline.output);
  assert.match(offline.stdout, /\nspare +studio +unknown +- +sleep 600\n$/);
  assert.match(offline.stderr, /^cns: studio: unreachable: .+; its jobs are shown as unknown\.\n$/);
  const unknown = await listed(1);
  assert.deepEqual(unknown.map(({ name, state }) => [name, state]), [["spare", "unknown"]]);
  assert.ok(unknown[0]!.reason);
  const unreachable = await cns("task", "spare", "--no-wake");
  assert.equal(unreachable.code, 1, unreachable.output);
  assert.match(unreachable.stderr, /^Cannot connect to studio: /);
});
