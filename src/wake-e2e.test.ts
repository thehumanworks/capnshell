import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { connectControl } from "./commands/daemon.js";
import { savePairedPeer, type LanCard, type Permission } from "./peers.js";
import { launchCli, testDevices, unusedPort, type TestDevice } from "./test-support.js";

const posix = process.platform !== "win32";

/** The links a daemon holds to `name` that have answered: whether each is a daemon's standing link. */
async function linksTo(device: TestDevice, name: string): Promise<boolean[]> {
  const control = await connectControl(device.state);
  try { return (await control.controller.peers()).filter((peer) => peer.peer?.name === name).map((peer) => peer.peer!.daemon); }
  finally { control.close(); }
}

async function until(check: () => boolean | Promise<boolean>, label: string, ms = 40_000) {
  const deadline = Date.now() + ms;
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * laptop, nas and studio, which sleeps: laptop knows, from its records, that studio's card and nas's
 * are on one network, and nas and studio let laptop run commands and use their files. nas's `cns` is
 * a stand-in that notes the cns wake --mac it was asked to run (`woke`); the test then starts studio's
 * daemon, as the packet would. laptop's dials to studio go through a proxy that lets them through
 * only once `letThrough()` is called, and that `cutAfter(bytes)` makes drop the links it carries
 * once that many bytes crossed, refusing new ones for two seconds.
 */
async function sleepingStudio(t: test.TestContext, prefix: string) {
  // Each device keeps its configuration in ~/.cns, which the files grant does not reach, and its files beside it.
  const devices = await testDevices(t, prefix, { config: ".cns" });
  const bin = path.join(devices.root, "nas-bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "cns"), "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$HOME/woke\"\n");
  await chmod(path.join(bin, "cns"), 0o755);
  const off = { CNS_RELAY: "off" };
  const laptop = await devices.device("laptop", off);
  // Where cns run looks for a daemon to lend it a link.
  laptop.state = path.join(laptop.dir, ".cns", "daemon.json");
  const nas = await devices.device("nas", { ...off, PATH: `${bin}:${process.env.PATH}` });
  const studio = await devices.device("studio", off);
  const keys = new Map<TestDevice, string>();
  for (const one of [laptop, nas, studio]) keys.set(one, JSON.parse((await devices.cli(one, ["identity", "--json"])).stdout).publicKey);
  const ports = { nas: await devices.up(nas), studio: await unusedPort("127.0.0.1"), laptop: await unusedPort("127.0.0.1") };
  let through = false;
  const cutting = { after: Infinity, crossed: 0 };
  const carried = new Set<net.Socket>();
  const proxy = net.createServer((socket) => {
    socket.on("error", () => {});
    if (!through) { socket.destroy(); return; }
    const upstream = net.connect(Number(ports.studio), "127.0.0.1");
    upstream.on("error", () => socket.destroy());
    carried.add(socket).add(upstream);
    const count = (chunk: Buffer) => {
      if ((cutting.crossed += chunk.length) <= cutting.after) return;
      cutting.after = Infinity;
      through = false;
      for (const one of carried) one.destroy();
      carried.clear();
      setTimeout(() => { through = true; }, 2000);
    };
    socket.on("data", count);
    upstream.on("data", count);
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const one of carried) one.destroy(); proxy.close(); });
  const save = (on: TestDevice, other: TestDevice, record: { addresses?: string[]; incoming?: Permission[]; outgoing?: Permission[]; lan?: LanCard[] }) => {
    process.env.CNS_CONFIG_DIR = on.config;
    try {
      savePairedPeer(other.name, {
        publicKey: keys.get(other)!, addresses: record.addresses ?? [], pairedAt: new Date().toISOString(),
        grants: { incoming: record.incoming ?? [], outgoing: record.outgoing ?? [] }, ...record.lan ? { lan: record.lan } : {},
      });
    } finally { delete process.env.CNS_CONFIG_DIR; }
  };
  // A network no test machine is on, so that laptop never sends a packet itself.
  save(laptop, nas, { addresses: [`ws://127.0.0.1:${ports.nas}`], outgoing: ["shell", "files"], lan: [{ mac: "00:11:32:aa:bb:cc", cidr: "198.18.77.10/24" }] });
  save(laptop, studio, { addresses: [`ws://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`], outgoing: ["shell", "files"], lan: [{ mac: "3c:22:fb:12:34:56", cidr: "198.18.77.23/24" }] });
  save(nas, laptop, { incoming: ["shell", "files"] });
  save(studio, laptop, { addresses: [`ws://127.0.0.1:${ports.laptop}`], incoming: ["shell", "files"] });
  return {
    devices, laptop, nas, studio, ports, woke: path.join(nas.dir, "woke"),
    letThrough: () => { through = true; },
    cutAfter: (bytes: number) => { cutting.crossed = 0; cutting.after = bytes; },
  };
}

