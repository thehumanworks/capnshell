import assert from "node:assert/strict";
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { cnsAt, holdsCommit, testDevices, type TestDevice } from "./test-support.js";

// Which key the members of a mesh seal to for a protected device (specs/trust.qnt,
// docs/adr/0031-a-second-key-for-secrets.md), through the commands and daemons: the admin
// endorses the first key by itself, a new key waits for cns secret trust, an older endorsement is
// not taken back, and a member on an older cns seals to the identity key. Fake passphrases and
// values; no test prints a key or a value.

const posix = process.platform !== "win32";
const PASSPHRASE = "fake-passphrase-trust";
const AGAIN = "fake-passphrase-reset";
/** A release from before secrets keys were announced, whose tag CI fetches (test.yml). */
const OLDER = "v2.34.0";
const olderHeld = holdsCommit(OLDER);
const FINGERPRINT = /second key, ([0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4})\./;

/** Wait until `check` holds. */
async function eventually(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

type Devices = Awaited<ReturnType<typeof testDevices>>;

/**
 * hub, the admin of the mesh home, with laptop and studio in it. Each daemon keeps its state
 * where commands without --state look, under HOME, as on a real machine. `older` runs studio.
 */
async function meshOfThree(t: test.TestContext, prefix: string, older?: string[]) {
  const devices = await testDevices(t, prefix);
  const device = async (name: string) => {
    const made = await devices.device(name);
    made.state = path.join(made.dir, ".cns", "daemon.json");
    return made;
  };
  const hub = await device("hub");
  const laptop = await device("laptop");
  const studio = await device("studio");
  await devices.up(hub);
  await devices.up(laptop);
  await devices.up(studio, undefined, older);
  await devices.pair(hub, laptop);
  await devices.pair(hub, studio);
  const cli = (on: TestDevice, args: string[], input = "") => devices.cli(on, args, input, on === studio ? older : undefined);
  const ok = async (on: TestDevice, args: string[], input = "") => {
    const result = await cli(on, args, input);
    assert.equal(result.code, 0, `${on.name}: cns ${args.join(" ")}\n${result.output}`);
    return result;
  };
  await ok(hub, ["mesh", "create", "home"]);
  await ok(hub, ["mesh", "add", "home", "laptop", "studio"]);
  await ok(laptop, ["mesh", "join", "home", "--via", "hub"]);
  await ok(studio, ["mesh", "join", "home", "--via", "hub"]);
  return { devices, hub, laptop, studio, cli, ok };
}

/** What `on` keeps of the mesh home's statements: who told it what they go by for it. */
const told = (on: TestDevice): number => {
  const file = path.join(on.dir, "secrets-trust", "home");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { told: unknown[] }).told.length : 0;
};
/** The secrets key `on` seals `member`'s secrets to, by cns mesh list --json. */
async function sealsTo(devices: Devices, on: TestDevice, member: string, older?: string[]): Promise<{ secretsKey: string | null; announced: string[] }> {
  const rows = JSON.parse((await devices.cli(on, ["mesh", "list", "--json"], "", older)).stdout) as { members: { name: string; secretsKey: string | null; announced: string[] }[] }[];
  const found = rows[0]!.members.find((row) => row.name === member)!;
  return { secretsKey: found.secretsKey, announced: found.announced };
}
/** Whether `on` reads `name` as `value`. */
const reads = async (devices: Devices, on: TestDevice, name: string, value: string) => {
  const got = await devices.cli(on, ["secret", "get", "home", name]);
  return got.code === 0 && got.stdout === value;
};
/** How many copies wait on `on` for its next unlock. */
const waiting = async (devices: Devices, on: TestDevice) => (JSON.parse((await devices.cli(on, ["secret", "status", "--json"])).stdout) as { waiting: number }).waiting;

