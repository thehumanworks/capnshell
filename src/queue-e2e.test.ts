import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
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
  /** Pair two devices, each saving the other at its listening port, or at `address(there)` if given. */
  const pair = (a: Device, b: Device, address = (there: Device) => `ws://127.0.0.1:${there.port}`) => {
    for (const [here, there] of [[a, b], [b, a]] as const) {
      process.env.CNS_CONFIG_DIR = here.dir;
      try { savePairedPeer(there.name, { publicKey: there.publicKey, addresses: [address(there)], pairedAt: new Date().toISOString(), grants: { incoming: [...PERMISSIONS], outgoing: [...PERMISSIONS] } }); }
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

/** What a device's daemons wrote to their logs, beside the state file. */
async function daemonLog(device: { state: string }): Promise<string> {
  const dir = path.dirname(device.state);
  const logs = (await readdir(dir)).filter((name) => name.startsWith(`${path.basename(device.state)}.`) && name.endsWith(".log"));
  return (await Promise.all(logs.map((name) => readFile(path.join(dir, name), "utf8")))).join("");
}

const listening = (port: number) => new Promise<boolean>((resolve) => {
  const probe = net.connect(port, "127.0.0.1");
  probe.once("connect", () => { probe.destroy(); resolve(true); });
  probe.once("error", () => resolve(false));
});

/**
 * A loopback port that holds each connection until `port` listens, then `delayMs` more, then joins
 * the two. With `handshakeMs`, what the dialer sends after its WebSocket upgrade request is held
 * that long too, so that its link opens late, as a slow network's would.
 */
async function lateProxy(t: TestContext, port: number, delayMs: number, handshakeMs = 0): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.pause();
    socket.on("error", () => {});
    void (async () => {
      while (!socket.destroyed && !(await listening(port))) await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (socket.destroyed) return;
      const upstream = net.connect(port, "127.0.0.1");
      sockets.add(upstream);
      upstream.on("error", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      upstream.on("close", () => socket.destroy());
      upstream.pipe(socket);
      if (!handshakeMs) { socket.pipe(upstream); return; }
      socket.once("data", (request) => {
        upstream.write(request);
        socket.pause();
        setTimeout(() => { if (!socket.destroyed) socket.pipe(upstream); }, handshakeMs);
      });
      socket.resume();
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return (server.address() as net.AddressInfo).port;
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
  // Nor for several devices at once.
  const several = await cli(laptop, ["run", "--all", "-n", "--when-online", "--env", "A=b", "--", "true"]);
  assert.equal(several.code, 1);
  assert.match(several.stderr, /--env does not go with --when-online or --at: a queued command is kept on this device's disk until it runs/);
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
  await eventually(async () => /^Status: {2}exit 3$/m.test(await shown()), "the command runs once studio is online", 60000);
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
  await eventually(async () => /^Status: {2}exit 0$/m.test((await cli(laptop, ["queue", next])).stdout), "the link is back", 60000);
  assert.equal(await readFile(marker, "utf8"), "run\n");

  // A device removed here gets nothing that was queued for it.
  await stop(studio);
  const orphan = (await cli(laptop, ["run", "studio", "-n", "--when-online", "--", "touch removed"])).stdout.trim();
  assert.equal((await cli(laptop, ["peer", "remove", "studio", "--state", laptop.state])).code, 0);
  const gone = (await cli(laptop, ["queue", orphan])).stdout;
  assert.match(gone, /^Status: {2}cancelled$/m);
  assert.match(gone, /^Note: {4}studio was removed here, or paired again as another device, since this was queued, so it was not sent\.$/m);
});

test("cns run DEVICE,DEVICE --when-online queues one job: each device runs the command over its own link, one now and one once it is online", { skip: !posix, timeout: 180000 }, async (t) => {
  const { cli, device, pair, up, stop } = await devices(t);
  const laptop = await device("laptop");
  const studio = await device("studio");
  const nas = await device("nas");
  pair(laptop, studio);
  pair(laptop, nas);
  await up(laptop);
  await up(studio);

  // All or nothing: a device that is not paired queues nothing anywhere, and piped input goes with none.
  const stranger = await cli(laptop, ["run", "studio,pi", "-n", "--when-online", "--", "true"]);
  assert.deepEqual([stranger.code, stranger.stdout], [1, ""]);
  assert.match(stranger.stderr, /No paired device is saved as pi\. Pair with it first: cns pair\./);
  const piped = await cli(laptop, ["run", "studio,nas", "--when-online", "--", "cat"], "input");
  assert.equal(piped.code, 1);
  assert.match(piped.stderr, /cns keeps nothing piped to it\. Pass -n to queue it without input/);
  assert.match((await cli(laptop, ["queue"])).stderr, /^Nothing is queued\./);

  // nas is offline: the job is queued for both, and its ID alone is printed on stdout.
  const queued = await cli(laptop, ["run", "studio,nas", "-n", "--when-online", "--", 'echo "ran on ${HOME##*/}"']);
  assert.equal(queued.code, 0, queued.stderr);
  const job = queued.stdout.trim();
  assert.match(job, /^j[0-9a-f]{7}$/);
  assert.match(queued.stderr, new RegExp(`^cns: queued job ${job}, one command for each of 2 devices:\\ncns: {3}[0-9a-f]{8} runs on studio (now, over this device's link to it|once it is online)\\.\\ncns: {3}[0-9a-f]{8} runs on nas once it is online\\.\\ncns: cns queue ${job} shows how each went; cns queue cancel ${job} cancels those that have not ended\\.\\n$`));
  const shown = async () => (await cli(laptop, ["queue", job])).stdout;
  await eventually(async () => /^studio +exit 0 /m.test(await shown()), "studio runs it", 60000);
  assert.match(await shown(), new RegExp(`^${job}: echo "ran on \\$\\{HOME##\\*/\\}"\\nDEVICE +STATUS +ID +WHEN\\nnas +waiting +[0-9a-f]{8} +when online\\nstudio +exit 0 +[0-9a-f]{8} +ran `));
  // cns queue shows which commands are the job's; cns queue ID still shows one, with its output.
  const listed = (await cli(laptop, ["queue"])).stdout;
  assert.match(listed, new RegExp(`^ID +JOB +STATUS +DEVICE +WHEN +COMMAND\\n[0-9a-f]{8} +${job} +(exit 0|waiting) +(studio|nas) .+\\n[0-9a-f]{8} +${job} +(exit 0|waiting) +(studio|nas) .+\\n$`));
  const onStudio = /^studio +exit 0 +([0-9a-f]{8})/m.exec(await shown())![1]!;
  assert.match((await cli(laptop, ["queue", onStudio])).stdout, new RegExp(`^Job: {5}${job}, with the same command for other devices \\(cns queue ${job}\\)\\nDevice: {2}studio\\n[\\s\\S]*\\n--- stdout\\nran on studio\\n`, "m"));

  // nas comes online and runs its own, over its own link, with what it grants then.
  await up(nas);
  await eventually(async () => /^nas +exit 0 /m.test(await shown()), "nas runs it once online", 60000);
  const onNas = /^nas +exit 0 +([0-9a-f]{8})/m.exec(await shown())![1]!;
  assert.match((await cli(laptop, ["queue", onNas])).stdout, /\n--- stdout\nran on nas\n/);
  const audit = JSON.parse((await cli(nas, ["audit", "--json"])).stdout) as Array<{ peer: string; action: string; target: string }>;
  assert.ok(audit.some((entry) => entry.peer === "laptop" && entry.action === "run" && entry.target.startsWith("echo")), JSON.stringify(audit));

  // Cancelling a job ends what runs on its device and cancels what waits.
  await stop(nas);
  const stopped = path.join(studio.dir, "not-reached");
  const long = (await cli(laptop, ["run", "studio,nas", "-n", "--when-online", "--", `echo started; sleep 5; touch ${stopped}`])).stdout.trim();
  await eventually(async () => /^studio +running /m.test((await cli(laptop, ["queue", long])).stdout), "it runs on studio");
  const cancel = await cli(laptop, ["queue", "cancel", long]);
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.match(cancel.stdout, /^nas: cancelled [0-9a-f]{8}; it did not run\.\nstudio: cancelled [0-9a-f]{8}, which was running: cns ended it on studio\.\n$/);
  await new Promise((resolve) => setTimeout(resolve, 6000));
  assert.equal(existsSync(stopped), false, "the command was ended on studio");
  // Nothing is left to cancel: each is left as it is, and cns says so.
  const again = await cli(laptop, ["queue", "cancel", long]);
  assert.equal(again.code, 1);
  assert.match(again.stdout, /^nas: [0-9a-f]{8} had ended already \(cancelled\), so it was left as it is\.\nstudio: [0-9a-f]{8} had ended already \(cancelled\), so it was left as it is\.\n$/);
  assert.equal(again.stderr, `Nothing was left to cancel in job ${long}: each of its commands had ended. cns queue ${long} shows how each ended.\n`);
});

/**
 * laptop queues a command for studio, which then comes up. laptop has the smaller key, so it keeps
 * the link it dials when both dial at once. Its dial goes through lateProxy, which opens it after
 * studio's: laptop takes studio's link first, then replaces it with its own, which would end a
 * command started on the first.
 */
async function dialRace(t: TestContext, delayMs: number, handshakeMs: number) {
  const { cli, device, pair, up } = await devices(t);
  const one = await device("one");
  const two = await device("two");
  const [laptop, studio] = one.publicKey < two.publicKey ? [one, two] : [two, one];
  const proxy = await lateProxy(t, Number(studio.port), delayMs, handshakeMs);
  pair(laptop, studio, (there) => `ws://127.0.0.1:${there === studio ? proxy : there.port}`);
  await up(laptop);
  const id = (await cli(laptop, ["run", studio.name, "-n", "--when-online", "--", "sleep 3; echo done"])).stdout.trim();
  await up(studio);
  const shown = async () => (await cli(laptop, ["queue", id])).stdout;
  await eventually(async () => !/^Status: {2}(waiting|running)$/m.test(await shown()), "it ends", 60000);
  assert.match(await shown(), /^Status: {2}exit 0$/m);
  assert.match(await shown(), /\n--- stdout\ndone\n/);
  assert.match(await daemonLog(laptop), new RegExp(`^Disconnected from ${studio.name} \\(paired\\)`, "m"), "both dialed at once, and the first link was replaced");
}

test("a queued command waits for its link to settle, so the two daemons dialing at once do not end it", { skip: !posix, timeout: 120000 }, (t) => dialRace(t, 1000, 0));

// The dial began before studio came up and takes 7 seconds to authenticate, as on a slow network.
test("a queued command waits for this daemon's own dial that opens late, after the device came up", { skip: !posix, timeout: 120000 }, (t) => dialRace(t, 0, 7000));
