---
name: cns-secrets
description: Give commands API keys and other credentials kept as cns mesh secrets, here or on another device, without printing their values (cns secret run --env VAR=cns://MESH/NAME, --env-file, cns run --secret, cns run --broker to let a program on another device call an API with a key it never holds, cns secret inject for config files, cns secret list). Use when a command needs a token the user keeps in cns, when a variable such as OPENAI_API_KEY is missing, when a program reads credentials from a file, or when the user asks to set, import, share or rotate a secret, or to hand one to a machine that is not paired (cns secret send).
---

# Mesh secrets with cns

Members of a cns mesh share secrets such as API keys. Each device keeps encrypted copies,
so they work offline. A secret is written `NAME`, or `MESH:NAME` when two meshes hold the name.

## Rules

- Never print a value. Do not run `cns secret get`, `echo $NAME`, `env` or `printenv` where
  the output reaches your transcript or logs, unless the user asks for the value itself.
- Name exactly the secrets a command needs (`--env VAR=cns://MESH/NAME` or `--only` here,
  `--env` or `--secret` remotely). Do not hand a command every secret.
- Do not put a value in a command line. `curl -H "Authorization: Bearer $TOKEN"` puts it in
  `ps` on the device; prefer programs that read the variable themselves.
- Every read is recorded: each `cns secret get`, `run`, `inject`, `send` and `--secret` adds a
  `secret.read` entry to the device's audit log, with the processes that asked (yours among
  them), which the user sees with `cns audit --secrets`. When the log cannot be written, the
  read fails with `Cannot record this read ... in the audit log (FILE)`: tell the user, and do
  not look for another way to the value.

## What the output shows

`cns secret run`, `cns run` with `--secret` or `cns://` references, and MCP `run_command`
with `secrets` or `env` replace each secret's value the command was given, and its
URL-encoded and base64 forms, with `<concealed by cns>` in what it prints. So a value printed
by accident does not reach you. Literals such as `--env LOG_LEVEL=debug` show as printed.

- `<concealed by cns>` in output means the command printed a secret. Do not try to get it
  back another way (reversed, split, re-encoded); fix what printed it, such as a verbose flag.
- It is a safety net, not leave to print: the rules above still hold.
- Not concealed: values shorter than 4 bytes, and live terminals: `cns shell`, sessions
  (`--name`, `-d`, `--screen`) and MCP `start_session` / `read_screen`. Use `run_command`
  or `cns run` when a command may print a secret.
- `cns secret run` gives the command pipes, not the terminal. `--no-mask` (`-m`) keeps the
  terminal and conceals nothing: use it only when the user asks, for a program that needs a
  terminal, and never where the output reaches your transcript.
- The device that opened a secret conceals it: this one for `--secret`, references and MCP
  `env`; the peer for `secrets`, unless it runs an older cns. An older cns calling a peer
  conceals nothing.

## Which secrets exist

```sh
cns secret list            # MESH, NAME, READ BY, SET BY, SET (UTC): names only, never values
cns secret list --json     # [{ mesh, name, for, setBy, version, setAt }]
cns secret list --older-than 90d   # only the ones set longer ago: candidates to rotate
```

## Run a command with secrets

On this device, naming the variable each secret becomes (`cns://MESH/NAME`; `cns secret list`
shows MESH and NAME):

```sh
cns secret run --env GH_TOKEN=cns://home/GITHUB_PAT -- gh pr list
cns secret run --env-file .env.tpl -- ./server     # VAR=cns://MESH/NAME or VAR=literal lines
cns secret run --only OPENAI_API_KEY -- 'python agent.py'   # a secret under its own name
```

- With `--env` or `--env-file` the command gets exactly the variables named, nothing else from
  cns; they do not go with `--only`/`--exclude`. A later binding wins, `--env` over the file.
- Every reference resolves before the command starts. Exit status 2 means one did not: the
  message names it, and nothing ran. Fix the name (`cns secret list`), do not retry blindly.
- An env file of references holds no value, so it may be committed. cns reads it itself and
  expands or runs nothing in it.

On another device, from here. This device opens the secrets, and the values travel beside
the command over the encrypted link, never inside it:

```sh
cns run studio -n --secret OPENAI_API_KEY -- 'python agent.py'
cns run studio -n --env GH_TOKEN=cns://home/GITHUB_PAT -- 'gh pr list'
cns shell studio -d -s work --secret NPM_TOKEN -- 'npm publish'
```

- Single-quote the command so `$NAME` expands on the target, not in your shell.
- Each secret becomes an environment variable of its own name for that program only.
- `--secret` on `cns shell -d` applies only when the call starts the session.
- The target needs cns 2.0.0 or later. It can read whatever it is given, so pass secrets only
  to devices the user would trust with them.
- A name that two meshes hold stops the command: write `MESH:NAME`.
- Without `--only`, `cns secret run` refuses variables such as `PATH`, `NODE_OPTIONS` or
  `HTTPS_PROXY` that another device set. Use `--only` or `--env` and this never comes up.

## A key the other device should not hold: `--broker`

Prefer `--broker` to `--secret` when the program on the other device only calls an HTTP API
with a bearer key, and that device is one the user would not hand the key to: a sandbox, a CI
runner, a borrowed machine, an agent you do not fully control. The key stays on this device,
which checks each request and calls the API itself; the program gets a placeholder and a URL.

