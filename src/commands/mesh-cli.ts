import os from "node:os";
import { errorMessage } from "../errors.js";
import { paint } from "../color.js";
import { ensureIdentity, fingerprint, loadIdentity, newKeyPair, type PublicKey } from "../identity.js";
import { joinWithToken, mintBotToken, mintJoinToken, mintReusableToken, startAsBot } from "../mesh-token.js";
import { applyMeshes, endMesh, firstList, FORGET_AFTER_MINUTES, JOIN_TOKEN_NAME, lastVersion, listMeshes, listsFor, MAX_FORGET_AFTER_MINUTES, memberGrants, MAX_MESHES, MAX_TOKENS, newJoinToken, nextList, readJoinToken, removeJoinToken, TOKENS_SINCE, openLists, readMesh, removeMesh, signList, tokenOf, withoutMembers, writeJoinToken, writeMesh, type Member, type MeshState, type TokenEntry } from "../mesh.js";
import { meshFiles, peerNamePattern } from "../peer-files.js";
import { DEFAULT_INVITE_MS, MAX_INVITE_MS, suggestedName } from "../pairing.js";
import { botTokenForCode, hostCode, MAX_WRONG_CODES, PairingCodeError, parseCode } from "../pairing-code.js";
import { builtInRelay } from "../relay-config.js";
import { describeGrants, expandGrants, getPeer, listPeers, permissionsOf, resolvePeer, revokedDevices, savePairedPeer, type Permission } from "../peers.js";
import { heldSecrets } from "../secrets.js";
import { IDENTITY } from "../protect-rules.js";
import { keyFingerprint } from "../secrets-key.js";
import { memberKeys } from "../secrets-trust.js";
import { connectDevice } from "./connect-device.js";
import { promptHidden } from "./secret-cli.js";
import { connectControl } from "./daemon.js";
import { unpair } from "./pairing-cli.js";

interface StateOption { state?: string }

/** How long cns mesh join waits for the admin to answer. */
const JOIN_MS = 30_000;

const wordsOf = (words: readonly string[] | string | undefined): string[] =>
  (Array.isArray(words) ? words : words === undefined ? [] : [words]).flatMap((word) => word.split(",")).map((word) => word.trim()).filter(Boolean);
/**
 * Grants for a mesh: a member list, a bot token, or what members may use here. None holds a port
 * word, which a member's older cns could not read: a port is granted on a direct pairing.
 */
const grantsFrom = (words: readonly string[] | string | undefined): Permission[] => expandGrants(wordsOf(words));

function requireMesh(name: string): MeshState {
  const state = readMesh(name);
  if (!state) throw new Error(`This device has no mesh named ${name}. cns mesh list shows its meshes.`);
  return state;
}

/** The mesh `name`, which this device must run. */
function adminOf(name: string, self: PublicKey): MeshState {
  const state = requireMesh(name);
  if (state.admin !== self) throw new Error(`Only the mesh's admin changes who is in it: run this on ${adminName(state)}.`);
  return state;
}

/** What this device calls a mesh's admin: its pairing, or on a sandbox, the mesh's record of it. */
export function adminName(state: MeshState): string {
  const peers = listPeers(() => {});
  return (peers.find((peer) => peer.publicKey === state.admin && peer.mesh === undefined) ?? peers.find((peer) => peer.publicKey === state.admin && peer.mesh === state.name))?.name
    ?? `the device with fingerprint ${fingerprint(state.admin)}`;
}

/** Refuse a new mesh where this device already has one by that name, or has as many as it may. */
function checkRoom(name: string): void {
  if (!peerNamePattern.test(name)) throw new Error("Mesh names contain 1-64 letters, numbers, underscores or hyphens and start with a letter or number.");
  if (meshFiles.exists(name)) throw new Error(`This device already has a mesh named ${name}. cns mesh list shows it.`);
  if (listMeshes().length >= MAX_MESHES) throw new Error(`This device is in ${MAX_MESHES} meshes, as many as it may be. Leave one first: cns mesh leave NAME.`);
}

/**
 * Tell the running daemon that the mesh lists saved here changed, so it brings the records in
 * line and offers linked devices the new lists. With no daemon, bring the records in line
 * here; the daemon offers the lists when it starts. Says whether a daemon took the change.
 */
export async function settle(options: StateOption, self: PublicKey): Promise<boolean> {
  let control: Awaited<ReturnType<typeof connectControl>>;
  try { control = await connectControl(options.state); }
  catch { applyMeshes(self); return false; }
  try {
    await control.remote.meshChanged();
    return true;
  } catch (error) {
    applyMeshes(self);
    console.error(`The running daemon did not take the change (${errorMessage(error)}). Restart it so it does: cns daemon restart.`);
    return false;
  } finally { control.close(); }
}

/** `cns mesh create NAME`: start a mesh that this device runs, with only this device in it. */
export async function createMesh(name: string, options: StateOption): Promise<void> {
  checkRoom(name);
  const { identity } = ensureIdentity();
  const list = firstList(name, { key: identity.publicKey, name: suggestedName(os.hostname()) }, Date.now(), lastVersion(name));
  writeMesh({ name, admin: identity.publicKey, allow: [], signed: signList(list, identity) });
  await settle(options, identity.publicKey);
  console.log(`${paint(process.stdout).green(`Created the mesh ${name}`)}, run by this device. A device paired with this one that may use its shell joins with cns mesh join ${name} --via NAME, where NAME is its name for this device. To add others, or limit one: cns mesh add ${name} DEVICE.`);
}

/**
 * `cns mesh add NAME DEVICE...`: put paired devices in the mesh, or change the limit of ones in it.
 * With --gateway, DEVICE is the cns gateway: members let it in and never dial it or share secrets
 * with it, and unless --limit says otherwise it may use on them at most what it may use here.
 */
