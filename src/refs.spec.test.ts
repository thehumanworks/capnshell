import { describe, expect, test } from "bun:test";
import { begin, IDLE, resolveOne, start, type Binding, type Lookup, type RefsRun } from "./refs.js";
import { specTraces, type SpecValue } from "./spec-trace.js";

/**
 * specs/refs.qnt's runs, replayed against src/refs.ts step by step.
 *
 * The model's request, readable and locked are the run's inputs: the request becomes the
 * bindings (a reference to the model's secret S is cns://home/S), readable decides what the
 * lookup finds, and locked is a flag that the lock and unlock steps set and the lock check
 * reads. After every step the code's run is compared with the model's phase, cursor, resolved
 * and env (the variables and their values). The ghosts gResolvedRefs, gHanded, gStarted and
 * gStartedLocked are history the code does not keep, and are not compared.
 */

const VALUE: Record<string, string> = { GITHUB_PAT: "ghp-value", NPM_PUBLISH: "npm-value" };

type ModelBinding = { variable: string; ref: boolean; text: string };

const bindingOf = (model: ModelBinding): Binding => model.ref
  ? { variable: model.variable, from: "the model", ref: { mesh: "home", name: model.text } }
  : { variable: model.variable, from: "the model", literal: model.text };

describe("specs/refs.qnt's runs, replayed against the code", () => {
  for (const trace of specTraces("refs")) {
    test(trace.file, () => {
      const [init, ...rest] = trace.steps;
      const request = (init!.state.request as ModelBinding[]).map(bindingOf);
      const readable = new Set(init!.state.readable as string[]);
      let locked = init!.state.locked as boolean;
      const lookup: Lookup = (ref) => readable.has(ref.name) ? { value: VALUE[ref.name]! } : { reason: "not readable here" };
      const isLocked = () => locked;
      let run: RefsRun = IDLE;
      const compare = (state: Record<string, SpecValue>, where: string) => {
        expect({ where, phase: run.phase, cursor: run.cursor, resolved: run.resolved, env: run.env, locked })
          .toEqual({
            where, phase: state.phase as RefsRun["phase"], cursor: state.cursor as number, resolved: state.resolved as string[],
            env: Object.fromEntries(state.env as Map<string, string>), locked: state.locked as boolean,
          });
      };
      compare(init!.state, `${trace.file} init`);
      rest.forEach((step, index) => {
        switch (step.action) {
          case "begin": run = begin(run); break;
          case "resolveOne": run = resolveOne(run, request, lookup, isLocked); break;
          case "start": run = start(run, request, isLocked); break;
          case "lock": locked = true; break;
          case "unlock": locked = false; break;
          default: throw new Error(`${trace.file}: an action the code has no step for: ${step.action}`);
        }
        compare(step.state, `${trace.file} step ${index + 1}, ${step.action}`);
      });
    });
  }

  test("the runs kept cover every action and both ends", () => {
    const actions = new Set(specTraces("refs").flatMap((trace) => trace.steps.map((step) => step.action)));
    for (const action of ["init", "begin", "resolveOne", "start", "lock", "unlock"]) expect(actions.has(action)).toBe(true);
    const ends = new Set(specTraces("refs").map((trace) => trace.steps.at(-1)!.state.phase));
    expect(ends.has("started") && ends.has("failed")).toBe(true);
  });
});
