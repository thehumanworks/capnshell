import { spawn } from "node:child_process";
import os from "node:os";
import type { Readable } from "node:stream";
import { agentArgv, agentCommand, checkedRun, type AgentRun } from "../agents.js";
import { pipeConcealed, secretsOf, tooShort, variablePatterns } from "../concealed-output.js";
import type { Patterns } from "../conceal.js";
import { errorMessage } from "../errors.js";
import { noCoreDumps } from "../no-core.js";
import type { ExpectedPeer } from "../options.js";
import { programEnv } from "../program-env.js";

/**
 * cns agent (docs/adr/0037-agent-runs.md): queue a coding agent's run for paired devices, as cns
 * run --when-online queues a command, and cns agent exec, which is that command on the device.
 */

/** An agent's run takes minutes: long enough for most, short enough that a stuck one ends. */
export const AGENT_TIMEOUT_MS = 15 * 60 * 1000;

/** `cns agent AGENT DEVICE[,DEVICE] -- PROMPT`: hand the run to this device's daemon and print its ID. */
export async function agentQueue(run: AgentRun, devices: ExpectedPeer[], asJob: boolean, options: { cwd?: string; timeoutMs?: number; at?: number; key?: string }): Promise<number> {
  const command = agentCommand(run);
  if (command.length > 8192) {
    throw new Error(`The prompt is too long: with it, the command for the device is ${command.length} characters, and a queued command holds 8192. Shorten it, or put the detail in a file on the device and name the file in the prompt.`);
  }
  const { queueRun } = await import("./queue-cli.js");
  const { cwd, timeoutMs = AGENT_TIMEOUT_MS, at, key } = options;
  // The prompt may have come from stdin, so nothing is left there for a command.
  return await queueRun({
    expect: devices[0]!, command, timeoutMs, stdin: false, queue: { ...at === undefined ? {} : { at }, ...key === undefined ? {} : { key } },
    ...cwd === undefined ? {} : { cwd }, ...asJob ? { fleet: devices } : {},
  });
}

/** What was piped to cns agent, as the prompt. */
export async function promptFromStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("cns agent needs a prompt: give it after --, as in cns agent claude studio -- 'Summarise the README', or pipe it in.");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Characters cmd.exe reads as they are: a batch file's arguments are checked against them. */
const PLAIN = /^[A-Za-z0-9_.\/:+,*=\\ -]+$/;

/**
 * `cns agent exec`: start the agent here, without a shell, with the prompt on its stdin. Each
 * --env is a mesh secret this device reads; if one does not resolve, or is too short to conceal,
 * the agent is not started. What the agent prints is passed on with those values concealed.
 * Resolves with the agent's exit status, or 1 when it exits 0 without an answer.
 */
export async function agentExec(given: AgentRun): Promise<number> {
  const run = checkedRun(given);
  const [program, ...args] = agentArgv(run);
  let env: NodeJS.ProcessEnv = process.env;
  let conceal: Patterns | undefined;
  if (run.env?.length) {
    const { bound } = await import("./secret-refs.js");
    const { env: values, secret } = await bound({ env: run.env }, "run");
    const { patterns, short } = variablePatterns(secretsOf(values, secret));
    if (short.length) throw new Error(`${tooShort(short).trim()} cns agent starts an agent only with keys it can conceal, so ${run.agent} was not started.`);
    conceal = patterns;
    env = { ...process.env, ...values };
    noCoreDumps();
  }
  const found = Bun.which(program!, { PATH: process.env.PATH ?? "" });
  if (!found) {
    console.error(`cns: ${program} is not on the PATH of this device's daemon, so there is no agent to start. Install ${program} here, or start the daemon from a shell that finds it (cns up --install, then cns daemon restart). PATH is ${process.env.PATH ?? "not set"}`);
    return 127;
  }
  // npm installs an agent on Windows as a batch file, which only cmd.exe runs. Every word it gets was checked to be plain.
  const batch = process.platform === "win32" && /\.(cmd|bat)$/i.test(found);
  if (batch && ![found, ...args].every((word) => PLAIN.test(word))) {
    console.error(`cns: ${found} is a batch file in a folder whose name cmd.exe would not read as it is, so ${program} was not started. Install ${program} in a folder with a plain name.`);
    return 126;
  }
  const options = { env: programEnv(env), stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"], windowsHide: true };
  const child = batch ? spawn(`"${found}" ${args.join(" ")}`, { ...options, shell: true }) : spawn(found, args, options);
  let answered = false;
  child.stdout.on("data", (chunk: Buffer) => { answered ||= chunk.toString().trim() !== ""; });
  const unread = () => { child.kill(); };
  const pass = (from: Readable, to: NodeJS.WriteStream) => conceal
    ? pipeConcealed(from, to, conceal, unread)
    : new Promise<void>((resolve) => { from.pipe(to, { end: false }); from.once("close", resolve); from.once("end", resolve); });
  const output = Promise.all([pass(child.stdout, process.stdout), pass(child.stderr, process.stderr)]);
  // An agent that ends before it reads the prompt closes the pipe: its exit says why.
  child.stdin.on("error", () => {});
  child.stdin.end(run.prompt);
  const signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
    const handler = () => { child.kill(signal); };
    try { process.on(signal, handler); } catch {}
    return [signal, handler] as const;
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.once("error", (error) => reject(new Error(`Could not start ${found}: ${errorMessage(error)}`)));
    child.once("close", (status, signal) => void output.then(() => resolve(status ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1))));
  }).finally(() => { for (const [signal, handler] of signals) process.off(signal, handler); });
  if (code === 0 && !answered) {
    console.error(`cns: ${program} exited 0 without printing an answer, so this run counts as failed. What it wrote to stderr, above, may say why.`);
    return 1;
  }
  return code;
}
