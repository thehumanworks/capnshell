import { z } from "zod";
import { errorMessage } from "./errors.js";
import { fingerprint, verify, type Identity, type PublicKey } from "./identity.js";
import type { MeshState } from "./mesh.js";
import { peerNamePattern, settingFiles, trustFiles } from "./peer-files.js";
import { publicKeySchema, revokedDevices } from "./peers.js";
import { IDENTITY } from "./protect-rules.js";
import { keyFingerprint, readKeyFile, secretsPublicKeySchema, type KeyFile } from "./secrets-key.js";
import { endorseFirst, hear, heard, MAX_ANNOUNCED, NONE, pending, sealUnder, trust, type Endorsed } from "./trust-rules.js";

/**
 * Which secrets key the members of a mesh seal to for each other (specs/trust.qnt,
 * docs/adr/0031-a-second-key-for-secrets.md): the signed statements behind trust-rules.ts, kept
 * on disk and passed between daemons.
 *
 * - An announcement: a device says, signed with its identity, which secrets key it has now, or
 *   that it has none once it unprotected. A device that was never protected announces nothing.
 *   Whoever holds the identity can sign one, so nothing acts on an announcement alone.
 * - An endorsement: a mesh's admin says, signed with its identity, which key a member's copies
 *   are sealed to, with a number that grows by one with each. The admin's daemon makes the first
 *   for a member by itself, when it hears the member's first key; any later one is made by
 *   `cns secret trust` on the admin, by a person.
 *
 * Each device keeps, per mesh, the newest endorsement it has heard for each member, the keys
 * each member announced (at most MAX_ANNOUNCED, the newest), and what each member last told it
 * it goes by for this device, in secrets-trust/MESH. Daemons swap these over their links with
 * the `secretKeys` call, beside the member lists and the secrets: any member carries them, none
 * can make or change one, and a member never takes an older endorsement for a newer. A member
 * passing a secret on seals its key to the endorsed secrets key of the reader (sealingKeys,
 * secrets.ts), whoever is asking. A cns from before this answers no `secretKeys`, seals to the
 * identity key as before, and tells nothing; the protected device seals such copies again as
 * they arrive (secrets-at-rest.ts).
 */

export const ANNOUNCE_PROTOCOL = "cns-secrets-key-1";
export const ENDORSE_PROTOCOL = "cns-secrets-endorsement-1";
/** Devices one mesh's file keeps statements of: members, and members that left, whose numbers a member that comes back goes on from. */
const MAX_DEVICES = 256;
/** What one offer holds at most. */
const MAX_OFFER_ENDORSEMENTS = 512;
const MAX_OFFER_ANNOUNCEMENTS = 1024;

const OWN_FILE = "secrets-announcement";
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const signedBytes = (protocol: string, text: string) => Buffer.from(`${protocol}\0${text}`, "utf8");

/** A statement as it is kept and sent: its JSON text and the signature over it. */
const signedSchema = z.strictObject({ text: z.string().max(1024), sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });
export type Signed = z.infer<typeof signedSchema>;

const announcementSchema = z.strictObject({
  v: z.literal(1),
  device: publicKeySchema,
  /** The device's secrets key's public half; null when it has none, after `cns secret unprotect`. */
  key: secretsPublicKeySchema.nullable(),
  at: z.iso.datetime(),
});
const endorsementSchema = z.strictObject({
  v: z.literal(1),
  mesh: z.string().regex(peerNamePattern),
  admin: publicKeySchema,
  device: publicKeySchema,
  /** The key members seal the device's copies to; null for its identity key. */
  key: secretsPublicKeySchema.nullable(),
  serial: z.int().positive(),
  /** admin: the first, which the admin's daemon made by itself; person: cns secret trust. */
  by: z.enum(["admin", "person"]),
  at: z.iso.datetime(),
}).refine((body) => (body.serial === 1) === (body.by === "admin") && !(body.serial === 1 && body.key === null), "Only the first endorsement is the admin's own, and it names a key.");

