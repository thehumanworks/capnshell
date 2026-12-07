import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { coreLimit, noCoreDumps, setSoftCoreLimit } from "./no-core.js";

/** What a command this process starts says its core size limit is. */
const startedLimit = () => spawnSync("/bin/sh", ["-c", "ulimit -c"], { encoding: "utf8" }).stdout.trim();

test("noCoreDumps: a command started after it has a core size limit of 0, and the hard limit stays", { skip: process.platform === "win32" }, (t) => {
  const before = coreLimit()!;
  t.after(() => setSoftCoreLimit(before.soft));
  // Raised first, as a user's shell may have it, so that the test shows the change.
  if (before.hard > 0n) {
    setSoftCoreLimit(before.hard);
    assert.notEqual(startedLimit(), "0");
  }
  const said: string[] = [];
  const report = (message: string) => { said.push(message); };
  assert.equal(noCoreDumps({ report }), true);
  assert.equal(said.length, 0);
  assert.equal(startedLimit(), "0");
  assert.deepEqual(coreLimit(), { soft: 0n, hard: before.hard });
  // Again: nothing changes, nothing is said.
  assert.equal(noCoreDumps({ report }), true);
  assert.equal(said.join("\n"), "");
});
