// The runs of specs/trust.qnt, replayed against the rules in trust-rules.ts
// (docs/adr/0026-formal-rules-in-quint.md). Each step's action is applied to the code's state,
// with the choices the model made, and every variable the code has is then compared with the
// model's:
//
//   ownerKey   0 for no key, else a key's number            ->  the device's own key: IDENTITY, else "key<n>"
//   requests   a set of { key, sender }                     ->  the keys the admin heard announced; `sender`
//                                                                 is ghost: an announcement is signed with the
//                                                                 identity, whoever sent it
//   endorsed   { key, serial, byPerson, owners }             ->  the admin's newest endorsement { key, serial,
//                                                                 byPerson }; `owners` is ghost
//   view       the same                                      ->  the endorsement the member goes by
//   copies     a set of { maker, sealed, protected }          ->  what members sealed, { maker, sealed }: by a member
//                                                                 on this cns with sealUnder, by one on an older cns
//                                                                 to OLDER_SEALS_UNDER; `protected` is ghost
//
// `stolen` has no counterpart: nothing in the real system knows that a key file was copied. The
// ghost variables (gPast, gViewHigh, gMemberKnows, gUnprotected, gOpened) are left out; the
// rules that do not need them are checked on the code's own history instead (see `checks`).
// steal changes nothing the code has. A thief's announcement is an announcement like the
// owner's, as the admin hears it. thiefOpens changes nothing the code has; the copy it opens
// must be one the code's members made.
import { describe, expect, test } from "bun:test";
import { IDENTITY } from "./protect-rules.js";
import { specTraces, tagOf, type SpecStep, type SpecValue } from "./spec-trace.js";
import { announce, conflict, endorseFirst, hear, heard, NONE, OLDER_SEALS_UNDER, pending, Refused, sealUnder, trust, trustable, type Endorsed } from "./trust-rules.js";

const keyName = (key: number): string => key === 0 ? IDENTITY : `key${key}`;

/** A copy as the code has it: who sealed it, and to which key. */
interface Copy { maker: "Upgraded" | "Old"; sealed: string }

/** The code's state, as the replay holds it: the device's key, the admin's, the member's and the copies members made. */
interface CodeState { own: string; announced: string[]; endorsed: Endorsed; view: Endorsed; copies: Copy[] }
const initial = (): CodeState => ({ own: IDENTITY, announced: [], endorsed: NONE, view: NONE, copies: [] });

const endorsementOf = (value: SpecValue): Endorsed => {
  const { key, serial, byPerson } = value as { key: number; serial: number; byPerson: boolean };
  return { key: keyName(key), serial, byPerson };
};
const copyOf = (value: SpecValue): Copy => {
  const { maker, sealed } = value as { maker: SpecValue; sealed: number };
  return { maker: tagOf(maker) as Copy["maker"], sealed: keyName(sealed) };
};
const sorted = <T>(values: readonly T[]) => [...new Set(values.map((value) => JSON.stringify(value)))].sort();

/** The model's state in the code's terms, for the variables the code has. */
function modelState(state: Record<string, SpecValue>) {
  return {
    own: keyName(state.ownerKey as number),
    announced: sorted((state.requests as SpecValue[]).map((request) => keyName((request as { key: number }).key))),
    endorsed: endorsementOf(state.endorsed!),
    view: endorsementOf(state.view!),
    copies: sorted((state.copies as SpecValue[]).map(copyOf)),
  };
}

/** The code's state, shaped as modelState. */
const codeState = (state: CodeState) => ({ ...state, announced: sorted(state.announced), copies: sorted(state.copies) });

/** Add a copy, as the model's set does: each once. */
const withCopy = (copies: Copy[], copy: Copy) => copies.some((held) => held.maker === copy.maker && held.sealed === copy.sealed) ? copies : [...copies, copy];

