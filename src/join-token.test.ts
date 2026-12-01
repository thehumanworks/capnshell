import assert from "node:assert/strict";
import test from "node:test";
import { fingerprint, generateIdentity, newKeyPair, type PublicKey } from "./identity.js";
import { adoptGuest, firstList, JOIN_TOKEN_NAME, newJoinToken, nextList, planMesh, signCert, signList, withoutMembers, type JoinToken, type MemberList, type MeshState, type SignedCert, type TokenEntry } from "./mesh.js";
import { BOT_TOKEN_PREFIX, decodeBotToken, decodeJoinToken, JOIN_TOKEN_PREFIX, mintJoinToken, mintReusableToken } from "./mesh-token.js";
import type { PeerEntry } from "./peers.js";

// A mesh's join token (docs/adr/0025-joining-with-a-token.md): the pure parts. The daemons' side is in join-token-e2e.test.ts.
const admin = generateIdentity();
const laptop = generateIdentity();
const desk = generateIdentity();
const NOW = Date.parse("2026-12-01T12:00:00Z");

/** The mesh home, run by `admin`, with laptop and a join token, limited by `limit` when given. */
function home(limit?: TokenEntry["limit"]): { list: MemberList; token: JoinToken } {
  const first = nextList(firstList("home", { key: admin.publicKey, name: "hub" }, NOW), (members) => [...members, { key: laptop.publicKey, name: "laptop" }], NOW);
  return newJoinToken(first, NOW, limit);
}
const stateOf = (list: MemberList, allow: MeshState["allow"] = []): MeshState => ({ name: list.mesh, admin: list.admin, allow, signed: signList(list, admin), list });
const certFor = (token: JoinToken, key: PublicKey = desk.publicKey, name = "desk"): SignedCert => signCert({ mesh: "home", admin: admin.publicKey, token: token.key, key, name }, token.sk);
const record = (name: string, key: PublicKey, extra: Partial<PeerEntry> = {}): PeerEntry => ({
  name, fingerprint: fingerprint(key), version: 2, publicKey: key, addresses: [], pairedAt: new Date(NOW).toISOString(), grants: { incoming: [], outgoing: [] }, ...extra,
});
const tokenOn = (token: JoinToken, list: MemberList) => () => ({ ...token, entry: list.tokens!.find((entry) => entry.key === token.key)! });

test("the join token is a token named join, made anew in place of the old, keeping its limit", () => {
  const { list, token } = home(["shell"]);
  assert.equal(list.v, 3);
  assert.deepEqual(list.tokens, [{ key: token.key, name: JOIN_TOKEN_NAME, limit: ["shell"] }]);
  const rotated = newJoinToken(list, NOW);
  assert.notEqual(rotated.token.key, token.key);
  assert.deepEqual(rotated.list.tokens, [{ key: rotated.token.key, name: JOIN_TOKEN_NAME, limit: ["shell"] }]);
  assert.equal(rotated.list.version, list.version + 1);
});

