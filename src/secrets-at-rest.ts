import { createHash } from "node:crypto";
import sodium from "libsodium-wrappers-sumo";
import { z } from "zod";
import type { Identity, PublicKey } from "./identity.js";
import type { MeshState } from "./mesh.js";
import { secretFiles, secretInboxFiles } from "./peer-files.js";
import { publicKeySchema } from "./peers.js";
import {
  arrive, IDENTITY, isDue, lock as lockRule, LOCKED, promote, protectFinish, read, Refused, reseal, storeUnder, unlock as unlockRule, unprotectFinish, unprotectStart, unseal,
  type Arrival, type Kept, type Phase, type ProtectState,
} from "./protect-rules.js";
import { isPairOf, keyFingerprint, keyFromVariable, KEY_VARIABLE, openVersionKey, readKeyFile, removeKeyFile, sealVersionKey, writeKeyFile, type KeyFile } from "./secrets-key.js";
import { heldSecrets, mayRead, openCopy, openSecret, opensValue, sealTo, takeSecrets, withIdentityKey, type AtRest, type HeldSecret, type SecretCopy, type SecretRecord } from "./secrets.js";

/**
 * Secrets at rest on a protected device (docs/adr/0031-a-second-key-for-secrets.md): the rules
 * of protect-rules.ts applied to the files in the configuration folder, and SecretsLock, which
 * holds the opened private half in the daemon's memory while the device is unlocked.
 *
 * The rules' state is read from the disk and the daemon each time (protectState): the key file
 * (secrets-key.ts) gives the phase and the key, the files in secrets/ what is kept and which key
 * each copy's version key is sealed to, the files in secrets-inbox/ what waits, and the daemon
 * whether it is unlocked. Each step asks the rules first and saves its file before the next, so
 * a command or a daemon stopped between two steps leaves a state the rules allow, and running
 * the command again goes on from it.
 */

/** A copy in the secrets folder, as it was read. */
interface Stored { id: string; content: string; record: SecretRecord; copy: SecretCopy }

/** The key a stored copy's version key is sealed to: the identity, or a secrets key by its public half. */
export const sealedOf = (copy: SecretCopy): string => copy.locked ? copy.locked.to : IDENTITY;

/** Every copy in the secrets folder whose owner's signature checks out, of any mesh; or only the one `id` names. */
function storedCopies(id?: string): Stored[] {
  return (id === undefined ? secretFiles.names() : [id]).flatMap((name) => {
    try {
      const content = secretFiles.read(name);
      if (content === undefined) return [];
      return [{ id: name, content, ...openCopy(JSON.parse(content)) }];
    } catch { return []; }
  });
}

/** Replace a stored copy's form, unless the file changed since it was read: a newer version is never rolled back. */
function rewriteStored(stored: Stored, copy: SecretCopy): boolean {
  if (secretFiles.read(stored.id) !== stored.content) return false;
  secretFiles.rewrite(stored.id, JSON.stringify(copy) + "\n");
  return true;
}

/** A copy that waits for the next unlock: who offered it, and what it is. */
interface Waiting { name: string; from: PublicKey; copy: SecretCopy; record: SecretRecord; arrival: Arrival }
const waitingSchema = z.strictObject({ from: publicKeySchema, copy: z.unknown() });

/** What tells two copies of one version apart, such as one whose key opens the value and one whose key does not. */
const digest = (copy: SecretCopy) => createHash("sha256").update(JSON.stringify(copy)).digest("hex").slice(0, 12);
const arrivalOf = (id: string, record: SecretRecord, copy: SecretCopy): Arrival => ({ secret: id, version: record.version, sealed: sealedOf(copy), copy: digest(copy) });

/** The copies that wait. A file that cannot be read holds nothing that can be checked, and goes. */
function waitingCopies(): Waiting[] {
  return secretInboxFiles.names().flatMap((name) => {
    try {
      const content = secretInboxFiles.read(name);
      if (content === undefined) return [];
      const { from, copy: value } = waitingSchema.parse(JSON.parse(content));
      const { record, copy } = openCopy(value);
      const arrival = arrivalOf(name.slice(0, name.lastIndexOf("-")), record, copy);
      return [{ name, from, copy, record, arrival }];
    } catch {
      try { secretInboxFiles.remove(name); } catch { /* Gone already. */ }
      return [];
    }
  });
}

