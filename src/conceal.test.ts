import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  beginConcealing, compilePatterns, concealAll, Concealer, concealFinish, concealWrite, MASK, patternsFor, valueForms,
  type ConcealState, type Patterns,
} from "./conceal.js";

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const latin1 = (value: string) => Buffer.from(value, "latin1");

/** Pass `pieces` through one filter and end it: everything shown, and the most it held at once. */
function through(patterns: Patterns, pieces: readonly Uint8Array[]): { shown: string; mostHeld: number } {
  const concealer = new Concealer(patterns);
  let shown = "";
  let mostHeld = 0;
  for (const piece of pieces) {
    shown += text(concealer.write(piece));
    mostHeld = Math.max(mostHeld, concealer.holding);
  }
  return { shown: shown + text(concealer.end()), mostHeld };
}

/** `data` cut into pieces of the sizes `sizes` gives in turn. */
function cut(data: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const pieces: Uint8Array[] = [];
  for (let at = 0, turn = 0; at < data.length; turn++) {
    const size = Math.max(1, sizes[turn % sizes.length]!);
    pieces.push(data.subarray(at, at + size));
    at += size;
  }
  return pieces;
}

// The model's definitions, said over any values and symbols (specs/conceal.qnt), to hold the code to
// it on more runs than the committed traces. A mask is -1.
const isAt = (t: readonly number[], i: number, s: readonly number[]) => i + s.length <= t.length && s.every((symbol, k) => t[i + k] === symbol);
const couldBecome = (values: readonly number[][], t: readonly number[], i: number) => {
  const rest = t.length - i;
  return rest > 0 && values.some((s) => rest < s.length && isAt(s, 0, t.slice(i)));
};
const inValue = (values: readonly number[][], t: readonly number[], p: number) =>
  values.some((s) => t.some((_, i) => isAt(t, i, s) && i <= p && p < i + s.length));
const valueEnd = (values: readonly number[][], t: readonly number[], i: number) =>
  values.reduce((far, s) => isAt(t, i, s) ? Math.max(far, i + s.length) : far, 0);
const emit = (out: number[], symbol: number, conceal: boolean) =>
  !conceal ? [...out, symbol] : out.length > 0 && out[out.length - 1] === -1 ? out : [...out, -1];
const firstOpen = (values: readonly number[][], t: readonly number[]) => {
  for (let i = 0; i < t.length; i++) if (couldBecome(values, t, i)) return i;
  return t.length;
};
interface Model { shown: number[]; held: number[]; owed: number; ended: boolean }
function filtered(values: readonly number[][], model: Model, piece: readonly number[], last: boolean): Model {
  const t = [...model.held, ...piece];
  const upto = last ? t.length : firstOpen(values, t);
  let far = model.owed;
  let shown = model.shown;
  for (let i = 0; i < upto; i++) {
    far = Math.max(far, valueEnd(values, t, i));
    shown = emit(shown, t[i]!, i < model.owed || inValue(values, t, i));
  }
  return { shown, held: t.slice(upto), owed: Math.max(0, far - upto), ended: last };
}

/** The code's state as the model's: symbols are bytes "a" and up, a mask is -1. */
function asModel(state: ConcealState, shown: string): Model {
  const symbols: number[] = [];
  for (let at = 0; at < shown.length;) {
    if (shown.startsWith(MASK, at)) { symbols.push(-1); at += MASK.length; } else { symbols.push(shown.charCodeAt(at) - 97); at++; }
  }
  return { shown: symbols, held: [...state.held].map((byte) => byte - 97), owed: state.owed, ended: state.ended };
}
const word = (symbols: readonly number[]) => latin1(symbols.map((symbol) => String.fromCharCode(97 + symbol)).join(""));

/**
 * Every way to write up to `most` symbols, in pieces of one or two, compared with the model after
 * each piece and after an end at each point.
 */
function everyRun(values: number[][], alphabet: number, most: number, depthLimit: number): number {
  const patterns = compilePatterns(values.map(word), depthLimit);
  let checked = 0;
  const visit = (state: ConcealState, shown: string, model: Model, written: number) => {
    const ended = concealFinish(state);
    assert.deepEqual(asModel(ended.state, shown + text(ended.shown)), filtered(values, model, [], true), `end after ${JSON.stringify(model)}`);
    checked++;
    for (let size = 1; size <= 2 && written + size <= most; size++) {
      for (let pick = 0; pick < alphabet ** size; pick++) {
        const piece = size === 1 ? [pick] : [Math.floor(pick / alphabet), pick % alphabet];
        const next = concealWrite(state, word(piece));
        const expected = filtered(values, model, piece, false);
        const now = asModel(next.state, shown + text(next.shown));
        assert.deepEqual(now, expected, `writing ${JSON.stringify(piece)} after ${JSON.stringify(model)}, with ${JSON.stringify(values)}`);
        checked++;
        visit(next.state, shown + text(next.shown), expected, written + size);
      }
    }
  };
  visit(beginConcealing(patterns), "", { shown: [], held: [], owed: 0, ended: false }, 0);
  return checked;
}