/**
 * cns run to a device that sleeps. Once it wakes, laptop's daemon starts too, and studio's links to it
 * at once. The command's own dials reach studio only once that link is up, so a command that borrowed
 * the daemon's link after the wake would be seen to.
 */
test("cns run wakes a device that does not answer through a paired device on its network, then runs the command over a link of its own; --no-wake does not", { skip: !posix, timeout: 120_000 }, async (t) => {
  const { devices, laptop, studio, ports, woke, letThrough } = await sleepingStudio(t, "cns-wake-e2e-");
  const skipped = await devices.cli(laptop, ["run", "studio", "--no-wake", "--", "echo hi"]);
  assert.equal(skipped.code, 1, skipped.output);
  assert.equal(skipped.stdout, "");
  assert.match(skipped.stderr, /^Cannot connect to studio: /);
  assert.doesNotMatch(skipped.stderr, /waking/);
  assert.equal(existsSync(woke), false);

  const ran = launchCli(t, ["run", "studio", "--", "echo started; sleep 2; echo hi"], { env: laptop.env });
  ran.child.stdin.end();
  await until(() => existsSync(woke) || ran.closed, "nas is asked to send the packet");
  assert.equal(await readFile(woke, "utf8"), "wake --mac 3c:22:fb:12:34:56 --address 198.18.77.23\n");
  // studio wakes; laptop's daemon starts and studio's links to it, which a command could borrow.
  await devices.up(studio, ports.studio);
  await devices.up(laptop, ports.laptop);
  await until(async () => (await linksTo(laptop, "studio")).includes(true), "studio's daemon links to laptop's");
  letThrough();
  await until(() => ran.stdout.includes("started") || ran.closed, "the command starts on studio");
  // studio runs it over laptop's own connection, which the daemons' link rules never replace.
  assert.ok((await linksTo(studio, "laptop")).includes(false), "the command used laptop's daemon's link");
  assert.equal(await ran.exited, 0, ran.output);
  // The command's output alone on stdout, as a script reads it.
  assert.equal(ran.stdout, "started\nhi\n");
  const lines = ran.stderr.trimEnd().split("\n");
  assert.equal(lines[0], "cns: studio is not answering; waking it through nas and waiting up to 30 s (--no-wake skips this)");
  assert.match(lines[1] ?? "", /^cns: studio is awake: it answered \d+ s after the wake packet$/);
  assert.equal(lines.length, 2, ran.stderr);
});

test("cns cp from a device that answers to one that does not wakes the one that does not: the first link does not use up the wake", { skip: !posix, timeout: 120_000 }, async (t) => {
  const { devices, laptop, nas, studio, ports, woke, letThrough } = await sleepingStudio(t, "cns-wake-cp-e2e-");
  const from = path.join(nas.dir, "notes.txt");
  const to = path.join(studio.dir, "notes.txt");
  await writeFile(from, "from nas\n");
  const copying = launchCli(t, ["cp", `nas:${from}`, `studio:${to}`], { env: laptop.env });
  copying.child.stdin.end();
  await until(() => existsSync(woke) || copying.closed, "nas is asked to send the packet");
  assert.equal(await readFile(woke, "utf8"), "wake --mac 3c:22:fb:12:34:56 --address 198.18.77.23\n");
  await devices.up(studio, ports.studio);
  letThrough();
  assert.equal(await copying.exited, 0, copying.output);
  assert.equal(await readFile(to, "utf8"), "from nas\n");
  assert.equal(copying.stdout, "");
  const lines = copying.stderr.trimEnd().split("\n");
  assert.equal(lines[0], "cns: studio is not answering; waking it through nas and waiting up to 30 s (--no-wake skips this)");
  assert.match(lines[1] ?? "", /^cns: studio is awake: it answered \d+ s after the wake packet$/);
});

