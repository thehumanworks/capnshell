import { createPrivateKey, sign as signBytes } from "node:crypto";
import { z } from "zod";
import { signedCertSchema, type SignedCert } from "./auth.js";
import { errorMessage } from "./errors.js";
import { fingerprint, newKeyPair, verify, type Identity, type PublicKey } from "./identity.js";
import { endedMeshFiles, joinTokenFiles, meshFiles, peerNamePattern, removePeerFile, validatePeerUrl } from "./peer-files.js";
import { expandGrants, grantsSchema, listPeers, publicKeySchema, revokedDevices, savePairedPeer, UnreadablePeer, updatePairedPeer, type PairedPeer, type PeerEntry, type Permission } from "./peers.js";
import { pruneSecrets } from "./secrets.js";

/**
 * A mesh: devices that all reach each other because one device, the mesh's admin, lists
 * them, instead of each pair of them pairing.
 *
 * The admin is the device that ran `cns mesh create`. It adds devices it is paired with
 * (`cns mesh add`), and removes them, by signing a new version of the member list with its
 * identity. A device takes part once its person runs `cns mesh join NAME --via ADMIN`, which
 * fetches the list from the admin over their pairing, so the admin's key is one this
 * device's person already confirmed. Each member decides what other members may use on it
 * (`cns mesh allow`), and the admin can narrow that for one member (`--limit`), never widen it.
 *
 * A member turns the list into paired-device records tagged with the mesh (planMesh), so
 * commands, links and grants work as for any paired device. A device paired directly keeps
 * its pairing. Daemons pass the newest list to each other over their links: a list is taken
 * only when its admin signed it and its version is newer than the one held, so any member
 * can carry it but none can change it. A device removed from the list drops the mesh's
 * records when it hears of it, and the others drop its record, which ends its links.
 *
 * Sandboxes (docs/adr/0022-reusable-tokens.md) join without being listed. The admin lists a
 * reusable token instead: a key no device has, whose private half a script hands to any number
 * of machines. Each machine makes its own identity and signs a certificate for it with the
 * token: the mesh, its key and the name it chose (signCert). It shows that certificate when it
 * dials a member, which admits it (admitSandbox) while its own copy of the list still holds the
 * token, and saves it as a record of the mesh marked `sandbox`. Members never dial sandboxes, and
 * forget one that has had no link to them for the token's time (staleSandboxes); it comes back
 * when it dials again. Removing the token from the list ends every sandbox of it.
 *
 * A mesh's join token (docs/adr/0025-joining-with-a-token.md) is a reusable token too, listed
 * under JOIN_TOKEN_NAME, whose private key the admin keeps (readJoinToken) so it can show it
 * again. A device with an identity of its own joins with it (`cns mesh join --token`), with no
 * other device online: it signs a certificate for its own key and is a guest of the members it
 * reaches, as a sandbox is. The first time it reaches the admin, the admin lists it as a member
 * (adoptGuest), and from then on it is one like any other, whatever becomes of the token. A
 * device's certificate stays good while the list holds the token, so removing a device that
 * joined with it replaces the token (withoutMembers).
 */

export const MESH_PROTOCOL = "cns-mesh-list-1";
/** What a sandbox's certificate is signed under, so that no other signature by a token's key passes for one. */
export const CERT_PROTOCOL = "cns-mesh-cert-1";
export const MAX_MEMBERS = 64;
/** Reusable tokens a mesh lists at once. */
export const MAX_TOKENS = 8;
/** Sandboxes of one token a device keeps at once, against a script that starts them without end. */
export const MAX_SANDBOXES = 64;
/** Minutes a device keeps a sandbox that has had no link to it, unless its token says otherwise. */
export const FORGET_AFTER_MINUTES = 60;
export const MAX_FORGET_AFTER_MINUTES = 7 * 24 * 60;
/** The name a mesh's join token has in its member list: cns mesh token NAME, with no bot named. */
export const JOIN_TOKEN_NAME = "join";
/** The first cns that reads a list of v 3, which names a reusable token: older members leave a mesh that lists one. */
export const TOKENS_SINCE = "2.31.0";
const MAX_LIST_CHARS = 64 * 1024;
/** Meshes a device makes or joins, which is also how many lists it offers or takes in one exchange. */
export const MAX_MESHES = 8;

