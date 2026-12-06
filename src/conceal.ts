/**
 * Concealing secret values in output that arrives in pieces (specs/conceal.qnt,
 * docs/adr/0027-concealing-secret-values.md).
 *
 * The filter is given byte patterns, the values and their other spellings, and has two steps,
 * the model's `write` and `end`: `write` takes a piece of output and returns the bytes that may
 * be shown; `finish` takes the end of the output and returns what was held back, looked through
 * once more. Every byte that is part of a place where a pattern is written becomes part of a mask,
 * and a run of such bytes, however many patterns met or overlapped in it, shows as one MASK.
 *
 * A pattern can be cut anywhere, so the filter holds back the end of what it has while that end
 * could still grow into a pattern, and shows the rest at once: what it holds is the longest end of
 * the output that begins some pattern without being all of it, shorter than the longest pattern.
 * Output in which no pattern begins passes at once, byte for byte.
 *
 * How it finds them: one Aho-Corasick automaton over the first TRIE_DEPTH bytes of every pattern
 * finds the short patterns and the starts of the long ones in one pass; a long pattern whose start
 * was seen is then followed byte by byte with its own Knuth-Morris-Pratt table until it is
 * complete or can no longer be. So the cost is a few steps per byte whatever the number of
 * patterns, and the memory grows with the number of patterns, not with their length.
 *
 * Nothing here knows about processes or streams: the state goes in and the next state comes out,
 * so the model's runs replay against it step by step (conceal.spec.test.ts).
 */

/** What a concealed run of output shows. */
export const MASK = "<concealed by cns>";
const MASK_BYTES = new TextEncoder().encode(MASK);

/** A value shorter than this is not concealed: so short a string turns up everywhere. */
export const MIN_CONCEALED_BYTES = 4;

/** How deep the shared automaton goes; a pattern longer than this is followed on its own past it. */
export const TRIE_DEPTH = 64;

/** The patterns, compiled once: immutable but for the long patterns' tables, made on first use. */
export interface Patterns {
  /** The longest pattern's length: what is held back is always shorter. */
  readonly longest: number;
  readonly depthLimit: number;
  readonly list: readonly Uint8Array[];
  /** The automaton's nodes. Node 0 is the start; `root[b]` is its child for byte b, or 0. */
  readonly root: Int32Array;
  readonly firstChild: Int32Array;
  readonly nextSibling: Int32Array;
  readonly label: Uint8Array;
  /** The node for the longest proper end of this node's text that is a node too. */
  readonly fail: Int32Array;
  readonly depth: Int32Array;
  /** The length of the longest pattern (of at most depthLimit bytes) that ends this node's text, or 0. */
  readonly found: Int32Array;
  /** 1 when this node's text begins some pattern without being all of it. */
  readonly open: Uint8Array;
  /** For a node at depthLimit, which index of `long` lists the long patterns its text begins; else -1. */
  readonly longIndex: Int32Array;
  readonly long: readonly (readonly number[])[];
  /** Each long pattern's Knuth-Morris-Pratt table, made the first time its start is seen. */
  readonly tables: (Int32Array | undefined)[];
}

/** A long pattern being followed: `matched` bytes of it end the output, at least depthLimit and fewer than all. */
interface Following { readonly pattern: number; readonly matched: number }

/** A place in the held-back text where a pattern is written, from `start` up to `end`. */
type Span = readonly [start: number, end: number];

/** What the filter keeps between pieces. The model's variables are `held`, `owed` and `ended`. */
export interface ConcealState {
  readonly patterns: Patterns;
  /** Written, not yet shown. */
  readonly held: Uint8Array;
  /** How many bytes at the start of `held` belong to a pattern that began in output already shown. */
  readonly owed: number;
  /** Whether the output has ended; no piece may follow. */
  readonly ended: boolean;
  /** Whether what was shown last is a mask, so that a mask that follows joins it. */
  readonly masked: boolean;
  /** The automaton's node after all the output so far. */
  readonly node: number;
  readonly following: readonly Following[];
  /**
   * The places in `held` where a pattern is written, each starting and ending after the one before:
   * one that another covers is dropped. The model finds them again in `held`; the code remembers them.
   */
  readonly spans: readonly Span[];
}

/** One step of the filter: the state after it and the bytes it lets out. */
export interface ConcealStep { state: ConcealState; shown: Uint8Array }