test("the admin endorses a member's first secrets key by itself; a new key waits for cns secret trust; an older endorsement is not taken back", { skip: !posix, timeout: 300000 }, async (t) => {
  const { devices, hub, laptop, studio, cli, ok } = await meshOfThree(t, "cns-trust-");
  await eventually("laptop has exchanged keys with hub and studio", () => told(laptop) === 2);

  // laptop protects: hub endorses its key by itself, and studio hears of it.
  const protectedNow = await ok(laptop, ["secret", "protect"], `${PASSPHRASE}\n`);
  const first = FINGERPRINT.exec(protectedNow.stdout)![1]!;
  assert.match(protectedNow.stderr, /home: hub, its admin, endorses this key by itself once it hears of it; members then seal what they send this device to it\./);
  assert.ok(!/has not shown/.test(protectedNow.stderr), protectedNow.stderr);
  await eventually("studio seals to laptop's key", async () => (await sealsTo(devices, studio, "laptop")).secretsKey === first);
  assert.equal((await sealsTo(devices, hub, "laptop")).secretsKey, first);
  const peers = await ok(studio, ["peers"]);
  assert.match(peers.stdout, /SECRETS KEY/);
  assert.match(peers.stdout, new RegExp(`laptop .*${first}`));
  assert.equal((JSON.parse((await ok(studio, ["peers", "--json"])).stdout) as { name: string; secretsKey: string | null }[]).find((row) => row.name === "laptop")!.secretsKey, first);

  // Locked, laptop receives what studio seals to its key, and reads it after unlock.
  await ok(laptop, ["secret", "lock"]);
  await ok(studio, ["secret", "set", "home", "STUDIO_TOKEN"], "fake-studio-1\n");
  // One copy from studio, and one from hub, which passes it on: both wait, sealed to laptop's key.
  await eventually("studio's secret waits on the locked laptop", async () => await waiting(devices, laptop) >= 1);
  assert.ok(!await reads(devices, laptop, "STUDIO_TOKEN", "fake-studio-1"));
  await ok(laptop, ["secret", "unlock"], `${PASSPHRASE}\n`);
  assert.ok(await reads(devices, laptop, "STUDIO_TOKEN", "fake-studio-1"));
  // cns secret list says which members seal to laptop's key.
  await eventually("laptop's list says both members seal to its key", async () => (await ok(laptop, ["secret", "list"])).stdout.includes(`home: this device's key ${first} is endorsed; hub, studio seal to it.`));

  // The endorsement as studio holds it now, to offer again later.
  const saved = path.join(devices.root, "studio-trust-before");
  copyFileSync(path.join(studio.dir, "secrets-trust", "home"), saved);

  // A lost passphrase: a new key, which waits for a person on hub.
  await ok(laptop, ["secret", "lock"]);
  const reset = await ok(laptop, ["secret", "protect", "--reset"], `${AGAIN}\n`);
  const second = FINGERPRINT.exec(reset.stdout)![1]!;
  assert.notEqual(second, first);
  assert.match(reset.stderr.trim().split("\n").at(-1)!, new RegExp(`^home: members seal what they send this device to the key ${first}, which it can no longer open, until a person runs on hub: cns secret trust laptop, and trusts ${second}, the key this device has now\\. Run it there, and compare the fingerprints\\.$`));
  await eventually("hub shows laptop's new key waiting", async () => (await sealsTo(devices, hub, "laptop")).announced.includes(second));
  assert.match((await ok(hub, ["mesh", "list"])).stdout, new RegExp(`laptop\\t.*secrets key ${first}\\tannounced ${second}: cns secret trust laptop`));
  // Until then, members seal to the old key: what studio sets now does not reach laptop.
  assert.equal((await sealsTo(devices, studio, "laptop")).secretsKey, first);
  await ok(studio, ["secret", "set", "home", "AFTER_RESET"], "fake-studio-2\n");
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.ok(!await reads(devices, laptop, "AFTER_RESET", "fake-studio-2"));
  assert.equal(await waiting(devices, laptop), 0);

  // cns secret trust: not without a terminal unless the key is named; then the new key is endorsed.
  const asked = await cli(hub, ["secret", "trust", "laptop"]);
  assert.equal(asked.code, 1);
  assert.match(asked.stderr, new RegExp(`laptop announced a new secrets key\\.\\n  was  ${first}\\n  now  ${second}\\n`));
  assert.match(asked.stderr, new RegExp(`cns secret trust asks at a terminal\\. Elsewhere, name the key after comparing it with the one cns secret status shows on laptop: cns secret trust laptop --key '${second}'\\.`));
  const wrong = await cli(hub, ["secret", "trust", "laptop", "--key", "0000 0000 0000"]);
  assert.match(wrong.stderr, new RegExp(`laptop has not announced a key with that fingerprint, 0000 0000 0000, other than its endorsed one\\. It announced since: ${second}\\.`));
  const trusted = await ok(hub, ["secret", "trust", "laptop", "--key", second]);
  assert.match(trusted.stdout, new RegExp(`^Trusted ${second} for laptop in the mesh home \\(endorsement 2\\)\\.`));
  await eventually("studio seals to laptop's new key", async () => (await sealsTo(devices, studio, "laptop")).secretsKey === second);
  await eventually("laptop reads what studio set after the reset", () => reads(devices, laptop, "AFTER_RESET", "fake-studio-2"));
  assert.match((await ok(hub, ["secret", "trust", "laptop"])).stdout, new RegExp(`laptop's secrets key in home is ${second}, trusted by a person .*; it has announced no other since\\.`));

  // studio comes back with its older file, as from a backup: it offers the older endorsement, which nobody takes, and hears the newer one back.
  await ok(studio, ["stop", "--state", studio.state]);
  copyFileSync(saved, path.join(studio.dir, "secrets-trust", "home"));
  assert.equal((await sealsTo(devices, studio, "laptop")).secretsKey, first);
  await devices.up(studio, studio.port);
  await eventually("studio hears the newer endorsement again", async () => (await sealsTo(devices, studio, "laptop")).secretsKey === second);
  assert.equal((await sealsTo(devices, hub, "laptop")).secretsKey, second);
  assert.equal((await sealsTo(devices, laptop, "this device")).secretsKey, second);

  // unprotect: members seal to the old key until a person trusts "no key".
  const unprotected = await ok(laptop, ["secret", "unprotect"]);
  assert.match(unprotected.stderr.trim().split("\n").at(-1)!, new RegExp(`^home: members seal what they send this device to its secrets key ${second}, which it no longer has, so it cannot open what they send until a person runs on hub: cns secret trust laptop\\. That makes them seal to its identity key again\\.$`));
  await eventually("hub shows laptop's announcement of no key", async () => (await sealsTo(devices, hub, "laptop")).announced.includes("none"));
  await ok(hub, ["secret", "trust", "laptop", "--key", "none"]);
  await eventually("studio seals to laptop's identity key again", async () => (await sealsTo(devices, studio, "laptop")).secretsKey === null);
  await ok(studio, ["secret", "set", "home", "AFTER_UNPROTECT"], "fake-studio-3\n");
  await eventually("laptop reads what studio set after unprotect", () => reads(devices, laptop, "AFTER_UNPROTECT", "fake-studio-3"));
  // No key file, value or passphrase in any statement a device keeps.
  for (const on of [hub, laptop, studio]) {
    const kept = readdirSync(path.join(on.dir, "secrets-trust")).map((file) => readFileSync(path.join(on.dir, "secrets-trust", file), "utf8")).join("\n");
    for (const secret of ["fake-studio", PASSPHRASE, AGAIN]) assert.ok(!kept.includes(secret));
  }
});