test("the filter keeps the model's state after every piece of every run the model can make, and of more", () => {
  // The model's own values and bounds, with the code's automaton at its depth and cut short, so that its long patterns' tables are used.
  const model = [[0, 1], [0, 1, 1], [1, 1, 0], [1, 0, 1, 1]];
  for (const depth of [64, 1, 2, 3]) assert.ok(everyRun(model, 3, 7, depth) > 100_000);
  // Values with repeats in them, and one inside another, whose tables fall back far.
  assert.ok(everyRun([[0, 0, 0], [0, 1, 0, 0, 1], [1, 0, 1]], 2, 9, 2) > 10_000);
  assert.ok(everyRun([[0, 0, 0, 0], [0, 0]], 2, 9, 1) > 10_000);
});

test("random values, output and cuts end with exactly the model's output, holding little", () => {
  let seed = 7;
  const random = (below: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % below; };
  for (let round = 0; round < 400; round++) {
    const alphabet = 2 + random(3);
    const values = Array.from({ length: 1 + random(4) }, () => Array.from({ length: 1 + random(7) }, () => random(alphabet)));
    const input = Array.from({ length: random(60) }, () => random(alphabet));
    const sizes = Array.from({ length: 1 + random(4) }, () => 1 + random(6));
    const patterns = compilePatterns(values.map(word), 1 + random(5));
    const { shown, mostHeld } = through(patterns, cut(word(input), sizes));
    const expected = filtered(values, { shown: [], held: input, owed: 0, ended: false }, [], true);
    assert.deepEqual(asModel(beginConcealing(patterns), shown).shown, expected.shown, `values ${JSON.stringify(values)}, input ${JSON.stringify(input)}, sizes ${sizes}`);
    assert.ok(mostHeld < patterns.longest, "it holds less than the longest value");
  }
});

const TOKEN = "ghp_4f9Xw2kQ7pL0zR8sT1uV3yB6nM5cD9eA";

test("a value printed whole, cut across any boundary, or one byte at a time is concealed, and nothing else changes", () => {
  const { patterns } = patternsFor([TOKEN]);
  const output = latin1(`npm verb authorization: Bearer ${TOKEN}\nline two ${TOKEN}${TOKEN} end\n`);
  const expected = "npm verb authorization: Bearer <concealed by cns>\nline two <concealed by cns> end\n";
  assert.equal(through(patterns, [output]).shown, expected);
  for (let size = 1; size <= TOKEN.length + 2; size++) assert.equal(through(patterns, cut(output, [size])).shown, expected, `pieces of ${size}`);
  for (let at = 0; at <= output.length; at++) assert.equal(through(patterns, [output.subarray(0, at), output.subarray(at)]).shown, expected, `cut at ${at}`);
  assert.equal(text(concealAll(patterns, output)), expected);
});

test("a value's URL-encoded and base64 forms are concealed too", () => {
  const value = "k?>~z";
  const { patterns } = patternsFor([value]);
  const raw = Buffer.from(value);
  const forms = [value, encodeURIComponent(value), raw.toString("base64"), raw.toString("base64").replace(/=+$/, ""), raw.toString("base64url"), `${raw.toString("base64url")}=`];
  assert.equal(new Set(forms).size, 6, "the value has six different forms");
  for (const form of forms) {
    const output = Buffer.from(`token=${form};`);
    assert.equal(Buffer.from(concealAll(patterns, output)).toString(), "token=<concealed by cns>;", form);
  }
  assert.deepEqual(valueForms(value).map((form) => Buffer.from(form).toString()).sort(), forms.sort());
  // A value of letters and digits is its own URL form, and a length that is a multiple of 3 needs no padding.
  assert.deepEqual(valueForms("abcdef").map(text), ["abcdef", "YWJjZGVm"]);
  assert.deepEqual(valueForms("abcd").map(text), ["abcd", "YWJjZA==", "YWJjZA"]);
});

test("a value shorter than 4 bytes is not concealed, and says which", () => {
  assert.deepEqual(valueForms("abc"), []);
  // Bytes count, not characters: "é1" is 3 bytes, "é12" 4.
  const { patterns, short } = patternsFor(["abc", TOKEN, "", "é1", "é12"]);
  assert.deepEqual(short, [0, 2, 3]);
  assert.equal(text(concealAll(patterns, latin1("abc"))), "abc");
  assert.equal(through(compilePatterns([]), [latin1("anything")]).shown, "anything");
});