export async function addMembers(name: string, devices: string[], options: StateOption & { limit?: string; gateway?: boolean }): Promise<void> {
  const { identity } = ensureIdentity();
  const state = adminOf(name, identity.publicKey);
  const limit = options.limit === undefined ? undefined : grantsFrom(options.limit);
  if (options.gateway && devices.length !== 1) throw new Error("Add the gateway on its own: cns mesh add NAME GATEWAY --gateway.");
  const added: Member[] = devices.map((device) => {
    const entry = getPeer(device);
    if (!entry) throw new Error(`No paired device is saved as ${device}. Pair with it first: cns pair.`);
    if (entry.mesh !== undefined) throw new Error(`${device} is here as a member of the mesh ${entry.mesh}. A mesh takes only devices paired with its admin directly, which they join through.`);
    if (options.gateway) return { key: entry.publicKey, name: device, limit: limit ?? permissionsOf(entry.grants.incoming), gateway: true };
    // The gateway has no address and lets this device use nothing; as a plain member, members would dial it and share secrets with it.
    if (!entry.addresses.length && !entry.grants.outgoing.length) console.error(`${device} has no address and lets this device use nothing, as the cns gateway does. If it is the gateway, add it with --gateway instead.`);
    return { key: entry.publicKey, name: device, ...entry.addresses.length ? { addresses: entry.addresses } : {}, ...limit ? { limit } : {} };
  });
  const keys = new Set(added.map((member) => member.key));
  const list = nextList(state.list, (members) => [...members.filter((member) => !keys.has(member.key)), ...added], Date.now());
  writeMesh({ ...state, signed: signList(list, identity) });
  const live = await settle(options, identity.publicKey);
  if (options.gateway) {
    console.log(`The mesh ${name} lists the gateway as ${devices[0]} (version ${list.version}). It may use at most ${describeGrants(added[0]!.limit ?? [])} on each member, within what that member allows members.`);
    console.log("Connectors approved for all devices reach the members once the gateway lists its devices again (list_peers). Members on a cns from before 2.6.0 cannot read this list and leave the mesh: upgrade them, then run cns mesh join there again.");
  } else {
    console.log(`The mesh ${name} lists ${devices.join(", ")} (version ${list.version})${limit ? `, each limited to ${describeGrants(limit)} on other members` : ""}.`);
    console.log(`On each, run: cns mesh join ${name} --via DEVICE, where DEVICE is its name for this device.`);
  }
  if (!live) console.log("Start this device's daemon so members get the new list: cns up.");
}

/** Refuse BOT as a new bot's or token's name in `state`: a member, a token, or a device saved here, has it. */
function checkBotName(state: MeshState, bot: string): void {
  if (!peerNamePattern.test(bot)) throw new Error("Names contain 1-64 letters, numbers, underscores or hyphens and start with a letter or number.");
  if (state.list.members.some((member) => member.name === bot)) throw new Error(`The mesh ${state.name} already lists a member named ${bot}. Choose another name, or check the existing member with cns mesh list ${state.name}.`);
  if (state.list.tokens?.some((token) => token.name === bot)) throw new Error(`The mesh ${state.name} already lists a reusable token named ${bot}. Choose another name, or revoke it first: cns mesh remove ${state.name} ${bot}.`);
  const peer = getPeer(bot);
  if (peer) {
    const mesh = peer.mesh ?? listMeshes().find((state) => state.list.members.some((member) => member.key === peer.publicKey))?.name;
    if (mesh) throw new Error(`${bot} is saved here for a member of the mesh ${mesh}. Choose another name.`);
    throw new Error(`${bot} is still paired with this device (fingerprint ${peer.fingerprint}). If this is the old bot, run cns peer remove ${bot}, then retry. Otherwise choose another name.`);
  }
}

/**
 * `cns mesh token NAME BOT [--allow GRANTS]`: a token that makes a machine nobody sits at a
 * member of the mesh, as BOT (mesh-token.ts); members may use all on it unless --allow says
 * less. The token goes to stdout, once, so it can be piped into a secret store; this device
 * keeps only the bot's public key.
 *
 * With --code, the token goes instead to the machine that types the short code this shows,
 * with `cns mesh join --code CODE`, through the relay as a pairing invite does
 * (pairing-code.ts). Nothing is saved here until a machine proves it knows the code, so a
 * code that expires or is typed wrong three times leaves the mesh as it was.
 */