test("cns forward wakes a device that does not answer through a paired device on its network, and carries connections once it answers", { skip: !posix, timeout: 120_000 }, async (t) => {
  const { devices, laptop, studio, ports, woke, letThrough } = await sleepingStudio(t, "cns-wake-forward-e2e-");
  // The port on studio: here, as all test devices are, it echoes what it reads.
  const echo = net.createServer((socket) => { socket.on("error", () => {}); socket.pipe(socket); });
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  t.after(() => { echo.close(); });
  const port = (echo.address() as net.AddressInfo).port;
  const local = await unusedPort("127.0.0.1");
  const forwarding = launchCli(t, ["forward", "studio", String(port), "--local", local], { env: laptop.env });
  forwarding.child.stdin.end();
  await until(() => existsSync(woke) || forwarding.closed, "nas is asked to send the packet");
  assert.equal(await readFile(woke, "utf8"), "wake --mac 3c:22:fb:12:34:56 --address 198.18.77.23\n");
  await devices.up(studio, ports.studio);
  letThrough();
  await until(() => forwarding.stderr.includes("forwarding 127.0.0.1:") || forwarding.closed, "the forward reaches studio");
  const answer = await new Promise<string>((resolve, reject) => {
    let got = "";
    const socket = net.connect(Number(local), "127.0.0.1", () => socket.end("ping"));
    socket.on("data", (chunk) => { got += chunk; });
    socket.on("end", () => resolve(got));
    socket.on("error", reject);
  });
  assert.equal(answer, "ping");
  forwarding.child.kill("SIGINT");
  assert.equal(await forwarding.exited, 130, forwarding.output);
  const lines = forwarding.stderr.trimEnd().split("\n");
  assert.equal(lines[0], "cns: studio is not answering; waking it through nas and waiting up to 30 s (--no-wake skips this)");
  assert.match(lines[1] ?? "", /^cns: studio is awake: it answered \d+ s after the wake packet$/);
  assert.equal(lines[2], `cns: forwarding 127.0.0.1:${local} to localhost:${port} on studio, via a direct link (Ctrl-C stops)`);
});

test("cns proxy never wakes a device that does not answer, nor cns forward with --no-wake: each fails as before", { skip: !posix, timeout: 120_000 }, async (t) => {
  const { devices, laptop, woke } = await sleepingStudio(t, "cns-wake-none-e2e-");
  for (const args of [["forward", "studio", "5432", "--local", await unusedPort("127.0.0.1"), "--no-wake"], ["proxy", "studio", "--local", await unusedPort("127.0.0.1")]]) {
    const failed = await devices.cli(laptop, args);
    assert.equal(failed.code, 1, failed.output);
    assert.match(failed.stderr, /Cannot connect to studio: /, args[0]);
    assert.doesNotMatch(failed.stderr, /waking/, args[0]);
    assert.equal(existsSync(woke), false, args[0]);
  }
});

test("cns cp whose link drops reaches the device again without waking it: only a command's first link to a device may", { skip: !posix, timeout: 120_000 }, async (t) => {
  const { devices, laptop, studio, ports, woke, letThrough, cutAfter } = await sleepingStudio(t, "cns-wake-cp-drop-e2e-");
  // studio is awake from the start, and its link drops a third of the way, refusing laptop for two seconds.
  await devices.up(studio, ports.studio);
  letThrough();
  const big = randomBytes(24 * 1024 * 1024 + 99);
  const from = path.join(studio.dir, "big.bin");
  const to = path.join(laptop.dir, "big.bin");
  await writeFile(from, big);
  cutAfter(8 * 1024 * 1024);
  const copied = await devices.cli(laptop, ["cp", `studio:${from}`, to]);
  assert.equal(copied.code, 0, copied.output);
  assert.ok(big.equals(await readFile(to)), "the copy is the source, byte for byte");
  assert.match(copied.stderr, /^cns: the link to studio was lost; /m);
  assert.match(copied.stderr, /^cns: reconnected to studio; continuing$/m);
  assert.doesNotMatch(copied.stderr, /waking/);
  assert.equal(existsSync(woke), false);
});
