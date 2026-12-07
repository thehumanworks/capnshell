import { createHash } from "node:crypto";
import { decrypt, derive, encrypt, keypair } from "@dotenvx/primitives";
import sodium from "libsodium-wrappers-sumo";
import { z } from "zod";
import { errorMessage } from "./errors.js";
import { settingFiles, writeAtomically } from "./peer-files.js";
import { SECRETS_KEY_VARIABLE } from "./program-env.js";
import type { Phase } from "./protect-rules.js";

/**
 * A device's second key for secrets (docs/adr/0031-a-second-key-for-secrets.md): a secp256k1
 * key pair, made and used with @dotenvx/primitives, which is plain JavaScript and so the same on
 * macOS, Linux and Windows and in the compiled binary, with no keychain and no native module.
 *
 * Its file in the configuration folder, `secrets-key`, holds the public half, the phase of
 * `cns secret protect` (protect-rules.ts) and, unless the private half is kept in
 * CNS_SECRETS_KEY, the private half wrapped under a passphrase: Argon2id (libsodium's
 * crypto_pwhash) makes a key from the passphrase, and crypto_secretbox seals the private half
 * with it. No file is the device's state before `protect` and after `unprotect`.
 *
 * A stored copy of a secret holds its version's key sealed to the public half (sealVersionKey):
 * ECIES, as text that starts with `encrypted:`, beside the public half it was sealed to.
 */

/** The variable that holds the private half on a machine nobody types at: cns secret protect --key-env. No program cns starts gets it (program-env.ts). */
export const KEY_VARIABLE = SECRETS_KEY_VARIABLE;
/** How long cns secret unlock, and protect after it, leave the device unlocked. */
export const DEFAULT_UNLOCK_MS = 8 * 60 * 60 * 1000;
/** The longest unlock --for allows: a week. */
export const MAX_UNLOCK_MS = 7 * 24 * 60 * 60 * 1000;
/** The shortest passphrase protect takes, in bytes. */
export const MIN_PASSPHRASE_BYTES = 8;

const KEY_FILE = "secrets-key";
const base64url = /^[A-Za-z0-9_-]+$/;
const bytes = (length: number) => z.string().regex(base64url).refine((text) => Buffer.from(text, "base64url").length === length, `${length} bytes`);

/** A secrets key's public half: compressed secp256k1, in hex. */
export const secretsPublicKeySchema = z.string().regex(/^0[23][0-9a-f]{64}$/);

const wrappedSchema = z.strictObject({
  kdf: z.literal("argon2id13"),
  // Bounded, so that a key file someone changed cannot make unlock run for hours or take all memory.
  opslimit: z.int().min(1).max(10),
  memlimit: z.int().min(8 * 1024 * 1024).max(1024 * 1024 * 1024),
  salt: bytes(16),
  nonce: bytes(24),
  /** The 32-byte private half, sealed: 48 bytes. */
  box: bytes(48),
});
export type WrappedKey = z.infer<typeof wrappedSchema>;

const keyFileBase = {
  v: z.literal(1),
  phase: z.enum(["protecting", "protected", "unprotecting"]),
  publicKey: secretsPublicKeySchema,
  createdAt: z.iso.datetime(),
};
const keyFileSchema = z.discriminatedUnion("from", [
  z.strictObject({ ...keyFileBase, from: z.literal("passphrase"), wrapped: wrappedSchema }),
  /** The private half was printed once and is kept in CNS_SECRETS_KEY, by whoever set it. */
  z.strictObject({ ...keyFileBase, from: z.literal("variable") }),
]);
export type KeyFile = z.infer<typeof keyFileSchema>;

/** The key file, or undefined when the device is not protected. A file that cannot be read fails every read, rather than passing for none. */
export function readKeyFile(): KeyFile | undefined {
  const content = settingFiles.read(KEY_FILE);
  if (content === undefined) return undefined;
  try { return keyFileSchema.parse(JSON.parse(content)); }
  catch (error) { throw new Error(`This device's secrets key file cannot be read (${errorMessage(error)}): ${settingFiles.file(KEY_FILE)}`); }
}

/** Save the key file whole, synced to disk before this returns: a copy is sealed to the key only after its private half is safely there. */
export function writeKeyFile(file: KeyFile): void {
  settingFiles.prepare();
  writeAtomically(settingFiles.file(KEY_FILE), JSON.stringify(keyFileSchema.parse(file), null, 2) + "\n");
}

/** Delete the key file: unprotect's last step, once nothing is sealed to the key. */
export function removeKeyFile(): void {
  if (settingFiles.exists(KEY_FILE)) settingFiles.remove(KEY_FILE);
}

/** A new secrets key pair, both halves in hex. */
export function newSecretsKey(): { publicKey: string; privateKey: string } {
  return keypair();
}

/** Whether `privateKey` is the private half of `publicKey`. */
export function isPairOf(privateKey: string, publicKey: string): boolean {
  try { return derive(privateKey) === publicKey; } catch { return false; }
}

/** The fingerprint people compare: the first 12 hex digits of the public half's SHA-256, in groups of four, as 4f2a 91c0 77de. */
export function keyFingerprint(publicKey: string): string {
  return createHash("sha256").update(Buffer.from(secretsPublicKeySchema.parse(publicKey), "hex")).digest("hex").slice(0, 12).match(/.{4}/g)!.join(" ");
}

/** The key Argon2id makes from a passphrase; wipe it after use. */
function passphraseKey(passphrase: Uint8Array, salt: Uint8Array, opslimit: number, memlimit: number): Uint8Array {
  return sodium.crypto_pwhash(sodium.crypto_secretbox_KEYBYTES, passphrase, salt, opslimit, memlimit, sodium.crypto_pwhash_ALG_ARGON2ID13);
}