const nameSchema = z.string().regex(peerNamePattern, "Names contain 1-64 letters, numbers, underscores or hyphens and start with a letter or number.");
const addressSchema = z.string().max(2048).refine((value) => { try { validatePeerUrl(value); return true; } catch { return false; } });
const memberSchema = z.strictObject({
  key: publicKeySchema,
  /** The admin's name for it, which members call it by unless they use that name already. */
  name: nameSchema,
  /** Where the admin has reached it: hints members dial first, before the relay. */
  addresses: z.array(addressSchema).max(16).optional(),
  /** The most it may use on any member, whatever that member allows. */
  limit: grantsSchema.optional(),
  /**
   * The cns gateway (gateway/): it reaches members within their grants, as any member does,
   * but it dials them, never answers, and takes no part in mesh secrets. Only in lists of v 2.
   */
  gateway: z.literal(true).optional(),
});
export type Member = z.infer<typeof memberSchema>;
/** A reusable token (docs/adr/0022-reusable-tokens.md): no device, but the key that signs its sandboxes' certificates. Only in lists of v 3. */
const tokenEntrySchema = z.strictObject({
  key: publicKeySchema,
  /** The admin's name for it, by which `cns mesh remove` revokes it. */
  name: nameSchema,
  /** The most each of its sandboxes may use on any member, whatever that member allows. */
  limit: grantsSchema.optional(),
  /** Minutes a member keeps one of its sandboxes after their last link ended (FORGET_AFTER_MINUTES when absent). */
  forget: z.int().min(1).max(MAX_FORGET_AFTER_MINUTES).optional(),
});
export type TokenEntry = z.infer<typeof tokenEntrySchema>;
// A list naming the gateway is v 2, which a cns from before 2.6.0 cannot read: such a member leaves the mesh, rather than let the gateway in as a member like any other.
// A list naming a token is v 3, whatever else it names, for the same reason: a member that cannot read it would never admit a sandbox, and leaves instead.
const listSchema = z.strictObject({
  v: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  mesh: nameSchema,
  admin: publicKeySchema,
  version: z.int().positive(),
  issuedAt: z.iso.datetime(),
  members: z.array(memberSchema).min(1).max(MAX_MEMBERS),
  tokens: z.array(tokenEntrySchema).min(1).max(MAX_TOKENS).optional(),
}).superRefine((list, context) => {
  const tokens = list.tokens ?? [];
  const keys = [...list.members.map((member) => member.key), ...tokens.map((token) => token.key)];
  const names = [...list.members.map((member) => member.name), ...tokens.map((token) => token.name)];
  if (new Set(keys).size !== keys.length) context.addIssue({ code: "custom", message: "A device or token is listed twice." });
  if (new Set(names).size !== names.length) context.addIssue({ code: "custom", message: "A name is listed twice." });
  if (!list.members.some((member) => member.key === list.admin)) context.addIssue({ code: "custom", message: "The admin is not a member." });
  if (list.members.some((member) => member.gateway && member.key === list.admin)) context.addIssue({ code: "custom", message: "The admin is not a gateway." });
  if (list.v !== listFormat(list.members, tokens)) context.addIssue({ code: "custom", message: "A list is of v 3 exactly when it names a token, else of v 2 exactly when it names a gateway." });
});
/** The format a list of these members and tokens is written in: the lowest that holds them, so a cns that reads no more still reads the list. */
const listFormat = (members: readonly Member[], tokens: readonly TokenEntry[]): 1 | 2 | 3 => tokens.length ? 3 : members.some((member) => member.gateway) ? 2 : 1;
export type MemberList = z.infer<typeof listSchema>;
/** A member list as it is kept and sent: its JSON text and the admin's signature over it. */
export const signedListSchema = z.strictObject({ text: z.string().max(MAX_LIST_CHARS), sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });
export type SignedList = z.infer<typeof signedListSchema>;

const signedBytes = (text: string) => Buffer.from(`${MESH_PROTOCOL}\0${text}`, "utf8");

/** A sandbox's certificate: its token says that `key` is the sandbox `name` of this mesh. */
const certSchema = z.strictObject({ v: z.literal(1), mesh: nameSchema, admin: publicKeySchema, token: publicKeySchema, key: publicKeySchema, name: nameSchema });
export type Cert = z.infer<typeof certSchema>;
export { signedCertSchema, type SignedCert };
const certBytes = (text: string) => Buffer.from(`${CERT_PROTOCOL}\0${text}`, "utf8");

/** A certificate for a sandbox, signed with its reusable token's private key (PKCS#8 Ed25519, base64url). */
export function signCert(cert: Omit<Cert, "v">, tokenPrivateKey: string): SignedCert {
  const text = JSON.stringify(certSchema.parse({ v: 1, ...cert }));
  const key = createPrivateKey({ key: Buffer.from(tokenPrivateKey, "base64url"), format: "der", type: "pkcs8" });
  return { text, sig: Buffer.from(signBytes(null, certBytes(text), key)).toString("base64url") };
}

/** What a certificate says, once its token's signature checks out. Which token, and whether a list still holds it, is the caller's to check. */
export function openCert(value: unknown): Cert {
  const signed = signedCertSchema.safeParse(value);
  if (!signed.success) throw new Error("Not a sandbox certificate.");
  let body: unknown;
  try { body = JSON.parse(signed.data.text); } catch { throw new Error("Not a sandbox certificate."); }
  const cert = certSchema.safeParse(body);
  if (!cert.success) throw new Error("Not a valid sandbox certificate.");
  if (!verify(cert.data.token, certBytes(signed.data.text), Buffer.from(signed.data.sig, "base64url"))) throw new Error("The certificate's signature is not its token's.");
  return cert.data;
}

/** The reusable token `key` is in `list`, if the list holds it. */
export const tokenOf = (list: MemberList, key: PublicKey): TokenEntry | undefined => list.tokens?.find((token) => token.key === key);

/** Sign a member list as its admin. */
export function signList(list: MemberList, identity: Identity): SignedList {
  if (list.admin !== identity.publicKey) throw new Error("Only the mesh's admin signs its member list.");
  const text = JSON.stringify(listSchema.parse(list));
  return { text, sig: Buffer.from(identity.sign(signedBytes(text))).toString("base64url") };
}

/** The member list a signed list carries, once its admin's signature checks out; with `admin`, it must be that admin's. */
export function openList(value: unknown, admin?: PublicKey): MemberList {
  const signed = signedListSchema.safeParse(value);
  if (!signed.success) throw new Error("Not a mesh member list.");
  let body: unknown;
  try { body = JSON.parse(signed.data.text); } catch { throw new Error("Not a mesh member list."); }
  const list = listSchema.safeParse(body);
  if (!list.success) throw new Error(`Not a valid mesh member list: ${errorMessage(list.error)}`);
  if (admin !== undefined && list.data.admin !== admin) throw new Error("The member list is another admin's.");
  if (!verify(list.data.admin, signedBytes(signed.data.text), Buffer.from(signed.data.sig, "base64url"))) throw new Error("The member list's signature is not its admin's.");
  return list.data;
}

