# ADR 0027: Concealing secret values in the output of commands cns runs

- Status: accepted
- Date: 2026-12-06

## Context

`cns secret run`, `cns run DEVICE --secret` and the MCP tool `run_command` with `secrets` or `env`
give a command secrets as environment variables (ADR 0007), so that a value never passes through
a command line or an agent. Until now that held only "unless the program prints them". Programs
print them by accident all the time: a verbose flag that logs request headers, a stack trace that
dumps its environment, `env` run to debug a script. The output then sits in a terminal's
scrollback, a CI log, or an agent's transcript, which may be kept and sent on.

Issue #177 asked for cns to replace every secret value in what such a command prints with
`<concealed by cns>`, before anyone or any agent sees it. The rules the filter must keep are
written in `specs/conceal.qnt` (ADR 0026) and checked there: nothing shown ever holds a value
however the output was cut (`noLeak`); what is shown is exactly the output with each value's bytes
masked, one mask for a run, and is never taken back (`shownIsExact`, `oneMaskPerRun`); what is
held back depends only on what was written, is shorter than the longest value and begins like
one (`cutAnywhere`, `heldIsShort`); and at the end nothing is held (`completeAtEnd`).

## Decision

- **One filter, with no I/O.** `src/conceal.ts` is given byte patterns and has the model's two
  steps: `concealWrite` takes a piece of output and returns what may be shown, and
  `concealFinish` takes the end of the output and lets the held bytes go, looked through once
  more. It holds back only the longest end of the output that begins some pattern without being
  all of it, so output in which no value begins passes at once, byte for byte. Every byte of a
  place where a pattern is written is masked, and a run of such bytes, however many values met or
  overlapped in it, shows as one mask, so the output does not tell how many values there were.
  `src/conceal.spec.test.ts` replays the model's runs against it step by step and compares
  `shown`, `held`, `owed` and `ended` after each; `src/conceal.test.ts` compares it with the
  model's definitions on every run of up to seven symbols and on random values, output and cuts.
- **What a value is.** The value, its URL-encoded form (as `encodeURIComponent` writes it) and
  its base64 forms, standard and URL-safe, padded and not: further patterns to the filter, as the
  model says. A value shorter than 4 bytes is not concealed, since so short a string turns up
  everywhere; `cns secret run` says so once on stderr, by the secret's name.
- **How it finds them.** One Aho-Corasick automaton over the first 64 bytes of every pattern
  finds the short patterns, and the starts of the long ones, in one pass; a long pattern whose
  start was seen is then followed with its own Knuth-Morris-Pratt table until it completes or no
  longer can. The cost per byte does not grow with the number of patterns, and the memory grows
  with their number, not their length. With 64 values of 16 KiB (the limits of `--secret`), it
  compiles in about 40 ms and passes 300 MiB/s; with a handful of tokens, 600 MiB/s.
- **The device that runs the command conceals, next to the command.** So what crosses a link is
  concealed already, and an agent's results never carry a value.
  - `cns secret run` gives the command pipes for stdout and stderr, each through a filter, and
    leaves its stdin as it was. Its exit status and signals are the command's, as before. When
    this process's stdout closes, as under `| head`, cns sends the command SIGPIPE, which it would
    have got writing to the closed pipe itself. `--no-mask` keeps today's behaviour: the
    terminal, nothing concealed.
  - `run` and `exec` of a device's shell (`ShellApi`) conceal the value of every variable the
    caller added with `env`. Those are what `cns run --secret` and `cns mcp --env` send, and what
    a device's own mesh secrets become when `run_command` names them in `secrets`, for `cns mcp`
    and the gateway alike. In `run`, the values are concealed before the 1 MiB cap, so the cap
    never cuts one and shows its start. No option is added to the call: a caller on any cns gets
    concealed output from a device on this one.
  - The calling side conceals too where it holds the values: `cns run --secret`, on one device
    and on several (before each line gets its device's name), and `cns mcp` for `env`. A device
    on a cns from before concealing does not. Concealing output that is concealed already
    changes nothing.
  - Live terminals are not concealed: `cns shell`, sessions, `-d --screen`, and the MCP tools
    `start_session` and `read_screen`. Control codes, redraws and cursor moves cut a value in
    ways a filter of bytes cannot follow; help and README say so.

## What this gives and what it does not

- A value printed by accident is concealed on stdout and stderr, whole, cut across any chunk,
  or written a byte at a time, and so are its URL-encoded and base64 forms.
- It stops accidents. A command that means to show a value can: reversed, in pieces with other
  text between them, in an encoding cns does not list, or as the base64 of a longer text that
  holds it, such as an HTTP Basic header of `user:password`. Line breaks a program adds inside a
  long value, such as base64 wrapped at 76 columns, also hide it from the filter.
- Text that could be the start of a value waits for the next output or the command's end. A
  value written slowly is concealed too; the cost is that a prompt ending in the first characters
  of a value shows without them until then. Nothing is shown early after a pause: that would show
  the start of a value written slowly.
- Each stream keeps its order. Between stdout and stderr, text one filter holds back can show
  after text the other printed later, as can happen with any two pipes.
- With pipes, programs see no terminal: many print without colors or progress bars, and C
  programs buffer their output, so an interactive prompt may not show until the program flushes.
  `cns secret run` ends when the command's output closes, so a program it leaves running in the
  background with that output keeps it waiting, as `ssh` does. `--no-mask` is the way out.
- Every value a caller adds with `env` is concealed, also one that is no secret. `env` exists to
  carry secrets (`--secret`, `cns mcp --env`), so this costs little.
- A device on a cns from before concealing does not conceal the secrets it opens itself for
  `run_command`'s `secrets`; nobody else holds those values, so nobody else can.
- The mask's text is public. A value that holds part of it, such as one that begins `cns>`, can
  show beside a mask the text the command printed after it; that is no more than the command
  printed.

## Alternatives considered

- **Conceal only where the output is shown.** The calling side does not hold the values of
  `secrets`, which the device opens itself, and the gateway holds none; and the values would cross
  the link in the output. Concealing where the command runs covers every path; the calling side
  adds itself only for devices on older releases.
- **An option naming the variables to conceal.** A device from before it refuses an unknown option
  before it starts anything, so the caller would first have to ask what the device supports.
  Concealing every `env` value gives the same with the callers cns has.
- **Hold each line until its newline.** Simple, but it delays all output, never shows a prompt, and
  still needs the same care for a value cut across lines. The filter holds back only what could
  become a value.
- **Show what is held after a pause.** Keeps prompts whole, but shows the start of a value a
  program writes slowly, which `noLeak` forbids.
- **Search each piece for each value.** Misses a value cut across pieces, and the work grows with
  the number of values for every byte.
- **Conceal in terminals too.** A terminal's output is drawn, not read in order: a program can
  write a value's halves at two places on the screen, or the screen can be redrawn from a
  history. A filter there would promise what it cannot keep.
