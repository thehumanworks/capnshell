import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decode, specTraces, tagOf } from "./spec-trace.js";

const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../specs/specs.json", import.meta.url)), "utf8")) as {
  specs: { name: string; rules: string[] }[];
};

describe("the models' runs", () => {
  test("a value of the trace format becomes plain JavaScript", () => {
    expect(decode({ "#bigint": "-3" })).toBe(-3);
    expect(decode({ "#set": [{ "#bigint": "1" }, { "#bigint": "2" }] })).toEqual([1, 2]);
    expect(decode({ "#tup": [] })).toEqual([]);
    expect(decode({ version: { "#bigint": "1" }, sealed: "k" })).toEqual({ version: 1, sealed: "k" });
    expect(decode({ "#map": [["a", [true]]] })).toEqual(new Map([["a", [true]]]));
    expect(tagOf(decode({ tag: "Plain", value: { "#tup": [] } }))).toBe("Plain");
    expect(() => decode(null)).toThrow("cannot read");
  });

  test("every model has a file, rules and runs that start at init", () => {
    expect(manifest.specs.length).toBeGreaterThan(0);
    for (const spec of manifest.specs) {
      expect(existsSync(fileURLToPath(new URL(`../specs/${spec.name}.qnt`, import.meta.url)))).toBe(true);
      expect(spec.rules.length).toBeGreaterThan(0);
      const traces = specTraces(spec.name);
      expect(traces.length).toBeGreaterThan(0);
      for (const trace of traces) {
        expect(trace.steps[0]?.action).toBe("init");
        expect(trace.steps.length).toBeGreaterThan(1);
      }
    }
  });

  test("a step carries the action's choices and the state after it", () => {
    const write = specTraces("conceal")
      .flatMap((trace) => trace.steps)
      .find((step) => step.action === "write");
    expect(write).toBeDefined();
    expect(typeof write!.picks.a).toBe("number");
    expect(Array.isArray(write!.state.shown)).toBe(true);
    expect(typeof write!.state.ended).toBe("boolean");
  });
});