/** A mesh as this device keeps it. */
export interface MeshState {
  name: string;
  /** The admin's key, fixed when this device made or joined the mesh. */
  admin: PublicKey;
  /** What members may use here. The admin's is empty: members reach it through their pairings with it, as they joined. */
  allow: Permission[];
  signed: SignedList;
  list: MemberList;
  /** This device's certificate, when it is a sandbox of the mesh rather than a listed member, and what it says. */
  cert?: SignedCert;
  sandbox?: Cert;
  /** The sandboxes of the mesh this device keeps records of, by key (withSandboxes), for secrets.ts. */
  sandboxes?: ReadonlySet<PublicKey>;
}
const meshFileSchema = z.strictObject({ version: z.literal(1), admin: publicKeySchema, allow: grantsSchema, list: signedListSchema, cert: signedCertSchema.optional() });

/** Whether `self` takes part in the mesh: listed in it, or a sandbox of a token it still lists. */
export function inMesh(state: Pick<MeshState, "list" | "sandbox">, self: PublicKey): boolean {
  return state.list.members.some((member) => member.key === self) || (state.sandbox?.key === self && tokenOf(state.list, state.sandbox.token) !== undefined);
}

/** A saved record of a sandbox of `state`'s mesh whose token the list still holds. */
const sandboxOf = (state: Pick<MeshState, "name" | "list">, record: Pick<PeerEntry, "mesh" | "sandbox">) =>
  record.mesh === state.name && record.sandbox !== undefined && tokenOf(state.list, record.sandbox.token) !== undefined;

/** `states` with the sandboxes this device keeps records of, for who may read a mesh's secrets (secrets.ts). */
export function withSandboxes(states: readonly MeshState[], records: readonly PeerEntry[]): MeshState[] {
  return states.map((state) => ({ ...state, sandboxes: new Set(records.filter((record) => sandboxOf(state, record)).map((record) => record.publicKey)) }));
}

/**
 * This device's certificate to show `target` as it dials it: the certificate of the mesh in
 * which this device is a sandbox and `target` is listed. A listed device or a sandbox's own
 * pairings need none.
 */
export function certFor(target: PublicKey, states: readonly MeshState[]): SignedCert | undefined {
  return states.find((state) => state.cert && state.sandbox && tokenOf(state.list, state.sandbox.token) && state.list.members.some((member) => member.key === target))?.cert;
}

/** certFor over the meshes saved here. None when they cannot be read: the dial then goes as a listed device's, and the reason shows where meshes are read. */
export function savedCertFor(target: PublicKey): SignedCert | undefined {
  try { return certFor(target, listMeshes()); } catch { return undefined; }
}

/**
 * The first list of a new mesh, with only its admin in it. `after` is the last version of
 * a mesh this admin ran under the same name and deleted (lastVersion): the new mesh's
 * lists must all be newer than that one's, or a device that still holds one of the old
 * lists, signed by the same key for the same name, could offer it and bring its members back.
 */
export function firstList(mesh: string, admin: { key: PublicKey; name: string; addresses?: string[] }, now: number, after = 0): MemberList {
  return listSchema.parse({ v: 1, mesh, admin: admin.key, version: after + 1, issuedAt: new Date(now).toISOString(), members: [{ key: admin.key, name: admin.name, ...admin.addresses?.length ? { addresses: admin.addresses } : {} }] });
}

/** The next version of a list, with `change` applied to its members: of v 2 when it names a gateway, else 1. */
export function nextList(list: MemberList, change: (members: Member[]) => Member[], now: number, changeTokens: (tokens: TokenEntry[]) => TokenEntry[] = (tokens) => tokens): MemberList {
  const members = change(list.members.map((member) => ({ ...member })));
  const tokens = changeTokens((list.tokens ?? []).map((token) => ({ ...token })));
  const { tokens: _tokens, ...rest } = list;
  return listSchema.parse({ ...rest, v: listFormat(members, tokens), version: list.version + 1, issuedAt: new Date(now).toISOString(), members, ...tokens.length ? { tokens } : {} });
}

/** What a member may use here: what this device allows members, within that member's limit. */
export function memberGrants(allow: readonly Permission[], limit?: readonly Permission[]): Permission[] {
  const allowed = expandGrants(allow);
  return limit ? allowed.filter((permission) => limit.includes(permission)) : allowed;
}

/** The changes that bring this device's paired-device records in line with a mesh's member list. */
export interface MeshPlan {
  create: Array<{ name: string; record: Omit<PairedPeer, "version"> }>;
  update: Array<{ name: string; incoming: Permission[] }>;
  remove: Array<{ name: string; publicKey: PublicKey }>;
}

/** A saved record this cns cannot read: its name, and the key it names when that is a valid one. */
export interface SavedKey { name: string; publicKey?: PublicKey }

/**
 * What to save, change and remove so this device's records match `list`, given every record
 * it has now. Members get a record tagged with the mesh, named as the admin names them or,
 * when that name is taken here, name-2 and so on, granted memberGrants. A device this one
 * paired with directly, or knows through another mesh, keeps its record. When this device
 * is not in the list, as after the admin removed it, every record of the mesh goes. Records
 * are between members: the admin is paired with each of them directly. `unreadable` are the
 * saved records this cns cannot read, such as a newer cns's (UnreadablePeer): their names
 * stay taken, and a member one of them names gets no record beside it. A device removed here
 * (`revoked`, by fingerprint: revokeDevice) gets none, and loses the one it had.
 *
 * Records of the mesh's sandboxes, which this device admitted (admitSandbox), stay while the
 * list holds their token and this device is in the mesh, with what this device allows members
 * within the token's limit. When this device is itself a sandbox of the mesh (`sandbox`, its
 * certificate), it is paired with nobody, so it keeps a record for every listed member, the
 * admin included.
 */