/** An announcement, checked: which key the device says it has (IDENTITY for none), and when it said so. */
export interface Announcement { device: PublicKey; key: string; at: string; signed: Signed }
/** An endorsement, checked: the mesh's admin says members seal `device`'s copies to `endorsed.key`. */
export interface Endorsement { mesh: string; admin: PublicKey; device: PublicKey; endorsed: Endorsed; at: string; signed: Signed }

/** What one device offers another, and answers with: the statements of the meshes they share. */
const offerSchema = z.object({
  v: z.literal(1),
  announcements: z.array(z.unknown()).max(MAX_OFFER_ANNOUNCEMENTS),
  endorsements: z.array(z.unknown()).max(MAX_OFFER_ENDORSEMENTS),
});
export interface KeysOffer { v: 1; announcements: Signed[]; endorsements: Signed[] }

const keyText = (key: string | null) => key ?? IDENTITY;
const keyField = (key: string) => key === IDENTITY ? null : key;

/** An announcement's statement, once the device's signature checks out; undefined for anything else. */
export function openAnnouncement(value: unknown): Announcement | undefined {
  const signed = signedSchema.safeParse(value);
  if (!signed.success) return undefined;
  try {
    const body = announcementSchema.parse(JSON.parse(signed.data.text));
    if (!verify(body.device, signedBytes(ANNOUNCE_PROTOCOL, signed.data.text), Buffer.from(signed.data.sig, "base64url"))) return undefined;
    return { device: body.device, key: keyText(body.key), at: body.at, signed: signed.data };
  } catch { return undefined; }
}

/** An endorsement of the mesh `state`, once its admin's signature checks out; undefined for anything else, such as another mesh's or one someone else signed. */
export function openEndorsement(value: unknown, state: Pick<MeshState, "name" | "admin">): Endorsement | undefined {
  const signed = signedSchema.safeParse(value);
  if (!signed.success) return undefined;
  try {
    const body = endorsementSchema.parse(JSON.parse(signed.data.text));
    if (body.mesh !== state.name || body.admin !== state.admin) return undefined;
    if (!verify(state.admin, signedBytes(ENDORSE_PROTOCOL, signed.data.text), Buffer.from(signed.data.sig, "base64url"))) return undefined;
    return { mesh: body.mesh, admin: body.admin, device: body.device, endorsed: { key: keyText(body.key), serial: body.serial, byPerson: body.by === "person" }, at: body.at, signed: signed.data };
  } catch { return undefined; }
}

/** An announcement of `key` (IDENTITY for none), signed with this device's identity. */
export function signAnnouncement(identity: Identity, key: string, now = Date.now()): Announcement {
  const text = JSON.stringify(announcementSchema.parse({ v: 1, device: identity.publicKey, key: keyField(key), at: new Date(now).toISOString() }));
  return openAnnouncement({ text, sig: encode(identity.sign(signedBytes(ANNOUNCE_PROTOCOL, text))) })!;
}

/** An endorsement of `endorsed` for `device`, signed by this device as the admin of `state`'s mesh. */
export function signEndorsement(identity: Identity, state: Pick<MeshState, "name" | "admin">, device: PublicKey, endorsed: Endorsed, now = Date.now()): Endorsement {
  if (state.admin !== identity.publicKey) throw new Error("Only the mesh's admin endorses a member's secrets key.");
  const text = JSON.stringify(endorsementSchema.parse({
    v: 1, mesh: state.name, admin: state.admin, device, key: keyField(endorsed.key), serial: endorsed.serial, by: endorsed.byPerson ? "person" : "admin", at: new Date(now).toISOString(),
  }));
  return openEndorsement({ text, sig: encode(identity.sign(signedBytes(ENDORSE_PROTOCOL, text))) }, state)!;
}

/**
 * This device's announcement: its secrets key while it has one (from the moment protect begins
 * until unprotect is done), else none once it had one; undefined when it was never protected,
 * which is nothing to announce. Signed again, and saved, only when the key changed.
 */
