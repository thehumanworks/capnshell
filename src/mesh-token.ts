import { createPrivateKey, createPublicKey } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import os from "node:os";
import { z } from "zod";
import { ensureIdentity, fingerprint, loadIdentity, PUBLIC_KEY_BYTES, type PublicKey } from "./identity.js";
import { applyMeshes, JOIN_TOKEN_NAME, listMeshes, MAX_MESHES, openList, readMesh, signCert, signedListSchema, tokenOf, writeMesh, type MemberList, type SignedList, type TokenEntry } from "./mesh.js";
import { peerFileExists, peerNamePattern } from "./peer-files.js";
import { suggestedName } from "./pairing.js";
import { advertisedSchema, findPairedPeer, grantsSchema, listPeers, revokedDevices, savePairedPeer, updatePairedPeer, type Permission } from "./peers.js";

/**
 * A mesh bot token: everything a machine nobody sits at, such as a CI runner or a server,
 * needs to be one member of a mesh. The mesh's admin makes it with `cns mesh token`: a new
 * key pair for the bot, listed in the mesh under the bot's name and paired with the admin.
 * The token carries the bot's private key, the signed member list with the bot in it, where
 * to reach the admin, and what members may use on the bot. The admin keeps no copy of the
 * private key.
 *
 * With the token in CNS_TOKEN, any cns command on that machine first makes it the bot
 * (startAsBot): its identity, its pairing with the admin and the mesh, as `cns mesh join`
 * would have left them. `cns up` then runs it as a member others reach, and commands reach
 * the other members. The token works again on a new machine, so a runner that is replaced
 * comes back as the same bot; one machine should use it at a time.
 *
 * A reusable token (`cns mesh token --reusable`, docs/adr/0022-reusable-tokens.md) is no bot's
 * identity but a key the mesh lists as a token. Any number of machines use it at once: each
 * makes its own identity, named by CNS_NAME or its hostname, and a certificate for it signed
 * with the token (startAsSandbox), which members check when it dials them.
 *
 * A mesh's join token (`cns mesh token NAME`, docs/adr/0025-joining-with-a-token.md) is a reusable
 * token for devices people use: `cns mesh join --token` puts this device in the mesh with its own
 * identity (joinWithToken), with no other device online, and the admin lists it when they meet.
 */

export const BOT_TOKEN_PREFIX = "cnsbot1:";
export const REUSABLE_TOKEN_PREFIX = "cnsbot2:";
export const JOIN_TOKEN_PREFIX = "cnsjoin1:";
/** Longer tokens do not fit in a Windows environment variable with room to spare. */
export const MAX_TOKEN_CHARS = 30_000;

const base64url = /^[A-Za-z0-9_-]+$/;
const tokenSchema = z.strictObject({
  v: z.literal(1),
  /** The bot's private key: PKCS#8 Ed25519, base64url. */
  sk: z.string().regex(base64url).refine((value) => Buffer.from(value, "base64url").length === 48),
  list: signedListSchema,
  /** Where the admin's daemon answers, as it advertised then. */
  admin: advertisedSchema,
  /** What other members, and the admin, may use on the bot. */
  allow: grantsSchema,
});

/** A reusable token: the same fields, with the token's private key in place of a bot's. */
const reusableSchema = tokenSchema.extend({ v: z.literal(2) });
/** A mesh's join token: a reusable token without `allow`, which each joining device chooses for itself. */
const joinSchema = tokenSchema.omit({ allow: true }).extend({ v: z.literal(3) });

export interface BotToken {
  keys: { publicKey: PublicKey; privateKey: string };
  signed: SignedList;
  list: MemberList;
  adminAddresses: string[];
  allow: Permission[];
}
/** A reusable token, and its entry in the list it carries. */
export interface ReusableToken extends BotToken { entry: TokenEntry }
/** A mesh's join token, and its entry in the list it carries. */
export type JoinToken = Omit<ReusableToken, "allow">;

/** A token as `cns mesh token` prints it. */
export function mintBotToken(privateKey: string, signed: SignedList, adminAddresses: readonly string[], allow: readonly Permission[]): string {
  return minted(1, privateKey, signed, adminAddresses, allow);
}