export function planMesh({ self, mesh, allow, list, records, unreadable = [], revoked = new Set(), now, sandbox }: { self: PublicKey; mesh: string; allow: readonly Permission[]; list: MemberList; records: readonly PeerEntry[]; unreadable?: readonly SavedKey[]; revoked?: ReadonlySet<string>; now: number; sandbox?: Cert }): MeshPlan {
  const plan: MeshPlan = { create: [], update: [], remove: [] };
  const listed = list.members.some((member) => member.key === self);
  const asSandbox = !listed && inMesh({ list, sandbox }, self);
  // Every member is paired with the admin directly, as it joined through that pairing, so the
  // admin keeps no records for its mesh and nobody keeps one for the admin. A device the list
  // does not hold keeps none.
  const members = (listed && self !== list.admin) || asSandbox ? list.members.filter((member) => member.key !== self && (asSandbox || member.key !== list.admin) && !revoked.has(fingerprint(member.key))) : [];
  const keys = new Set(members.map((member) => member.key));
  const listedKeys = new Set(list.members.map((member) => member.key));
  const taken = new Set(unreadable.map((record) => record.name));
  for (const record of records) {
    const token = record.mesh === mesh && record.sandbox ? tokenOf(list, record.sandbox.token) : undefined;
    if (token && (listed || asSandbox) && !listedKeys.has(record.publicKey) && !revoked.has(fingerprint(record.publicKey))) {
      const incoming = memberGrants(allow, token.limit);
      const current = record.grants.incoming;
      if (current.length !== incoming.length || current.some((permission, index) => permission !== incoming[index])) plan.update.push({ name: record.name, incoming });
      taken.add(record.name);
    } else if (record.mesh === mesh && !keys.has(record.publicKey)) plan.remove.push({ name: record.name, publicKey: record.publicKey });
    else taken.add(record.name); // applyMeshes removes old keys before it creates their replacements.
  }
  for (const member of members) {
    const incoming = memberGrants(allow, member.limit);
    const existing = records.find((record) => record.publicKey === member.key);
    const gateway = member.gateway ? { gateway: true as const } : {};
    if (existing) {
      if (existing.mesh !== mesh) continue;
      // A member that became the gateway, or stopped being it, gets a new record under its name, and
      // so does a device that joined with a token and that the admin has listed since (adoptGuest).
      if (existing.gateway !== member.gateway || existing.sandbox) {
        plan.remove.push({ name: existing.name, publicKey: existing.publicKey });
        plan.create.push({ name: existing.name, record: { publicKey: member.key, addresses: member.addresses ?? [], pairedAt: existing.pairedAt, grants: { incoming, outgoing: [] }, mesh, ...gateway } });
        continue;
      }
      const current = existing.grants.incoming;
      if (current.length !== incoming.length || current.some((permission, index) => permission !== incoming[index])) plan.update.push({ name: existing.name, incoming });
      continue;
    }
    if (unreadable.some((record) => record.publicKey === member.key)) continue;
    let name = member.name;
    for (let n = 2; taken.has(name); n++) name = `${member.name.slice(0, 60)}-${n}`;
    taken.add(name);
    plan.create.push({ name, record: { publicKey: member.key, addresses: member.addresses ?? [], pairedAt: new Date(now).toISOString(), grants: { incoming, outgoing: [] }, mesh, ...gateway } });
  }
  return plan;
}

/** The member lists among `offered` whose admin signed them; anything else is ignored. */
export function openLists(offered: unknown): Array<{ signed: SignedList; list: MemberList }> {
  if (!Array.isArray(offered)) return [];
  return offered.slice(0, MAX_MESHES).flatMap((value) => {
    try { return [{ signed: signedListSchema.parse(value), list: openList(value) }]; } catch { return []; }
  });
}

/**
 * The lists among `offered` that are newer than this device's for a mesh it is in, signed
 * by that mesh's admin, as the states to keep. Anything else offered, such as an older
 * version, another admin's list or one for a mesh this device is not in, is ignored, and so
 * is every list of an admin removed here (`revoked`, by fingerprint): its mesh stays at the
 * last list this device took, as whoever has that key could list any device in a new one.
 */
export function newerLists(states: readonly MeshState[], offered: unknown, revoked: ReadonlySet<string> = new Set()): MeshState[] {
  const newer = new Map<string, MeshState>();
  for (const { signed, list } of openLists(offered)) {
    const state = states.find((candidate) => candidate.name === list.mesh && candidate.admin === list.admin);
    if (!state || revoked.has(fingerprint(list.admin)) || list.version <= (newer.get(list.mesh) ?? state).list.version) continue;
    newer.set(list.mesh, { ...state, signed, list });
  }
  return [...newer.values()];
}

/**
 * The meshes this device should leave, having heard from `from` what it offers: a mesh's
 * admin offers each device the list of every mesh it has that device in (listsFor), so a
 * mesh it runs and did not offer has dropped this device, or ended.
 */