export function ownAnnouncement(identity: Identity, file: KeyFile | undefined = readKeyFile(), now = Date.now()): Announcement | undefined {
  const key = file ? file.publicKey : IDENTITY;
  const content = settingFiles.read(OWN_FILE);
  let saved: Announcement | undefined;
  try { saved = content === undefined ? undefined : openAnnouncement(JSON.parse(content)); } catch { saved = undefined; }
  if (saved && saved.device === identity.publicKey && saved.key === key) return saved;
  // Never protected: nothing to say. A saved one that cannot be read was a key once.
  if (content === undefined && key === IDENTITY) return undefined;
  const made = signAnnouncement(identity, key, now);
  const text = JSON.stringify(made.signed) + "\n";
  // The daemon and a command may both sign one at once: either is this device's.
  try { settingFiles.create(OWN_FILE, text); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    settingFiles.rewrite(OWN_FILE, text);
  }
  return made;
}

/** What one device keeps of one mesh's statements. */
export interface TrustStore {
  admin: PublicKey;
  /** The newest endorsement heard or made for each device. */
  endorsements: Map<PublicKey, Endorsement>;
  /** Each device's announced keys, in the order heard, the newest last: each key once, with its newest announcement. */
  announcements: Map<PublicKey, Announcement[]>;
  /** What each member last told this device it goes by for this device: the endorsement's number, 0 for none. */
  told: Map<PublicKey, { serial: number; at: string }>;
}
const storeFileSchema = z.strictObject({
  v: z.literal(1),
  admin: publicKeySchema,
  endorsements: z.array(signedSchema).max(MAX_DEVICES),
  announcements: z.array(signedSchema).max(MAX_DEVICES * MAX_ANNOUNCED),
  told: z.array(z.strictObject({ member: publicKeySchema, serial: z.int().min(0), at: z.iso.datetime() })).max(MAX_DEVICES),
});

const emptyStore = (admin: PublicKey): TrustStore => ({ admin, endorsements: new Map(), announcements: new Map(), told: new Map() });

/** The file of `state`'s mesh as read, and what it holds; a file of another admin's mesh of that name holds nothing for this one. */
function readStoreFile(state: Pick<MeshState, "name" | "admin">): { content: string | undefined; store: TrustStore } {
  const content = trustFiles.read(state.name);
  if (content === undefined) return { content, store: emptyStore(state.admin) };
  let file: z.infer<typeof storeFileSchema>;
  // Read as it would be lost: a member would seal to identity keys again. So a file that cannot be read stops what needs it.
  try { file = storeFileSchema.parse(JSON.parse(content)); }
  catch (error) { throw new Error(`The secrets keys of the mesh ${state.name} saved here cannot be read (${errorMessage(error)}): ${trustFiles.file(state.name)}. Delete the file; the mesh's members send what it held again.`); }
  if (file.admin !== state.admin) return { content, store: emptyStore(state.admin) };
  const store = emptyStore(state.admin);
  for (const value of file.endorsements) {
    const endorsement = openEndorsement(value, state);
    if (endorsement) store.endorsements.set(endorsement.device, endorsement);
  }
  for (const value of file.announcements) {
    const announcement = openAnnouncement(value);
    if (announcement) store.announcements.set(announcement.device, [...store.announcements.get(announcement.device) ?? [], announcement]);
  }
  for (const { member, serial, at } of file.told) store.told.set(member, { serial, at });
  return { content, store };
}

/** What this device keeps of the statements of `state`'s mesh. Throws when the file cannot be read. */
export function readTrust(state: Pick<MeshState, "name" | "admin">): TrustStore {
  return readStoreFile(state).store;
}

/** Listed members that take part in mesh secrets: not the gateway. */
const membersOf = (state: Pick<MeshState, "list">): PublicKey[] => state.list.members.filter((member) => !member.gateway).map((member) => member.key);

