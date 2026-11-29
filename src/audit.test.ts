import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { auditLog, followAuditLog, readAuditLog, type AuditEntry } from "./audit.js";
import { audit, formatAudit, sinceTime } from "./commands/audit-cli.js";
import { launchCli } from "./test-support.js";

const posix = process.platform !== "win32";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for `ready`, checking every few milliseconds, for at most 10 seconds. */
async function until(ready: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; !ready(); await pause(5)) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}.`);
  }
}

function directory(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cns-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const entry = (fields: Partial<AuditEntry> = {}): AuditEntry => ({
  start: "2026-11-28T10:00:00.000Z", peer: "laptop", fingerprint: "k7qm-3h2x-aaaa-bbbb-cccc-dddd", action: "run", target: "make test", ...fields,
});

test("the audit log appends one JSON line per entry to a file only its owner can read", (t) => {
  const file = path.join(directory(t), "audit.log");
  const reports: string[] = [];
  const write = auditLog({ file, report: (message) => reports.push(message) });
  write(entry({ end: "2026-11-28T10:00:02.000Z", exitCode: 0 }));
  write(entry({ action: "file.read", target: "/etc/hosts" }));
  const lines = readFileSync(file, "utf8").split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[2], "");
  assert.deepEqual(JSON.parse(lines[1]!), entry({ action: "file.read", target: "/etc/hosts" }));
  assert.deepEqual(readAuditLog(file).map((logged) => logged.action), ["run", "file.read"]);
  if (posix) assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(reports, []);
  // A value too long for a line is cut short, and marked.
  write(entry({ target: "x".repeat(10_000) }));
  assert.equal(readAuditLog(file).at(-1)!.target, `${"x".repeat(8192)}...`);
  // A line cut short, as by a crash while it was written, is skipped, and the next entry starts a line of its own.
  writeFileSync(file, '{"start":"2026', { flag: "a" });
  write(entry({ target: "after" }));
  assert.deepEqual(readAuditLog(file).map((logged) => logged.target), ["make test", "/etc/hosts", `${"x".repeat(8192)}...`, "after"]);
});

test("the audit log moves to audit.log.1 at its size cap, so the two never grow past twice it", (t) => {
  const file = path.join(directory(t), "audit.log");
  const maxBytes = 1000;
  const write = auditLog({ file, maxBytes, report: (message) => assert.fail(message) });
  for (let index = 0; index < 40; index++) write(entry({ target: `command ${index}` }));
  assert.ok(existsSync(`${file}.1`));
  for (const name of [file, `${file}.1`]) {
    assert.ok(statSync(name).size <= maxBytes, `${name} is ${statSync(name).size} bytes`);
    if (posix) assert.equal(statSync(name).mode & 0o777, 0o600);
  }
  // The newest entries are kept, in order; the oldest went with the earlier rotations.
  const kept = readAuditLog(file).map((logged) => Number(logged.target.split(" ")[1]));
  assert.ok(kept.length > 4 && kept.length < 40);
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, index) => 40 - kept.length + index));
});

test("a log that cannot be written is reported once until it can, and never fails the caller", (t) => {
  const dir = directory(t);
  const reports: string[] = [];
  const gone = path.join(dir, "gone");
  const missing = auditLog({ file: path.join(gone, "audit.log"), report: (message) => reports.push(message) });
  for (let index = 0; index < 3; index++) missing(entry());
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /^Cannot write the audit log, so what paired devices do here goes unrecorded until it can be written \(reported once until then\): /);
  // Once a write works, the next failure is reported again.
  mkdirSync(gone);
  missing(entry());
  assert.equal(reports.length, 1);
  rmSync(gone, { recursive: true });
  missing(entry());
  missing(entry());
  assert.equal(reports.length, 2);
  if (!posix) return;
  // Not to a file others can read, and not through a link.
  const shared = path.join(dir, "shared.log");
  writeFileSync(shared, "");
  chmodSync(shared, 0o644);
  const refused: string[] = [];
  auditLog({ file: shared, report: (message) => refused.push(message) })(entry());
  assert.equal(readFileSync(shared, "utf8"), "");
  assert.match(refused[0]!, new RegExp(`must be a private file owned by your user: ${shared}\\. To make it one, run: chmod 600 ${shared}$`));
  assert.throws(() => readAuditLog(shared), /To make it one, run: chmod 600/);
  const link = path.join(dir, "link.log");
  symlinkSync(shared, link);
  const linked: string[] = [];
  auditLog({ file: link, report: (message) => linked.push(message) })(entry());
  assert.equal(linked.length, 1);
  assert.equal(readFileSync(shared, "utf8"), "");
});

test("cns audit prints the newest entries first, filtered by peer and time, as a table or JSON", (t) => {
  const dir = directory(t);
  const saved = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = dir;
  t.after(() => { if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved; });
  const printed: string[] = [];
  const errors: string[] = [];
  t.mock.method(console, "log", (text: string) => printed.push(text));
  t.mock.method(console, "error", (text: string) => errors.push(text));
  const run = (options: Parameters<typeof audit>[0]) => { printed.length = 0; errors.length = 0; audit(options); return printed.join("\n"); };

  assert.equal(run({}), "");
  assert.match(errors[0]!, /^Nothing recorded yet in .*audit\.log: the daemon records there what paired devices do on this device\.$/);
  const hour = 3_600_000;
  const at = (ms: number) => new Date(Date.now() - ms).toISOString();
  const write = auditLog({ file: path.join(dir, "audit.log") });
  // A command's start line and the one that ends it share an id; cns audit shows the end alone.
  const made = { start: at(3 * hour), id: "made-run", cwd: "/srv/app", secrets: ["home:NPM_TOKEN"], variables: ["OPENAI_API_KEY"] };
  write(entry({ ...made, phase: "start" }));
  write(entry({ ...made, end: at(3 * hour - 2000), exitCode: 0 }));
  write(entry({ start: at(2 * hour), peer: "studio", fingerprint: "zzzz", action: "session.start", target: "build", command: "npm run dev" }));
  write(entry({ start: at(hour), action: "file.read", target: "/etc/shadow", error: "Permission denied: files not granted to laptop." }));
  // Still running, or its daemon stopped before it ended: only its start is there.
  write(entry({ start: at(hour / 2), id: "sleeping", target: "sleep 9999", phase: "start" }));
  // A device chose the target: control, bidi and other format characters cannot make it read as something else.
  write(entry({ start: at(1000), end: at(0), action: "terminal", target: "(login shell)\u001b]0;pwned\u0007 rm -rf \u202Etxt.sh\u2066\u200F\u2028", exitCode: null, signal: "SIGHUP" }));

  const table = run({}).split("\n");
  assert.match(table[0]!, /^STARTED \(UTC\) +PEER +ACTION +RESULT +TARGET$/);
  assert.match(table[1]!, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d +laptop +terminal +killed by SIGHUP after 1s +\(login shell\)\?\]0;pwned\? rm -rf \?txt\.sh\?\?\?$/);
  assert.match(table[2]!, /laptop +run +no end recorded +sleep 9999$/);
  assert.match(table[3]!, /laptop +file\.read +failed +\/etc\/shadow: Permission denied: files not granted to laptop\.$/);
  assert.match(table[4]!, /studio +session\.start +ok +build: npm run dev$/);
  assert.match(table[5]!, /laptop +run +exited 0 after 2s +make test \(in \/srv\/app\) with secrets home:NPM_TOKEN and variables OPENAI_API_KEY$/);
  assert.equal(table.length, 6, "a command that ended is shown once");

  assert.deepEqual(JSON.parse(run({ json: true, peer: "studio" })).map((logged: AuditEntry) => logged.target), ["build"]);
  assert.deepEqual(JSON.parse(run({ json: true, peer: "zzzz" })).map((logged: AuditEntry) => logged.peer), ["studio"]);
  assert.deepEqual(JSON.parse(run({ json: true })).filter((logged: AuditEntry) => logged.action === "run").map((logged: AuditEntry) => [logged.target, logged.phase]),
    [["sleep 9999", "start"], ["make test", undefined]]);
  assert.equal(JSON.parse(run({ json: true, since: "90m" })).length, 3);
  assert.equal(JSON.parse(run({ json: true, limit: "1" }))[0].action, "terminal");
  // What JSON leaves as it is, it prints escaped, and it reads back the same.
  const raw = run({ json: true, limit: "1" });
  assert.ok(!/[\u202e\u2066\u200f\u2028]/.test(raw) && raw.includes("\\u202e") && raw.includes("\\u2028"), raw);
  assert.equal(JSON.parse(raw)[0].target, "(login shell)\u001b]0;pwned\u0007 rm -rf \u202etxt.sh\u2066\u200f\u2028");
  assert.deepEqual(JSON.parse(run({ json: true, peer: "nobody" })), []);
  assert.equal(run({ peer: "nobody" }), "");
  assert.match(errors[0]!, /No entries match\. Run cns audit without --peer and --since/);
  assert.throws(() => audit({ limit: "0" }), /--limit takes a number of entries, such as 100\./);
  assert.throws(() => audit({ since: "yesterday" }), /--since takes a time ago, such as 30m, 2h or 7d/);
});

test("--since takes a time ago or a date", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  assert.equal(sinceTime("30m", now), now - 30 * 60_000);
  assert.equal(sinceTime("2d", now), now - 2 * 86_400_000);
  assert.equal(sinceTime("45s", now), now - 45_000);
  assert.equal(sinceTime("2026-11-28T09:00Z", now), Date.parse("2026-11-28T09:00Z"));
  assert.throws(() => sinceTime("1w", now), /--since takes/);
  assert.equal(formatAudit([]).split("\n").length, 1);
  // A move shows both its names.
  assert.match(formatAudit([{ start: "2026-11-29T10:00:00.000Z", peer: "laptop", fingerprint: null, action: "file.move", target: "/home/me/a.txt", to: "/home/me/b.txt" }]).split("\n")[1]!,
    /laptop +file\.move +ok +\/home\/me\/a\.txt -> \/home\/me\/b\.txt$/);
});

test("following the audit log gives each new entry once, holds a line back until it ends, and goes on across rotation, removal and a log cut short", async (t) => {
  const file = path.join(directory(t), "audit.log");
  const write = auditLog({ file, maxBytes: 1000, report: (message) => assert.fail(message) });
  write(entry({ target: "before" }));
  const batches: string[][] = [];
  const seen = () => batches.flat();
  const stop = new AbortController();
  t.after(() => stop.abort());
  const following = followAuditLog(file, (entries) => { batches.push(entries.map((logged) => logged.target)); }, { intervalMs: 10, signal: stop.signal });
  following.catch(() => {});
  await until(() => batches.length > 0, "the entries already there");
  assert.deepEqual(batches, [["before"]]);
  write(entry({ target: "new" }));
  await until(() => seen().includes("new"), "a new entry");

  // A line is held back until its newline is written.
  const slow = JSON.stringify(entry({ target: "slow" }));
  appendFileSync(file, slow.slice(0, 20));
  await pause(50);
  appendFileSync(file, slow.slice(20));
  await pause(50);
  assert.deepEqual(seen(), ["before", "new"]);
  appendFileSync(file, "\n");
  await until(() => seen().includes("slow"), "the line once it ends");

  // Past its size cap the log moves to audit.log.1 between two looks: what went to it after the first comes first.
  const rotated: string[] = [];
  while (!existsSync(`${file}.1`)) {
    rotated.push(`rotated ${rotated.length}`);
    write(entry({ target: rotated.at(-1) }));
  }
  write(entry({ target: "after the move" }));
  await until(() => seen().includes("after the move"), "the entries across the move");

  // Removed and written again, replaced by another file, and cut short in place: each read from its start.
  // A line the old log ends without, as when a write was cut short, does not take the new log's first with it.
  appendFileSync(file, '{"start":"2026');
  await pause(50);
  rmSync(file);
  write(entry({ target: "recreated" }));
  await until(() => seen().includes("recreated"), "a log created again");
  writeFileSync(`${file}.new`, `${JSON.stringify(entry({ target: "replaced" }))}\n${JSON.stringify(entry({ target: "replaced too" }))}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
  await until(() => seen().includes("replaced too"), "a log replaced by another file");
  writeFileSync(file, "");
  write(entry({ target: "cut" }));
  await until(() => seen().includes("cut"), "a log cut short");
  assert.deepEqual(seen(), ["before", "new", "slow", ...rotated, "after the move", "recreated", "replaced", "replaced too", "cut"]);
  stop.abort();
  await following;

  if (!posix) return;
  // A log that others can read is not followed: the error says how to make it private.
  chmodSync(file, 0o644);
  await assert.rejects(followAuditLog(file, () => {}, { intervalMs: 10 }), new RegExp(`must be a private file owned by your user: ${file}\\. To make it one, run: chmod 600 ${file}$`));
});

