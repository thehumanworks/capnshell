---
name: cns-secrets
description: Give commands API keys and other credentials kept as cns mesh secrets, here or on another device, without printing their values (cns secret run, cns run --secret, cns secret list). Use when a command needs a token the user keeps in cns, when a variable such as OPENAI_API_KEY is missing, or when the user asks to set, share or rotate a secret, or to hand one to a machine that is not paired (cns secret send).
---

# Mesh secrets with cns

Members of a cns mesh share secrets such as API keys. Each device keeps encrypted copies,
so they work offline. A secret is written `NAME`, or `MESH:NAME` when two meshes hold the name.

## Rules

- Never print a value. Do not run `cns secret get`, `echo $NAME`, `env` or `printenv` where
  the output reaches your transcript or logs, unless the user asks for the value itself.
- Name exactly the secrets a command needs (`--only` here, `--secret` remotely). Do not hand
  a command every secret.
- Do not put a value in a command line. `curl -H "Authorization: Bearer $TOKEN"` puts it in
  `ps` on the device; prefer programs that read the variable themselves.

## Which secrets exist

```sh
cns secret list            # MESH, NAME, READ BY, SET BY, SET (UTC): names only, never values
cns secret list --json     # [{ mesh, name, for, setBy, version, setAt }]
```

## Run a command with secrets

On this device:

```sh
cns secret run --only OPENAI_API_KEY -- 'python agent.py'
cns secret run --only home:NPM_TOKEN -- 'npm publish'
```

On another device, from here. This device opens the secrets, and the values travel beside
the command over the encrypted link, never inside it:

```sh
cns run studio -n --secret OPENAI_API_KEY -- 'python agent.py'
cns shell studio -d -s work --secret NPM_TOKEN -- 'npm publish'
```

- Single-quote the command so `$NAME` expands on the target, not in your shell.
- Each secret becomes an environment variable of its own name for that program only.
- `--secret` on `cns shell -d` applies only when the call starts the session.
- The target needs cns 2.0.0 or later. It can read whatever it is given, so pass secrets only
  to devices the user would trust with them.
- A name that two meshes hold stops the command: write `MESH:NAME`.
- Without `--only`, `cns secret run` refuses variables such as `PATH`, `NODE_OPTIONS` or
  `HTTPS_PROXY` that another device set. Use `--only` and this never comes up.

## Through cns MCP tools

`list_secrets` shows the names a peer holds, never values. Pass names to `run_command` or
`start_session` as `secrets: ["OPENAI_API_KEY"]`, also with `run_command`'s `peers`. Here the
device that runs the program opens its own copies, so the values never pass through MCP. That
device must be a member that reads the secret, and run cns 2.3.0 or later. The MCP tools cannot
print, set or remove a secret.

## Set or remove a secret (only when the user asks)

The value comes from a hidden prompt or from stdin, never from an argument:

```sh
cns secret set home:OPENAI_API_KEY                         # the user types it
op read op://dev/openai/key | cns secret set home:OPENAI_API_KEY
cns secret set home:DEPLOY_KEY --device ci < key.txt       # only ci and this device read it
cns secret rm home:OPENAI_API_KEY
```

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
