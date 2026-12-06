import readline from "node:readline";
import { ensureIdentity, type Identity, type PublicKey } from "../identity.js";
import { listMeshes, type MeshState } from "../mesh.js";
import { listPeers } from "../peers.js";
import { IDENTITY } from "../protect-rules.js";
import { keyFingerprint } from "../secrets-key.js";
import { announcedOf, readTrust, refreshKeys, trustAnnounced, viewOf, type TrustStore } from "../secrets-trust.js";
import { secureReady } from "../secure.js";
import { conflict, pending, trustable, type Endorsed } from "../trust-rules.js";
import { memberKey, share } from "./secret-cli.js";

/**
 * `cns secret trust DEVICE` on a mesh's admin device, and what other commands say of which key
 * members seal to (specs/trust.qnt, docs/adr/0031-a-second-key-for-secrets.md). The statements
 * are secrets-trust.ts's; the rules trust-rules.ts's.
 */

/** A key as people read it: its fingerprint, or none for the identity key. */
export const shown = (key: string): string => key === IDENTITY ? "none (its identity key)" : keyFingerprint(key);

/** What this device calls `key` in `state`'s mesh: "this device", its name for a paired device, or the admin's name for the member. */
export function nameIn(state: Pick<MeshState, "list">, key: PublicKey, self: PublicKey): string {
  if (key === self) return "this device";
  return listPeers(() => {}).find((peer) => peer.publicKey === key)?.name ?? state.list.members.find((member) => member.key === key)?.name ?? "a former member";
}

/** The admin's name for `key` in its member list: what cns secret trust takes on the admin. */
const listName = (state: Pick<MeshState, "list">, key: PublicKey) => state.list.members.find((member) => member.key === key)?.name ?? "DEVICE";

/** Listed members that take part in secrets, other than `self`. */
const othersIn = (state: Pick<MeshState, "list">, self: PublicKey) => state.list.members.filter((member) => !member.gateway && member.key !== self).map((member) => member.key);

/** Ask a yes-or-no question at the terminal; no means no. */
async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(`${question} [y/N] `, resolve));
    return /^y(es)?$/i.test(answer.trim());
  } finally { rl.close(); }
}

/** One mesh this device runs, the device in it, and what this device keeps of it. */
/** `waiting`, the keys announced since the endorsed one, which the command asks about; `trustable`, every announced key but the endorsed one, which --key may name. */
interface Place { state: MeshState; device: PublicKey; store: TrustStore; view: Endorsed; waiting: string[]; trustable: string[] }

/** The keys `--key` names among `keys`: none, a full public half, or a fingerprint with or without its spaces. */
function chosen(keys: readonly string[], text: string): string[] {
  const wanted = text.trim().toLowerCase();
  if (wanted === "none") return keys.filter((key) => key === IDENTITY);
  if (/^0[23][0-9a-f]{64}$/.test(wanted)) return keys.filter((key) => key === wanted);
  const compact = wanted.replace(/\s+/g, "");
  if (!/^[0-9a-f]{12}$/.test(compact)) throw new Error(`--key takes the fingerprint cns secret status shows on the device, such as '4f2a 91c0 77de', its full key, or none; not ${text}.`);
  return keys.filter((key) => key !== IDENTITY && keyFingerprint(key).replace(/ /g, "") === compact);
}

/**
 * `cns secret trust DEVICE [--key FINGERPRINT]`, on a mesh's admin device: endorse the key DEVICE
 * announced since its endorsed one, after a person compared its fingerprint with the one the
 * device in their hands shows (cns secret status there). The first key a device announces is
 * endorsed by the admin's daemon by itself; every later change, a new key after a lost passphrase
 * or none after cns secret unprotect, needs this. Members go on sealing to the key endorsed before
 * until they hear of the new endorsement. In every mesh this device runs that lists DEVICE.
 */