/** A reusable token as `cns mesh token --reusable` prints it. */
export function mintReusableToken(privateKey: string, signed: SignedList, adminAddresses: readonly string[], allow: readonly Permission[]): string {
  return minted(2, privateKey, signed, adminAddresses, allow);
}

/** A mesh's join token as `cns mesh token NAME` prints it. */
export function mintJoinToken(privateKey: string, signed: SignedList, adminAddresses: readonly string[]): string {
  const body = { v: 3, sk: privateKey, list: signed, admin: adminAddresses };
  const text = JOIN_TOKEN_PREFIX + Buffer.from(JSON.stringify(body)).toString("base64url");
  if (text.length > MAX_TOKEN_CHARS) throw new Error(`The token would be ${text.length} characters, more than an environment variable safely holds. Remove members or addresses from the mesh, then try again.`);
  checkedJoin(body, (why) => new Error(`Cannot issue a join token: ${why}`));
  return text;
}

function minted(v: 1 | 2, privateKey: string, signed: SignedList, adminAddresses: readonly string[], allow: readonly Permission[]): string {
  const body = { v, sk: privateKey, list: signed, admin: adminAddresses, allow };
  const text = (v === 1 ? BOT_TOKEN_PREFIX : REUSABLE_TOKEN_PREFIX) + Buffer.from(JSON.stringify(body)).toString("base64url");
  if (text.length > MAX_TOKEN_CHARS) throw new Error(`The token would be ${text.length} characters, more than an environment variable safely holds. Remove members or addresses from the mesh, then try again.`);
  const invalid = (why: string) => new Error(`Cannot issue a ${v === 1 ? "bot" : "reusable"} token: ${why}`);
  if (v === 1) checkedBot(body, invalid); else checkedReusable(body, invalid);
  return text;
}

/** The public key of a PKCS#8 Ed25519 private key, or an error for anything else. */
function publicKeyOf(sk: string, invalid: (why: string) => Error): PublicKey {
  try {
    const key = createPrivateKey({ key: Buffer.from(sk, "base64url"), format: "der", type: "pkcs8" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error();
    return (createPublicKey(key).export({ format: "der", type: "spki" }) as Buffer).subarray(-PUBLIC_KEY_BYTES).toString("base64url");
  } catch { throw invalid("the private key is not a valid Ed25519 key."); }
}

/** A reusable token's fields, key and signature, checked as checkedBot checks a bot's, and its key listed as a token. */
function checkedReusable(value: unknown, invalid: (why: string) => Error): ReusableToken {
  const parsed = reusableSchema.safeParse(value);
  if (!parsed.success) throw invalid(`the token fields do not match the ${REUSABLE_TOKEN_PREFIX.slice(0, -1)} format.`);
  const body = parsed.data;
  const publicKey = publicKeyOf(body.sk, invalid);
  let list: MemberList;
  try { list = openList(body.list); }
  catch { throw invalid("the signed member list is invalid or its admin signature did not verify."); }
  const entry = tokenOf(list, publicKey);
  if (!entry) throw invalid("the token's key is not listed as a token in the signed member list.");
  return { keys: { publicKey, privateKey: body.sk }, signed: body.list, list, adminAddresses: body.admin, allow: body.allow, entry };
}

/** A join token's fields, key and signature, checked as checkedReusable checks a reusable token's, and its key listed as the mesh's join token. */
function checkedJoin(value: unknown, invalid: (why: string) => Error): JoinToken {
  const parsed = joinSchema.safeParse(value);
  if (!parsed.success) throw invalid(`the token fields do not match the ${JOIN_TOKEN_PREFIX.slice(0, -1)} format.`);
  const body = parsed.data;
  const publicKey = publicKeyOf(body.sk, invalid);
  let list: MemberList;
  try { list = openList(body.list); }
  catch { throw invalid("the signed member list is invalid or its admin signature did not verify."); }
  const entry = tokenOf(list, publicKey);
  if (!entry || entry.name !== JOIN_TOKEN_NAME) throw invalid("the token's key is not listed as the mesh's join token in the signed member list.");
  return { keys: { publicKey, privateKey: body.sk }, signed: body.list, list, adminAddresses: body.admin, entry };
}

/** Both ends check the same fields, key and signature. Never include token data or a raw parser error in a diagnostic. */
function checkedBot(value: unknown, invalid: (why: string) => Error): BotToken {
  const parsed = tokenSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "admin") throw invalid("invalid admin address list.");
    if (field === "sk") throw invalid("invalid bot private key.");
    if (field === "list") throw invalid("invalid signed member list.");
    throw invalid("the token fields do not match the cnsbot1 format.");
  }
  const body = parsed.data;
  const publicKey = publicKeyOf(body.sk, invalid);
  let list: MemberList;
  try { list = openList(body.list); }
  catch { throw invalid("the signed member list is invalid or its admin signature did not verify."); }
  if (list.admin === publicKey) throw invalid("the token contains the admin's own key, not a bot key.");
  if (!list.members.some((member) => member.key === publicKey)) throw invalid("the bot key is not listed in the signed member list.");
  return { keys: { publicKey, privateKey: body.sk }, signed: body.list, list, adminAddresses: body.admin, allow: body.allow };
}

