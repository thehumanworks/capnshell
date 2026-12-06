import { errorMessage } from "../errors.js";
import { SECRETS_KEY_VARIABLE } from "../program-env.js";
import type { HandedKey } from "../secrets-at-rest.js";
import { MAX_UNLOCK_MS, readKeyFile } from "../secrets-key.js";
import { connectControl, type ControlConnection } from "./daemon.js";

/**
 * A secrets key kept in CNS_SECRETS_KEY (cns secret protect --key-env) across a restart cns does
 * itself: the upgrade's, cns daemon restart's, or one a paired device asks for. All of them go
 * through the restart worker (pairing-cli.ts restartNow), the one process between the two
 * daemons, which takes these steps:
 *
 *  1. At its start it takes CNS_SECRETS_KEY out of its own environment, should the shell it
 *     came from have set it, so that no program it runs (systemctl, launchctl) gets it.
 *  2. Just before the daemon stops, it asks it for the key (secretsHandOver): the daemon gives
 *     it only when it was kept in the variable and is held now, and locks, so that one daemon
 *     holds it at a time.
 *  3. A daemon the worker starts itself gets the key in its environment, set by the code that
 *     starts it: never on disk, never on a command line, which other users may read.
 *  4. A daemon its service starts gets the service's environment, which the worker cannot set
 *     without writing the key to the service's file or into the service manager's own
 *     environment, which every later service inherits. Once the daemon that answers is this
 *     device's, the worker unlocks it over its control connection instead, as cns secret unlock
 *     does. So does it for an unlock with an end, which an environment cannot carry, and for the
 *     old daemon when the restart fails and that one still answers.
 *
 * A passphrase device's opened key is never handed on: it restarts locked.
 */

/** Step 1: CNS_SECRETS_KEY as this process got it, now out of its environment. */
export function takeKeyVariable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[SECRETS_KEY_VARIABLE];
  delete env[SECRETS_KEY_VARIABLE];
  return value;
}

/** Step 2: the key the daemon at `state` hands on, after which it is locked; undefined when it has none to hand on. */
export async function handOverFrom(state: string, log: (line: string) => void): Promise<HandedKey | undefined> {
  let control: ControlConnection;
  try { control = await connectControl(state); } catch { return undefined; }
  try { return (await control.remote.secretsHandOver()) ?? undefined; }
  catch (error) {
    // A daemon from before keys were handed on, or one that holds no secrets key.
    if (fromVariable()) log(`The daemon did not hand on this device's secrets key (${errorMessage(error)}), so the new one starts locked.`);
    return undefined;
  }
  finally { control.close(); }
}

/** Step 3: the variables of a daemon the worker starts itself: the key handed on, unless its unlock has an end, or else the one the worker's shell set. */
export function successorEnv(handed: HandedKey | undefined, inherited: string | undefined): Record<string, string> {
  const key = handed ? (handed.until === null ? handed.privateKey : undefined) : inherited;
  return key === undefined ? {} : { [SECRETS_KEY_VARIABLE]: key };
}

/**
 * Step 4: once a daemon answers at `daemon`, unlock it with the key handed on, for what is left
 * of the unlock, unless it holds the key already, from its environment. Only a daemon with this
 * device's identity, `identity`, gets it. Says what it did; never fails the restart.
 */
export async function handOnTo(daemon: ControlConnection, handed: HandedKey, identity: string | undefined, log: (line: string) => void, now = Date.now()): Promise<void> {
  const locked = `Secrets stay locked. Run: ${SECRETS_KEY_VARIABLE}=... cns secret unlock`;
  try {
    const [status, secrets] = await Promise.all([daemon.remote.status(), daemon.remote.secretsStatus()]);
    if (identity === undefined || status.identity?.publicKey !== identity) { log(`The daemon that answers is not this device's, so this device's secrets key was not handed to it. ${locked}`); return; }
    if (secrets.unlocked) { log("The new daemon has this device's secrets key, from its environment: unlocked while it runs."); return; }
    const ms = handed.until === null ? null : Math.floor(handed.until - now);
    if (ms !== null && ms < 1000) { log("The unlock's time was up, so the new daemon is locked."); return; }
    await daemon.remote.secretsUnlock(handed.privateKey, ms === null ? null : Math.min(ms, MAX_UNLOCK_MS));
    log(`Handed this device's secrets key to the new daemon over its control connection: unlocked ${ms === null ? "while it runs" : `until ${new Date(handed.until!).toISOString()}`}.`);
  } catch (error) {
    log(`Could not hand this device's secrets key to the new daemon (${errorMessage(error)}). ${locked}`);
  }
}

/** Step 4 for a restart that failed: the daemon that still answers at `state`, if any, gets the key back. */
export async function handBack(state: string, handed: HandedKey, identity: string | undefined, log: (line: string) => void): Promise<void> {
  let control: ControlConnection;
  try { control = await connectControl(state); } catch { return; }
  try { await handOnTo(control, handed, identity, log); } finally { control.close(); }
}

/** Whether this device keeps its secrets key in CNS_SECRETS_KEY. */
function fromVariable(): boolean {
  try { return readKeyFile()?.from === "variable"; } catch { return false; }
}
