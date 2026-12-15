/**
 * Coding agents cns agent can start on a paired device (docs/adr/0037-agent-runs.md): what each is
 * run as, without a shell, and the command cns agent queues for the device, which is
 * `cns agent exec` there. That command holds only letters, digits and - _ . / : + =, so Bash,
 * PowerShell and any other shell read it the same way: the prompt travels as base64url, and
 * nothing in it is ever a shell's to expand.
 */

export const AGENTS = ["claude", "codex", "pi"] as const;
export type Agent = typeof AGENTS[number];

/** A run as cns agent takes it, and as cns agent exec gets it on the device. */
export interface AgentRun {
  agent: Agent;
  prompt: string;
  model?: string;
  /** VAR=cns://MESH/NAME, each a variable the agent reads its key from. */
  env?: string[];
  /** The agent may change files in its folder and run commands there (cns agent --write). Without it, it may only read. */
  write?: boolean;
}

/** The variables an agent may get from a mesh secret: its own provider keys, and nothing that steers what it runs. */
const VARIABLES: Record<Agent, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY"],
  codex: ["CODEX_API_KEY"],
  pi: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
};

const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9_./:+-]{0,159}$/;
const REFERENCE = /^cns:\/\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\/[a-zA-Z_][a-zA-Z0-9_]{0,127}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * What the agent is started as: it reads the prompt from stdin, prints its answer to stdout,
 * keeps no session, and may read and search files but not change them or run commands. With
 * `write`, it may also edit files and run commands, each by the agent's own means: Claude Code
 * gets Edit, Write and Bash, approved beforehand, as nobody is there to ask; Codex its
 * workspace-write sandbox, which keeps writes to the folder; Pi its edit, write and bash tools.
 * Either way no MCP tools or extensions, and nothing that asks is ever approved.
 */
export function agentArgv({ agent, model, write = false }: Pick<AgentRun, "agent" | "model" | "write">): string[] {
  const chosen = model === undefined ? [] : ["--model", model];
  switch (agent) {
    case "claude": return ["claude", "--print", "--output-format", "text", "--no-session-persistence", "--permission-mode", "dontAsk",
      "--tools", write ? "Read,Glob,Grep,Edit,Write,Bash" : "Read,Glob,Grep", ...write ? ["--allowedTools", "Edit,Write,Bash"] : [], "--disallowedTools", "mcp__*", ...chosen];
    case "codex": return ["codex", "exec", "--ephemeral", "--sandbox", write ? "workspace-write" : "read-only", ...chosen, "-"];
    case "pi": return ["pi", "--print", "--mode", "text", "--no-session", "--no-extensions", "--tools", write ? "read,grep,find,ls,edit,write,bash" : "read,grep,find,ls", ...chosen];
  }
}

/** The run, checked: a known agent, a prompt, a plain model name, and only the agent's own variables, each from a mesh secret. */
export function checkedRun(run: AgentRun): AgentRun {
  if (!(AGENTS as readonly string[]).includes(run.agent)) throw new Error(`cns agent starts ${AGENTS.join(", ")}: ${JSON.stringify(String(run.agent).slice(0, 64))} is none of them.`);
  if (!run.prompt.trim()) throw new Error("The prompt is empty. Give it after --, as in cns agent claude studio -- 'Summarise the README', or pipe it in.");
  if (run.prompt.includes("\0")) throw new Error("The prompt holds a NUL character, which no agent reads. Take it out.");
  if (run.model !== undefined && !MODEL.test(run.model)) throw new Error("--model takes a model's name: letters, digits and _ . / : + -, 160 characters at most, such as --model sonnet.");
  const seen = new Set<string>();
  for (const binding of run.env ?? []) {
    const at = binding.indexOf("=");
    const [variable, value] = [binding.slice(0, Math.max(at, 0)), binding.slice(at + 1)];
    const allowed = VARIABLES[run.agent];
    if (!allowed.includes(variable)) throw new Error(`--env for ${run.agent} sets ${allowed.join(" or ")}, as in --env ${allowed[0]}=cns://MESH/NAME: ${JSON.stringify(variable.slice(0, 64))} is not one of them.`);
    if (!REFERENCE.test(value)) throw new Error(`--env ${variable} takes a mesh secret, written cns://MESH/NAME, which the device reads when the agent starts. A key's value never goes on the command line: set it with cns secret set NAME.`);
    if (seen.has(variable)) throw new Error(`--env sets ${variable} twice. Give it once.`);
    seen.add(variable);
  }
  return run;
}

/** The command queued for the device: cns agent exec there, in words every shell reads alike. */
export function agentCommand(run: AgentRun): string {
  const { agent, prompt, model, env = [], write } = checkedRun(run);
  const words = ["cns", "agent", "exec", agent, ...write ? ["--write"] : [], ...model === undefined ? [] : ["--model", model], ...env.flatMap((binding) => ["--env", binding]),
    "--prompt-b64", Buffer.from(prompt, "utf8").toString("base64url")];
  return words.join(" ");
}

/** The prompt cns agent sent, from --prompt-b64. */
export function decodedPrompt(encoded: string): string {
  if (!BASE64URL.test(encoded)) throw new Error("--prompt-b64 takes the prompt as base64url, as cns agent sends it. To start an agent on a device, run cns agent AGENT DEVICE -- PROMPT.");
  return Buffer.from(encoded, "base64url").toString("utf8");
}
