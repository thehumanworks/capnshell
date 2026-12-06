import { columns, paint } from "../color.js";
import { ensureIdentity, type Identity } from "../identity.js";
import { listMeshes, withSandboxes } from "../mesh.js";
import { listPeers } from "../peers.js";
import { protectStart, reset as resetRule, type ProtectState } from "../protect-rules.js";
import { dropForReset, finishProtect, onlyHere, protectState, type SecretsStatus } from "../secrets-at-rest.js";
import {
  DEFAULT_UNLOCK_MS, isPairOf, KEY_VARIABLE, keyFingerprint, keyFromVariable, MAX_UNLOCK_MS, MIN_PASSPHRASE_BYTES, newSecretsKey, openWithPassphrase, readKeyFile, wrapPrivateKey, writeKeyFile,
  type KeyFile,
} from "../secrets-key.js";
import { secureReady } from "../secure.js";
import { IDENTITY } from "../protect-rules.js";
import { promptHidden, share } from "./secret-cli.js";
import { secretsDaemon, type SecretsDaemon } from "./secret-open.js";
import { trustNotes, type Change } from "./secret-trust.js";

/**
 * `cns secret protect`, `unlock`, `lock`, `unprotect` and `status`: a second key for this
 * device's secrets (docs/adr/0031-a-second-key-for-secrets.md). The rules are protect-rules.ts;
 * the daemon holds the key while unlocked (secrets-at-rest.ts). The passphrase is asked here
 * and goes nowhere: unlock sends the daemon the private half it opened, over the control
 * connection.
 */

interface StateOption { state?: string }

/** This device's identity key, which its daemon must have. */
async function self(): Promise<string> {
  await secureReady();
  return ensureIdentity().identity.publicKey;
}

const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A time such as 30m, 8h, 1h30m or 2d, in milliseconds: 1 second to 7 days. */
export function parseDuration(text: string): number {
  const parts = /^(?:\d+[smhd])+$/.test(text.trim()) ? [...text.trim().matchAll(/(\d+)([smhd])/g)] : [];
  const ms = parts.reduce((sum, [, count, unit]) => sum + Number(count) * units[unit!]!, 0);
  if (!parts.length || ms < 1000 || ms > MAX_UNLOCK_MS) throw new Error(`--for takes a time such as 30m, 8h or 2d, of 1s to 7d; not ${text}.`);
  return ms;
}

/** A time as people write it: 8h, 30m, 1h30m, 45s. */
export function formatDuration(ms: number): string {
  let rest = Math.round(ms / 1000);
  const parts: string[] = [];
  for (const [unit, size] of [["d", 86_400], ["h", 3_600], ["m", 60], ["s", 1]] as const) {
    if (rest >= size) { parts.push(`${Math.floor(rest / size)}${unit}`); rest %= size; }
  }
  return parts.join("") || "0s";
}

/** When an unlock ends, as a person reads it: until 18:42 (for 8h), or while the daemon runs. */
function until(status: SecretsStatus, now = Date.now()): string {
  if (status.until === null || status.until === undefined) return "while the daemon runs";
  const at = new Date(status.until);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = at.toDateString() === new Date(now).toDateString() ? "" : `${at.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} `;
  return `until ${day}${time} (${formatDuration(Math.max(0, status.until - now))} from now)`;
}

/** A passphrase: typed at a hidden prompt at a terminal, twice when `twice`; else the first line of stdin. Wipe it after use. */
async function readPassphrase(twice: boolean): Promise<Uint8Array> {
  let passphrase: Uint8Array;
  if (process.stdin.isTTY) {
    passphrase = await promptHidden("Passphrase: ");
    if (twice) {
      const again = await promptHidden("Again:      ");
      const same = again.length === passphrase.length && again.every((byte, index) => byte === passphrase[index]);
      again.fill(0);
      if (!same) { passphrase.fill(0); throw new Error("The two passphrases differ. Nothing was changed."); }
    }
  } else {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const input = Buffer.concat(chunks);
    const end = input.indexOf(0x0a);
    let line = end < 0 ? input : input.subarray(0, end);
    if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
    passphrase = new Uint8Array(line);
    input.fill(0);
  }
  if (twice && passphrase.length < MIN_PASSPHRASE_BYTES) {
    passphrase.fill(0);
    throw new Error(`A passphrase has at least ${MIN_PASSPHRASE_BYTES} characters. Nothing was changed.`);
  }
  if (!passphrase.length) throw new Error("No passphrase was given.");
  return passphrase;
}