test("output with no value in it comes out unchanged, byte for byte, at once", () => {
  const { patterns } = patternsFor([TOKEN, "sk-proj-0123456789"]);
  const concealer = new Concealer(patterns);
  for (let round = 0; round < 200; round++) {
    const piece = randomBytes(1 + (round * 37) % 5000);
    // Random bytes may end like the start of a value: that much waits for the next piece, and nothing more.
    const before = concealer.holding;
    const shown = concealer.write(piece);
    assert.equal(before + piece.length, shown.length + concealer.holding);
  }
  const plain = latin1("no secret here\n".repeat(1000));
  const fresh = new Concealer(patterns);
  assert.equal(fresh.write(plain), plain, "a piece with nothing to hold or mask is passed on as it is");
  const binary = randomBytes(1 << 16);
  assert.ok(Buffer.from(concealAll(patterns, binary)).equals(binary) || binary.includes(Buffer.from(TOKEN.slice(0, 4))));
});

test("overlapping and adjacent values show as one mask, and a value spans pieces of masks", () => {
  const patterns = compilePatterns([latin1("abcd"), latin1("cdef"), latin1("wxyz")]);
  assert.equal(text(concealAll(patterns, latin1("1abcdef2"))), `1${MASK}2`);
  assert.equal(text(concealAll(patterns, latin1("1abcdwxyz2"))), `1${MASK}2`);
  assert.equal(text(concealAll(patterns, latin1("1abcd wxyz2"))), `1${MASK} ${MASK}2`);
  // The second value is complete only once the first has been shown as concealed: the masks still join.
  assert.equal(through(patterns, [latin1("1abcd"), latin1("ef"), latin1("wxyz2")]).shown, `1${MASK}2`);
  // A value inside another's start.
  const nested = compilePatterns([latin1("aaaa"), latin1("abcdefgh"), latin1("cdef")]);
  assert.equal(through(nested, cut(latin1("xabcdefgy"), [1])).shown, `xab${MASK}gy`);
  assert.equal(through(nested, cut(latin1("xabcdefghy"), [1])).shown, `x${MASK}y`);
});

test("what is held back begins a value, and is less than the longest value", () => {
  const { patterns } = patternsFor([TOKEN]);
  const concealer = new Concealer(patterns);
  assert.equal(text(concealer.write(latin1("prompt: ghp_4f"))), "prompt: ");
  assert.equal(concealer.holding, "ghp_4f".length);
  assert.equal(text(concealer.write(latin1("X"))), "ghp_4fX", "once it can no longer be a value, it is shown");
  assert.equal(text(concealer.write(latin1(TOKEN.slice(0, -1)))), "");
  assert.equal(concealer.holding, TOKEN.length - 1);
  assert.equal(text(concealer.end()), TOKEN.slice(0, -1), "at the end, a value that never completed is shown as it was written");
  assert.throws(() => concealWrite(concealFinish(beginConcealing(patterns)).state, latin1("x")), /The output has ended/);
});

test("long values are followed past the automaton's depth, also when they repeat themselves", () => {
  const long = "ab".repeat(100) + "c";
  const patterns = compilePatterns([latin1(long), latin1("zzzz")], 8);
  assert.equal(through(patterns, cut(latin1(`x${"ab".repeat(50)}${long}y`), [3])).shown, `x${"ab".repeat(50)}${MASK}y`);
  assert.equal(through(patterns, cut(latin1(`x${long.slice(0, -1)}y`), [1])).shown, `x${long.slice(0, -1)}y`);
  const pem = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n".repeat(30)}-----END PRIVATE KEY-----`;
  const other = pem.replace("MIIEvQ", "MIIEvR");
  const { patterns: keys } = patternsFor([pem, other]);
  assert.equal(through(keys, cut(Buffer.from(`key:\n${pem}\n${other}\n${pem.slice(0, 500)}`), [61])).shown, `key:\n${MASK}\n${MASK}\n${pem.slice(0, 500)}`);
});

test("it stays fast on megabytes of output with 64 values of 16 KiB each", () => {
  const values = Array.from({ length: 64 }, () => randomBytes(12 * 1024).toString("base64").slice(0, 16 * 1024));
  const started = performance.now();
  const { patterns } = patternsFor(values);
  const compiled = performance.now() - started;
  const output = Buffer.concat(Array.from({ length: 64 }, (_, index) => Buffer.concat([randomBytes(64 * 1024), Buffer.from(values[index]!)])));
  const scanning = performance.now();
  const concealer = new Concealer(patterns);
  let shown = 0;
  for (let at = 0; at < output.length; at += 65536) shown += concealer.write(output.subarray(at, at + 65536)).length;
  shown += concealer.end().length;
  const scanned = performance.now() - scanning;
  assert.equal(shown, output.length - 64 * (16 * 1024 - MASK.length));
  // Generous bounds for a slow CI machine; here it takes a few tens of milliseconds for each.
  assert.ok(compiled < 2000, `compiling took ${compiled} ms`);
  assert.ok(scanned < 3000, `5 MiB took ${scanned} ms`);
});
