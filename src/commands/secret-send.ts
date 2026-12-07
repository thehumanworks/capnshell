import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { system32, windowsUserSid } from "../config.js";
import { errorMessage } from "../errors.js";
import { PairingCodeError, parseCode } from "../pairing-code.js";
import { builtInRelay } from "../relay-config.js";
import { offerSecret, receiveSecret, type OfferEnd, type SecretOffer } from "../send-code.js";
import { MAX_FAILED_TRIES } from "../send-offer.js";
import { meshesFor, noSecret, openFound, parseSecretRef, readable, setup, single } from "./secret-cli.js";

/**
 * `cns secret send [MESH:]NAME` and `cns secret receive CODE`: one secret, handed once to a
 * machine that is not paired, by a one-time code (send-code.ts, send-offer.ts, ADR 0030).
 */

/** How long a code works unless --expires says otherwise, and at most: a relay room lasts an hour. */
export const DEFAULT_SEND_MINUTES = 10;
export const MAX_SEND_MINUTES = 60;

/** The exit status for each signal that stops cns secret send: 128 and its number. */
const STOPPING = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/** `cns secret send [MESH:]NAME [--expires MINUTES]`: show a one-time code, and hand the secret to the first machine that types it. */
export async function sendSecret(text: string, options: { expires?: string }): Promise<void> {
  const minutes = options.expires === undefined ? DEFAULT_SEND_MINUTES : Number(options.expires);
  if (!(minutes > 0 && minutes <= MAX_SEND_MINUTES)) throw new Error(`--expires takes minutes, up to ${MAX_SEND_MINUTES}.`);
  const ref = parseSecretRef(text);
  const relay = builtInRelay();
  if (!relay) throw new Error("cns secret send hands the value over through the relay, which is off here (CNS_RELAY=off). Nothing was sent.");
  const identity = await setup();
  const self = identity.publicKey;
  const found = single(readable(self, meshesFor(ref, self)), ref, (mesh) => `cns secret send ${mesh}:${ref.name}`, noSecret(ref));
  const { name } = found;
  const again = `cns secret send ${text} again for a new code`;
  const value = await openFound(identity, found, { purpose: "send" });
  let offer: SecretOffer;
  try {
    offer = await offerSecret(relay, name, value, {
      expiresAt: Date.now() + minutes * 60_000,
      events: {
        failed: (kind, failed) => {
          const left = MAX_FAILED_TRIES - failed;
          const what = kind === "wrong" ? "A machine typed a wrong code" : "A try failed: a machine left in the middle of the exchange or sent something unreadable";
          console.error(`${what} (${failed} of ${MAX_FAILED_TRIES} tries failed${left ? `; ${left} left` : ""}).`);
        },
      },
    });
  } catch (error) {
    throw new Error(`Cannot get a code from the relay (${errorMessage(error)}), so nothing was sent.`, { cause: error });
  }
  // Before the code is shown, so that Ctrl-C at any moment after ends the offer and says so.
  let stoppedBy: number | undefined;
  const handlers = Object.entries(STOPPING).map(([signal, status]) => {
    const handler = () => { stoppedBy ??= status; offer.stop("exit"); };
    // A platform that lacks one of these signals never sends it.
    try { process.on(signal, handler); } catch {}
    return [signal, handler] as const;
  });
  let end: OfferEnd;
  try {
    const expiry = `${minutes} minute${minutes === 1 ? "" : "s"}`;
    console.log(`Code: ${offer.code}`);
    console.error(`On the other machine, run: cns secret receive ${offer.code}`);
    console.error(`Waiting to hand over ${name} (the code works once and expires in ${expiry})...`);
    end = await offer.ended;
  } finally { for (const [signal, handler] of handlers) process.off(signal, handler); }
  switch (end.status) {
    case "spent":
      console.error(end.confirmed
        ? `Handed over ${name}: the other machine has it. The code no longer works.`
        : `Handed over ${name}, but the other machine did not say it arrived. The code no longer works: if ${name} did not arrive there, run ${again}.`);
      return;
    case "gone":
      console.error(`Stopped, so ${name} was not sent. The code no longer works.`);
      process.exitCode = stoppedBy ?? STOPPING.SIGINT;
      return;
    case "strikes":
      process.exitCode = 3;
      throw new Error(`${MAX_FAILED_TRIES} tries failed, so the offer ended and ${name} was not sent. If nobody here mistyped the code, someone else tried it. Run ${again}.`);
    case "expired":
      process.exitCode = 3;
      throw new Error(`The code expired unused, so ${name} was not sent. Run ${again}.`);
    case "revoked":
      process.exitCode = 3;
      throw new Error(`Lost the relay connection${end.lost ? ` (${end.lost})` : ""}, so the code no longer works and ${name} was not sent. Run ${again}.`);
  }
}

