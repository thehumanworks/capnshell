import assert from "node:assert/strict";
import test from "node:test";
import { agentArgv, agentCommand, checkedRun, decodedPrompt, type AgentRun } from "./agents.js";

test("the command queued for a device holds only characters every shell reads as they are, and carries the prompt whole", () => {
  const prompt = "--help\n@files '$(touch INJECTED)' `touch INJECTED`\\c \"q\" ; & | > %PATH% $env:X\nΔ 🐕\t";
  const command = agentCommand({ agent: "pi", prompt, model: "anthropic/claude-sonnet-4-6", env: ["ANTHROPIC_API_KEY=cns://home/ANTHROPIC_API_KEY"] });
  assert.match(command, /^[A-Za-z0-9_.\/:+= -]+$/);
  const words = command.split(" ");
  assert.deepEqual(words.slice(0, 9), ["cns", "agent", "exec", "pi", "--model", "anthropic/claude-sonnet-4-6", "--env", "ANTHROPIC_API_KEY=cns://home/ANTHROPIC_API_KEY", "--prompt-b64"]);
  assert.equal(words.length, 10);
  assert.equal(decodedPrompt(words[9]!), prompt);
  assert.throws(() => decodedPrompt("a b; rm"), /base64url/);
});

test("each agent starts read-only, without a saved session, with the model only when one is named", () => {
  assert.deepEqual(agentArgv({ agent: "claude" }), ["claude", "--print", "--output-format", "text", "--no-session-persistence", "--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep", "--disallowedTools", "mcp__*"]);
  assert.deepEqual(agentArgv({ agent: "codex", model: "gpt-5" }), ["codex", "exec", "--ephemeral", "--sandbox", "read-only", "--model", "gpt-5", "-"]);
  assert.deepEqual(agentArgv({ agent: "pi" }), ["pi", "--print", "--mode", "text", "--no-session", "--no-extensions", "--tools", "read,grep,find,ls"]);
});

test("--write, and only --write, gives each agent its tools that edit files and run commands", () => {
  assert.deepEqual(agentArgv({ agent: "claude", write: true }), ["claude", "--print", "--output-format", "text", "--no-session-persistence", "--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep,Edit,Write,Bash", "--allowedTools", "Edit,Write,Bash", "--disallowedTools", "mcp__*"]);
  assert.deepEqual(agentArgv({ agent: "codex", write: true, model: "gpt-5" }), ["codex", "exec", "--ephemeral", "--sandbox", "workspace-write", "--model", "gpt-5", "-"]);
  assert.deepEqual(agentArgv({ agent: "pi", write: true }), ["pi", "--print", "--mode", "text", "--no-session", "--no-extensions", "--tools", "read,grep,find,ls,edit,write,bash"]);
  // A run says so in its queued command, where cns queue and the device's audit log show it; one without it never does.
  assert.deepEqual(agentCommand({ agent: "claude", prompt: "x", write: true }).split(" ").slice(0, 5), ["cns", "agent", "exec", "claude", "--write"]);
  for (const agent of ["claude", "codex", "pi"] as const) {
    assert.ok(!agentCommand({ agent, prompt: "--write" }).includes("--write"));
    assert.ok(!agentCommand({ agent, prompt: "x", write: false }).includes("--write"));
    assert.ok(!agentArgv({ agent }).some((word) => /write|Edit|Bash|bash/.test(word)), agent);
  }
});

test("a run is refused before anything is queued: unknown agents, empty prompts, models that are not names, and any variable but the agent's own key from a mesh secret", () => {
  const run: AgentRun = { agent: "codex", prompt: "Review it" };
  for (const [patch, said] of [
    [{ agent: "constructor" }, /starts claude, codex, pi/],
    [{ prompt: " \n" }, /prompt is empty/],
    [{ prompt: "a\0" }, /NUL/],
    [{ model: "x; touch FILE" }, /--model takes a model's name/],
    [{ model: "-rf" }, /--model takes a model's name/],
    [{ env: ["CODEX_API_KEY=raw-value"] }, /never goes on the command line/],
    [{ env: ["PATH=cns://home/PATH"] }, /sets CODEX_API_KEY/],
    [{ env: ["OPENAI_API_KEY=cns://home/KEY"] }, /sets CODEX_API_KEY/],
    [{ env: ["CODEX_API_KEY=cns://home/KEY;env"] }, /cns:\/\/MESH\/NAME/],
    [{ env: ["CODEX_API_KEY=cns://home/KEY --no-mask"] }, /cns:\/\/MESH\/NAME/],
    [{ env: ["CODEX_API_KEY"] }, /sets CODEX_API_KEY/],
    [{ env: ["CODEX_API_KEY=cns://home/A", "CODEX_API_KEY=cns://home/B"] }, /twice/],
  ] as const) assert.throws(() => checkedRun({ ...run, ...patch } as AgentRun), said, JSON.stringify(patch));
  assert.doesNotThrow(() => checkedRun({ ...run, model: "o4-mini", env: ["CODEX_API_KEY=cns://home/OPENAI_API_KEY"] }));
  assert.doesNotThrow(() => checkedRun({ agent: "pi", prompt: "x", env: ["OPENAI_API_KEY=cns://a/B", "ANTHROPIC_API_KEY=cns://a/C"] }));
});