test("cns audit --follow prints the entries that match, oldest first, then each new one as it is written: a table, or one JSON object a line", async (t) => {
  const dir = directory(t);
  const write = auditLog({ file: path.join(dir, "audit.log") });
  // A backlog of short rows only.
  write(entry({ start: "2026-11-28T09:00:00.000Z", target: "older" }));
  write(entry({ peer: "studio", fingerprint: "zzzz", target: "elsewhere" }));
  write(entry({ action: "file.read", target: "newest" }));
  const env = { CNS_CONFIG_DIR: dir };
  const table = launchCli(t, ["audit", "--follow", "--peer", "laptop"], { env });
  const json = launchCli(t, ["audit", "--follow", "--json", "--limit", "1"], { env });
  const since = launchCli(t, ["audit", "--follow", "--json", "--since", "2026-11-28T09:30:00Z"], { env });
  await table.waitFor("newest\n");
  await json.waitFor("\n");
  await since.waitFor("newest");

  // A command's line as it starts and its line as it ends, around other lines; a device chose the text.
  const running = { id: "live", target: "sleep 3\u001b]0;pwned\u0007\u009b2J\u202e\u2028" };
  write(entry({ ...running, phase: "start" }));
  write(entry({ peer: "studio", fingerprint: "zzzz", target: "not laptop" }));
  write(entry({ action: "session.attach", target: "build" }));
  write(entry({ start: "2026-11-28T09:00:00.000Z", peer: "studio", fingerprint: "zzzz", target: "before --since" }));
  write(entry({ ...running, end: "2026-11-28T10:00:03.000Z", exitCode: 0 }));
  await table.waitFor("exited 0 after 3s");
  await until(() => json.stdout.split("\n").length === 7 && since.stdout.split("\n").length === 7, "six JSON lines from each");

  const rows = table.stdout.split("\n");
  assert.match(rows[0]!, /^STARTED \(UTC\) +PEER +ACTION +RESULT +TARGET$/);
  assert.match(rows[1]!, /^2026-11-28 09:00:00 +laptop +run +ok +older$/);
  assert.match(rows[2]!, /^2026-11-28 10:00:00 +laptop +file\.read +ok +newest$/);
  assert.match(rows[3]!, /^2026-11-28 10:00:00 +laptop +run +started +sleep 3/);
  assert.match(rows[4]!, /^2026-11-28 10:00:00 +laptop +session\.attach +ok +build$/);
  assert.match(rows[5]!, /^2026-11-28 10:00:00 +laptop +run +exited 0 after 3s +sleep 3/);
  // Rows printed later line up with the first ones.
  const column = rows[0]!.indexOf("TARGET");
  assert.deepEqual(rows.map((row) => row.slice(column)), ["TARGET", "older", "newest", "sleep 3?]0;pwned??2J??", "build", "sleep 3?]0;pwned??2J??", ""]);
  // As cns audit --json prints them, but one a line, and what JSON leaves as it is escaped.
  assert.ok(!/[\u009b\u202e\u2028]/.test(json.stdout) && json.stdout.includes("\\u009b2J\\u202e\\u2028"), json.stdout);
  const targets = (output: string) => output.trim().split("\n").map((line) => { const logged = JSON.parse(line) as AuditEntry; return [logged.target, logged.phase]; });
  assert.deepEqual(targets(json.stdout), [["newest", undefined], [running.target, "start"], ["not laptop", undefined], ["build", undefined], ["before --since", undefined], [running.target, undefined]]);
  // --since keeps what ended, or started, since then: in the backlog and as they come.
  assert.deepEqual(targets(since.stdout), [["elsewhere", undefined], ["newest", undefined], [running.target, "start"], ["not laptop", undefined], ["build", undefined], [running.target, undefined]]);

  for (const follow of [table, json, since]) follow.child.kill();
  await Promise.all([table.exited, json.exited, since.exited]);
});

test("cns audit --follow ends on SIGINT, SIGTERM and SIGHUP, and once what reads its output has gone", async (t) => {
  const dir = directory(t);
  const env = { CNS_CONFIG_DIR: dir };
  // Windows sends none of these to a program; Ctrl-C ends it there as it ends any, and a closed pipe as below.
  for (const signal of posix ? ["SIGINT", "SIGTERM", "SIGHUP"] as const : []) {
    const follow = launchCli(t, ["audit", "--follow"], { env });
    await follow.waitFor("TARGET\n");
    follow.child.kill(signal);
    await follow.exited;
    assert.equal(follow.child.signalCode, signal);
  }
  // As under | head, or a cns run that was cancelled: the next entry finds its output closed, and it ends as SIGPIPE would.
  const follow = launchCli(t, ["audit", "--follow"], { env });
  await follow.waitFor("TARGET\n");
  follow.child.stdout.destroy();
  auditLog({ file: path.join(dir, "audit.log") })(entry());
  assert.equal(await follow.exited, 141);
});
