import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { makePrivateDirectory } from "./config.js";
import { generateIdentity, type Identity } from "./identity.js";
import { firstList, nextList, signList, type MemberList, type MeshState } from "./mesh.js";
import { trustFiles } from "./peer-files.js";
import { IDENTITY } from "./protect-rules.js";
import { keyFingerprint, newSecretsKey, openVersionKey, removeKeyFile, writeKeyFile } from "./secrets-key.js";
import { endorsedKeys, keysFor, memberKeys, openEndorsement, ownAnnouncement, readTrust, refreshKeys, sealingKeys, signAnnouncement, signEndorsement, takeKeys, trustAnnounced, viewOf, type KeysOffer } from "./secrets-trust.js";
import { identityAtRest, keepSecret, opensValue, sealSecret, secretsFor, withIdentityKey, type SecretCopy } from "./secrets.js";
import { secureReady } from "./secure.js";

/*
 * The scenarios of specs/trust.qnt against the real statements, files and sealing: protectTest
 * (the first test), thiefAnnouncesTest and thiefUnprotectsTest (the second), resetNeedsAPersonTest
 * (the third), stolenBeforeProtectTest and olderShownFirstLimitTest (the fourth), and the limits
 * oldMemberLimitTest and lateMemberLimitTest (the fifth). Fake keys and values throughout.
 * src/trust-e2e.test.ts runs them again through the commands and daemons.
 */

const admin = generateIdentity();
const laptop = generateIdentity();
const studio = generateIdentity();
const gateway = generateIdentity();
const sandbox = generateIdentity();
const NOW = Date.parse("2026-12-01T12:00:00Z");
const value = (words: string) => new TextEncoder().encode(words);

/** The mesh home: the admin, laptop and studio, and the gateway; the admin also keeps a sandbox of it. */
function home(): MeshState {
  let list: MemberList = firstList("home", { key: admin.publicKey, name: "admin" }, NOW);
  list = nextList(list, (current) => [current[0]!, { key: laptop.publicKey, name: "laptop" }, { key: studio.publicKey, name: "studio" }, { key: gateway.publicKey, name: "gw", gateway: true }], NOW);
  return { name: "home", admin: admin.publicKey, allow: [], signed: signList(list, admin), list, sandboxes: new Set([sandbox.publicKey]) };
}
const states = [home()];
const mesh = states[0]!;

