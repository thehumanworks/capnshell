/**
 * The rules of a device's second key for secrets: `cns secret protect`, `unlock`, `lock` and
 * `unprotect` (specs/protect.qnt, docs/adr/0031-a-second-key-for-secrets.md).
 *
 * Each function is one action of the model: it takes the device's state and returns the state
 * after the action, or throws a Refused whose message tells the person what to do. Nothing here
 * reads a file or holds a key. The commands and the daemon (secrets-at-rest.ts) build the state
 * from the disk and the daemon's memory, ask these functions, and then do the file and key work
 * the answer calls for; src/protect.spec.test.ts replays the model's runs through them.
 *
 * The state, as the model has it:
 *
 *   phase       plain, protecting, protected or unprotecting: the key file's phase, none for plain
 *   secretsKey  the secrets key, named by its public half; undefined when the device has none
 *   wrapped     the secrets keys whose private half is on disk under the passphrase, or with
 *               whoever set CNS_SECRETS_KEY: the key file's, at most one
 *   unlocked    the daemon holds the private half; since `unlockedAt`, for at most `limit`
 *   clock       now, in milliseconds (the model's ticks in the replay)
 *   kept        per secret, the version stored and the key its version key is sealed to
 *   inbox       copies that arrived sealed to the secrets key while locked, not yet checked
 *   opened      the secrets whose value the daemon opened since it unlocked
 */

/** A copy sealed to this device's identity key. A secrets key is named by its public half. */
export const IDENTITY = "identity";

export type Phase = "plain" | "protecting" | "protected" | "unprotecting";

/** What is kept of one secret: its version, and the key its version key is sealed to. */
export interface Kept { version: number; sealed: string }

/**
 * A copy another device sent, as the rules see it: which secret and version, the key it says it
 * is sealed to, and `copy`, which tells two different copies of one version apart (a digest of it).
 */
export interface Arrival { secret: string; version: number; sealed: string; copy: string }

export interface ProtectState {
  phase: Phase;
  secretsKey: string | undefined;
  wrapped: readonly string[];
  unlocked: boolean;
  unlockedAt: number;
  /** How long this unlock lasts, in the clock's units; Infinity for a key from CNS_SECRETS_KEY. */
  limit: number;
  clock: number;
  kept: ReadonlyMap<string, Kept>;
  inbox: readonly Arrival[];
  opened: ReadonlySet<string>;
}

/** What `arrive` does with a copy: keep it, let it wait for the next unlock, or drop it. */
export type Decision = "keep" | "wait" | "drop";

/** Copies that may wait at once; past this, one that arrives is dropped and comes again later. */
export const MAX_WAITING = 512;

/** What the person reads when a read is refused while locked. */
export const LOCKED = "secrets are locked. Run: cns secret unlock";

/** An action that may not happen in this state; its message says what to run instead. */
export class Refused extends Error {}

/** A device that has never been protected, at `clock`. */
export function plainState(clock = 0): ProtectState {
  return { phase: "plain", secretsKey: undefined, wrapped: [], unlocked: false, unlockedAt: 0, limit: 0, clock, kept: new Map(), inbox: [], opened: new Set() };
}

const NOTHING: Kept = { version: 0, sealed: IDENTITY };
const keptOf = (state: ProtectState, secret: string): Kept => state.kept.get(secret) ?? NOTHING;
const sameArrival = (a: Arrival, b: Arrival) => a.secret === b.secret && a.version === b.version && a.sealed === b.sealed && a.copy === b.copy;
const withKept = (state: ProtectState, secret: string, kept: Kept): ReadonlyMap<string, Kept> => new Map([...state.kept, [secret, kept]]);
const refuse = (message: string): never => { throw new Refused(message); };

/** The key new copies are stored under: the secrets key from the moment `protect` begins until `unprotect` does. */
export function storeUnder(state: ProtectState): string {
  return (state.phase === "protecting" || state.phase === "protected") && state.secretsKey !== undefined ? state.secretsKey : IDENTITY;
}

/** Whether the device can open what is sealed to `key` right now. */
export function canOpen(state: ProtectState, key: string): boolean {
  return key === IDENTITY || (key === state.secretsKey && state.secretsKey !== undefined && state.unlocked);
}

/** Whether `protect` has begun: from then on, nothing is read while locked. */
export const isProtected = (state: ProtectState): boolean => state.phase !== "plain";

/** Whether the unlock has lasted its time: the daemon locks before the clock passes it. */
export const isDue = (state: ProtectState, now: number): boolean => state.unlocked && now - state.unlockedAt >= state.limit;