/** Keep at most MAX_DEVICES devices: those no longer listed go first, the longest gone first. */
function trimmed(store: TrustStore, state: Pick<MeshState, "list">): TrustStore {
  const listed = new Set(membersOf(state));
  const devices = new Set([...store.endorsements.keys(), ...store.announcements.keys(), ...store.told.keys()]);
  if (devices.size <= MAX_DEVICES) return store;
  const latest = (device: PublicKey) => [store.endorsements.get(device)?.at, ...(store.announcements.get(device) ?? []).map((one) => one.at), store.told.get(device)?.at].filter((at) => at !== undefined).sort().at(-1) ?? "";
  const gone = [...devices].filter((device) => !listed.has(device)).sort((a, b) => latest(a).localeCompare(latest(b)));
  for (const device of gone.slice(0, devices.size - MAX_DEVICES)) {
    store.endorsements.delete(device);
    store.announcements.delete(device);
    store.told.delete(device);
  }
  return store;
}

/** Save what this device keeps of a mesh's statements; with `expected`, only when the file is still as read then. Returns whether it was saved. */
function writeStore(state: Pick<MeshState, "name" | "admin" | "list">, store: TrustStore, expected?: { content: string | undefined }): boolean {
  if (expected && trustFiles.read(state.name) !== expected.content) return false;
  trimmed(store, state);
  const content = JSON.stringify(storeFileSchema.parse({
    v: 1, admin: state.admin,
    endorsements: [...store.endorsements.values()].map((endorsement) => endorsement.signed),
    announcements: [...store.announcements.values()].flat().map((announcement) => announcement.signed),
    told: [...store.told].map(([member, told]) => ({ member, ...told })),
  }), null, 2) + "\n";
  if (trustFiles.exists(state.name)) trustFiles.rewrite(state.name, content);
  else trustFiles.create(state.name, content);
  return true;
}

/**
 * Change what this device keeps of a mesh's statements: `change` edits the store read from the
 * file and says whether it changed anything, which is then saved, unless the file changed since it
 * was read, as when cns secret trust saved an endorsement meanwhile: then all is done again on
 * the new file. Returns whether anything was saved.
 */
function updateStore(state: MeshState, change: (store: TrustStore) => boolean): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { content, store } = readStoreFile(state);
    if (!change(store)) return false;
    if (writeStore(state, store, { content })) return true;
  }
  throw new Error(`The secrets keys of the mesh ${state.name} kept changing while this device saved them.`);
}

/** The endorsement a device goes by for `device`: the newest heard, or none. */
export const viewOf = (store: TrustStore, device: PublicKey): Endorsed => store.endorsements.get(device)?.endorsed ?? NONE;
/** The keys `device` announced, as heard. */
export const announcedOf = (store: TrustStore, device: PublicKey): string[] => (store.announcements.get(device) ?? []).map((announcement) => announcement.key);

/** Keep an announcement: a key not heard before for its device, or a newer announcement of one heard. Returns whether it changed anything. */
function addAnnouncement(store: TrustStore, announcement: Announcement): boolean {
  const list = store.announcements.get(announcement.device) ?? [];
  const known = list.find((one) => one.key === announcement.key);
  if (known && known.at >= announcement.at) return false;
  const order = heard(list.map((one) => one.key), announcement.key);
  store.announcements.set(announcement.device, order.map((key) => key === announcement.key ? announcement : list.find((one) => one.key === key)!));
  return true;
}

/**
 * As the admin of `state`'s mesh: endorse each listed member's first key, the newest it announced,
 * when no key of it is endorsed yet (endorseFirst). Returns whether it endorsed any.
 */
function endorseFirsts(store: TrustStore, state: MeshState, identity: Identity, now: number): boolean {
  let made = false;
  for (const device of membersOf(state)) {
    const view = viewOf(store, device);
    if (view.serial > 0) continue;
    const newest = (store.announcements.get(device) ?? []).filter((one) => one.key !== IDENTITY).sort((a, b) => b.at.localeCompare(a.at))[0];
    if (!newest) continue;
    store.endorsements.set(device, signEndorsement(identity, state, device, endorseFirst(view, announcedOf(store, device), newest.key), now));
    made = true;
  }
  return made;
}

