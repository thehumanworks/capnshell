import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sameStamp, type Stamp } from "./inject.js";
import { InjectRun, readNote, stampAt, temporaryFile } from "./inject-file.js";
import { specTraces, type SpecValue } from "./spec-trace.js";

/**
 * specs/inject.qnt's runs, replayed against the real file system: each step of the model is
 * the same step of an InjectRun (inject-file.ts) on a target in a temporary folder, with the
 * note kept in a temporary configuration directory, and the user's steps are real writes.
 *
 * Compared after every step: the run's phase, force and wrote; the note (ledger); the target's
 * presence, content (new: exactly what a run of inject wrote; old: anything else), mode, stamp
 * and whether it holds a secret's value; and the temporary file's presence, content (new:
 * complete; partial: not yet) and mode. The model's stamps are numbers; the code's are (size,
 * modification time, inode, device). They are compared as the model uses them: each model
 * stamp stands for one real stamp, the same each time it appears, and different model stamps
 * for different real ones. The model takes stamps to be unique, which real ones are not (a
 * limit it states), so every write here has a size no other write has. A crash ends the run as
 * the process's end would: its open file closes and every file stays.
 *
 * Not compared: nextStamp, the model's counter of stamps; refsResolve, the run's input, which
 * decides what the run resolves to; and the ghosts gByInject, gClobbered, gRunFailed,
 * gRunWrote, gLostNote and gReplacedLostNote, history that no file keeps.
 */

const PRIVATE = 600;
const SECRET = "s3cret-value";
const FILLER = "#".repeat(20_000);

let root: string;
const previous = process.env.CNS_CONFIG_DIR;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "cns-inject-spec-"));
  mkdirSync(path.join(root, "config"), { mode: 0o700 });
  mkdirSync(path.join(root, "work"));
  process.env.CNS_CONFIG_DIR = path.join(root, "config");
});
afterEach(() => {
  if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

type ModelFile = { present: boolean; content: string; mode: number; stamp: number; secrets: boolean };
type ModelTemp = { present: boolean; content: string; mode: number };

describe("specs/inject.qnt's runs, replayed against the code", () => {
  for (const trace of specTraces("inject")) {
    test(trace.file, () => {
      const target = path.join(root, "work", "config.json");
      const temporary = temporaryFile(target);
      // What each run of inject writes: a size of its own, far from the user's files' sizes.
      const outputs: string[] = [];
      const output = (run: number) => `${FILLER}\n${"x".repeat(1000 * run)}\nkey=${SECRET}\n`;
      let userWrites = 0;
      const userCreate = () => {
        userWrites++;
        writeFileSync(target, "user's own\n".repeat(userWrites), { flag: "wx" });
        chmodSync(target, 0o644);
      };
      let run: InjectRun | undefined;
      let crashed = false;
      let resolves = true;
      // Model stamp -> real stamp.
      const realOf = new Map<number, Stamp>();
      const sameAs = (model: number, real: Stamp | undefined, what: string) => {
        expect(real, what).toBeDefined();
        const known = realOf.get(model);
        if (known) { expect(sameStamp(known, real), `${what}: stamp ${model} is the same file`).toBe(true); return; }
        for (const [other, stamp] of realOf) expect(sameStamp(stamp, real), `${what}: stamp ${model} is not stamp ${other}`).toBe(false);
        realOf.set(model, real!);
      };
      const modeOf = (file: string) => Number((statSync(file).mode & 0o777).toString(8));

      const compare = (state: Record<string, SpecValue>, where: string) => {
        const phase: string = run === undefined || crashed ? "idle" : run.phase;
        expect({ where, phase, force: run?.force ?? false }).toEqual({ where, phase: state.phase as string, force: state.force as boolean });
        const wrote = state.wrote as number;
        if (wrote === 0) expect(run?.wrote, `${where}: wrote`).toBeUndefined(); else sameAs(wrote, run?.wrote, `${where}: wrote`);
        const ledger = state.ledger as number;
        if (ledger === 0) expect(readNote(target), `${where}: ledger`).toBeUndefined(); else sameAs(ledger, readNote(target), `${where}: ledger`);
        const file = state.target as ModelFile;
        expect(existsSync(target), `${where}: target present`).toBe(file.present);
        if (file.present) {
          sameAs(file.stamp, stampAt(target), `${where}: target`);
          const content = readFileSync(target, "utf8");
          expect(outputs.includes(content) ? "new" : "old", `${where}: target content`).toBe(file.content);
          expect(content.includes(SECRET), `${where}: target holds a secret`).toBe(file.secrets);
          if (process.platform !== "win32") expect(modeOf(target), `${where}: target mode`).toBe(file.mode);
        }
        const temp = state.temp as ModelTemp;
        expect(existsSync(temporary), `${where}: temp present`).toBe(temp.present);
        if (temp.present) {
          expect(outputs.includes(readFileSync(temporary, "utf8")) ? "new" : "partial", `${where}: temp content`).toBe(temp.content);
          if (process.platform !== "win32") expect(modeOf(temporary), `${where}: temp mode`).toBe(PRIVATE);
        }
      };

      const [init, ...rest] = trace.steps;
      if ((init!.picks.startsWithFile as boolean)) userCreate();
      compare(init!.state, `${trace.file} init`);
      try {
        rest.forEach((step, index) => {
          const where = `${trace.file} step ${index + 1}, ${step.action}`;
          switch (step.action) {
            case "startRun":
              run = new InjectRun(target, step.picks.withForce as boolean);
              crashed = false;
              resolves = step.picks.resolves as boolean;
              break;
            case "resolve": {
              outputs.push(output(outputs.length + 1));
              run!.resolve(resolves ? Buffer.from(outputs.at(-1)!) : undefined);
              break;
            }
            case "writeTemp": run!.writeTemp(); break;
            case "finishTemp": run!.finishTemp(); break;
            case "renameOver": run!.renameOver(); break;
            case "note": run!.note(); break;
            case "finish": run!.finish(); break;
            case "crash": run!.close(); crashed = true; break;
            case "userCreate": userCreate(); break;
            case "userEdit": appendFileSync(target, "user's edit\n"); break;
            case "userDelete": rmSync(target); break;
            default: throw new Error(`${trace.file}: an action the code has no step for: ${step.action}`);
          }
          compare(step.state, where);
        });
      } finally { run?.close(); }
    });
  }

  test("the runs kept cover every action", () => {
    const actions = new Set(specTraces("inject").flatMap((trace) => trace.steps.map((step) => step.action)));
    for (const action of ["startRun", "resolve", "writeTemp", "finishTemp", "renameOver", "note", "finish", "crash", "userCreate", "userEdit", "userDelete"]) {
      expect(actions.has(action), action).toBe(true);
    }
  });
});
