// Runs of the Quint models in specs/, for the tests that hold the code to them
// (docs/adr/0026-formal-rules-in-quint.md). `bun run verify:specs --traces` writes the runs to
// specs/traces/NAME/; a test named NAME.spec.test.ts applies each step to the code and compares
// the code's state with the model's.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TRACES = fileURLToPath(new URL("../specs/traces/", import.meta.url));

/**
 * A value of a model in plain JavaScript: an integer is a number, a list or a set an array, a
 * map a Map, a record an object, and a variant of a sum type `{ tag, value }` (a variant with no
 * value has `value: []`).
 */
export type SpecValue = boolean | number | string | SpecValue[] | Map<SpecValue, SpecValue> | { [field: string]: SpecValue };

export interface SpecStep {
  /** The action that led to this state: `init` for the first. */
  action: string;
  /** What the action chose where the model leaves a choice open, under the model's name for it. */
  picks: Record<string, SpecValue>;
  /** The model's variables after the action. */
  state: Record<string, SpecValue>;
}

export interface SpecTrace {
  /** Its file under specs/traces/, for a failing test to name. */
  file: string;
  steps: SpecStep[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A value as the trace format (ITF) writes it, as a SpecValue. */
export function decode(value: unknown): SpecValue {
  if (typeof value === "boolean" || typeof value === "string" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(decode);
  if (!isRecord(value)) throw new Error(`A trace holds a value this cannot read: ${JSON.stringify(value)}`);
  if (typeof value["#bigint"] === "string") return Number(value["#bigint"]);
  if (Array.isArray(value["#set"])) return value["#set"].map(decode);
  if (Array.isArray(value["#tup"])) return value["#tup"].map(decode);
  if (Array.isArray(value["#map"])) return new Map(value["#map"].map((pair) => [decode((pair as unknown[])[0]), decode((pair as unknown[])[1])]));
  return Object.fromEntries(Object.entries(value).map(([field, inner]) => [field, decode(inner)]));
}

/** The name of a variant: `Plain` for the model's `Plain`. */
export function tagOf(value: SpecValue | undefined): string {
  if (isRecord(value) && typeof value.tag === "string") return value.tag;
  throw new Error(`Not a variant: ${JSON.stringify(value)}`);
}

function step(raw: Record<string, unknown>): SpecStep {
  const picks: Record<string, SpecValue> = {};
  for (const [name, pick] of Object.entries(raw["mbt::nondetPicks"] as Record<string, { tag: string; value: unknown }>)) {
    if (pick.tag === "Some") picks[name] = decode(pick.value);
  }
  const state: Record<string, SpecValue> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!name.startsWith("mbt::") && name !== "#meta") state[name] = decode(value);
  }
  return { action: String(raw["mbt::actionTaken"]), picks, state };
}

/** The runs kept for the model specs/NAME.qnt, in the order of their file names. */
export function specTraces(name: string): SpecTrace[] {
  const directory = path.join(TRACES, name);
  return readdirSync(directory)
    .filter((file) => file.endsWith(".itf.json"))
    .sort()
    .map((file) => {
      const trace = JSON.parse(readFileSync(path.join(directory, file), "utf8")) as { states: Record<string, unknown>[] };
      return { file: `specs/traces/${name}/${file}`, steps: trace.states.map(step) };
    });
}