/** Compile `patterns`, each at least one byte; repeated ones count once. `depthLimit` is for tests. */
export function compilePatterns(patterns: readonly Uint8Array[], depthLimit = TRIE_DEPTH): Patterns {
  if (!Number.isInteger(depthLimit) || depthLimit < 1) throw new Error("The automaton's depth must be a positive integer.");
  const seen = new Set<string>();
  const list: Uint8Array[] = [];
  for (const pattern of patterns) {
    if (!(pattern instanceof Uint8Array) || pattern.length === 0) throw new Error("A pattern to conceal is a nonempty byte array.");
    const key = Buffer.from(pattern.buffer, pattern.byteOffset, pattern.length).toString("latin1");
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(Uint8Array.from(pattern));
  }
  const capacity = 1 + list.reduce((sum, pattern) => sum + Math.min(pattern.length, depthLimit), 0);
  const root = new Int32Array(256);
  const firstChild = new Int32Array(capacity).fill(-1);
  const nextSibling = new Int32Array(capacity).fill(-1);
  const label = new Uint8Array(capacity);
  const fail = new Int32Array(capacity);
  const depth = new Int32Array(capacity);
  const found = new Int32Array(capacity);
  const open = new Uint8Array(capacity);
  const longIndex = new Int32Array(capacity).fill(-1);
  const long: number[][] = [];
  let nodes = 1;
  const child = (node: number, byte: number): number => {
    if (node === 0) return root[byte]! || -1;
    for (let next = firstChild[node]!; next !== -1; next = nextSibling[next]!) if (label[next] === byte) return next;
    return -1;
  };
  list.forEach((pattern, index) => {
    let node = 0;
    for (let at = 0; at < Math.min(pattern.length, depthLimit); at++) {
      const byte = pattern[at]!;
      let next = child(node, byte);
      if (next === -1) {
        next = nodes++;
        label[next] = byte;
        depth[next] = at + 1;
        if (node === 0) root[byte] = next;
        else { nextSibling[next] = firstChild[node]!; firstChild[node] = next; }
      }
      node = next;
    }
    if (pattern.length <= depthLimit) found[node] = pattern.length;
    else {
      if (longIndex[node] === -1) { longIndex[node] = long.length; long.push([]); }
      long[longIndex[node]!]!.push(index);
    }
  });
  // Breadth first, so that a node's fail link, which is shallower, is complete before the node's own.
  const queue: number[] = [];
  for (let byte = 0; byte < 256; byte++) if (root[byte]) queue.push(root[byte]!);
  for (let at = 0; at < queue.length; at++) {
    const node = queue[at]!;
    if (found[node] === 0) found[node] = found[fail[node]!]!;
    open[node] = firstChild[node] !== -1 || longIndex[node] !== -1 ? 1 : 0;
    for (let next = firstChild[node]!; next !== -1; next = nextSibling[next]!) {
      let back = fail[node]!;
      while (back !== 0 && child(back, label[next]!) === -1) back = fail[back]!;
      const target = child(back, label[next]!);
      fail[next] = target === -1 || target === next ? 0 : target;
      queue.push(next);
    }
  }
  const longest = list.reduce((most, pattern) => Math.max(most, pattern.length), 0);
  return {
    longest, depthLimit, list, root, firstChild, nextSibling, label, fail, depth, found, open, longIndex, long,
    tables: new Array<Int32Array | undefined>(list.length).fill(undefined),
  };
}

/** For each length `n` of a start of `pattern`, the longest shorter start that also ends those `n` bytes. */
function borders(pattern: Uint8Array): Int32Array {
  const table = new Int32Array(pattern.length);
  for (let at = 1, length = 0; at < pattern.length; at++) {
    while (length > 0 && pattern[at] !== pattern[length]) length = table[length - 1]!;
    if (pattern[at] === pattern[length]) length++;
    table[at] = length;
  }
  return table;
}

/** The filter before any output: the model's `init`. */
export function beginConcealing(patterns: Patterns): ConcealState {
  return { patterns, held: new Uint8Array(0), owed: 0, ended: false, masked: false, node: 0, following: [], spans: [] };
}

