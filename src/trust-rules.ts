import { IDENTITY, Refused } from "./protect-rules.js";

export { Refused };

/**
 * The rules of which key the other devices of a mesh seal to for a device: `cns secret protect`
 * seen from them, and `cns secret trust` (specs/trust.qnt, docs/adr/0031-a-second-key-for-secrets.md).
 *
 * A device announces its secrets key, signed with its identity, or "no key" once it unprotects.
 * The identity signs whoever holds it, so an announcement says nothing of who sent it: the
 * mesh's admin device settles which key belongs to the device. It endorses the first key a device
 * announces by itself (endorseFirst); any later change needs a person on the admin device, who
 * compares fingerprints with the device in their hands (trust). An endorsement carries a number
 * that grows by one with each; a member goes by the newest it has heard (hear) and seals to its
 * key (sealUnder), whoever asks.
 *
 * Each function is one action of the model. Nothing here reads a file, signs or checks a
 * signature: secrets-trust.ts checks that an endorsement is the mesh's admin's before `hear` sees
 * it, and asks these functions before it signs or keeps one. src/trust.spec.test.ts replays the
 * model's runs through them. A key is named by its public half; IDENTITY is "no secrets key",
 * which means sealing to the device's identity key.
 */

/** What the admin says of a device's key, or what a member goes by: the key, its number, and whether a person trusted it. */
export interface Endorsed { key: string; serial: number; byPerson: boolean }

/** No endorsement yet: members seal to the identity key. */
export const NONE: Endorsed = { key: IDENTITY, serial: 0, byPerson: false };

/** At most this many different keys announced for one device are kept, the newest; one a thief floods is announced again by the owner's device at its next link. */
export const MAX_ANNOUNCED = 4;

/** An action that may not happen in this state: protect-rules.ts's Refused, whose message says what to run instead. */
const refuse = (message: string): never => { throw new Refused(message); };

/**
 * The device's own key changes, and it announces the new one: `protect` (a key), `protect
 * --reset` (another key) or `unprotect` (IDENTITY). Returns the key it holds afterwards.
 */
export function announce(own: string, key: string): string {
  if (key === own) refuse("The device announces a change of its key, and this is the key it has.");
  return key;
}

/** The keys the admin has heard announced for a device, with `key` heard now: each once, the newest last, at most MAX_ANNOUNCED. */
export function heard(announced: readonly string[], key: string): string[] {
  return [...announced.filter((other) => other !== key), key].slice(-MAX_ANNOUNCED);
}

/**
 * The admin's daemon endorses a device's first key by itself, as soon as it hears it: number 1.
 * Never a second key, and never "no key", which members go by already.
 */
export function endorseFirst(endorsed: Endorsed, announced: readonly string[], key: string): Endorsed {
  if (!announced.includes(key)) refuse("The device has not announced that key.");
  if (endorsed.serial > 0) refuse("The admin endorses only a device's first key by itself; a later one needs a person: cns secret trust DEVICE on the admin.");
  if (key === IDENTITY) refuse("Members seal to the identity key until a secrets key is endorsed: there is nothing to endorse.");
  return { key, serial: 1, byPerson: false };
}

/**
 * A person on the admin device runs `cns secret trust DEVICE` and trusts a key the device
 * announced, having compared its fingerprint with the one the device shows: the next number.
 * The code cannot tell the owner's announcement from a thief's; the person can, and must.
 */
export function trust(endorsed: Endorsed, announced: readonly string[], key: string): Endorsed {
  if (!announced.includes(key)) refuse("The device has not announced that key.");
  if (endorsed.serial === 0) refuse("No key of the device is endorsed yet: the admin's daemon endorses the first it hears by itself, and members seal to the identity key until then.");
  if (key === endorsed.key) refuse("That key is the one endorsed already.");
  return { key, serial: endorsed.serial + 1, byPerson: true };
}

/** A member is shown an endorsement the admin made: by the admin, the device, another member or anyone. It takes it only when it is newer than the one it goes by. */
export function hear(view: Endorsed, offered: Endorsed): { view: Endorsed; taken: boolean } {
  return offered.serial > view.serial ? { view: offered, taken: true } : { view, taken: false };
}

/** The key a member seals to for the device: the endorsed one, whoever is asking; the identity key while it has heard of none. */
export function sealUnder(view: Endorsed): string {
  return view.serial === 0 ? IDENTITY : view.key;
}

/** What a cns from before endorsements seals to: the identity key, always. */
export const OLDER_SEALS_UNDER = IDENTITY;

/** The device sees that the endorsed key is not its own: another device announced one with its identity, or a change waits for a person. */
export function conflict(own: string, endorsed: Endorsed): boolean {
  return own !== IDENTITY && endorsed.serial > 0 && endorsed.key !== own;
}

/**
 * The announced keys a person may trust, as the model lets them: each that differs from the
 * endorsed one, once a first is endorsed. An older one among them undoes a mistaken trust.
 */
export function trustable(endorsed: Endorsed, announced: readonly string[]): string[] {
  return endorsed.serial === 0 ? [] : announced.filter((key) => key !== endorsed.key);
}

/**
 * The keys that wait for a person, which cns secret trust shows and asks about: those heard after
 * the endorsed one (`announced` is in the order heard, the newest last), or every trustable one
 * when the endorsed key is not among them. The keys it replaced are not shown again.
 */
export function pending(endorsed: Endorsed, announced: readonly string[]): string[] {
  const at = announced.indexOf(endorsed.key);
  return trustable(endorsed, at < 0 ? announced : announced.slice(at + 1));
}