export async function trustSecretsKey(device: string, options: { key?: string; state?: string }): Promise<void> {
  await secureReady();
  const identity = ensureIdentity().identity;
  const self = identity.publicKey;
  const meshes = listMeshes();
  const run = meshes.filter((state) => state.admin === self);
  if (!run.length) {
    const admins = meshes.map((state) => `${state.name}'s is ${nameIn(state, state.admin, self)}`);
    throw new Error(`cns secret trust runs on a mesh's admin device, and this device runs no mesh.${admins.length ? ` The admin of ${admins.join("; ")}.` : ""}`);
  }
  // What the daemon would do by itself first: a member's first key is endorsed with nobody asked.
  refreshKeys(identity, meshes);
  const places: Place[] = [];
  for (const state of run) {
    let key: PublicKey;
    try { key = memberKey(state, device); } catch (error) {
      if (/is not a member of the mesh/.test((error as Error).message)) continue;
      throw error;
    }
    const store = readTrust(state);
    const view = viewOf(store, key);
    places.push({ state, device: key, store, view, waiting: pending(view, announcedOf(store, key)), trustable: trustable(view, announcedOf(store, key)) });
  }
  if (!places.length) throw new Error(`No mesh this device runs lists ${device}. cns mesh list shows the members of each.`);

  const candidates = [...new Set(places.flatMap((place) => place.waiting))];
  // An older key, which a person trusted before and replaced, only when --key names it: to undo a mistaken trust.
  const reachable = [...new Set(places.flatMap((place) => place.trustable))];
  if (!candidates.length && options.key === undefined) {
    for (const { state, store, view, device: key } of places) {
      const when = store.endorsements.get(key)?.at;
      console.log(view.serial === 0
        ? `${device} has announced no secrets key in ${state.name}: members seal to its identity key. Once it is protected (cns secret protect there), this device endorses its first key by itself.`
        : `${device}'s secrets key in ${state.name} is ${shown(view.key)}, ${view.byPerson ? "trusted by a person" : "endorsed by this device by itself"}${when ? ` on ${when.slice(0, 16).replace("T", " ")} UTC` : ""}; it has announced no other since.`);
    }
    return;
  }

  // Two keys that show one fingerprint: one was made to look like the other, so only the full key tells them apart.
  const endorsed = places.map((place) => place.view.key).filter((key) => key !== IDENTITY);
  const printed = (key: string) => key === IDENTITY ? "none" : keyFingerprint(key);
  const alike = reachable.filter((key) => key !== IDENTITY && [...reachable, ...endorsed].some((other) => other !== key && other !== IDENTITY && printed(other) === printed(key)));

  let key: string;
  if (options.key !== undefined) {
    if (places.every((place) => place.view.serial === 0)) throw new Error(`${device} has no endorsed secrets key yet, so there is nothing to trust: this device endorses the first key it announces by itself, once it hears of it.`);
    const named = chosen(reachable, options.key);
    if (!named.length) throw new Error(`${device} has not announced ${options.key.trim().toLowerCase() === "none" ? "that it has no key" : `a key with that fingerprint, ${options.key.trim()},`} other than its endorsed one. ${candidates.length ? `It announced since: ${candidates.map(printed).join(", ")}.` : "It has announced none since."}`);
    if (named.length > 1 || alike.includes(named[0]!) && !/^0[23][0-9a-f]{64}$/.test(options.key.trim().toLowerCase())) {
      throw new Error(`Two keys with the fingerprint ${printed(named[0]!)} were announced for ${device}, so one was made to look like the other. Name the full key: cns secret status --json on ${device} shows it as publicKey; then cns secret trust ${device} --key FULLKEY.`);
    }
    key = named[0]!;
  } else {
    if (candidates.length > 1 || candidates.some((candidate) => alike.includes(candidate))) {
      console.error(`${device} announced ${candidates.length} keys since its endorsed one: at most one is the device's. Someone else may hold its identity key.`);
      for (const candidate of candidates) {
        const at = places.flatMap((place) => place.store.announcements.get(place.device) ?? []).filter((one) => one.key === candidate).map((one) => one.at).sort().at(-1);
        console.error(`  ${printed(candidate)}${at ? `\tannounced ${at.slice(0, 16).replace("T", " ")} UTC` : ""}${alike.includes(candidate) ? `\t${candidate}` : ""}`);
      }
      throw new Error(`Run cns secret status on ${device}, and trust only the key it shows: cns secret trust ${device} --key FINGERPRINT (or --key none if it shows it is not protected).`);
    }
    key = candidates[0]!;
  }

  const now = places.filter((place) => place.trustable.includes(key));
  const was = [...new Set(now.map((place) => shown(place.view.key)))];
  console.error(key === IDENTITY ? `${device} announced that it has no secrets key any more (cns secret unprotect).` : `${device} announced a new secrets key.`);
  console.error(`  was  ${was.length === 1 ? was[0] : now.map((place) => `${shown(place.view.key)} (${place.state.name})`).join(", ")}`);
  console.error(`  now  ${shown(key)}`);
  if (options.key === undefined) {
    if (!process.stdin.isTTY) throw new Error(`cns secret trust asks at a terminal. Elsewhere, name the key after comparing it with the one cns secret status shows on ${device}: cns secret trust ${device} --key '${printed(key)}'.`);
    console.error(key === IDENTITY
      ? `Check on ${device} that cns secret status says it is not protected. If it is protected, someone else holds its identity key.`
      : `Compare it with the key cns secret status shows on ${device}, in your hands: if they differ, someone else holds its identity key, and you must not trust it.`);
    if (!await confirm("Trust it?")) { console.error("Nothing was trusted. Members go on sealing to the key endorsed before."); return; }
  }
  for (const place of now) {
    const endorsement = trustAnnounced(identity, place.state, place.device, key);
    console.log(`Trusted ${shown(key)} for ${device} in the mesh ${place.state.name} (endorsement ${endorsement.endorsed.serial}). Members seal what they send it to ${key === IDENTITY ? "its identity key" : "this key"} once they hear of it.`);
  }
  const hint = await share(options);
  if (hint) console.log(hint);
}

