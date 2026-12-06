import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { makePrivateDirectory } from "./config.js";
import {
  checkPassphrase, isPairOf, isProtected, keyFingerprint, keyFromVariable, newSecretsKey, openVersionKey, openWithPassphrase, protection, readKeyFile, removeKeyFile,
  sealVersionKey, unwrapPrivateKey, wrapPrivateKey, writeKeyFile, type KeyFile,
} from "./secrets-key.js";
import { secureReady } from "./secure.js";

// Fake passphrases, for these tests only.
const passphrase = new TextEncoder().encode("fake passphrase one");
const wrong = new TextEncoder().encode("fake passphrase two");

/** Run `use` with a configuration folder of its own. */
async function inFolder(t: test.TestContext) {
  await secureReady();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cns-secrets-key-"));
  makePrivateDirectory(dir);
  const saved = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = dir;
  t.after(async () => {
    if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("the private half is wrapped under a passphrase: only that passphrase opens it", async (t) => {
  const dir = await inFolder(t);
  const pair = newSecretsKey();
  assert.match(pair.publicKey, /^0[23][0-9a-f]{64}$/);
  assert.ok(isPairOf(pair.privateKey, pair.publicKey));
  assert.ok(!isPairOf(newSecretsKey().privateKey, pair.publicKey));
  assert.ok(!isPairOf("not a key", pair.publicKey));
  const wrapped = wrapPrivateKey(pair.privateKey, passphrase);
  assert.ok(!JSON.stringify(wrapped).includes(pair.privateKey));
  assert.equal(unwrapPrivateKey(wrapped, passphrase), pair.privateKey);
  assert.equal(unwrapPrivateKey(wrapped, wrong), undefined);

  assert.equal(isProtected(), false);
  assert.deepEqual(protection(), { phase: "plain", fromVariable: false });
  assert.throws(() => openWithPassphrase(passphrase), /not protected/);
  assert.equal(checkPassphrase(passphrase), false);
  const file: KeyFile = { v: 1, phase: "protected", publicKey: pair.publicKey, createdAt: new Date().toISOString(), from: "passphrase", wrapped };
  writeKeyFile(file);
  assert.deepEqual(readKeyFile(), file);
  // On disk: the public half and the wrapped private half, never the private half itself.
  const saved = readFileSync(path.join(dir, "secrets-key"), "utf8");
  assert.ok(saved.includes(pair.publicKey) && !saved.includes(pair.privateKey));
  assert.equal(isProtected(), true);
  assert.deepEqual(protection(), { phase: "protected", publicKey: pair.publicKey, fingerprint: keyFingerprint(pair.publicKey), fromVariable: false });
  assert.equal(openWithPassphrase(passphrase), pair.privateKey);
  assert.equal(openWithPassphrase(wrong), undefined);
  assert.equal(checkPassphrase(passphrase), true);
  assert.equal(checkPassphrase(wrong), false);
  assert.match(keyFingerprint(pair.publicKey), /^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);

  // Kept in CNS_SECRETS_KEY: no passphrase opens it.
  writeKeyFile({ v: 1, phase: "protected", publicKey: pair.publicKey, createdAt: file.createdAt, from: "variable" });
  assert.equal(protection().fromVariable, true);
  assert.throws(() => openWithPassphrase(passphrase), /kept in CNS_SECRETS_KEY/);
  assert.equal(checkPassphrase(passphrase), false);
  removeKeyFile();
  removeKeyFile();
  assert.equal(isProtected(), false);
});

test("a key file someone changed fails every read rather than passing for none", async (t) => {
  await inFolder(t);
  const pair = newSecretsKey();
  const wrapped = wrapPrivateKey(pair.privateKey, passphrase);
  const file = { v: 1, phase: "protected", publicKey: pair.publicKey, createdAt: new Date().toISOString(), from: "passphrase", wrapped } as const;
  // One that would make unlock take a gigabyte and hours is refused before it is written.
  assert.throws(() => writeKeyFile({ ...file, wrapped: { ...wrapped, opslimit: 1000 } }));
  writeKeyFile(file);
  const { settingFiles } = await import("./peer-files.js");
  settingFiles.rewrite("secrets-key", JSON.stringify({ ...file, wrapped: { ...wrapped, memlimit: 64 * 1024 * 1024 * 1024 } }));
  assert.throws(() => readKeyFile(), /secrets key file cannot be read/);
  assert.throws(() => isProtected(), /secrets key file cannot be read/);
});

test("a version's key is sealed to the public half alone and opened with the private half", async () => {
  await secureReady();
  const pair = newSecretsKey();
  const versionKey = new Uint8Array(32).map((_, n) => n);
  const locked = sealVersionKey(pair.publicKey, versionKey);
  assert.equal(locked.to, pair.publicKey);
  assert.match(locked.key, /^encrypted:/);
  assert.notEqual(sealVersionKey(pair.publicKey, versionKey).key, locked.key, "sealing twice gives two texts");
  assert.deepEqual(openVersionKey(pair.privateKey, locked), versionKey);
  assert.throws(() => openVersionKey(newSecretsKey().privateKey, locked));
  // Text without the prefix, which the package passes through unchanged, is no key.
  const plain = Buffer.from(versionKey).toString("base64url");
  assert.throws(() => openVersionKey(pair.privateKey, { to: pair.publicKey, key: plain }), /not sealed/);
  // Sealed text that is not 32 bytes is no key either.
  const { encrypt } = await import("@dotenvx/primitives");
  assert.throws(() => openVersionKey(pair.privateKey, { to: pair.publicKey, key: encrypt(pair.publicKey, "short") }), /not a key/);
});

test("CNS_SECRETS_KEY holds 64 hexadecimal digits", () => {
  const { privateKey } = newSecretsKey();
  assert.equal(keyFromVariable(undefined), undefined);
  assert.equal(keyFromVariable("  "), undefined);
  assert.equal(keyFromVariable(` ${privateKey.toUpperCase()}\n`), privateKey);
  // The message never repeats the value.
  assert.throws(() => keyFromVariable("fake-value-123"), (error: Error) => /64 hexadecimal digits/.test(error.message) && !error.message.includes("fake-value-123"));
});