export async function botToken(name: string, bot: string | undefined, options: StateOption & { allow?: string; grant?: string; limit?: string; code?: boolean; expires?: string; reusable?: boolean; forgetAfter?: string; rotate?: boolean; revoke?: boolean }): Promise<void> {
  if (bot === undefined) { await joinToken(name, options); return; }
  if (options.rotate || options.revoke) throw new Error(`--rotate and --revoke are for the mesh's join token: cns mesh token ${name} --rotate. To revoke a bot or a reusable token: cns mesh remove ${name} ${bot}.`);
  if (bot === JOIN_TOKEN_NAME) throw new Error(`${JOIN_TOKEN_NAME} is the name of the mesh's join token, which cns mesh token ${name} shows. Name the bot or token otherwise.`);
  if (options.reusable) { await reusableToken(name, bot, options); return; }
  if (options.forgetAfter !== undefined) throw new Error("--forget-after goes with --reusable: a bot made by a one-bot token is a member until it is removed.");
  const { identity } = ensureIdentity();
  const state = adminOf(name, identity.publicKey);
  const allow = grantsFrom(options.allow ?? "all");
  // What the bot may use on this device, the admin, through its pairing here: nothing unless --grant says so.
  const granted = grantsFrom(options.grant);
  const limit = options.limit === undefined ? undefined : grantsFrom(options.limit);
  checkBotName(state, bot);
  // Check what can fail before a code is shown.
  let byCode: { relay: string; minutes: number } | undefined;
  if (options.code) {
    const minutes = options.expires === undefined ? DEFAULT_INVITE_MS / 60_000 : Number(options.expires);
    if (!(minutes > 0 && minutes * 60_000 <= MAX_INVITE_MS)) throw new Error(`--expires takes minutes, up to ${MAX_INVITE_MS / 60_000}.`);
    const relay = builtInRelay();
    if (!relay) throw new Error("Codes go through the relay, which is off here (CNS_RELAY=off). Run cns mesh token without --code to print the token instead.");
    byCode = { relay, minutes };
  } else if (options.expires !== undefined) throw new Error("--expires goes with --code: a printed token does not expire.");
  // Where the bot reaches this device: what the running daemon advertises, else the relay alone.
  let addresses: string[] = [];
  try {
    const control = await connectControl(options.state);
    try { addresses = (await control.remote.status()).addresses ?? []; } finally { control.close(); }
  } catch { /* No daemon: the bot finds this device at the relay, once its daemon runs. */ }
  const keys = newKeyPair();
  const list = nextList(state.list, (members) => [...members, { key: keys.publicKey, name: bot, ...limit ? { limit } : {} }], Date.now());
  const signed = signList(list, identity);
  const token = mintBotToken(keys.privateKey, signed, addresses.slice(0, 16), allow);
  const save = () => {
    savePairedPeer(bot, { publicKey: keys.publicKey, addresses: [], pairedAt: new Date().toISOString(), grants: { incoming: granted, outgoing: [] } });
    writeMesh({ ...state, signed });
  };
  const about = `${bot} (fingerprint ${fingerprint(keys.publicKey)}), a member of ${name} (version ${list.version}). Members may use there: ${describeGrants(allow)}${limit ? `; it may use at most ${describeGrants(limit)} on them` : ""}.`;
  const after = [
    granted.length
      ? `It may use this device's ${describeGrants(granted)} (--grant); cns peer revoke ${bot} takes that back. To revoke it and free the name: cns mesh remove ${name} ${bot} --unpair.`
      : `It may use nothing on this device; cns peer grant ${bot} GRANTS, or --grant when minting, changes that. To revoke it and free the name: cns mesh remove ${name} ${bot} --unpair.`,
  ];
  if (!byCode) {
    save();
    const live = await settle(options, identity.publicKey);
    console.log(token);
    console.error([
      `Token for ${about}`,
      `Token length: ${token.length} characters, including the prefix. Anyone who has it can act as ${bot}. This device keeps no copy: store it as a secret now.`,
      `On the bot's machine: CNS_TOKEN=<token> cns up, so members reach it; any cns command there reaches them.`,
      ...after,
      ...live ? [] : ["Start this device's daemon so members get the new list and the bot can reach this device: cns up."],
    ].join("\n"));
    return;
  }
  let saved = false;
  let hosted: Awaited<ReturnType<typeof hostCode>>;
  try {
    hosted = await hostCode(byCode.relay, token, {
      wrong: (tries) => console.error(`A machine typed a wrong code (${tries} of ${MAX_WRONG_CODES} tries).`),
      deliver: () => {
        // The admin may have changed the mesh in another terminal while the code waited.
        const now = readMesh(name);
        if (now?.admin !== state.admin || now.list.version !== state.list.version) throw new Error(`The mesh ${name} changed while the code waited, so ${bot} was not added. Run cns mesh token again for a new code.`);
        checkBotName(now, bot);
        save();
        saved = true;
      },
    });
  } catch (error) {
    throw new Error(`Cannot get a code from the relay (${errorMessage(error)}). Run cns mesh token without --code to print the token instead.`, { cause: error });
  }
  const expiry = `${byCode.minutes} minute${byCode.minutes === 1 ? "" : "s"}`;
  console.log(`Code: ${hosted.code}`);
  console.error(`On the bot's machine, run: cns mesh join --code ${hosted.code}\nWaiting for it (the code works once and expires in ${expiry})...`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PairingCodeError("expired", `The code expired unused, so ${bot} was not added. Run cns mesh token again for a new code.`)), byCode.minutes * 60_000);
  });
  try { await Promise.race([hosted.delivered, expired]); }
  catch (error) {
    if (!saved) {
      process.exitCode = 3;
      throw error instanceof PairingCodeError && error.code === "wrong" ? new Error(`${error.message} ${bot} was not added.`) : error;
    }
    // Saved, then the exchange failed: the token may not have reached the machine.
    console.error(`${bot} was added, but the token may not have reached the machine (${errorMessage(error)}). If that machine does not say it joined, run: cns mesh remove ${name} ${bot} --unpair.`);
  } finally {
    clearTimeout(timer);
    hosted.close();
  }
  const live = await settle(options, identity.publicKey);
  console.error([
    `Sent the token for ${about}`,
    `This device keeps no copy, and the code no longer works.`,
    ...after,
    ...live ? [] : ["Start this device's daemon so members get the new list and the bot can reach this device: cns up."],
  ].join("\n"));
}

/**
 * `cns mesh token NAME [--limit GRANTS] [--rotate | --revoke]`: the mesh's join token, made the first
 * time and shown again after (docs/adr/0025-joining-with-a-token.md). Any device that has it joins
 * with `cns mesh join --token`, with no other device online. --rotate replaces it and --revoke ends
 * it: new joins stop, and the devices this device has listed stay. This device keeps the token's
 * private key beside its identity, as only it can use the token's place in the list anyway.
 */
async function joinToken(name: string, options: StateOption & { allow?: string; grant?: string; limit?: string; code?: boolean; expires?: string; reusable?: boolean; forgetAfter?: string; rotate?: boolean; revoke?: boolean }): Promise<void> {
  if (options.allow !== undefined) throw new Error(`Each device that joins decides what members may use on it: cns mesh join --token - --allow GRANTS there. Members may use all unless it says less.`);
  if (options.grant !== undefined) throw new Error(`Devices that join with the token get on this device what cns mesh allow ${name} GRANTS sets here: nothing until you set it. cns peer grant DEVICE GRANTS changes one.`);
  if (options.code || options.expires !== undefined || options.reusable || options.forgetAfter !== undefined) throw new Error(`--code, --expires, --reusable and --forget-after are for a bot's or sandboxes' token: cns mesh token ${name} BOT ... The mesh's join token is printed, and kept here.`);
  if (options.rotate && options.revoke) throw new Error("Give --rotate or --revoke, not both: --rotate replaces the token, --revoke ends it.");
  const { identity } = ensureIdentity();
  const state = adminOf(name, identity.publicKey);
  const limit = options.limit === undefined ? undefined : grantsFrom(options.limit);
  const current = readJoinToken(state);
  const named = state.list.tokens?.find((token) => token.name === JOIN_TOKEN_NAME);
  if (named && !current) throw new Error(`The mesh ${name} lists a token named ${JOIN_TOKEN_NAME} whose key this device does not keep, such as a reusable token made under that name. Revoke it first: cns mesh remove ${name} ${JOIN_TOKEN_NAME}.`);
  if (!current && state.list.members.some((member) => member.name === JOIN_TOKEN_NAME)) throw new Error(`The mesh ${name} lists a member named ${JOIN_TOKEN_NAME}, the name its join token takes. Remove that member first.`);
  const joined = (token: { adopted: readonly string[] }) => state.list.members.filter((member) => token.adopted.includes(member.key)).map((member) => member.name);
  if (options.revoke) {
    if (!current) throw new Error(`The mesh ${name} has no join token.`);
    const list = nextList(state.list, (members) => members, Date.now(), (tokens) => tokens.filter((token) => token.key !== current.key));
    writeMesh({ ...state, signed: signList(list, identity) });
    removeJoinToken(name);
    const live = await settle(options, identity.publicKey);
    const stay = joined(current);
    console.log(`Revoked the join token of the mesh ${name} (version ${list.version}). Members admit no new device with it, and drop any device that joined with it that this device has not listed yet.`);
    console.log(stay.length ? `Devices that joined with it and stay in the mesh: ${stay.join(", ")}. Remove any you do not know: cns mesh remove ${name} DEVICE.` : "No device this device listed joined with it.");
    if (!live) console.log("Start this device's daemon so members get the new list: cns up.");
    return;
  }
  if (current && limit && !options.rotate) throw new Error(`The join token's limit is set when it is made. To make a new one with this limit: cns mesh token ${name} --rotate --limit ${options.limit}.`);
  if (current && !options.rotate) {
    console.log(mintJoinToken(current.sk, state.signed, await advertisedHere(options)));
    console.error([
      `The join token of the mesh ${name}, with its member list as of version ${state.list.version}.`,
      ...joinTokenNotes(name, state, current.entry.limit),
    ].join("\n"));
    return;
  }
  if (!current && (state.list.tokens?.length ?? 0) >= MAX_TOKENS) throw new Error(`The mesh ${name} lists ${MAX_TOKENS} reusable tokens, as many as it may. Revoke one first: cns mesh remove ${name} TOKEN.`);
  const made = newJoinToken(state.list, Date.now(), limit);
  const signed = signList(made.list, identity);
  writeMesh({ ...state, signed });
  writeJoinToken(name, made.token);
  const live = await settle(options, identity.publicKey);
  console.log(mintJoinToken(made.token.sk, signed, await advertisedHere(options)));
  const stay = current ? joined(current) : [];
  console.error([
    current
      ? `A new join token for the mesh ${name} (version ${made.list.version}). The old one no longer works.${stay.length ? ` Devices that joined with it stay: ${stay.join(", ")}.` : ""}`
      : `The join token of the mesh ${name} (version ${made.list.version}).`,
    ...joinTokenNotes(name, { ...state, list: made.list }, made.list.tokens!.find((token) => token.name === JOIN_TOKEN_NAME)!.limit),
    `Members on a cns older than ${TOKENS_SINCE} cannot read this list and leave the mesh: upgrade them (cns upgrade --all), then run cns mesh join there again.`,
    ...live ? [] : ["Start this device's daemon so members get the new list: cns up."],
  ].join("\n"));
}