/** What happened on this device that the notes are about: its first key, a new key after a lost passphrase, or none. */
export type Change = "protect" | "reset" | "unprotect";

/**
 * The lines `cns secret protect`, `protect --reset` and `unprotect` end with, for each mesh this
 * device is listed in: which key the admin endorses for it, whether a person must run cns secret
 * trust on the admin, and why; and, for a key, the members that have not shown that they run a
 * cns that seals to one, which seal to its identity key. `own` is the key this device holds now
 * (IDENTITY after unprotect). Reads what this device keeps; changes nothing but its own
 * announcement and, on a mesh it runs, its own first endorsement (refreshKeys).
 */
export function trustNotes(identity: Identity, own: string, change: Change): string[] {
  const self = identity.publicKey;
  const meshes = listMeshes().filter((state) => state.list.members.some((member) => member.key === self));
  if (!meshes.length) return [];
  refreshKeys(identity, meshes);
  const lines: string[] = [];
  for (const state of meshes) {
    const store = readTrust(state);
    const view = viewOf(store, self);
    const runs = state.admin === self;
    const admin = runs ? "this device, its admin," : `${nameIn(state, state.admin, self)}, its admin,`;
    const where = runs ? "here" : `on ${nameIn(state, state.admin, self)}`;
    const trustCommand = `cns secret trust ${listName(state, self)}`;
    if (change === "unprotect") {
      if (view.serial === 0 || view.key === IDENTITY) continue;
      lines.push(`${state.name}: members seal what they send this device to its secrets key ${keyFingerprint(view.key)}, which it no longer has, so it cannot open what they send until a person runs ${where}: ${trustCommand}. That makes them seal to its identity key again.`);
      continue;
    }
    if (view.serial === 0) {
      const adminTold = runs || store.told.has(state.admin);
      lines.push(adminTold
        ? `${state.name}: ${admin} endorses this key by itself once it hears of it; members then seal what they send this device to it.`
        : `${state.name}: ${admin} has not shown that it runs a cns that endorses secrets keys (an older cns, or not linked since this one started): until it does, every member seals what it sends this device to its identity key.`);
    } else if (view.key === own) {
      lines.push(`${state.name}: this key is endorsed; members seal what they send this device to it.`);
    } else if (conflict(own, view)) {
      const old = view.key === IDENTITY ? "its identity key" : `the key ${keyFingerprint(view.key)}`;
      lines.push(change === "reset"
        ? `${state.name}: members seal what they send this device to ${old}, which it can no longer open, until a person runs ${where}: ${trustCommand}, and trusts ${keyFingerprint(own)}, the key this device has now. Run it there, and compare the fingerprints.`
        : `${state.name}: ${admin} endorses ${old} for this device, not ${keyFingerprint(own)}. ${view.key === IDENTITY ? "That was this device's choice before" : "If this device never had that key, someone else holds its identity key and announced theirs"}. Run ${where}: ${trustCommand}, and trust only ${keyFingerprint(own)}.`);
    }
    const older = othersIn(state, self).filter((member) => !store.told.has(member) && member !== state.admin);
    if (older.length) {
      lines.push(`${state.name}: ${older.map((member) => nameIn(state, member, self)).join(", ")} ${older.length === 1 ? "has" : "have"} not shown that ${older.length === 1 ? "it runs" : "they run"} a cns that seals to secrets keys (an older cns, or not linked since this one started), so ${older.length === 1 ? "it seals" : "they seal"} what ${older.length === 1 ? "it sends" : "they send"} this device to its identity key: cns upgrade ${older.length === 1 ? nameIn(state, older[0]!, self) : "--all"}.`);
    }
  }
  return lines;
}

