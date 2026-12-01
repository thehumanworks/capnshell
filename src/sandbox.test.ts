import assert from "node:assert/strict";
import test from "node:test";
import { fingerprint, generateIdentity, newKeyPair, type PublicKey } from "./identity.js";
import {
  admitSandbox, certFor, FORGET_AFTER_MINUTES, firstList, inMesh, listsFor, MAX_SANDBOXES, nextList, openCert, openList, planMesh, signCert, signList, staleSandboxes, withSandboxes,
  type Admission, type MemberList, type MeshState, type SignedCert, type TokenEntry,
} from "./mesh.js";
import type { PeerEntry, Permission } from "./peers.js";

const admin = generateIdentity();
const laptop = generateIdentity();
const sandbox = generateIdentity();
const token = newKeyPair();
const NOW = Date.parse("2026-11-30T12:00:00Z");
const MINUTE = 60_000;

/** The mesh home: the admin and laptop, and the reusable token `entry` when given. */
function homeList(entry?: Partial<TokenEntry>): MemberList {
  const first = firstList("home", { key: admin.publicKey, name: "hub" }, NOW);
  return nextList(first, (members) => [...members, { key: laptop.publicKey, name: "laptop" }], NOW, (tokens) => entry ? [...tokens, { key: token.publicKey, name: "ci", ...entry }] : tokens);
}
const stateOf = (list: MemberList, allow: Permission[] = ["shell", "files"], extra: Partial<MeshState> = {}): MeshState => ({ name: list.mesh, admin: list.admin, allow, signed: signList(list, admin), list, ...extra });
const certOf = (key: PublicKey = sandbox.publicKey, name = "sb-1", signer = token.privateKey, mesh = "home"): SignedCert =>
  signCert({ mesh, admin: admin.publicKey, token: token.publicKey, key, name }, signer);
const record = (name: string, key: PublicKey, extra: Partial<PeerEntry> = {}): PeerEntry => ({
  name, fingerprint: fingerprint(key), version: 2, publicKey: key, addresses: [], pairedAt: new Date(NOW).toISOString(), grants: { incoming: [], outgoing: [] }, ...extra,
});
const sandboxRecord = (name: string, key: PublicKey, seen = NOW, extra: Partial<PeerEntry> = {}) =>
  record(name, key, { mesh: "home", sandbox: { token: token.publicKey, seen: new Date(seen).toISOString() }, ...extra });

test("a list names a token only in v 3, under a name and key no member has", () => {
  const list = homeList({ limit: ["shell"] });
  assert.equal(list.v, 3);
  assert.deepEqual(openList(signList(list, admin)), list);
  // Revoking the last token writes the list as an older cns reads it again.
  assert.equal(nextList(list, (members) => members, NOW, () => []).v, 1);
  assert.ok(!("tokens" in nextList(list, (members) => members, NOW, () => [])));
  const gateway = nextList(list, (members) => [...members, { key: generateIdentity().publicKey, name: "gw", gateway: true }], NOW);
  assert.equal(gateway.v, 3);
  assert.equal(nextList(gateway, (members) => members, NOW, () => []).v, 2);
  // A token shares no name or key with a member or another token.
  assert.throws(() => homeList({ name: "laptop" }), /name is listed twice/);
  assert.throws(() => nextList(homeList(), (members) => members, NOW, () => [{ key: laptop.publicKey, name: "ci" }]), /listed twice/);
  assert.throws(() => nextList(list, (members) => members, NOW, (tokens) => [...tokens, { key: newKeyPair().publicKey, name: "ci" }]), /name is listed twice/);
  // A list that says it is older than what it holds is not one.
  const old = { ...list, v: 1 };
  const signer = signList(homeList(), admin);
  assert.throws(() => openList({ text: JSON.stringify(old), sig: signer.sig }), /Not a valid|v 3 exactly/);
});

