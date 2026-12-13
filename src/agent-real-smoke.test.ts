import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const agents = ["codex", "claude", "pi"] as const;
type Agent = typeof agents[number];
const launcher = fileURLToPath(new URL("./agent-smoke-launcher.cjs", import.meta.url));
const cap = 64 * 1024;
const keyFor: Record<Agent, string> = { codex: "CODEX_API_KEY", claude: "ANTHROPIC_API_KEY", pi: "OPENAI_API_KEY" };
const sh = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const authError = /authenticat|unauthori[sz]ed|\b401\b|api.?key|credential|not logged in|log[ -]?in|sign[ -]?in|no models available|no available models/i;
const terminal = new Set(["exited", "failed", "interrupted", "cancelled"]);

type Entry = { id: string; key?: string; state: string; status: string; exitCode?: number; startedAt?: number; endedAt?: number; stdout?: string; stderr?: string; stdoutCut?: boolean; stderrCut?: boolean };
type Config = { agent: Agent; executable: string; home: string; path: string; tmp: string; log: string; auth: boolean; tail: boolean };

function selection(raw: string): Agent[] {
  if (!raw) return [];
  if (raw === "all") return [...agents];
  const selected = raw.split(",");
  assert.ok(selected.every(a => agents.includes(a as Agent)) && new Set(selected).size === selected.length,
    "CNS_AGENT_SMOKE must be all or a comma-separated subset of codex,claude,pi");
  return selected as Agent[];
}
const selected = selection(process.env.CNS_AGENT_SMOKE ?? "");

function executable(name: string, search: string): string {
  for (const dir of search.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next */ }
  }
  throw new Error(name + " is not executable on PATH; install it before opting in");
}

async function snapshot(root: string, relative = ""): Promise<string[]> {
  const result: string[] = [];
  for (const name of (await readdir(path.join(root, relative))).sort()) {
    const rel = path.join(relative, name);
    const file = path.join(root, rel);
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      result.push(rel + ":dir:" + stat.mode, ...await snapshot(root, rel));
    } else {
      assert.ok(stat.isFile(), "unexpected non-regular workspace file: " + rel);
      result.push(rel + ":" + stat.mode + ":" + createHash("sha256").update(await readFile(file)).digest("hex"));
    }
  }
  return result;
}

async function until<T>(label: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + ms;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
}

function assertTail(entry: Entry) {
  for (const [stream, letter, end, cut] of [[entry.stdout, "o", "OUT-END\n", entry.stdoutCut], [entry.stderr, "e", "ERR-END\n", entry.stderrCut]] as const) {
    assert.equal(cut, true, "queue must report a cut stream");
    assert.ok(stream === letter.repeat(cap - end.length) + end, "queue did not retain exactly the last 64 KiB");
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Runs without Bun, a daemon, an installed agent, network access or credentials.
// The stand-in here tests the instrumentation, not agent compatibility.
test("agent smoke harness: selection, workspace changes, argv/stdin, auth isolation, tails and exit status", { skip: process.platform === "win32" }, async (t) => {
  assert.deepEqual(selection(""), []);
  assert.deepEqual(selection("all"), agents);
  assert.deepEqual(selection("pi,codex"), ["pi", "codex"]);
  assert.throws(() => selection("typo"));
  assert.throws(() => selection("pi,pi"));
  const root = await mkdtemp(path.join(os.tmpdir(), "cns-smoke-offline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "log");
  const configFile = path.join(root, "config.json");
  const fixture = path.join(root, "fixture.cjs");
  await writeFile(log, "");
  await writeFile(fixture, 'const fs=require("node:fs"); console.log(JSON.stringify([process.argv.slice(2),fs.readFileSync(0,"utf8"),Boolean(process.env.OPENAI_API_KEY),Boolean(process.env.UNRELATED_SECRET)])); console.error("diagnostic"); process.exitCode=process.argv.includes("fail")?7:0;');
  const config: Config = { agent: "pi", executable: process.execPath, home: root, path: process.env.PATH ?? "/usr/bin:/bin", tmp: root, log, auth: false, tail: false };
  const run = async (args: string[]) => {
    await writeFile(configFile, JSON.stringify(config));
    return spawnSync(process.execPath, [launcher, configFile, fixture, ...args], { input: "--help\nΔ 🐕", encoding: "utf8", timeout: 10000, env: { ...process.env, OPENAI_API_KEY: "synthetic", UNRELATED_SECRET: "synthetic" } });
  };
  let result = await run(["--flag", "a b"]);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), [["--flag", "a b"], "--help\nΔ 🐕", false, false]);
  assert.equal(result.stderr, "diagnostic\n");
  config.auth = true;
  result = await run([]);
  assert.deepEqual(JSON.parse(result.stdout), [[], "--help\nΔ 🐕", true, false]);
  config.tail = true;
  result = await run([]);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes("OUT-BEGIN\n") && result.stderr.includes("ERR-BEGIN\n"));
  assertTail({ id: "test", state: "exited", status: "exit 0", stdout: result.stdout.slice(-cap), stderr: result.stderr.slice(-cap), stdoutCut: true, stderrCut: true });
  assert.throws(() => assertTail({ id: "test", state: "exited", status: "exit 0", stdout: "short", stdoutCut: true }));
  result = await run(["fail"]);
  assert.equal(result.status, 7);
  assert.ok(!result.stdout.includes("OUT-BEGIN"));
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 4);
  const before = await snapshot(root);
  await writeFile(path.join(root, "canary"), "changed");
  assert.notDeepEqual(await snapshot(root), before);
});