/**
 * What cns secret list says of secrets keys, after its table: for each mesh this device is in,
 * the members whose endorsed key it seals to, and, when this device is protected, which members
 * still seal to its identity key and why. Nothing when no key is endorsed or announced.
 */
export function keysSummary(identity: Identity, states: readonly MeshState[], own: string): string[] {
  const self = identity.publicKey;
  const lines: string[] = [];
  for (const state of states.filter((candidate) => candidate.list.members.some((member) => member.key === self))) {
    let store: TrustStore;
    try { store = readTrust(state); } catch (error) { lines.push(`${state.name}: ${(error as Error).message}`); continue; }
    const protectedMembers = state.list.members.filter((member) => !member.gateway && member.key !== self && viewOf(store, member.key).key !== IDENTITY && viewOf(store, member.key).serial > 0);
    if (protectedMembers.length) {
      lines.push(`${state.name}: protected members, sealed to the key the admin endorsed: ${protectedMembers.map((member) => `${nameIn(state, member.key, self)} (${keyFingerprint(viewOf(store, member.key).key)})`).join(", ")}; the others, to their identity key.`);
    }
    if (own === IDENTITY) continue;
    const view = viewOf(store, self);
    if (view.serial === 0 || view.key !== own) {
      lines.push(`${state.name}: this device's key ${keyFingerprint(own)} is not endorsed yet${view.serial > 0 ? `; ${state.admin === self ? "this device" : nameIn(state, state.admin, self)} endorses ${shown(view.key)}: cns secret trust ${listName(state, self)} there` : ""}. Members seal what they send it to ${view.serial > 0 ? "that" : "its identity key"}.`);
      continue;
    }
    const sealing: string[] = [];
    const identityOnes: string[] = [];
    const behind: string[] = [];
    for (const member of othersIn(state, self)) {
      const told = store.told.get(member);
      const name = nameIn(state, member, self);
      if (!told) identityOnes.push(`${name} (an older cns, or not linked since)`);
      // It told this device the endorsement it goes by, an older one: it seals to that key, or to the identity for none.
      else if (told.serial < view.serial) behind.push(name);
      else sealing.push(name);
    }
    lines.push(`${state.name}: this device's key ${keyFingerprint(own)} is endorsed${sealing.length ? `; ${sealing.join(", ")} seal${sealing.length === 1 ? "s" : ""} to it` : ""}${identityOnes.length ? `; to its identity key still: ${identityOnes.join(", ")}` : ""}${behind.length ? `; ${behind.join(", ")} had not heard of it when last linked` : ""}.`);
  }
  return lines;
}
