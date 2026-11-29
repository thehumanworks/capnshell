import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir, readFile, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { connectControl } from "./commands/daemon.js";
import type { KeptForward } from "./kept-forwards.js";
import { settledLink, testDevices, unusedPort, type TestDevice } from "./test-support.js";

const posix = process.platform !== "win32";

/** An echo service on localhost, as the device has it. */
async function echoService(t: TestContext): Promise<number> {
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => { sockets.add(socket); socket.on("error", () => {}); socket.pipe(socket); });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); listener.close(); });
  return (listener.address() as net.AddressInfo).port;
}

/** Send `text` to 127.0.0.1:`port` and read it back; "closed" when the connection closed, or could not be made, first. */
async function echoed(port: string, text: string): Promise<string> {
  const socket = net.connect({ host: "127.0.0.1", port: Number(port) });
  socket.on("error", () => {});
  let got = "";
  return await new Promise<string>((resolve) => {
    socket.on("connect", () => socket.write(text));
    socket.on("data", (chunk) => { got += String(chunk); if (got.length >= text.length) { socket.destroy(); resolve(got); } });
    socket.on("close", () => resolve(got.length >= text.length ? got : "closed"));
  });
}

/** What the device's daemon keeps, as cns forward --list has it: [] while no daemon answers. */
async function kept(device: TestDevice): Promise<KeptForward[]> {
  let control: Awaited<ReturnType<typeof connectControl>>;
  try { control = await connectControl(device.state, 2000); } catch { return []; }
  try { return await control.remote.forwardList() as unknown as KeptForward[]; } catch { return []; } finally { control.close(); }
}

