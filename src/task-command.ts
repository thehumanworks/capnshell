import { Command, commandLine, describe, handler, helpCommand, operand, optionalOperand, text, toggle, type AnyCommand } from "./cli-kit.js";
import { noWakeFlag, stateFlag, type Act } from "./peer-commands.js";

/**
 * `cns task`: jobs saved on this device, each started by name as the named session of its own
 * name on its paired device (commands/task-cli.ts, saved-jobs.ts, docs/adr/0036-saved-jobs.md).
 */

const TASK_HELP = [
  "A job is a command in a folder on one paired device, saved on this device under a name. The",
  "name is also the name of the session the job runs as, so cns sessions, screen, keys, kill and",
  "shell --attach reach it by that name too.",
  "  cns task add watch beelink --cwd /home/me/code/app -- bun run watch",
  "  cns task watch           (starts it on beelink, or joins it when it runs)",
  "  cns task                 (lists every job, with its device and whether it runs now)",
  "  cns task rm watch        (forgets the job; a session that runs keeps running)",
  "cns task NAME starts the job as the named session NAME on its device, with the saved folder and",
  "command, as cns shell DEVICE --name NAME -- COMMAND starts one, and needs the same sessions grant",
  "there. When the session NAME runs there already, it is left as it is. When its program has ended,",
  "the device still holds the session, with its final screen, and refuses a new one by that name, as",
  "cns shell --name does. When the device says that session ran the job's own command and how it",
  "ended, cns task removes it, as cns kill does, and starts the job again: its final screen is lost,",
  "so read it first with cns screen DEVICE NAME if it matters. Removing a run that another device",
  "started needs sessions:kill there. Any other ended session of that name is left as it is, and cns",
  "task says to look at it with cns screen DEVICE NAME and end it with cns kill DEVICE NAME first.",
  "At a terminal it then joins the session as cns shell DEVICE --attach NAME does: Ctrl-] (or",
  "CNS_KEY) detaches and leaves it running. Without a terminal, or with -d, it returns once the job",
  "runs, and says how to look at it: cns screen DEVICE NAME, or cns shell DEVICE --attach NAME.",
  "The job keeps the device's key, and starts only on the device paired under it; if the name now",
  "belongs to another device, save the job again. cns task asks each device for its sessions, at once",
  "and within 10 seconds, as cns sessions does; a device that cannot be asked is named on stderr, its",
  "jobs show as unknown, and cns task exits 1. --json prints [{ name, device, cwd, command, state,",
  "status, reason? }], state being running, ended, not-started or unknown.",
  "The jobs are kept in a private file in a private folder on this device: ~/.cns/daemon-tasks.json",
  "(in CNS_CONFIG_DIR when it is set), or beside the file --state names. The command is kept as",
  "typed, so a secret's value does not belong in it: read it on the device instead, for example",
  "with cns secret run there.",
].join("\n");

/** `cns task` and its subcommands; `act` is how cli-program makes every action. */
export function taskCommand(act: Act = handler): AnyCommand {
  const tasks = () => import("./commands/task-cli.js");
  const state = stateFlag("The local daemon's state file; the jobs are kept beside it");
  const job = { name: optionalOperand("name", "A saved job's name; without one, every job is listed"), options: {
    detached: toggle("detached", "d", "Start the job if it does not run, and return without joining it"),
    json: toggle("json", "j", "Without a name: print the jobs as JSON"),
    noWake: noWakeFlag,
    state,
  } };
  return Command.make("task", job, act(async ({ name, options: { detached, json, noWake, state: file } }) => {
    if (name === undefined) {
      if (detached || noWake) throw new Error("-d and --no-wake go with a job's name: cns task NAME -d.");
      process.exitCode = await (await tasks()).taskList({ json, state: file });
      return;
    }
    if (json) throw new Error("--json goes with the list: cns task --json.");
    process.exitCode = await (await tasks()).taskStart(name, { detached, state: file, wake: !noWake });
  })).pipe(
    describe("Start a saved job on its paired device by name, or list the saved jobs", TASK_HELP, "[name] [options]"),
    Command.withSubcommands([
      Command.make("add", {
        name: operand("name", "The job's name, which is also its session's"),
        device: operand("device", "The paired device that runs it"),
        command: commandLine("command"),
        options: { cwd: text("cwd", "w", "path", "Absolute folder on the device the job starts in, kept as typed (default: the home there)"), state },
      }, act(async ({ name, device, command, options }, invocation) => {
        // What came after -- is the command: a device's name typed after it is no device.
        if (invocation.rest !== undefined && command.length < invocation.rest.length) throw new Error("task add takes the name and the device before --: cns task add NAME DEVICE -- COMMAND.");
        (await tasks()).taskAdd(name, device, invocation.rest === undefined ? undefined : command.join(" "), options);
      })).pipe(describe("Save a job: a command to start in a folder on a paired device, under a name", [
        "Everything after -- is the command, in the device's shell syntax, as cns shell takes it; several",
        "words are joined with spaces. It is kept as typed in a private file on this device, so a secret's",
        "value does not belong in it. The name cannot be add, rm, list or help.",
        "Example: cns task add watch beelink --cwd /home/me/code/app -- bun run watch",
      ].join("\n"), "<name> <device> [options] -- <command...>")),
      Command.make("rm", { name: operand("name", "The saved job's name"), options: { state } },
        act(async ({ name, options }) => { (await tasks()).taskRemove(name, options); })).pipe(
        describe("Forget a saved job; a session it runs as keeps running, and cns kill DEVICE NAME ends it")),
      Command.make("list", { options: { json: toggle("json", "j", "Print the jobs as JSON"), state } },
        act(async ({ options }) => { process.exitCode = await (await tasks()).taskList(options); })).pipe(
        describe("List the saved jobs, with their devices and whether each runs now (also cns task)")),
      helpCommand(["cns", "task"]),
    ]),
  );
}