/** Apply one step of a run to the code's state. */
function apply(state: CodeState, step: SpecStep): CodeState {
  switch (step.action) {
    case "ownerAnnounces": {
      const key = keyName(step.picks.k as number);
      return { ...state, own: announce(state.own, key), announced: heard(state.announced, key) };
    }
    case "steal": return state;
    case "thiefAnnounces": return { ...state, announced: heard(state.announced, keyName(step.picks.k as number)) };
    case "adminEndorsesFirst": return { ...state, endorsed: endorseFirst(state.endorsed, state.announced, keyName((step.picks.r as { key: number }).key)) };
    case "personTrusts": return { ...state, endorsed: trust(state.endorsed, state.announced, keyName((step.picks.r as { key: number }).key)) };
    case "memberHears": {
      const { view, taken } = hear(state.view, endorsementOf(step.picks.e!));
      // The model takes this action only when the member takes the endorsement.
      expect(taken).toBe(true);
      return { ...state, view };
    }
    case "memberSeals": return { ...state, copies: withCopy(state.copies, { maker: "Upgraded", sealed: sealUnder(state.view) }) };
    case "oldMemberSeals": return { ...state, copies: withCopy(state.copies, { maker: "Old", sealed: OLDER_SEALS_UNDER }) };
    case "thiefOpens": {
      const copy = copyOf(step.picks.c!);
      expect(state.copies.some((held) => held.maker === copy.maker && held.sealed === copy.sealed), "the thief opens a copy a member made").toBe(true);
      return state;
    }
    default: throw new Error(`The model took an action the code does not know: ${step.action}`);
  }
}

/**
 * The rules that need no ghost, checked on what the code did: the member's number never falls
 * (memberNeverGoesBack); it goes by an endorsement the admin made, or none (memberFollowsAdmin);
 * every endorsement after the first was a person's, and no two share a number (onlyFirstIsAutomatic).
 */
function checks(made: readonly Endorsed[], state: CodeState, before: CodeState) {
  return {
    memberNeverGoesBack: state.view.serial >= before.view.serial,
    memberFollowsAdmin: state.view.serial === 0 || made.some((endorsement) => JSON.stringify(endorsement) === JSON.stringify(state.view)),
    onlyFirstIsAutomatic: made.every((endorsement) => endorsement.serial === 1 || endorsement.byPerson) && new Set(made.map((endorsement) => endorsement.serial)).size === made.length,
  };
}

describe("specs/trust.qnt, replayed against trust-rules.ts", () => {
  const traces = specTraces("trust");

  test("there are runs to replay, and together they take every action", () => {
    expect(traces.length).toBeGreaterThan(0);
    const taken = new Set(traces.flatMap((trace) => trace.steps.map((step) => step.action)));
    for (const action of ["ownerAnnounces", "steal", "thiefAnnounces", "adminEndorsesFirst", "personTrusts", "memberHears", "memberSeals", "oldMemberSeals", "thiefOpens"]) {
      expect(taken.has(action), action).toBe(true);
    }
  });

  for (const trace of traces) {
    test(trace.file, () => {
      let state = initial();
      const made: Endorsed[] = [];
      for (const [index, step] of trace.steps.entries()) {
        const before = state;
        if (index > 0) state = apply(state, step);
        else expect(step.action).toBe("init");
        if (state.endorsed !== before.endorsed) made.push(state.endorsed);
        expect(codeState(state), `${trace.file}, step ${index} (${step.action})`).toEqual(modelState(step.state));
        for (const [name, holds] of Object.entries(checks(made, state, before))) expect(holds, `${name} after step ${index}`).toBe(true);
      }
    });
  }
});