/** Wait until `check` holds of what `device` keeps, saying what it kept last otherwise. */
async function until(device: TestDevice, check: (forwards: KeptForward[]) => boolean, what: string, ms = 30000): Promise<KeptForward[]> {
  const deadline = Date.now() + ms;
  let last: KeptForward[] = [];
  for (;;) {
    last = await kept(device);
    if (check(last)) return last;
    if (Date.now() > deadline) assert.fail(`Waiting for ${what}; kept: ${JSON.stringify(last)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Everything the device's daemons wrote to their logs, which cns up starts beside its state. */
async function daemonLogs(device: TestDevice): Promise<string> {
  const dir = path.dirname(device.state);
  const logs = (await readdir(dir)).filter((file) => file.endsWith(".log"));
  return (await Promise.all(logs.map((file) => readFile(path.join(dir, file), "utf8")))).join("\n");
}

test("a kept forward runs in the daemon: through its restart and the link's loss and return, with the grant checked there, until the device is removed here",
  { skip: !posix, timeout: 240000 }, async (t) => {
  const devices = await testDevices(t, "cns-keep-");
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  // At the default path, where cns forward --keep finds the daemon.
  laptop.state = path.join(laptop.dir, ".cns", "daemon.json");
  await devices.up(studio);
  await devices.pair(studio, laptop, { hostGrants: "none" });
  const port = String(await echoService(t));
  const granted = await devices.cli(studio, ["peer", "grant", "laptop", `port:${port}`, "--state", studio.state]);
  assert.equal(granted.code, 0, granted.output);
  const local = await unusedPort("127.0.0.1");

  // Without a daemon here, nothing is kept, and it says what to run.
  for (const args of [["studio", port, "--local", local, "--keep"], ["--list"], ["--stop", "studio", port]]) {
    const none = await devices.cli(laptop, ["forward", ...args]);
    assert.equal(none.code, 1, none.output);
    assert.match(none.stderr, /No daemon runs on this device\. This device's daemon keeps forwards: start it with cns up/);
  }

  await devices.up(laptop);
  const control = await connectControl(laptop.state);
  await settledLink(control, "studio");
  control.close();

  const keeping = await devices.cli(laptop, ["forward", "studio", port, "--local", local, "--keep"]);
  assert.equal(keeping.code, 0, keeping.output);
  assert.equal(keeping.stderr, `cns: kept: 127.0.0.1:${local} to localhost:${port} on studio, by this device's daemon; listening, via a direct link. cns forward --list shows it; cns forward --stop studio ${port} ends it.\n`);
  assert.equal(await echoed(local, "hello"), "hello");
  assert.equal(await echoed(local, "hello again"), "hello again");
  // Saved beside the daemon's state, private, with names, keys and ports alone.
  const file = path.join(laptop.dir, ".cns", "daemon-forwards.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(file, "utf8")) as { forwards: Array<Record<string, unknown>> };
  assert.deepEqual(saved.forwards.map((each) => Object.keys(each).sort()), [["device", "keptAt", "local", "port", "publicKey"]]);
  const listed = await devices.cli(laptop, ["forward", "--list"]);
  assert.equal(listed.code, 0, listed.output);
  assert.match(listed.stdout, new RegExp(`^DEVICE +PORT +LOCAL +STATE\\nstudio +${port} +127\\.0\\.0\\.1:${local} +listening, via a direct link\\n$`));
  const json = await devices.cli(laptop, ["forward", "--list", "--json"]);
  assert.deepEqual((JSON.parse(json.stdout) as KeptForward[]).map(({ device, port: there, local: here, state }) => [device, there, here, state]), [["studio", Number(port), Number(local), "listening"]]);
  // The same port here again is refused, and says what to run.
  const twice = await devices.cli(laptop, ["forward", "studio", String(Number(port) === 65535 ? 1 : Number(port) + 1), "--local", local, "--keep"]);
  assert.equal(twice.code, 1, twice.output);
  assert.match(twice.stderr, new RegExp(`127\\.0\\.0\\.1:${local} is kept already, for port ${port} on studio\\. Pick another: .*, or stop that one first: cns forward --stop studio ${port}`));

  // This device's daemon restarts: the forward is back on its port.
  const stopped = await devices.cli(laptop, ["stop", "--state", laptop.state]);
  assert.equal(stopped.code, 0, stopped.output);
  assert.equal(await echoed(local, "down"), "closed");
  await devices.up(laptop, laptop.port);
  await until(laptop, (forwards) => forwards[0]?.state === "listening", "the forward listening after the daemon's restart");
  assert.equal(await echoed(local, "restarted"), "restarted");

  // The link is lost while studio's daemon is down, and comes back with it.
  const studioStopped = await devices.cli(studio, ["stop", "--state", studio.state]);
  assert.equal(studioStopped.code, 0, studioStopped.output);
  await until(laptop, (forwards) => forwards[0]?.state === "waiting", "the forward waiting for the link");
  const waiting = await devices.cli(laptop, ["forward", "--list"]);
  assert.match(waiting.stdout, /waiting for the link to studio\n$/);
  await devices.up(studio, studio.port);
  await until(laptop, (forwards) => forwards[0]?.state === "listening", "the forward listening once the link is back");
  assert.equal(await echoed(local, "relinked"), "relinked");

  // studio takes the port's grant away: the forward is refused there, says what to run, and stays kept.
  const revoked = await devices.cli(studio, ["peer", "revoke", "laptop", `port:${port}`, "--state", studio.state]);
  assert.equal(revoked.code, 0, revoked.output);
  assert.equal(await echoed(local, "refused"), "closed");
  const [refused] = await until(laptop, (forwards) => forwards[0]?.state === "error", "the refusal in --list");
  assert.match((refused as { why: string }).why, new RegExp(`studio (does not|no longer) let(s)? this device reach port ${port}\\. To allow it, run on studio: cns peer grant laptop port:${port}`));
  const regranted = await devices.cli(studio, ["peer", "grant", "laptop", `port:${port}`, "--state", studio.state]);
  assert.equal(regranted.code, 0, regranted.output);
  // The next connection asks studio again, and is carried.
  let answer = "closed";
  for (let tries = 0; answer === "closed" && tries < 40; tries++) {
    answer = await echoed(local, "allowed");
    if (answer === "closed") await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(answer, "allowed");
  await until(laptop, (forwards) => forwards[0]?.state === "listening", "the forward listening once granted again");

  // studio is removed here: the forward stops, is no longer kept, and the daemon's log says why.
  const removed = await devices.cli(laptop, ["peer", "remove", "studio"]);
  assert.equal(removed.code, 0, removed.output);
  await until(laptop, (forwards) => forwards.length === 0, "the forward gone once studio is removed");
  assert.equal(await echoed(local, "gone"), "closed");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).forwards, []);
  assert.match(await daemonLogs(laptop), new RegExp(`Kept forward 127\\.0\\.0\\.1:${local} to localhost:${port} on studio: stopped, and no longer kept: studio was removed here, or paired again as another device, since it was kept\\.`));
  const after = await devices.cli(laptop, ["forward", "--stop", "studio", port]);
  assert.equal(after.code, 1, after.output);
  assert.match(after.stderr, new RegExp(`No forward to port ${port} on studio is kept here\\. cns forward --list shows those that are\\.`));

  // studio's audit, as for cns forward: one entry for each forward it opened, over each link, with
  // what it carried, and one for each refusal; none for each connection. Five were carried.
  type Entry = Record<string, unknown>;
  const audited = async () => (JSON.parse((await devices.cli(studio, ["audit", "--json", "--limit", "200"])).stdout) as Entry[]).filter((entry) => entry.action === "port.forward");
  const carried = (entries: Entry[]) => entries.filter((entry) => typeof entry.connections === "number");
  const connections = (entries: Entry[]) => carried(entries).reduce((sum, entry) => sum + (entry.connections as number), 0);
  let entries = await audited();
  // The last forward's entry is written as its link ends.
  for (let tries = 0; connections(entries) < 5 && tries < 50; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    entries = await audited();
  }
  assert.ok(entries.every((entry) => entry.peer === "laptop" && entry.target === `localhost:${port}`), JSON.stringify(entries));
  assert.equal(connections(entries), 5, JSON.stringify(entries));
  // The first link's two, in one entry.
  assert.ok(carried(entries).some((entry) => (entry.connections as number) >= 2), JSON.stringify(entries));
  assert.ok(entries.some((entry) => typeof entry.error === "string" && entry.connections === undefined), JSON.stringify(entries));
});

test("cns forward --keep says a refusal at once and keeps nothing, and --stop ends a kept forward", { skip: !posix, timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-keep-refused-");
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  await devices.up(studio);
  await devices.pair(studio, laptop, { hostGrants: "files" });
  await devices.up(laptop);
  const control = await connectControl(laptop.state);
  await settledLink(control, "studio");
  control.close();
  const port = String(await echoService(t));
  const local = await unusedPort("127.0.0.1");

  // With --state, for a daemon whose state is elsewhere.
  const refused = await devices.cli(laptop, ["forward", "studio", port, "--local", local, "--keep", "--state", laptop.state]);
  assert.equal(refused.code, 4, refused.output);
  assert.equal(refused.stderr, `cns: not kept: studio does not let this device reach port ${port}. To allow it, run on studio: cns peer grant laptop port:${port}\n`);
  assert.equal((await kept(laptop)).length, 0);

  await devices.cli(studio, ["peer", "grant", "laptop", `port:${port}`, "--state", studio.state]);
  // A port word widens in place: the link stays, and the next forward is let through.
  const keeping = await devices.cli(laptop, ["forward", "-D", "studio", port, "-l", local, "-B", "-S", laptop.state]);
  assert.equal(keeping.code, 0, keeping.output);
  assert.equal(await echoed(local, "hi"), "hi");
  const stopping = await devices.cli(laptop, ["forward", "--stop", "studio", port, "--state", laptop.state]);
  assert.equal(stopping.code, 0, stopping.output);
  assert.equal(stopping.stderr, `cns: stopped: 127.0.0.1:${local} to localhost:${port} on studio is no longer kept.\n`);
  assert.equal(await echoed(local, "x"), "closed");
  const empty = await devices.cli(laptop, ["forward", "--list", "--state", laptop.state]);
  assert.equal(empty.code, 0, empty.output);
  assert.equal(empty.stdout, "");
  assert.match(empty.stderr, /No forward is kept here\. cns forward DEVICE PORT --keep keeps one\./);

  // What does not go together is refused before anything is asked.
  for (const [args, message] of [
    [["--list", "studio"], /--list takes nothing else: cns forward --list \[--json\]\./],
    [["studio", port, "--json"], /--json goes with --list: cns forward --list --json\./],
    [["--stop", "studio", port, "--local", "1234"], new RegExp(`--stop takes the device and the port alone: cns forward --stop studio ${port}\\.`)],
    [["studio", port, "--state", laptop.state], /--state names this device's daemon for --keep, --list and --stop/],
  ] as const) {
    const result = await devices.cli(laptop, ["forward", ...args]);
    assert.equal(result.code, 1, result.output);
    assert.match(result.stderr, message);
  }

  // studio removes this device: the forward waits for a link studio refuses, and --list says why, not only "waiting".
  const again = await devices.cli(laptop, ["forward", "studio", port, "--local", local, "--keep", "--state", laptop.state]);
  assert.equal(again.code, 0, again.output);
  const unpaired = await devices.cli(studio, ["peer", "remove", "laptop", "--state", studio.state]);
  assert.equal(unpaired.code, 0, unpaired.output);
  const [waiting] = await until(laptop, (forwards) => forwards[0]?.state === "waiting" && forwards[0].why !== undefined, "the refusal beside waiting");
  assert.match((waiting as { why: string }).why, /Not paired with this device/);
  const table = await devices.cli(laptop, ["forward", "--list", "--state", laptop.state]);
  assert.match(table.stdout, new RegExp(`studio +${port} +127\\.0\\.0\\.1:${local} +waiting for the link to studio; the daemon's last try to link was refused: The peer refused the connection: Not paired with this device\\.`));
});
