import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { connectControl } from "./commands/daemon.js";
import { settledLink, testDevices, type TestDevice } from "./test-support.js";

/** Wait until `check` holds, as lists and links take a moment to reach every daemon. */
async function eventually(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("one reusable token starts any number of sandboxes under their own names, with the admin off, until it is revoked", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-sandbox-");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [hub, laptop]) await devices.up(device);
  await devices.pair(hub, laptop);
  const mesh = (device: TestDevice, args: string[]) => devices.cli(device, ["mesh", ...args, ...args[0] === "list" ? [] : ["--state", device.state]]);
  const has = (device: TestDevice, kind: "peers" | "meshes", name: string) => existsSync(path.join(device.dir, kind, name));
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal((await mesh(hub, ["add", "home", "laptop"])).code, 0);
  assert.equal((await mesh(laptop, ["join", "home", "--via", "hub", "--allow", "shell"])).code, 0);

  // The admin lists a token, not a device, and prints it alone on stdout.
  const coded = await mesh(hub, ["token", "home", "sandbox", "--reusable", "--allow", "shell", "--code"]);
  assert.equal(coded.code, 1);
  assert.match(coded.stderr, /A reusable token is for scripts/);
  const minted = await mesh(hub, ["token", "home", "sandbox", "--reusable", "--allow", "shell", "--limit", "shell"]);
  assert.equal(minted.code, 0, minted.output);
  assert.match(minted.stdout, /^cnsbot2:[A-Za-z0-9_-]+\n$/);
  assert.match(minted.stderr, /Reusable token sandbox for the mesh home \(version 3\)\. Members may use on each sandbox: shell; each may use at most shell on them\./);
  assert.match(minted.stderr, /CNS_TOKEN="\$CNS_TOKEN" CNS_NAME=SANDBOX_ID sh/);
  const token = minted.stdout.trim();
  // hub keeps no copy of the token's key; it names no device either.
  assert.ok(!(await readFile(path.join(hub.dir, "meshes", "home"), "utf8")).includes(token.slice(20, 60)));
  assert.ok(!has(hub, "peers", "sandbox"));
  const listed = async (device: TestDevice) => JSON.parse((await mesh(device, ["list", "home", "--json"])).stdout)[0] as {
    version: number; tokens: Array<{ name: string }>; sandboxes: Array<{ name: string; token: string }>; sandbox: { name: string; token: string } | null;
  };
  await eventually("laptop takes the list with the token", async () => (await listed(laptop)).tokens.some((entry) => entry.name === "sandbox"));

  const peersOf = async (device: TestDevice) => JSON.parse((await devices.cli(device, ["peers", "--json"])).stdout) as Array<{ name: string; mesh: string | null; grants: string[] }>;
  // Two machines start with the same token, each under its own name; each makes its own key.
  const one = await devices.device("one", { CNS_TOKEN: token, CNS_NAME: "sb-1" });
  await devices.up(one);
  assert.deepEqual((await listed(one)).sandbox, { name: "sb-1", token: "sandbox" });
  // A sandbox is paired with nobody: it keeps a record of every member, the admin too (under the name the admin gave itself).
  assert.deepEqual((await peersOf(one)).map((peer) => peer.mesh), ["home", "home"]);
  assert.ok(has(one, "peers", "laptop"));
  await eventually("laptop admits sb-1", () => has(laptop, "peers", "sb-1"));
  await eventually("hub admits sb-1", () => has(hub, "peers", "sb-1"));
  const ran = await devices.cli(one, ["run", "laptop", "--", "echo", "from sb-1"]);
  assert.equal(ran.code, 0, ran.output);
  assert.equal(ran.stdout, "from sb-1\n");
  const control = await connectControl(laptop.state);
  try { await settledLink(control, "sb-1"); } finally { control.close(); }
  const back = await devices.cli(laptop, ["run", "sb-1", "--", "echo", "from laptop"]);
  assert.equal(back.code, 0, back.output);
  assert.equal(back.stdout, "from laptop\n");
  // What laptop allows members, within the token's limit; nothing on the admin, as for a bot.
  assert.deepEqual((await peersOf(laptop)).find((peer) => peer.name === "sb-1")?.grants, ["shell"]);
  assert.deepEqual((await peersOf(hub)).find((peer) => peer.name === "sb-1")?.grants, []);
  // The admin lets sandboxes in only when it says so, with cns mesh allow there, within the token's limit; --grant is a one-bot token's.
  const granted = await mesh(hub, ["token", "home", "other", "--reusable", "--grant", "all"]);
  assert.equal(granted.code, 1);
  assert.match(granted.stderr, /--grant is for a one-bot token\. Sandboxes get on this device what cns mesh allow home GRANTS sets here/);
  const opened = await mesh(hub, ["allow", "home", "all"]);
  assert.equal(opened.code, 0, opened.output);
  assert.match(opened.stdout, /^Sandboxes of the mesh home may use here: shell, files, sessions, within each token's limit\. Members and bots reach this device through their pairings/);
  await eventually("hub lets sb-1 use its shell", async () => (await peersOf(hub)).find((peer) => peer.name === "sb-1")?.grants.join() === "shell");
  const adminHere = (await peersOf(one)).find((peer) => peer.name !== "laptop")!.name;
  const onHub = await devices.cli(one, ["run", adminHere, "--", "echo", "on hub"]);
  assert.equal(onHub.code, 0, onHub.output);
  assert.equal(onHub.stdout, "on hub\n");
  assert.match((await mesh(hub, ["list", "home"])).stdout, /^home: run by this device, version 3; sandboxes may use here: shell, files, sessions\n/);

  // The admin can be off: the second sandbox joins through laptop alone.
  assert.equal((await devices.cli(hub, ["stop", "--state", hub.state])).code, 0);
  const two = await devices.device("two", { CNS_TOKEN: token, CNS_NAME: "sb-2" });
  await devices.up(two);
  await eventually("laptop admits sb-2", () => has(laptop, "peers", "sb-2"));
  const second = await devices.cli(laptop, ["run", "sb-2", "--", "echo", "from laptop"]);
  assert.equal(second.code, 0, second.output);
  assert.deepEqual((await listed(laptop)).sandboxes.map((entry) => [entry.name, entry.token]).sort(), [["sb-1", "sandbox"], ["sb-2", "sandbox"]]);

  // Names tell sandboxes apart: one already online keeps its name, and a member's is never given.
  const twin = await devices.device("twin", { CNS_TOKEN: token, CNS_NAME: "sb-1" });
  const clash = await devices.cli(twin, ["run", "laptop", "--", "true"]);
  assert.notEqual(clash.code, 0, clash.output);
  assert.match(clash.stderr, /Another device named sb-1 that joined with this token is online here/);
  const squatter = await devices.device("squatter", { CNS_TOKEN: token, CNS_NAME: "laptop" });
  const squatted = await devices.cli(squatter, ["run", "laptop", "--", "true"]);
  assert.match(squatted.stderr, /laptop is the name of a member of the mesh home/);
  // A sandbox keeps the name it started with, and a device that is one already is never made one.
  const renamed = await devices.cli({ ...one, env: { ...one.env, CNS_NAME: "other" } }, ["peers"]);
  assert.equal(renamed.code, 1);
  assert.match(renamed.stderr, /joined the mesh home as sb-1, not other/);
  const person = await devices.cli({ ...laptop, env: { ...laptop.env, CNS_TOKEN: token } }, ["peers"]);
  assert.equal(person.code, 1);
  assert.match(person.stderr, /makes this machine a sandbox of the mesh home, but it is already a cns device/);
  const badName = await devices.device("bad", { CNS_TOKEN: token, CNS_NAME: "no spaces" });
  assert.match((await devices.cli(badName, ["peers"])).stderr, /CNS_NAME is "no spaces"/);
  assert.ok(!existsSync(path.join(badName.dir, "identity.json")));

  // Sandboxes read what members set for the whole mesh, and set nothing.
  const set = await devices.cli(laptop, ["secret", "set", "home:API_KEY", "--state", laptop.state], "s3cret\n");
  assert.equal(set.code, 0, set.output);
  await eventually("sb-1 gets the secret", async () => (await devices.cli(one, ["secret", "get", "home:API_KEY"])).stdout === "s3cret");
  const sets = await devices.cli(one, ["secret", "set", "home:OTHER", "--state", one.state], "x\n");
  assert.equal(sets.code, 1);
  assert.match(sets.stderr, /This device is a sandbox of the mesh home: it reads the secrets members set there, and sets none/);
  const forOne = await devices.cli(laptop, ["secret", "set", "home:ONLY", "--device", "sb-1", "--state", laptop.state], "x\n");
  assert.equal(forOne.code, 1);
  assert.match(forOne.stderr, /sb-1 is a sandbox of the mesh home: it reads only what is set for the whole mesh/);

  // Removing a sandbox from the mesh is the token's: the admin names it, and every sandbox goes.
  assert.equal((await devices.up(hub, hub.port)) !== undefined, true);
  const one_ = await mesh(hub, ["remove", "home", "sb-1"]);
  assert.equal(one_.code, 1);
  assert.match(one_.stderr, /sb-1 is a sandbox of the token sandbox, not a member of the mesh home/);
  const revoked = await mesh(hub, ["remove", "home", "sandbox"]);
  assert.equal(revoked.code, 0, revoked.output);
  assert.match(revoked.stdout, /Revoked the token sandbox of the mesh home \(version 4\)\. Members drop every sandbox it made/);
  await eventually("laptop drops both sandboxes", () => !has(laptop, "peers", "sb-1") && !has(laptop, "peers", "sb-2"));
  await eventually("sb-1 leaves the mesh", () => !has(one, "meshes", "home"));
  const gone = await devices.device("gone", { CNS_TOKEN: token, CNS_NAME: "sb-3" });
  const refused = await devices.cli(gone, ["run", "laptop", "--", "true"]);
  assert.notEqual(refused.code, 0, refused.output);
  assert.match(refused.stderr, /no longer lists the token this device joined with/);
});