/** The rules' state for a command: the disk, and whether the daemon holds the key. */
function stateNow(file: KeyFile | undefined, daemon: SecretsDaemon | undefined): ProtectState {
  return protectState(file, daemon?.status.unlocked ? { unlocked: true, unlockedAt: Date.now(), limit: Infinity, opened: new Set() } : undefined);
}

/** What protect and unlock say of a daemon that now holds the key, or of one that is not running. */
function unlockedLine(status: SecretsStatus | undefined): string {
  if (!status) return "This device's daemon is not running, so they stay locked: cns up, then cns secret unlock.";
  return status.unlocked ? `Unlocked ${until(status)}.` : "Locked.";
}

/**
 * Tell the mesh: the daemon announces the key this device holds now (`own`, IDENTITY for none) to
 * the members it is linked to, and the lines that say which key the admin endorses, and what a
 * person must run there, end the command's output (secret-trust.ts). A failure here changes
 * nothing that was done, so it is said and not thrown.
 */
async function tellMembers(identity: Identity, own: string, change: Change, options: StateOption): Promise<void> {
  try {
    const notes = trustNotes(identity, own, change);
    const hint = await share(options);
    for (const line of [...hint ? [hint] : [], ...notes]) console.error(line);
  } catch (error) {
    console.error(`The members could not be told: ${(error as Error).message}`);
  }
}

/** Finish protect: by the daemon when it runs, as it also stores what arrives meanwhile; else here. */
async function finish(identity: Identity, daemon: SecretsDaemon | undefined): Promise<{ sealed: number; dropped: number }> {
  return daemon ? await daemon.control.remote.secretsProtect() : finishProtect(identity);
}

/**
 * `cns secret protect [--key-env] [--reset]`: give this device a second key for secrets, its
 * private half wrapped under a passphrase, or printed once for CNS_SECRETS_KEY with --key-env,
 * and seal every copy here to it. The wrapped key is on disk before the first copy is sealed
 * again, and each copy is saved as it is, so a protect that stops halfway goes on when run
 * again. --reset, for a lost passphrase, makes a new key and drops what was sealed to the old.
 */
