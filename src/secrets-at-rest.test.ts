import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openHeld } from "./commands/secret-open.js";
import { makePrivateDirectory } from "./config.js";
import { generateIdentity, type Identity } from "./identity.js";
import { firstList, nextList, signList, type MemberList, type MeshState } from "./mesh.js";
import { secretFiles, secretInboxFiles } from "./peer-files.js";
import { LOCKED, rules } from "./protect-rules.js";
import { dropForReset, finishProtect, holdSecretsHere, onlyHere, protectState, SecretsLock, storedAtRest } from "./secrets-at-rest.js";
import { newSecretsKey, openVersionKey, readKeyFile, sealVersionKey, wrapPrivateKey, writeKeyFile, type KeyFile } from "./secrets-key.js";
import { heldSecrets, identityAtRest, keepSecret, openSecret, sealSecret, sealTo, secretsFor, takeSecrets, withIdentityKey, type SecretCopy } from "./secrets.js";
import { secureReady } from "./secure.js";

/*
 * The scenarios of specs/protect.qnt against the real files, keys and daemon lock: protectTest and
 * lockedReadsNothingTest (the first test), stoppedHalfwayTest (the second), arrivesWhileLockedTest
 * and badCopyWhileLockedTest (the third), timerTest (the fourth), unprotectTest and resetTest.
 * src/protect-e2e.test.ts runs them again through the commands and a daemon.
 */

const admin = generateIdentity();
const laptop = generateIdentity();
const studio = generateIdentity();
const NOW = Date.parse("2026-12-01T12:00:00Z");
const HOUR = 3_600_000;
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
const value = (words: string) => new TextEncoder().encode(words);

/** The mesh home: the admin, laptop and studio. */
function home(): MeshState {
  let list: MemberList = firstList("home", { key: admin.publicKey, name: "admin" }, NOW);
  list = nextList(list, (current) => [current[0]!, { key: laptop.publicKey, name: "laptop" }, { key: studio.publicKey, name: "studio" }], NOW);
  return { name: "home", admin: admin.publicKey, allow: [], signed: signList(list, admin), list };
}
const states = [home()];
const fields = (name: string, version: number, device?: Identity) => ({ mesh: "home", admin: admin.publicKey, name, ...device ? { device: device.publicKey } : {}, version, setAt: new Date(NOW).toISOString() });