/** One piece of output: the model's `write`. */
export function concealWrite(state: ConcealState, piece: Uint8Array): ConcealStep {
  if (state.ended) throw new Error("The output has ended; nothing more can be written to it.");
  const { patterns } = state;
  const { root, firstChild, nextSibling, label, fail, found, longIndex } = patterns;
  const base = state.held.length;
  const spans = state.spans.slice();
  let following = state.following;
  let node = state.node;
  for (let at = 0; at < piece.length; at++) {
    const byte = piece[at]!;
    // The automaton's step: the longest end of the output that is a node, one byte on.
    for (;;) {
      if (node === 0) { node = root[byte]!; break; }
      let next = firstChild[node]!;
      while (next !== -1 && label[next] !== byte) next = nextSibling[next]!;
      if (next !== -1) { node = next; break; }
      node = fail[node]!;
    }
    let length = found[node]!;
    if (following.length || longIndex[node] !== -1) {
      const step = followLong(patterns, following, node, byte);
      following = step.following;
      length = Math.max(length, step.complete);
    }
    if (length > 0) {
      // The longest pattern ending here covers every shorter one that does; one that starts no later covers those before it.
      const end = base + at + 1;
      const start = end - length;
      while (spans.length && spans[spans.length - 1]![0] >= start) spans.pop();
      spans.push([start, end]);
    }
  }
  const total = base + piece.length;
  return settle(state, piece, spans, total - heldLength(patterns, node, following), node, following, false);
}

/** The end of the output: the model's `end`. What is held back is looked through once more and let go. */
export function concealFinish(state: ConcealState): ConcealStep {
  if (state.ended) throw new Error("The output has ended already.");
  return settle(state, new Uint8Array(0), state.spans.slice(), state.held.length, 0, [], true);
}

/**
 * The long patterns being followed, one byte on, and those whose start the automaton just reached:
 * which are still followed, and the length of the longest that is now complete, or 0.
 */
function followLong(patterns: Patterns, before: readonly Following[], node: number, byte: number): { following: Following[]; complete: number } {
  const { list, tables, depthLimit } = patterns;
  const following: Following[] = [];
  let complete = 0;
  for (const { pattern: index, matched: was } of before) {
    const pattern = list[index]!;
    const table = tables[index]!;
    let matched = was;
    while (matched > 0 && pattern[matched] !== byte) matched = table[matched - 1]!;
    if (pattern[matched] === byte) matched++;
    if (matched === pattern.length) {
      complete = Math.max(complete, matched);
      matched = table[matched - 1]!;
    }
    // Shorter than the automaton's depth, the automaton sees it again.
    if (matched >= depthLimit) following.push({ pattern: index, matched });
  }
  const starting = patterns.longIndex[node]!;
  if (starting !== -1) {
    for (const index of patterns.long[starting]!) {
      if (following.some((entry) => entry.pattern === index)) continue;
      tables[index] ??= borders(list[index]!);
      following.push({ pattern: index, matched: depthLimit });
    }
  }
  return { following, complete };
}

/** How long the end of the output is that begins a pattern without being all of it: what must be held back. */
function heldLength(patterns: Patterns, node: number, following: readonly Following[]): number {
  let open = node;
  while (open !== 0 && !patterns.open[open]) open = patterns.fail[open]!;
  let length = patterns.depth[open]!;
  for (const entry of following) length = Math.max(length, entry.matched);
  return length;
}

/**
 * Show the held text and `piece` up to `cut`, counted from the start of the held text, with every
 * byte that is part of a pattern masked: those before `owed`, and those in `spans` that start
 * before `cut`. The rest is held, with the spans that start in it.
 */
