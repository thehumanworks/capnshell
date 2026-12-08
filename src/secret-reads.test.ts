import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readAuditLog, type AuditEntry } from "./audit.js";
import { askedBy, formatSecretReads } from "./commands/audit-cli.js";
import { openFound, type Found } from "./commands/secret-cli.js";
import { makePrivateDirectory } from "./config.js";
import { generateIdentity } from "./identity.js";
import { firstList, signList, type MeshState } from "./mesh.js";
import { callerChain, chainFrom, MAX_CALLERS, parseProcStat, parsePs } from "./process-chain.js";
import { heldSecrets, keepSecret, sealSecret } from "./secrets.js";
import { ReadNotRecorded, recordedRead, type ReadRecorder } from "./secret-reads.js";
import { secureReady } from "./secure.js";

/** A recorder that keeps its entries, and fails each append while `failing`. */
function recorder(events: string[] = []) {
  const entries: AuditEntry[] = [];
  const state = { failing: false };
  const made: ReadRecorder = {
    append(entry) {
      events.push(`append ${entry.phase === "start" ? "started" : entry.outcome}`);
      if (state.failing) throw new Error("ENOSPC: no space left on device, write");
      entries.push(entry);
    },
    file: "/fake/audit.log",
    callers: () => [{ pid: 30, name: "cns" }, { pid: 20, name: "zsh" }, { pid: 10, name: "Terminal" }],
    now: () => new Date("2026-12-06T19:02:11.000Z"),
    id: () => "read-1",
  };
  return { made, entries, state, events };
}

const request = { purpose: "get", mesh: "home", name: "NPM_TOKEN" };

test("a read is on record before its value is opened, and its outcome after", () => {
  const { made, entries, events } = recorder();
  const value = recordedRead(request, () => { events.push("open"); return "fake-value"; }, made);
  assert.equal(value, "fake-value");
  assert.deepEqual(events, ["append started", "open", "append released"]);
  assert.deepEqual(entries, [
    { start: "2026-12-06T19:02:11.000Z", phase: "start", id: "read-1", peer: "this device", fingerprint: null, action: "secret.read", target: "NPM_TOKEN", mesh: "home", purpose: "get",
      callers: [{ pid: 30, name: "cns" }, { pid: 20, name: "zsh" }, { pid: 10, name: "Terminal" }] },
    { start: "2026-12-06T19:02:11.000Z", end: "2026-12-06T19:02:11.000Z", id: "read-1", peer: "this device", fingerprint: null, action: "secret.read", target: "NPM_TOKEN", mesh: "home", purpose: "get",
      callers: [{ pid: 30, name: "cns" }, { pid: 20, name: "zsh" }, { pid: 10, name: "Terminal" }], outcome: "released" },
  ]);
});

test("no entry, no value: a read the log cannot take never opens the value, and says which log", () => {
  const { made, entries, state, events } = recorder();
  state.failing = true;
  assert.throws(() => recordedRead(request, () => { events.push("open"); return "fake-value"; }, made), (error: unknown) => {
    assert.ok(error instanceof ReadNotRecorded);
    assert.equal(error.message, "Cannot record this read of home:NPM_TOKEN in the audit log (/fake/audit.log): ENOSPC: no space left on device, write. The value was not read: cns reads a secret here only once the read is on record.");
    return true;
  });
  assert.deepEqual(events, ["append started"]);
  assert.deepEqual(entries, []);
});

test("a value that does not open is refused, on record with why, and the error goes on", () => {
  const { made, entries } = recorder();
  assert.throws(() => recordedRead(request, () => { throw new Error("NPM_TOKEN in home was set by both laptop and studio."); }, made), /set by both laptop and studio/);
  assert.deepEqual(entries.map((entry) => [entry.phase ?? entry.outcome, entry.error]), [["start", undefined], ["refused", "NPM_TOKEN in home was set by both laptop and studio."]]);
});

