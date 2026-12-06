import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AuditEntry } from "./audit.js";
import { coreLimit, setSoftCoreLimit } from "./no-core.js";
import { testDevices, type TestDevice } from "./test-support.js";

const VALUE = "fake-value-for-the-audit-test";

test("each read of a secret here is in the audit log before its value goes, cns audit --secrets shows them, and commands with secrets make no core dumps", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  // Cores allowed in what this test starts, as a user's shell may allow them, so that cns has something to turn off.
  const limit = coreLimit()!;
  t.after(() => setSoftCoreLimit(limit.soft));
  const raised = limit.hard > 0n;
  if (raised) setSoftCoreLimit(limit.hard);

  const devices = await testDevices(t, "cns-secret-reads-");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [hub, laptop]) await devices.up(device);
  await devices.pair(hub, laptop);
  const cli = (device: TestDevice, args: string[], input = "") => devices.cli(device, args, input);
  assert.equal((await cli(hub, ["mesh", "create", "home", "--state", hub.state])).code, 0);
  assert.equal((await cli(hub, ["mesh", "add", "home", "laptop", "--state", hub.state])).code, 0);
  assert.equal((await cli(laptop, ["mesh", "join", "home", "--via", "hub", "--state", laptop.state])).code, 0);
  const set = await cli(laptop, ["secret", "set", "API_KEY", "--state", laptop.state], `${VALUE}\n`);
  assert.equal(set.code, 0, set.output);

  const got = await cli(laptop, ["secret", "get", "API_KEY"]);
  assert.deepEqual([got.code, got.stdout, got.stderr], [0, VALUE, ""]);
  // A command cns secret run starts: its secrets, and no cores.
  const run = await cli(laptop, ["secret", "run", "--", `printf '%s|%s' "$(ulimit -c)" "\${#API_KEY}"`]);
  assert.deepEqual([run.code, run.stdout], [0, `0|${VALUE.length}`], run.output);
  // The daemon makes no cores either, nor what it runs for a paired device, with a secret from it or not.
  const remote = await cli(laptop, ["run", "hub", "--secret", "API_KEY", "--", `printf '%s|%s' "$(ulimit -c)" "\${#API_KEY}"`]);
  assert.deepEqual([remote.code, remote.stdout], [0, `0|${VALUE.length}`], remote.output);
  assert.equal((await cli(laptop, ["run", "hub", "--", "ulimit -c"])).stdout.trim(), "0");
  // While what this test starts itself may make cores.
  if (raised) assert.notEqual(spawnSync("/bin/sh", ["-c", "ulimit -c"], { encoding: "utf8" }).stdout.trim(), "0");

  // The reads, newest first: by what read them, which secret, and the processes that asked.
  const shown = await cli(laptop, ["audit", "--secrets"]);
  assert.equal(shown.code, 0, shown.output);
  const lines = shown.stdout.trimEnd().split("\n");
  assert.match(lines[0]!, /^TIME \(UTC\) +ACTION +RESULT +SECRET +ASKED BY$/);
  assert.deepEqual(lines.slice(1).map((line) => line.split(/ {2,}/).slice(1, 4)), [
    ["secret.read", "released", "home:API_KEY"],
    ["secret.read", "released", "home:API_KEY"],
    ["secret.read", "released", "home:API_KEY"],
  ]);
  assert.match(lines[1]!, /home:API_KEY +cns run --secret <- /);
  assert.match(lines[2]!, /home:API_KEY +cns secret run <- /);
  assert.match(lines[3]!, /home:API_KEY +cns secret get <- /);
  const json = await cli(laptop, ["audit", "--secrets", "--json"]);
  const entries = JSON.parse(json.stdout) as AuditEntry[];
  assert.deepEqual(entries.map((entry) => [entry.action, entry.peer, entry.target, entry.mesh, entry.purpose, entry.outcome]), [
    ["secret.read", "this device", "API_KEY", "home", "remote-run", "released"],
    ["secret.read", "this device", "API_KEY", "home", "run", "released"],
    ["secret.read", "this device", "API_KEY", "home", "get", "released"],
  ]);
  for (const entry of entries) {
    assert.ok(entry.callers!.length >= 2 && entry.callers!.every((caller) => Number.isInteger(caller.pid) && caller.name.length > 0), JSON.stringify(entry.callers));
  }
  // cns audit shows them among what paired devices did.
  assert.match((await cli(laptop, ["audit"])).stdout, /this device +secret\.read +released +home:API_KEY for cns secret get <- /);

  // No entry, no value: with the log one cns does not write to, the read fails and says where.
  const log = path.join(laptop.config!, "audit.log");
  chmodSync(log, 0o644);
  const refused = await cli(laptop, ["secret", "get", "API_KEY"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, "");
  assert.ok(refused.stderr.includes(`Cannot record this read of home:API_KEY in the audit log (${log})`), refused.stderr);
  assert.match(refused.stderr, /The value was not read/);
  const notRun = await cli(laptop, ["secret", "run", "--", "echo ran"]);
  assert.equal(notRun.code, 1);
  assert.equal(notRun.stdout, "");
  chmodSync(log, 0o600);

  // The log holds no value, in any field.
  for (const device of [hub, laptop]) {
    for (const file of ["audit.log", "audit.log.1"]) {
      let text = "";
      try { text = readFileSync(path.join(device.config!, file), "utf8"); } catch { continue; }
      assert.equal(text.includes(VALUE), false, `${device.name}'s ${file} holds the value`);
    }
  }
});