/** Keep a copy back until the next unlock, once: the same copy offered again is the same file. */
function wait(from: PublicKey, arrival: Arrival, copy: SecretCopy): void {
  try { secretInboxFiles.create(`${arrival.secret}-${arrival.copy}`, JSON.stringify({ from, copy }) + "\n"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

/** What the daemon holds in memory, for the rules' state. */
interface Memory { unlocked: boolean; unlockedAt: number; limit: number; opened: ReadonlySet<string> }
const LOCKED_MEMORY: Memory = { unlocked: false, unlockedAt: 0, limit: 0, opened: new Set() };

/** The rules' state with no copies: for the steps that look only at the key file and the daemon's memory. */
function keyState(file: KeyFile | undefined, memory: Memory, now: number): ProtectState {
  return { phase: file?.phase ?? "plain", secretsKey: file?.publicKey, wrapped: file ? [file.publicKey] : [], ...memory, clock: now, kept: new Map(), inbox: [] };
}

/**
 * The rules' state now: the key file `file`, what the daemon holds (`memory`; locked by
 * default), what waits, and every copy on disk, or the one copy `only` names when a step needs
 * no other.
 */
export function protectState(file: KeyFile | undefined, memory: Memory = LOCKED_MEMORY, now = Date.now(), only?: string): ProtectState {
  const kept = new Map<string, Kept>();
  for (const stored of storedCopies(only)) if (stored.record.value) kept.set(stored.id, { version: stored.record.version, sealed: sealedOf(stored.copy) });
  return { ...keyState(file, memory, now), kept, inbox: waitingCopies().map((waiting) => waiting.arrival) };
}

/** Run `use` with a copy's version key, opened with the identity or with `privateKey`, wiped afterwards. Throws when it does not open. */
function withVersionKey<T>(identity: Identity, copy: SecretCopy, privateKey: string | undefined, use: (key: Uint8Array) => T): T {
  if (!copy.locked) return withIdentityKey(identity, copy, use);
  if (privateKey === undefined) throw new Error(LOCKED);
  const key = openVersionKey(privateKey, copy.locked);
  try { return use(key); } finally { sodium.memzero(key); }
}

/** `copy` with its version key sealed to `under`, the identity or a secrets key's public half. */
function storedAs(identity: Identity, copy: SecretCopy, under: string, privateKey: string | undefined): SecretCopy {
  if (sealedOf(copy) === under) return copy;
  return withVersionKey(identity, copy, privateKey, (key) => under === IDENTITY
    ? { text: copy.text, sig: copy.sig, key: sealTo(key, identity.publicKey) }
    : { text: copy.text, sig: copy.sig, locked: sealVersionKey(under, key) });
}

/**
 * A copy this device just made (cns secret set), in the form it is stored in now: sealed to the
 * secrets key from the moment protect begins until unprotect does, which needs only the public
 * half, so a locked device sets secrets too.
 */
export function storedAtRest(identity: Identity, copy: SecretCopy): SecretCopy {
  if (copy.key === undefined) return copy;
  return storedAs(identity, copy, storeUnder(keyState(readKeyFile(), LOCKED_MEMORY, Date.now())), undefined);
}

/** Whether a copy's version key opens its value, checked with what this device holds now. */
const opens = (identity: Identity, copy: SecretCopy, record: SecretRecord, privateKey: string | undefined) => (): boolean => {
  try { return withVersionKey(identity, copy, privateKey, (key) => opensValue(record, key)); } catch { return false; }
};

/** Drop what is sealed to a secrets key other than `publicKey`, which this device can never open again, and what waits for one. Returns how many went. */
function dropOtherKeys(publicKey: string | undefined): number {
  let dropped = 0;
  for (const stored of storedCopies()) {
    if (stored.copy.locked && stored.copy.locked.to !== publicKey) { secretFiles.remove(stored.id); dropped++; }
  }
  for (const waiting of waitingCopies()) {
    if (waiting.arrival.sealed !== publicKey) { secretInboxFiles.remove(waiting.name); dropped++; }
  }
  return dropped;
}

/**
 * `cns secret protect --reset`, before the new key is saved: every copy sealed to the old key,
 * which no passphrase opens any more, is dropped, and every copy that waits for it. Other devices
 * that read those secrets send them again. Returns how many went.
 */
export function dropForReset(): number {
  return dropOtherKeys(undefined);
}

/**
 * The secrets held here that no other device can read, which a reset loses: those set for this
 * device alone by itself, or for a whole mesh it is the only reader of. By "mesh:NAME".
 */
export function onlyHere(self: PublicKey, states: readonly MeshState[]): string[] {
  return heldSecrets(self, states).filter(({ record, copy, state }) => record.value && copy.locked && ![
    ...state.list.members.filter((member) => !member.gateway).map((member) => member.key), ...state.sandboxes ?? [], ...state.sandbox ? [state.sandbox.key] : [],
  ].some((key) => key !== self && mayRead(record, state, key))).map(({ record }) => `${record.mesh}:${record.name}`).sort();
}

/**
 * Go on with `cns secret protect` until it is done: drop what is sealed to a key this device no
 * longer has, seal every copy sealed to the identity again, to the secrets key, saving each, and
 * then mark the key file protected. The key file must say protecting already, which it does
 * only once the private half is safely on disk. The daemon runs this when it runs, as it also
 * stores what arrives; else the command does. Needs only the public half. Returns how many
 * copies were sealed again and how many dropped.
 */
export function finishProtect(identity: Identity, now = Date.now()): { sealed: number; dropped: number } {
  const file = readKeyFile();
  if (!file || file.phase !== "protecting") throw new Refused("cns secret protect is not under way.");
  let sealed = 0;
  let dropped = 0;
  // A copy that arrived sealed to the identity while this ran, from a daemon that read the key file just before, is sealed again on the next pass.
  for (let pass = 0; ; pass++) {
    dropped += dropOtherKeys(file.publicKey);
    const left = storedCopies().filter((stored) => stored.record.value && stored.copy.key !== undefined);
    if (!left.length) break;
    if (pass >= 3) throw new Error("Copies kept changing while they were sealed again. Run cns secret protect again to finish.");
    let state = protectState(file, LOCKED_MEMORY, now);
    for (const stored of left) {
      state = reseal(state, stored.id);
      let copy: SecretCopy;
      // A key the identity does not open holds nothing this device could ever read.
      try { copy = storedAs(identity, stored.copy, file.publicKey, undefined); }
      catch { secretFiles.remove(stored.id); dropped++; continue; }
      if (rewriteStored(stored, copy)) sealed++;
    }
  }
  protectFinish(protectState(file, LOCKED_MEMORY, now));
  writeKeyFile({ ...file, phase: "protected" });
  return { sealed, dropped };
}

/** What `cns secret status` shows: whether this device's secrets are protected, and whether the daemon holds the key. */
export interface SecretsStatus {
  phase: Phase;
  /** The secrets key's fingerprint, as 4f2a 91c0 77de. */
  fingerprint?: string;
  /** The private half comes from CNS_SECRETS_KEY rather than a passphrase. */
  fromVariable: boolean;
  unlocked: boolean;
  /** While unlocked: when the timer locks, in milliseconds since 1970, or null while the daemon runs. */
  until?: number | null;
  /** Copies that wait for the next unlock. */
  waiting: number;
}

/** What the daemon's control connection offers for secrets (daemon-server.ts). */
export interface SecretsControl {
  status(): SecretsStatus;
  /** Hold `privateKey`, which the command opened, for `ms`, or while the daemon runs when null. */
  unlock(privateKey: string, ms: number | null): SecretsStatus;
  lock(): SecretsStatus;
  /** The value of the secret with this id, for `purpose`; refused while locked. */
  open(id: string, purpose: string): Uint8Array;
  /** Go on with cns secret protect, once its command has saved the key file. */
  protect(): { sealed: number; dropped: number };
  /** cns secret unprotect, which needs the device unlocked. */
  unprotect(): { unsealed: number };
  /** For a restart cns does itself: the key kept in CNS_SECRETS_KEY, for the next daemon, and this one locks. */
  handOver(): HandedKey | undefined;
}

/** A key kept in CNS_SECRETS_KEY on its way to the next daemon: the private half, and when its unlock ends, or null while the daemon runs. */
export interface HandedKey { privateKey: string; until: number | null }

export interface SecretsLockOptions {
  /** The meshes saved here, with the sandboxes this device admitted, for checking what waits. */
  states: () => MeshState[];
  /** Tell the person, in the daemon's log. Never a value or a key. */
  say?: (message: string) => void;
  /** Called after the device unlocks, to pass on what could not be passed while locked. */
  unlocked?: () => void;
  now?: () => number;
  /** The environment CNS_SECRETS_KEY is taken from, and removed from: this process's by default. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The daemon's hold on this device's secrets key: the private half in memory while unlocked,
 * wiped by lock, by the timer and when the daemon stops. While locked it still stores what
 * arrives, sealed to the public half, and keeps back what it cannot check. JavaScript cannot
 * overwrite a string, so the dropped key is gone once the runtime reclaims it.
 */
export class SecretsLock {
  #identity: Identity;
  #options: SecretsLockOptions;
  #privateKey: string | undefined;
  #unlockedAt = 0;
  #limit = 0;
  #opened = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** CNS_SECRETS_KEY as the daemon was started with it, until start() uses it. */
  #variable: string | undefined;

  /**
   * Takes CNS_SECRETS_KEY out of the environment at once, so that no program the daemon starts
   * inherits it; start() then unlocks with it.
   */
  constructor(identity: Identity, options: SecretsLockOptions) {
    this.#identity = identity;
    this.#options = options;
    const env = options.env ?? process.env;
    this.#variable = env[KEY_VARIABLE];
    delete env[KEY_VARIABLE];
  }

  #now(): number { return (this.#options.now ?? Date.now)(); }
  #memory(): Memory {
    return this.#privateKey === undefined ? LOCKED_MEMORY : { unlocked: true, unlockedAt: this.#unlockedAt, limit: this.#limit, opened: this.#opened };
  }

  /**
   * The key file, after locking when the time is up, which the timer may not have seen to after
   * the machine slept, or when the key held is no longer the file's, as after a reset elsewhere.
   */
  #file(): KeyFile | undefined {
    const file = readKeyFile();
    const now = this.#now();
    if (this.#privateKey !== undefined && (!file || !isPairOf(this.#privateKey, file.publicKey) || isDue(keyState(file, this.#memory(), now), now))) this.lock();
    return file;
  }

  /**
   * At the daemon's start: unlock with the private half from CNS_SECRETS_KEY, when it was set
   * and is this device's, held while the daemon runs. With the key in a variable, it is with
   * whoever set the variable, as the passphrase is with whoever knows it.
   */
  start(): void {
    const value = this.#variable;
    this.#variable = undefined;
    if (value === undefined) {
      // Started by hand, by its service or after a reboot without the variable; a restart cns does through its service hands the key over in a moment (secrets-restart.ts).
      if (readKeyFile()?.from === "variable") this.#options.say?.(`Secrets: locked. This device's secrets key is kept in ${KEY_VARIABLE}, which this daemon was started without. A restart cns does itself hands the key on; after a stop, a reboot or a start without it, run: ${KEY_VARIABLE}=... cns secret unlock, or start the daemon with it set.`);
      return;
    }
    let key: string | undefined;
    try { key = keyFromVariable(value); }
    catch (error) { this.#options.say?.(`Secrets: ${(error as Error).message}`); return; }
    const file = readKeyFile();
    if (!key || !file) { if (key) this.#options.say?.(`Secrets: ${KEY_VARIABLE} is set, but secrets on this device are not protected; it is not used.`); return; }
    if (!isPairOf(key, file.publicKey)) { this.#options.say?.(`Secrets: ${KEY_VARIABLE} is not this device's secrets key (${keyFingerprint(file.publicKey)}); secrets stay locked.`); return; }
    this.unlock(key, null);
    this.#options.say?.(`Secrets: unlocked with ${KEY_VARIABLE} while the daemon runs.`);
  }

  status(): SecretsStatus {
    const file = this.#file();
    const unlocked = this.#privateKey !== undefined;
    return {
      phase: file?.phase ?? "plain", ...file ? { fingerprint: keyFingerprint(file.publicKey) } : {}, fromVariable: file?.from === "variable", unlocked,
      ...unlocked ? { until: this.#limit === Infinity ? null : this.#unlockedAt + this.#limit } : {},
      waiting: file ? secretInboxFiles.names().length : 0,
    };
  }

  /**
   * Hold `privateKey` for `ms`, or while the daemon runs when null. Unlocking again starts the
   * time again. What waits is then checked, and what could not be passed on is.
   */
  unlock(privateKey: string, ms: number | null): SecretsStatus {
    const file = this.#file();
    if (file && !isPairOf(privateKey, file.publicKey)) throw new Error("That is not this device's secrets key.");
    if (this.#privateKey !== undefined) this.lock();
    const now = this.#now();
    const limit = ms ?? Infinity;
    unlockRule(keyState(file, LOCKED_MEMORY, now), limit);
    this.#privateKey = privateKey;
    this.#unlockedAt = now;
    this.#limit = limit;
    this.#opened = new Set();
    if (ms !== null) {
      this.#timer = setTimeout(() => this.lock(), ms);
      this.#timer.unref?.();
    }
    try { this.#promoteAll(file!); } catch (error) { this.#options.say?.(`Secrets: what waited could not be checked: ${(error as Error).message}`); }
    this.#options.unlocked?.();
    return this.status();
  }

  /**
   * For a restart cns does itself (the restart worker, commands/secrets-restart.ts): the private
   * half and until when it is held, for the next daemon alone, and this daemon locks, so that one
   * daemon holds it at a time. Only for a key kept in CNS_SECRETS_KEY, as the next daemon would
   * otherwise start without it: a passphrase device's opened key is never handed on, and it
   * restarts locked. Undefined when there is nothing to hand on.
   */
  handOver(): HandedKey | undefined {
    const file = this.#file();
    if (file?.from !== "variable" || this.#privateKey === undefined) return undefined;
    const handed = { privateKey: this.#privateKey, until: this.#limit === Infinity ? null : this.#unlockedAt + this.#limit };
    this.lock();
    this.#options.say?.("Secrets: handed the key to the restart, for the next daemon; locked here.");
    return handed;
  }

  /** Wipe the private half and what was opened: cns secret lock, the timer, the daemon stopping. It never fails. */
  lock(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#privateKey === undefined) return;
    lockRule(keyState(undefined, this.#memory(), this.#now()));
    this.#privateKey = undefined;
    this.#opened = new Set();
  }

  /** How this device keeps and opens copies now: for takeSecrets and secretsFor. */
  atRest(): AtRest {
    const file = this.#file();
    const identity = this.#identity;
    const privateKey = this.#privateKey;
    return {
      // Once protect has begun, no version key is opened while locked, for a read or to pass a copy on.
      withKey: (copy, use) => file && privateKey === undefined ? undefined : withVersionKey(identity, copy, privateKey, use),
      take: (copy, record, id, from) => {
        const state = protectState(file, this.#memory(), this.#now(), id);
        const arrival = arrivalOf(id, record, copy);
        const { decision } = arrive(state, arrival, opens(identity, copy, record, privateKey));
        if (decision === "wait") wait(from, arrival, copy);
        return decision === "keep" ? storedAs(identity, copy, storeUnder(state), privateKey) : undefined;
      },
    };
  }

  /** Check every copy that waits, now that the device is unlocked: keep each that opens and is still newer, drop the rest. */
  #promoteAll(file: KeyFile): number {
    const identity = this.#identity;
    const privateKey = this.#privateKey;
    let kept = 0;
    for (const waiting of waitingCopies()) {
      const promotion: AtRest = {
        withKey: (copy, use) => withVersionKey(identity, copy, privateKey, use),
        take: (copy, record, id) => {
          const state = protectState(file, this.#memory(), this.#now(), id);
          const decided = promote(state, waiting.arrival, opens(identity, copy, record, privateKey));
          return decided.kept ? storedAs(identity, copy, storeUnder(state), privateKey) : undefined;
        },
      };
      // One that cannot be checked, such as one for a key this device no longer has, is dropped like one that does not open.
      try { kept += takeSecrets(waiting.from, identity, this.#options.states(), [waiting.copy], promotion).length; }
      catch { /* Dropped. */ }
      finally { secretInboxFiles.remove(waiting.name); }
    }
    return kept;
  }

  /**
   * The daemon's "open this value" call: the value of `held`, for `purpose` (what the reader
   * names: get, run, tool and so on). On a device that is not protected it is opened with the
   * identity, as before. Once protect has begun it is refused while locked.
   */
  open(held: HeldSecret, purpose: string): Uint8Array {
    void purpose;
    const file = this.#file();
    const state = read(protectState(file, this.#memory(), this.#now(), held.id), held.id);
    const value = openSecret(this.#identity, held, this.atRest());
    this.#opened = new Set(state.opened);
    return value;
  }

  /** The value of the secret this device holds under `id`, as `open` gives it. */
  openById(id: string, purpose: string): Uint8Array {
    const held = heldSecrets(this.#identity.publicKey, this.#options.states()).find((secret) => secret.id === id);
    if (!held) throw new Error("This device holds no such secret now; it may have changed meanwhile. Run the command again.");
    return this.open(held, purpose);
  }

  /** Go on with cns secret protect, once its command has saved the key file. */
  protect(): { sealed: number; dropped: number } {
    this.#file();
    return finishProtect(this.#identity, this.#now());
  }

  /**
   * `cns secret unprotect`: needs the device unlocked. What waits is checked first; then each
   * copy is opened and sealed to the identity again, saving each; then the key file goes and the
   * key is wiped. Stopped halfway, the key file says unprotecting, and unlocking and running it
   * again goes on.
   */
  unprotect(): { unsealed: number } {
    let file = this.#file();
    const privateKey = this.#privateKey;
    if (!file) throw new Refused("Secrets on this device are not protected.");
    if (file.phase !== "unprotecting") {
      unprotectStart(protectState(file, this.#memory(), this.#now()));
      file = { ...file, phase: "unprotecting" };
      writeKeyFile(file);
    }
    if (privateKey === undefined) throw new Refused(LOCKED);
    this.#promoteAll(file);
    let unsealed = 0;
    for (let pass = 0; ; pass++) {
      dropOtherKeys(file.publicKey);
      const left = storedCopies().filter((stored) => stored.record.value && stored.copy.locked !== undefined);
      if (!left.length) break;
      if (pass >= 3) throw new Error("Copies kept changing while they were sealed again. Run cns secret unprotect again to finish.");
      let state = protectState(file, this.#memory(), this.#now());
      for (const stored of left) {
        state = unseal(state, stored.id);
        if (rewriteStored(stored, storedAs(this.#identity, stored.copy, IDENTITY, privateKey))) unsealed++;
      }
    }
    unprotectFinish(protectState(file, this.#memory(), this.#now()));
    removeKeyFile();
    this.lock();
    return { unsealed };
  }

  /** The calls of the daemon's control connection (daemon-server.ts). */
  control(): SecretsControl {
    return {
      status: () => this.status(),
      unlock: (privateKey, ms) => this.unlock(privateKey, ms),
      lock: () => { this.lock(); return this.status(); },
      open: (id, purpose) => this.openById(id, purpose),
      protect: () => this.protect(),
      unprotect: () => this.unprotect(),
      handOver: () => this.handOver(),
    };
  }
}

/** The daemon's SecretsLock, in the daemon's own process: reads there need no control connection. */
let here: SecretsLock | undefined;
/** Make `lock` the one this process's reads go through: the daemon does this once it starts. */
export function holdSecretsHere(lock: SecretsLock | undefined): void { here = lock; }
/** This process's SecretsLock, when it is the daemon. */
export function secretsHeldHere(): SecretsLock | undefined { return here; }