/**
 * Another device sends a copy of a secret, newer than the one kept. One that can be checked now
 * is checked (`opens`: its sealed key opens the value) and kept under the key copies are stored
 * under, or dropped. One sealed to this device's secrets key while locked waits for the next
 * unlock; it never replaces a copy that can be read. Anything else can never be opened here.
 */
export function arrive(state: ProtectState, arrival: Arrival, opens: () => boolean): { state: ProtectState; decision: Decision } {
  if (arrival.version <= keptOf(state, arrival.secret).version) return { state, decision: "drop" };
  if (canOpen(state, arrival.sealed)) {
    if (!opens()) return { state, decision: "drop" };
    return { state: { ...state, kept: withKept(state, arrival.secret, { version: arrival.version, sealed: storeUnder(state) }) }, decision: "keep" };
  }
  if (arrival.sealed !== state.secretsKey || state.secretsKey === undefined) return { state, decision: "drop" };
  if (state.inbox.some((waiting) => sameArrival(waiting, arrival))) return { state, decision: "wait" };
  if (state.inbox.length >= MAX_WAITING) return { state, decision: "drop" };
  return { state: { ...state, inbox: [...state.inbox, arrival] }, decision: "wait" };
}

/** Unlocked: a waiting copy is checked, then kept if it opens and is still newer, else dropped. Returns whether it was kept. */
export function promote(state: ProtectState, arrival: Arrival, opens: () => boolean): { state: ProtectState; kept: boolean } {
  if (!state.inbox.some((waiting) => sameArrival(waiting, arrival))) refuse("That copy is not waiting.");
  if (!canOpen(state, arrival.sealed)) refuse(LOCKED);
  const inbox = state.inbox.filter((waiting) => !sameArrival(waiting, arrival));
  const wanted = arrival.version > keptOf(state, arrival.secret).version && opens();
  return wanted
    ? { state: { ...state, inbox, kept: withKept(state, arrival.secret, { version: arrival.version, sealed: storeUnder(state) }) }, kept: true }
    : { state: { ...state, inbox }, kept: false };
}

/** A value is opened (`cns secret get`, `run`, a remote command's --secret, a paired device's program). */
export function read(state: ProtectState, secret: string): ProtectState {
  const kept = keptOf(state, secret);
  if (kept.version === 0) refuse("This device holds no such secret.");
  if (isProtected(state) && !state.unlocked) refuse(LOCKED);
  if (!canOpen(state, kept.sealed)) refuse(LOCKED);
  return { ...state, opened: new Set([...state.opened, secret]) };
}

/** `cns secret protect`, first step: the key pair is made and its wrapped private half is on disk before anything else. */
export function protectStart(state: ProtectState, key: string, limit: number): ProtectState {
  if (state.phase === "protected") refuse("Secrets on this device are already protected. cns secret status says whether they are unlocked; cns secret protect --reset makes a new key when the passphrase is lost.");
  if (state.phase === "protecting") refuse("cns secret protect was stopped before it finished. Run it again: it goes on from where it stopped.");
  if (state.phase === "unprotecting") refuse("cns secret unprotect was stopped before it finished. Run cns secret unprotect again first.");
  if (key === IDENTITY) refuse("A secrets key is not the identity key.");
  return { ...state, phase: "protecting", secretsKey: key, wrapped: [key], unlocked: true, unlockedAt: state.clock, limit };
}

/** One copy is sealed again, to the secrets key. It needs the public half only. */
export function reseal(state: ProtectState, secret: string): ProtectState {
  const kept = keptOf(state, secret);
  if (state.phase !== "protecting" || state.secretsKey === undefined || !state.wrapped.includes(state.secretsKey)) refuse("Copies are sealed to the secrets key only while cns secret protect runs.");
  if (kept.version === 0 || kept.sealed !== IDENTITY) refuse("That copy is not sealed to the identity key.");
  return { ...state, kept: withKept(state, secret, { version: kept.version, sealed: state.secretsKey! }) };
}

/** Last step of `protect`: once every copy is sealed to the secrets key. */
export function protectFinish(state: ProtectState): ProtectState {
  if (state.phase !== "protecting") refuse("cns secret protect is not under way.");
  if ([...state.kept.values()].some((kept) => kept.version > 0 && kept.sealed !== state.secretsKey)) refuse("A copy is not sealed to the secrets key yet.");
  return { ...state, phase: "protected" };
}

