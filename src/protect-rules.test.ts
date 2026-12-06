import assert from "node:assert/strict";
import test from "node:test";
import {
  arrive, IDENTITY, isDue, lock, LOCKED, MAX_WAITING, plainState, promote, protectFinish, protectStart, read, Refused, reseal, reset, rules, storeUnder, tick, unlock,
  unprotectFinish, unprotectStart, unseal, type Arrival, type ProtectState,
} from "./protect-rules.js";

const HOUR = 3_600_000;
const kept = (entries: Record<string, [number, string]>) => new Map(Object.entries(entries).map(([secret, [version, sealed]]) => [secret, { version, sealed }]));
const arrival = (secret: string, version: number, sealed: string, copy = "a"): Arrival => ({ secret, version, sealed, copy });
const good = () => true;
const bad = () => false;
/** Every rule holds in `state`. */
const holds = (state: ProtectState) => {
  for (const [name, rule] of Object.entries(rules)) assert.ok(rule(state), `${name} holds`);
  return state;
};

/** A device with two secrets, protected under `key1` and locked. */
function protectedState(): ProtectState {
  let state: ProtectState = { ...plainState(0), kept: kept({ a: [1, IDENTITY], b: [2, IDENTITY] }) };
  state = protectStart(state, "key1", HOUR);
  state = reseal(reseal(state, "a"), "b");
  return holds(lock(protectFinish(state)));
}

test("protect writes the key first, seals each copy again and finishes only when none is left", () => {
  let state: ProtectState = { ...plainState(0), kept: kept({ a: [1, IDENTITY], b: [2, IDENTITY] }) };
  assert.equal(storeUnder(state), IDENTITY);
  state = holds(protectStart(state, "key1", HOUR));
  assert.deepEqual([state.phase, state.secretsKey, state.wrapped, state.unlocked], ["protecting", "key1", ["key1"], true]);
  assert.equal(storeUnder(state), "key1", "new copies go to the secrets key from the start");
  assert.throws(() => protectFinish(state), /not sealed to the secrets key yet/);
  state = holds(reseal(state, "a"));
  assert.throws(() => reseal(state, "a"), /not sealed to the identity key/);
  assert.throws(() => protectStart(state, "key2", HOUR), /stopped before it finished\. Run it again/);
  state = holds(protectFinish(reseal(state, "b")));
  assert.equal(state.phase, "protected");
  assert.throws(() => protectStart(state, "key2", HOUR), /already protected/);
  assert.throws(() => protectStart(plainState(), IDENTITY, HOUR), /not the identity key/);
});

test("once protect has begun, a read needs the device unlocked, and locking forgets what was read", () => {
  let state = protectedState();
  assert.throws(() => read(state, "a"), (error: Error) => error instanceof Refused && error.message === LOCKED);
  assert.throws(() => read(state, "c"), /holds no such secret/);
  state = holds(unlock(state, HOUR));
  assert.throws(() => unlock(state, HOUR), /unlocked already/);
  state = holds(read(state, "a"));
  assert.deepEqual([...state.opened], ["a"]);
  state = holds(lock(state));
  assert.equal(state.opened.size, 0);
  assert.throws(() => lock(state), /locked already/);
  // Not protected: read as before, with the identity.
  assert.deepEqual([...read({ ...plainState(), kept: kept({ a: [1, IDENTITY] }) }, "a").opened], ["a"]);
  assert.throws(() => unlock(plainState(), HOUR), /not protected, so there is nothing to unlock/);
});

test("the unlock ends on time: the clock cannot pass it while unlocked", () => {
  let state = holds(unlock({ ...protectedState(), clock: 10 }, 5));
  assert.equal(isDue(state, 14), false);
  assert.equal(isDue(state, 15), true);
  state = holds(tick(state, 15));
  assert.throws(() => tick(state, 16), /run out: lock first/);
  assert.throws(() => tick(state, 9), /does not go back/);
  state = holds(tick(lock(state), 100));
  assert.equal(state.clock, 100);
  // From CNS_SECRETS_KEY: while the daemon runs.
  assert.equal(isDue(unlock(protectedState(), Infinity), Number.MAX_SAFE_INTEGER), false);
});