/** `cns secret receive CODE [-o FILE]`: take the secret a code stands for, and write it to stdout or to a new private file. */
export async function receiveSecretByCode(words: readonly string[], options: { output?: string }): Promise<void> {
  if (!words.length) throw new Error("Type the code cns secret send shows on the other machine, such as: cns secret receive 42-orbit-canyon-velvet.");
  // Checked before anything is sent, so a typo costs no try.
  const code = parseCode(words, "secret");
  const relay = builtInRelay();
  if (!relay) throw new Error("Codes go through the relay, which is off here (CNS_RELAY=off), so cns secret receive cannot reach the other machine.");
  // The file comes first: a name that is taken stops here, before the code is used up.
  const file = options.output === undefined ? undefined : createPrivateFile(options.output);
  let received: Awaited<ReturnType<typeof receiveSecret>>;
  try { received = await receiveSecret(relay, code); }
  catch (error) {
    if (file) { closeSync(file.fd); rmSync(file.path, { force: true }); }
    // 1 when the relay could not be reached or the code is busy, so trying again may work; 3 when the code itself no longer does.
    process.exitCode = error instanceof PairingCodeError && (error.code === "relay" || error.code === "busy") ? 1 : 3;
    throw error;
  }
  const { name, value } = received;
  try {
    if (file) {
      for (let at = 0; at < value.length;) at += writeSync(file.fd, value, at);
      fsyncSync(file.fd);
      closeSync(file.fd);
    } else {
      await new Promise<void>((resolve, reject) => process.stdout.write(value, (error) => error ? reject(error) : resolve()));
      if (process.stdout.isTTY) process.stdout.write("\n");
    }
  } finally { value.fill(0); }
  console.error(file ? `Received ${name} and wrote it to ${file.path}, readable only by you. The code no longer works.` : `Received ${name}. The code no longer works.`);
}

/** A new file only this user reads, open for writing; an existing one is refused, never replaced. */
function createPrivateFile(target: string): { fd: number; path: string } {
  const file = path.resolve(target);
  let fd: number;
  try { fd = openSync(file, "wx", 0o600); }
  catch (error) {
    const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
    throw new Error(exists ? `${target} exists, and cns secret receive never replaces a file: name a new one. The code was not used.` : `Cannot create ${target}: ${errorMessage(error)}. The code was not used.`, { cause: error });
  }
  if (process.platform === "win32") {
    // A new file takes its folder's ACL: keep only this user, SYSTEM and Administrators, as cns does for its own folder.
    let made = false;
    try {
      const result = spawnSync(path.join(system32(), "icacls.exe"), [file, "/inheritance:r", "/grant:r", `*${windowsUserSid()}:F`, "*S-1-5-18:F", "*S-1-5-32-544:F", "/q"], { windowsHide: true, stdio: "ignore" });
      made = result.status === 0;
    } catch { /* Said below. */ }
    if (!made) {
      closeSync(fd);
      rmSync(file, { force: true });
      throw new Error(`Cannot make ${target} readable only by you (icacls failed), so it was removed. The code was not used.`);
    }
  }
  return { fd, path: file };
}