/** What `cns mesh token NAME` says beside the join token: who it lets in, with what, and how to end it. */
function joinTokenNotes(name: string, state: MeshState, limit: readonly Permission[] | undefined): string[] {
  return [
    `On a device to join, with nothing else online: cns mesh join --token - --name DEVICE, and paste the token.`,
    `Anyone who has it joins, and gets on each member what that member allows members (all, unless cns mesh allow there says less)${limit ? `, at most ${describeGrants([...limit])}` : ""}. On this device they get: ${describeGrants(memberGrants(state.allow, limit))}; cns mesh allow ${name} GRANTS here changes that.`,
    `Keep it like a password. This device keeps it too, and lists each device that joins with it the first time they meet.`,
    `To replace it: cns mesh token ${name} --rotate. To end it: cns mesh token ${name} --revoke. Devices listed already stay either way.`,
  ];
}

/** Where members reach this device, as its running daemon advertises it; none without a daemon, when the relay finds it. */
async function advertisedHere(options: StateOption): Promise<string[]> {
  try {
    const control = await connectControl(options.state);
    try { return ((await control.remote.status()).addresses ?? []).slice(0, 16); } finally { control.close(); }
  } catch { return []; }
}

/**
 * `cns mesh token NAME TOKEN --reusable [--allow GRANTS]`: list a reusable token in the mesh and
 * print it, once (docs/adr/0022-reusable-tokens.md); members may use all on each sandbox unless
 * --allow says less. Any number of machines use it at once, each under its
 * own name, as sandboxes the members admit when they dial them; nothing is saved here but the
 * list, and the admin need not be online when they start.
 */
async function reusableToken(name: string, label: string, options: StateOption & { allow?: string; grant?: string; limit?: string; code?: boolean; expires?: string; forgetAfter?: string }): Promise<void> {
  if (options.code || options.expires !== undefined) throw new Error("A reusable token is for scripts that start machines, so it is printed, not typed: run cns mesh token without --code, and keep the token as a secret.");
  if (options.grant !== undefined) throw new Error(`--grant is for a one-bot token. Sandboxes get on this device what cns mesh allow ${name} GRANTS sets here, for every token of the mesh, as on any member: nothing until you set it.`);
  const { identity } = ensureIdentity();
  const state = adminOf(name, identity.publicKey);
  const allow = grantsFrom(options.allow ?? "all");
  const limit = options.limit === undefined ? undefined : grantsFrom(options.limit);
  const forget = options.forgetAfter === undefined ? undefined : Number(options.forgetAfter);
  if (forget !== undefined && !(Number.isInteger(forget) && forget >= 1 && forget <= MAX_FORGET_AFTER_MINUTES)) throw new Error(`--forget-after takes whole minutes, from 1 to ${MAX_FORGET_AFTER_MINUTES} (a week).`);
  checkBotName(state, label);
  if ((state.list.tokens?.length ?? 0) >= MAX_TOKENS) throw new Error(`The mesh ${name} lists ${MAX_TOKENS} reusable tokens, as many as it may. Revoke one first: cns mesh remove ${name} TOKEN.`);
  const keys = newKeyPair();
  const entry: TokenEntry = { key: keys.publicKey, name: label, ...limit ? { limit } : {}, ...forget !== undefined ? { forget } : {} };
  const list = nextList(state.list, (members) => members, Date.now(), (tokens) => [...tokens, entry]);
  const signed = signList(list, identity);
  const token = mintReusableToken(keys.privateKey, signed, await advertisedHere(options), allow);
  writeMesh({ ...state, signed });
  const live = await settle(options, identity.publicKey);
  console.log(token);
  console.error([
    `Reusable token ${label} for the mesh ${name} (version ${list.version}). Members may use on each sandbox: ${describeGrants(allow)}${limit ? `; each may use at most ${describeGrants(limit)} on them` : ""}.`,
    `On this device, sandboxes may use: ${describeGrants(memberGrants(state.allow, limit))}; cns mesh allow ${name} GRANTS here changes that.`,
    `Members forget a sandbox ${forget ?? FORGET_AFTER_MINUTES} minutes after its last link ends; it comes back when it dials again.`,
    `Token length: ${token.length} characters. Anyone who has it can add machines to the mesh until you revoke it. This device keeps no copy: store it as a secret now.`,
    `In each sandbox, with the token in CNS_TOKEN and only the name changing:`,
    `  curl -fsSL https://github.com/thehumanworks/capnshell/releases/latest/download/install.sh | CNS_TOKEN="$CNS_TOKEN" CNS_NAME=SANDBOX_ID sh`,
    `or, where cns is installed: CNS_TOKEN=<token> CNS_NAME=SANDBOX_ID cns up`,
    `Members on a cns older than ${TOKENS_SINCE} cannot read this list and leave the mesh: upgrade them (cns upgrade --all), then run cns mesh join there again.`,
    `To revoke the token and every sandbox it made: cns mesh remove ${name} ${label}.`,
    ...live ? [] : ["Start this device's daemon so members get the new list: cns up."],
  ].join("\n"));
}