test("a join token carries its key and the signed list, and nothing a device chooses for itself", () => {
  const { list, token } = home();
  const text = mintJoinToken(token.sk, signList(list, admin), ["ws://192.0.2.1:47381/"]);
  assert.ok(text.startsWith(JOIN_TOKEN_PREFIX));
  const read = decodeJoinToken(`"${text}"\n`);
  assert.deepEqual([read.keys.publicKey, read.list.version, read.adminAddresses, read.entry.name], [token.key, list.version, ["ws://192.0.2.1:47381/"], JOIN_TOKEN_NAME]);
  assert.ok(!("allow" in read));
  // A sandbox token is no join token, nor the other way round: each says where it goes.
  const sandboxKeys = newKeyPair();
  const withSandboxes = nextList(list, (members) => members, NOW, (tokens) => [...tokens, { key: sandboxKeys.publicKey, name: "ci" }]);
  const reusable = mintReusableToken(sandboxKeys.privateKey, signList(withSandboxes, admin), [], ["shell"]);
  assert.throws(() => decodeJoinToken(reusable), /a token for a bot or sandboxes, which a machine uses with CNS_TOKEN/);
  assert.throws(() => decodeBotToken(text), /a mesh's join token, for a device people use: run cns mesh join --token -/);
  assert.throws(() => decodeJoinToken(`${BOT_TOKEN_PREFIX}abc`), /a token for a bot or sandboxes/);
  assert.throws(() => decodeJoinToken("  "), /The token is empty/);
  // A key the list holds under another name, as a reusable token, is not the mesh's join token.
  assert.throws(() => mintJoinToken(sandboxKeys.privateKey, signList(withSandboxes, admin), []), /not listed as the mesh's join token/);
});

test("the admin lists a device that shows a certificate of the join token, under a free name, within the token's limit", () => {
  const { list, token } = home(["shell", "files"]);
  const states = [stateOf(list, ["shell"])];
  const adopt = (extra: Partial<Parameters<typeof adoptGuest>[0]> = {}) => adoptGuest({ self: admin.publicKey, peer: desk.publicKey, cert: certFor(token), states, joinToken: tokenOn(token, list), records: [], now: NOW, ...extra });
  const listed = adopt();
  assert.ok(listed && "list" in listed);
  assert.equal(listed.added, true);
  assert.equal(listed.list.version, list.version + 1);
  assert.deepEqual(listed.list.members.at(-1), { key: desk.publicKey, name: "desk", limit: ["shell", "files"] });
  // Paired here with what the admin lets the mesh's tokens use, within the limit: nothing unless cns mesh allow says so.
  assert.deepEqual(listed.pair?.record.grants, { incoming: ["shell"], outgoing: [] });
  assert.equal(listed.pair?.name, "desk");
  // A name another member has gets a number; one a record here has too.
  const clash = adopt({ cert: certFor(token, desk.publicKey, "laptop"), records: [record("laptop", laptop.publicKey)] });
  assert.ok(clash && "list" in clash);
  assert.equal(clash.name, "laptop-2");
  assert.equal(clash.pair?.name, "laptop-2");
  // A device paired here already keeps its pairing; a sandbox's record of it gives way to one.
  const paired = adopt({ records: [record("my-desk", desk.publicKey, { grants: { incoming: ["files"], outgoing: [] } })] });
  assert.ok(paired && "list" in paired && !paired.pair);
  const sandboxed = adopt({ records: [record("desk", desk.publicKey, { mesh: "home", sandbox: { token: token.key, seen: new Date(NOW).toISOString() } })] });
  assert.ok(sandboxed && "list" in sandboxed);
  assert.equal(sandboxed.pair?.replace, "desk");
  // Listed already: let in, nothing to sign.
  const already = adoptGuest({ self: admin.publicKey, peer: desk.publicKey, cert: certFor(token), states: [stateOf(listed.list)], joinToken: tokenOn(token, listed.list), records: [record("desk", desk.publicKey)], now: NOW });
  assert.ok(already && "list" in already);
  assert.equal(already.added, false);
  // Refused: a certificate for another key, a device removed here.
  assert.match((adopt({ peer: laptop.publicKey }) as { refuse: string }).refuse, /for another device/);
  assert.match((adopt({ revoked: new Set([fingerprint(desk.publicKey)]) }) as { refuse: string }).refuse, /removed from the admin of the mesh home/);
  // Not the admin's to decide: on a member, for another token, or with no join token kept here.
  assert.equal(adopt({ self: laptop.publicKey }), undefined);
  assert.equal(adopt({ joinToken: () => undefined }), undefined);
  const other = newKeyPair();
  assert.equal(adopt({ cert: signCert({ mesh: "home", admin: admin.publicKey, token: other.publicKey, key: desk.publicKey, name: "desk" }, other.privateKey) }), undefined);
});

test("removing a device that joined with the token replaces the token in the same version, and no other removal does", () => {
  const { list, token } = home(["shell"]);
  const withDesk = nextList(list, (members) => [...members, { key: desk.publicKey, name: "desk" }], NOW);
  const adopted = { ...token, adopted: [desk.publicKey] };
  const out = withoutMembers({ name: "home", list: withDesk }, new Set([desk.publicKey]), adopted, NOW);
  assert.equal(out.list.version, withDesk.version + 1);
  assert.ok(out.token && out.token.key !== token.key);
  assert.deepEqual(out.list.tokens, [{ key: out.token.key, name: JOIN_TOKEN_NAME, limit: ["shell"] }]);
  assert.ok(!out.list.members.some((member) => member.key === desk.publicKey));
  const plain = withoutMembers({ name: "home", list: withDesk }, new Set([laptop.publicKey]), adopted, NOW);
  assert.equal(plain.token, undefined);
  assert.deepEqual(plain.list.tokens, withDesk.tokens);
  // A token replaced since: the device's certificate is dead already.
  assert.equal(withoutMembers({ name: "home", list: newJoinToken(withDesk, NOW).list }, new Set([desk.publicKey]), adopted, NOW).token, undefined);
});

test("a member's guest record of a device becomes a member's record once the admin lists it", () => {
  const { list, token } = home();
  const guest = record("desk", desk.publicKey, { mesh: "home", grants: { incoming: ["shell"], outgoing: [] }, sandbox: { token: token.key, seen: new Date(NOW).toISOString() } });
  // Not listed yet: the guest stays.
  const before = planMesh({ self: laptop.publicKey, mesh: "home", allow: ["shell"], list, records: [guest], now: NOW });
  assert.deepEqual([before.create, before.remove], [[], []]);
  const withDesk = nextList(list, (members) => [...members, { key: desk.publicKey, name: "desk" }], NOW);
  const after = planMesh({ self: laptop.publicKey, mesh: "home", allow: ["shell"], list: withDesk, records: [guest], now: NOW });
  assert.deepEqual(after.remove, [{ name: "desk", publicKey: desk.publicKey }]);
  assert.equal(after.create.length, 1);
  assert.equal(after.create[0]!.name, "desk");
  assert.equal(after.create[0]!.record.sandbox, undefined);
  assert.equal(after.create[0]!.record.mesh, "home");
});