// The model's scenarios, as tables of the rules: each attack is refused, and each limit holds.
describe("the scenarios of specs/trust.qnt", () => {
  const K1 = "key1";
  const THIEFS = "key2";
  const K3 = "key3";
  const first = (key: string) => endorseFirst(NONE, [key], key);

  test("protect: the first key is endorsed with nobody typing anything, and the member seals to it", () => {
    const endorsed = first(K1);
    expect(endorsed).toEqual({ key: K1, serial: 1, byPerson: false });
    const { view } = hear(NONE, endorsed);
    expect(sealUnder(view)).toBe(K1);
  });

  test("the thief announces its own key, or no key, for a protected device: the admin does not endorse it by itself", () => {
    const endorsed = first(K1);
    expect(() => endorseFirst(endorsed, [K1, THIEFS], THIEFS)).toThrow(Refused);
    expect(() => endorseFirst(endorsed, [K1, IDENTITY], IDENTITY)).toThrow(Refused);
    expect(pending(endorsed, [K1, THIEFS])).toEqual([THIEFS]);
    // Once a person trusted a key, the one it replaced is not shown again, but --key may still name it (trustable).
    const trusted = trust(endorsed, [K1, K3], K3);
    expect(pending(trusted, [K1, K3])).toEqual([]);
    expect(trustable(trusted, [K1, K3])).toEqual([K1]);
    expect(pending(trusted, [K1, K3, THIEFS])).toEqual([THIEFS]);
    // Re-announced after the endorsed one, the older key is shown again.
    expect(pending(trusted, [K3, K1])).toEqual([K1]);
  });

  test("a member seals to the endorsed key whoever is asking, and takes no older endorsement", () => {
    const trusted = trust(first(K1), [K1, K3], K3);
    const { view } = hear(hear(NONE, first(K1)).view, trusted);
    expect(sealUnder(view)).toBe(K3);
    expect(hear(view, first(THIEFS))).toEqual({ view, taken: false });
  });

  test("passphrase lost: the new key waits for a person, and the member seals to the old one until then", () => {
    const endorsed = first(K1);
    const own = announce(K1, K3);
    expect(conflict(own, endorsed)).toBe(true);
    expect(sealUnder(hear(NONE, endorsed).view)).toBe(K1);
    const trusted = trust(endorsed, [K1, K3], K3);
    expect(trusted).toEqual({ key: K3, serial: 2, byPerson: true });
    expect(conflict(own, trusted)).toBe(false);
  });

  test("identity copied before protect: the thief is endorsed first, the owner sees it, and a person's trust wins for good", () => {
    const thiefs = first(THIEFS);
    expect(conflict(announce(IDENTITY, K1), thiefs)).toBe(true);
    const owners = trust(thiefs, [THIEFS, K1], K1);
    const { view } = hear(hear(NONE, thiefs).view, owners);
    expect(hear(view, thiefs).taken).toBe(false);
  });

  test("limit: a member on an older cns, and one that has not heard yet, seal to the identity key", () => {
    expect(OLDER_SEALS_UNDER).toBe(IDENTITY);
    expect(sealUnder(NONE)).toBe(IDENTITY);
  });

  test("limit: after a theft before protect, a member that never heard the newer endorsement takes the thief's older one first", () => {
    const thiefs = first(THIEFS);
    const owners = trust(thiefs, [THIEFS, K1], K1);
    const shownFirst = hear(NONE, thiefs);
    expect([shownFirst.taken, sealUnder(shownFirst.view)]).toEqual([true, THIEFS]);
    expect(sealUnder(hear(shownFirst.view, owners).view)).toBe(K1);
  });

  test("trust refuses what is not a change, and what nobody announced", () => {
    expect(() => trust(NONE, [K1], K1)).toThrow(/endorses the first it hears by itself/);
    expect(() => trust(first(K1), [K1], K1)).toThrow(/is the one endorsed already/);
    expect(() => trust(first(K1), [K1], K3)).toThrow(/has not announced that key/);
    expect(() => announce(K1, K1)).toThrow(Refused);
    expect(heard([K1, THIEFS, K3, IDENTITY], "key4")).toEqual([THIEFS, K3, IDENTITY, "key4"]);
  });
});
