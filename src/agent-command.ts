import { AGENTS } from "./agents.js";
import { choiceOperand, Command, commandLine, describe, handler, helpCommand, list, optionalOperand, text, toggle, type AnyCommand } from "./cli-kit.js";
import { parseAt } from "./options.js";
import { fleetOf, type Act } from "./peer-commands.js";
import { MAX_TIMEOUT_MS } from "./platform.js";

/**
 * `cns agent`: queue a coding agent's run for paired devices, and `cns agent exec`, which the
 * queued command runs on each device (commands/agent-cli.ts, agents.ts, docs/adr/0037-agent-runs.md).
 */

const AGENT_HELP = [
  "Starts Claude Code (claude), Codex (codex) or Pi (pi) on a paired device with a prompt, and returns",
  "at once with an ID, as cns run --when-online does: this device's daemon (cns up) keeps the run and",
  "starts it once the device is online, and not before --at. With several devices, studio,nas or",
  "--all, each gets the same prompt, as one job.",
  "  cns agent claude studio --cwd /srv/app -- 'Read the latest commit and summarise its tests.'",
  "  cns queue ID            (how it went; the agent's answer is its stdout)",
  "  cns queue ID --json     (the same as JSON: status, exitCode, stdout, stderr)",
  "  cns queue cancel ID     (cancels it, or ends it on the device)",
  "The prompt is everything after --, or what is piped in when there is no --. It is not secret: it",
  "is kept in this device's queue and shows in the device's cns audit.",
  "The agent may read and search files in --cwd, and may not change them or run commands. --write",
  "lets this one run also edit files and run commands there: claude gets its Edit, Write and Bash",
  "tools, codex its workspace-write sandbox, pi its edit, write and bash tools. That is the agent's",
  "own limit, not a sandbox of cns: a command the agent runs can reach what the device's user can.",
  "A --write run that was interrupted may have left the folder half changed. The agent keeps",
  "no session, gets the prompt on stdin, and its answer is what it prints. It runs as the device's",
  "user, with that user's own agent settings and sign-in, under the shell grant the device gives this",
  "one. The device needs the agent on its daemon's PATH, and this cns or a later one as cns there: the",
  "queued command is cns agent exec, which every shell reads the same way.",
  "--env VAR=cns://MESH/NAME gives the agent a key from a mesh secret, which the device reads when the",
  "run starts and conceals in the output: ANTHROPIC_API_KEY for claude, CODEX_API_KEY for codex,",
  "ANTHROPIC_API_KEY or OPENAI_API_KEY for pi. Only the reference is queued, never a value. Without",
  "--env the agent uses the device's own sign-in.",
  "--key NAME names the run, for scripts that may ask twice: the same run under the same key queues",
  "nothing new and prints the first ID again, for as long as the queue keeps that run (finished runs",
  "are kept 7 days, the newest 100). Another run under that key is refused. A run that was",
  "interrupted is never started again by itself: look at what it did, then queue it under a new key.",
  "--timeout is 15 minutes unless given; the queue keeps the last 64 KiB of the answer.",
].join("\n");

/** `cns agent` and `cns agent exec`; `act` is how cli-program makes every action. */
export function agentCommand(act: Act = handler): AnyCommand {
  const agents = () => import("./commands/agent-cli.js");
  const agent = choiceOperand("agent", AGENTS, "The agent to start: claude, codex or pi");
  const model = text("model", "m", "name", "The model the agent uses, by the agent's own name for it (default: the agent's)");
  const write = toggle("write", "W", "Let the agent edit files in its folder and run commands there, for this run (default: it may only read)");
  const env = list("env", "E", "VAR=cns://MESH/NAME", "Give the agent's key from a mesh secret the device reads; given again for more");
  const timeout = (value: string | undefined) => {
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value) || Number(value) > MAX_TIMEOUT_MS) throw new Error(`--timeout takes milliseconds, 0-${MAX_TIMEOUT_MS} (0 disables it).`);
    return Number(value);
  };
  return Command.make("agent", {
    agent, devices: optionalOperand("devices", "The paired device, or several: DEVICE,DEVICE"), prompt: commandLine("prompt"),
    options: {
      cwd: text("cwd", "w", "path", "Absolute folder on the device the agent works in (default: the home there)"),
      model, env, write,
      key: text("key", "k", "name", "A name for this run: queuing the same run under it again queues nothing new"),
      at: text("at", "A", "time", "Start at this local time, HH:MM or YYYY-MM-DDTHH:MM, or once the device is online after that"),
      timeout: text("timeout", "t", "ms", `End the run after this long, 0-${MAX_TIMEOUT_MS} ms (default: 900000; 0 disables it)`),
      all: toggle("all", "a", "Every paired device, in place of DEVICE"),
    },
  }, act(async ({ agent: name, devices: named, prompt: words, options }, invocation) => {
    if (options.all ? named !== undefined : named === undefined) throw new Error("cns agent takes the devices or --all, one of the two: cns agent claude studio -- PROMPT, or cns agent claude --all -- PROMPT.");
    if (invocation.rest !== undefined && words.length > invocation.rest.length) throw new Error("cns agent takes the agent and the devices before --: cns agent AGENT DEVICE -- PROMPT.");
    const devices = fleetOf(named, "cns agent claude studio,nas -- PROMPT", "start an agent on");
    const { agentQueue, promptFromStdin } = await agents();
    const prompt = invocation.rest === undefined ? await promptFromStdin() : words.join(" ");
    process.exitCode = await agentQueue({ agent: name, prompt, ...options.model === undefined ? {} : { model: options.model }, ...options.env ? { env: options.env } : {}, ...options.write ? { write: true } : {} },
      devices, options.all === true || named!.includes(","), {
        ...options.cwd === undefined ? {} : { cwd: options.cwd }, ...options.key === undefined ? {} : { key: options.key },
        ...options.at === undefined ? {} : { at: parseAt(options.at) }, ...options.timeout === undefined ? {} : { timeoutMs: timeout(options.timeout)! },
      });
  })).pipe(
    describe("Start a coding agent (claude, codex or pi) on paired devices with a prompt, queued as cns run --when-online queues a command", AGENT_HELP, "<agent> <device>[,<device>...] [options] -- <prompt...>"),
    Command.withSubcommands([
      Command.make("exec", { agent, options: { model, env, write, promptB64: text("prompt-b64", "p", "base64url", "The prompt, as cns agent encodes it") } },
        act(async ({ agent: name, options }) => {
          if (options.promptB64 === undefined) throw new Error("cns agent exec runs on a device, as the command cns agent queued for it. To start an agent on a device, run cns agent AGENT DEVICE -- PROMPT.");
          const [{ agentExec }, { decodedPrompt }] = await Promise.all([agents(), import("./agents.js")]);
          process.exitCode = await agentExec({ agent: name, prompt: decodedPrompt(options.promptB64), ...options.model === undefined ? {} : { model: options.model }, ...options.env ? { env: options.env } : {}, ...options.write ? { write: true } : {} });
        })).pipe(describe("Start the agent on this device, as the command cns agent queues does", [
        "cns agent queues this command for a device; it is not meant to be typed. It starts the agent",
        "without a shell, with the prompt on its stdin, reads each --env from this device's mesh secrets",
        "and conceals their values in what the agent prints. If a secret does not resolve, the agent is",
        "not started and the status is 2. It exits with the agent's status, 127 when the agent is not",
        "on PATH, and 1 when the agent exits 0 without printing an answer.",
      ].join("\n"))),
      helpCommand(["cns", "agent"]),
    ]),
  );
}
