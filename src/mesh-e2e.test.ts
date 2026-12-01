import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectControl } from "./commands/daemon.js";
import { startRelay } from "./relay-server.js";
import { cnsAt, holdsCommit, launchCli, settledLink, testDevices, unusedPort, type TestDevice } from "./test-support.js";
import { stopDaemon } from "./commands/daemon.js";
import { WORDS } from "./words.js";

/** Wait until `check` holds, as lists and links take a moment to reach every daemon. */
async function eventually(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("mesh members reach each other as far as each allows, and the admin's list adds and removes them", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-mesh-");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  const studio = await devices.device("studio");
  for (const device of [hub, laptop, studio]) await devices.up(device);
  // laptop and studio are each paired with hub, not with each other.
  await devices.pair(hub, laptop);
  await devices.pair(hub, studio);
  const mesh = (device: TestDevice, args: string[]) => devices.cli(device, ["mesh", ...args, ...args[0] === "list" ? [] : ["--state", device.state]]);
  const has = (device: TestDevice, kind: "peers" | "meshes", name: string) => existsSync(path.join(device.dir, kind, name));

  // A device can join only a mesh that the device it names runs.
  const early = await mesh(laptop, ["join", "home", "--via", "hub"]);
  assert.equal(early.code, 1, early.output);
  assert.match(early.stderr, /hub runs no mesh named home\. cns mesh list on hub shows its meshes\./);
  assert.ok(!has(laptop, "meshes", "home"));

  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  const added = await mesh(hub, ["add", "home", "laptop"]);
  assert.equal(added.code, 0, added.output);
  assert.match(added.stdout, /The mesh home lists laptop \(version 2\)\.\nOn each, run: cns mesh join home --via DEVICE/);
  assert.equal((await mesh(hub, ["add", "home", "studio", "--limit", "shell,files"])).code, 0);

  const joined = await mesh(laptop, ["join", "home", "--via", "hub", "--allow", "shell"]);
  assert.equal(joined.code, 0, joined.output);
  assert.match(joined.stdout, /Joined the mesh home, run by hub\. Other members: studio\.\nMembers may use here: shell\./);
  // Without --allow, members may use all here.
  const allowsAll = await mesh(studio, ["join", "home", "--via", "hub"]);
  assert.equal(allowsAll.code, 0, allowsAll.output);
  assert.match(allowsAll.stdout, /\nMembers may use here: shell, files, sessions\.\n$/);
  const again = await mesh(studio, ["join", "home", "--via", "hub"]);
  assert.match(again.stderr, /already has a mesh named home/);
  // Only the admin changes who is in it.
  const outsider = await mesh(studio, ["add", "home", "laptop"]);
  assert.match(outsider.stderr, /Only the mesh's admin changes who is in it: run this on hub\./);

  // Each saved the other as a member, though they never paired; hub keeps no member records.
  assert.ok(has(laptop, "peers", "studio") && has(studio, "peers", "laptop"));
  const peers = JSON.parse((await devices.cli(laptop, ["peers", "--json"])).stdout) as Array<{ name: string; mesh: string | null; grants: string[] }>;
  assert.deepEqual(peers.map((peer) => [peer.name, peer.mesh, peer.grants.join()]), [["hub", null, ""], ["studio", "home", "shell"]]);
  assert.deepEqual(JSON.parse((await devices.cli(hub, ["peers", "--json"])).stdout).map((peer: { name: string }) => peer.name), ["laptop", "studio"]);

  // laptop uses all of studio, which allows members everything.
  const ran = await devices.cli(laptop, ["run", "studio", "--", "echo", "from laptop"]);
  assert.equal(ran.code, 0, ran.output);
  assert.equal(ran.stdout, "from laptop\n");
  // studio uses laptop's shell, all laptop allows; files are refused, with what to run there.
  const back = await devices.cli(studio, ["run", "laptop", "--", "echo", "from studio"]);
  assert.equal(back.code, 0, back.output);
  assert.equal(back.stdout, "from studio\n");
  const file = path.join(laptop.dir, "note.txt");
  await writeFile(file, "laptop's\n");
  const copied = await devices.cli(studio, ["cp", `laptop:${file}`, path.join(os.tmpdir(), `cns-mesh-${process.pid}`)]);
  assert.equal(copied.code, 4, copied.output);
  assert.match(copied.stderr, /files not granted to studio\. laptop gives members of the mesh home what cns mesh allow set there\. To allow it, run on laptop: cns mesh allow home (shell,)?files/);
  // A member's record follows the mesh, not cns peer grant.
  const granted = await devices.cli(laptop, ["peer", "grant", "studio", "files"]);
  assert.equal(granted.code, 1);
  assert.match(granted.stderr, /studio is here as a member of the mesh home, so cns mesh allow home sets what it may use here/);

  // Allowing members less applies at once.
  assert.equal((await mesh(laptop, ["allow", "home", "none"])).code, 0);
  const narrowed = await devices.cli(studio, ["run", "laptop", "--", "true"]);
  assert.equal(narrowed.code, 4, narrowed.output);
  assert.equal((await mesh(laptop, ["allow", "home", "shell"])).code, 0);

  const listed = JSON.parse((await mesh(laptop, ["list", "--json"])).stdout);
  assert.deepEqual(listed.map((entry: { name: string; admin: string; version: number; allow: string[]; members: Array<{ name: string; limit: string[] | null }> }) =>
    [entry.name, entry.admin, entry.version, entry.allow, entry.members.map((member) => [member.name, member.limit])]),
  [["home", "hub", 3, ["shell"], [["hub", null], ["this device", null], ["studio", ["shell", "files"]]]]]);

  // The admin removes studio, which does not hear of it, having unpaired hub: laptop drops
  // its record and ends the link it holds to it, so studio can use laptop no more.
  const control = await connectControl(laptop.state);
  try {
    await settledLink(control, "studio");
    assert.equal((await devices.cli(studio, ["peer", "remove", "hub", "--state", studio.state])).code, 0);
    const removed = await mesh(hub, ["remove", "home", "studio"]);
    assert.equal(removed.code, 0, removed.output);
    assert.match(removed.stdout, /Removed studio from the mesh home \(version 4\)\./);
    await eventually("laptop drops studio", () => !has(laptop, "peers", "studio"));
    await eventually("laptop ends its link to studio", async () => !(await control.controller.peers()).some((peer) => peer.peer?.name === "studio"));
  } finally { control.close(); }
  assert.ok(has(studio, "meshes", "home"), "studio never heard");
  const refused = await devices.cli(studio, ["run", "laptop", "--", "true"]);
  assert.equal(refused.code, 3, refused.output);

  // The admin cannot leave its mesh, and deletes it only once every other member is out of it.
  const stays = await mesh(hub, ["leave", "home"]);
  assert.equal(stays.code, 1);
  assert.match(stays.stderr, /This device runs the mesh home, so it cannot leave it\. To end the mesh, run: cns mesh remove home laptop, then cns mesh delete home\./);
  const occupied = await mesh(hub, ["delete", "home"]);
  assert.equal(occupied.code, 1);
  assert.match(occupied.stderr, /The mesh home still has a member: laptop\. Remove it first: cns mesh remove home laptop, then cns mesh delete home\./);
  assert.ok(has(hub, "meshes", "home"), "a refused delete changes nothing");
  // Only the admin deletes it.
  const notMine = await mesh(laptop, ["delete", "home"]);
  assert.equal(notMine.code, 1);
  assert.match(notMine.stderr, /Only the device that runs a mesh deletes it, and hub runs home\. To take this device out of it, run: cns mesh leave home\./);
  assert.equal((await mesh(hub, ["remove", "home", "laptop"])).code, 0);
  const versionOf = async () => JSON.parse((await mesh(hub, ["list", "home", "--json"])).stdout)[0].version as number;
  const last = await versionOf();
  const deleted = await mesh(hub, ["delete", "home"]);
  assert.equal(deleted.code, 0, deleted.output);
  assert.match(deleted.stdout, /^Deleted the mesh home\.\n$/);
  assert.ok(!has(hub, "meshes", "home"));
  // The members it reaches leave the mesh; each keeps its own pairing.
  await eventually("laptop leaves the deleted mesh", () => !has(laptop, "meshes", "home"));
  assert.ok(has(laptop, "peers", "hub"));
  const gone = await mesh(hub, ["delete", "home"]);
  assert.equal(gone.code, 1);
  assert.match(gone.stderr, /This device has no mesh named home\./);
  // A mesh made again under the name starts above the old one's lists, so none of those,
  // which the same key signed for the same name, can replace its list and bring members back.
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal(await versionOf(), last + 1);
  assert.equal((await mesh(hub, ["delete", "home"])).code, 0);
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal(await versionOf(), last + 2);
});

/** The last release before an admin listed a device that asked to join: the CI checkout fetches its tag. */
const BEFORE_JOIN = "v2.33.0";

test("a device paired with the admin joins with cns mesh join alone, and every member, even one away, gets it as a peer", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-mesh-join-");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  const studio = await devices.device("studio");
  const desk = await devices.device("desk");
  for (const device of [hub, laptop, studio, desk]) await devices.up(device);
  const mesh = (device: TestDevice, args: string[]) => devices.cli(device, ["mesh", ...args, ...args[0] === "list" ? [] : ["--state", device.state]]);
  const has = (device: TestDevice, kind: "peers" | "meshes", name: string) => existsSync(path.join(device.dir, kind, name));
  const versionOn = async (device: TestDevice) => (JSON.parse((await mesh(device, ["list", "home", "--json"])).stdout) as Array<{ version: number }>)[0]!.version;
  // Each pairing gives the guest all of hub, as cns pair does by default; desk gets only files.
  await devices.pair(hub, laptop);
  await devices.pair(hub, studio);
  await devices.pair(hub, desk, { hostGrants: "files" });
  const created = await mesh(hub, ["create", "home"]);
  assert.match(created.stdout, /A device paired with this one that may use its shell joins with cns mesh join home --via NAME/);

  // No cns mesh add: hub lists laptop when it asks.
  const joined = await mesh(laptop, ["join", "home", "--via", "hub", "--allow", "shell"]);
  assert.equal(joined.code, 0, joined.output);
  assert.match(joined.stdout, /^Joined the mesh home, run by hub, which listed this device \(version 2\)\. Other members: none yet\.\nMembers may use here: shell\.\n$/);
  assert.equal(await versionOn(hub), 2);

  // studio joins while laptop is away; laptop saves it when it comes back, and each reaches the other.
  await stopDaemon(laptop.state);
  const second = await mesh(studio, ["join", "home", "--via", "hub"]);
  assert.equal(second.code, 0, second.output);
  assert.match(second.stdout, /which listed this device \(version 3\)\. Other members: laptop\./);
  assert.ok(!has(laptop, "peers", "studio"), "laptop was away");
  await devices.up(laptop, laptop.port);
  await eventually("laptop saves studio", () => has(laptop, "peers", "studio"));
  const ran = await devices.cli(laptop, ["run", "studio", "--", "echo", "from laptop"]);
  assert.equal(ran.code, 0, ran.output);
  assert.equal(ran.stdout, "from laptop\n");
  const back = await devices.cli(studio, ["run", "laptop", "--", "echo", "from studio"]);
  assert.equal(back.code, 0, back.output);
  // laptop allows members only shell, as it said when it joined.
  const peers = JSON.parse((await devices.cli(laptop, ["peers", "--json"])).stdout) as Array<{ name: string; mesh: string | null; grants: string[] }>;
  assert.deepEqual(peers.map((peer) => [peer.name, peer.mesh, peer.grants.join()]), [["hub", null, ""], ["studio", "home", "shell"]]);

  // Asking again changes nothing: a member's join fails only on its own saved mesh.
  assert.match((await mesh(studio, ["join", "home", "--via", "hub"])).stderr, /already has a mesh named home/);

  // desk may use only hub's files, which cannot run cns mesh add there: hub lists it only when its person adds it.
  const refused = await mesh(desk, ["join", "home", "--via", "hub"]);
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.stderr, /hub lists a device in its mesh by itself only when that device may use its shell, and this one may not\. On hub, run: cns mesh add home DEVICE, where DEVICE is its name for this device, then join again\./);
  assert.ok(!has(desk, "meshes", "home"));
  assert.equal(await versionOn(hub), 3);
  assert.equal((await mesh(hub, ["add", "home", "desk"])).code, 0);
  const added = await mesh(desk, ["join", "home", "--via", "hub"]);
  assert.equal(added.code, 0, added.output);
  assert.match(added.stdout, /^Joined the mesh home, run by hub\. Other members: laptop, studio\./);
  await eventually("studio saves desk", () => has(studio, "peers", "desk"));

  // hub's audit log keeps each join it was asked for, the refusal too.
  const audit = (await readFile(path.join(hub.dir, "audit.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { action: string; peer: string; target: string; error?: string });
  assert.deepEqual(audit.filter((entry) => entry.action === "mesh.join").map((entry) => [entry.peer, entry.target, entry.error !== undefined]),
    [["laptop", "home", false], ["studio", "home", false], ["desk", "home", true]]);
});

test("an admin on a cns from before this lists nobody that asks, and the join says what to run there", {
  skip: process.platform === "win32" ? true : !holdsCommit(BEFORE_JOIN) && !process.env.CI ? `this clone's history does not hold ${BEFORE_JOIN}: git fetch --depth=1 origin tag ${BEFORE_JOIN}` : false,
  timeout: 120000,
}, async (t) => {
  const devices = await testDevices(t, "cns-mesh-old-admin-");
  const older = await cnsAt(devices.root, BEFORE_JOIN);
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  await devices.up(hub, undefined, older);
  await devices.up(laptop);
  await devices.pair(hub, laptop);
  assert.equal((await devices.cli(hub, ["mesh", "create", "home", "--state", hub.state], "", older)).code, 0);
  const asked = await devices.cli(laptop, ["mesh", "join", "home", "--via", "hub", "--state", laptop.state]);
  assert.equal(asked.code, 1, asked.output);
  assert.match(asked.stderr, /hub runs no mesh home with this device in it, and its cns is too old to list this device when asked\. On hub, run: cns mesh add home DEVICE, where DEVICE is its name for this device, then join again\. Or upgrade cns there \(cns upgrade hub\), then join again\./);
});

test("a mesh bot token makes a machine nobody sits at a member that others reach, until the admin removes it", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-mesh-bot-");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [hub, laptop]) await devices.up(device);
  await devices.pair(hub, laptop);
  const mesh = (device: TestDevice, args: string[]) => devices.cli(device, ["mesh", ...args, "--state", device.state]);
  const has = (device: TestDevice, kind: "peers" | "meshes", name: string) => existsSync(path.join(device.dir, kind, name));
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal((await mesh(hub, ["add", "home", "laptop"])).code, 0);
  assert.equal((await mesh(laptop, ["join", "home", "--via", "hub", "--allow", "shell"])).code, 0);

  // Without --allow, members may use all on the bot; --grant lets it use the admin. The token is alone on stdout.
  const minted = await mesh(hub, ["token", "home", "ci", "--grant", "shell"]);
  assert.equal(minted.code, 0, minted.output);
  assert.match(minted.stdout, /^cnsbot1:[A-Za-z0-9_-]+\n$/);
  assert.match(minted.stderr, /Token for ci \(fingerprint [a-z2-7-]+\), a member of home \(version 3\)\. Members may use there: shell, files, sessions\./);
  assert.match(minted.stderr, /It may use this device's shell \(--grant\); cns peer revoke ci takes that back\./);
  const token = minted.stdout.trim();
  // hub keeps the bot's public key only, and members learn of the bot from hub.
  assert.ok(!(await readFile(path.join(hub.dir, "peers", "ci"), "utf8")).includes(token.slice(20, 60)));
  await eventually("laptop saves the bot", () => has(laptop, "peers", "ci"));

  // On a machine with nothing of cns's, the token makes it the bot, which runs as a member.
  const bot = await devices.device("bot", { CNS_TOKEN: `"${token}"\r\n` });
  await devices.up(bot);
  assert.ok(has(bot, "meshes", "home") && has(bot, "peers", "laptop"));
  const ran = await devices.cli(bot, ["run", "laptop", "--", "echo", "from the bot"]);
  assert.equal(ran.code, 0, ran.output);
  assert.equal(ran.stdout, "from the bot\n");
  // laptop reaches the bot over the link the bot's daemon made, as far as the token allows.
  const control = await connectControl(laptop.state);
  try { await settledLink(control, "ci"); } finally { control.close(); }
  const back = await devices.cli(laptop, ["run", "ci", "--", "echo", "from laptop"]);
  assert.equal(back.code, 0, back.output);
  assert.equal(back.stdout, "from laptop\n");
  // The bot uses the admin through its pairing there, which --grant gave shell.
  const adminHere = (JSON.parse((await devices.cli(bot, ["peers", "--json"])).stdout) as Array<{ name: string; mesh: string | null }>).find((peer) => peer.mesh === null)!.name;
  const onAdmin = await devices.cli(bot, ["run", adminHere, "--", "echo", "on the admin"]);
  assert.equal(onAdmin.code, 0, onAdmin.output);
  assert.equal(onAdmin.stdout, "on the admin\n");

  // The token works again on another new machine, and never on a device that is already one.
  const again = await devices.device("again", { CNS_TOKEN: token });
  const reused = await devices.cli(again, ["run", "laptop", "--", "echo", "again"]);
  assert.equal(reused.code, 0, reused.output);
  assert.equal(reused.stdout, "again\n");
  const taken = await devices.cli({ ...laptop, env: { ...laptop.env, CNS_TOKEN: token } }, ["peers"]);
  assert.equal(taken.code, 1);
  assert.match(taken.stderr, /CNS_TOKEN makes this machine a mesh bot, but it is already another device/);
  const garbled = await devices.cli({ ...again, env: { ...again.env, CNS_TOKEN: token.slice(0, -10) } }, ["peers"]);
  assert.match(garbled.stderr, /Invalid CNS_TOKEN.*incomplete or damaged/);
  const empty = await devices.device("empty", { CNS_TOKEN: "" });
  assert.match((await devices.cli(empty, ["mesh", "list"])).stderr, /CNS_TOKEN is set but empty/);
  assert.ok(!existsSync(path.join(empty.dir, "identity.json")));

  // A plain remove leaves the direct pairing on the admin; another member drops the old key.
  const removed = await mesh(hub, ["remove", "home", "ci"]);
  assert.equal(removed.code, 0, removed.output);
  assert.match(removed.stdout, /cns peer remove ci\b/);
  const collision = await mesh(hub, ["token", "home", "ci", "--allow", "shell"]);
  assert.equal(collision.code, 1);
  assert.match(collision.stderr, /still paired.*cns peer remove ci/);
  await eventually("laptop drops the bot", () => !has(laptop, "peers", "ci"));
  await eventually("the bot leaves the mesh", () => !has(bot, "meshes", "home"));
  const fresh = await devices.device("fresh", { CNS_TOKEN: token });
  const refused = await devices.cli(fresh, ["run", "laptop", "--", "true"]);
  assert.equal(refused.code, 3, refused.output);

  // Free the existing 1.7 pairing, then exercise single-command revocation with live links.
  const keyOf = async () => JSON.parse(await readFile(path.join(hub.dir, "peers", "ci"), "utf8")).publicKey as string;
  const oldKey = await keyOf();
  assert.equal((await devices.cli(hub, ["peer", "remove", "ci", "--state", hub.state])).code, 0);
  const replacement = await mesh(hub, ["token", "home", "ci", "--allow", "none"]);
  assert.equal(replacement.code, 0, replacement.stderr);
  // Without --grant, the bot may use nothing on the admin.
  assert.deepEqual(JSON.parse(await readFile(path.join(hub.dir, "peers", "ci"), "utf8")).grants.incoming, []);
  assert.match(replacement.stderr, /It may use nothing on this device; cns peer grant ci GRANTS, or --grant when minting, changes that\./);
  const newKey = await keyOf();
  assert.notEqual(newKey, oldKey);
  const runner = await devices.device("replacement", { CNS_TOKEN: replacement.stdout.trim() });
  await devices.up(runner);
  const adminControl = await connectControl(hub.state);
  try {
    await settledLink(adminControl, "ci");
    const revoked = await mesh(hub, ["remove", "home", "ci", "--unpair"]);
    assert.equal(revoked.code, 0, revoked.output);
    assert.ok(!has(hub, "peers", "ci"));
    assert.ok(!(await adminControl.controller.peers()).some((entry) => entry.peer?.name === "ci"));
  } finally { adminControl.close(); }
  const reissued = await mesh(hub, ["token", "home", "ci", "--allow", "none"]);
  assert.equal(reissued.code, 0, reissued.stderr);
  assert.notEqual(await keyOf(), newKey);
});

test("a person at a new machine types a short code to make it a bot, and nothing is added until the right code", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const devices = await testDevices(t, "cns-mesh-code-");
  // Members link directly on loopback; only the code goes through the relay.
  const viaRelay = (device: TestDevice): TestDevice => ({ ...device, env: { ...device.env, CNS_RELAY: `ws://127.0.0.1:${relayPort}` } });
  const typeCode = (device: TestDevice, code: string[]) => devices.cli(viaRelay(device), ["mesh", "join", "--code", ...code]);
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [hub, laptop]) await devices.up(device);
  await devices.pair(hub, laptop);
  const mesh = (device: TestDevice, args: string[]) => devices.cli(device, ["mesh", ...args, "--state", device.state]);
  const has = (device: TestDevice, kind: "peers" | "meshes", name: string) => existsSync(path.join(device.dir, kind, name));
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal((await mesh(hub, ["add", "home", "laptop"])).code, 0);
  assert.equal((await mesh(laptop, ["join", "home", "--via", "hub", "--allow", "shell"])).code, 0);
  const showCode = async (bot: string, allow: string) => {
    const showing = launchCli(t, ["mesh", "token", "home", bot, "--allow", allow, "--code", "--state", hub.state], { env: viaRelay(hub).env });
    showing.child.stdin.end();
    await showing.waitFor("Waiting for it");
    return { showing, code: /^Code: (\d+-[a-z]+-[a-z]+-[a-z]+)\n$/.exec(showing.stdout)![1]! };
  };

  // The admin shows a code instead of the token, and saves nothing while it waits.
  const { showing, code } = await showCode("box", "shell");
  assert.match(showing.stderr, new RegExp(`On the bot's machine, run: cns mesh join --code ${code}`));
  assert.ok(!has(hub, "peers", "box"));
  // A device that is already one refuses before it uses up the code.
  const taken = await typeCode(laptop, [code]);
  assert.equal(taken.code, 1);
  assert.match(taken.stderr, /already a cns device .* so the code was not used/);
  // A new machine types it, words apart, and becomes the bot.
  const box = await devices.device("box");
  const joined = await typeCode(box, code.split("-"));
  assert.equal(joined.code, 0, joined.output);
  assert.match(joined.stdout, /^Joined the mesh home as box \(fingerprint [a-z2-7-]+\), run by [^.]+\. Other members: laptop\.\nMembers may use here: shell, as the admin chose/);
  assert.equal(await showing.exited, 0, showing.output);
  assert.match(showing.stderr, /Sent the token for box \(fingerprint [a-z2-7-]+\), a member of home \(version 3\)\. Members may use there: shell\./);
  assert.ok(!showing.output.includes("cnsbot1:"));
  assert.ok(has(hub, "peers", "box") && has(box, "meshes", "home"));
  // The code worked once.
  const late = await devices.device("late");
  const reused = await typeCode(late, [code]);
  assert.equal(reused.code, 3, reused.output);
  assert.match(reused.stderr, /No device is showing code/);
  assert.ok(!existsSync(path.join(late.dir, "identity.json")));
  // The bot runs as a member that laptop reaches, as far as the admin allowed.
  await devices.up(box);
  await eventually("laptop saves the bot", () => has(laptop, "peers", "box"));
  const control = await connectControl(laptop.state);
  try { await settledLink(control, "box"); } finally { control.close(); }
  const back = await devices.cli(laptop, ["run", "box", "--", "echo", "from laptop"]);
  assert.equal(back.code, 0, back.output);
  assert.equal(back.stdout, "from laptop\n");

  // Three wrong codes end it, and the mesh is as it was.
  const second = await showCode("box2", "none");
  const [room, ...words] = second.code.split("-");
  const other = WORDS.find((word) => !words.includes(word))!;
  for (let tries = 1; tries <= 3; tries++) {
    const wrong = await typeCode(late, [room!, other, words[1]!, words[2]!]);
    assert.equal(wrong.code, 3, wrong.output);
  }
  assert.equal(await second.showing.exited, 3, second.showing.output);
  assert.match(second.showing.stderr, /typed wrong 3 times, so it no longer works\. Run cns mesh token --code again .* box2 was not added\./);
  assert.ok(!has(hub, "peers", "box2") && !existsSync(path.join(late.dir, "identity.json")));
  const listed = JSON.parse((await devices.cli(hub, ["mesh", "list", "home", "--json"])).stdout) as Array<{ version: number; members: Array<{ name: string }> }>;
  assert.equal(listed[0]!.version, 3);
  assert.ok(!listed[0]!.members.some((member) => member.name === "box2"));
});

test("unpairing on mesh removal will not break another mesh's pairing", async (t) => {
  const devices = await testDevices(t, "cns-mesh-unpair-");
  const hub = await devices.device("hub");
  const mesh = (...args: string[]) => devices.cli(hub, ["mesh", ...args, "--state", hub.state]);
  for (const name of ["home", "work"]) assert.equal((await mesh("create", name)).code, 0);
  assert.equal((await mesh("token", "home", "ci", "--allow", "none")).code, 0);
  assert.equal((await mesh("add", "work", "ci")).code, 0);
  const blocked = await mesh("remove", "home", "ci", "--unpair");
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /also listed in.*work/);
  assert.ok(existsSync(path.join(hub.dir, "peers", "ci")));
  // The failed command changed neither list. Dropping membership alone is still allowed.
  assert.equal((await mesh("remove", "home", "ci")).code, 0);
  assert.equal((await mesh("remove", "work", "ci", "--unpair")).code, 0);
  assert.equal((await mesh("token", "home", "ci", "--allow", "none")).code, 0);
});