/** Each device keeps its files in a configuration folder of its own; `on` runs with one. */
async function devices(t: test.TestContext) {
  await secureReady();
  const root = await mkdtemp(path.join(os.tmpdir(), "cns-at-rest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = new Map<Identity, string>();
  const dirOf = (device: Identity) => {
    if (!dirs.has(device)) { dirs.set(device, path.join(root, String(dirs.size))); makePrivateDirectory(dirs.get(device)!); }
    return dirs.get(device)!;
  };
  function on<T>(device: Identity | string, use: () => T): T {
    const saved = process.env.CNS_CONFIG_DIR;
    process.env.CNS_CONFIG_DIR = typeof device === "string" ? device : dirOf(device);
    try { return use(); } finally { if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved; }
  }
  return { on, dirOf, root };
}

/** What `device` reads for `name` with `atRest`, or the error it gets. */
const read = (device: Identity, name: string, atRest = identityAtRest(device)) => {
  const held = heldSecrets(device.publicKey, states).find(({ record }) => record.name === name && record.value);
  if (!held) return "none";
  try { return text(openSecret(device, held, atRest)); } catch (error) { return (error as Error).message; }
};
/** How each secret's copy on disk holds its key: identity, locked, or none for a removal. */
const forms = () => Object.fromEntries(heldSecrets(studio.publicKey, states).map(({ record, copy }) => [`${record.name}@${record.version}`, copy.key ? "identity" : copy.locked ? "locked" : "none"]));
/** Every rule of the model holds for what is on disk now. */
const holds = (memory?: Parameters<typeof protectState>[1]) => {
  const state = protectState(readKeyFile(), memory);
  for (const [name, rule] of Object.entries(rules)) assert.ok(rule(state), `${name} holds on disk`);
};

/** Begin protect as the command does: the key file, synced, before anything else. Returns the private half. */
function beginProtect(): string {
  const pair = newSecretsKey();
  writeKeyFile({ v: 1, phase: "protecting", publicKey: pair.publicKey, createdAt: new Date(NOW).toISOString(), from: "variable" });
  return pair.privateKey;
}
const lockFor = (device: Identity, options: Partial<ConstructorParameters<typeof SecretsLock>[1]> = {}) => new SecretsLock(device, { states: () => states, env: {}, ...options });
/** A copy `owner` set, as `owner` would send it to `reader`'s secrets key, or with a key that opens nothing. */
function sealedToKey(owner: Identity, copy: SecretCopy, publicKey: string, good = true): SecretCopy {
  const locked = good ? withIdentityKey(owner, copy, (key) => sealVersionKey(publicKey, key)) : sealVersionKey(publicKey, new Uint8Array(32).fill(7));
  return { text: copy.text, sig: copy.sig, locked };
}

test("protect seals every copy to the secrets key; locked, nothing on disk opens, the identity key included", async (t) => {
  const { on, dirOf, root } = await devices(t);
  const privateKey = on(studio, () => {
    keepSecret(sealSecret(studio, fields("API_KEY", 1), value("fake-one")));
    keepSecret(sealSecret(studio, fields("GONE", 1)));
    const key = beginProtect();
    holds();
    assert.deepEqual(finishProtect(studio), { sealed: 1, dropped: 0 });
    assert.equal(readKeyFile()!.phase, "protected");
    assert.deepEqual(forms(), { "API_KEY@1": "locked", "GONE@1": "none" });
    holds();
    return key;
  });
  // A copy of the folder, identity key and key file included, opens nothing.
  const copied = path.join(root, "copied");
  cpSync(dirOf(studio), copied, { recursive: true });
  on(copied, () => {
    assert.equal(read(studio, "API_KEY"), "The secret carries no key for this device.");
    assert.equal(read(studio, "API_KEY", lockFor(studio).atRest()), LOCKED);
  });
  for (const file of readdirSync(path.join(copied, "secrets"))) assert.ok(!readFileSync(path.join(copied, "secrets", file), "utf8").includes("fake-one"));

  // Unlocked with the right key it reads; locked again, not.
  on(studio, () => {
    const lock = lockFor(studio);
    assert.throws(() => lock.unlock(newSecretsKey().privateKey, HOUR), /not this device's secrets key/);
    assert.equal(lock.status().unlocked, false);
    lock.unlock(privateKey, HOUR);
    assert.equal(read(studio, "API_KEY", lock.atRest()), "fake-one");
    const held = heldSecrets(studio.publicKey, states).find(({ record }) => record.name === "API_KEY")!;
    assert.equal(text(lock.open(held, "get")), "fake-one");
    holds({ unlocked: true, unlockedAt: Date.now(), limit: HOUR, opened: new Set([held.id]) });
    lock.lock();
    lock.lock();
    assert.throws(() => lock.open(held, "get"), (error: Error) => error.message === LOCKED);
    assert.equal(read(studio, "API_KEY", lock.atRest()), LOCKED);
  });
});

test("a protect stopped after any step goes on from there, and loses nothing", async (t) => {
  const { on } = await devices(t);
  on(studio, () => {
    for (const name of ["A", "B", "C"]) keepSecret(sealSecret(studio, fields(name, 1), value(`fake-${name}`)));
    const privateKey = beginProtect();
    const lock = lockFor(studio);
    // Stopped after the key file: reads are refused already, and nothing is lost.
    holds();
    assert.equal(read(studio, "A", lock.atRest()), LOCKED);
    // Stopped after one copy was sealed again, as finishProtect does it.
    const one = heldSecrets(studio.publicKey, states).find(({ record }) => record.name === "A")!;
    secretFiles.rewrite(one.id, JSON.stringify(storedAtRest(studio, one.copy)) + "\n");
    holds();
    assert.deepEqual(forms(), { "A@1": "locked", "B@1": "identity", "C@1": "identity" });
    // A secret set meanwhile goes to the secrets key at once, which needs no unlock.
    keepSecret(storedAtRest(studio, sealSecret(studio, fields("D", 1), value("fake-D"))));
    assert.equal(forms()["D@1"], "locked");
    // Run again: the rest.
    assert.deepEqual(finishProtect(studio), { sealed: 2, dropped: 0 });
    assert.deepEqual(forms(), { "A@1": "locked", "B@1": "locked", "C@1": "locked", "D@1": "locked" });
    // Stopped after every copy, before the phase: run again, it only marks it.
    writeKeyFile({ ...readKeyFile()!, phase: "protecting" });
    assert.deepEqual(finishProtect(studio), { sealed: 0, dropped: 0 });
    assert.throws(() => finishProtect(studio), /not under way/);
    holds();
    lock.unlock(privateKey, HOUR);
    for (const name of ["A", "B", "C", "D"]) assert.equal(read(studio, name, lock.atRest()), `fake-${name}`);
  });
});

test("locked, what arrives is checked and kept when it can be, and the rest waits for the unlock", async (t) => {
  const { on } = await devices(t);
  const privateKey = on(studio, () => {
    const key = beginProtect();
    finishProtect(studio);
    return key;
  });
  const publicKey = on(studio, () => readKeyFile()!.publicKey);
  on(laptop, () => keepSecret(sealSecret(laptop, fields("API_KEY", 1), value("fake-one"))));
  const offered = on(laptop, () => secretsFor(studio.publicKey, laptop, states));
  on(studio, () => {
    const lock = lockFor(studio);
    // Sealed to the identity: checked now and kept, sealed to the secrets key.
    assert.equal(takeSecrets(laptop.publicKey, studio, states, offered, lock.atRest()).length, 1);
    assert.deepEqual(forms(), { "API_KEY@1": "locked" });
    // Locked, studio passes nothing on that needs its key.
    assert.deepEqual(secretsFor(admin.publicKey, studio, states, lock.atRest()), []);
    holds();
  });
  // Version 2 comes sealed to studio's secrets key, twice, and a version 3 whose key opens nothing.
  const two = on(laptop, () => { const copy = sealSecret(laptop, fields("API_KEY", 2), value("fake-two")); keepSecret(copy); return copy; });
  const three = on(laptop, () => sealSecret(laptop, fields("API_KEY", 3), value("fake-three")));
  on(studio, () => {
    const lock = lockFor(studio, { states: () => states });
    const atRest = lock.atRest();
    assert.deepEqual(takeSecrets(laptop.publicKey, studio, states, [sealedToKey(laptop, two, publicKey)], atRest), []);
    assert.deepEqual(takeSecrets(laptop.publicKey, studio, states, [sealedToKey(laptop, two, publicKey)], atRest), []);
    assert.deepEqual(takeSecrets(laptop.publicKey, studio, states, [sealedToKey(laptop, three, publicKey, false)], atRest), []);
    // Sealed to a key studio never had: dropped.
    assert.deepEqual(takeSecrets(laptop.publicKey, studio, states, [sealedToKey(laptop, three, newSecretsKey().publicKey)], atRest), []);
    assert.equal(secretInboxFiles.names().length, 3, "two copies of version 2 that differ, one of version 3");
    assert.equal(lock.status().waiting, 3);
    // What waits replaces nothing.
    assert.deepEqual(forms(), { "API_KEY@1": "locked" });
    holds();
    lock.unlock(privateKey, HOUR);
    // Checked at the unlock: version 3 does not open, so version 2 is kept.
    assert.equal(secretInboxFiles.names().length, 0);
    assert.equal(read(studio, "API_KEY", lock.atRest()), "fake-two");
    assert.deepEqual(forms(), { "API_KEY@2": "locked" });
    // Unlocked, it passes copies on, sealed to the reader.
    const passed = secretsFor(admin.publicKey, studio, states, lock.atRest());
    assert.equal(passed.length, 1);
    assert.ok(passed[0]!.key && !passed[0]!.locked);
    holds({ unlocked: true, unlockedAt: Date.now(), limit: HOUR, opened: new Set() });
  });
});

test("unlocking calls back to pass on what waited, and the timer locks", async (t) => {
  const { on } = await devices(t);
  const privateKey = on(studio, () => { const key = beginProtect(); finishProtect(studio); return key; });
  let unlocked = 0;
  const lock = on(studio, () => lockFor(studio, { unlocked: () => { unlocked++; } }));
  on(studio, () => lock.unlock(privateKey, 50));
  assert.equal(unlocked, 1);
  assert.equal(on(studio, () => lock.status()).unlocked, true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(on(studio, () => lock.status()).unlocked, false);
  // A machine that slept past the time: the next look locks, before the timer runs.
  let now = NOW;
  const sleepy = on(studio, () => lockFor(studio, { now: () => now }));
  on(studio, () => sleepy.unlock(privateKey, HOUR));
  now += HOUR;
  assert.equal(on(studio, () => sleepy.status()).unlocked, false);
  sleepy.lock();
});

test("the daemon takes CNS_SECRETS_KEY out of its environment, and unlocks with it only when it is this device's", async (t) => {
  const { on } = await devices(t);
  const privateKey = on(studio, () => { const key = beginProtect(); finishProtect(studio); return key; });
  const said: string[] = [];
  const env: NodeJS.ProcessEnv = { CNS_SECRETS_KEY: privateKey, OTHER: "kept" };
  const lock = on(studio, () => new SecretsLock(studio, { states: () => states, env, say: (message) => said.push(message) }));
  assert.deepEqual(env, { OTHER: "kept" });
  on(studio, () => lock.start());
  const status = on(studio, () => lock.status());
  assert.deepEqual([status.unlocked, status.until, status.fromVariable], [true, null, true]);
  lock.lock();
  const other = newSecretsKey().privateKey;
  const wrong = on(studio, () => new SecretsLock(studio, { states: () => states, env: { CNS_SECRETS_KEY: other }, say: (message) => said.push(message) }));
  on(studio, () => wrong.start());
  assert.equal(on(studio, () => wrong.status()).unlocked, false);
  assert.match(said.at(-1)!, /is not this device's secrets key/);
  // No message carries a key.
  assert.ok(said.every((message) => !message.includes(privateKey) && !message.includes(other)));
});

test("a key kept in CNS_SECRETS_KEY is handed on once, for a restart, with its unlock's end; a passphrase device's never is", async (t) => {
  const { on } = await devices(t);
  const privateKey = on(studio, () => { const key = beginProtect(); finishProtect(studio); return key; });
  const said: string[] = [];
  const lock = on(studio, () => new SecretsLock(studio, { states: () => states, env: { CNS_SECRETS_KEY: privateKey }, say: (message) => said.push(message), now: () => NOW }));
  on(studio, () => lock.start());
  assert.deepEqual(on(studio, () => lock.handOver()), { privateKey, until: null });
  // The daemon that handed it on holds it no more, and has nothing left to hand on.
  assert.equal(on(studio, () => lock.status()).unlocked, false);
  assert.equal(on(studio, () => lock.handOver()), undefined);
  on(studio, () => lock.unlock(privateKey, HOUR));
  assert.deepEqual(on(studio, () => lock.handOver()), { privateKey, until: NOW + HOUR });
  assert.ok(said.every((message) => !message.includes(privateKey)));

  // Under a passphrase, the opened key stays where it is.
  const other = generateIdentity();
  const passphraseKey = on(other, () => {
    const pair = newSecretsKey();
    writeKeyFile({ v: 1, phase: "protected", publicKey: pair.publicKey, createdAt: new Date(NOW).toISOString(), from: "passphrase", wrapped: wrapPrivateKey(pair.privateKey, new TextEncoder().encode("fake-passphrase")) });
    return pair.privateKey;
  });
  const held = on(other, () => lockFor(other));
  on(other, () => held.unlock(passphraseKey, HOUR));
  assert.equal(on(other, () => held.handOver()), undefined);
  assert.equal(on(other, () => held.status()).unlocked, true);
  held.lock();
});

test("reads in the daemon's process go through its lock; a device not protected reads as before", async (t) => {
  const { on } = await devices(t);
  on(studio, () => keepSecret(sealSecret(studio, fields("API_KEY", 1), value("fake-one"))));
  const held = () => heldSecrets(studio.publicKey, states).find(({ record }) => record.name === "API_KEY")!;
  assert.equal(text(await on(studio, () => openHeld(studio, held(), "get"))), "fake-one");
  const privateKey = on(studio, () => { const key = beginProtect(); finishProtect(studio); return key; });
  const lock = lockFor(studio);
  holdSecretsHere(lock);
  t.after(() => holdSecretsHere(undefined));
  await assert.rejects(on(studio, () => openHeld(studio, held(), "get")), (error: Error) => error.message === LOCKED);
  on(studio, () => lock.unlock(privateKey, HOUR));
  assert.equal(text(await on(studio, () => openHeld(studio, held(), "get"))), "fake-one");
  lock.lock();
});

test("unprotect needs the device unlocked, goes on when stopped, and leaves every copy sealed to the identity", async (t) => {
  const { on } = await devices(t);
  on(studio, () => {
    for (const name of ["A", "B"]) keepSecret(sealSecret(studio, fields(name, 1), value(`fake-${name}`)));
    const privateKey = beginProtect();
    finishProtect(studio);
    const lock = lockFor(studio);
    assert.throws(() => lock.unprotect(), (error: Error) => error.message === LOCKED);
    assert.equal(readKeyFile()!.phase, "protected", "refused before anything changed");
    lock.unlock(privateKey, HOUR);
    // Stopped after one copy, as unprotect leaves it: the key file says so.
    writeKeyFile({ ...readKeyFile()!, phase: "unprotecting" });
    const one = heldSecrets(studio.publicKey, states).find(({ record }) => record.name === "A")!;
    const versionKey = openVersionKey(privateKey, one.copy.locked!);
    secretFiles.rewrite(one.id, JSON.stringify({ text: one.copy.text, sig: one.copy.sig, key: sealTo(versionKey, studio.publicKey) }) + "\n");
    versionKey.fill(0);
    assert.deepEqual(forms(), { "A@1": "identity", "B@1": "locked" });
    holds({ unlocked: true, unlockedAt: Date.now(), limit: HOUR, opened: new Set() });
    // Locked meanwhile, it waits for the next unlock; copies set meanwhile go to the identity.
    lock.lock();
    assert.equal(read(studio, "B", lock.atRest()), LOCKED);
    assert.throws(() => lock.unprotect(), (error: Error) => error.message === LOCKED);
    keepSecret(storedAtRest(studio, sealSecret(studio, fields("C", 1), value("fake-C"))));
    lock.unlock(privateKey, HOUR);
    assert.deepEqual(lock.unprotect(), { unsealed: 1 });
    assert.equal(readKeyFile(), undefined);
    assert.equal(lock.status().unlocked, false);
    assert.deepEqual(forms(), { "A@1": "identity", "B@1": "identity", "C@1": "identity" });
    for (const name of ["A", "B", "C"]) assert.equal(read(studio, name), `fake-${name}`);
    holds();
  });
});

test("reset drops what was sealed to the old key, and names first what only this device could read", async (t) => {
  const { on } = await devices(t);
  on(laptop, () => keepSecret(sealSecret(laptop, fields("SHARED", 1), value("fake-shared"))));
  const offered = () => on(laptop, () => secretsFor(studio.publicKey, laptop, states));
  on(studio, () => {
    assert.equal(takeSecrets(laptop.publicKey, studio, states, offered()).length, 1);
    keepSecret(sealSecret(studio, fields("MINE", 1, studio), value("fake-mine")));
    beginProtect();
    finishProtect(studio);
    assert.deepEqual(onlyHere(studio.publicKey, states), ["home:MINE"]);
    assert.equal(dropForReset(), 2);
    assert.deepEqual(forms(), {});
    const pair = newSecretsKey();
    const key: KeyFile = { ...readKeyFile()!, publicKey: pair.publicKey, phase: "protecting" };
    writeKeyFile(key);
    assert.deepEqual(finishProtect(studio), { sealed: 0, dropped: 0 });
    holds();
    // What another device reads comes again, sealed to the new key.
    const lock = lockFor(studio);
    assert.equal(takeSecrets(laptop.publicKey, studio, states, offered(), lock.atRest()).length, 1);
    assert.deepEqual(forms(), { "SHARED@1": "locked" });
    lock.unlock(pair.privateKey, HOUR);
    assert.equal(read(studio, "SHARED", lock.atRest()), "fake-shared");
    assert.equal(read(studio, "MINE", lock.atRest()), "none");
    lock.lock();
  });
});