export async function protectSecrets(options: StateOption & { keyEnv?: boolean; reset?: boolean }): Promise<void> {
  await secureReady();
  const { identity } = ensureIdentity();
  const file = readKeyFile();
  const daemon = await secretsDaemon(identity.publicKey, options.state);
  try {
    // A protect that stopped halfway goes on: its key is on disk already.
    if (!options.reset && file?.phase === "protecting") {
      const done = await finish(identity, daemon);
      console.log(`Secrets on this device are now locked with a second key, ${keyFingerprint(file.publicKey)}: the protect that stopped is finished${done.sealed ? `, ${done.sealed} more sealed to it` : ""}.`);
      await tellMembers(identity, file.publicKey, "protect", options);
      return;
    }
    const pair = newSecretsKey();
    // The rules say first whether this may happen, before anything is asked or changed.
    if (options.reset) resetRule(stateNow(file, daemon), pair.publicKey, DEFAULT_UNLOCK_MS);
    else protectStart(stateNow(file, daemon), pair.publicKey, DEFAULT_UNLOCK_MS);
    if (options.reset) {
      const lost = onlyHere(identity.publicKey, withSandboxes(listMeshes(), listPeers(() => {})));
      console.error("cns secret protect --reset makes a new second key. Every copy sealed to the old one is dropped; each device that also reads a secret sends it again.");
      console.error(lost.length
        ? `No other device can read ${lost.join(", ")}, so ${lost.length === 1 ? "it is" : "they are"} lost. Set ${lost.length === 1 ? "it" : "them"} again afterwards.`
        : "Every secret sealed to the old key can be read by another device, so none is lost once they are online.");
    } else if (!options.keyEnv) {
      console.error("This seals the secrets on this device to a second key, kept under a passphrase. If you forget the passphrase, a secret only this device can read is lost.");
    }
    let saved: KeyFile;
    const base = { v: 1 as const, phase: "protecting" as const, publicKey: pair.publicKey, createdAt: new Date().toISOString() };
    if (options.keyEnv) saved = { ...base, from: "variable" };
    else {
      const passphrase = await readPassphrase(true);
      try { saved = { ...base, from: "passphrase", wrapped: wrapPrivateKey(pair.privateKey, passphrase) }; }
      finally { passphrase.fill(0); }
    }
    if (options.reset) dropForReset();
    // On disk, synced, before a single copy is sealed to it.
    writeKeyFile(saved);
    const status = daemon ? await daemon.control.remote.secretsUnlock(pair.privateKey, options.keyEnv ? null : DEFAULT_UNLOCK_MS) : undefined;
    const done = await finish(identity, daemon);
    const fingerprint = keyFingerprint(pair.publicKey);
    if (options.keyEnv) {
      console.error(`Secrets on this device are now locked with a second key, ${fingerprint}. Its private half is below, shown this once and kept nowhere here.`);
      console.error(`Give it to the daemon as ${KEY_VARIABLE}, as in ${KEY_VARIABLE}=... cns up, and keep it where you keep other secrets. Without it, a secret only this device can read is lost.`);
      console.log(pair.privateKey);
      console.error(status ? "The running daemon holds it now, until it stops." : "This device's daemon is not running: start it with the variable set.");
    } else {
      console.log(`Secrets on this device are now locked with a second key, ${fingerprint}. ${unlockedLine(status)}`);
    }
    if (done.dropped) console.error(`${done.dropped} cop${done.dropped === 1 ? "y" : "ies"} that no key here opens ${done.dropped === 1 ? "was" : "were"} dropped.`);
    await tellMembers(identity, pair.publicKey, options.reset ? "reset" : "protect", options);
  } finally { daemon?.control.close(); }
}

/** `cns secret unlock [--for DURATION]`: open the private half with the passphrase, or CNS_SECRETS_KEY, and hand it to the daemon for that long. */
export async function unlockSecrets(options: StateOption & { for?: string }): Promise<void> {
  await secureReady();
  const file = readKeyFile();
  if (!file) throw new Error("Secrets on this device are not protected, so there is nothing to unlock. cns secret protect adds a second key.");
  const ms = options.for !== undefined ? parseDuration(options.for) : file.from === "variable" ? null : DEFAULT_UNLOCK_MS;
  const daemon = await secretsDaemon(await self(), options.state);
  if (!daemon) throw new Error("This device's daemon is not running, and it is what holds the key while unlocked. Start it: cns up, then run cns secret unlock again.");
  try {
    let privateKey: string | undefined;
    if (file.from === "variable") {
      privateKey = keyFromVariable();
      if (privateKey === undefined) throw new Error(`This device's secrets key is kept in ${KEY_VARIABLE}, not under a passphrase. Set ${KEY_VARIABLE} for this command, or start the daemon with it set.`);
      if (!isPairOf(privateKey, file.publicKey)) throw new Error(`${KEY_VARIABLE} is not this device's secrets key (${keyFingerprint(file.publicKey)}). Secrets stay locked.`);
    } else {
      const passphrase = await readPassphrase(false);
      try { privateKey = openWithPassphrase(passphrase, file); } finally { passphrase.fill(0); }
      if (privateKey === undefined) throw new Error("That passphrase does not open this device's secrets key. Secrets stay locked.");
    }
    const status = await daemon.control.remote.secretsUnlock(privateKey, ms);
    console.log(`Unlocked ${until(status)}.`);
    if (file.phase === "protecting") console.error("cns secret protect stopped before it finished: run it again to finish.");
    if (file.phase === "unprotecting") console.error("cns secret unprotect stopped before it finished: run it again to finish.");
  } finally { daemon.control.close(); }
}