function settle(state: ConcealState, piece: Uint8Array, spans: readonly Span[], cut: number, node: number, following: readonly Following[], ended: boolean): ConcealStep {
  const held = state.held;
  const total = held.length + piece.length;
  // Covered runs before the cut, as [start, end), joined where they overlap or touch: each shows as one mask.
  const runs: number[] = [];
  let far = state.owed;
  let taken = 0;
  const cover = (start: number, end: number) => {
    far = Math.max(far, end);
    const last = runs.length - 2;
    if (last >= 0 && start <= runs[last + 1]!) runs[last + 1] = Math.max(runs[last + 1]!, end);
    else runs.push(start, end);
  };
  // A pattern that began in output already shown reaches `owed` bytes into the held text; past the cut it is still owed.
  if (state.owed > 0 && cut > 0) cover(0, state.owed);
  while (taken < spans.length && spans[taken]![0] < cut) { cover(spans[taken]![0], spans[taken]![1]); taken++; }
  // Output with nothing to mask is the piece itself, when nothing was held before it.
  let shown: Uint8Array;
  let masked = state.masked;
  if (!runs.length && held.length === 0 && cut > 0) {
    shown = cut === piece.length ? piece : piece.subarray(0, cut);
    masked = false;
  } else {
    const parts: [number, number][] = [];
    let size = 0;
    let at = 0;
    for (let run = 0; run < runs.length; run += 2) {
      const start = runs[run]!;
      const end = Math.min(runs[run + 1]!, cut);
      if (start > at) { parts.push([at, start]); size += start - at; masked = false; }
      if (!masked) { parts.push([-1, -1]); size += MASK_BYTES.length; masked = true; }
      at = end;
    }
    if (cut > at) { parts.push([at, cut]); size += cut - at; masked = false; }
    shown = new Uint8Array(size);
    let offset = 0;
    for (const [start, end] of parts) {
      if (start === -1) { shown.set(MASK_BYTES, offset); offset += MASK_BYTES.length; continue; }
      offset = copyRange(held, piece, start, end, shown, offset);
    }
  }
  const rest = new Uint8Array(total - cut);
  copyRange(held, piece, cut, total, rest, 0);
  return {
    shown,
    state: {
      patterns: state.patterns, held: rest, owed: Math.max(0, far - cut), ended, masked, node, following,
      spans: spans.slice(taken).map(([start, end]) => [start - cut, end - cut] as const),
    },
  };
}

/** Copy bytes `start` up to `end` of the held text followed by `piece` into `target` at `offset`; return where the copy ends. */
function copyRange(held: Uint8Array, piece: Uint8Array, start: number, end: number, target: Uint8Array, offset: number): number {
  if (start < held.length) {
    const upto = Math.min(end, held.length);
    target.set(held.subarray(start, upto), offset);
    offset += upto - start;
    start = upto;
  }
  if (end > start) {
    target.set(piece.subarray(start - held.length, end - held.length), offset);
    offset += end - start;
  }
  return offset;
}

/** The filter for one stream, holding its own state: what the code that moves output uses. */
export class Concealer {
  #state: ConcealState;
  constructor(patterns: Patterns) { this.#state = beginConcealing(patterns); }
  /** What may be shown of `piece` now. */
  write(piece: Uint8Array): Uint8Array {
    const step = concealWrite(this.#state, piece);
    this.#state = step.state;
    return step.shown;
  }
  /** What was held back, now that the output has ended. */
  end(): Uint8Array {
    if (this.#state.ended) return new Uint8Array(0);
    const step = concealFinish(this.#state);
    this.#state = step.state;
    return step.shown;
  }
  /** How many bytes are held back now. */
  get holding(): number { return this.#state.held.length; }
}

/** Conceal whole output at once: `output` with every pattern in it masked. */
export function concealAll(patterns: Patterns, output: Uint8Array): Uint8Array {
  const concealer = new Concealer(patterns);
  const shown = concealer.write(output);
  const rest = concealer.end();
  if (!rest.length) return shown;
  const whole = new Uint8Array(shown.length + rest.length);
  whole.set(shown);
  whole.set(rest, shown.length);
  return whole;
}

/**
 * The patterns that conceal `value`: the value itself, its URL-encoded form and its base64
 * forms, standard and URL-safe, padded and not. None when it is shorter than MIN_CONCEALED_BYTES.
 */
export function valueForms(value: string | Uint8Array): Uint8Array[] {
  const raw = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  if (raw.length < MIN_CONCEALED_BYTES) return [];
  const standard = raw.toString("base64");
  const safe = raw.toString("base64url");
  const texts = [standard, standard.replace(/=+$/, ""), safe, safe + "=".repeat((4 - (safe.length % 4)) % 4)];
  // Text that is not well-formed Unicode has no URL-encoded form.
  try { texts.push(encodeURIComponent(typeof value === "string" ? value : raw.toString("utf8"))); } catch {}
  const forms = new Map<string, Uint8Array>([[raw.toString("latin1"), raw]]);
  for (const text of texts) if (!forms.has(text)) forms.set(text, Buffer.from(text, "latin1"));
  return [...forms.values()];
}

/** The patterns for `values`, and the indices of those too short to conceal. */
export function patternsFor(values: readonly (string | Uint8Array)[]): { patterns: Patterns; short: number[] } {
  const short: number[] = [];
  const forms = values.flatMap((value, index) => {
    const found = valueForms(value);
    if (!found.length) short.push(index);
    return found;
  });
  return { patterns: compilePatterns(forms), short };
}
