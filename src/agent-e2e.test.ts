import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { agentCommand } from "./agents.js";
import { cliInvocation, testDevices } from "./test-support.js";

const sh = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
const prompt = "--help\n@files '$(touch INJECTED)' `touch INJECTED`\\c \"q\" ; & | >\nΔ 🐕";

/** A folder with `cns`, which is this cns, and stand-ins for the agents: each prints its arguments, then its stdin. */
async function tools(root: string): Promise<string> {
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const script = async (name: string, body: string) => { await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`); await chmod(path.join(bin, name), 0o755); };
  const { file, args } = cliInvocation([]);
  await script("cns", `exec ${[file, ...args].map(sh).join(" ")} "$@"`);
  await script("claude", `printf '%s\\n' "$*"\ncat\necho to-stderr >&2`);
  await script("codex", "cat > /dev/null");
  await script("pi", "cat > /dev/null; echo broke >&2; exit 7");
  return bin;
}

test("cns agent exec starts the agent without a shell, with the prompt on stdin, and says what is wrong when it cannot", { skip: process.platform === "win32", timeout: 60000 }, async (t) => {
  const devices = await testDevices(t, "cns-agent-exec-");
  const bin = await tools(devices.root);
  const studio = await devices.device("studio", { PATH: `${bin}:/usr/bin:/bin` });
  const exec = (run: Parameters<typeof agentCommand>[0], env = studio) => devices.cli(env, agentCommand(run).split(" ").slice(1));

  const ran = await exec({ agent: "claude", prompt, model: "sonnet" });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(ran.stdout, `--print --output-format text --no-session-persistence --permission-mode dontAsk --tools Read,Glob,Grep --disallowedTools mcp__* --model sonnet\n${prompt}`);
  assert.equal(ran.stderr, "to-stderr\n");
  // --write reaches the agent as its own flags, and only when the queued command has it.
  const writing = await exec({ agent: "claude", prompt: "hi", write: true });
  assert.equal(writing.stdout, "--print --output-format text --no-session-persistence --permission-mode dontAsk --tools Read,Glob,Grep,Edit,Write,Bash --allowedTools Edit,Write,Bash --disallowedTools mcp__*\nhi");

  // Exit 0 without an answer is not a success; the agent's own failure keeps its status and stderr.
  const silent = await exec({ agent: "codex", prompt: "hi" });
  assert.equal(silent.code, 1);
  assert.match(silent.stderr, /cns: codex exited 0 without printing an answer, so this run counts as failed\./);
  const failed = await exec({ agent: "pi", prompt: "hi" });
  assert.equal(failed.code, 7);
  assert.equal(failed.stderr, "broke\n");

  // No agent on the daemon's PATH: 127, and what to do.
  const bare = await devices.device("bare", { PATH: "/usr/bin:/bin" });
  const missing = await exec({ agent: "claude", prompt: "hi" }, bare);
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /cns: claude is not on the PATH of this device's daemon, so there is no agent to start\. Install claude here/);

  // A secret this device does not hold: the agent is not started, and the status is 2.
  const unresolved = await exec({ agent: "claude", prompt: "hi", env: ["ANTHROPIC_API_KEY=cns://home/NOPE"] });
  assert.equal(unresolved.code, 2, unresolved.stderr);
  assert.equal(unresolved.stdout, "");
  assert.match(unresolved.stderr, /cns:\/\/home\/NOPE/);

  // Typed by hand, without a prompt: it says what to run instead.
  const typed = await devices.cli(studio, ["agent", "exec", "claude"]);
  assert.equal(typed.code, 1);
  assert.match(typed.stderr, /To start an agent on a device, run cns agent AGENT DEVICE -- PROMPT\./);
});

test("cns agent queues the run for a paired device, cns queue --json has the answer, and a key queues it once", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-agent-");
  const bin = await tools(devices.root);
  const studio = await devices.device("studio", { PATH: `${bin}:/usr/bin:/bin`, SHELL: "/bin/bash" });
  const laptop = await devices.device("laptop");
  // The daemon's state at its default path, where cns agent finds it, as cns run --when-online does.
  laptop.state = path.join(laptop.dir, ".cns", "daemon.json");
  await devices.up(studio);
  await devices.up(laptop);
  await devices.pair(studio, laptop);
  const state = ["--state", laptop.state];
  const queue = async (...args: string[]) => await devices.cli(laptop, ["queue", ...args, ...state]);

  // Refused here, before anything is queued.
  const literal = await devices.cli(laptop, ["agent", "claude", "studio", "--env", "ANTHROPIC_API_KEY=sk-live", "--", "hi"]);
  assert.equal(literal.code, 1);
  assert.match(literal.stderr, /A key's value never goes on the command line/);
  const long = await devices.cli(laptop, ["agent", "claude", "studio", "--", "x".repeat(7000)]);
  assert.equal(long.code, 1);
  assert.match(long.stderr, /The prompt is too long: with it, the command for the device is \d+ characters, and a queued command holds 8192\./);
  assert.match((await queue()).stderr, /Nothing is queued/);

  const args = ["agent", "claude", "studio", "--cwd", studio.dir, "--key", "review:42", "--model", "sonnet"];
  const queued = await devices.cli(laptop, [...args, "--", prompt]);
  assert.equal(queued.code, 0, queued.stderr);
  const id = queued.stdout.trim();
  assert.match(id, /^[0-9a-f]{8}$/);

  let entry: Record<string, unknown> = {};
  for (const until = Date.now() + 90000; entry.state !== "exited";) {
    assert.ok(Date.now() < until, `the run did not end: ${JSON.stringify(entry)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    entry = JSON.parse((await queue(id, "--json")).stdout);
  }
  assert.equal(entry.status, "exit 0", JSON.stringify(entry));
  assert.equal(entry.exitCode, 0);
  assert.equal(entry.key, "review:42");
  assert.equal(entry.device, "studio");
  assert.equal(entry.cwd, studio.dir);
  assert.equal(entry.timeoutMs, 900000);
  assert.equal(entry.stdout, `--print --output-format text --no-session-persistence --permission-mode dontAsk --tools Read,Glob,Grep --disallowedTools mcp__* --model sonnet\n${prompt}`);
  assert.equal(entry.stderr, "to-stderr\n");
  assert.equal(entry.stdoutCut, false);
  assert.equal(entry.command, agentCommand({ agent: "claude", prompt, model: "sonnet" }));

  // The list as JSON has the same command, without its output.
  const listed = JSON.parse((await queue("--json")).stdout) as Array<Record<string, unknown>>;
  assert.deepEqual(listed.map((each) => [each.id, each.status, "stdout" in each]), [[id, "exit 0", false]]);

  // The same run under the same key, here with the prompt piped in: nothing new, and the first ID.
  const again = await devices.cli(laptop, args, prompt);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout.trim(), id);
  assert.match(again.stderr, new RegExp(`cns: the key review:42 was queued before, as ${id}, so nothing new was queued\\.`));
  // Another prompt under it is refused.
  const other = await devices.cli(laptop, [...args, "--", "something else"]);
  assert.equal(other.code, 1);
  assert.match(other.stderr, new RegExp(`The key review:42 names another queued command, ${id}, so nothing was queued\\.`));
  assert.equal((JSON.parse((await queue("--json")).stdout) as unknown[]).length, 1);
});