/** `cns secret unlock`: the right passphrase, or CNS_SECRETS_KEY, opens the private half, for `limit`. */
export function unlock(state: ProtectState, limit: number): ProtectState {
  if (!isProtected(state)) refuse("Secrets on this device are not protected, so there is nothing to unlock. cns secret protect adds a second key.");
  if (state.unlocked) refuse("Secrets on this device are unlocked already. cns secret lock locks them.");
  if (state.secretsKey === undefined || !state.wrapped.includes(state.secretsKey)) refuse("This device has no secrets key to unlock.");
  return { ...state, unlocked: true, unlockedAt: state.clock, limit };
}

/** `cns secret lock`, the timer, the daemon stopping or crashing: memory is wiped. */
export function lock(state: ProtectState): ProtectState {
  if (!state.unlocked) refuse("Secrets on this device are locked already.");
  return { ...state, unlocked: false, opened: new Set() };
}

/** Time passes, to `now`. While unlocked it cannot pass the limit: the timer locks first. */
export function tick(state: ProtectState, now: number): ProtectState {
  if (now < state.clock) refuse("The clock does not go back.");
  if (state.unlocked && now - state.unlockedAt > state.limit) refuse("The unlock has run out: lock first.");
  return { ...state, clock: now };
}

/** `cns secret unprotect`, first step. It needs the device unlocked. */
export function unprotectStart(state: ProtectState): ProtectState {
  if (state.phase === "protecting") refuse("cns secret protect was stopped before it finished. Run it again, then cns secret unprotect.");
  if (state.phase !== "protected") refuse("Secrets on this device are not protected.");
  if (!state.unlocked) refuse(LOCKED);
  return { ...state, phase: "unprotecting" };
}

/** One copy is opened and sealed to the identity again. */
export function unseal(state: ProtectState, secret: string): ProtectState {
  const kept = keptOf(state, secret);
  if (state.phase !== "unprotecting") refuse("Copies are sealed to the identity again only while cns secret unprotect runs.");
  if (!state.unlocked) refuse(LOCKED);
  if (kept.version === 0 || kept.sealed !== state.secretsKey) refuse("That copy is not sealed to the secrets key.");
  return { ...state, kept: withKept(state, secret, { version: kept.version, sealed: IDENTITY }) };
}

/** Last step of `unprotect`: the secrets key is deleted, once nothing needs it. */
export function unprotectFinish(state: ProtectState): ProtectState {
  if (state.phase !== "unprotecting") refuse("cns secret unprotect is not under way.");
  if (!state.unlocked) refuse(LOCKED);
  if ([...state.kept.values()].some((kept) => kept.version > 0 && kept.sealed !== IDENTITY)) refuse("A copy is still sealed to the secrets key.");
  if (state.inbox.length) refuse("Copies still wait to be checked.");
  return { ...state, phase: "plain", secretsKey: undefined, wrapped: [], unlocked: false };
}

/** `cns secret protect --reset`: the passphrase is lost. A new key; what was sealed to the old one is dropped. */
export function reset(state: ProtectState, key: string, limit: number): ProtectState {
  if (!isProtected(state)) refuse("Secrets on this device are not protected: cns secret protect, without --reset, protects them.");
  if (state.unlocked) refuse("Secrets on this device are unlocked, so the passphrase is not lost and nothing need be dropped. To keep them under a new key: cns secret unprotect, then cns secret protect. To drop them anyway, cns secret lock first.");
  if (key === IDENTITY || key === state.secretsKey) refuse("A new secrets key is needed.");
  const kept = new Map([...state.kept].filter(([, copy]) => copy.sealed === IDENTITY));
  return { ...state, phase: "protecting", secretsKey: key, wrapped: [key], kept, inbox: [], unlocked: true, unlockedAt: state.clock, limit };
}

/** The model's rules, as checks of one state, for the tests: each name is the rule's in specs/protect.qnt. */
export const rules = {
  atRest: (state: ProtectState) => state.phase !== "protected"
    || ([...state.kept.values()].every((kept) => kept.version === 0 || kept.sealed === state.secretsKey) && state.inbox.every((waiting) => waiting.sealed === state.secretsKey)),
  nothingLost: (state: ProtectState) => [...state.kept.values()].every((kept) => kept.version === 0 || kept.sealed === IDENTITY || state.wrapped.includes(kept.sealed))
    && state.inbox.every((waiting) => state.wrapped.includes(waiting.sealed)),
  lockedHoldsNothing: (state: ProtectState) => !(isProtected(state) && !state.unlocked) || state.opened.size === 0,
  autoLock: (state: ProtectState) => !state.unlocked || state.clock - state.unlockedAt <= state.limit,
  oneKey: (state: ProtectState) => state.phase === "plain"
    ? state.secretsKey === undefined && state.wrapped.length === 0
    : state.secretsKey !== undefined && state.wrapped.length === 1 && state.wrapped[0] === state.secretsKey,
};