test("a member on an older cns seals to the identity key: protect names it, and the protected device seals what arrives from it to its own key", {
  skip: !posix ? true : !olderHeld && !process.env.CI ? `this clone's history does not hold ${OLDER}: git fetch --depth=1 origin tag ${OLDER}` : false,
  timeout: 300000,
}, async (t) => {
  assert.ok(olderHeld, `${OLDER} is not in this clone's history: fetch it with git fetch --depth=1 origin tag ${OLDER}, as test.yml does`);
  const prefix = "cns-trust-older-";
  const probe = await testDevices(t, `${prefix}cns-`);
  const older = await cnsAt(probe.root, OLDER);
  const { devices, hub, laptop, studio, ok } = await meshOfThree(t, prefix, older);
  // laptop and hub exchange keys; studio, on the older cns, answers nothing.
  await eventually("laptop has exchanged keys with hub", () => told(laptop) === 1);

  const protectedNow = await ok(laptop, ["secret", "protect"], `${PASSPHRASE}\n`);
  const key = FINGERPRINT.exec(protectedNow.stdout)![1]!;
  assert.match(protectedNow.stderr, /home: studio has not shown that it runs a cns that seals to secrets keys \(an older cns, or not linked since this one started\), so it seals what it sends this device to its identity key: cns upgrade studio\./);
  await eventually("hub endorses laptop's key", async () => (await sealsTo(devices, hub, "laptop")).secretsKey === key);

  // studio, older, seals to laptop's identity; laptop checks the copy and seals it to its own key at once.
  await ok(studio, ["secret", "set", "home", "OLD_TOKEN"], "fake-older-1\n");
  await eventually("laptop reads what the older studio set", () => reads(devices, laptop, "OLD_TOKEN", "fake-older-1"));
  const forms = readdirSync(path.join(laptop.dir, "secrets")).map((file) => JSON.parse(readFileSync(path.join(laptop.dir, "secrets", file), "utf8")) as { key?: string; locked?: unknown });
  assert.ok(forms.length > 0 && forms.every((copy) => copy.locked !== undefined && copy.key === undefined));
  const listed = await ok(laptop, ["secret", "list"]);
  assert.match(listed.stdout, new RegExp(`home: this device's key ${key} is endorsed; hub seals to it; to its identity key still: studio \\(an older cns, or not linked since\\)\\.`));
  // The older cns lists the mesh as before: it knows nothing of secrets keys.
  assert.equal((await devices.cli(studio, ["mesh", "list"], "", older)).code, 0);
});