export function droppedBy(from: PublicKey, self: PublicKey, states: readonly MeshState[], offered: unknown): string[] {
  if (from === self) return [];
  const lists = openLists(offered).map(({ list }) => list);
  return states.filter((state) => state.admin === from && !lists.some((list) => list.mesh === state.name && list.admin === from)).map((state) => state.name);
}

/**
 * The lists to offer a device: those of the meshes it is a member of, so nobody else learns who
 * is in them. A sandbox this device admitted (`records`) is offered its mesh's list too: from the
 * admin, a list not offered would tell it that it was removed (droppedBy).
 */
export function listsFor(peer: PublicKey, states: readonly MeshState[], records: readonly Pick<PeerEntry, "publicKey" | "mesh" | "sandbox">[] = []): SignedList[] {
  return states.filter((state) => state.list.members.some((member) => member.key === peer) || records.some((record) => record.publicKey === peer && sandboxOf(state, record)))
    .slice(0, MAX_MESHES).map((state) => state.signed);
}

/** What answerJoin decides: refuse the device, or the list that holds it, which `added` says is a new version to sign. */
export type JoinAnswer = { refuse: string } | { list: MemberList; added: boolean };

/**
 * What the admin answers a device paired with it that asks to join its mesh `mesh` with
 * `cns mesh join` before any `cns mesh add` listed it (docs/adr/0023-joining-without-add.md):
 * the next version of the list with the device in it, under this device's name for it and
 * with the addresses saved for it, as `cns mesh add` would list it. The caller has checked that
 * the device may use this device's shell, with which it could run cns mesh add here itself, so
 * this lets it do nothing it could not do already. `peer` is this device's record of the
 * device, found by the key it authenticated with. Only a direct pairing joins this way: not a
 * mesh's record of a member or sandbox. A device listed already gets the list as it is.
 */
export function answerJoin({ self, mesh, states, peer, now }: { self: PublicKey; mesh: unknown; states: readonly MeshState[]; peer: PeerEntry; now: number }): JoinAnswer {
  const name = nameSchema.safeParse(mesh);
  if (!name.success) return { refuse: "That is not a mesh name." };
  const state = states.find((candidate) => candidate.name === name.data && candidate.admin === self);
  if (!state) return { refuse: `This device runs no mesh named ${name.data}.` };
  if (peer.mesh !== undefined) return { refuse: `Only a device paired with the admin directly joins through it, and this device knows ${peer.name} through the mesh ${peer.mesh}.` };
  if (state.list.members.some((member) => member.key === peer.publicKey)) return { list: state.list, added: false };
  if (state.list.members.length >= MAX_MEMBERS) return { refuse: `The mesh ${state.name} has ${MAX_MEMBERS} members, as many as it may.` };
  if (state.list.members.some((member) => member.name === peer.name) || state.list.tokens?.some((token) => token.name === peer.name)) {
    return { refuse: `The mesh ${state.name} already lists another member or token named ${peer.name}, this device's name for the device that asks.` };
  }
  const member: Member = { key: peer.publicKey, name: peer.name, ...peer.addresses.length ? { addresses: peer.addresses.slice(0, 16) } : {} };
  return { list: nextList(state.list, (members) => [...members, member], now), added: true };
}

/** What this device, a mesh's admin, keeps of the mesh's join token: its key, and the devices listed because they showed a certificate of it. */
const joinTokenFileSchema = z.strictObject({
  version: z.literal(1),
  /** The token's public key, as the list holds it. */
  key: publicKeySchema,
  /** The token's private key: PKCS#8 Ed25519, base64url, as a bot token holds one. */
  sk: z.string().regex(/^[A-Za-z0-9_-]+$/).refine((value) => Buffer.from(value, "base64url").length === 48),
  /** The devices this device listed because they showed a certificate of this key (adoptGuest): removing one replaces the token. */
  adopted: z.array(publicKeySchema).max(MAX_MEMBERS),
});
export type JoinToken = z.infer<typeof joinTokenFileSchema>;

/** The join token of the mesh `name`, which this device runs, while the list still holds it; undefined when it has none. */
export function readJoinToken(state: Pick<MeshState, "name" | "list">): (JoinToken & { entry: TokenEntry }) | undefined {
  const content = joinTokenFiles.read(state.name);
  if (content === undefined) return undefined;
  const file = joinTokenFileSchema.parse(JSON.parse(content));
  const entry = tokenOf(state.list, file.key);
  return entry ? { ...file, entry } : undefined;
}

/** Save the join token of a mesh this device runs, replacing the one it had. */
export function writeJoinToken(name: string, token: JoinToken): void {
  const content = JSON.stringify(joinTokenFileSchema.parse({ version: 1, key: token.key, sk: token.sk, adopted: token.adopted }), null, 2) + "\n";
  if (joinTokenFiles.exists(name)) joinTokenFiles.rewrite(name, content);
  else joinTokenFiles.create(name, content);
}

/** Forget the join token of a mesh this device runs. */
export function removeJoinToken(name: string): void {
  if (joinTokenFiles.exists(name)) joinTokenFiles.remove(name);
}

/** A new key for a mesh's join token, as the entry the list holds, with `limit`, and as this device keeps it. */
function freshJoinToken(limit: readonly Permission[] | undefined): { entry: TokenEntry; token: JoinToken } {
  const keys = newKeyPair();
  return { entry: { key: keys.publicKey, name: JOIN_TOKEN_NAME, ...limit ? { limit: [...limit] } : {} }, token: { version: 1, key: keys.publicKey, sk: keys.privateKey, adopted: [] } };
}
/** `tokens` with `entry` in place of the join token, if they hold one. */
const swapJoinToken = (tokens: TokenEntry[], entry: TokenEntry) => [...tokens.filter((token) => token.name !== JOIN_TOKEN_NAME), entry];

