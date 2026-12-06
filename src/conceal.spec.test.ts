import assert from "node:assert/strict";
import test from "node:test";
import { beginConcealing, compilePatterns, concealFinish, concealWrite, MASK, type ConcealState } from "./conceal.js";
import { specTraces, type SpecValue } from "./spec-trace.js";

// specs/conceal.qnt against src/conceal.ts. The model's symbols 0, 1 and 2 are the bytes "0",
// "1" and "2", which the mask's text does not hold; its four values are the patterns below, and
// its MASK (-1) is MASK. After every step the test compares, model to code:
// - shown: everything the code let out so far, read back as symbols, each MASK as -1;
// - held: the code's held bytes, as symbols;
// - owed and ended: the code's fields of the same names.
// input, everything the command wrote, is kept by the test, not the code: it is compared to check
// that the test wrote what the model did. The code's other fields (the automaton's node, the long
// patterns it follows, the places of values in the held text) are what it computes the model's
// from, and have no counterpart in the model.
const SYMBOLS = ["0", "1", "2"];
const VALUES = [[0, 1], [0, 1, 1], [1, 1, 0], [1, 0, 1, 1]];
const bytes = (symbols: readonly number[]) => Buffer.from(symbols.map((symbol) => SYMBOLS[symbol]).join(""), "latin1");

/** What the code let out, as the model's symbols. */
function symbols(shown: Uint8Array): number[] {
  const text = Buffer.from(shown).toString("latin1");
  const read: number[] = [];
  for (let at = 0; at < text.length;) {
    if (text.startsWith(MASK, at)) { read.push(-1); at += MASK.length; continue; }
    const symbol = SYMBOLS.indexOf(text[at]!);
    assert.notEqual(symbol, -1, `The code let out ${JSON.stringify(text[at])}, which is no symbol of the model`);
    read.push(symbol);
    at += 1;
  }
  return read;
}

const traces = specTraces("conceal");

test("the model's runs of concealing replay against the filter, step by step, with the same state after each", () => {
  assert.ok(traces.length > 0);
  // The model's values hold every hard case in a few symbols; each depth makes the code use its automaton,
  // its long patterns' tables, or both for them.
  for (const depthLimit of [64, 1, 2, 3]) {
    const patterns = compilePatterns(VALUES.map(bytes), depthLimit);
    for (const { file, steps } of traces) {
      let state: ConcealState | undefined;
      let shown = Buffer.alloc(0);
      let input: number[] = [];
      for (const [index, step] of steps.entries()) {
        const where = `${file}, step ${index} (${step.action}), automaton depth ${depthLimit}`;
        if (step.action === "init") {
          state = beginConcealing(patterns);
          shown = Buffer.alloc(0);
          input = [];
        } else if (step.action === "write") {
          const piece = [step.picks.a, ...step.picks.b === undefined ? [] : [step.picks.b]] as number[];
          const next = concealWrite(state!, bytes(piece));
          state = next.state;
          shown = Buffer.concat([shown, next.shown]);
          input = [...input, ...piece];
        } else if (step.action === "end") {
          const next = concealFinish(state!);
          state = next.state;
          shown = Buffer.concat([shown, next.shown]);
        } else {
          // rest: the command has ended and nothing happens; the code takes no step.
          assert.equal(step.action, "rest", `${where}: an action the test does not know`);
          assert.ok(state!.ended, `${where}: rest before the end`);
        }
        const model = step.state as Record<string, SpecValue>;
        assert.deepEqual(input, model.input, `${where}: the test wrote other than the model`);
        assert.deepEqual(symbols(shown), model.shown, `${where}: shown`);
        assert.deepEqual(symbols(state!.held), model.held, `${where}: held`);
        assert.equal(state!.owed, model.owed, `${where}: owed`);
        assert.equal(state!.ended, model.ended, `${where}: ended`);
      }
    }
  }
});

// The spec's scenarios (run ...Test), on the code.
const run = (pieces: readonly number[][], end: boolean) => {
  let state = beginConcealing(compilePatterns(VALUES.map(bytes)));
  let shown = Buffer.alloc(0);
  for (const piece of pieces) {
    const next = concealWrite(state, bytes(piece));
    state = next.state;
    shown = Buffer.concat([shown, next.shown]);
  }
  if (end) {
    const next = concealFinish(state);
    state = next.state;
    shown = Buffer.concat([shown, next.shown]);
  }
  return { shown: symbols(shown), held: symbols(state.held), owed: state.owed };
};
const M = -1;

test("wholeValueTest: a value written in one piece is concealed, and the text around it is not", () => {
  assert.deepEqual(run([[2, 0], [1, 2]], true), { shown: [2, M, 2], held: [], owed: 0 });
});

test("cutValueTest: a value cut across three pieces is concealed all the same", () => {
  assert.deepEqual(run([[2, 1], [0, 1], [1], [2]], false), { shown: [2, M, 2], held: [], owed: 0 });
});

test("overlappingValuesTest: the second value begins inside the first, after the first was shown as concealed", () => {
  assert.deepEqual(run([[0, 1], [1]], false), { shown: [M], held: [1, 1], owed: 2 });
  assert.deepEqual(run([[0, 1], [1], [2]], false), { shown: [M, 2], held: [], owed: 0 });
});

test("valueInsideHeldTextTest: held back as the start of a long value, the text turns out to hold a short one", () => {
  assert.deepEqual(run([[2], [1, 0], [1]], false), { shown: [2], held: [1, 0, 1], owed: 0 });
  assert.deepEqual(run([[2], [1, 0], [1], [2]], false).shown, [2, 1, M, 2]);
});

test("endWhileHoldingTest: the command ends while text is held back; it is looked through, not shown as it is", () => {
  assert.deepEqual(run([[2, 0], [1]], true), { shown: [2, M], held: [], owed: 0 });
});

test("plainTextTest: output with no value in it passes unchanged, at once", () => {
  assert.deepEqual(run([[2, 2], [0, 0]], false), { shown: [2, 2, 0], held: [0], owed: 0 });
  assert.deepEqual(run([[2, 2], [0, 0], [2]], true).shown, [2, 2, 0, 0, 2]);
});
