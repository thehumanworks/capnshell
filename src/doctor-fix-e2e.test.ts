import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { connectControl } from "./commands/daemon.js";
import { cliInvocation, cnsAs, testDevices, unusedPort } from "./test-support.js";
import { CNS_VERSION } from "./version.js";

/** The pid and version of the daemon whose state is at `state`. */
async function daemonAt(state: string): Promise<{ pid: number; version?: string }> {
  const control = await connectControl(state);
  try { const { pid, version } = await control.remote.status(); return { pid, version }; } finally { control.close(); }
}

/** One Bash command line that runs this cns with `args`. */
const shellCommand = (args: string[]) => {
  const { file, args: rest } = cliInvocation(args);
  return [file, ...rest].map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
};

test("cns doctor --fix, run from a paired device, restarts a daemon on an older cns; --dry-run only says so, and a second run finds nothing", { skip: process.platform === "win32", timeout: 90000 }, async (t) => {
  const devices = await testDevices(t, "cns-doctor-fix-");
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  await devices.up(studio, undefined, await cnsAs(devices.root, "0.9.0"));
  await devices.pair(studio, laptop);
  // Through the shell grant, as any command: the doctor runs under the daemon it restarts.
  const doctor = (args: string[]) => devices.cli(laptop, ["run", "studio", "--", shellCommand(["doctor", "--fix", ...args, "--state", studio.state])]);
  const before = await daemonAt(studio.state);
  assert.equal(before.version, "0.9.0");
  const restart = `restart the daemon, which runs cns 0.9.0, so that it runs this cns ${CNS_VERSION}, as cns daemon restart does (named sessions keep running)`;

  const dry = await doctor(["--dry-run"]);
  assert.equal(dry.code, 0, dry.output);
  assert.ok(dry.stdout.includes(`\ncns doctor --fix would ${restart}.\n`), dry.stdout);
  assert.deepEqual(await daemonAt(studio.state), before, "--dry-run changes nothing");

  // It returns first, then the restart's own process stops the daemon and starts this cns in its place.
  const fixed = await doctor([]);
  assert.equal(fixed.code, 0, fixed.output);
  assert.ok(fixed.stdout.includes(`\nFixing: ${restart}.\nRestarting the daemon in a moment.`), fixed.stdout);
  const deadline = Date.now() + 20000;
  for (;;) {
    try { if ((await daemonAt(studio.state)).version === CNS_VERSION) break; } catch { /* Between the two daemons. */ }
    if (Date.now() > deadline) throw new Error(`The daemon did not come back on this cns. The restart's log:\n${await readFile(path.join(studio.dir, "restart.log"), "utf8").catch(String)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const again = await doctor([]);
  assert.equal(again.code, 0, again.output);
  assert.ok(again.stdout.includes("\nNothing for cns doctor --fix to change here.\n"), again.stdout);
  assert.doesNotMatch(again.stdout, /The daemon runs/);
});

test("cns doctor --fix removes the state file a crashed daemon left, and only that; --dry-run leaves it, and a second run finds nothing", { skip: process.platform === "win32", timeout: 30000 }, async (t) => {
  const devices = await testDevices(t, "cns-doctor-stale-");
  const studio = await devices.device("studio");
  const doctor = (args: string[]) => devices.cli(studio, ["doctor", "--fix", ...args, "--state", studio.state]);
  // A process that has exited, and a port nothing answers on.
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  const port = Number(await unusedPort("127.0.0.1"));
  const record = (pid: number) => JSON.stringify({ version: 1, pid, port, token: "a".repeat(64) });
  await writeFile(studio.state, record(child.pid!), { mode: 0o600 });
  const removal = `the state file ${studio.state}, left by a daemon (pid ${child.pid}) that no longer runs`;

  const dry = await doctor(["--dry-run"]);
  // No daemon runs, which --fix leaves to cns up: the problem and its exit status stay.
  assert.equal(dry.code, 5, dry.output);
  assert.ok(dry.stdout.includes(`\ncns doctor --fix would remove ${removal}.\ncns doctor --fix leaves the rest to you: each Problem and Warning above names what to run.\n`), dry.stdout);
  assert.ok(await stat(studio.state), "--dry-run changes nothing");

  const fixed = await doctor([]);
  assert.equal(fixed.code, 5, fixed.output);
  assert.ok(fixed.stdout.includes(`\nFixing: remove ${removal}.\nRemoved it. cns up starts a daemon.\n`), fixed.stdout);
  await assert.rejects(() => stat(studio.state), { code: "ENOENT" });

  const again = await doctor([]);
  assert.ok(again.stdout.includes("\nNothing for cns doctor --fix to change here.\n"), again.stdout);

  // The state of a daemon whose process still runs is not stale, whether or not it answers.
  await writeFile(studio.state, record(process.pid), { mode: 0o600 });
  const running = await doctor([]);
  assert.ok(running.stdout.includes("\nNothing for cns doctor --fix to change here.\n"), running.stdout);
  assert.ok(await stat(studio.state));
});

test("cns doctor --fix checks the state file again before it removes it, and leaves another daemon's", { skip: process.platform === "win32", timeout: 30000 }, async (t) => {
  const devices = await testDevices(t, "cns-doctor-recheck-");
  const studio = await devices.device("studio");
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  // cns doctor dials the crashed daemon's port to see whether it answers, then once more to tell that it is stale. Right
  // after, another daemon starts and writes its state, which the fix must find there and leave alone.
  const started = JSON.stringify({ version: 1, pid: process.pid, port: 1, token: "b".repeat(64) });
  let dials = 0;
  const port = net.createServer((socket) => { void (++dials === 2 ? writeFile(studio.state, started, { mode: 0o600 }) : Promise.resolve()).then(() => socket.destroy()); });
  port.listen(0, "127.0.0.1");
  await once(port, "listening");
  t.after(() => new Promise<void>((resolve) => port.close(() => resolve())));
  await writeFile(studio.state, JSON.stringify({ version: 1, pid: child.pid!, port: (port.address() as net.AddressInfo).port, token: "a".repeat(64) }), { mode: 0o600 });
  const fixed = await devices.cli(studio, ["doctor", "--fix", "--state", studio.state]);
  assert.ok(fixed.stdout.includes(`\nFixing: remove the state file ${studio.state}, left by a daemon (pid ${child.pid}) that no longer runs.\nLeft it: it is no longer a stale daemon's.\n`), fixed.stdout);
  assert.equal(await readFile(studio.state, "utf8"), started);
});
