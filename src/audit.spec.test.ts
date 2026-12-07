import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { appendAudit, readAuditLog, type AuditEntry } from "./audit.js";
import { ReadNotRecorded, SecretRead, type ReadRecorder } from "./secret-reads.js";
import type { ReadPhase } from "./secret-read-rules.js";
import { specTraces, type SpecValue } from "./spec-trace.js";

/*
 * specs/audit.qnt's runs, replayed against the code: each request is a SecretRead (secret-reads.ts)
 * writing to a real audit log in a folder of its own, through appendAudit, the writer that throws.
 *
 * The model's three requests are the code's reads, with its caller as the chain of processes
 * (nearest first in the code, "zsh>claude" outermost first in the model), its name as the secret's
 * and its act as the purpose. A secret the model says does not exist is, in the code, a value that
 * does not open: the read is begun, and its opening throws, as openSecret does for a removed one.
 * logFails puts a folder where the log is, so that the next write fails as a disk would refuse it;
 * logRecovers puts the log back.
 *
 * Compared after every step: the log, entry by entry (id, caller, name, act and outcome, the
 * "started" line as "started"), each request's phase, the set of requests released, and for each
 * release, how long the log was then. Also: the log's bytes only ever grow at the end (appendOnly
 * on the disk), and no entry holds a value.
 */

const REQUESTS = new Map([
  [1, { caller: "zsh>claude", name: "NPM_TOKEN", act: "get" }],
  [2, { caller: "zsh>make", name: "GH_TOKEN", act: "run" }],
  [3, { caller: "zsh>node", name: "STRIPE_KEY", act: "inject" }],
]);
const EXISTING = new Set(["NPM_TOKEN", "GH_TOKEN"]);
const valueOf = (name: string) => `fake value of ${name}, never in the log`;

interface ModelEntry { id: number; caller: string; name: string; act: string; outcome: string }

/** The code's side of a run: a log on the disk, the reads, and what was released and when. */
class Device {
  readonly file: string;
  readonly reads = new Map<number, SecretRead>();
  readonly released = new Set<number>();
  readonly releasedAt = new Map<number, number>();
  readonly values: string[] = [];
  writable = true;
  #ids = new Map<string, number>();
  #bytes = "";

