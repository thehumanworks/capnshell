# ADR 0028: Naming the variable a secret arrives in, filling files from templates, importing env files

- Status: accepted
- Date: 2026-12-06

## Context

Up to cns 2.39.0 `cns secret run` set each secret it read as a variable of the secret's own name,
all of them unless `--only` or `--exclude` said otherwise, and `cns run DEVICE --secret NAME` did
the same on another device. A program that reads `GH_TOKEN` could not get the secret
`GITHUB_PAT` without a wrapper script, and a project had no file to commit that says which
secrets its commands need. Programs that read credentials from a file, not the environment, had
nothing at all: people wrote `cns secret get` into a file by hand, with the shell's default mode,
and wrote it again over edits they had made since.

Moving a project to cns meant setting each line of its `.env` by hand. And nothing showed which
secrets had gone unrotated longest.

The rules these features must keep are written as two models, `specs/refs.qnt` and
`specs/inject.qnt` (ADR 0026), and the code is held to them by replaying their runs.

## Decision

- **References.** A value written `cns://MESH/NAME` names the secret NAME of the mesh MESH. A value
  that starts with `cns://` is always a reference, so a mistyped one fails rather than passing as
  text.
- **`--env VAR=VALUE` and `--env-file FILE`** on `cns secret run`, `cns run DEVICE` and
  `cns shell DEVICE` bind variables to literals or references. The bindings are taken in order,
  files first, then each `--env`, and a later binding of a variable wins. With either option the
  command gets exactly the variables named and no other secret, so `cns secret run` refuses them
  together with `--only` or `--exclude`, and says which to use. On another device the variables
  travel as `--secret`'s do, opened here and sent beside the command; they come after `--secret`'s.
- **All or nothing, before anything starts** (`specs/refs.qnt`). Every reference is located first,
  without opening a value, then each is read in order; one that does not resolve stops the run
  before the command starts, drops what was read, names the reference and where it was given, and
  exits with status 2. The start checks again that secrets are not locked: a lock that lands
  after the last reference resolved would otherwise start a command with values while secrets
  are locked. Nothing locks secrets yet (that is later work), so the check is a function the
  caller passes, false by default, called where the model checks.
- **cns reads env files itself** (`src/env-file.ts`): `NAME=VALUE` lines, `#` comments, an optional
  `export`, values bare or in single or double quotes, where `\n`, `\"` and `\\` are read, a quoted
  value spanning lines. Nothing is expanded or run. A line it cannot read stops with the file and
  line number and never the line's text. The parser of `@dotenvx/primitives`, which cns already
  depends on for its key pair, runs `$(...)` while it parses; a file meant to be committed and
  shared must never do that.
- **`cns secret inject -i TEMPLATE [-o FILE] [--force]`** (`specs/inject.qnt`) replaces each
  `{{ cns://MESH/NAME }}` with the value as it is, to stdout or to FILE. With `-o`: every reference
  resolves first or nothing is written (exit status 2); the result goes to a temporary file in
  FILE's folder, created with mode 0600 (on Windows, an ACL for the user, SYSTEM and
  Administrators) while still empty, written whole and flushed, then renamed over FILE in one
  step. The temporary file has one name per target, so a run removes what a killed run left.
- **A note of what inject wrote.** cns keeps, in `inject/` in the configuration directory, one
  private file per target (named by a hash of its folder's real path and its name) holding the
  target's stamp: size, modification time, inode and device. An existing FILE is replaced only
  when the note matches it, or with `--force`; otherwise nothing is written and the message says
  whether inject did not write the file or it changed since. The stamp is taken from the
  temporary file just before the rename, which keeps all four. Taking it from the path after the
  rename, as first designed, would note a user's edit that lands between the rename and the note
  as inject's own, and the next run would replace it; the model's checker found this.
- **`cns secret import FILE`** sets one secret per variable of an env file, read by the same
  reader, through the same code as `cns secret set`: the same mesh choice (`--mesh`, else the only
  mesh), `--device`, names and refusals. `--only` and `--exclude` take names or `*` and `?`
  patterns. It prints names and a count, never a value, and never changes the file. A variable
  `set` would refuse is named and left out, the others are set, and the exit status is 1.
- **`cns secret list --older-than DURATION`** keeps the secrets whose current version was set
  longer ago, in the table and in `--json`.
- **MCP.** `run_command` and `start_session` keep `secrets`, names the device running the program
  opens itself (ADR 0007). A reference with a variable's name would change what that option means
  on the wire to older devices; it is left out.

## What this does not do

- The lock's check and the start are two steps in the code; a lock in between still starts the
  command. A command that started keeps its values after a lock.
- A reference that a later binding overrides is still resolved, so a missing secret fails the run
  even though the command would not get it.
- inject's check of the note and its rename are two steps: a write to FILE between them is
  replaced. (size, modification time, inode, device) does not tell every edit apart: an edit in
  place that keeps the size within one tick of the file system's clock looks unchanged. The
  change time would narrow it, but a rename sets it on some systems, so the temporary file's
  would not be the target's.
- A run killed between the rename and the note leaves a file the next run does not know as its
  own; that run needs `--force` (the safe direction). A run killed earlier leaves the temporary
  file, mode 0600 and holding values, until the next run for that target removes it.
- Symbolic and hard links at FILE, the folder's own permissions and several inject runs at once
  for one FILE are outside the model. A link at FILE is refused unless `--force`, which replaces
  the link, not what it points to.
- Values are put into templates without quoting: a value with a quote breaks JSON.
- On Windows the ACL is set with `icacls`; no test runs there.

## Alternatives considered

- **Expanding references in any variable** (`cns secret run` replacing `cns://` in the whole
  environment, as `op run` does). Every variable of the caller's environment would become a way
  to read secrets, and a value set by another program would be read as one.
- **dotenv's parser, or a shell, to read env files.** Both expand `$(...)` or `${...}`.
- **Writing FILE in place.** A crash would leave it half written, and a reader could see it so.
- **Hashing FILE's content for the note.** It tells edits apart better, but the note would then
  hold a hash of the secret values, which could be checked against a guess.
- **References in MCP's `secrets`.** Fits the tool, but an older device receiving `VAR=cns://...`
  would refuse it as a bad name only after this one sent it; a separate option is later work.