/** `cns mesh remove NAME DEVICE... [--unpair]`: membership and direct pairing are separate. */
export async function removeMembers(name: string, devices: string[], options: StateOption & { unpair?: boolean }): Promise<void> {
  const { identity } = ensureIdentity();
  const state = adminOf(name, identity.publicKey);
  // A reusable token named here is revoked, and every sandbox it made with it.
  const tokens = devices.flatMap((device) => state.list.tokens?.filter((token) => token.name === device) ?? []);
  if (tokens.length) {
    const others = devices.filter((device) => !tokens.some((token) => token.name === device));
    if (others.length) throw new Error(`Revoke tokens on their own: cns mesh remove ${name} ${tokens.map((token) => token.name).join(" ")}, then remove ${others.join(", ")}.`);
    const revoked = new Set(tokens.map((token) => token.key));
    const list = nextList(state.list, (members) => members, Date.now(), (entries) => entries.filter((token) => !revoked.has(token.key)));
    writeMesh({ ...state, signed: signList(list, identity) });
    if (tokens.some((token) => token.key === readJoinToken(state)?.key)) removeJoinToken(name);
    const live = await settle(options, identity.publicKey);
    console.log(`Revoked the token${tokens.length === 1 ? "" : "s"} ${tokens.map((token) => token.name).join(", ")} of the mesh ${name} (version ${list.version}). Members drop every sandbox ${tokens.length === 1 ? "it" : "they"} made when they get this list, and admit no new one.`);
    if (!live) console.log("Start this device's daemon so members get the new list: cns up.");
    return;
  }
  const keys = devices.map((device) => {
    const member = state.list.members.find((candidate) => candidate.name === device) ?? state.list.members.find((candidate) => candidate.key === getPeer(device)?.publicKey);
    if (!member) {
      const sandbox = getPeer(device);
      const token = sandbox?.sandbox && sandbox.mesh === name ? tokenOf(state.list, sandbox.sandbox.token) : undefined;
      if (token) throw new Error(`${device} is a sandbox of the token ${token.name}, not a member of the mesh ${name}, and whoever has the token can start another. To shut out every sandbox of it: cns mesh remove ${name} ${token.name}. To forget this one here only: cns peer remove ${device}.`);
      throw new Error(`${device} is not in the mesh ${name}. cns mesh list ${name} shows its members.`);
    }
    if (member.key === identity.publicKey) throw new Error(`This device runs the mesh ${name}, so it stays in it. To end the mesh once the others are out, run: cns mesh delete ${name}.`);
    return member.key;
  });
  const paired = listPeers().filter((peer) => peer.mesh === undefined && keys.includes(peer.publicKey));
  if (options.unpair && paired.length) {
    const others = listMeshes().filter((mesh) => mesh.name !== name);
    for (const peer of paired) {
      const other = others.find((mesh) => mesh.list.members.some((member) => member.key === peer.publicKey));
      if (other) throw new Error(`${peer.name} is also listed in the mesh ${other.name}. Remove it from ${name} without --unpair to keep its pairing.`);
    }
  }
  // A device that joined with the join token holds a certificate of it: the token is replaced with it (withoutMembers).
  const joinToken = readJoinToken(state);
  const { list, token } = withoutMembers(state, new Set(keys), joinToken, Date.now());
  writeMesh({ ...state, signed: signList(list, identity) });
  if (token) writeJoinToken(name, token);
  else if (joinToken) writeJoinToken(name, { ...joinToken, adopted: joinToken.adopted.filter((key) => !keys.includes(key)) });
  const live = await settle(options, identity.publicKey);
  console.log(`Removed ${devices.join(", ")} from the mesh ${name} (version ${list.version}). The other members drop ${keys.length === 1 ? "it" : "them"} when they get this list.`);
  if (token) console.log(`${keys.length === 1 ? "It" : "One of them"} joined with the mesh's join token and could join again with it, so the token was replaced: the old one no longer works. Devices listed already stay. To show the new one: cns mesh token ${name}.`);
  for (const peer of paired) {
    if (options.unpair) { await unpair(peer.name, peer.publicKey, options.state); console.log(`Removed ${peer.name}.`); }
    else console.log(`Still paired with this device: ${peer.name}. To unpair: cns peer remove ${peer.name}.`);
  }
  if (!live) console.log("Start this device's daemon so members get the new list: cns up.");
}

/**
 * `cns mesh join NAME --via ADMIN`: take part in a mesh that a device paired with this one runs,
 * letting members use all here unless --allow says less. With --code, become a bot instead (joinByCode).
 */