/** The next version of `list` with a new join token, in place of the one it holds if any, limited by `limit` or else as the old one was. */
export function newJoinToken(list: MemberList, now: number, limit?: Permission[]): { list: MemberList; token: JoinToken } {
  const { entry, token } = freshJoinToken(limit ?? list.tokens?.find((candidate) => candidate.name === JOIN_TOKEN_NAME)?.limit);
  return { list: nextList(list, (members) => members, now, (tokens) => swapJoinToken(tokens, entry)), token };
}

/**
 * The next list of a mesh this device runs, without the members `keys`. A device listed because it
 * joined with the join token still holds a certificate of it, which members would take again the
 * next time it dials them, so when one of them goes, the token is replaced in the same version:
 * `token` is then the new one to save. Devices listed already stay; one that has joined with the old
 * token but that this device has not listed yet must join again with the new one.
 */
export function withoutMembers(state: Pick<MeshState, "name" | "list">, keys: ReadonlySet<PublicKey>, joinToken: JoinToken | undefined, now: number): { list: MemberList; token?: JoinToken } {
  const members = (list: Member[]) => list.filter((member) => !keys.has(member.key));
  const old = joinToken && tokenOf(state.list, joinToken.key);
  if (!old || !joinToken.adopted.some((key) => keys.has(key))) return { list: nextList(state.list, members, now) };
  const { entry, token } = freshJoinToken(old.limit);
  return { list: nextList(state.list, members, now, (tokens) => swapJoinToken(tokens, entry)), token };
}

/** What adoptGuest decides: refuse the device, or list it (`added`) and save a pairing with it when this device has no record of it (`pair`). */
export type Adoption = { mesh: string } & (
  | { refuse: string }
  | { list: MemberList; added: boolean; name: string; pair?: { name: string; record: Omit<PairedPeer, "version">; replace?: string } });

/**
 * What this device does with `peer`, which showed `cert` in the handshake, when it is the admin of
 * the certificate's mesh and the certificate is of the mesh's join token (`joinToken`): the device
 * joined with `cns mesh join --token`, maybe while nobody was online, and this is the first time
 * it reaches the admin, or one of the next. Undefined for any other certificate, which the caller
 * then treats as a sandbox's (admitSandbox).
 *
 * The admin lists the device as `cns mesh add` would: under the name it chose, or name-2 and so on
 * when another member or token has that name, within the token's limit. It saves a pairing with
 * it when it has no record of it, granted what it lets the mesh's tokens use here (the admin's
 * `cns mesh allow`, nothing until it is set), as a bot's pairing gets nothing unless --grant says
 * so; a sandbox's record of it is replaced. A device listed already is only let in. A device
 * removed here (`revoked`), or a mesh at MAX_MEMBERS, is refused, saying what to do.
 */
export function adoptGuest({ self, peer, cert, states, joinToken, records, unreadable = [], revoked = new Set(), now }: {
  self: PublicKey; peer: PublicKey; cert: SignedCert; states: readonly MeshState[]; joinToken: (state: MeshState) => (JoinToken & { entry: TokenEntry }) | undefined;
  records: readonly PeerEntry[]; unreadable?: readonly SavedKey[]; revoked?: ReadonlySet<string>; now: number;
}): Adoption | undefined {
  let body: Cert;
  try { body = openCert(cert); } catch { return undefined; }
  const state = states.find((candidate) => candidate.name === body.mesh && candidate.admin === body.admin && candidate.admin === self);
  const token = state && joinToken(state);
  if (!state || !token || token.key !== body.token) return undefined;
  if (body.key !== peer) return { mesh: state.name, refuse: "The certificate is for another device." };
  if (revoked.has(fingerprint(peer))) return { mesh: state.name, refuse: `This device was removed from the admin of the mesh ${state.name} (cns peer remove), so the admin does not list it. Pair with the admin again, or ask its person to.` };
  if (unreadable.some((record) => record.publicKey === peer)) return { mesh: state.name, refuse: "The admin has a record of this device that its cns cannot read. Upgrade cns there." };
  const listed = state.list.members.find((member) => member.key === peer);
  const record = records.find((candidate) => candidate.publicKey === peer);
  // A sandbox's record of it, as an older cns saved one, gives way to a pairing; any other record stays as it is.
  const pairing = (name: string) => ({ publicKey: peer, addresses: [], pairedAt: new Date(now).toISOString(), grants: { incoming: memberGrants(state.allow, token.entry.limit), outgoing: [] } });
  let pair: { name: string; record: Omit<PairedPeer, "version">; replace?: string } | undefined;
  if (!record) {
    const taken = new Set([...records.map((candidate) => candidate.name), ...unreadable.map((candidate) => candidate.name)]);
    let name = body.name;
    for (let n = 2; taken.has(name); n++) name = `${body.name.slice(0, 60)}-${n}`;
    pair = { name, record: pairing(name) };
  } else if (record.sandbox) pair = { name: record.name, record: pairing(record.name), replace: record.name };
  if (listed) return { mesh: state.name, list: state.list, added: false, name: listed.name, ...pair ? { pair } : {} };
  if (state.list.members.length >= MAX_MEMBERS) return { mesh: state.name, refuse: `The mesh ${state.name} has ${MAX_MEMBERS} members, as many as it may, so its admin cannot list this device. Ask its person to remove one.` };
  const names = new Set([...state.list.members.map((member) => member.name), ...(state.list.tokens ?? []).map((entry) => entry.name)]);
  let name = body.name;
  for (let n = 2; names.has(name); n++) name = `${body.name.slice(0, 60)}-${n}`;
  const member: Member = { key: peer, name, ...token.entry.limit ? { limit: token.entry.limit } : {} };
  return { mesh: state.name, list: nextList(state.list, (members) => [...members, member], now), added: true, name, ...pair ? { pair } : {} };
}