/** Each device keeps its files in a configuration folder of its own; `on` runs with one. */
async function devices(t: test.TestContext) {
  await secureReady();
  const root = await mkdtemp(path.join(os.tmpdir(), "cns-trust-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = new Map<Identity, string>();
  const dirOf = (device: Identity) => {
    if (!dirs.has(device)) { dirs.set(device, path.join(root, String(dirs.size))); makePrivateDirectory(dirs.get(device)!); }
    return dirs.get(device)!;
  };
  function on<T>(device: Identity, use: () => T): T {
    const saved = process.env.CNS_CONFIG_DIR;
    process.env.CNS_CONFIG_DIR = dirOf(device);
    try { return use(); } finally { if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved; }
  }
  /** One exchange over a link, as the daemons make it: `from` offers, `to` takes and answers, `from` takes the answer. */
  const link = (from: Identity, to: Identity) => {
    const offer = on(from, () => { refreshKeys(from, states, NOW); return keysFor(to.publicKey, from, states); });
    const answer = on(to, () => { takeKeys(from.publicKey, to, states, offer, NOW); refreshKeys(to, states, NOW); return keysFor(from.publicKey, to, states); });
    on(from, () => takeKeys(to.publicKey, from, states, answer, NOW));
  };
  return { on, link };
}

/** `device` protects: its key file, and the private half, which the test keeps in place of a passphrase. */
function protect(): { publicKey: string; privateKey: string } {
  const pair = newSecretsKey();
  writeKeyFile({ v: 1, phase: "protected", publicKey: pair.publicKey, createdAt: new Date(NOW).toISOString(), from: "variable" });
  return pair;
}
/** What `device` goes by for laptop. */
const viewOfLaptop = () => viewOf(readTrust(mesh), laptop.publicKey);
/** A secret studio sets, and what studio offers laptop for it. */
function offeredToLaptop(): SecretCopy {
  const copy = sealSecret(studio, { mesh: "home", admin: admin.publicKey, name: "API_KEY", version: 1, setAt: new Date(NOW).toISOString() }, value("fake-token-1"));
  keepSecret(copy);
  return secretsFor(laptop.publicKey, studio, states, identityAtRest(studio), sealingKeys())[0]!;
}
/** Whether `privateKey` opens what `copy` holds, and whether laptop's identity does. */
function opens(copy: SecretCopy, privateKey?: string): { secretsKey: boolean; identity: boolean } {
  const { record } = { record: JSON.parse(copy.text) };
  let secretsKey = false;
  if (copy.locked && privateKey) { try { secretsKey = opensValue(record, openVersionKey(privateKey, copy.locked)); } catch { /* Does not open. */ } }
  let identity = false;
  try { identity = withIdentityKey(laptop, copy, (key) => opensValue(record, key)); } catch { /* Does not open. */ }
  return { secretsKey, identity };
}

test("protect: the admin endorses the first key by itself, and members seal to it whoever asks", async (t) => {
  const { on, link } = await devices(t);
  // Never protected: nothing to announce, and members seal to the identity key.
  assert.equal(on(laptop, () => ownAnnouncement(laptop)), undefined);
  const key = on(laptop, () => protect());
  const announced = on(laptop, () => ownAnnouncement(laptop)!);
  assert.equal(announced.key, key.publicKey);
  // Signed once for a key: the same statement each time.
  assert.deepEqual(on(laptop, () => ownAnnouncement(laptop)!.signed), announced.signed);

  link(laptop, admin);
  const endorsed = on(admin, () => viewOfLaptop());
  assert.deepEqual(endorsed, { key: key.publicKey, serial: 1, byPerson: false });
  // laptop heard its own endorsement back from the admin.
  assert.deepEqual(on(laptop, () => viewOfLaptop()), endorsed);

  // studio has not heard yet: it seals to laptop's identity, which a thief holding a copy of it opens (lateMemberLimitTest).
  const early = on(studio, () => offeredToLaptop());
  assert.ok(early.key !== undefined && early.locked === undefined);
  assert.deepEqual(opens(early, key.privateKey), { secretsKey: false, identity: true });

  link(studio, admin);
  assert.deepEqual(on(studio, () => viewOfLaptop()), endorsed);
  const sealed = on(studio, () => secretsFor(laptop.publicKey, studio, states, identityAtRest(studio), sealingKeys())[0]!);
  // Sealed to laptop's secrets key: whoever asks as laptop, its identity key opens nothing.
  assert.equal(sealed.key, undefined);
  assert.equal(sealed.locked!.to, key.publicKey);
  assert.deepEqual(opens(sealed, key.privateKey), { secretsKey: true, identity: false });
  // A member on an older cns seals to the identity key, as secretsFor does with no endorsement to go by (oldMemberLimitTest).
  const older = on(studio, () => secretsFor(laptop.publicKey, studio, states, identityAtRest(studio))[0]!);
  assert.deepEqual(opens(older, key.privateKey), { secretsKey: false, identity: true });

  // What each member last told laptop it goes by for laptop: the admin and studio, 1, once studio and laptop link.
  link(studio, laptop);
  assert.deepEqual(on(laptop, () => [...readTrust(mesh).told].map(([member, told]) => [member, told.serial]).sort()), [[admin.publicKey, 1], [studio.publicKey, 1]].sort());
  // cns peers on studio shows the key it seals laptop's secrets to.
  assert.equal(on(studio, () => endorsedKeys(states).get(laptop.publicKey)), keyFingerprint(key.publicKey));
});

test("a thief that announces its own key, or no key, for a protected device is endorsed by nobody, and a person is shown it", async (t) => {
  const { on, link } = await devices(t);
  const key = on(laptop, () => protect());
  link(laptop, admin);
  // The thief signs with laptop's identity: its own key, then no key, offered to the admin by any member.
  const thiefs = signAnnouncement(laptop, newSecretsKey().publicKey, NOW + 1000);
  const none = signAnnouncement(laptop, IDENTITY, NOW + 2000);
  const offer: KeysOffer = { v: 1, announcements: [thiefs.signed, none.signed], endorsements: [] };
  assert.equal(on(admin, () => takeKeys(studio.publicKey, admin, states, offer, NOW)), true);
  on(admin, () => refreshKeys(admin, states, NOW));
  assert.deepEqual(on(admin, () => viewOfLaptop()), { key: key.publicKey, serial: 1, byPerson: false });
  // cns mesh list on the admin shows both waiting for a person, who compares them with laptop's own.
  assert.deepEqual(on(admin, () => memberKeys(mesh).get(laptop.publicKey)!.waiting).sort(), [thiefs.key, IDENTITY].sort());
  // trust refuses what is endorsed already, and what was never announced.
  assert.throws(() => on(admin, () => trustAnnounced(admin, mesh, laptop.publicKey, key.publicKey, NOW)), /is the one endorsed already/);
  assert.throws(() => on(admin, () => trustAnnounced(admin, mesh, laptop.publicKey, newSecretsKey().publicKey, NOW)), /has not announced that key/);
  // Only the admin endorses: a member cannot, and trust on it refuses.
  assert.throws(() => signEndorsement(studio, mesh, laptop.publicKey, { key: thiefs.key, serial: 2, byPerson: true }), /Only the mesh's admin endorses/);
  assert.throws(() => on(studio, () => trustAnnounced(studio, mesh, laptop.publicKey, thiefs.key, NOW)), /not the admin of the mesh home/);
});

test("after a reset the new key waits for a person; members seal to the old one until they hear the trust, and never go back", async (t) => {
  const { on, link } = await devices(t);
  const first = on(laptop, () => protect());
  link(laptop, admin);
  link(studio, admin);
  // Passphrase lost: a new key, announced; the admin endorses nothing by itself.
  const second = on(laptop, () => { removeKeyFile(); return protect(); });
  link(laptop, admin);
  assert.deepEqual(on(admin, () => viewOfLaptop()), { key: first.publicKey, serial: 1, byPerson: false });
  link(studio, admin);
  assert.equal(on(studio, () => offeredToLaptop()).locked!.to, first.publicKey);
  // The endorsement as it was, kept to offer later.
  const older = on(admin, () => readTrust(mesh).endorsements.get(laptop.publicKey)!.signed);

  const trusted = on(admin, () => trustAnnounced(admin, mesh, laptop.publicKey, second.publicKey, NOW));
  assert.deepEqual(trusted.endorsed, { key: second.publicKey, serial: 2, byPerson: true });
  link(studio, admin);
  const sealed = on(studio, () => secretsFor(laptop.publicKey, studio, states, identityAtRest(studio), sealingKeys())[0]!);
  assert.equal(sealed.locked!.to, second.publicKey);
  assert.deepEqual(opens(sealed, second.privateKey), { secretsKey: true, identity: false });

  // The older endorsement offered again, by anyone: not taken (memberNeverGoesBack).
  assert.equal(on(studio, () => takeKeys(laptop.publicKey, studio, states, { v: 1, announcements: [], endorsements: [older] }, NOW)), false);
  assert.equal(on(studio, () => viewOfLaptop()).serial, 2);
  // An endorsement nobody but the admin signed, of another mesh, or for a device not listed, is not taken either.
  const forged = { ...older, sig: Buffer.from(studio.sign(Buffer.from(`cns-secrets-endorsement-1\0${older.text}`))).toString("base64url") };
  assert.equal(openEndorsement(forged, mesh), undefined);
  assert.equal(openEndorsement(older, { name: "work", admin: admin.publicKey }), undefined);
  const forSandbox = on(admin, () => signEndorsement(admin, mesh, sandbox.publicKey, { key: second.publicKey, serial: 9, byPerson: true }, NOW));
  assert.equal(on(studio, () => takeKeys(admin.publicKey, studio, states, { v: 1, announcements: [], endorsements: [forSandbox.signed] }, NOW)), false);
});

test("theft before protect: the thief's key is endorsed first, a person trusts the owner's, and the member keeps that", async (t) => {
  const { on, link } = await devices(t);
  // The thief copied laptop's identity before laptop was protected, and announces first.
  const thiefs = newSecretsKey();
  const thiefsAnnouncement = signAnnouncement(laptop, thiefs.publicKey, NOW);
  on(admin, () => takeKeys(laptop.publicKey, admin, states, { v: 1, announcements: [thiefsAnnouncement.signed], endorsements: [] }, NOW));
  const thiefFirst = on(admin, () => readTrust(mesh).endorsements.get(laptop.publicKey)!);
  assert.deepEqual(thiefFirst.endorsed, { key: thiefs.publicKey, serial: 1, byPerson: false });

  // laptop protects; it hears the endorsement, which is not its key.
  const owners = on(laptop, () => protect());
  link(laptop, admin);
  assert.deepEqual(on(laptop, () => viewOfLaptop()).key, thiefs.publicKey);
  on(admin, () => trustAnnounced(admin, mesh, laptop.publicKey, owners.publicKey, NOW));
  link(studio, admin);
  assert.deepEqual(on(studio, () => viewOfLaptop()), { key: owners.publicKey, serial: 2, byPerson: true });
  assert.equal(on(studio, () => takeKeys(laptop.publicKey, studio, states, { v: 1, announcements: [], endorsements: [thiefFirst.signed] }, NOW)), false);
  assert.equal(on(studio, () => sealingKeys()(mesh, laptop.publicKey)), owners.publicKey);
});

test("a sandbox and the gateway are handled as for secrets before: no endorsement, nothing offered, identity keys", async (t) => {
  const { on } = await devices(t);
  on(admin, () => {
    keepSecret(sealSecret(admin, { mesh: "home", admin: admin.publicKey, name: "API_KEY", version: 1, setAt: new Date(NOW).toISOString() }, value("fake-token-2")));
    // The sandbox reads mesh-wide secrets, sealed to its identity: a sandbox is never endorsed.
    const sandboxed = secretsFor(sandbox.publicKey, admin, states, identityAtRest(admin), sealingKeys());
    assert.equal(sandboxed.length, 1);
    assert.ok(sandboxed[0]!.key !== undefined && sandboxed[0]!.locked === undefined);
    // Its announcement is not kept, and nothing is offered to it or to the gateway, nor taken from them.
    const announcement = signAnnouncement(sandbox, newSecretsKey().publicKey, NOW);
    assert.equal(takeKeys(sandbox.publicKey, admin, states, { v: 1, announcements: [announcement.signed], endorsements: [] }, NOW), false);
    assert.equal(memberKeys(mesh).has(sandbox.publicKey), false);
    assert.deepEqual(keysFor(gateway.publicKey, admin, states), { v: 1, announcements: [], endorsements: [] });
    assert.deepEqual(keysFor(sandbox.publicKey, admin, states), { v: 1, announcements: [], endorsements: [] });
    assert.equal(secretsFor(gateway.publicKey, admin, states, identityAtRest(admin), sealingKeys()).length, 0);
  });
});

test("unprotect announces no key once, and a file that cannot be read stops sealing rather than fall back to the identity", async (t) => {
  const { on, link } = await devices(t);
  const key = on(laptop, () => protect());
  link(laptop, admin);
  link(studio, admin);
  on(laptop, () => removeKeyFile());
  assert.equal(on(laptop, () => ownAnnouncement(laptop)!.key), IDENTITY);
  link(laptop, admin);
  // Members seal to the endorsed key until a person trusts "no key".
  assert.equal(on(admin, () => viewOfLaptop()).key, key.publicKey);
  on(admin, () => trustAnnounced(admin, mesh, laptop.publicKey, IDENTITY, NOW));
  link(studio, admin);
  assert.deepEqual(on(studio, () => viewOfLaptop()), { key: IDENTITY, serial: 2, byPerson: true });
  assert.equal(on(studio, () => sealingKeys()(mesh, laptop.publicKey)), undefined);
  assert.ok(on(studio, () => offeredToLaptop()).key !== undefined);

  // A file that cannot be read: nothing is sealed for the mesh, and the error says what to do.
  on(studio, () => writeFileSync(trustFiles.file("home"), "{ not json", { mode: 0o600 }));
  assert.throws(() => on(studio, () => readTrust(mesh)), /The secrets keys of the mesh home saved here cannot be read .* Delete the file/);
  assert.deepEqual(on(studio, () => secretsFor(laptop.publicKey, studio, states, identityAtRest(studio), sealingKeys())), []);
});