export async function joinMesh(name: string | undefined, options: StateOption & { via?: string; allow?: string; code?: string[]; token?: string; name?: string }): Promise<void> {
  if (options.token !== undefined) {
    if (options.via !== undefined || options.code !== undefined) throw new Error("Join with one of --token, --via or --code.");
    await joinByToken(name, { ...options, token: options.token });
    return;
  }
  if (options.name !== undefined) throw new Error("--name goes with --token: the device's name in a mesh it joins with the mesh's token. Joining --via the admin, the admin names it.");
  if (options.code !== undefined) { await joinByCode(name, { ...options, code: options.code }); return; }
  if (name === undefined || options.via === undefined) throw new Error("Say which mesh and its admin: cns mesh join NAME --via DEVICE. With the mesh's token: cns mesh join --token - --name DEVICE. For a code from cns mesh token --code: cns mesh join --code CODE.");
  const allow = grantsFrom(options.allow ?? "all");
  checkRoom(name);
  const expect = resolvePeer(options.via);
  if (getPeer(options.via)?.mesh !== undefined) throw new Error(`${options.via} is here as a mesh member. Join through the mesh's admin, a device paired with this one directly.`);
  const { identity } = ensureIdentity();
  const connection = await connectDevice(expect, AbortSignal.timeout(JOIN_MS));
  const remote = connection.remote as unknown as { meshes(offered: unknown): Promise<unknown>; joinMesh(mesh: string): Promise<unknown> };
  const listed = (offered: unknown) => openLists(offered).find(({ list }) => list.mesh === name && list.admin === expect.publicKey && list.members.some((member) => member.key === identity.publicKey));
  let found: ReturnType<typeof listed>;
  let asked = false;
  try {
    let answer: unknown;
    try { answer = await remote.meshes(listsFor(expect.publicKey, listMeshes())); }
    catch (error) { throw new Error(`${options.via} did not answer with its meshes: ${errorMessage(error)}. Its cns may be older than meshes; upgrade it there.`, { cause: error }); }
    found = listed(answer);
    // Not listed yet: ask the admin to list this device, which it does for a device that may use its shell.
    if (!found) {
      asked = true;
      let joined: unknown;
      try { joined = await remote.joinMesh(name); }
      catch (error) { throw new Error(joinRefused(name, options.via, errorMessage(error)), { cause: error }); }
      found = listed([joined]);
      if (!found) throw new Error(`${options.via} did not answer with a list of the mesh ${name} that holds this device. On ${options.via}, run: cns mesh add ${name} DEVICE, where DEVICE is its name for this device, then join again.`);
    }
  } finally { connection.close(); }
  writeMesh({ name, admin: expect.publicKey, allow, signed: found.signed });
  await settle(options, identity.publicKey);
  const here = new Map(listPeers(() => {}).map((peer) => [peer.publicKey, peer.name]));
  const others = found.list.members.filter((member) => member.key !== identity.publicKey && member.key !== expect.publicKey).map((member) => here.get(member.key) ?? member.name);
  console.log(`${paint(process.stdout).green(`Joined the mesh ${name}`)}, run by ${options.via}${asked ? `, which listed this device (version ${found.list.version})` : ""}. Other members: ${others.length ? others.join(", ") : "none yet"}.`);
  console.log(`Members may use here: ${describeGrants(allow)}.${allow.length ? "" : ` To let them, run: cns mesh allow ${name} shell (or files, sessions, all).`}`);
}

/** The most of stdin a token is read from: a token is at most MAX_TOKEN_CHARS, with room for line wrapping. */
const MAX_TOKEN_INPUT = 64 * 1024;

/** The token `--token` names: the value itself, or with `-`, typed at a hidden prompt at a terminal, else all of stdin. */
async function tokenText(value: string): Promise<string> {
  if (value !== "-") return value;
  if (process.stdin.isTTY) return Buffer.from(await promptHidden("Mesh token (hidden; paste it, then Enter): ")).toString("utf8");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size > MAX_TOKEN_INPUT) throw new Error("stdin holds more than a token (over 64 KiB). Give only what cns mesh token NAME prints.");
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `cns mesh join [NAME] --token TOKEN|- [--name DEVICE] [--allow GRANTS]`: put this device in the
 * mesh whose join token it is given, under DEVICE (default: the name this machine's hostname
 * suggests), with no other device online (mesh-token.ts joinWithToken). Members may use all here
 * unless --allow says less. Its daemon then reaches the members as they come online.
 */
async function joinByToken(name: string | undefined, options: StateOption & { allow?: string; token: string; name?: string }): Promise<void> {
  const allow = grantsFrom(options.allow ?? "all");
  const joined = joinWithToken(await tokenText(options.token), { mesh: name, name: options.name, allow });
  const { list } = joined;
  const mesh = list.mesh;
  const { identity } = ensureIdentity();
  if (joined.status === "member" || joined.status === "waiting") {
    console.log(joined.status === "member"
      ? `This device is a member of the mesh ${mesh} already, as ${joined.name}. Nothing changed; cns mesh allow ${mesh} GRANTS changes what members may use here.`
      : `This device joined the mesh ${mesh} as ${joined.name} already, with this token; ${joined.admin}, which runs it, lists it the first time they are both online. Nothing changed; cns mesh allow ${mesh} GRANTS changes what members may use here.`);
    return;
  }
  const live = await settle(options, identity.publicKey);
  if (live) {
    try {
      const control = await connectControl(options.state);
      try { await control.remote.dial(joined.admin); } finally { control.close(); }
    } catch { /* The daemon dials it at its next start. */ }
  }
  const here = new Map(listPeers(() => {}).map((peer) => [peer.publicKey, peer.name]));
  const others = list.members.filter((member) => member.key !== identity.publicKey).map((member) => here.get(member.key) ?? member.name);
  const green = paint(process.stdout).green;
  if (joined.status === "listed") console.log(`${green(`Joined the mesh ${mesh}`)} as ${joined.name}, which it lists already. Members: ${others.join(", ")}.`);
  else {
    console.log(`${green(`Joined the mesh ${mesh}`)} as ${joined.name}${joined.status === "again" ? ", with this token" : ""}. Members: ${others.join(", ")}.`);
    console.log(`No other device had to be online. This device reaches each member when both are online, and ${joined.admin}, which runs the mesh, lists it the first time they meet; until then members do not dial it.`);
  }
  console.log(`Members may use here: ${describeGrants(allow)}.${allow.length ? "" : ` To let them, run: cns mesh allow ${mesh} shell (or files, sessions, all).`}`);
  console.log(live ? `cns mesh list ${mesh} shows the members; cns peers shows which are linked.` : "Start this device's daemon so it reaches them: cns up.");
}

/** Why the admin `via` did not list this device in the mesh `name` when asked (GrantedShell.joinMesh), and what to run instead. */
function joinRefused(name: string, via: string, reason: string): string {
  const add = `On ${via}, run: cns mesh add ${name} DEVICE, where DEVICE is its name for this device, then join again.`;
  if (/^Permission denied: shell not granted/.test(reason)) return `${via} lists a device in its mesh by itself only when that device may use its shell, and this one may not. ${add}`;
  if (/^This device runs no mesh named /.test(reason)) return `${via} runs no mesh named ${name}. cns mesh list on ${via} shows its meshes.`;
  // A cns from before this answers with no such call.
  if (/is not a function/.test(reason)) return `${via} runs no mesh ${name} with this device in it, and its cns is too old to list this device when asked. ${add} Or upgrade cns there (cns upgrade ${via}), then join again.`;
  return `${via} did not list this device in the mesh ${name}: ${reason} ${add}`;
}

