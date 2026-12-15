# ADR 0037: Agent runs

- Status: accepted
- Date: 2026-12-12

## Context

Tomas wants to hand a coding agent (Claude Code, Codex or Pi) a prompt on one of his devices from
another, for work such as "read the latest commit on studio and summarise its tests", also when the
device is asleep, and from scripts that may ask twice. He wrote an adapter outside cns for it: a
Bun program that called `cns run --when-online` with a Bash command line, kept its own SQLite
journal for idempotency keys, and read results by parsing the text `cns queue` prints, for cns
2.44.0 exactly. Most of that existed only because the adapter was outside cns: the daemon's queue
already keeps each command durably, runs it at most once, binds it to the device's key, and holds
its output.

## Decision

- **`cns agent AGENT DEVICE[,DEVICE] -- PROMPT` queues a run.** It builds one command and hands it
  to this device's daemon exactly as `cns run --when-online` does (ADR 0012), or for several
  devices or `--all` as one job (ADR 0035). `--at`, `--cwd` and `--timeout` mean what they mean
  there; the timeout is 15 minutes unless given. It prints the command's or job's ID. `cns queue`,
  `cns queue ID` and `cns queue cancel` show, read and cancel it. There is no second store, and no
  new call between devices.
- **No new grant.** The device sees an ordinary command from this one, under the `shell` grant it
  gives this device when the command runs, and logs it in `cns audit`. Nothing is granted, widened
  or kept on anyone's behalf.
- **The queued command is `cns agent exec`, in words every shell reads alike.** The command is
  `cns agent exec AGENT [--model M] [--env VAR=cns://MESH/NAME]... --prompt-b64 PROMPT`, with the
  prompt as base64url. It holds only letters, digits and `- _ . / : + =`, so Bash, PowerShell and
  any login shell parse it the same way and nothing in the prompt is ever a shell's to expand. The
  adapter's Bash quoting worked only where Bash did. The cost: `cns queue` and the device's audit
  log show the prompt encoded, and the device needs this cns or a later one as `cns` on its
  daemon's `PATH`; an older one fails the run with its own unknown-command error in stderr.
- **`cns agent exec` starts the agent without a shell**, with a fixed argument list per agent and
  the prompt on its stdin: Claude Code in print mode with the Read, Glob and Grep tools and no
  saved session; Codex as an ephemeral `exec` in its read-only sandbox; Pi in print mode with its
  read and search tools, no session and no extensions. The model's name is checked to be a plain
  name. These limit what the agent may do; they are not a sandbox, and the user's own agent
  settings and hooks on the device still apply. On Windows an agent that npm installed as a batch
  file is started through cmd.exe, after every word was checked to be plain.
- **Keys by reference only.** `--env` takes only the agent's own provider variables
  (`ANTHROPIC_API_KEY` for claude, `CODEX_API_KEY` for codex, either of `ANTHROPIC_API_KEY` and
  `OPENAI_API_KEY` for pi), and only as `cns://MESH/NAME`. The reference is queued; the device
  reads the value when the run starts, as `cns secret run --env` does (ADR 0028), and conceals it
  in what the agent prints (ADR 0027). A reference that does not resolve, or a value too short to
  conceal, stops the run before the agent starts. A literal value is refused, so none is written
  to the queue.
- **stderr is kept.** The adapter discarded the agent's stderr; a failed run then said nothing.
  The queue keeps the last 64 KiB of it, private like the rest of the queue. An agent that exits
  0 without printing anything counts as failed (status 1), so an empty answer is not a success.
- **`--key NAME` queues a run once.** The daemon's queue takes an optional key with a command or
  job. A request under a key that a kept entry holds returns that entry and queues nothing when it
  is the same request (the same command, folder, timeout and devices; the first `--at` stands), and
  is refused otherwise. The check and the write happen in one synchronous step in the daemon, so
  two callers cannot both queue. The key lasts as long as the queue keeps the entry: finished
  commands are kept 7 days, the newest 100. The adapter's journal kept keys for ever; a week covers
  a retried webhook or a re-run script, without a second database to keep private and in step.
  A daemon from before keys refuses a request with one, and the CLI says to restart it.
- **Nothing is retried.** An interrupted run stays interrupted (ADR 0012). The adapter's `recover
  --replay` is `cns agent` again under a new key, after the person looked at what the run did.
- **`cns queue --json`** prints the queue's entries as kept, with `status` as the table words it;
  for one command, its output with `stdoutCut` and `stderrCut`. This replaces parsing the table.

## Amendment, 2026-12-15: `--write`

Tomas decided that agents should also be able to edit files and run commands.

- **Asked for per run, never the default.** `cns agent ... --write` puts `--write` in the queued
  `cns agent exec` command, so `cns queue` and the device's audit log show which runs had it.
  Without it every run is read-only, as before. There is no setting that makes it the default.
- **What it turns on** is each agent's own means, and nothing else changes: Claude Code gets
  `--tools Read,Glob,Grep,Edit,Write,Bash --allowedTools Edit,Write,Bash`, still in `dontAsk`
  mode, so anything else that would ask is denied; Codex gets `--sandbox workspace-write` (not
  `danger-full-access`); Pi gets `edit,write,bash` beside its read tools. MCP tools, extensions
  and saved sessions stay off.
- **No new grant.** The device already lets the controller run any command under `shell`, so a
  writing agent reaches nothing the controller could not reach with `cns run`. A new grant would
  add a prompt without adding a boundary. The limit is the agent's, not a sandbox of cns; Codex's
  is the only one the operating system enforces.
- **Interrupted runs** stay interrupted, and now may have left files half changed. Nothing is
  retried; the person looks first.

## Left out

- The adapter's `save-task` and `start-task`: `cns task add NAME DEVICE -- claude` already saves
  and starts an agent as a named session (ADR 0036).
- `--key` on `cns run --when-online`. The daemon takes it; the flag can be added when wanted.

## Consequences

- One new command, one optional field in a queued command's file, and one flag on `cns queue`.
  A queue file with a key loads in an older daemon, which drops the key.
- The device must run this cns or later for `cns agent exec`; the controller's daemon must run it
  for `--key`. Both errors say what to do.