test("a certificate opens only with its token's signature over exactly its text", () => {
  const cert = certOf();
  assert.deepEqual(openCert(cert), { v: 1, mesh: "home", admin: admin.publicKey, token: token.publicKey, key: sandbox.publicKey, name: "sb-1" });
  assert.throws(() => openCert({ ...cert, text: cert.text.replace("sb-1", "sb-2") }), /signature is not its token's/);
  assert.throws(() => openCert(certOf(sandbox.publicKey, "sb-1", newKeyPair().privateKey)), /signature is not its token's/);
  assert.throws(() => openCert({ text: "{", sig: cert.sig }), /Not a sandbox certificate/);
  assert.throws(() => openCert("cert"), /Not a sandbox certificate/);
  assert.throws(() => signCert({ mesh: "home", admin: admin.publicKey, token: token.publicKey, key: sandbox.publicKey, name: "no spaces" }, token.privateKey));
});

test("a member admits a sandbox whose token its list holds, under the name the sandbox chose, within the token's limit", () => {
  const state = stateOf(homeList({ limit: ["shell"] }));
  const admit = (extra: Partial<Parameters<typeof admitSandbox>[0]> = {}): Admission =>
    admitSandbox({ self: laptop.publicKey, peer: sandbox.publicKey, cert: certOf(), states: [state], records: [], online: () => false, now: NOW, ...extra });
  assert.deepEqual(admit(), {
    name: "sb-1",
    record: { publicKey: sandbox.publicKey, addresses: [], pairedAt: new Date(NOW).toISOString(), grants: { incoming: ["shell"], outgoing: [] }, mesh: "home", sandbox: { token: token.publicKey, seen: new Date(NOW).toISOString() } },
  });
  // The admin admits it as any member does.
  const onAdmin = admit({ self: admin.publicKey });
  assert.equal("name" in onAdmin && onAdmin.name, "sb-1");

  const refused = (admission: Admission) => "refuse" in admission ? admission.refuse : "admitted";
  // The certificate must be the token's, for this key, of a mesh this device is in that still lists the token.
  assert.match(refused(admit({ cert: certOf(sandbox.publicKey, "sb-1", newKeyPair().privateKey) })), /not its token's/);
  assert.match(refused(admit({ peer: generateIdentity().publicKey })), /for another device/);
  assert.match(refused(admit({ cert: certOf(sandbox.publicKey, "sb-1", token.privateKey, "work") })), /not in the mesh work/);
  assert.match(refused(admit({ self: generateIdentity().publicKey })), /not in the mesh home/);
  assert.match(refused(admit({ states: [stateOf(homeList())] })), /no longer lists the token/);
  assert.match(refused(admit({ revoked: new Set([fingerprint(admin.publicKey)]) })), /admin of the mesh home was removed/);
  assert.match(refused(admit({ revoked: new Set([fingerprint(sandbox.publicKey)]) })), /was removed from this device/);
  // A listed key, or one this cns cannot read a record of, is never a sandbox.
  assert.match(refused(admit({ peer: laptop.publicKey, cert: certOf(laptop.publicKey) })), /cannot use as a sandbox's/);
  assert.match(refused(admit({ unreadable: [{ name: "x", publicKey: sandbox.publicKey }] })), /cannot use as a sandbox's/);

  // Names: a member's or token's is never given, nor one a record here has.
  assert.match(refused(admit({ cert: certOf(sandbox.publicKey, "laptop") })), /laptop is the name of a member of the mesh home/);
  assert.match(refused(admit({ cert: certOf(sandbox.publicKey, "ci") })), /ci is the name of a member/);
  assert.match(refused(admit({ records: [record("sb-1", generateIdentity().publicKey)] })), /already has a device named sb-1/);
  assert.match(refused(admit({ unreadable: [{ name: "sb-1" }] })), /already has a device named sb-1/);
  const other = generateIdentity().publicKey;
  assert.match(refused(admit({ records: [sandboxRecord("sb-1", other, NOW, { sandbox: { token: newKeyPair().publicKey, seen: new Date(NOW).toISOString() } })] })), /already has a device named sb-1/);
  // A sandbox of the same token under that name goes to the new one when it is offline, and is kept when online.
  assert.match(refused(admit({ records: [sandboxRecord("sb-1", other)], online: (key) => key === other })), /Another device named sb-1 that joined with this token is online here/);
  const replaced = admit({ records: [sandboxRecord("sb-1", other)] });
  assert.ok("name" in replaced);
  assert.deepEqual(replaced.replace, { name: "sb-1", publicKey: other });

  // A token's sandboxes here are capped; replacing one does not count against it.
  const many = Array.from({ length: MAX_SANDBOXES }, (_, n) => sandboxRecord(`sb-${n + 2}`, generateIdentity().publicKey));
  assert.match(refused(admit({ records: many })), new RegExp(`keeps ${MAX_SANDBOXES} sandboxes of the token ci already\\. It forgets one after ${FORGET_AFTER_MINUTES} minutes`));
  assert.equal(refused(admit({ records: [...many.slice(1), sandboxRecord("sb-1", other)] })), "admitted");
});

test("a sandbox is forgotten once it has been offline longer than its token's forget time", () => {
  const state = stateOf(homeList({ forget: 5 }));
  const fresh = sandboxRecord("fresh", generateIdentity().publicKey, NOW - 5 * MINUTE);
  const old = sandboxRecord("old", generateIdentity().publicKey, NOW - 5 * MINUTE - 1);
  const linked = sandboxRecord("linked", generateIdentity().publicKey, NOW - 600 * MINUTE);
  const member = record("laptop", laptop.publicKey, { mesh: "home" });
  const online = (key: PublicKey) => key === linked.publicKey;
  assert.deepEqual(staleSandboxes([fresh, old, linked, member], [state], online, NOW), [{ name: "old", publicKey: old.publicKey }]);
  // Without a forget time, or with the token gone, the default applies.
  const hour = sandboxRecord("hour", generateIdentity().publicKey, NOW - FORGET_AFTER_MINUTES * MINUTE);
  const later = sandboxRecord("later", generateIdentity().publicKey, NOW - FORGET_AFTER_MINUTES * MINUTE - 1);
  for (const states of [[stateOf(homeList({}))], [stateOf(homeList())], []]) {
    assert.deepEqual(staleSandboxes([hour, later], states, () => false, NOW).map((entry) => entry.name), ["later"]);
  }
  // Time counts from when this device's daemon started, not before.
  assert.deepEqual(staleSandboxes([old], [state], () => false, NOW, NOW - 5 * MINUTE), []);
  assert.equal(staleSandboxes([old], [state], () => false, NOW, NOW - 5 * MINUTE - 1).length, 1);
  // A record whose time is unreadable is forgotten rather than kept for ever.
  const bad = sandboxRecord("bad", sandbox.publicKey);
  assert.equal(staleSandboxes([{ ...bad, sandbox: { ...bad.sandbox!, seen: "never" } }], [state], () => false, NOW).length, 1);
});

test("a member keeps its sandboxes' records while the list holds their token, regranted within the token's limit", () => {
  const plan = (list: MemberList, records: PeerEntry[], allow: Permission[] = ["shell", "files"], self = laptop.publicKey) =>
    planMesh({ self, mesh: "home", allow, list, records, now: NOW });
  const kept = sandboxRecord("sb-1", sandbox.publicKey, NOW, { grants: { incoming: ["shell"], outgoing: [] } });
  assert.deepEqual(plan(homeList({ limit: ["shell"] }), [kept]), { create: [], update: [], remove: [] });
  assert.deepEqual(plan(homeList({ limit: ["shell"] }), [kept], ["shell", "files"], admin.publicKey), { create: [], update: [], remove: [] });
  assert.deepEqual(plan(homeList({}), [kept]).update, [{ name: "sb-1", incoming: ["shell", "files"] }]);
  assert.deepEqual(plan(homeList({ limit: ["shell"] }), [kept], ["files"]).update, [{ name: "sb-1", incoming: [] }]);
  // Revoking the token, or this device leaving the mesh, drops them.
  assert.deepEqual(plan(homeList(), [kept]).remove, [{ name: "sb-1", publicKey: sandbox.publicKey }]);
  assert.deepEqual(plan(homeList({}), [kept], ["shell"], generateIdentity().publicKey).remove, [{ name: "sb-1", publicKey: sandbox.publicKey }]);
  // So does removing the sandbox here (cns peer remove).
  assert.deepEqual(planMesh({ self: laptop.publicKey, mesh: "home", allow: ["shell"], list: homeList({}), records: [kept], revoked: new Set([fingerprint(sandbox.publicKey)]), now: NOW }).remove, [{ name: "sb-1", publicKey: sandbox.publicKey }]);
});

test("a sandbox keeps a record of every member, the admin too, until its token is revoked", () => {
  const cert = openCert(certOf());
  const plan = (list: MemberList, records: PeerEntry[]) => planMesh({ self: sandbox.publicKey, mesh: "home", allow: ["shell"], list, records, now: NOW, sandbox: cert });
  const made = plan(homeList({}), []);
  assert.deepEqual(made.create.map(({ name, record: saved }) => [name, saved.publicKey, saved.grants.incoming, saved.mesh]), [
    ["hub", admin.publicKey, ["shell"], "home"],
    ["laptop", laptop.publicKey, ["shell"], "home"],
  ]);
  const records = made.create.map(({ name, record: saved }) => record(name, saved.publicKey, saved));
  assert.deepEqual(plan(homeList({}), records), { create: [], update: [], remove: [] });
  assert.deepEqual(plan(homeList(), records).remove.map((entry) => entry.name), ["hub", "laptop"]);
  // A certificate for another key, or with no listed token, is no part in the mesh.
  assert.ok(inMesh({ list: homeList({}), sandbox: cert }, sandbox.publicKey));
  assert.ok(!inMesh({ list: homeList(), sandbox: cert }, sandbox.publicKey));
  assert.ok(!inMesh({ list: homeList({}), sandbox: cert }, generateIdentity().publicKey));
  assert.ok(inMesh({ list: homeList() }, laptop.publicKey));
});

test("a sandbox shows its certificate to members only, and members offer it the list and its secrets' readers", () => {
  const signed = certOf();
  const asSandbox = stateOf(homeList({}), ["shell"], { cert: signed, sandbox: openCert(signed) });
  assert.deepEqual(certFor(laptop.publicKey, [asSandbox]), signed);
  assert.deepEqual(certFor(admin.publicKey, [asSandbox]), signed);
  assert.equal(certFor(generateIdentity().publicKey, [asSandbox]), undefined);
  assert.equal(certFor(laptop.publicKey, [{ ...asSandbox, list: homeList() }]), undefined);
  assert.equal(certFor(laptop.publicKey, [stateOf(homeList({}))]), undefined);

  // On a member: the sandbox is offered the list, and reads its secrets, while the token is listed.
  const state = stateOf(homeList({}));
  const kept = sandboxRecord("sb-1", sandbox.publicKey);
  assert.deepEqual(listsFor(sandbox.publicKey, [state], [kept]), [state.signed]);
  assert.deepEqual(listsFor(sandbox.publicKey, [state], []), []);
  assert.deepEqual(listsFor(sandbox.publicKey, [stateOf(homeList())], [kept]), []);
  assert.deepEqual([...withSandboxes([state], [kept, record("laptop", laptop.publicKey, { mesh: "home" })])[0]!.sandboxes!], [sandbox.publicKey]);
  assert.deepEqual([...withSandboxes([stateOf(homeList())], [kept])[0]!.sandboxes!], []);
});