/** Whether `key` is listed in the mesh, other than as its gateway. */
const listed = (state: Pick<MeshState, "list">, key: PublicKey) => state.list.members.some((member) => member.key === key && !member.gateway);

/** The meshes in which this device and `peer` are both listed, and whose admin was not removed here. */
function shared(self: PublicKey, peer: PublicKey, states: readonly MeshState[]): MeshState[] {
  const revoked = revokedDevices();
  return states.filter((state) => listed(state, self) && listed(state, peer) && !revoked.has(fingerprint(state.admin)));
}

/**
 * What this device knows itself, in its files: its own announcement in each mesh it is listed in,
 * and, in each mesh it runs, an endorsement of each member's first key. The daemon runs this
 * before it offers, and cns secret trust before it shows anything. Returns whether anything changed.
 */
export function refreshKeys(identity: Identity, states: readonly MeshState[], now = Date.now()): boolean {
  const own = ownAnnouncement(identity, readKeyFile(), now);
  let changed = false;
  for (const state of states.filter((candidate) => listed(candidate, identity.publicKey))) {
    changed = updateStore(state, (store) => {
      const heardOwn = own !== undefined && addAnnouncement(store, own);
      return (state.admin === identity.publicKey && endorseFirsts(store, state, identity, now)) || heardOwn;
    }) || changed;
  }
  return changed;
}

/** The statements to offer `peer`: those of the members of each mesh both are listed in, and this device's own announcement first. */
export function keysFor(peer: PublicKey, identity: Identity, states: readonly MeshState[]): KeysOffer {
  const self = identity.publicKey;
  const offer: KeysOffer = { v: 1, announcements: [], endorsements: [] };
  if (peer === self || revokedDevices().has(fingerprint(peer))) return offer;
  const meshes = shared(self, peer, states);
  if (!meshes.length) return offer;
  const announcements = new Map<string, Signed>();
  const own = ownAnnouncement(identity);
  if (own) announcements.set(own.signed.text, own.signed);
  for (const state of meshes) {
    const store = readTrust(state);
    const members = new Set(membersOf(state));
    for (const [device, endorsement] of store.endorsements) if (members.has(device)) offer.endorsements.push(endorsement.signed);
    for (const [device, list] of store.announcements) if (members.has(device)) for (const announcement of list) announcements.set(announcement.signed.text, announcement.signed);
  }
  offer.endorsements = offer.endorsements.slice(0, MAX_OFFER_ENDORSEMENTS);
  offer.announcements = [...announcements.values()].slice(0, MAX_OFFER_ANNOUNCEMENTS);
  return offer;
}

/**
 * Take what `from`, a member, offered: in each mesh both are listed in, each endorsement its
 * admin signed for a listed member that is newer than the one held (hear), and each announcement
 * of a listed member signed by it; and note what `from` goes by for this device. As the mesh's
 * admin, endorse any member's first key heard now. Anything else offered is ignored, and so is a
 * mesh whose admin was removed here. Returns whether this device holds anything new to pass on.
 */
