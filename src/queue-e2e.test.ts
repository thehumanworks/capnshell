import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { localDay, localTime } from "./options.js";
import { PERMISSIONS, savePairedPeer } from "./peers.js";
import { endHolders, launchCli, unusedPort } from "./test-support.js";

const posix = process.platform !== "win32";

/**
 * Devices with their own homes, paired by writing their records, each daemon's state at the
 * default path, where cns run --when-online and cns queue find it. Hooks stop the daemons.
 */
async function devices(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-queue-e2e-")));
  const running = new Set<{ env: Record<string, string>; state: string }>();
  const cli = async (device: { env: Record<string, string> }, args: string[], input = "") => {
    const child = launchCli(t, args, { env: device.env });
    child.child.stdin.end(input);
    return { code: await child.exited, stdout: child.stdout, stderr: child.stderr };
  };
  t.after(async () => {
    for (const device of running) { await cli(device, ["stop", "--state", device.state]); await endHolders(device.state); }
    await rm(root, { recursive: true, force: true });
  });
  const device = async (name: string) => {
    const dir = path.join(root, name);
    await mkdir(dir, { mode: 0o700 });
    const dev = { name, dir, env: { CNS_CONFIG_DIR: dir, HOME: dir, SHELL: "/bin/bash" }, state: path.join(dir, ".cns", "daemon.json"), port: await unusedPort("127.0.0.1"), publicKey: "" };
    dev.publicKey = JSON.parse((await cli(dev, ["identity", "--json"])).stdout).publicKey;
    return dev;
  };
  type Device = Awaited<ReturnType<typeof device>>;
  const pair = (a: Device, b: Device) => {
    for (const [here, there] of [[a, b], [b, a]] as const) {
      process.env.CNS_CONFIG_DIR = here.dir;
      try { savePairedPeer(there.name, { publicKey: there.publicKey, addresses: [`ws://127.0.0.1:${there.port}`], pairedAt: new Date().toISOString(), grants: { incoming: [...PERMISSIONS], outgoing: [...PERMISSIONS] } }); }
      finally { delete process.env.CNS_CONFIG_DIR; }
    }
  };
  const up = async (dev: Device) => {
    const result = await cli(dev, ["up", "--bind", "127.0.0.1", "--port", dev.port, "--state", dev.state]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    running.add(dev);
  };
  const stop = async (dev: Device) => {
    assert.equal((await cli(dev, ["stop", "--state", dev.state])).code, 0);
    running.delete(dev);
  };
  return { cli, device, pair, up, stop };
}

async function eventually(check: () => Promise<boolean>, label: string, ms = 30000) {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test("cns run --when-online and --at queue a command on the daemon, which runs it once the device is online, at most once", { skip: !posix, timeout: 180000 }, async (t) => {
  const { cli, device, pair, up, stop } = await devices(t);
  const laptop = await device("laptop");
  const studio = await device("studio");
  pair(laptop, studio);

  // Without a daemon here, nothing keeps the queue: the error says what to run.
  const none = await cli(laptop, ["queue"]);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /No daemon runs on this device\. This device's daemon keeps queued commands and runs them: start it with cns up, then run this again\./);
  await up(laptop);

  // studio is offline: the command is queued, and the CLI returns at once with its ID.
  const queued = await cli(laptop, ["run", "studio", "-n", "--when-online", "--", "printf queued; echo to-stderr >&2; exit 3"]);
  assert.equal(queued.code, 0, queued.stderr);
  const id = queued.stdout.trim();
  assert.match(id, /^[0-9a-f]{8}$/);
  assert.match(queued.stderr, new RegExp(`^cns: queued ${id}: it runs on studio once it is online\\. cns queue ${id} shows how it went; cns queue cancel ${id} cancels it\\.\\n$`));
  // Nothing secret goes to disk: neither --secret nor piped input goes with a queued command.
  const secret = await cli(laptop, ["run", "studio", "-n", "--when-online", "--secret", "API_KEY", "--", "true"]);
  assert.equal(secret.code, 1);
  assert.match(secret.stderr, /--secret does not go with --when-online or --at: a queued command is kept on this device's disk until it runs, and cns never writes a secret's value there\./);
  const piped = await cli(laptop, ["run", "studio", "--when-online", "--", "cat"], "input");
  assert.equal(piped.code, 1);
  assert.match(piped.stderr, /cns keeps nothing piped to it\. Pass -n to queue it without input/);
  const several = await cli(laptop, ["run", "--all", "-n", "--when-online", "--", "true"]);
  assert.equal(several.code, 1);
  assert.match(several.stderr, /--when-online and --at queue a command for one device: run it once for each, as in cns run studio -n --when-online -- command\./);
  const vague = await cli(laptop, ["run", "studio", "-n", "--at", "6pm", "--", "true"]);
  assert.equal(vague.code, 1);
  assert.match(vague.stderr, /--at takes HH:MM, the next time this device's clock shows it, or a date and time, such as --at 18:30 or --at \d{4}-\d\d-\d\dT18:30/);

  // One to cancel, and one that waits past a restart of this device's daemon.
  const later = new Date(Date.now() + 3_600_000);
  const cancelled = (await cli(laptop, ["run", "studio", "-n", "--at", `${localDay(later)}T${localTime(later)}`, "--", "touch never"])).stdout.trim();
  const cancel = await cli(laptop, ["queue", "cancel", cancelled]);
  assert.deepEqual([cancel.code, cancel.stdout], [0, `Cancelled ${cancelled}; it did not run.\n`], cancel.stderr);
  const listed = await cli(laptop, ["queue"]);
  assert.match(listed.stdout, new RegExp(`^ID +STATUS +DEVICE +WHEN +COMMAND\\n${id} +waiting +studio +when online +printf queued; echo to-stderr >&2; exit 3\\n${cancelled} +cancelled +studio +ended `));
  await stop(laptop);
  await up(laptop);
  assert.match((await cli(laptop, ["queue", id])).stdout, /^Status: {2}waiting$/m, "still waiting after the restart");

  // studio comes online: its link to laptop's daemon runs the command, with studio's grants.
  await up(studio);
  const shown = async () => (await cli(laptop, ["queue", id])).stdout;
  await eventually(async () => /^Status: {2}exit 3$/m.test(await shown()), "the command runs once studio is online");
  assert.match(await shown(), /\n--- stdout\nqueued\n--- stderr\nto-stderr\n$/);
  // studio saw an ordinary command from laptop.
  const audit = JSON.parse((await cli(studio, ["audit", "--json"])).stdout) as Array<{ peer: string; action: string; target: string; exitCode?: number }>;
  assert.ok(audit.some((entry) => entry.peer === "laptop" && entry.action === "run" && entry.target.startsWith("printf queued") && entry.exitCode === 3), JSON.stringify(audit));

  // --at, while studio is online: not before its time.
  const soon = new Date(Date.now() + 4000);
  const timed = (await cli(laptop, ["run", "studio", "-n", "--at", `${localDay(soon)}T${localTime(soon, true)}`, "--", "date +%s"])).stdout.trim();
  assert.match((await cli(laptop, ["queue", timed])).stdout, /^Status: {2}waiting$/m);
  await eventually(async () => /^Status: {2}exit 0$/m.test((await cli(laptop, ["queue", timed])).stdout), "it runs at its time", 20000);
  const ranAt = Number(/--- stdout\n(\d+)\n/.exec((await cli(laptop, ["queue", timed])).stdout)?.[1]);
  assert.ok(ranAt * 1000 >= Math.floor(soon.getTime() / 1000) * 1000, `ran at ${ranAt}, queued for ${soon.getTime()}`);

  // Cancelling a running command ends it on studio.
  const stopped = path.join(studio.dir, "not-reached");
  const long = (await cli(laptop, ["run", "studio", "-n", "--when-online", "--", `echo started; sleep 5; touch ${stopped}`])).stdout.trim();
  await eventually(async () => /^Status: {2}running$/m.test((await cli(laptop, ["queue", long])).stdout), "it runs");
  const ended = await cli(laptop, ["queue", "cancel", long]);
  assert.deepEqual([ended.code, ended.stdout], [0, `Cancelled ${long}, which was running: cns ended it on studio.\n`], ended.stderr);
  assert.match((await cli(laptop, ["queue", long])).stdout, /^Status: {2}cancelled\nQueued:.*\nRan:.*\nNote: {4}Cancelled with cns queue cancel while it ran, which ended it on the device\.\n--- stdout\nstarted\n/m);
  await new Promise((resolve) => setTimeout(resolve, 6000));
  assert.equal(existsSync(stopped), false, "the command was ended on studio");

  // This device's daemon stops while a command runs: it is interrupted, and never runs again.
  const marker = path.join(studio.dir, "runs");
  const interrupted = (await cli(laptop, ["run", "studio", "-n", "--when-online", "--", `echo run >> ${marker}; sleep 60`])).stdout.trim();
  await eventually(async () => existsSync(marker), "it starts on studio");
  await stop(laptop);
  await up(laptop);
  const after = (await cli(laptop, ["queue", interrupted])).stdout;
  assert.match(after, /^Status: {2}interrupted$/m);
  assert.match(after, /^Note: {4}The daemon here stopped while it ran\. A queued command runs at most once, so it was not run again\.$/m);
  // The link comes back, and a command queued after it runs; the interrupted one does not.
  const next = (await cli(laptop, ["run", "studio", "-n", "--when-online", "--", "true"])).stdout.trim();
  await eventually(async () => /^Status: {2}exit 0$/m.test((await cli(laptop, ["queue", next])).stdout), "the link is back");
  assert.equal(await readFile(marker, "utf8"), "run\n");

  // A device removed here gets nothing that was queued for it.
  await stop(studio);
  const orphan = (await cli(laptop, ["run", "studio", "-n", "--when-online", "--", "touch removed"])).stdout.trim();
  assert.equal((await cli(laptop, ["peer", "remove", "studio", "--state", laptop.state])).code, 0);
  const gone = (await cli(laptop, ["queue", orphan])).stdout;
  assert.match(gone, /^Status: {2}cancelled$/m);
  assert.match(gone, /^Note: {4}studio was removed here, or paired again as another device, since this was queued, so it was not sent\.$/m);
});