test("a log that fails after the value was opened still hands the value over: its started entry stands alone", () => {
  const { made, entries, state } = recorder();
  assert.equal(recordedRead(request, () => { state.failing = true; return "fake-value"; }, made), "fake-value");
  assert.deepEqual(entries.map((entry) => entry.phase), ["start"]);
  assert.match(formatSecretReads(entries), /may have been released/);
});

/** This device, a mesh home it alone is in, and a configuration folder in a temporary one. */
async function device(t: TestContext) {
  await secureReady();
  const folder = mkdtempSync(path.join(os.tmpdir(), "cns-secret-reads-"));
  const saved = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = path.join(folder, ".cns");
  makePrivateDirectory(process.env.CNS_CONFIG_DIR);
  t.after(() => {
    if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved;
    rmSync(folder, { recursive: true, force: true });
  });
  const self = generateIdentity();
  const list = firstList("home", { key: self.publicKey, name: "laptop" }, Date.now());
  const state: MeshState = { name: "home", admin: self.publicKey, allow: [], signed: signList(list, self), list };
  const set = (name: string, value: string) => {
    keepSecret(sealSecret(self, { mesh: "home", admin: self.publicKey, name, version: 1, setAt: new Date().toISOString() }, new TextEncoder().encode(value)));
    const copies = heldSecrets(self.publicKey, [state]).filter(({ record }) => record.name === name);
    return { state, name, copies } satisfies Found;
  };
  return { self, set, log: path.join(process.env.CNS_CONFIG_DIR, "audit.log") };
}

test("openFound: each read of a value here is in this device's audit log, by purpose, secret and callers, never with the value", async (t) => {
  const { self, set, log } = await device(t);
  const found = set("API_KEY", "fake-secret-value-123");
  for (const purpose of ["get", "run", "remote-run", "tool", "inject", "send"] as const) {
    assert.equal(Buffer.from(await openFound(self, found, { purpose })).toString(), "fake-secret-value-123");
  }
  const entries = readAuditLog(log);
  assert.equal(entries.length, 12);
  assert.deepEqual(entries.map((entry) => entry.purpose), ["get", "get", "run", "run", "remote-run", "remote-run", "tool", "tool", "inject", "inject", "send", "send"]);
  for (const entry of entries) {
    assert.equal(entry.action, "secret.read");
    assert.equal(entry.target, "API_KEY");
    assert.equal(entry.mesh, "home");
    assert.equal(entry.callers![0]!.pid, process.pid);
    assert.equal(entry.callers![1]?.pid, process.ppid);
  }
  assert.equal(readFileSync(log, "utf8").includes("fake-secret-value-123"), false);
});

// Windows has no mode bits to open the log to others with; there an ACL keeps it private.
test("openFound: with the audit log unusable the read fails, names the log, and gives no value", { skip: process.platform === "win32" ? "chmod cannot open a file to others on Windows" : false }, async (t) => {
  const { self, set, log } = await device(t);
  const found = set("API_KEY", "fake-secret-value-456");
  await openFound(self, found, { purpose: "get" });
  // A log others may read is one cns does not write to.
  chmodSync(log, 0o644);
  await assert.rejects(openFound(self, found, { purpose: "get" }), (error: unknown) => {
    assert.ok(error instanceof ReadNotRecorded);
    assert.ok(error.message.startsWith(`Cannot record this read of home:API_KEY in the audit log (${log}): The audit log must be a private file`), error.message);
    assert.equal(error.message.includes("fake-secret-value-456"), false);
    return true;
  });
  chmodSync(log, 0o600);
  assert.equal(readAuditLog(log).length, 2);
});

test("openFound: a secret two members set is refused, and the refusal is on record", async (t) => {
  const { self, set, log } = await device(t);
  const found = set("API_KEY", "fake-secret-value-789");
  await assert.rejects(openFound(self, { ...found, copies: [found.copies[0]!, found.copies[0]!] }, { purpose: "run" }), /API_KEY in home was set by both/);
  assert.deepEqual(readAuditLog(log).map((entry) => entry.phase ?? entry.outcome), ["start", "refused"]);
});