/** What admitSandbox decides: refuse the sandbox, or save it, replacing an offline sandbox of the same token that had its name. */
export type Admission =
  | { refuse: string }
  | { name: string; record: Omit<PairedPeer, "version">; replace?: { name: string; publicKey: PublicKey } };

/**
 * Whether to let in `peer`, a key this device has no record of, that showed `cert` in the
 * handshake as a sandbox of a mesh. It is admitted when the certificate is its token's and for
 * this key, this device is in that mesh and its list still holds the token, and the name it
 * chose is free here: no record, and no listed member or token, has it. A name held by an
 * offline sandbox of the same token goes to the new one, as a sandbox started again under the
 * same id; one held by an online sandbox (`online`) is refused, and so is a device removed here
 * (`revoked`), any key of a mesh whose admin was removed here, and a token whose sandboxes here
 * number MAX_SANDBOXES already. Every refusal says what to do.
 */
export function admitSandbox({ self, peer, cert, states, records, unreadable = [], revoked = new Set(), online, now }: {
  self: PublicKey; peer: PublicKey; cert: SignedCert; states: readonly MeshState[]; records: readonly PeerEntry[]; unreadable?: readonly SavedKey[];
  revoked?: ReadonlySet<string>; online: (publicKey: PublicKey) => boolean; now: number;
}): Admission {
  let body: Cert;
  try { body = openCert(cert); } catch (error) { return { refuse: `${errorMessage(error)} Start the sandbox again with a token from the mesh's admin.` }; }
  if (body.key !== peer) return { refuse: "The sandbox certificate is for another device." };
  const state = states.find((candidate) => candidate.name === body.mesh && candidate.admin === body.admin);
  if (!state || !inMesh(state, self)) return { refuse: `This device is not in the mesh ${body.mesh}.` };
  if (revoked.has(fingerprint(state.admin))) return { refuse: `The admin of the mesh ${body.mesh} was removed from this device, so it admits none of its sandboxes.` };
  const token = tokenOf(state.list, body.token);
  if (!token) return { refuse: `The mesh ${body.mesh} no longer lists the token this device joined with. Ask its admin for the current one (cns mesh token ${body.mesh} there, for a device that joined with the mesh's token).` };
  if (revoked.has(fingerprint(peer))) return { refuse: "This sandbox was removed from this device (cns peer remove)." };
  if (state.list.members.some((member) => member.key === peer) || unreadable.some((record) => record.publicKey === peer)) return { refuse: "This device has a record of the sandbox's key that it cannot use as a sandbox's." };
  const { name } = body;
  if (state.list.members.some((member) => member.name === name) || state.list.tokens?.some((entry) => entry.name === name)) {
    return { refuse: `${name} is the name of a member of the mesh ${body.mesh}. Join under another name: cns mesh join --token - --name OTHER, or CNS_NAME for a sandbox.` };
  }
  let replace: { name: string; publicKey: PublicKey } | undefined;
  const holder = records.find((record) => record.name === name);
  if (holder || unreadable.some((record) => record.name === name)) {
    if (!holder || holder.mesh !== state.name || holder.sandbox?.token !== token.key) return { refuse: `This device already has a device named ${name}. Join under another name: cns mesh join --token - --name OTHER, or CNS_NAME for a sandbox. The mesh's admin lists it under a free name when they meet.` };
    if (online(holder.publicKey)) return { refuse: `Another device named ${name} that joined with this token is online here. Join under another name (cns mesh join --token - --name OTHER, or CNS_NAME for a sandbox), or stop the other.` };
    replace = { name, publicKey: holder.publicKey };
  }
  const kept = records.filter((record) => record.mesh === state.name && record.sandbox?.token === token.key && record.publicKey !== replace?.publicKey).length;
  if (kept >= MAX_SANDBOXES) return { refuse: `This device keeps ${MAX_SANDBOXES} sandboxes of the token ${token.name} already. It forgets one after ${token.forget ?? FORGET_AFTER_MINUTES} minutes offline; cns peer remove NAME forgets one now.` };
  const at = new Date(now).toISOString();
  return { name, ...replace ? { replace } : {}, record: { publicKey: peer, addresses: [], pairedAt: at, grants: { incoming: memberGrants(state.allow, token.limit), outgoing: [] }, mesh: state.name, sandbox: { token: token.key, seen: at } } };
}

/**
 * The sandboxes this device should forget now: those with no link here (`online`) whose last link
 * ended longer ago than their token's forget time. One whose token is gone goes with planMesh.
 * Time counts only from `since`, when this device's daemon started: a member that was off does
 * not forget, the moment it starts, every sandbox that has had no time to dial it again.
 */
export function staleSandboxes(records: readonly PeerEntry[], states: readonly MeshState[], online: (publicKey: PublicKey) => boolean, now: number, since = 0): Array<{ name: string; publicKey: PublicKey }> {
  return records.flatMap((record) => {
    if (!record.sandbox || online(record.publicKey)) return [];
    const state = states.find((candidate) => candidate.name === record.mesh);
    const minutes = (state && tokenOf(state.list, record.sandbox.token)?.forget) ?? FORGET_AFTER_MINUTES;
    const seen = Math.max(Date.parse(record.sandbox.seen), since);
    return !(now - seen <= minutes * 60_000) ? [{ name: record.name, publicKey: record.publicKey }] : [];
  });
}