/** An explicitly named file may be a mounted secret (including a projected symlink). Do not block on pipes or read unbounded input. */
export function readBotTokenFile(path: string): string {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); }
  catch { throw new Error("Cannot read --token-file. Pass the path to a readable token file, not the token itself."); }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("--token-file must name a regular file.");
    // Allow space for line wrapping and line endings. The token itself has a smaller limit.
    const bytes = Buffer.alloc(64 * 1024 + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) return bytes.toString("utf8", 0, used);
      used += n;
    }
    throw new Error("The token file is too long (over 64 KiB). Use only stdout from cns mesh token.");
  } finally { closeSync(fd); }
}

/** Where a token came from: the environment, --token-file, a code from `cns mesh token --code` (cns mesh join --code), or cns mesh join --token. */
type TokenSource = "CNS_TOKEN" | "token file" | "code" | "--token";
const sourceLabel = (source: TokenSource) => source === "code" ? "token from the code" : source === "--token" ? "token" : source;

/** A token without its transport formatting (outer quotes and whitespace). */
function unwrapped(value: string, source: TokenSource): string {
  let text = value.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1).trim();
  if (!text) throw new Error(source === "token file" ? "The token file is empty." : source === "--token" ? "The token is empty. Give the token that cns mesh token NAME prints on the mesh's admin, or --token - to read it from stdin." : "CNS_TOKEN is set but empty. Set it to the token, or unset it to run as a regular device.");
  return text;
}

/** The JSON a token of `prefix` carries, allowing only line wrapping inside it. */
function payload(text: string, prefix: string, source: TokenSource): { body: unknown; invalid: (why: string) => Error } {
  const invalid = (why: string) => new Error(`Invalid ${sourceLabel(source)} (${text.length} characters): ${why}`);
  if (!text.startsWith(prefix)) {
    if (prefix === JOIN_TOKEN_PREFIX) throw invalid(text.startsWith(BOT_TOKEN_PREFIX) || text.startsWith(REUSABLE_TOKEN_PREFIX) ? `that is a token for a bot or sandboxes, which a machine uses with CNS_TOKEN. For this device, use the mesh's join token: cns mesh token NAME on the admin.` : `the value must start with ${JOIN_TOKEN_PREFIX} and contain only the token that cns mesh token NAME prints on the mesh's admin.`);
    if (text.startsWith(JOIN_TOKEN_PREFIX)) throw invalid("that is a mesh's join token, for a device people use: run cns mesh join --token - and give it the token, rather than set CNS_TOKEN.");
    throw invalid(`the value must start with ${BOT_TOKEN_PREFIX} or ${REUSABLE_TOKEN_PREFIX} and contain only the token printed by cns mesh token.`);
  }
  const encoded = text.slice(prefix.length).replace(/[ \t\r\n]+/g, "");
  if (prefix.length + encoded.length > MAX_TOKEN_CHARS) throw invalid("the value is too long to be a cns mesh bot token.");
  if (!base64url.test(encoded)) throw invalid("set it to only the token from stdout, without the instructions from stderr.");
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) throw new Error();
    return { body: JSON.parse(bytes.toString("utf8")), invalid };
  } catch { throw invalid(`the payload after ${prefix} is incomplete or damaged. Transfer stdout directly to a secret store or private file.`); }
}