/**
 * `cns mesh join --code CODE`: make this machine the bot whose token the admin's
 * `cns mesh token NAME BOT --code` sends, as CNS_TOKEN would. The code brings the mesh, the
 * bot's name and what members may use here, as the admin chose them.
 */
async function joinByCode(name: string | undefined, options: { via?: string; allow?: string; code: string[] }): Promise<void> {
  if (name !== undefined || options.via !== undefined || options.allow !== undefined) {
    throw new Error("With --code, give only the code: it brings the mesh, this machine's name in it and what members may use here, as the admin chose them. cns mesh allow changes that later.");
  }
  // Check what can fail before the code is used up and the admin adds the bot.
  const code = parseCode(options.code, "bot");
  const existing = loadIdentity();
  if (existing) {
    throw new Error(`This machine is already a cns device (fingerprint ${existing.fingerprint}), and a bot token would replace it, so the code was not used. To put this device in the mesh as it is, pair it with the mesh's admin (cns pair), then run cns mesh join NAME --via ADMIN. To run a bot beside it, set CNS_CONFIG_DIR to an empty directory first.`);
  }
  const relay = builtInRelay();
  if (!relay) {
    process.exitCode = 3;
    throw new PairingCodeError("relay", "Codes go through the relay, which is off here (CNS_RELAY=off). On the admin, run cns mesh token without --code and give the token to this machine in CNS_TOKEN.");
  }
  let text: string;
  try { text = await botTokenForCode(relay, code); }
  catch (error) { if (error instanceof PairingCodeError) process.exitCode = 3; throw error; }
  const { token } = startAsBot(text, "code");
  const { list, keys } = token;
  const self = list.members.find((member) => member.key === keys.publicKey)!;
  const here = new Map(listPeers(() => {}).map((peer) => [peer.publicKey, peer.name]));
  const admin = here.get(list.admin) ?? "the admin";
  const others = list.members.filter((member) => member.key !== keys.publicKey && member.key !== list.admin).map((member) => here.get(member.key) ?? member.name);
  console.log(`${paint(process.stdout).green(`Joined the mesh ${list.mesh}`)} as ${self.name} (fingerprint ${fingerprint(keys.publicKey)}), run by ${admin}. Other members: ${others.length ? others.join(", ") : "none yet"}.`);
  console.log(`Members may use here: ${describeGrants(token.allow)}, as the admin chose; cns mesh allow ${list.mesh} GRANTS changes it.`);
  console.log("Start it so members reach it: cns up.");
}

/** `cns mesh allow NAME GRANTS...`: what every member of the mesh may use on this device. */
export async function allowMembers(name: string, words: string[], options: StateOption): Promise<void> {
  const allow = grantsFrom(words);
  const { identity } = ensureIdentity();
  const state = requireMesh(name);
  writeMesh({ ...state, allow });
  await settle(options, identity.publicKey);
  // Members and bots reach the admin through their pairings with it, so here it sets only what sandboxes may use.
  if (state.admin === identity.publicKey) {
    console.log(`Sandboxes of the mesh ${name} may use here: ${describeGrants(allow)}, within each token's limit. Members and bots reach this device through their pairings with it: cns peer grant NAME GRANTS changes what each may use.`);
    return;
  }
  console.log(`Members of the mesh ${name} may use here: ${describeGrants(allow)}.`);
  // Allowed all the same: the person may have checked the list already.
  if (allow.length && revokedDevices().has(fingerprint(state.admin))) {
    console.error(`${paint(process.stderr).yellow("Warning:")} ${adminName(state)}, which runs the mesh ${name}, was removed from this device (cns peer remove), so its last list stays here, and that list may name devices whoever has its key added. Check that cns mesh list ${name} shows no device you do not know; to end the mesh here instead: cns mesh leave ${name}.`);
  }
}

/** The members of a mesh other than this device, its admin, by the names cns mesh remove takes. */
function otherMembers(state: MeshState, self: PublicKey): string[] {
  return state.list.members.filter((member) => member.key !== self).map((member) => member.name);
}

/** How the admin ends its mesh: the members go first, then the mesh. */
function howToDelete(name: string, others: readonly string[]): string {
  return others.length ? `cns mesh remove ${name} ${others.join(" ")}, then cns mesh delete ${name}` : `cns mesh delete ${name}`;
}

/**
 * `cns mesh leave NAME`: forget a mesh here, and its members with it. The device that runs
 * the mesh cannot leave it, since nobody else could then change it: it deletes it (deleteMesh).
 */
export async function leaveMesh(name: string, options: StateOption): Promise<void> {
  if (!meshFiles.exists(name)) throw new Error(`This device has no mesh named ${name}. cns mesh list shows its meshes.`);
  const { identity } = ensureIdentity();
  let state: MeshState | undefined;
  try { state = readMesh(name); } catch { /* An unreadable mesh is forgotten all the same. */ }
  if (state?.admin === identity.publicKey) {
    throw new Error(`This device runs the mesh ${name}, so it cannot leave it. To end the mesh, run: ${howToDelete(name, otherMembers(state, identity.publicKey))}.`);
  }
  removeMesh(name);
  await settle(options, identity.publicKey);
  console.log(`Left the mesh ${name}.${state ? ` ${adminName(state)} still lists this device; to have the other members drop it too, run there: cns mesh remove ${name} DEVICE.` : ""}`);
  // Joining with a token paired this device with the admin; leaving the mesh does not unpair.
  const pairing = state && listPeers(() => {}).find((peer) => peer.publicKey === state!.admin && peer.mesh === undefined);
  if (pairing) console.log(`This device is still paired with ${pairing.name}, which runs the mesh, and lets it use: ${describeGrants(pairing.grants.incoming)}. To unpair: cns peer remove ${pairing.name}.`);
}

/**
 * `cns mesh delete NAME`: on the device that runs it, end a mesh with no member left but
 * this device. The members are removed first, each by name (cns mesh remove), so that
 * deleting a mesh never takes a device out of it that its person did not mean to. The
 * mesh's secrets held here go with it.
 */