```sh
cns run box -n --broker 'openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY,prefix=/chat,method=POST' -- 'python agent.py'
# on box: OPENAI_API_KEY=cns_ph_... (a placeholder) and OPENAI_BASE_URL=http://127.0.0.1:PORT/openai
```

- The program must read `NAME_BASE_URL` (or be told it) and send `Authorization: Bearer $SECRET`.
  The OpenAI SDK and most OpenAI-compatible clients do both from their variables.
- Give the narrowest route that works: `prefix=` for the endpoints the program needs and
  `method=` for the methods. Never a prefix that covers an endpoint that hands out other
  credentials (tokens, keys, sessions).
- A `403` whose body says `refused:` and why is the route doing its job: read the reason, and widen
  the route only if the user agrees. `502` means the API redirected or answered compressed.
- Use `--secret` instead when the key goes elsewhere than `Authorization: Bearer` (such as
  `x-api-key` or the query), when the program needs the key itself (a CLI that is not HTTP,
  a signing key), or for `--when-online`, `--at` and several devices, which `--broker` does
  not take. `cns run` must keep running for as long as the program, as this device answers
  every request.
- The device needs cns 2.40.0 or later on macOS or Linux; elsewhere nothing starts and the
  message says why.

## A program that reads credentials from a file

Write the file from a template in which each `{{ cns://MESH/NAME }}` becomes the value:

```sh
cns secret inject -i config.tpl -o config.json    # Wrote config.json (2 secrets, mode 0600).
```

- Never inject to stdout where the output reaches your transcript: always use `-o FILE`.
- The file is private to the user and written in one step. Exit status 2: a reference did not
  resolve, and nothing was written.
- A `FILE` cns did not write, or that changed since, is refused with the reason. Do not add
  `--force` unless the user agrees that the file may be replaced.
- The file holds the values in the clear: keep it out of git, and delete it when done.

## Through cns MCP tools

`list_secrets` shows the names a peer holds, never values. Pass names to `run_command` or
`start_session` as `secrets: ["OPENAI_API_KEY"]`, also with `run_command`'s `peers`. Here the
device that runs the program opens its own copies, so the values never pass through MCP. That
device must be a member that reads the secret, and run cns 2.3.0 or later. The MCP tools cannot
print, set or remove a secret. They take names only: `cns://` references are for the command
line, through the shell tools if need be.

## When secrets are locked

A device can lock its secrets with a second key under a passphrase (`cns secret protect`).
While it is locked, every read stops with `secrets are locked. Run: cns secret unlock`, or,
with no daemon running, a message that says `cns up`. This applies to `cns secret run`,
`--secret` and MCP `secrets` alike.

- Stop and ask the user to run `cns secret unlock` themselves. Never run it, never ask for the
  passphrase or `CNS_SECRETS_KEY`, and never try `--reset`, `unprotect` or another way around.
- `cns secret status` (or `--json`) says whether this device is protected, and locked or
  unlocked until when. `cns secret list` works while locked: names need no key.
- Setting a secret works while locked.
- After `cns secret protect --reset` or `unprotect`, secrets other members set do not reach the
  device until a person runs `cns secret trust DEVICE` on the mesh's admin, as the command said.
  Tell the user; do not run `cns secret trust` yourself.

## Set or remove a secret (only when the user asks)

The value comes from a hidden prompt or from stdin, never from an argument:

```sh
cns secret set home:OPENAI_API_KEY                         # the user types it
op read op://dev/openai/key | cns secret set home:OPENAI_API_KEY
cns secret set home:DEPLOY_KEY --device ci < key.txt       # only ci and this device read it
cns secret import .env --only 'AWS_*' --mesh home          # one secret per variable; prints names only
cns secret rm home:OPENAI_API_KEY
```

`import` leaves the file as it is; once the user agrees, replace its values with
`cns://MESH/NAME` references so the file can be used with `--env-file` and holds no value.

Only the device that set a secret changes or removes it; elsewhere the refusal says where to
run it. A member removed from the mesh keeps the values it already read: after losing a
device, rotate the secret at its source, then set it again.

## Hand one secret to a machine that is not paired (only when the user asks)

For a machine that will not join the mesh, such as a colleague's laptop or a fresh CI runner.
The code works once, for 10 minutes unless `--expires MINUTES` says otherwise:

```sh
cns secret send NPM_TOKEN          # prints Code: 42-orbit-canyon-velvet on stdout, then waits
cns secret receive 42-orbit-canyon-velvet -o token    # on the other machine: a new file, mode 0600
```

- The code is the secret for as long as it works: the first machine that types it gets the
  value. Give it to the user to pass on; do not put it in logs, issues or shared chats.
- `cns secret receive` without `-o` prints the value on stdout. Where its output reaches your
  transcript, use `-o FILE`, or pipe it straight into the program that needs it.
- `send` waits until the value left, the offer expired, or three tries failed. Run it in the
  background or in a session, read its stderr for `Handed over NAME`, and stop it with Ctrl-C
  when the user no longer wants it. A wrong code or an exchange cut off costs one of the three
  tries, also the code typed into another command, such as `cns pair`.
- Exit statuses: `send` 0 once the value left, 3 when the offer ended unused; `receive` 0 when
  it arrived, 3 when the code is wrong, used or ended, 1 when the relay cannot be reached or
  another machine is using the code (try again).
- If `send` says it handed the value over and the user's machine has nothing, someone else took
  it: tell the user to rotate the secret at its source.