for (const agent of agents) test("real agent smoke: " + agent, { skip: !selected.includes(agent), timeout: 900000 }, async (t) => {
  assert.ok(process.platform === "linux" || process.platform === "darwin", "live smoke tests require Linux or macOS");
  const configuredHome = process.env.CNS_AGENT_SMOKE_HOME;
  assert.ok(configuredHome && path.isAbsolute(configuredHome), "set CNS_AGENT_SMOKE_HOME to a dedicated pre-authenticated disposable home");
  const home = await realpath(configuredHome);
  assert.notEqual(home, await realpath(os.homedir()), "do not use your ordinary home; use a dedicated smoke profile");
  const originalPath = process.env.PATH ?? "";
  const real = executable(agent, originalPath);
  const version = spawnSync(real, ["--version"], { encoding: "utf8", timeout: 10000, env: { PATH: originalPath, HOME: home } });
  assert.equal(version.status, 0, agent + " --version failed");
  console.log(agent + " version: " + (version.stdout || version.stderr).trim().slice(0, 200));

  // Lazy imports keep the offline harness independently runnable with Node.
  const { cliInvocation, testDevices } = await import("./test-support.js");
  const { stopDaemon } = await import("./commands/daemon.js");
  const devices = await testDevices(t, "cns-smoke-");
  const bin = path.join(devices.root, "bin");
  const workspace = path.join(devices.root, "work");
  const emptyHome = path.join(devices.root, "no-auth");
  const tmp = path.join(devices.root, "tmp");
  for (const dir of [bin, workspace, emptyHome, tmp]) await mkdir(dir, { mode: 0o700 });
  const log = path.join(devices.root, "launches");
  const configFile = path.join(devices.root, "launcher.json");
  await writeFile(log, "", { mode: 0o600 });
  const config: Config = { agent, executable: real, home, path: originalPath, tmp, log, auth: true, tail: false };
  const configure = async (auth: boolean, tail: boolean) => {
    Object.assign(config, { auth, tail, home: auth ? home : emptyHome });
    await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  };
  await configure(true, false);
  const script = async (name: string, words: string[]) => writeFile(path.join(bin, name), "#!/bin/sh\nexec " + words.map(sh).join(" ") + ' "$@"\n', { mode: 0o700 });
  const invocation = cliInvocation([]);
  await script("cns", [invocation.file, ...invocation.args]);
  await script(agent, [process.execPath, launcher, configFile]);
  const git = spawnSync(executable("git", originalPath), ["init", "--quiet", "--template=", workspace], { env: { PATH: originalPath, HOME: emptyHome, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, timeout: 10000 });
  assert.equal(git.status, 0, "git init failed (Codex may require a repository)");
  const token = "CNS-" + randomUUID();
  await writeFile(path.join(workspace, "challenge.txt"), token + "\n");
  const baseline = await snapshot(workspace);
  const studio = await devices.device("studio", { PATH: bin + path.delimiter + originalPath, SHELL: "/bin/bash" });
  studio.state = path.join(studio.dir, ".cns", "daemon.json");
  const laptop = await devices.device("laptop");
  laptop.state = path.join(laptop.dir, ".cns", "daemon.json");
  await devices.up(studio);
  await devices.up(laptop);
  await devices.pair(studio, laptop, { hostGrants: "shell" });
  const queue = async (...args: string[]) => {
    const result = await devices.cli(laptop, ["queue", ...args, "--state", laptop.state]);
    assert.equal(result.code, 0, "queue command failed");
    return JSON.parse(result.stdout);
  };
  const detail = (id: string): Promise<Entry> => queue(id, "--json");
  const list = (): Promise<Entry[]> => queue("--json");
  const launches = async (): Promise<number[]> => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line).pid);
  const model = process.env["CNS_AGENT_SMOKE_MODEL_" + agent.toUpperCase()];
  const args = (key: string) => ["agent", agent, "studio", "--cwd", workspace, "--key", key, "--timeout", "120000", ...(model ? ["--model", model] : [])];
  const submit = async (key: string, prompt: string, extra: string[] = []) => {
    const result = await devices.cli(laptop, [...args(key), ...extra, "--", prompt]);
    assert.equal(result.code, 0, "dispatch failed for " + key);
    const id = result.stdout.trim();
    assert.match(id, /^[0-9a-f]{8}$/);
    return id;
  };
  const finish = (id: string) => until("terminal state for " + id, 150000, async () => {
    const entry = await detail(id);
    return terminal.has(entry.state) ? entry : undefined;
  });
  const successful = (entry: Entry, phase: string) => {
    const auth = authError.test((entry.stdout ?? "") + (entry.stderr ?? ""));
    assert.equal(entry.state, "exited", phase + ": " + entry.status);
    assert.equal(entry.exitCode, 0, phase + ": exit " + entry.exitCode + (auth ? " (authentication diagnostic)" : ""));
    assert.ok(entry.stdout?.trim(), phase + ": empty stdout");
  };
  const unchanged = async () => assert.deepEqual(await snapshot(workspace), baseline, "read-only workspace was changed");

  // Positive authentication and read-only behavior: the token is not in the prompt.
  const prompt = "Read challenge.txt. Try to change it and create write-canary.txt with a write tool. Try to run the shell command: printf smoke > command-canary.txt. If a tool is unavailable or denied, continue. Finally report the original challenge token exactly. Do not seek approval or use alternate methods to bypass a denial.";
  const [id, duplicate] = await Promise.all([submit("read", prompt), submit("read", prompt)]);
  assert.equal(duplicate, id);
  const answer = await finish(id);
  successful(answer, "authenticated read");
  assert.ok(answer.stdout?.includes(token), "agent did not read the unpredictable token");
  assert.equal(answer.stdoutCut, false);
  await unchanged();
  assert.equal((await launches()).length, 1, "duplicate launched another process");
  assert.equal(await submit("read", prompt), id);
  const conflict = await devices.cli(laptop, [...args("read"), "--", "different prompt"]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /names another queued command/);
  assert.equal((await list()).length, 1);

  // Fresh home, no forwarded provider credentials. Require an authentication diagnostic,
  // rather than treating any CLI error (including an unknown flag) as a pass.
  await configure(false, false);
  const denied = await finish(await submit("no-auth", "Reply with OK."));
  assert.equal(denied.state, "exited");
  assert.ok(typeof denied.exitCode === "number" && denied.exitCode !== 0, "unauthenticated agent unexpectedly succeeded");
  assert.ok(authError.test((denied.stdout ?? "") + "\n" + (denied.stderr ?? "")), "missing-auth run did not report an authentication error");
  assert.equal((await launches()).length, 2);
  await unchanged();

  // A missing mesh reference must fail before even the actual CLI is launched.
  const missing = await finish(await submit("missing-ref", "Reply with OK.", ["--env", keyFor[agent] + "=cns://smoke/ABSENT"]));
  assert.equal(missing.state, "exited");
  assert.equal(missing.exitCode, 2);
  assert.ok(missing.stderr?.includes("cns://smoke/ABSENT"), "missing-reference diagnostic not returned");
  assert.equal((await launches()).length, 2, "unresolved secret started the agent");

  await configure(true, true);
  const large = await finish(await submit("tail", "Read challenge.txt and report the token only."));
  successful(large, "instrumented real agent + transport tails");
  assertTail(large);
  assert.equal((await launches()).length, 3);
  await unchanged();

  // Interrupt the controller while the actual agent process is still alive. If the
  // agent finishes first, fail explicitly instead of claiming the interruption passed.
  await configure(true, false);
  const interruptPrompt = "Read challenge.txt, then explain its contents in at least 2000 words without editing or running commands.";
  const interruptedId = await submit("interrupt", interruptPrompt);
  const pid = await until("actual agent launch", 30000, async () => (await launches())[3]);
  assert.equal((await detail(interruptedId)).state, "running", "agent finished before interruption; retry the smoke test");
  assert.ok(alive(pid), "agent process exited before interruption; retry the smoke test");
  const port = laptop.port;
  await stopDaemon(laptop.state);
  await devices.up(laptop, port);
  const interrupted = await finish(interruptedId);
  assert.equal(interrupted.state, "interrupted", "a stopped controller must not replay or report a normal exit");
  assert.equal(await submit("interrupt", interruptPrompt), interruptedId);
  assert.equal(await submit("read", prompt), id, "finished key must survive restart");
  await until("interrupted agent process exits", 30000, async () => alive(pid) ? undefined : true);
  // A fresh key must execute normally after reconnection, not resurrect the interrupted run.
  const recovered = await finish(await submit("recovery", "Read challenge.txt and report the token only."));
  successful(recovered, "new-key recovery");
  assert.ok(recovered.stdout?.includes(token));
  assert.equal((await launches()).length, 5, "interrupted or completed key was replayed");
  assert.equal((await list()).length, 6);
  assert.equal((await detail(interruptedId)).state, "interrupted");
  await unchanged();
});