export async function deleteMesh(name: string, options: StateOption): Promise<void> {
  const { identity } = ensureIdentity();
  const self = identity.publicKey;
  const state = requireMesh(name);
  if (state.admin !== self) throw new Error(`Only the device that runs a mesh deletes it, and ${adminName(state)} runs ${name}. To take this device out of it, run: cns mesh leave ${name}.`);
  const others = otherMembers(state, self);
  if (others.length) {
    throw new Error(`The mesh ${name} still has ${others.length === 1 ? "a member" : `${others.length} members`}: ${others.join(", ")}. Remove ${others.length === 1 ? "it" : "them"} first: ${howToDelete(name, others)}.`);
  }
  const secrets = new Set(heldSecrets(self, [state]).filter(({ record }) => record.value !== undefined).map(({ record }) => `${record.name} ${record.device ?? ""}`)).size;
  endMesh(state);
  await settle(options, self);
  console.log(`Deleted the mesh ${name}.${secrets ? ` Its ${secrets === 1 ? "secret" : `${secrets} secrets`} went with it.` : ""}`);
}

/** `cns mesh list [NAME]`: the meshes this device is in, with their members. */
export function listMeshesCommand(name: string | undefined, options: { json?: boolean }): void {
  const { identity } = ensureIdentity();
  const states = name === undefined ? listMeshes() : [requireMesh(name)];
  const peers = listPeers(() => {});
  const here = new Map(peers.map((peer) => [peer.publicKey, peer.name]));
  const revoked = revokedDevices();
  // Which secrets key members seal each one's copies to, as this device has heard (secrets-trust.ts).
  const keys = new Map(states.map((state) => [state.name, memberKeys(state)]));
  const secretsKey = (state: MeshState, key: PublicKey) => {
    const known = keys.get(state.name)?.get(key);
    return {
      secretsKey: known && known.serial > 0 && known.key !== IDENTITY ? keyFingerprint(known.key) : null,
      // Announced since, waiting for cns secret trust on the admin.
      announced: (known?.waiting ?? []).map((waiting) => waiting === IDENTITY ? "none" : keyFingerprint(waiting)),
    };
  };
  const rows = states.map((state) => ({
    name: state.name,
    admin: state.admin === identity.publicKey ? "this device" : adminName(state),
    version: state.list.version,
    issuedAt: state.list.issuedAt,
    // On the admin, what the mesh's sandboxes may use here: members and bots use their pairings with it.
    allow: state.allow,
    members: state.list.members.map((member) => ({
      name: member.key === identity.publicKey ? "this device" : here.get(member.key) ?? member.name,
      fingerprint: fingerprint(member.key),
      admin: member.key === state.admin,
      gateway: member.gateway === true,
      limit: member.limit ?? null,
      // Removed here (cns peer remove): it gets no record here from this mesh, and lists it signs are not taken.
      revoked: revoked.has(fingerprint(member.key)),
      ...secretsKey(state, member.key),
    })),
    tokens: (state.list.tokens ?? []).map((token) => ({ name: token.name, fingerprint: fingerprint(token.key), limit: token.limit ?? null, forgetAfterMinutes: token.forget ?? FORGET_AFTER_MINUTES })),
    // This device, when it is a sandbox of the mesh: the name it gave itself and its token.
    sandbox: state.sandbox?.key === identity.publicKey ? { name: state.sandbox.name, token: state.list.tokens?.find((token) => token.key === state.sandbox!.token)?.name ?? null } : null,
    // The sandboxes this device admitted and has not forgotten, with when their last link here began or ended.
    sandboxes: peers.filter((peer) => peer.mesh === state.name && peer.sandbox).map((peer) => ({
      name: peer.name, fingerprint: peer.fingerprint, token: state.list.tokens?.find((token) => token.key === peer.sandbox!.token)?.name ?? null, seen: peer.sandbox!.seen,
    })),
  }));
  if (options.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (!rows.length) { console.error("This device is in no mesh. Start one with cns mesh create NAME, or join one with cns mesh join NAME --via DEVICE."); return; }
  for (const [index, row] of rows.entries()) {
    const joins = row.tokens.some((token) => token.name === JOIN_TOKEN_NAME);
    const allowed = row.admin !== "this device" ? `; members may use here: ${describeGrants(row.allow)}` : row.tokens.length || row.allow.length ? `; ${joins ? "devices that join with its token, and sandboxes," : "sandboxes"} may use here: ${describeGrants(row.allow)}` : "";
    console.log(`${row.name}: run by ${row.admin}, version ${row.version}${allowed}`);
    for (const [at, member] of row.members.entries()) {
      const sealed = member.secretsKey ? `\tsecrets key ${member.secretsKey}` : "";
      // In the list's order, so the list's name for it, which cns secret trust takes whatever this device calls it.
      const trustAs = states[index]!.list.members[at]!.name;
      const waiting = member.announced.length ? `\tannounced ${member.announced.join(", ")}: ${row.admin === "this device" ? `cns secret trust ${trustAs}` : `waits for cns secret trust on ${row.admin}`}` : "";
      console.log(`  ${member.name}${member.admin ? " (admin)" : member.gateway ? " (gateway)" : ""}${member.revoked ? " (revoked)" : ""}\t${member.fingerprint}${member.limit ? `\tlimited to ${describeGrants(member.limit)}` : ""}${sealed}${waiting}`);
    }
    // The join token goes by its name in the list, which only the admin's cns mesh token gives it.
    if (row.sandbox?.token === JOIN_TOKEN_NAME) console.log(`  this device, as ${row.sandbox.name}: joined with the mesh's token; ${row.admin} lists it the first time they are both online`);
    else if (row.sandbox) console.log(`  this device, as the sandbox ${row.sandbox.name} of the token ${row.sandbox.token ?? "(revoked)"}`);
    for (const token of row.tokens) {
      if (token.name === JOIN_TOKEN_NAME) console.log(`  token ${token.name}\t${token.fingerprint}\tthe mesh's join token${row.admin === "this device" ? ` (cns mesh token ${row.name} shows it)` : ""}${token.limit ? `\tlimited to ${describeGrants(token.limit)}` : ""}`);
      else console.log(`  token ${token.name}\t${token.fingerprint}\tforgets sandboxes ${token.forgetAfterMinutes} min offline${token.limit ? `\tlimited to ${describeGrants(token.limit)}` : ""}`);
    }
    for (const sandbox of row.sandboxes) {
      if (sandbox.token === JOIN_TOKEN_NAME) console.log(`  guest ${sandbox.name} (joined with the mesh's token, not listed yet)\t${sandbox.fingerprint}\tlast seen ${sandbox.seen}`);
      else console.log(`  sandbox ${sandbox.name} (token ${sandbox.token ?? "?"})\t${sandbox.fingerprint}\tlast seen ${sandbox.seen}`);
    }
  }
}
