import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, chown, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Terminal as Screen } from "@xterm/headless";
import { globFiles, hashFile, openRegular, partName } from "./files.js";
import {
  FINISHED_SESSION_MS, MAX_EXEC_CHUNK_BYTES, MAX_FILE_CHUNK_BYTES, MAX_FORKS, MAX_NAMED_PTYS, MAX_OUTPUT_BYTES, MAX_PTY_BACKLOG_BYTES, MAX_PTY_INPUT_BYTES, MAX_SCREEN_HISTORY,
  MAX_TIMEOUT_MS, MAX_WRITE_BYTES, HANDLES_REVOKED, PtyRegistry, ShellApi, concealing, type ExecInput, type ExecSink, type PtyExit,
} from "./shell.js";

async function temporaryDirectory(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-files-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Records exec output in order and can delay acknowledgements to exercise flow control. */
class RecordingSink implements ExecSink {
  chunks: { stream: "stdout" | "stderr"; data: Uint8Array }[] = [];
  delayMs = 0;
  failAfter = Infinity;
  async output(stream: "stdout" | "stderr", data: Uint8Array) {
    if (this.chunks.length >= this.failAfter) throw new Error("sink gave up");
    this.chunks.push({ stream, data: data.slice() });
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
  }
  text(stream?: "stdout" | "stderr") {
    return new TextDecoder().decode(Buffer.concat(this.chunks.filter((chunk) => !stream || chunk.stream === stream).map((chunk) => chunk.data)));
  }
}

const windows = process.platform === "win32";
function apiFor(t: TestContext) {
  const api = new ShellApi();
  t.after(() => api[Symbol.dispose]());
  return api;
}

/** Named sessions belong to the registry, which outlives each connection's ShellApi. */
function registryFor(t: TestContext, options?: ConstructorParameters<typeof PtyRegistry>[0]) {
  const registry = new PtyRegistry(options);
  t.after(() => registry[Symbol.dispose]());
  const connect = () => {
    const api = new ShellApi(registry);
    t.after(() => api[Symbol.dispose]());
    return api;
  };
  return { registry, connect };
}

test("reports the native runtime and shell", (t) => {
  const info = apiFor(t).info();
  assert.equal(info.platform, process.platform);
  assert.equal(info.shell, windows ? "PowerShell" : "Bash");
  assert.equal(info.cwd, os.homedir());
});

test("captures stdout, stderr and exit status", async (t) => {
  const result = await apiFor(t).run(windows
    ? "[Console]::Write('out'); [Console]::Error.Write('err'); exit 7"
    : "printf out; printf err >&2; exit 7");
  assert.equal(result.stdout, "out");
  assert.equal(result.stderr, "err");
  assert.equal(result.exitCode, 7);
  assert.equal(result.timedOut, false);
});

test("PowerShell errors are text, not CLIXML", { skip: !windows }, async (t) => {
  const result = await apiFor(t).run("Write-Error 'capnweb-test-error'; exit 3");
  assert.match(result.stderr, /capnweb-test-error/);
  assert.doesNotMatch(result.stderr, /CLIXML|<Objs/);
  assert.equal(result.exitCode, 3);
});

test("preserves Unicode and quoting", async (t) => {
  const result = await apiFor(t).run(windows
    ? "[Console]::Write('héllo 漢字 ''quoted''')"
    : `printf '%s' "héllo 漢字 'quoted'"`);
  assert.equal(result.stdout, "héllo 漢字 'quoted'");
  assert.equal(result.exitCode, 0);
});

test("uses a requested working directory, including spaces", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "capnweb test "));
  try {
    const result = await apiFor(t).run(windows ? "[Console]::Write((Get-Location).Path)" : "pwd", { cwd: dir });
    // macOS may canonicalize /var to /private/var when starting Bash.
    assert.equal(await realpath(result.stdout.trim()), await realpath(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commands have no deadline by default or with timeoutMs zero", async (t) => {
  const api = apiFor(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const command = windows ? "[Console]::Write('unlimited')" : "printf unlimited";
  const results = Promise.all([api.run(command), api.run(command, { timeoutMs: 0 })]);
  // Advance application timers by a day before handling child-process output.
  // A hidden 30-second deadline would kill the command and set timedOut.
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  for (const result of await results) {
    assert.equal(result.stdout, "unlimited");
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
  }
});

test("accepts optional deadlines well beyond the old five-minute cap", async (t) => {
  const api = apiFor(t);
  const command = windows ? "[Console]::Write('extended')" : "printf extended";
  for (const timeoutMs of [3_600_000, MAX_TIMEOUT_MS]) {
    const result = await api.run(command, { timeoutMs });
    assert.equal(result.stdout, "extended");
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
  }
});

test("times out commands only when a deadline is explicitly supplied", async (t) => {
  const result = await apiFor(t).run(windows ? "Start-Sleep -Seconds 10" : "sleep 10", { timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.ok(result.elapsedMs < 8000);
});

test("limits captured output to 1 MiB", async (t) => {
  const count = MAX_OUTPUT_BYTES + 100;
  const result = await apiFor(t).run(windows
    ? `[Console]::Write(('x' * ${count}))`
    : `head -c ${count} /dev/zero | tr '\\0' x`);
  assert.equal(result.exitCode, 0);
  assert.equal(Buffer.byteLength(result.stdout), MAX_OUTPUT_BYTES);
  assert.equal(result.truncated, true);
});

test("validates commands, paths and timeout bounds", async (t) => {
  const api = apiFor(t);
  await assert.rejects(api.run(""), /Command/);
  await assert.rejects(api.run("x".repeat(8193)), /Command/);
  await assert.rejects(api.run("echo test", { timeoutMs: -1 }), /timeoutMs/);
  await assert.rejects(api.run("echo test", { timeoutMs: MAX_TIMEOUT_MS + 1 }), /timeoutMs/);
  await assert.rejects(api.run("echo test", { cwd: "relative" }), /absolute/);
  await assert.rejects(api.run("echo test", { cwd: path.join(os.tmpdir(), "capnweb-no-such-directory", "absent") }), /ENOENT/);
});

test("disposal kills in-flight commands and disallows new ones", async () => {
  const api = new ShellApi();
  const pending = api.run(windows ? "Start-Sleep -Seconds 10" : "sleep 10");
  api[Symbol.dispose]();
  const result = await pending;
  assert.ok(result.elapsedMs < 8000);
  await assert.rejects(api.run("echo test"), /closed/);
});


test("releasing a fork kills its commands only, and closing the shell closes its forks", async () => {
  const api = new ShellApi();
  const sleep = windows ? "Start-Sleep -Seconds 10" : "sleep 10";
  const fork = api.fork();
  assert.throws(() => fork.fork(), /cannot fork/);
  const [forked, own] = [fork.run(sleep), api.run(windows ? "Start-Sleep -Milliseconds 300; [Console]::Write('kept')" : "sleep 0.3; printf kept")];
  fork[Symbol.dispose]();
  assert.ok((await forked).elapsedMs < 8000);
  await assert.rejects(fork.run("echo test"), /closed/);
  assert.equal((await own).stdout, "kept");

  const forks = Array.from({ length: MAX_FORKS }, () => api.fork());
  assert.throws(() => api.fork(), /Too many forked shells/);
  forks.pop()![Symbol.dispose]();
  const last = api.fork();
  const pending = last.run(sleep);
  api[Symbol.dispose]();
  assert.ok((await pending).elapsedMs < 8000);
  await assert.rejects(forks[0]!.run("echo test"), /closed/);
  assert.throws(() => api.fork(), /closed/);
});

test("exec streams stdout and stderr in order, chunked, with the exit status", async (t) => {
  const sink = new RecordingSink();
  const result = await apiFor(t).exec(sink, windows
    ? "[Console]::Write('one'); [Console]::Error.Write('two'); [Console]::Write('three'); exit 5"
    : "printf one; printf two >&2; printf three; exit 5");
  assert.equal(result.exitCode, 5);
  assert.equal(result.timedOut, false);
  assert.equal(sink.text("stdout"), "onethree");
  assert.equal(sink.text("stderr"), "two");
  assert.ok(sink.chunks.every((chunk) => chunk.data.byteLength <= MAX_EXEC_CHUNK_BYTES));
  assert.ok(!("stdout" in result), "exec leaves the output to the sink");
});

test("exec has no output cap, splits large writes and waits for each acknowledgement", { skip: windows }, async (t) => {
  const count = MAX_OUTPUT_BYTES + 4096;
  const sink = new RecordingSink();
  sink.delayMs = 1;
  const result = await apiFor(t).exec(sink, `head -c ${count} /dev/zero | tr '\\0' x`);
  assert.equal(result.exitCode, 0);
  assert.equal(Buffer.byteLength(sink.text()), count);
  assert.ok(sink.chunks.length > 1);
  assert.ok(sink.chunks.every((chunk) => chunk.data.byteLength <= MAX_EXEC_CHUNK_BYTES));
});

test("exec kills the command when the sink fails, and times out like run", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const failing = new RecordingSink();
  failing.failAfter = 1;
  const started = Date.now();
  await assert.rejects(api.exec(failing, "while :; do printf line; sleep 0.05; done"), /sink gave up/);
  assert.ok(Date.now() - started < 8000);
  const sink = new RecordingSink();
  const result = await api.exec(sink, "printf started; sleep 10", { timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.equal(sink.text(), "started");
  await assert.rejects(async () => { await api.exec(undefined as unknown as ExecSink, "true"); }, /sink is required/);
  await assert.rejects(api.exec(sink, ""), /Command/);
});

/** Hands exec its input in the given chunks, then ends it; records how many reads were asked for. */
class ScriptedInput implements ExecInput {
  reads = 0;
  constructor(private chunks: (Uint8Array | string | null | (() => never))[]) {}
  async read(): Promise<Uint8Array | null> {
    this.reads++;
    const next = this.chunks.shift();
    if (typeof next === "function") return next();
    if (typeof next === "string") return new TextEncoder().encode(next);
    return next ?? null;
  }
}

test("exec feeds standard input from its input, then ends it; without one, input is closed", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const sink = new RecordingSink();
  const result = await api.exec(sink, "tr a-z A-Z; printf ' [%s]' \"$(cat)\"", {}, new ScriptedInput(["hello ", "world"]));
  assert.equal(result.exitCode, 0);
  assert.equal(sink.text(), "HELLO WORLD []");
  const closed = new RecordingSink();
  assert.equal((await api.exec(closed, "cat; printf done")).exitCode, 0);
  assert.equal(closed.text(), "done");
  // Large input arrives whole, in order, through the pipe's flow control.
  const big = Buffer.alloc(MAX_EXEC_CHUNK_BYTES * 8 + 3, "y");
  const parts = Array.from({ length: Math.ceil(big.length / MAX_EXEC_CHUNK_BYTES) }, (_, index) => big.subarray(index * MAX_EXEC_CHUNK_BYTES, (index + 1) * MAX_EXEC_CHUNK_BYTES));
  const counted = new RecordingSink();
  await api.exec(counted, "wc -c | tr -d ' '", {}, new ScriptedInput(parts.map((part) => new Uint8Array(part))));
  assert.equal(counted.text().trim(), String(big.length));
});

test("exec ends without the rest of its input, and an input that fails or misbehaves kills the command", { skip: windows }, async (t) => {
  const api = apiFor(t);
  // The command exits without reading; an input that never answers does not hold the call.
  const stalled: ExecInput = { read: () => new Promise<null>(() => {}) };
  const started = Date.now();
  assert.equal((await api.exec(new RecordingSink(), "exit 3", {}, stalled)).exitCode, 3);
  assert.ok(Date.now() - started < 5000);
  const early = new RecordingSink();
  assert.equal((await api.exec(early, "head -c 3", {}, new ScriptedInput(["abcdef", "more", "and more"]))).exitCode, 0);
  assert.equal(early.text(), "abc");
  await assert.rejects(api.exec(new RecordingSink(), "cat; sleep 10", {}, new ScriptedInput(["x", () => { throw new Error("input gave up"); }])), /input gave up/);
  await assert.rejects(api.exec(new RecordingSink(), "cat; sleep 10", {}, new ScriptedInput([new Uint8Array(MAX_EXEC_CHUNK_BYTES + 1)])), /at most/);
  await assert.rejects(api.exec(new RecordingSink(), "cat; sleep 10", {}, { read: async () => "text" as never }), /Uint8Array/);
  await assert.rejects(async () => { await api.exec(new RecordingSink(), "true", {}, 5 as never); }, /input must be/);
});

test("releasing a shell settles exec while its sink has not answered", { skip: windows }, async () => {
  const api = new ShellApi();
  const stalled: ExecSink = { output: () => new Promise<void>(() => {}) };
  const pending = api.exec(stalled, "printf output; sleep 30");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  api[Symbol.dispose]();
  const result = await pending;
  assert.ok(Date.now() - started < 8000);
  assert.ok(result.signal !== null || result.exitCode !== 0);
});

test("a glob ends once nobody waits for it, or after looking at its budget of entries, and never enters a link or junction", async (t) => {
  const dir = await temporaryDirectory(t);
  const outside = await temporaryDirectory(t);
  await writeFile(path.join(outside, "inside.txt"), "x");
  // A junction needs no administrator on Windows, unlike a link to a directory; elsewhere it is a link.
  await symlink(outside, path.join(dir, "junction"), "junction");
  for (let index = 0; index < 300; index++) await mkdir(path.join(dir, `d${index}`, "x"), { recursive: true });
  assert.deepEqual(await globFiles("**/inside.txt", dir), []);
  // The shell that asked closes, as when the connection or the borrower of a fork goes: the walk ends.
  const api = new ShellApi();
  const walking = api.glob("**/nothing", dir);
  api[Symbol.dispose]();
  await assert.rejects(walking, /This shell session is closed/);
  // 601 entries: within a budget of 1000, not of 100.
  assert.deepEqual(await globFiles("**/nothing", dir, {}, { entries: 1000 }), []);
  await assert.rejects(globFiles("**/nothing", dir, {}, { entries: 100 }), /^Error: The search stopped after looking at 100 entries under .+: search a smaller folder, or leave large ones out\.$/);
});

test("file operations describe, list, create, glob, read and replace files with validation", async (t) => {
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const nested = path.join(dir, "a", "b");
  await api.mkdir(nested);
  assert.equal((await stat(nested)).isDirectory(), true);
  await api.writeFile(path.join(nested, "one.ts"), new TextEncoder().encode("export const one = 1;\n"));
  await api.writeFile(path.join(dir, ".hidden.txt"), new TextEncoder().encode("dot"));
  await api.writeFile(path.join(dir, "two.ts"), new Uint8Array());
  if (!windows) await symlink(path.join(dir, "two.ts"), path.join(dir, "link.ts"));
  if (!windows) await symlink(path.join(dir, "missing"), path.join(dir, "dangling"));

  const file = await api.stat(path.join(nested, "one.ts"));
  assert.deepEqual([file.kind, file.symlink, file.size], ["file", false, 22]);
  assert.equal((await api.stat(dir)).kind, "directory");
  if (!windows) {
    assert.deepEqual([(await api.stat(path.join(dir, "link.ts"))).kind, (await api.stat(path.join(dir, "link.ts"))).symlink], ["file", true]);
    assert.equal((await api.stat(path.join(dir, "dangling"))).kind, "symlink");
  }
  await assert.rejects(api.stat(path.join(dir, "nope")), { code: "ENOENT" });
  await api.access(path.join(nested, "one.ts"));
  await api.access(path.join(nested, "one.ts"), { write: true });
  await assert.rejects(api.access(path.join(dir, "nope")), { code: "ENOENT" });

  const entries = await api.readdir(dir);
  assert.deepEqual(entries.filter((entry) => ["a", "two.ts", ".hidden.txt"].includes(entry.name)).map((entry) => [entry.name, entry.kind]).sort(),
    [[".hidden.txt", "file"], ["a", "directory"], ["two.ts", "file"]]);
  if (!windows) assert.equal(entries.find((entry) => entry.name === "link.ts")?.kind, "symlink");

  const found = await api.glob("**/*.ts", dir);
  assert.deepEqual(found.map((found) => path.relative(dir, found)).sort(),
    [path.join("a", "b", "one.ts"), "two.ts", ...windows ? [] : ["link.ts"]].sort());
  assert.deepEqual(await api.glob("**/*.ts", dir, { ignore: ["a/**", "link.ts"] }), [path.join(dir, "two.ts")]);
  assert.deepEqual(await api.glob("*.ts", path.join(dir, "a")), []);
  assert.deepEqual(await api.glob("b/*.ts", path.join(dir, "a")), [path.join(nested, "one.ts")]);
  assert.equal((await api.glob("**/*", dir, { limit: 1 })).length, 1);
  assert.deepEqual(await api.glob("**/b", dir), []);
  assert.deepEqual(await api.glob("**/b", dir, { directories: true }), [`${nested}${path.sep}`]);
  assert.deepEqual(await api.glob("**/*.txt", dir), [path.join(dir, ".hidden.txt")]);

  const chunk = await api.readFile(path.join(nested, "one.ts"));
  assert.deepEqual([new TextDecoder().decode(chunk.data), chunk.size, chunk.eof], ["export const one = 1;\n", 22, true]);
  const partial = await api.readFile(path.join(nested, "one.ts"), { offset: 7, length: 5 });
  assert.deepEqual([new TextDecoder().decode(partial.data), partial.eof], ["const", false]);
  const beyond = await api.readFile(path.join(nested, "one.ts"), { offset: 100 });
  assert.deepEqual([beyond.data.byteLength, beyond.eof], [0, true]);
  await assert.rejects(api.readFile(dir), { code: "EISDIR" });

  // Writing replaces the contents in place, as a local write does: the file keeps
  // its inode and permissions, and a link is followed rather than replaced.
  const target = path.join(dir, "two.ts");
  if (!windows) await chmod(target, 0o640);
  const inode = (await stat(target)).ino;
  await api.writeFile(target, new TextEncoder().encode("replaced"));
  assert.equal(await readFile(target, "utf8"), "replaced");
  assert.equal((await stat(target)).ino, inode);
  if (!windows) {
    assert.equal((await stat(target)).mode & 0o777, 0o640);
    const linked = path.join(dir, "linked.txt");
    const link = path.join(dir, "link.txt");
    await writeFile(linked, "before");
    await symlink(linked, link);
    await api.writeFile(link, new TextEncoder().encode("through the link"));
    assert.equal((await lstat(link)).isSymbolicLink(), true);
    assert.equal(await readFile(linked, "utf8"), "through the link");
    await rm(link);
    await rm(linked);
  }
  await assert.rejects(api.writeFile(dir, new Uint8Array(1)), { code: "EISDIR" });
  await assert.rejects(api.writeFile(path.join(dir, "nowhere", "x"), new Uint8Array(1)), { code: "ENOENT" });

  // Untrusted callers: relative paths, oversized requests and wrong types are rejected before any I/O.
  for (const relative of ["relative/path", "", "./x"]) {
    await assert.rejects(api.stat(relative), /absolute/);
    await assert.rejects(api.readFile(relative), /absolute/);
    await assert.rejects(api.writeFile(relative, new Uint8Array()), /absolute/);
    await assert.rejects(api.readdir(relative), /absolute/);
    await assert.rejects(api.mkdir(relative), /absolute/);
    await assert.rejects(api.glob("*", relative), /absolute/);
  }
  await assert.rejects(api.readFile(target, { length: MAX_FILE_CHUNK_BYTES + 1 }), /length/);
  await assert.rejects(api.readFile(target, { offset: -1 }), /offset/);
  await assert.rejects(api.readFile(target, { extra: true } as never), /extra/);
  await assert.rejects(api.writeFile(target, new Uint8Array(MAX_WRITE_BYTES + 1)), /at most/);
  await assert.rejects(api.writeFile(target, "text" as never), /Uint8Array|instance/i);
  await assert.rejects(api.glob("", dir), /pattern|too_small|>=1|at least/i);
  assert.equal(await readFile(target, "utf8"), "replaced");
  await assert.rejects(api.writeFileAt("relative", new Uint8Array()), /absolute/);
  await assert.rejects(api.writeFileAt(target, new Uint8Array(MAX_WRITE_BYTES + 1)), /at most/);
  await assert.rejects(api.writeFileAt(target, new Uint8Array(), { offset: -1 }), /offset/);
  await assert.rejects(api.writeFileAt(target, new Uint8Array(), { mode: 0o4755 }), /mode|<=/);
  await assert.rejects(api.writeFileAt(target, new Uint8Array(), { append: true } as never), /append/);
  api[Symbol.dispose]();
  await assert.rejects(api.stat(dir), /closed/);
  await assert.rejects(api.writeFileAt(target, new Uint8Array()), /closed/);
  await assert.rejects(api.exec(new RecordingSink(), "true"), /closed/);
});

test("writeFileAt builds a file in parts, creating it with a mode and keeping an existing file's", async (t) => {
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const target = path.join(dir, "parts.bin");
  const encode = (text: string) => new TextEncoder().encode(text);
  await api.writeFileAt(target, encode("hello"), { truncate: true, mode: 0o750 });
  await api.writeFileAt(target, encode(" world"), { offset: 5 });
  assert.equal(await readFile(target, "utf8"), "hello world");
  if (!windows) assert.equal((await stat(target)).mode & 0o777, 0o750 & ~process.umask());
  // Starting over empties the file; an existing file keeps its permissions.
  await api.writeFileAt(target, encode("new"), { truncate: true, mode: 0o777 });
  assert.equal(await readFile(target, "utf8"), "new");
  if (!windows) assert.equal((await stat(target)).mode & 0o777, 0o750 & ~process.umask());
  // Without truncate, a write lands in place.
  await api.writeFileAt(target, encode("N"));
  assert.equal(await readFile(target, "utf8"), "New");
  await assert.rejects(api.writeFileAt(dir, new Uint8Array(1)), { code: "EISDIR" });
  await assert.rejects(api.writeFileAt(path.join(dir, "nowhere", "x"), new Uint8Array(1)), { code: "ENOENT" });
});

test("hashFile hashes a regular file here, all of it or its start, and refuses anything else", async (t) => {
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const file = path.join(dir, "data.bin");
  const bytes = Buffer.from(Array.from({ length: 3 * MAX_FILE_CHUNK_BYTES + 7 }, (_, index) => index % 251));
  await writeFile(file, bytes);
  const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
  assert.deepEqual(await api.hashFile(file), { sha256: sha256(bytes), bytes: bytes.length });
  assert.deepEqual(await api.hashFile(file, MAX_FILE_CHUNK_BYTES + 3), { sha256: sha256(bytes.subarray(0, MAX_FILE_CHUNK_BYTES + 3)), bytes: MAX_FILE_CHUNK_BYTES + 3 });
  // A file shorter than asked for says how much it held.
  assert.deepEqual(await api.hashFile(file, bytes.length + 10), { sha256: sha256(bytes), bytes: bytes.length });
  assert.deepEqual(await api.hashFile(file, 0), { sha256: sha256(new Uint8Array()), bytes: 0 });
  // No further than the size the file reports, as readFile reads: /proc/PID/environ reports none,
  // so it hashes as empty, and its start cannot be worked out a byte at a time.
  if (process.platform === "linux") {
    const environ = `/proc/${process.pid}/environ`;
    assert.equal((await stat(environ)).size, 0);
    assert.ok((await readFile(environ)).length > 0);
    assert.equal((await api.readFile(environ)).data.length, 0);
    assert.deepEqual(await api.hashFile(environ, 1), { sha256: sha256(new Uint8Array()), bytes: 0 });
    assert.deepEqual(await api.hashFile(environ), { sha256: sha256(new Uint8Array()), bytes: 0 });
  }
  await assert.rejects(api.hashFile("data.bin"), /absolute/);
  await assert.rejects(api.hashFile(file, -1), /0|too small/);
  await assert.rejects(api.hashFile(file, 1.5), /int/);
  await assert.rejects(api.hashFile(dir), /Cannot hash .*: it is a link, or not a regular file\./);
  if (!windows) {
    await symlink("data.bin", path.join(dir, "link"));
    await assert.rejects(api.hashFile(path.join(dir, "link")), /it is a link, or not a regular file/);
    assert.equal(spawnSync("mkfifo", [path.join(dir, "pipe")]).status, 0);
    await assert.rejects(api.hashFile(path.join(dir, "pipe")), /it is a link, or not a regular file/);
  }
});

test("hashFile hashes one file at a time in a session, and stops when the session closes or after its time limit", async (t) => {
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const big = path.join(dir, "big.bin");
  const small = path.join(dir, "small.bin");
  await writeFile(big, Buffer.alloc(8 * MAX_FILE_CHUNK_BYTES, 1));
  await writeFile(small, "s");
  // A second hash waits for the first, though it is far shorter.
  const order: string[] = [];
  await Promise.all([api.hashFile(big).then(() => order.push("big")), api.hashFile(small).then(() => order.push("small"))]);
  assert.deepEqual(order, ["big", "small"]);
  // A hash ends once nobody waits for it, as does one waiting its turn.
  const running = api.hashFile(big);
  const waiting = api.hashFile(small);
  api[Symbol.dispose]();
  await assert.rejects(running, { message: "This shell session is closed." });
  await assert.rejects(waiting, { message: "This shell session is closed." });
  // And once it has taken longer than its 10 minutes: here each part seems to take 6 to read.
  let clock = 0;
  await assert.rejects(hashFile(big, undefined, { now: () => clock += 6 * 60_000 }), { message: `Hashing ${big} took longer than 10 minutes, so it was stopped.` });
});

test("renameFile puts a partial copy in place beside its file and nowhere else, synced, sized and with the file's permissions", async (t) => {
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const target = path.join(dir, "report.pdf");
  const part = path.join(dir, partName("report.pdf"));
  const encode = (text: string) => new TextEncoder().encode(text);
  // Written as cns cp writes one: with part, from the start. Further on, a missing one is not made again with a hole.
  await assert.rejects(api.writeFileAt(part, encode("copy"), { offset: 4, part: true }), { code: "ENOENT" });
  await api.writeFileAt(part, encode("new "), { offset: 0, truncate: true, mode: 0o640 | 0o200, part: true });
  await api.writeFileAt(part, encode("copy"), { offset: 4, part: true });
  await assert.rejects(api.renameFile("relative", target), /absolute/);
  await assert.rejects(api.renameFile(part, "relative"), /absolute/);
  // Only the hidden name beside the file: not another name, and not the same name in another folder.
  await writeFile(path.join(dir, "other"), "other");
  await assert.rejects(api.renameFile(path.join(dir, "other"), target), { message: `renameFile puts a partial copy in place beside its file: for ${target} that is ${part}, not ${path.join(dir, "other")}.` });
  await mkdir(path.join(dir, "elsewhere"));
  const away = path.join(dir, "elsewhere", partName("report.pdf"));
  await writeFile(away, "away");
  await assert.rejects(api.renameFile(away, target), /beside its file/);
  await assert.rejects(api.renameFile(path.join(dir, "elsewhere", "..", "elsewhere", partName("report.pdf")), target), /beside its file/);
  await assert.rejects(api.renameFile(part, target, { size: 3 }), { message: `${part} holds 8 bytes, not 3, so it was not put in place.` });
  // Never over a directory or a link.
  const folder = path.join(dir, "folder");
  await mkdir(folder);
  await writeFile(path.join(dir, partName("folder")), "x");
  await assert.rejects(api.renameFile(path.join(dir, partName("folder")), folder), { message: `Cannot replace ${folder}: it is a directory.` });
  assert.deepEqual((await readdir(dir)).sort(), [partName("folder"), partName("report.pdf"), "elsewhere", "folder", "other"].sort());
  // A new file gets the copy's permission bits within the source's; then the hidden name is gone.
  await api.renameFile(part, target, { size: 8, mode: 0o640 });
  assert.equal(await readFile(target, "utf8"), "new copy");
  if (!windows) assert.equal((await stat(target)).mode & 0o777, 0o640 & ~process.umask());
  assert.equal((await readdir(dir)).includes(partName("report.pdf")), false);
  // An existing file keeps its own.
  await api.writeFileAt(part, encode("newer"), { offset: 0, truncate: true, mode: 0o777, part: true });
  if (!windows) await chmod(target, 0o600);
  await api.renameFile(part, target);
  assert.equal(await readFile(target, "utf8"), "newer");
  if (!windows) assert.equal((await stat(target)).mode & 0o777, 0o600);
});

test("renameFile replaces only a file writeFileAt could write: not another user's, nor a read-only one", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const encode = (text: string) => new TextEncoder().encode(text);
  const readOnly = path.join(dir, "read-only");
  await writeFile(readOnly, "kept");
  await chmod(readOnly, 0o444);
  const targets = [readOnly];
  // Root may write any file, so as root this runs as nobody, whose the folder and the read-only file are and root's file is not.
  const root = process.geteuid?.() === 0;
  if (root) {
    const roots = path.join(dir, "root's");
    await writeFile(roots, "kept");
    await chmod(roots, 0o644);
    targets.push(roots);
    await chown(dir, 65534, 65534);
    await chown(readOnly, 65534, 65534);
    process.setegid!(65534);
    process.seteuid!(65534);
  }
  try {
    for (const target of targets) {
      await assert.rejects(api.writeFileAt(target, encode("evil"), { truncate: true }), { code: "EACCES" });
      // A rename needs only the folder to be writable: renameFile is refused as the write is.
      const part = path.join(dir, partName(path.basename(target)));
      await api.writeFileAt(part, encode("evil"), { offset: 0, truncate: true, part: true });
      await assert.rejects(api.renameFile(part, target), { code: "EACCES", message: `EACCES: permission denied, open '${target}'` });
      assert.equal(await readFile(target, "utf8"), "kept");
    }
  } finally {
    if (root) {
      process.seteuid!(0);
      process.setegid!(0);
    }
  }
});

test("a partial copy is never written or renamed through a link, nor when it has another name", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const victim = path.join(dir, "victim");
  await writeFile(victim, "precious");
  const target = path.join(dir, "x");
  const part = path.join(dir, partName("x"));
  await symlink("victim", part);
  const inTheWay = `${part} is in the way of the partial copy: it is not a file of this user's.`;
  await assert.rejects(api.writeFileAt(part, new TextEncoder().encode("evil"), { offset: 0, truncate: true, part: true }), { message: inTheWay });
  await assert.rejects(api.renameFile(part, target), { message: inTheWay });
  await rm(part);
  // A second name for the same file, which emptying would empty too.
  await link(victim, part);
  await assert.rejects(api.writeFileAt(part, new TextEncoder().encode("evil"), { offset: 0, truncate: true, part: true }), { message: inTheWay });
  await assert.rejects(api.renameFile(part, target), { message: inTheWay });
  assert.equal(await readFile(victim, "utf8"), "precious");
  await rm(part);
  await writeFile(part, "copy");
  await symlink("victim", target);
  await assert.rejects(api.renameFile(part, target), { message: `Cannot replace ${target}: it is a link.` });
  assert.equal(await readFile(victim, "utf8"), "precious");
});

test("a partial copy is one the call creates or this user's, never another user's, even its folder owner's", { skip: windows || process.geteuid?.() !== 0 }, async (t) => {
  // Root gives files to nobody (65534) here, as another user's would be.
  const api = apiFor(t);
  const dir = await temporaryDirectory(t);
  const encode = (text: string) => new TextEncoder().encode(text);
  const refused = () => new Error("refused");
  // Another user's, in a folder that is not theirs, as in /tmp: not written to, nor put in place.
  const theirs = path.join(dir, partName("theirs"));
  await writeFile(theirs, "theirs");
  await chown(theirs, 65534, 65534);
  const inTheWay = `${theirs} is in the way of the partial copy: it is not a file of this user's.`;
  await assert.rejects(api.writeFileAt(theirs, encode("x"), { offset: 0, truncate: true, part: true }), { message: inTheWay });
  await assert.rejects(api.writeFileAt(theirs, encode("x"), { offset: 6, part: true }), { message: inTheWay });
  await assert.rejects(api.renameFile(theirs, path.join(dir, "theirs")), { message: inTheWay });
  assert.equal(await readFile(theirs, "utf8"), "theirs");
  // In their folder, this user's own is written to.
  const elsewhere = path.join(dir, "elsewhere");
  await mkdir(elsewhere);
  await chown(elsewhere, 65534, 65534);
  const ours = path.join(elsewhere, partName("ours"));
  await writeFile(ours, "ours");
  await api.writeFileAt(ours, encode("!"), { offset: 4, part: true });
  assert.equal(await readFile(ours, "utf8"), "ours!");
  // Not the folder owner's either: a folder this user may write could hold one, to catch what it copies.
  const owners = path.join(elsewhere, partName("owners"));
  await writeFile(owners, "owners");
  await chown(owners, 65534, 65534);
  const owned = `${owners} is in the way of the partial copy: it is not a file of this user's.`;
  await assert.rejects(api.writeFileAt(owners, encode("!"), { offset: 6, part: true }), { message: owned });
  await assert.rejects(api.renameFile(owners, path.join(elsewhere, "owners")), { message: owned });
  assert.equal(await readFile(owners, "utf8"), "owners");
  // One the call creates is its own, whoever the file system says owns it, here as if not this user (12345).
  const fresh = path.join(elsewhere, partName("fresh"));
  await (await openRegular(fresh, constants.O_RDWR | constants.O_CREAT, { own: true, uid: 12345, refused })).close();
  await assert.rejects(openRegular(fresh, constants.O_RDWR | constants.O_CREAT, { own: true, uid: 12345, refused }), { message: "refused" });
});

test("reports signal numbers from the executing operating system", { skip: windows }, async (t) => {
  const result = await apiFor(t).run("kill -USR1 $$");
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, "SIGUSR1");
  assert.equal(result.signalNumber, os.constants.signals.SIGUSR1);
});

/** Collect PTY output locally, as a remote caller's sink would. */
function ptySink(stall = false) {
  let output = "";
  let chunks = 0;
  let changed = () => {};
  let finish!: (result: PtyExit) => void;
  const exited = new Promise<PtyExit>((resolve) => { finish = resolve; });
  let detach!: (reason: string) => void;
  const detached = new Promise<string>((resolve) => { detach = resolve; });
  const decoder = new TextDecoder();
  return {
    exited,
    detached,
    get output() { return output; },
    get chunks() { return chunks; },
    sink: {
      output(data: Uint8Array) {
        if (stall) return new Promise<void>(() => {});
        chunks++;
        output += decoder.decode(data, { stream: true });
        changed();
      },
      exit(result: PtyExit) { finish(result); },
      detached(reason: string) { detach(reason); },
    },
    waitFor(needle: string) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Waiting for ${needle}: ${JSON.stringify(output)}`)), 10000);
        changed = () => { if (output.includes(needle)) { clearTimeout(timer); resolve(); } };
        changed();
      });
    },
  };
}

test("env adds variables to one command or terminal, on top of the device's own, and is validated", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const show = `printf '%s|%s|%s' "\${CNS_TEST_ONE-unset}" "\${CNS_TEST_TWO-unset}" "\${PATH:+path}"`;
  // What the caller sends in env is shown as printed: the caller knows which of it is secret, and conceals that itself.
  assert.equal((await api.run(show, { env: { CNS_TEST_ONE: "a b", CNS_TEST_TWO: "é=1\n2" } })).stdout, "a b|é=1\n2|path");
  // The variables are that command's alone.
  assert.equal((await api.run(show)).stdout, "unset|unset|path");
  const sink = new RecordingSink();
  await api.exec(sink, show, { env: { CNS_TEST_ONE: "x", CNS_TEST_TWO: "exec-value" } });
  assert.equal(Buffer.concat(sink.chunks.map((chunk) => chunk.data)).toString(), "x|exec-value|path");
  // The secrets this device opened itself (granted-shell.ts) are concealed, beside a literal that is not.
  const own = concealing({ env: { CNS_TEST_ONE: "literal-value", CNS_TEST_TWO: "own-secret" } }, { CNS_TEST_TWO: "own-secret" });
  assert.equal((await api.run(show, own)).stdout, "literal-value|<concealed by cns>|path");
  // Only the options object marked here: the same values sent as a caller would send them are shown.
  assert.equal((await api.run(show, { env: { ...own.env } })).stdout, "literal-value|own-secret|path");
  // A terminal is not concealed.
  const collected = ptySink();
  api.openPty(collected.sink, { command: `${show}; printf '|%s' "$TERM"`, term: "vt100", env: { CNS_TEST_TWO: "terminal-value", TERM: "ignored" } });
  await collected.exited;
  assert.equal(collected.output, "unset|terminal-value|path|vt100");
  // A session's listing says what it runs, never what it was given.
  const session = api.startPtySession("with-env", { command: "sleep 30", env: { CNS_TEST_ONE: "hidden-value" } });
  assert.ok(!JSON.stringify([session.info(), api.ptySessions()]).includes("hidden-value"));
  session.kill();
  for (const env of [{ "1BAD": "x" }, { "A-B": "x" }, { "": "x" }, { A: "x\0y" }, { A: "x".repeat(16 * 1024 + 1) }, { A: 1 }, Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`V${index}`, "x"]))]) {
    await assert.rejects(api.run("true", { env } as never), `Expected rejection: ${JSON.stringify(env).slice(0, 60)}`);
    assert.throws(() => api.openPty(ptySink().sink, { command: "true", env } as never));
  }
});

test("PTY sessions run programs on a real terminal with input, size and exit status", { skip: windows }, async (t) => {
  const collected = ptySink();
  const pty = apiFor(t).openPty(collected.sink, {
    command: `tty -s && printf 'IS''TTY '; printf '%s ' "$TERM"; stty size; read -r line; printf 'got:%s\\n' "$line"; exit 7`,
    cols: 120, rows: 40, term: "vt100",
  });
  await collected.waitFor("ISTTY vt100 40 120");
  pty.write("héllo\r");
  const result = await collected.exited;
  assert.match(collected.output, /got:héllo\r\n/);
  assert.equal(result.exitCode, 7);
  assert.equal(result.timedOut, false);
  assert.equal(result.error, null);
});

test("PTY sessions resize, hang up and time out", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const resized = ptySink();
  const pty = api.openPty(resized.sink, { command: "printf 'READY\\n'; read -r _; stty size; read -r _" });
  await resized.waitFor("READY");
  pty.resize(100, 30);
  pty.write("\r");
  await resized.waitFor("30 100");
  pty.close();
  const hungUp = await resized.exited;
  assert.ok(hungUp.signal === "SIGHUP" || hungUp.exitCode !== 0, JSON.stringify(hungUp));

  const timed = ptySink();
  api.openPty(timed.sink, { command: "sleep 10", timeoutMs: 200 });
  const result = await timed.exited;
  assert.equal(result.timedOut, true);
  assert.ok(result.elapsedMs < 8000);
});

test("PTY sessions end when the caller stops acknowledging output", { skip: windows }, async (t) => {
  const stalled = ptySink(true);
  apiFor(t).openPty(stalled.sink, { command: `head -c ${MAX_PTY_BACKLOG_BYTES * 2} /dev/zero | tr '\\0' x; sleep 10` });
  const result = await stalled.exited;
  assert.match(result.error ?? "", /backlog/);
  assert.ok(result.elapsedMs < 8000);
});

test("PTY sessions validate input and are killed with their shell API", { skip: windows }, async () => {
  const api = new ShellApi();
  const collected = ptySink();
  assert.throws(() => api.openPty(collected.sink, { cols: 0 }), /cols|>=1/);
  assert.throws(() => api.openPty(collected.sink, { term: "xterm; rm -rf /" }), /terminfo/);
  assert.throws(() => api.openPty(collected.sink, { command: " " }), /Command/);
  assert.throws(() => api.openPty(collected.sink, { cwd: "relative" }), /absolute/);
  assert.throws(() => api.openPty(null as never), /sink/);
  assert.throws(() => api.openPty(collected.sink, { cwd: path.join(os.tmpdir(), "capnweb-no-such-directory", "absent") }), /cwd does not exist/);
  const pty = api.openPty(collected.sink, { command: "printf 'READY\\n'; sleep 10" });
  await collected.waitFor("READY");
  assert.throws(() => pty.write("x".repeat(MAX_PTY_INPUT_BYTES + 1)), /at most/);
  assert.throws(() => pty.resize(80, 1001));
  api[Symbol.dispose]();
  const result = await collected.exited;
  assert.ok(result.elapsedMs < 8000);
  assert.throws(() => api.openPty(collected.sink), /closed/);
});

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  for (const deadline = Date.now() + 10000; ;) {
    const value = await read();
    if (accept(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("PTY screens render on request while running, in the alternate screen and after exit", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const collected = ptySink();
  const pty = api.openPty(collected.sink, {
    cols: 30, rows: 5,
    command: `printf '\\033]2;my title\\007main 漢字\\r\\n'; read -r _; printf '\\033[?1049h\\033[2J\\033[3;5Hfull screen'; read -r _; printf '\\033[?1049l'; printf 'done   \\r\\n'`,
  });
  const main = await eventually(() => pty.capture(), (screen) => screen.text.startsWith("main"));
  assert.equal(main.text, "main 漢字\n\n\n\n");
  assert.deepEqual([main.cols, main.rows, main.cursor, main.alternateScreen, main.title], [30, 5, { x: 0, y: 1 }, false, "my title"]);
  pty.write("\r");
  const full = await eventually(() => pty.capture(), (screen) => screen.alternateScreen && screen.text.includes("full"));
  assert.equal(full.text, "\n\n    full screen\n\n");
  assert.deepEqual(full.cursor, { x: 15, y: 2 });
  pty.write("\r");
  assert.equal((await collected.exited).exitCode, 0);
  const after = await pty.capture();
  assert.equal(after.alternateScreen, false);
  assert.match(after.text, /^main 漢字\n\n?done\n/);
  pty[Symbol.dispose]();
  await assert.rejects(pty.capture(), /released/);
});

test("PTY screens keep scrollback, track resizes and can answer terminal queries", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const history = ptySink();
  const scrolled = api.openPty(history.sink, { command: "seq 1 8", rows: 3, cols: 10, stream: false });
  await history.exited;
  assert.equal(history.chunks, 0, "stream: false sends no output");
  assert.equal((await scrolled.capture()).text, "7\n8\n");
  assert.equal((await scrolled.capture({ history: 2 })).text, "5\n6\n7\n8\n");
  assert.equal((await scrolled.capture({ history: MAX_SCREEN_HISTORY })).text, "1\n2\n3\n4\n5\n6\n7\n8\n");
  await assert.rejects(scrolled.capture({ history: MAX_SCREEN_HISTORY + 1 }));
  await assert.rejects(scrolled.capture({ extra: true } as never));
  scrolled[Symbol.dispose]();

  // Without a terminal attached, a cursor-position query is answered by the screen.
  const query = "printf 'abc\\033[6n'; IFS= read -rs -d R reply; printf ' reply=%s' \"${reply#*[}\"";
  const answered = ptySink();
  const pty = api.openPty(answered.sink, { command: query, respond: true, cols: 40, rows: 4 });
  await answered.exited;
  assert.match(answered.output, /reply=1;4/);
  pty.resize(20, 2);
  assert.deepEqual([(await pty.capture()).cols, (await pty.capture()).rows], [40, 4], "resizing after exit has no effect");
  pty[Symbol.dispose]();

  const running = ptySink();
  const live = api.openPty(running.sink, { command: "printf READY; read -r _", cols: 40, rows: 4 });
  await running.waitFor("READY");
  live.resize(50, 6);
  const resized = await live.capture();
  assert.deepEqual([resized.cols, resized.rows], [50, 6]);
  live[Symbol.dispose]();
  assert.equal((await running.exited).timedOut, false);
});

test("released PTY sessions free their slot; unreleased ones keep it", { skip: windows }, async (t) => {
  const api = apiFor(t);
  const sessions = [];
  for (let index = 0; index < 4; index++) {
    const collected = ptySink();
    sessions.push(api.openPty(collected.sink, { command: "true" }));
    await collected.exited;
  }
  assert.throws(() => api.openPty(ptySink().sink, { command: "true" }), /release/);
  sessions[0]![Symbol.dispose]();
  const collected = ptySink();
  api.openPty(collected.sink, { command: "true" });
  await collected.exited;
});

test("named PTY sessions outlive the connection that started them and are found by name", { skip: windows }, async (t) => {
  const { connect } = registryFor(t);
  const first = connect();
  const started = first.startPtySession("work", {
    cols: 40, rows: 5, command: "printf 'ready\\n'; while IFS= read -r line; do printf 'got:%s\\n' \"$line\"; done",
  });
  assert.equal((await started.wait({ text: "ready", timeoutMs: 10000 })).matched, true);
  // Closing the connection that started it leaves a named session running.
  first[Symbol.dispose]();
  const second = connect();
  const work = second.ptySession("work");
  work.keys(["héllo world", "Enter"]);
  const waited = await work.wait({ text: "got:héllo world", timeoutMs: 10000 });
  assert.deepEqual([waited.matched, waited.running], [true, true]);
  assert.match(waited.screen.text, /^ready\n/);
  const [info] = second.ptySessions();
  assert.deepEqual([info?.name, info?.running, info?.exit, info?.viewers, info?.cols, info?.rows], ["work", true, null, 0, 40, 5]);
  assert.match(info!.command!, /^printf 'ready/);
  assert.throws(() => second.startPtySession("work", { command: "true" }), /already exists/);
  assert.throws(() => second.ptySession("missing"), /No PTY session named missing/);
  assert.throws(() => second.ptySession("bad name"), /Session names/);
  assert.throws(() => second.startPtySession("-x", { command: "true" }), /Session names/);
  assert.throws(() => second.startPtySession("nowhere", { command: "true", cwd: "/nonexistent/cns" }), /cwd does not exist on the executing peer/);
  assert.equal(second.ptySessions().length, 1, "a session that failed to start is not registered");

  const exit = await work.kill();
  assert.equal(exit.signal, "SIGHUP");
  assert.deepEqual(second.ptySessions(), []);
  // A handle never reaches a later session that reuses its name.
  second.startPtySession("work", { command: "sleep 60" });
  await assert.rejects(work.capture(), /no longer exists/);
  assert.throws(() => work.keys(["x"]), /no longer exists/);
  assert.equal(second.ptySession("work").info().command, "sleep 60");
});

test("closing a fork revokes the named handles and attachments it issued, not the session", { skip: windows }, async (t) => {
  const { connect } = registryFor(t);
  const shell = connect();
  const started = shell.startPtySession("work", { command: "printf READY; while IFS= read -r line; do printf 'got:%s\\n' \"$line\"; done" });
  assert.equal((await started.wait({ text: "READY", timeoutMs: 10000 })).matched, true);
  const fork = shell.fork();
  assert.equal(fork.ptySessions()[0]?.pid, started.info().pid);
  const handle = fork.ptySession("work");
  const viewer = ptySink();
  const attachment = handle.attach(viewer.sink);
  await viewer.waitFor("READY");
  assert.equal(started.info().viewers, 1);
  const pending = handle.wait({ text: "never shown" });
  const revoked = { message: HANDLES_REVOKED };
  fork[Symbol.dispose]();
  // Every handle the fork issued stops reaching the session, with the reason; its waits end with it too.
  await assert.rejects(pending, revoked);
  assert.throws(() => handle.keys(["x"]), revoked);
  assert.throws(() => handle.info(), revoked);
  await assert.rejects(handle.capture(), revoked);
  await assert.rejects(handle.wait({ text: "x" }), revoked);
  await assert.rejects(handle.kill(), revoked);
  assert.throws(() => handle.attach(ptySink().sink), revoked);
  assert.throws(() => attachment.write("x"), revoked);
  // Its viewers are detached and told why, while the program keeps running.
  assert.equal(await viewer.detached, HANDLES_REVOKED);
  assert.deepEqual([started.info().viewers, started.info().running], [0, true]);
  // The shell's own handles are unaffected.
  const sibling = shell.ptySession("work");
  sibling.keys(["hello", "Enter"]);
  assert.equal((await started.wait({ text: "got:hello", timeoutMs: 10000 })).matched, true);
  assert.ok(!viewer.output.includes("got:hello"), "a detached viewer receives nothing further");
  // Cleaning up again changes nothing.
  fork[Symbol.dispose]();
  handle[Symbol.dispose]();
  attachment[Symbol.dispose]();
  attachment.detach();
  assert.throws(() => handle.keys(["x"]), revoked);
  assert.equal(shell.ptySessions().length, 1);
  // A revoked handle never reaches a later session that reuses the name either.
  await sibling.kill();
  shell.startPtySession("work", { command: "sleep 60" });
  assert.throws(() => handle.keys(["Enter"]), revoked);
  // Closing the shell itself revokes its handles the same way; the session stays for other callers.
  const own = shell.ptySession("work");
  const theirs = connect().ptySession("work");
  shell[Symbol.dispose]();
  assert.throws(() => own.info(), revoked);
  assert.throws(() => started.info(), revoked);
  assert.deepEqual([theirs.info().command, theirs.info().running], ["sleep 60", true]);
});

test("attaching redraws the current screen, then streams; detaching leaves the program running", { skip: windows }, async (t) => {
  const { connect } = registryFor(t);
  const api = connect();
  const session = api.startPtySession("view", {
    cols: 30, rows: 5, command: "printf '\\033[?1049h\\033[2J\\033[1;1Htop line\\033[3;5Hdrawn'; while IFS= read -r line; do printf '<%s>' \"$line\"; done",
  });
  await session.wait({ text: "drawn", timeoutMs: 10000 });
  const first = ptySink();
  const attachment = session.attach(first.sink, { cols: 30, rows: 5 });
  await first.waitFor("drawn");
  // Drawing the redraw on a fresh terminal reproduces the session's screen.
  const fresh = new Screen({ cols: 30, rows: 5, allowProposedApi: true });
  await new Promise<void>((resolve) => fresh.write(first.output, resolve));
  const lines = Array.from({ length: 5 }, (_, y) => fresh.buffer.active.getLine(y)!.translateToString(true).trimEnd());
  assert.equal(lines.join("\n"), (await session.capture()).text);
  assert.equal(fresh.buffer.active.type, "alternate");
  fresh.dispose();

  session.keys(["live", "Enter"]);
  await first.waitFor("<live>");
  const second = ptySink();
  const other = session.attach(second.sink);
  await second.waitFor("<live>");
  assert.equal(session.info().viewers, 2);
  attachment.detach();
  session.keys(["more", "Enter"]);
  await second.waitFor("<more>");
  assert.ok(!first.output.includes("<more>"), "a detached viewer receives nothing further");
  other[Symbol.dispose]();
  assert.deepEqual([session.info().viewers, session.info().running], [0, true]);
  // Attaching with a size resizes the session for every viewer, as in tmux.
  session.attach(ptySink().sink, { cols: 50, rows: 7 })[Symbol.dispose]();
  assert.deepEqual([session.info().cols, session.info().rows], [50, 7]);
});

test("finished named sessions keep their screen; late viewers get the redraw and exit", { skip: windows }, async (t) => {
  const api = registryFor(t).connect();
  const session = api.startPtySession("done", { command: "printf 'final words'; exit 3" });
  // Without a deadline, waiting ends when the program does.
  const waited = await session.wait({ text: "never shown" });
  assert.deepEqual([waited.matched, waited.running], [false, false]);
  assert.match(waited.screen.text, /^final words/);
  assert.equal(session.info().exit?.exitCode, 3);
  assert.equal(api.ptySessions()[0]?.running, false);
  const late = ptySink();
  session.attach(late.sink);
  assert.equal((await late.exited).exitCode, 3);
  assert.match(late.output, /final words/);
  assert.equal((await session.kill()).exitCode, 3);
  assert.deepEqual(api.ptySessions(), []);
});

// What changed: a session never said its terminal speaks the kitty keyboard protocol, so
// programs could not tell Shift+Enter from Enter. It says so now while a terminal that passes
// the protocol on is attached, and such a terminal's redraw starts with the program's mode.
test("a session speaks the kitty keyboard protocol only while a terminal that passes it on is attached", { skip: windows }, async (t) => {
  // Asks as programs do: the keyboard mode, then device attributes, which always answer.
  const ask = "printf '\\033[?u\\033[c'; IFS= read -rs -d c reply; printf ' %s=%s\\n' \"$1\" \"$(printf %s \"$reply\" | tr -d '\\033' | tr '[' :)\"";
  const session = registryFor(t).connect().startPtySession("keys", {
    cols: 60, rows: 8,
    command: `ask() { ${ask}; }; ask alone; read -r _; ask watched; read -r _; printf '\\033[>1u\\033[>5u'; ask pushed; read -r _; printf '\\033[?1049h\\033[=8;1u'; ask editor; read -r _; ask after`,
  });
  // Nobody attached: silence, then the attributes. That is a terminal without the protocol.
  assert.match((await session.wait({ text: "alone=", timeoutMs: 10000 })).screen.text, /alone=:\?1;2$/m);
  // A terminal that does not pass the protocol on changes nothing.
  const plain = ptySink();
  const watching = session.attach(plain.sink);
  session.keys(["Enter"]);
  assert.match((await session.wait({ text: "watched=", timeoutMs: 10000 })).screen.text, /watched=:\?1;2$/m);
  assert.doesNotMatch(plain.output, /\x1b\[[<=>][0-9;]*u/);
  // One that does: the session answers with the mode in force, which the program then sets.
  const first = ptySink();
  const attachment = session.attach(first.sink, { keyboard: true });
  session.keys(["Enter"]);
  assert.match((await session.wait({ text: "pushed=", timeoutMs: 10000 })).screen.text, /pushed=:\?5u:\?1;2$/m);
  // The alternate screen has a mode of its own.
  session.keys(["Enter"]);
  assert.match((await session.wait({ text: "editor=", timeoutMs: 10000 })).screen.text, /editor=:\?8u:\?1;2$/m);
  // A terminal attaching now is told both: the normal screen's mode and its stack before the
  // redraw, which ends on the alternate screen, and that screen's mode after it.
  const late = ptySink();
  const joined = session.attach(late.sink, { keyboard: true });
  await late.waitFor("editor=");
  joined[Symbol.dispose]();
  assert.match(late.output, /^\x1b\[=0;1u\x1b\[>1u\x1b\[>5u\x1b\[0m\x1b\[H\x1b\[2J[^]*\x1b\[\?1049h[^]*\x1b\[=8;1u$/);
  const other = ptySink();
  const unaware = session.attach(other.sink);
  await other.waitFor("editor=");
  unaware[Symbol.dispose]();
  assert.doesNotMatch(other.output, /\x1b\[[<=>][0-9;]*u/, "a terminal that does not pass the protocol on is sent no keyboard mode");
  // Once the terminals that pass it on are gone, the session stops saying it speaks it.
  attachment[Symbol.dispose]();
  watching[Symbol.dispose]();
  session.keys(["Enter"]);
  assert.match((await session.wait({ text: "after=", timeoutMs: 10000 })).screen.text, /after=:\?1;2$/m);
});

test("named sessions answer terminal queries unless an attached terminal does", { skip: windows }, async (t) => {
  const session = registryFor(t).connect().startPtySession("queries", {
    cols: 40, rows: 4,
    command: "printf 'abc\\033[6n'; IFS= read -rs -d R first; printf ' first=%s\\n' \"${first#*[}\"; read -r _; printf '\\033[6n'; IFS= read -rs -d R second; printf ' second=%s' \"${second#*[}\"",
  });
  await session.wait({ text: "first=1;4", timeoutMs: 10000 });
  const viewer = ptySink();
  const attachment = session.attach(viewer.sink, { answers: true });
  await viewer.waitFor("first=");
  session.keys(["Enter"]);
  await viewer.waitFor("\x1b[6n");
  // Only the attached terminal answers now; a second answer would corrupt the reply.
  attachment.write("\x1b[9;9R");
  const done = await session.wait({ text: "second=", timeoutMs: 10000 });
  assert.match(done.screen.text, /second=9;9$/m);
});

test("a session's screen answers what a program asks before it draws: device, size and colour support", { skip: windows }, async (t) => {
  // Each answer is read up to its last byte, so a query left unanswered would hold the command until the test times out.
  const ask = (query: string, end: string, name: string) => `printf '${query}'; IFS= read -rs -d '${end}' reply; printf ' ${name}=%s.' "$(printf '%s' "$reply" | tr -d '\\033\\\\')"`;
  const command = [
    ask("\\033[c", "c", "device"),
    ask("\\033[18t", "t", "size"),
    ask("\\033P+q5463\\033\\\\", "\\\\", "truecolor"),
    ask("\\033P+q524742;6b63757531\\033\\\\", "\\\\", "rgb"),
    "IFS= read -rs -d '\\\\' reply; printf ' other=%s.' \"$(printf '%s' \"$reply\" | tr -d '\\033\\\\')\"",
  ].join("; ");
  const answered = ptySink();
  const pty = apiFor(t).openPty(answered.sink, { command, respond: true, cols: 40, rows: 4 });
  await answered.exited;
  // Neovim waits for the device attributes as it exits, and takes its colours from Tc and RGB.
  assert.match(answered.output, / device=\[\?1;2\./);
  assert.match(answered.output, / size=\[8;4;40\./);
  assert.match(answered.output, / truecolor=P1\+r5463\./);
  assert.match(answered.output, / rgb=P1\+r524742\./);
  // A capability the screen does not have is refused, not left unanswered.
  assert.match(answered.output, / other=P0\+r6b63757531\./);
  pty[Symbol.dispose]();
});

test("keys follow the program's cursor-key mode", { skip: windows }, async (t) => {
  const session = registryFor(t).connect().startPtySession("cursor", {
    command: "printf '\\033[?1hready'; IFS= read -rs -n 3 key; printf ' hex=%s' \"$(printf '%s' \"$key\" | od -An -tx1 | tr -d ' \\n')\"",
  });
  await session.wait({ text: "ready", timeoutMs: 10000 });
  session.keys(["Up"]);
  assert.match((await session.wait({ text: "hex=", timeoutMs: 10000 })).screen.text, /hex=1b4f41/);
  assert.throws(() => session.keys([]));
  assert.throws(() => session.keys(["x".repeat(MAX_PTY_INPUT_BYTES + 1)]));
});

test("a viewer that stops reading is dropped without ending the program", { skip: windows }, async (t) => {
  const session = registryFor(t).connect().startPtySession("slow", { command: "printf ready; sleep 60" });
  await session.wait({ text: "ready", timeoutMs: 10000 });
  const failing = ptySink();
  failing.sink.output = () => { throw new Error("gone"); };
  session.attach(failing.sink);
  assert.match(await failing.detached, /stopped receiving/);
  assert.deepEqual([session.info().viewers, session.info().running], [0, true]);
});

test("waits time out, validate their options and are limited per session", { skip: windows }, async (t) => {
  const session = registryFor(t).connect().startPtySession("waits", { command: "sleep 60" });
  const timedOut = await session.wait({ text: "x", timeoutMs: 100 });
  assert.deepEqual([timedOut.matched, timedOut.running], [false, true]);
  await assert.rejects(session.wait({ text: "" }));
  await assert.rejects(session.wait({ text: "x", timeoutMs: -1 }));
  await assert.rejects(session.wait({ text: "x", extra: 1 } as never));
  // Killing the session ends every wait.
  const pending = Array.from({ length: 8 }, () => assert.rejects(session.wait({ text: "never" }), /released/));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(session.wait({ text: "never" }), /Too many callers/);
  await session.kill();
  await Promise.all(pending);
});

test("each process holds a bounded number of running named sessions until they are killed", { skip: windows }, async (t) => {
  const api = registryFor(t).connect();
  const sessions = Array.from({ length: MAX_NAMED_PTYS }, (_, index) => api.startPtySession(`s${index}`, { command: "sleep 60" }));
  assert.throws(() => api.startPtySession("extra", { command: "true" }), /Too many named PTY sessions: all 16 are running or in use\. Kill one first\./);
  await sessions[0]!.kill();
  api.startPtySession("extra", { command: "true" });
});

test("a finished named session is removed once its time is up, keeping its screen until then", { skip: windows }, async (t) => {
  assert.equal(FINISHED_SESSION_MS, 60 * 60 * 1000);
  const api = registryFor(t, { finishedMs: 300 }).connect();
  const done = api.startPtySession("done", { command: "printf 'final words'; exit 3" });
  const running = api.startPtySession("running", { command: "sleep 60" });
  const ended = await done.wait({ text: "never shown" });
  assert.equal(ended.running, false);
  // Until its time is up, the final screen and exit status stay readable.
  assert.match((await done.capture()).text, /^final words/);
  assert.deepEqual(api.ptySessions().map((session) => [session.name, session.running]), [["done", false], ["running", true]]);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(api.ptySessions().map((session) => session.name), ["running"], "only the finished session is removed");
  assert.throws(() => api.ptySession("done"), /No PTY session named done/);
  await assert.rejects(done.capture(), /no longer exists/);
  // The name is free again, and the running session was never touched.
  api.startPtySession("done", { command: "sleep 60" });
  assert.equal(running.info().running, true);
});

test("a finished session someone is still attached to is neither removed nor replaced", { skip: windows }, async (t) => {
  const api = registryFor(t, { finishedMs: 100 }).connect();
  const watched = api.startPtySession("watched", { command: "exit 4" });
  // A viewer stays attached until it has taken the exit; this one takes its time.
  let release!: () => void;
  const taken = new Promise<void>((resolve) => { release = resolve; });
  watched.attach({ output() {}, exit: () => taken });
  await watched.wait({ text: "never shown" });
  for (let index = 1; index < MAX_NAMED_PTYS; index++) api.startPtySession(`s${index}`, { command: "sleep 60" });
  assert.throws(() => api.startPtySession("extra", { command: "true" }), /Too many named PTY sessions/);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(api.ptySessions().some((session) => session.name === "watched"), "kept while attached");
  release();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(!api.ptySessions().some((session) => session.name === "watched"), "removed once nobody is attached");
});

test("when every place is taken, a new session replaces the finished one that ended first", { skip: windows }, async (t) => {
  const api = registryFor(t).connect();
  const first = api.startPtySession("first", { command: "exit 1" });
  await first.wait({ text: "never shown" });
  const second = api.startPtySession("second", { command: "exit 2" });
  await second.wait({ text: "never shown" });
  for (let index = 2; index < MAX_NAMED_PTYS; index++) api.startPtySession(`s${index}`, { command: "sleep 60" });
  api.startPtySession("extra", { command: "sleep 60" });
  const names = api.ptySessions().map((session) => session.name);
  assert.equal(names.length, MAX_NAMED_PTYS);
  assert.ok(!names.includes("first") && names.includes("second"), "the session that ended first makes room");
  await assert.rejects(first.capture(), /no longer exists/);
  api.startPtySession("again", { command: "sleep 60" });
  assert.ok(!api.ptySessions().some((session) => session.name === "second"));
  // With only running sessions left, a new one is refused.
  assert.throws(() => api.startPtySession("over", { command: "true" }), /Too many named PTY sessions/);
});

test("Windows named sessions outlive connections, take keys, attach and are killed", { skip: !windows }, async (t) => {
  const { connect } = registryFor(t);
  const first = connect();
  const session = first.startPtySession("win", {
    cols: 80, rows: 10,
    command: "[Console]::WriteLine('ready'); while ($true) { $line = [Console]::ReadLine(); [Console]::WriteLine('got:' + $line); if ($line -eq 'quit') { exit 6 } }",
  });
  assert.equal((await session.wait({ text: "ready", timeoutMs: 20000 })).matched, true);
  first[Symbol.dispose]();
  const second = connect();
  const win = second.ptySession("win");
  win.keys(["héllo", "Enter"]);
  assert.equal((await win.wait({ text: "got:héllo", timeoutMs: 20000 })).matched, true);
  const viewer = ptySink();
  win.attach(viewer.sink);
  await viewer.waitFor("got:h");
  win.keys(["quit", "Enter"]);
  assert.equal((await viewer.exited).exitCode, 6);
  assert.equal(second.ptySessions()[0]?.running, false);
  assert.equal((await win.kill()).exitCode, 6);

  // Killing a running session ends its process tree.
  const sleeper = second.startPtySession("sleeper", { command: "Start-Sleep -Seconds 60" });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const started = Date.now();
  await sleeper.kill();
  assert.ok(Date.now() - started < 8000);
  assert.deepEqual(second.ptySessions(), []);
});

// ConPTY: no termios, no signals and no CR-to-LF translation of input.
test("Windows PTY sessions run PowerShell on a ConPTY with input, size, screen and timeout", { skip: !windows }, async (t) => {
  const api = apiFor(t);
  const collected = ptySink();
  const pty = api.openPty(collected.sink, {
    cols: 100, rows: 30,
    command: "[Console]::Write('READY ' + [Console]::WindowWidth + 'x' + [Console]::WindowHeight); $line = [Console]::ReadLine(); [Console]::Write('got:' + $line); exit 7",
  });
  await collected.waitFor("READY 100x30");
  pty.write("héllo\r\n");
  const result = await collected.exited;
  assert.match(collected.output, /got:héllo/);
  assert.equal(result.exitCode, 7);
  assert.match((await pty.capture()).text, /got:héllo/);
  pty[Symbol.dispose]();

  const timed = ptySink();
  api.openPty(timed.sink, { command: "Start-Sleep -Seconds 10", timeoutMs: 500 });
  const timedOut = await timed.exited;
  assert.equal(timedOut.timedOut, true);
  assert.ok(timedOut.elapsedMs < 8000);
});

test("a named shell session says whether a command has its terminal, and one that runs a command cannot say", { skip: windows }, async (t) => {
  const previous = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  t.after(() => { if (previous === undefined) delete process.env.SHELL; else process.env.SHELL = previous; });
  const api = registryFor(t).connect();
  const shell = api.startPtySession("shell", {});
  await eventually(async () => shell.info().outputBytes, (bytes) => bytes > 0);
  assert.equal(await eventually(() => shell.busy(), (busy) => busy === false), false);
  shell.write("sleep 5\r");
  assert.equal(await eventually(() => shell.busy(), (busy) => busy === true), true);
  shell.write("\x03");
  assert.equal(await eventually(() => shell.busy(), (busy) => busy === false), false);
  assert.equal(await api.startPtySession("job", { command: "sleep 30" }).busy(), null);
});