test("the chain of callers: names as the system gives them, bounded, and unknown where it gives none", () => {
  assert.deepEqual(parseProcStat("4242 (my (odd) name) S 17 4242 4242 0 -1"), { name: "my (odd) name", ppid: 17 });
  assert.deepEqual(parseProcStat("1 () S 0 1 1"), { name: "unknown", ppid: 0 });
  assert.equal(parseProcStat("garbage"), undefined);
  const table = parsePs("  1     0 /sbin/launchd\n 500   1 /Applications/Utilities/Terminal.app/Contents/MacOS/Terminal\n 501 500 -zsh\n 777 501 /usr/local/bin/my tool\n");
  assert.deepEqual(table.get(777), { ppid: 501, name: "my tool" });
  assert.deepEqual(table.get(500), { ppid: 1, name: "Terminal" });
  assert.deepEqual(chainFrom(777, (pid) => table.get(pid)).map(({ name }) => name), ["my tool", "-zsh", "Terminal", "launchd"]);
  // A process the system tells nothing of ends the chain as unknown; a loop or a long chain is cut.
  assert.deepEqual(chainFrom(9, () => undefined), [{ pid: 9, name: "unknown" }]);
  assert.equal(chainFrom(5, (pid) => ({ name: "loop", ppid: pid === 5 ? 6 : 5 })).length, 2);
  assert.equal(chainFrom(1000, (pid) => ({ name: "deep", ppid: pid - 1 })).length, MAX_CALLERS);
  assert.deepEqual(callerChain("win32", 40, 30), [{ pid: 40, name: path.win32.basename(process.execPath).replace(/\.exe$/i, "") }, { pid: 30, name: "unknown" }]);
});

test("the chain of callers of this process, found without a shell and in bounded time", { skip: process.platform === "win32" }, () => {
  const began = Date.now();
  const chain = callerChain();
  assert.ok(Date.now() - began < 2500);
  assert.equal(chain[0]!.pid, process.pid);
  assert.equal(chain[1]!.pid, process.ppid);
  assert.ok(chain.length <= MAX_CALLERS);
  assert.ok(chain.every(({ name }) => name.length > 0 && name.length <= 64));
});

test("cns audit --secrets: when, how it ended, which secret, and who asked, nearest first", () => {
  const base = { start: "2026-12-06T19:02:11.000Z", peer: "this device", fingerprint: null, action: "secret.read", target: "NPM_TOKEN", mesh: "home" } as const;
  const callers = [{ pid: 30, name: "bun" }, { pid: 20, name: "zsh" }, { pid: 10, name: "Terminal" }];
  assert.equal(askedBy({ ...base, purpose: "run", callers }), "cns secret run <- zsh <- Terminal");
  assert.equal(askedBy({ ...base, purpose: "tool", callers: [{ pid: 3, name: "cns" }, { pid: 1, name: "launchd" }] }), "cns daemon, for a paired device's program <- launchd");
  assert.equal(formatSecretReads([
    { ...base, end: base.start, purpose: "run", callers, outcome: "released" },
    { ...base, target: "PROD_DB", purpose: "get", callers, outcome: "refused", error: "PROD_DB in home was set by both a and b." },
    { ...base, phase: "start", id: "x", purpose: "remote-run", callers },
  ]), [
    "TIME (UTC)           ACTION       RESULT                  SECRET          ASKED BY",
    "2026-12-06 19:02:11  secret.read  released                home:NPM_TOKEN  cns secret run <- zsh <- Terminal",
    "2026-12-06 19:02:11  secret.read  refused                 home:PROD_DB    cns secret get <- zsh <- Terminal (PROD_DB in home was set by both a and b.)",
    "2026-12-06 19:02:11  secret.read  may have been released  home:NPM_TOKEN  cns run --secret <- zsh <- Terminal",
  ].join("\n"));
});