/** The private half, wrapped under `passphrase`. libsodium must be ready (secureReady). */
export function wrapPrivateKey(privateKey: string, passphrase: Uint8Array): WrappedKey {
  const opslimit = sodium.crypto_pwhash_OPSLIMIT_MODERATE;
  const memlimit = sodium.crypto_pwhash_MEMLIMIT_MODERATE;
  const salt = sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const key = passphraseKey(passphrase, salt, opslimit, memlimit);
  const secret = new Uint8Array(Buffer.from(privateKey, "hex"));
  try {
    const box = sodium.crypto_secretbox_easy(secret, nonce, key);
    const encode = (value: Uint8Array) => Buffer.from(value).toString("base64url");
    return wrappedSchema.parse({ kdf: "argon2id13", opslimit, memlimit, salt: encode(salt), nonce: encode(nonce), box: encode(box) });
  } finally {
    sodium.memzero(key);
    sodium.memzero(secret);
  }
}

/** The private half `wrapped` holds, or undefined when `passphrase` is not the one it was wrapped under. */
export function unwrapPrivateKey(wrapped: WrappedKey, passphrase: Uint8Array): string | undefined {
  const decode = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
  const key = passphraseKey(passphrase, decode(wrapped.salt), wrapped.opslimit, wrapped.memlimit);
  let opened: Uint8Array;
  try { opened = sodium.crypto_secretbox_open_easy(decode(wrapped.box), decode(wrapped.nonce), key); }
  catch { return undefined; }
  finally { sodium.memzero(key); }
  try { return Buffer.from(opened).toString("hex"); } finally { sodium.memzero(opened); }
}

/**
 * The private half of this device's secrets key, opened with `passphrase`, or undefined when the
 * passphrase is wrong. Throws when the device is not protected or keeps its key in
 * CNS_SECRETS_KEY. libsodium must be ready (secureReady).
 */
export function openWithPassphrase(passphrase: Uint8Array, file: KeyFile | undefined = readKeyFile()): string | undefined {
  if (!file) throw new Error("Secrets on this device are not protected. cns secret protect adds a second key.");
  if (file.from !== "passphrase") throw new Error(`This device's secrets key is kept in ${KEY_VARIABLE}, not under a passphrase.`);
  const privateKey = unwrapPrivateKey(file.wrapped, passphrase);
  return privateKey !== undefined && isPairOf(privateKey, file.publicKey) ? privateKey : undefined;
}

/**
 * Whether `passphrase` opens this device's wrapped secrets key, without unlocking anything: for
 * a command that asks a person to prove they are the owner. False when the device is not
 * protected under a passphrase. libsodium must be ready (secureReady).
 */
export function checkPassphrase(passphrase: Uint8Array): boolean {
  const file = readKeyFile();
  return file?.from === "passphrase" && openWithPassphrase(passphrase, file) !== undefined;
}

/** The private half in CNS_SECRETS_KEY, or undefined when it is not set. Throws for a value that is no key. */
export function keyFromVariable(value: string | undefined = process.env[KEY_VARIABLE]): string | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const key = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`${KEY_VARIABLE} holds 64 hexadecimal digits, as cns secret protect --key-env printed them.`);
  return key;
}

/** Whether this device's secrets are protected, and how: for the commands and the next features. */
export interface Protection {
  /** plain: no secrets key; else the phase of protect or unprotect, which a stopped command left. */
  phase: Phase;
  /** The secrets key's public half, which other devices seal to. */
  publicKey?: string;
  /** Its fingerprint, as people compare it: 4f2a 91c0 77de. */
  fingerprint?: string;
  /** The private half is kept in CNS_SECRETS_KEY rather than wrapped under a passphrase on disk. */
  fromVariable: boolean;
}

/** This device's protection, from its key file. Throws when the key file cannot be read. */
export function protection(): Protection {
  const file = readKeyFile();
  if (!file) return { phase: "plain", fromVariable: false };
  return { phase: file.phase, publicKey: file.publicKey, fingerprint: keyFingerprint(file.publicKey), fromVariable: file.from === "variable" };
}

/** Whether `cns secret protect` has begun on this device: from then on, values are opened only by an unlocked daemon. */
export function isProtected(): boolean {
  return readKeyFile() !== undefined;
}

/** A version's key sealed to a secrets key, and that key's public half. */
export const lockedKeySchema = z.strictObject({
  to: secretsPublicKeySchema,
  key: z.string().regex(/^encrypted:[A-Za-z0-9+/]+={0,2}$/).max(400),
});
export type LockedKey = z.infer<typeof lockedKeySchema>;

/** A version's key, sealed to the secrets key `publicKey`. Needs no private half, so a locked device can do it. */
export function sealVersionKey(publicKey: string, versionKey: Uint8Array): LockedKey {
  return { to: publicKey, key: encrypt(publicKey, Buffer.from(versionKey.buffer, versionKey.byteOffset, versionKey.byteLength).toString("base64url")) };
}

/** The version's key `locked` holds, opened with `privateKey`; wipe it after use. Throws when it does not open. */
export function openVersionKey(privateKey: string, locked: LockedKey): Uint8Array {
  // decrypt passes text without the prefix through unchanged, which must not pass for an opened key.
  if (!locked.key.startsWith("encrypted:")) throw new Error("The secret's key is not sealed.");
  const key = new Uint8Array(Buffer.from(decrypt(privateKey, locked.key), "base64url"));
  if (key.length !== sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES) {
    sodium.memzero(key);
    throw new Error("The secret's sealed key is not a key.");
  }
  return key;
}