/** Read a whole token, allowing only transport formatting (outer quotes, whitespace and line wrapping). */
export function decodeBotToken(value: string, source: TokenSource = "CNS_TOKEN"): BotToken {
  const { body, invalid } = payload(unwrapped(value, source), BOT_TOKEN_PREFIX, source);
  return checkedBot(body, invalid);
}

/** Read a whole reusable token, as decodeBotToken reads a bot's. */
export function decodeReusableToken(value: string, source: TokenSource = "CNS_TOKEN"): ReusableToken {
  const { body, invalid } = payload(unwrapped(value, source), REUSABLE_TOKEN_PREFIX, source);
  return checkedReusable(body, invalid);
}

/** Read a whole join token, as decodeBotToken reads a bot's. */
export function decodeJoinToken(value: string, source: TokenSource = "--token"): JoinToken {
  const { body, invalid } = payload(unwrapped(value, source), JOIN_TOKEN_PREFIX, source);
  return checkedJoin(body, invalid);
}

/** Whether a token is a reusable one, by its prefix: decided before anything else is read. */
export const isReusable = (value: string): boolean => {
  const text = value.trim().replace(/^["']/, "");
  return text.startsWith(REUSABLE_TOKEN_PREFIX);
};

/**
 * Make this machine the bot a token describes, saving what is missing: its identity, its
 * pairing with the admin and the mesh. What is already saved is kept, such as a newer
 * member list. A machine that is already another device is refused: it has an identity of
 * its own, which the token must not replace.
 */
export function startAsBot(text: string, source: TokenSource = "CNS_TOKEN"): { created: boolean; token: BotToken } {
  if (isReusable(text)) return startAsSandbox(text, source);
  const token = decodeBotToken(text, source);
  const subject = source === "CNS_TOKEN" ? source : `The ${sourceLabel(source)}`;
  // A token is no person's decision to trust its admin again (revokeDevice): only pairing is.
  if (revokedDevices().has(fingerprint(token.list.admin))) {
    const next = source === "token file" ? "Get a new token from an admin you trust, or delete the token file." : source === "code" ? "Get a new code from an admin you trust." : "Get a new token from an admin you trust, or unset CNS_TOKEN.";
    throw new Error(`${subject} is for a mesh run by the device with fingerprint ${fingerprint(token.list.admin)}, which was removed from this machine, so it is refused. ${next}`);
  }
  const { identity, created } = ensureIdentity(token.keys);
  if (identity.publicKey !== token.keys.publicKey) {
    throw new Error(`${subject} makes this machine a mesh bot, but it is already another device (${identity.fingerprint}). Run the bot with a configuration directory of its own: CNS_CONFIG_DIR=DIRECTORY.`);
  }
  const { list } = token;
  if (!findPairedPeer(list.admin)) {
    const wanted = list.members.find((member) => member.key === list.admin)!.name;
    let name = peerNamePattern.test(wanted) ? wanted : "admin";
    for (let n = 2; peerFileExists(name); n++) name = `${wanted.slice(0, 60)}-${n}`;
    savePairedPeer(name, { publicKey: list.admin, addresses: token.adminAddresses, pairedAt: new Date().toISOString(), grants: { incoming: token.allow, outgoing: [] } });
  }
  if (!readMesh(list.mesh)) {
    writeMesh({ name: list.mesh, admin: list.admin, allow: token.allow, signed: token.signed });
    applyMeshes(identity.publicKey);
  }
  return { created, token };
}

/** The name a sandbox gives itself: CNS_NAME, or else this machine's hostname as cns pair suggests it. */
export function sandboxName(name = process.env.CNS_NAME): { name: string; chosen: boolean } {
  const chosen = name !== undefined && name.trim() !== "";
  const value = chosen ? name!.trim() : suggestedName(os.hostname());
  if (!peerNamePattern.test(value)) throw new Error(`CNS_NAME is ${JSON.stringify(value.slice(0, 80))}, but a name has 1-64 letters, numbers, underscores or hyphens and starts with a letter or number. Set CNS_NAME to such a name, such as the sandbox's id.`);
  return { name: value, chosen };
}

/**
 * Make this machine a sandbox of the mesh a reusable token is for: a new identity of its own,
 * and a certificate for it, signed with the token, under the name CNS_NAME gives (or the
 * hostname). The token's private key is not saved. A machine that already joined with this
 * token goes on as it was, under the name it joined with; any other machine that already has
 * an identity is refused, as for a bot token, so a token set by mistake cannot put a person's
 * device in a mesh.
 */
export function startAsSandbox(text: string, source: TokenSource = "CNS_TOKEN", requested = process.env.CNS_NAME): { created: boolean; token: ReusableToken; name: string } {
  const token = decodeReusableToken(text, source);
  const { list } = token;
  const subject = source === "CNS_TOKEN" ? source : `The ${sourceLabel(source)}`;
  if (revokedDevices().has(fingerprint(list.admin))) {
    throw new Error(`${subject} is for a mesh run by the device with fingerprint ${fingerprint(list.admin)}, which was removed from this machine, so it is refused. Get a new token from an admin you trust${source === "token file" ? ", or delete the token file" : ", or unset CNS_TOKEN"}.`);
  }
  const { name, chosen } = sandboxName(requested);
  const existing = loadIdentity();
  if (existing) {
    const state = readMesh(list.mesh);
    if (state?.admin === list.admin && state.sandbox?.key === existing.publicKey && state.sandbox.token === token.keys.publicKey) {
      if (chosen && state.sandbox.name !== name) {
        throw new Error(`This machine joined the mesh ${list.mesh} as ${state.sandbox.name}, not ${name}. A sandbox keeps the name it started with. To start one under another name, give it a configuration directory of its own: CNS_CONFIG_DIR=DIRECTORY.`);
      }
      return { created: false, token, name: state.sandbox.name };
    }
    throw new Error(`${subject} makes this machine a sandbox of the mesh ${list.mesh}, but it is already a cns device (${existing.fingerprint}). Run the sandbox with a configuration directory of its own: CNS_CONFIG_DIR=DIRECTORY. A sandbox made from a copy of another's disk needs one too, as it would have that sandbox's identity.`);
  }
  if (listMeshes().length >= MAX_MESHES) throw new Error(`This machine is in ${MAX_MESHES} meshes, as many as it may be.`);
  if (readMesh(list.mesh)) throw new Error(`This machine has a mesh named ${list.mesh} but no identity. Remove it from its configuration directory first, or use an empty one: CNS_CONFIG_DIR=DIRECTORY.`);
  const { identity, created } = ensureIdentity();
  const cert = signCert({ mesh: list.mesh, admin: list.admin, token: token.keys.publicKey, key: identity.publicKey, name }, token.keys.privateKey);
  writeMesh({ name: list.mesh, admin: list.admin, allow: token.allow, signed: token.signed, cert });
  applyMeshes(identity.publicKey);
  // The list holds no address for the admin unless it was added to it: the token says where it was.
  const admin = listPeers(() => {}).find((peer) => peer.publicKey === list.admin && peer.mesh === list.mesh);
  if (admin && !admin.addresses.length && token.adminAddresses.length) updatePairedPeer(admin.name, (peer) => ({ ...peer, addresses: token.adminAddresses }));
  return { created, token, name };
}

/**
 * What joinWithToken did: joined as a guest under `name` (`joined`), or again with another token or
 * name (`again`); saved the mesh of a list that holds this device already (`listed`); or nothing,
 * as this device is a member already (`member`) or joined with this token under this name already
 * and waits for the admin (`waiting`). `admin` is this device's name for the admin.
 */
export interface Joined { token: JoinToken; list: MemberList; name: string; status: "joined" | "again" | "waiting" | "listed" | "member"; admin: string }

/**
 * Put this device in the mesh a join token is for, with its own identity (made now if it has
 * none), under `name`, letting members use `allow` here. No other device need be online: this
 * signs a certificate for this device's key with the token, and saves the mesh with it, a
 * pairing with the admin and a record of every listed member, which its daemon then dials. The
 * members take it in as a guest by the certificate, and the admin lists it when they meet
 * (mesh.ts adoptGuest). The token's private key is not saved.
 *
 * A device that joined with an older token, or under another name, and is not listed yet joins
 * again with this one. A newer list saved here is kept; one that no longer holds this token says
 * it was revoked. A device the list holds already only saves the mesh, as cns mesh join --via does.
 */
export function joinWithToken(text: string, { mesh, name: requested, allow }: { mesh?: string; name?: string; allow: Permission[] }): Joined {
  const token = decodeJoinToken(text);
  const { list } = token;
  if (mesh !== undefined && mesh !== list.mesh) throw new Error(`The token is for the mesh ${list.mesh}, not ${mesh}. Leave out the mesh's name, or check which token you have.`);
  if (revokedDevices().has(fingerprint(list.admin))) {
    throw new Error(`The token is for a mesh run by the device with fingerprint ${fingerprint(list.admin)}, which was removed from this device, so it is refused. Get a token from an admin you trust.`);
  }
  const name = requested ?? suggestedName(os.hostname());
  if (!peerNamePattern.test(name)) throw new Error(`--name is ${JSON.stringify(name.slice(0, 80))}, but a name has 1-64 letters, numbers, underscores or hyphens and starts with a letter or number.`);
  const { identity } = ensureIdentity();
  const self = identity.publicKey;
  if (self === list.admin) throw new Error(`This device runs the mesh ${list.mesh}, so it is in it already.`);
  const existing = readMesh(list.mesh);
  if (existing && existing.admin !== list.admin) throw new Error(`This device is in another mesh named ${list.mesh}, run by the device with fingerprint ${fingerprint(existing.admin)}. Leave it first: cns mesh leave ${list.mesh}.`);
  if (!existing && listMeshes().length >= MAX_MESHES) throw new Error(`This device is in ${MAX_MESHES} meshes, as many as it may be. Leave one first: cns mesh leave NAME.`);
  // Keep the newest list: one saved here may be newer than the token's.
  const kept = existing && existing.list.version > list.version ? { signed: existing.signed, list: existing.list } : { signed: token.signed, list };
  const listed = kept.list.members.find((member) => member.key === self);
  const records = () => listPeers(() => {});
  if (!listed && !tokenOf(kept.list, token.keys.publicKey)) {
    throw new Error(`The token was revoked: the newest list of the mesh ${list.mesh} here, version ${kept.list.version}, no longer holds it. Ask the mesh's admin for the current one (cns mesh token ${list.mesh} there).`);
  }
  // A member already: nothing to change; cns mesh allow changes what members may use here.
  const adminHere = () => records().find((record) => record.publicKey === list.admin)?.name ?? "the admin";
  if (listed && existing) return { token, list: kept.list, name: listed.name, status: "member", admin: adminHere() };
  if (existing?.sandbox?.key === self && existing.sandbox.token === token.keys.publicKey && existing.sandbox.name === name) return { token, list: kept.list, name, status: "waiting", admin: adminHere() };
  if (!listed) {
    const other = kept.list.members.some((member) => member.name === name) ? "member" : kept.list.tokens?.some((entry) => entry.name === name) ? "token" : undefined;
    if (other) throw new Error(`The mesh ${list.mesh} already has a ${other} named ${name}. Join under another name: cns mesh join --token - --name OTHER.`);
  }
  // The admin is a member like the others here: it may use what this device allows members.
  let admin = records().find((record) => record.publicKey === list.admin)?.name;
  if (!admin) {
    const wanted = kept.list.members.find((member) => member.key === list.admin)!.name;
    admin = wanted;
    for (let n = 2; peerFileExists(admin); n++) admin = `${wanted.slice(0, 60)}-${n}`;
    savePairedPeer(admin, { publicKey: list.admin, addresses: token.adminAddresses, pairedAt: new Date().toISOString(), grants: { incoming: allow, outgoing: [] } });
  }
  const cert = listed ? undefined : signCert({ mesh: list.mesh, admin: list.admin, token: token.keys.publicKey, key: self, name }, token.keys.privateKey);
  writeMesh({ name: list.mesh, admin: list.admin, allow, signed: kept.signed, ...cert ? { cert } : {} });
  applyMeshes(self);
  return { token, list: kept.list, name: listed?.name ?? name, status: listed ? "listed" : existing ? "again" : "joined", admin };
}