/** `cns secret lock`: the daemon wipes the private half now. */
export async function lockSecrets(options: StateOption): Promise<void> {
  if (!readKeyFile()) throw new Error("Secrets on this device are not protected, so there is nothing to lock. cns secret protect adds a second key.");
  const daemon = await secretsDaemon(await self(), options.state);
  if (!daemon) { console.log("Locked: this device's daemon is not running, so nothing holds the key."); return; }
  try {
    await daemon.control.remote.secretsLock();
    console.log("Locked. cns secret unlock opens them again.");
  } finally { daemon.control.close(); }
}

/** `cns secret unprotect`: seal every copy to the identity again and delete the second key. Needs the device unlocked. */
export async function unprotectSecrets(options: StateOption): Promise<void> {
  if (!readKeyFile()) throw new Error("Secrets on this device are not protected.");
  const daemon = await secretsDaemon(await self(), options.state);
  if (!daemon) throw new Error("This device's daemon is not running, and only it opens what is sealed to the second key. Start it: cns up, then cns secret unlock and cns secret unprotect.");
  try {
    const { unsealed } = await daemon.control.remote.secretsUnprotect();
    console.log(`Secrets on this device are sealed to its identity key again, and the second key is gone${unsealed ? ` (${unsealed} cop${unsealed === 1 ? "y" : "ies"})` : ""}.`);
    await secureReady();
    await tellMembers(ensureIdentity().identity, IDENTITY, "unprotect", options);
  } finally { daemon.control.close(); }
}

/** `cns secret status`: whether secrets here are protected, locked or unlocked until when, and where the key comes from. */
export async function secretsStatus(options: StateOption & { json?: boolean }): Promise<void> {
  const file = readKeyFile();
  const daemon = file ? await secretsDaemon(await self(), options.state) : undefined;
  daemon?.control.close();
  const status = daemon?.status;
  if (options.json) {
    console.log(JSON.stringify({
      protected: file !== undefined, phase: file?.phase ?? "plain", key: file ? keyFingerprint(file.publicKey) : null, publicKey: file?.publicKey ?? null, from: file?.from ?? null,
      daemon: daemon !== undefined, unlocked: status?.unlocked ?? false, until: status?.unlocked && typeof status.until === "number" ? new Date(status.until).toISOString() : null,
      waiting: status?.waiting ?? 0,
    }, null, 2));
    return;
  }
  if (!file) {
    console.log("Not protected: secrets on this device are sealed to its identity key alone, a file in the configuration folder. cns secret protect adds a second key under a passphrase.");
    return;
  }
  const from = file.from === "variable" ? `kept in ${KEY_VARIABLE}` : "under a passphrase";
  const rows = [
    ["KEY", `${keyFingerprint(file.publicKey)}, ${from}`],
    ["STATE", !daemon ? "locked: the daemon is not running (cns up)" : status!.unlocked ? `unlocked ${until(status!)}`
      : file.from === "variable" ? `locked (${KEY_VARIABLE}=... cns secret unlock; the daemon's own restarts and upgrades keep the key, a stop or a reboot does not)` : "locked (cns secret unlock)"],
    ...status?.waiting ? [["WAITING", `${status.waiting} cop${status.waiting === 1 ? "y" : "ies"}, checked at the next unlock`]] : [],
    ...file.phase === "protecting" ? [["NOTE", "cns secret protect stopped before it finished: run it again"]] : [],
    ...file.phase === "unprotecting" ? [["NOTE", "cns secret unprotect stopped before it finished: unlock and run it again"]] : [],
  ];
  console.log(`Protected with a second key.\n${columns(rows, paint(process.stdout))}`);
}
