import { errorMessage } from "../errors.js";
import type { Identity, PublicKey } from "../identity.js";
import { secretsHeldHere, type SecretsStatus } from "../secrets-at-rest.js";
import { isProtected } from "../secrets-key.js";
import { openSecret, type HeldSecret } from "../secrets.js";
import { connectControl, type ControlConnection } from "./daemon.js";

/** What a read says when the daemon, which alone opens values once protect has begun, is not running. */
export const NO_DAEMON = "secrets are locked: this device's daemon holds the key, and it is not running. Run: cns up, then cns secret unlock";

/** This device's daemon, ready for the secrets calls, and what it says of them. */
export interface SecretsDaemon { control: ControlConnection; status: SecretsStatus }

/**
 * This device's daemon, for the calls of a protected device's secrets (daemon-server.ts), or
 * undefined when it is not running. Throws when the daemon that answers is another device's, as
 * one started with another configuration folder, which must never be handed this device's key;
 * and when it runs a cns from before these calls, which would also drop every copy sealed to the
 * second key: it must be restarted first.
 */
export async function secretsDaemon(self: PublicKey, state?: string): Promise<SecretsDaemon | undefined> {
  let control: ControlConnection;
  try { control = await connectControl(state); } catch { return undefined; }
  try {
    const [status, daemon] = await Promise.all([control.remote.secretsStatus().catch((error: unknown) => new Error(errorMessage(error))), control.remote.status()]);
    if (daemon.identity && daemon.identity.publicKey !== self) {
      throw new Error("The daemon that answers is another device's: it runs with another configuration folder. Start this one's with cns up, giving each its own --state.");
    }
    if (status instanceof Error) {
      throw new Error(`The running daemon is cns ${daemon.version ?? "from before 2.0"}, which does not know this device's second key for secrets (${status.message}). Restart it: cns daemon restart.`);
    }
    return { control, status };
  } catch (error) {
    control.close();
    throw error;
  }
}

/**
 * The value of a secret this device holds: the one place a value is opened, for openFound
 * (secret-cli.ts). On a device that is not protected, with its identity, as before. Once
 * `cns secret protect` has begun, the daemon opens it, which it does only while unlocked: in
 * the daemon's own process directly (a paired device's program with `secrets`), else over its
 * control connection, through the call SecretsLock.open answers.
 */
export async function openHeld(identity: Identity, held: HeldSecret, purpose: string): Promise<Uint8Array> {
  const here = secretsHeldHere();
  if (here) return here.open(held, purpose);
  if (!isProtected()) return openSecret(identity, held);
  const daemon = await secretsDaemon(identity.publicKey);
  if (!daemon) throw new Error(NO_DAEMON);
  try { return new Uint8Array(await daemon.control.remote.secretOpen(held.id, purpose)); }
  finally { daemon.control.close(); }
}

/** What a run that stopped because secrets are locked says to do. */
export const UNLOCK_HINT = "Run: cns secret unlock";

/**
 * Whether secrets are locked on this device now (specs/refs.qnt, specs/inject.qnt): protected,
 * and no daemon here holds the key unlocked. A protected device whose daemon is not running is
 * locked, as nothing can open a value there. A device that is not protected never is.
 */
export async function secretsLocked(identity: Identity): Promise<boolean> {
  const here = secretsHeldHere()?.status();
  if (here) return here.phase !== "plain" && !here.unlocked;
  if (!isProtected()) return false;
  const daemon = await secretsDaemon(identity.publicKey);
  if (!daemon) return true;
  daemon.control.close();
  return !daemon.status.unlocked;
}