test("what arrives: checked and kept under the secrets key when it can be, else it waits, and never replaces what can be read", () => {
  let state = protectedState();
  // Sealed to the identity: checked now, kept sealed to the secrets key, though locked.
  let result = arrive(state, arrival("a", 2, IDENTITY), good);
  assert.equal(result.decision, "keep");
  assert.deepEqual(result.state.kept.get("a"), { version: 2, sealed: "key1" });
  assert.equal(arrive(state, arrival("a", 2, IDENTITY), bad).decision, "drop");
  assert.equal(arrive(state, arrival("a", 1, IDENTITY), good).decision, "drop", "not newer");
  // Sealed to the secrets key while locked: it waits, once.
  result = arrive(state, arrival("a", 3, "key1", "bad"), () => assert.fail("not checked while locked"));
  assert.equal(result.decision, "wait");
  state = holds(result.state);
  assert.equal(arrive(state, arrival("a", 3, "key1", "bad"), good).state.inbox.length, 1);
  state = holds(arrive(state, arrival("a", 3, "key1", "good"), good).state);
  assert.equal(state.inbox.length, 2);
  assert.deepEqual(state.kept.get("a"), { version: 1, sealed: "key1" }, "what waits replaces nothing");
  // A key it never had, or an old one: dropped.
  assert.equal(arrive(state, arrival("a", 4, "key9"), good).decision, "drop");
  // Unlocked: the bad one goes, the good one is kept.
  assert.throws(() => promote(state, state.inbox[0]!, good), (error: Error) => error.message === LOCKED);
  state = unlock(state, HOUR);
  let promoted = promote(state, arrival("a", 3, "key1", "bad"), bad);
  assert.equal(promoted.kept, false);
  promoted = promote(promoted.state, arrival("a", 3, "key1", "good"), good);
  assert.equal(promoted.kept, true);
  state = holds(promoted.state);
  assert.deepEqual([state.inbox, state.kept.get("a")], [[], { version: 3, sealed: "key1" }]);
  assert.throws(() => promote(state, arrival("a", 3, "key1", "good"), good), /not waiting/);
  // Unlocked, one sealed to the secrets key is checked at once.
  assert.equal(arrive(state, arrival("b", 3, "key1"), good).decision, "keep");
});

test("the inbox holds at most MAX_WAITING copies; the next is dropped and comes again later", () => {
  let state = protectedState();
  for (let n = 0; n < MAX_WAITING; n++) state = arrive(state, arrival("a", 2, "key1", String(n)), good).state;
  assert.equal(state.inbox.length, MAX_WAITING);
  assert.equal(arrive(state, arrival("a", 2, "key1", "more"), good).decision, "drop");
  assert.equal(arrive(state, arrival("a", 2, "key1", "0"), good).decision, "wait", "one already waiting still waits");
});

test("unprotect needs the device unlocked, checks what waits first and deletes the key last", () => {
  let state = arrive(protectedState(), arrival("b", 3, "key1"), good).state;
  assert.throws(() => unprotectStart(state), (error: Error) => error.message === LOCKED);
  state = holds(unprotectStart(unlock(state, HOUR)));
  assert.equal(storeUnder(state), IDENTITY, "new copies go to the identity again");
  state = holds(unseal(state, "a"));
  assert.throws(() => unprotectFinish(state), /still sealed to the secrets key/);
  state = holds(unseal(state, "b"));
  assert.throws(() => unprotectFinish(state), /still wait to be checked/);
  state = holds(promote(state, state.inbox[0]!, good).state);
  assert.deepEqual(state.kept.get("b"), { version: 3, sealed: IDENTITY });
  // Locked halfway, it goes on after the next unlock.
  assert.throws(() => unprotectFinish(lock(state)), (error: Error) => error.message === LOCKED);
  state = holds(unprotectFinish(state));
  assert.deepEqual([state.phase, state.secretsKey, state.wrapped, state.unlocked], ["plain", undefined, [], false]);
  assert.throws(() => unprotectStart(state), /not protected/);
});

test("reset, for a lost passphrase: a new key, and only what is sealed to the identity stays", () => {
  let state: ProtectState = { ...protectedState(), kept: kept({ a: [1, "key1"], b: [2, IDENTITY] }) };
  state = arrive(state, arrival("a", 2, "key1"), good).state;
  assert.throws(() => reset(unlock(state, HOUR), "key2", HOUR), /unlocked, so the passphrase is not lost/);
  assert.throws(() => reset(plainState(), "key2", HOUR), /not protected/);
  assert.throws(() => reset(state, "key1", HOUR), /new secrets key is needed/);
  state = holds(reset(state, "key2", HOUR));
  assert.deepEqual([state.phase, state.secretsKey, state.wrapped, state.inbox], ["protecting", "key2", ["key2"], []]);
  assert.deepEqual([...state.kept.keys()], ["b"]);
  state = holds(protectFinish(reseal(state, "b")));
  assert.deepEqual(state.kept.get("b"), { version: 2, sealed: "key2" });
});
