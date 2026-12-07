// The runs of specs/protect.qnt, replayed against the rules in protect-rules.ts
// (docs/adr/0026-formal-rules-in-quint.md). Each step's action is applied to the code's state,
// with the choices the model made, and every variable the code has is then compared with the
// model's:
//
//   phase       Plain, Protecting, Protected, Unprotecting  ->  "plain" ... "unprotecting"
//   secretsKey  0 for none, else a key's number             ->  undefined, else "key<n>"
//   wrapped     a set of key numbers                         ->  the same keys, by name
//   unlocked, unlockedAt, clock                              ->  the same, the clock in ticks
//   kept        secret -> { version, sealed }, with sealed   ->  the same; a secret the code keeps nothing
//               0 for the identity key                           of is { version 0, sealed identity }
//   inbox       a set of { secret, version, sealed, good }   ->  the same set of arrivals; `good` is the
//                                                                 code's `copy`, which tells two copies apart
//   cache       the secrets whose value the daemon holds      ->  opened
//
// The ghost variables (gMade, gHeldAtProtect, gReset, gReadLocked, gKeptBad) are left out. The
// key that protectStart and reset make is an input to the code, as a new key pair is: it is
// taken from the model's state after the step. The model's TIMEOUT, 2 ticks, is the limit of
// each unlock.
import { describe, expect, test } from "bun:test";
import { arrive, IDENTITY, lock, plainState, promote, protectFinish, protectStart, read, reseal, reset, rules, tick, unlock, unprotectFinish, unprotectStart, unseal, type Arrival, type ProtectState } from "./protect-rules.js";
import { specTraces, tagOf, type SpecStep, type SpecValue } from "./spec-trace.js";

const TIMEOUT = 2;
const SECRETS = [0, 1];

const keyName = (key: number): string => key === 0 ? IDENTITY : `key${key}`;
/** A model's arrival as the code sees it, and whether its key opens the value, which the code learns only by trying. */
const arrivalOf = (value: SpecValue): { arrival: Arrival; good: boolean } => {
  const { secret, version, sealed, good } = value as { secret: number; version: number; sealed: number; good: boolean };
  return { arrival: { secret: String(secret), version, sealed: keyName(sealed), copy: String(good) }, good };
};
const sorted = <T>(values: T[]) => values.map((value) => JSON.stringify(value)).sort();

/** The model's state in the code's terms, for the variables the code has. */
function modelState(state: Record<string, SpecValue>) {
  const kept = state.kept as Map<number, { version: number; sealed: number }>;
  return {
    phase: tagOf(state.phase).toLowerCase(),
    secretsKey: state.secretsKey === 0 ? undefined : keyName(state.secretsKey as number),
    wrapped: sorted((state.wrapped as number[]).map(keyName)),
    unlocked: state.unlocked as boolean,
    unlockedAt: state.unlockedAt as number,
    clock: state.clock as number,
    kept: SECRETS.map((secret) => ({ secret: String(secret), version: kept.get(secret)!.version, sealed: keyName(kept.get(secret)!.sealed) })),
    inbox: sorted((state.inbox as SpecValue[]).map((value) => arrivalOf(value).arrival)),
    opened: sorted((state.cache as number[]).map(String)),
  };
}

/** The code's state, shaped as modelState. */
function codeState(state: ProtectState) {
  return {
    phase: state.phase as string,
    secretsKey: state.secretsKey,
    wrapped: sorted([...state.wrapped]),
    unlocked: state.unlocked,
    unlockedAt: state.unlockedAt,
    clock: state.clock,
    kept: SECRETS.map((secret) => ({ secret: String(secret), ...state.kept.get(String(secret)) ?? { version: 0, sealed: IDENTITY } })),
    inbox: sorted([...state.inbox]),
    opened: sorted([...state.opened]),
  };
}

/** Apply one step of a run to the code's state. */
function apply(state: ProtectState, step: SpecStep): ProtectState {
  const secret = () => String(step.picks.s as number);
  const madeKey = () => keyName(step.state.secretsKey as number);
  switch (step.action) {
    case "arrive": {
      const { arrival, good } = arrivalOf({ secret: step.picks.s!, version: step.picks.v!, sealed: step.picks.k!, good: step.picks.g! });
      return arrive(state, arrival, () => good).state;
    }
    case "promote": {
      const { arrival, good } = arrivalOf(step.picks.a!);
      return promote(state, arrival, () => good).state;
    }
    case "read": return read(state, secret());
    case "protectStart": return protectStart(state, madeKey(), TIMEOUT);
    case "reseal": return reseal(state, secret());
    case "protectFinish": return protectFinish(state);
    case "unlock": return unlock(state, TIMEOUT);
    case "lock": return lock(state);
    case "tick": return tick(state, state.clock + 1);
    case "unprotectStart": return unprotectStart(state);
    case "unseal": return unseal(state, secret());
    case "unprotectFinish": return unprotectFinish(state);
    case "reset": return reset(state, madeKey(), TIMEOUT);
    default: throw new Error(`The model took an action the code does not know: ${step.action}`);
  }
}

describe("specs/protect.qnt, replayed against protect-rules.ts", () => {
  const traces = specTraces("protect");

  test("there are runs to replay, and together they take every action", () => {
    expect(traces.length).toBeGreaterThan(0);
    const taken = new Set(traces.flatMap((trace) => trace.steps.map((step) => step.action)));
    for (const action of ["arrive", "promote", "read", "protectStart", "reseal", "protectFinish", "unlock", "lock", "tick", "unprotectStart", "unseal", "unprotectFinish", "reset"]) {
      expect(taken.has(action), action).toBe(true);
    }
  });

  for (const trace of traces) {
    test(trace.file, () => {
      let state = plainState(0);
      for (const [index, step] of trace.steps.entries()) {
        if (index > 0) state = apply(state, step);
        else expect(step.action).toBe("init");
        expect(codeState(state), `${trace.file}, step ${index} (${step.action})`).toEqual(modelState(step.state));
        for (const [name, holds] of Object.entries(rules)) expect(holds(state), `${name} after step ${index}`).toBe(true);
      }
    });
  }
});