/** This device's state for the mesh `name`, if it made or joined one by that name. */
export function readMesh(name: string): MeshState | undefined {
  const content = meshFiles.read(name);
  if (content === undefined) return undefined;
  const file = meshFileSchema.parse(JSON.parse(content));
  const state: MeshState = { name, admin: file.admin, allow: file.allow, signed: file.list, list: openList(file.list, file.admin) };
  if (!file.cert) return state;
  const sandbox = openCert(file.cert);
  if (sandbox.mesh !== name || sandbox.admin !== file.admin) throw new Error("Its sandbox certificate is for another mesh.");
  // A device that joined with a token and that the admin has listed since is a member: its certificate is no longer shown or used.
  if (state.list.members.some((member) => member.key === sandbox.key)) return state;
  return { ...state, cert: file.cert, sandbox };
}

/**
 * Every mesh this device made or joined. One that cannot be read throws rather than being
 * left out, so that nothing acts on part of them: a device that offered a mesh's members
 * every list but one would tell them they had been dropped from it (droppedBy).
 */
export function listMeshes(): MeshState[] {
  return meshFiles.names().flatMap((name) => {
    try { const state = readMesh(name); return state ? [state] : []; }
    catch (error) { throw new Error(`The mesh ${name} saved here cannot be read: ${errorMessage(error)} cns mesh leave ${name} forgets it.`, { cause: error }); }
  });
}

/** Save this device's state for a mesh, replacing what it had. */
export function writeMesh(state: Pick<MeshState, "name" | "admin" | "allow" | "signed" | "cert">): void {
  const content = JSON.stringify(meshFileSchema.parse({ version: 1, admin: state.admin, allow: expandGrants(state.allow), list: state.signed, ...state.cert ? { cert: state.cert } : {} }), null, 2) + "\n";
  if (meshFiles.exists(state.name)) meshFiles.rewrite(state.name, content);
  else meshFiles.create(state.name, content);
}

const endedSchema = z.strictObject({ version: z.literal(1), last: z.int().positive() });

/** The last list version of a mesh named `name` that this device ran and deleted; 0 when it deleted none. */
export function lastVersion(name: string): number {
  const content = endedMeshFiles.read(name);
  return content === undefined ? 0 : endedSchema.parse(JSON.parse(content)).last;
}

/**
 * Delete a mesh this device runs: remember its last list version, then forget it. The
 * version is kept for good, so a mesh made later under the same name starts above it.
 */
export function endMesh(state: Pick<MeshState, "name" | "list">): void {
  const content = JSON.stringify(endedSchema.parse({ version: 1, last: Math.max(state.list.version, lastVersion(state.name)) })) + "\n";
  if (endedMeshFiles.exists(state.name)) endedMeshFiles.rewrite(state.name, content);
  else endedMeshFiles.create(state.name, content);
  removeMesh(state.name);
}

/** Forget a mesh here, and its join token if this device runs it. Its records go at the next applyMeshes. */
export function removeMesh(name: string): void {
  if (meshFiles.exists(name)) meshFiles.remove(name);
  if (joinTokenFiles.exists(name)) joinTokenFiles.remove(name);
}

/** Every saved record this cns can read, and those it cannot, for planMesh. */
export function savedRecords(): { records: PeerEntry[]; unreadable: SavedKey[] } {
  const unreadable: SavedKey[] = [];
  const records = listPeers((name, error) => unreadable.push({ name, publicKey: error instanceof UnreadablePeer ? error.publicKey : undefined }));
  return { records, unreadable };
}

/**
 * Bring this device's records in line with every mesh's list (planMesh), and say what
 * changed. Records of a mesh this device no longer has go first. A device dropped from one
 * mesh may be in another, which can take it only once the first has let go of its record,
 * so a pass that removed records is followed by one more. Secrets this device may no longer
 * keep, such as those of a mesh it left or of a member removed from one, go too (secrets.ts).
 * `records` reads the saved records, savedRecords but in a test.
 */
export function applyMeshes(self: PublicKey, now = Date.now(), records = savedRecords): MeshPlan {
  const states = listMeshes();
  const total: MeshPlan = { create: [], update: [], remove: [] };
  const kept = new Set(states.map((state) => state.name));
  for (const record of listPeers(() => {})) {
    if (record.mesh === undefined || kept.has(record.mesh)) continue;
    removePeerFile(record.name);
    total.remove.push({ name: record.name, publicKey: record.publicKey });
  }
  for (let pass = 0; pass < 2; pass++) {
    let removed = false;
    for (const state of states) {
      // The revoked list is read after the records: a device revoked and then removed meanwhile
      // is either still in the records, so gets no new one, or already on the list.
      const saved = records();
      const plan = planMesh({ self, mesh: state.name, allow: state.allow, list: state.list, ...saved, revoked: revokedDevices(), now, sandbox: state.sandbox });
      for (const { name } of plan.remove) removePeerFile(name);
      for (const { name, incoming } of plan.update) updatePairedPeer(name, (peer) => ({ ...peer, grants: { ...peer.grants, incoming } }));
      for (const { name, record } of plan.create) savePairedPeer(name, record);
      total.create.push(...plan.create);
      total.update.push(...plan.update);
      total.remove.push(...plan.remove);
      removed ||= plan.remove.length > 0;
    }
    if (!removed) break;
  }
  pruneSecrets(self, withSandboxes(states, listPeers(() => {})));
  return total;
}
