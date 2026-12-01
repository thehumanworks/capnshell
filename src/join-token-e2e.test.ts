import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { connectControl, stopDaemon } from "./commands/daemon.js";
import { cnsAt, holdsCommit, settledLink, testDevices, type TestDevice } from "./test-support.js";

/** Wait until `check` holds, as lists and links take a moment to reach every daemon. */
async function eventually(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("a device joins a mesh with its token while no other device is online, and the admin lists it when they meet", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-join-token-");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [hub, laptop]) await devices.up(device);
  await devices.pair(hub, laptop);
  const mesh = (device: TestDevice, args: string[], input = "") => devices.cli(device, ["mesh", ...args, ...args[0] === "list" ? [] : ["--state", device.state]], input);
  const has = (device: TestDevice, kind: "peers" | "meshes" | "mesh-tokens", name: string) => existsSync(path.join(device.dir, kind, name));
  type Listed = { version: number; members: Array<{ name: string }>; tokens: Array<{ name: string }>; sandboxes: Array<{ name: string; token: string }>; sandbox: { name: string; token: string } | null };
  const listed = async (device: TestDevice) => JSON.parse((await mesh(device, ["list", "home", "--json"])).stdout)[0] as Listed;
  const peersOf = async (device: TestDevice) => JSON.parse((await devices.cli(device, ["peers", "--json"])).stdout) as Array<{ name: string; mesh?: string | null; grants: string[] }>;
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal((await mesh(laptop, ["join", "home", "--via", "hub", "--allow", "shell"])).code, 0);

  // The admin makes the mesh's token the first time, alone on stdout, and keeps its key.
  const made = await mesh(hub, ["token", "home"]);
  assert.equal(made.code, 0, made.output);
  assert.match(made.stdout, /^cnsjoin1:[A-Za-z0-9_-]+\n$/);
  assert.match(made.stderr, /^The join token of the mesh home \(version 3\)\./);
  assert.match(made.stderr, /On a device to join, with nothing else online: cns mesh join --token - --name DEVICE/);
  assert.match(made.stderr, /Anyone who has it joins, and gets on each member what that member allows members \(all, unless cns mesh allow there says less\)\. On this device they get: none;/);
  const token = made.stdout.trim();
  assert.ok(has(hub, "mesh-tokens", "home"));
  // Shown again, it is the same key with the newest list; --allow is the joining device's to choose.
  const shown = await mesh(hub, ["token", "home"]);
  assert.equal(shown.code, 0, shown.output);
  assert.match(shown.stderr, /^The join token of the mesh home, with its member list as of version 3\./);
  assert.match((await mesh(hub, ["token", "home", "--allow", "shell"])).stderr, /Each device that joins decides what members may use on it/);
  await eventually("laptop takes the list with the token", async () => (await listed(laptop)).tokens.some((entry) => entry.name === "join"));

  // Nobody is online: desk joins all the same, with the token on stdin.
  await stopDaemon(hub.state);
  await stopDaemon(laptop.state);
  const desk = await devices.device("desk");
  const wrongMesh = await mesh(desk, ["join", "work", "--token", token]);
  assert.equal(wrongMesh.code, 1);
  assert.match(wrongMesh.stderr, /The token is for the mesh home, not work\./);
  const taken = await mesh(desk, ["join", "--token", "-", "--name", "laptop"], `${token}\n`);
  assert.match(taken.stderr, /The mesh home already has a member named laptop\. Join under another name/);
  const sandboxToken = await mesh(desk, ["join", "--token", "cnsbot2:abc"]);
  assert.match(sandboxToken.stderr, /that is a token for a bot or sandboxes, which a machine uses with CNS_TOKEN/);
  const joined = await mesh(desk, ["join", "--token", "-", "--name", "desk"], `${token}\n`);
  assert.equal(joined.code, 0, joined.output);
  // The admin's own name in the list is its hostname's; desk saves it under that name.
  assert.match(joined.stdout, /^Joined the mesh home as desk\. Members: \S+, laptop\.\nNo other device had to be online\./);
  assert.match(joined.stdout, /Members may use here: shell, files, sessions\./);
  // desk is paired with the admin, and keeps a record of the other member; the token's key is not kept.
  const deskPeers = await peersOf(desk);
  assert.equal(deskPeers.length, 2);
  assert.equal(deskPeers.find((peer) => peer.name === "laptop")?.mesh, "home");
  assert.equal(deskPeers.filter((peer) => !peer.mesh).length, 1, "a pairing with the admin");
  assert.ok(!(await readFile(path.join(desk.dir, "meshes", "home"), "utf8")).includes(token.slice(20, 60)));
  assert.deepEqual((await listed(desk)).sandbox, { name: "desk", token: "join" });
  assert.match((await mesh(desk, ["list", "home"])).stdout, /this device, as desk: joined with the mesh's token; \S+ lists it the first time they are both online/);
  const again = await mesh(desk, ["join", "--token", token, "--name", "desk"]);
  assert.equal(again.code, 0, again.output);
  assert.match(again.stdout, /^This device joined the mesh home as desk already, with this token;/);

  // laptop comes back first: desk reaches it, laptop lets it in as a guest, and each reaches the other.
  await devices.up(laptop, laptop.port);
  await devices.up(desk);
  await eventually("laptop lets desk in", () => has(laptop, "peers", "desk"));
  const ran = await devices.cli(desk, ["run", "laptop", "--", "echo", "from desk"]);
  assert.equal(ran.code, 0, ran.output);
  assert.equal(ran.stdout, "from desk\n");
  const control = await connectControl(laptop.state);
  try { await settledLink(control, "desk"); } finally { control.close(); }
  const back = await devices.cli(laptop, ["run", "desk", "--", "echo", "from laptop"]);
  assert.equal(back.code, 0, back.output);
  assert.equal(back.stdout, "from laptop\n");
  assert.deepEqual((await peersOf(laptop)).find((peer) => peer.name === "desk")?.grants, ["shell"]);
  assert.match((await mesh(laptop, ["list", "home"])).stdout, /guest desk \(joined with the mesh's token, not listed yet\)/);

  // The admin comes back and lists desk: a member like any other, on every device.
  await devices.up(hub, hub.port);
  // desk redials hub with backoff of up to 30 seconds.
  await eventually("hub lists desk", async () => (await listed(hub)).members.some((member) => member.name === "desk"), 45000);
  assert.equal((await listed(hub)).version, 4);
  // hub paired with desk, which may use nothing there until hub says so.
  assert.deepEqual((await peersOf(hub)).find((peer) => peer.name === "desk")?.grants, []);
  await eventually("laptop takes desk as a member", async () => (await listed(laptop)).version === 4 && (await listed(laptop)).sandboxes.length === 0);
  await eventually("desk drops its certificate", async () => (await listed(desk)).sandbox === null && (await listed(desk)).version === 4);
  assert.ok(!(await readFile(path.join(desk.dir, "meshes", "home"), "utf8")).includes("\"cert\""));
  const audit = (await readFile(path.join(hub.dir, "audit.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { action: string; peer: string; target: string });
  assert.deepEqual(audit.filter((entry) => entry.action === "mesh.join").map((entry) => [entry.peer, entry.target]), [["laptop", "home"], ["desk", "home"]]);

  // tab joins while its daemon runs and hub is online: hub lists it at once.
  const tab = await devices.device("tab");
  await devices.up(tab);
  const tabbed = await mesh(tab, ["join", "home", "--token", token, "--name", "tab", "--allow", "files"]);
  assert.equal(tabbed.code, 0, tabbed.output);
  await eventually("hub lists tab", async () => (await listed(hub)).members.some((member) => member.name === "tab"));

  // Revoking stops new joins; the devices hub listed stay.
  const revoked = await mesh(hub, ["token", "home", "--revoke"]);
  assert.equal(revoked.code, 0, revoked.output);
  assert.match(revoked.stdout, /Devices that joined with it and stay in the mesh: desk, tab\./);
  assert.ok(!has(hub, "mesh-tokens", "home"));
  await eventually("laptop takes the list without the token", async () => (await listed(laptop)).tokens.length === 0);
  assert.deepEqual((await listed(laptop)).members.map((member) => member.name).sort(), ["desk", "hub", "tab", "this device"]);
  const late = await devices.device("late");
  const lateJoin = await mesh(late, ["join", "--token", token, "--name", "late"]);
  assert.equal(lateJoin.code, 0, "offline, late cannot know the token was revoked");
  const lateRun = await devices.cli(late, ["run", "laptop", "--", "true"]);
  assert.notEqual(lateRun.code, 0, lateRun.output);
  assert.match(lateRun.stderr, /no longer lists the token this device joined with/);

  // A new token; a device that joins with it and is then removed cannot come back, as the token is replaced with it.
  const fresh = await mesh(hub, ["token", "home"]);
  assert.equal(fresh.code, 0, fresh.output);
  const spare = await devices.device("spare");
  await devices.up(spare);
  assert.equal((await mesh(spare, ["join", "--token", fresh.stdout.trim(), "--name", "spare"])).code, 0);
  await eventually("hub lists spare", async () => (await listed(hub)).members.some((member) => member.name === "spare"));
  await eventually("laptop saves spare", () => has(laptop, "peers", "spare"));
  const removed = await mesh(hub, ["remove", "home", "spare"]);
  assert.equal(removed.code, 0, removed.output);
  assert.match(removed.stdout, /It joined with the mesh's join token and could join again with it, so the token was replaced: the old one no longer works\./);
  await eventually("laptop drops spare", () => !has(laptop, "peers", "spare"));
  await eventually("spare leaves the mesh", () => !has(spare, "meshes", "home"));
  // With the old token, spare joins on its own, but laptop refuses it, and hub, still paired with it, tells it so.
  await stopDaemon(spare.state);
  const comeBack = await mesh(spare, ["join", "--token", fresh.stdout.trim(), "--name", "spare"]);
  assert.equal(comeBack.code, 0, comeBack.output);
  const refused = await devices.cli(spare, ["run", "laptop", "--", "true"]);
  assert.notEqual(refused.code, 0, refused.output);
  assert.match(refused.stderr, /no longer lists the token this device joined with/);
  await devices.up(spare, spare.port);
  await eventually("spare leaves the mesh again", () => !has(spare, "meshes", "home"));
  assert.ok(!has(laptop, "peers", "spare"));
});

/** The release before join tokens: a member on it lets a device in by the token as one of a reusable token's sandboxes. */
const BEFORE_TOKEN = "v2.34.0";

test("a member on a cns from before join tokens lets a device in by the token, and keeps it once the admin lists it", {
  skip: process.platform === "win32" ? true : !holdsCommit(BEFORE_TOKEN) && !process.env.CI ? `this clone's history does not hold ${BEFORE_TOKEN}: git fetch --depth=1 origin tag ${BEFORE_TOKEN}` : false,
  timeout: 180000,
}, async (t) => {
  const devices = await testDevices(t, "cns-join-token-old-");
  const older = await cnsAt(devices.root, BEFORE_TOKEN);
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  await devices.up(hub);
  await devices.up(laptop, undefined, older);
  await devices.pair(hub, laptop);
  const mesh = (device: TestDevice, args: string[], cns?: string[]) => devices.cli(device, ["mesh", ...args, ...args[0] === "list" ? [] : ["--state", device.state]], "", cns);
  type Listed = { members: Array<{ name: string }>; tokens: Array<{ name: string }> };
  const listed = async (device: TestDevice, cns?: string[]) => JSON.parse((await mesh(device, ["list", "home", "--json"], cns)).stdout)[0] as Listed;
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal((await mesh(hub, ["add", "home", "laptop"])).code, 0);
  assert.equal((await mesh(laptop, ["join", "home", "--via", "hub", "--allow", "shell"], older)).code, 0);
  const made = await mesh(hub, ["token", "home"]);
  assert.equal(made.code, 0, made.output);
  const control = await connectControl(laptop.state);
  try { await settledLink(control, "hub"); } finally { control.close(); }
  await eventually("laptop takes the list with the token", async () => (await listed(laptop, older)).tokens.some((entry) => entry.name === "join"));

  // hub is off; desk joins with the token and the older laptop lets it in.
  await stopDaemon(hub.state);
  const desk = await devices.device("desk");
  assert.equal((await mesh(desk, ["join", "--token", made.stdout.trim(), "--name", "desk"])).code, 0);
  await devices.up(desk);
  const ran = await devices.cli(desk, ["run", "laptop", "--", "echo", "from desk"]);
  assert.equal(ran.code, 0, ran.output);
  assert.equal(ran.stdout, "from desk\n");

  // hub lists desk; laptop takes the list and still lets desk in, as far as it allows members.
  await devices.up(hub, hub.port);
  await eventually("laptop takes the list with desk", async () => (await listed(laptop, older)).members.some((member) => member.name === "desk"), 45000);
  const again = await devices.cli(desk, ["run", "laptop", "--", "echo", "still"]);
  assert.equal(again.code, 0, again.output);
  const refused = await devices.cli(desk, ["cp", "laptop:/etc/hostname", path.join(desk.dir, "copied")]);
  assert.notEqual(refused.code, 0, refused.output);
  assert.match(refused.stderr, /files not granted to desk\. laptop gives members of the mesh home what cns mesh allow set there/);
});