export function takeKeys(from: PublicKey, identity: Identity, states: readonly MeshState[], offered: unknown, now = Date.now()): boolean {
  const self = identity.publicKey;
  const offer = offerSchema.safeParse(offered);
  if (!offer.success || from === self || revokedDevices().has(fingerprint(from))) return false;
  const announcements = offer.data.announcements.flatMap((value) => openAnnouncement(value) ?? []);
  let changed = false;
  for (const state of shared(self, from, states)) {
    const members = new Set(membersOf(state));
    const endorsements = offer.data.endorsements.flatMap((value) => {
      const endorsement = openEndorsement(value, state);
      return endorsement && members.has(endorsement.device) ? [endorsement] : [];
    });
    // `from` runs a cns that seals to endorsed keys, and goes by this number for this device.
    const tells = Math.max(0, ...endorsements.filter((endorsement) => endorsement.device === self).map((endorsement) => endorsement.endorsed.serial));
    let news = false;
    updateStore(state, (store) => {
      news = false;
      for (const endorsement of endorsements) {
        if (!hear(viewOf(store, endorsement.device), endorsement.endorsed).taken) continue;
        store.endorsements.set(endorsement.device, endorsement);
        news = true;
      }
      for (const announcement of announcements) if (members.has(announcement.device) && addAnnouncement(store, announcement)) news = true;
      if (state.admin === self && endorseFirsts(store, state, identity, now)) news = true;
      const told = store.told.get(from)?.serial !== tells;
      if (told) store.told.set(from, { serial: tells, at: new Date(now).toISOString() });
      return news || told;
    });
    changed ||= news;
  }
  return changed;
}

/**
 * For secretsFor (secrets.ts): the secrets key to seal to for `device` in a mesh, by its public
 * half, from the endorsement this device goes by; undefined to seal to its identity key. Each
 * mesh's file is read once per lookup made here.
 */
export function sealingKeys(): (state: Pick<MeshState, "name" | "admin">, device: PublicKey) => string | undefined {
  const stores = new Map<string, TrustStore>();
  return (state, device) => {
    const id = `${state.name}\0${state.admin}`;
    let store = stores.get(id);
    if (!store) { store = readTrust(state); stores.set(id, store); }
    const key = sealUnder(viewOf(store, device));
    return key === IDENTITY ? undefined : key;
  };
}

/** What cns mesh list and cns peers show of a member: the key endorsed for it (IDENTITY for none), its number, and the keys it announced since, which wait for cns secret trust. */
export interface MemberKey { key: string; serial: number; byPerson: boolean; waiting: string[] }

/** What this device knows of each member's secrets key in `state`'s mesh; nothing when its file cannot be read, which the commands that need it report. */
export function memberKeys(state: Pick<MeshState, "name" | "admin">): Map<PublicKey, MemberKey> {
  let store: TrustStore;
  try { store = readTrust(state); } catch { return new Map(); }
  const devices = new Set([...store.endorsements.keys(), ...store.announcements.keys()]);
  return new Map([...devices].map((device) => {
    const view = viewOf(store, device);
    return [device, { ...view, waiting: pending(view, announcedOf(store, device)) }];
  }));
}

/**
 * For cns peers: the fingerprint of the secrets key members seal each device's copies to, by its
 * key, from every mesh in `states` that endorsed one; two meshes that endorsed different keys give
 * both. A device with none here is sealed to its identity key.
 */
export function endorsedKeys(states: readonly MeshState[]): Map<PublicKey, string> {
  const found = new Map<PublicKey, Set<string>>();
  for (const state of states) {
    for (const [device, known] of memberKeys(state)) {
      if (known.serial === 0 || known.key === IDENTITY || !listed(state, device)) continue;
      found.set(device, (found.get(device) ?? new Set()).add(keyFingerprint(known.key)));
    }
  }
  return new Map([...found].map(([device, keys]) => [device, [...keys].join(", ")]));
}

/**
 * `cns secret trust`, as the admin of `state`'s mesh: endorse `key`, which `device` announced,
 * with the next number (trust). Saved only on the file as it is then, so two at once cannot share
 * a number: the second is the next again, or refused when its key is endorsed already.
 */
export function trustAnnounced(identity: Identity, state: MeshState, device: PublicKey, key: string, now = Date.now()): Endorsement {
  if (state.admin !== identity.publicKey) throw new Error(`This device is not the admin of the mesh ${state.name}.`);
  let endorsement: Endorsement | undefined;
  updateStore(state, (store) => {
    endorsement = signEndorsement(identity, state, device, trust(viewOf(store, device), announcedOf(store, device), key), now);
    store.endorsements.set(device, endorsement);
    return true;
  });
  return endorsement!;
}