  constructor(t: TestContext) {
    const folder = mkdtempSync(path.join(os.tmpdir(), "cns-audit-spec-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    this.file = path.join(folder, "audit.log");
  }

  #recorder(id: number): ReadRecorder {
    const request = REQUESTS.get(id)!;
    const callers = request.caller.split(">").reverse().map((name, at) => ({ pid: 100 * id + at, name }));
    let seconds = 0;
    return {
      append: (entry) => appendAudit(entry, { file: this.file }),
      file: this.file,
      callers: () => callers,
      now: () => new Date(Date.UTC(2026, 11, 6, 12, 0, seconds++)),
      id: () => { const code = `read-${id}`; this.#ids.set(code, id); return code; },
    };
  }

  #read(id: number): SecretRead {
    if (!this.reads.has(id)) {
      const request = REQUESTS.get(id)!;
      this.reads.set(id, new SecretRead({ purpose: request.act, mesh: "home", name: request.name }, this.#recorder(id)));
    }
    return this.reads.get(id)!;
  }

  begin(id: number): void {
    try { this.#read(id).begin(); }
    catch (error) {
      assert.ok(error instanceof ReadNotRecorded, String(error));
      assert.match(error.message, new RegExp(`Cannot record this read of home:${REQUESTS.get(id)!.name} in the audit log \\(${this.file.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\)`));
      assert.match(error.message, /The value was not read/);
    }
  }

  /** The code's release: open the value only when the read may, then hand it over. */
  release(id: number): void {
    const read = this.#read(id);
    assert.ok(read.mayOpen, `request ${id} released while ${read.phase}`);
    const name = REQUESTS.get(id)!.name;
    assert.ok(EXISTING.has(name));
    this.values.push(valueOf(name));
    read.release();
    this.released.add(id);
    this.releasedAt.set(id, this.log().length);
  }

  /** The code's refusal: the value did not open. */
  refuse(id: number): void {
    const read = this.#read(id);
    assert.ok(read.mayOpen);
    const name = REQUESTS.get(id)!.name;
    assert.ok(!EXISTING.has(name));
    read.refuse(`The secret ${name} was removed.`);
  }

  note(id: number): void { this.#read(id).note(); }

  logFails(): void {
    if (existsSync(this.file)) renameSync(this.file, `${this.file}.away`);
    mkdirSync(this.file);
    this.writable = false;
  }

  logRecovers(): void {
    rmSync(this.file, { recursive: true });
    if (existsSync(`${this.file}.away`)) renameSync(`${this.file}.away`, this.file);
    this.writable = true;
  }

  /** The log where it is now: in place, or set aside while a folder stands there. */
  #where(): string { return this.writable ? this.file : `${this.file}.away`; }

  log(): AuditEntry[] { return existsSync(this.#where()) ? readAuditLog(this.#where()) : []; }

  /** The log as the model writes it. */
  modelLog(): ModelEntry[] {
    return this.log().map((entry) => {
      assert.equal(entry.action, "secret.read");
      assert.equal(entry.peer, "this device");
      assert.equal(entry.mesh, "home");
      const id = this.#ids.get(entry.id!)!;
      return {
        id, caller: entry.callers!.map((caller) => caller.name).reverse().join(">"), name: entry.target, act: entry.purpose!,
        outcome: entry.phase === "start" ? "started" : entry.outcome!,
      };
    });
  }

  /** The log's bytes only grow at the end, and hold no value. */
  checkBytes(): void {
    const now = existsSync(this.#where()) ? readFileSync(this.#where(), "utf8") : "";
    assert.ok(now.startsWith(this.#bytes), "the log changed before its end");
    this.#bytes = now;
    for (const value of this.values) assert.equal(now.includes(value), false, "a value is in the log");
    for (const name of EXISTING) assert.equal(now.includes(valueOf(name)), false, "a value is in the log");
  }

  phase(id: number): ReadPhase { return this.reads.get(id)?.phase ?? "new"; }

  step(action: string, id: number): void {
    if (action === "begin") this.begin(id);
    else if (action === "release") this.release(id);
    else if (action === "refuse") this.refuse(id);
    else if (action === "note") this.note(id);
    else if (action === "logFails") this.logFails();
    else if (action === "logRecovers") this.logRecovers();
    else if (action !== "init") throw new Error(`The model has no action ${action}`);
    this.checkBytes();
  }
}

const asEntries = (value: SpecValue) => (value as Record<string, SpecValue>[]).map((entry) => ({
  id: entry.id as number, caller: entry.caller as string, name: entry.name as string, act: entry.act as string, outcome: entry.outcome as string,
}));

for (const trace of specTraces("audit")) {
  test(`${trace.file}: the code reads and records as the model does, step by step`, (t) => {
    const device = new Device(t);
    for (const [index, step] of trace.steps.entries()) {
      const at = `${trace.file}, step ${index} (${step.action})`;
      device.step(step.action, step.picks.id as number);
      assert.deepEqual(device.modelLog(), asEntries(step.state.log!), at);
      assert.equal(device.writable, step.state.writable, at);
      const phases = step.state.phase as Map<SpecValue, SpecValue>;
      for (const [id, phase] of phases) assert.equal(device.phase(id as number), phase, `${at}: request ${String(id)}`);
      assert.deepEqual([...device.released].sort(), [...step.state.released as number[]].sort(), at);
      for (const [id, length] of step.state.gReleasedAt as Map<SpecValue, SpecValue>) {
        assert.equal(device.releasedAt.get(id as number) ?? -1, length, `${at}: where request ${String(id)} was released`);
      }
    }
  });
}

// The model's scenarios (run ...Test), as the code goes through them.

const started = (id: number): ModelEntry => ({ id, ...REQUESTS.get(id)!, outcome: "started" });
const ended = (id: number, outcome: string): ModelEntry => ({ id, ...REQUESTS.get(id)!, outcome });

test("getLoggedThenReleased: the started entry is written before the value goes, and the released one after", (t) => {
  const device = new Device(t);
  device.step("begin", 1);
  assert.deepEqual(device.modelLog(), [started(1)]);
  assert.deepEqual([...device.released], []);
  device.step("release", 1);
  device.step("note", 1);
  assert.deepEqual(device.modelLog(), [started(1), ended(1, "released")]);
  assert.deepEqual([...device.released], [1]);
});

test("unwritableRefuses: a read begun while the log cannot be written fails, and stays failed once it can", (t) => {
  const device = new Device(t);
  device.step("logFails", 0);
  device.step("begin", 1);
  assert.equal(device.phase(1), "failed");
  assert.deepEqual(device.modelLog(), []);
  assert.equal(device.reads.get(1)!.mayOpen, false);
  device.step("logRecovers", 0);
  device.step("begin", 2);
  device.step("release", 2);
  assert.deepEqual([...device.released], [2]);
  assert.equal(device.phase(1), "failed");
  assert.throws(() => device.reads.get(1)!.release(), /A read that is failed cannot be released/);
});

test("refusedIsLogged: a value that does not open is refused, and the refusal is in the log", (t) => {
  const device = new Device(t);
  device.step("begin", 3);
  device.step("refuse", 3);
  assert.deepEqual(device.modelLog(), [started(3), ended(3, "refused")]);
  assert.deepEqual([...device.released], []);
  assert.equal(device.log().at(-1)!.error, "The secret STRIPE_KEY was removed.");
});

test("logFailsAfterRelease: a value out before its outcome is written leaves the started entry alone, which reads as may have been released", (t) => {
  const device = new Device(t);
  device.step("begin", 2);
  device.step("release", 2);
  device.step("logFails", 0);
  // The code notes at once; the log does not take it, and the read stays released.
  device.step("note", 2);
  assert.equal(device.phase(2), "released");
  assert.deepEqual(device.modelLog(), [started(2)]);
  assert.deepEqual([...device.released], [2]);
  assert.equal(device.writable, false);
});

test("interleaved: reads begun, released and failed among each other keep every rule", (t) => {
  const device = new Device(t);
  for (const [action, id] of [["begin", 1], ["begin", 2], ["logFails", 0], ["begin", 3], ["release", 2], ["release", 1], ["logRecovers", 0], ["note", 1]] as const) device.step(action, id);
  assert.deepEqual([...device.released].sort(), [1, 2]);
  assert.equal(device.phase(3), "failed");
  assert.deepEqual(device.modelLog(), [started(1), started(2), ended(1, "released")]);
  // releasedWasLogged: each started entry came before its release.
  for (const id of device.released) {
    assert.ok(device.modelLog().findIndex((entry) => entry.id === id && entry.outcome === "started") < device.releasedAt.get(id)!);
  }
});
