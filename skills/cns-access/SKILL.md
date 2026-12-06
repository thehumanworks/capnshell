---
name: cns-access
description: Explain and, when the user asks, change what the user's devices may do on each other with cns - pairing, grants, revokes, meshes, bot tokens and gateway approvals. Use when cns says Permission denied (exit 4), a device is missing from cns peers, or the user wants to pair a device, grant or revoke access, remove a lost or stolen device, set up a mesh or add a CI bot, or asks what a device did on another.
---

# Access between devices with cns

Every grant is set and enforced by the device that grants it. Nothing reaches a device
until a person on it paired with the other device, or joined a mesh, and chose what to allow.

## Rules for agents

- Changing access is the user's decision. Run `cns pair`, `cns serve`, `cns peer grant`, `cns peer revoke`,
  `cns peer remove` (with or without `--everywhere`), `cns mesh join|allow|add|remove|delete|token`
  or `cns gateway approve` only when the user asks for that change. Otherwise give them the
  exact command to run.
- Ask for the narrowest grant that does the job. Pairing, `cns mesh join` and `cns mesh token`
  give the other side `all` unless `--grant` or `--allow` says less, so pass one when the user
  wants less.
- Pairing needs a person on both devices to compare fingerprints. Use `--yes` only after they
  have, and say so.
- A mesh's join token and a bot token (`cns mesh token`) are credentials. Never print one into a
  transcript: pipe it to a private file or to `cns mesh join --token -`.

## Grants

| Grant | Allows |
| --- | --- |
| `shell` | Run commands and open terminals, also on several devices at once (`cns run --all`, `run_command` with `peers`). This is everything the user can do there. |
| `files` | Read, write, list and find files (`cns cp`, `cns find`, the MCP file tools and `find_files`). `copy_files` needs it on both devices. Also reads skills. |
| `skills` | Read `~/.agents/skills` only, without hidden files. Not part of `all`. |
| `sessions` | All of `sessions:list`, `sessions:create`, `sessions:view`, `sessions:control`, `sessions:kill` |
| `all` | `shell`, `files` and `sessions` |
| `port:N` | `cns forward` to port N on localhost only, such as `port:5432`, also one kept with `--keep`, which the device checks for each connection the same way. Not part of `all`, and given only on a direct pairing, never to a mesh. `shell` reaches every port. |
| `proxy` | `cns proxy` to hosts on the device's private local networks (a NAS, a router's page), not the device itself beyond its port words, never a public address. Not part of `all`, and given only on a direct pairing, never to a mesh. `shell` allows it too. |

A device may always view, type into and kill the sessions it started.

## Reading what is allowed

```sh
cns peers               # ACCESS: what this device may use on each one
cns peers --json        # access (there) and grants (what it may use here), mesh, revoked
cns doctor studio       # asks studio what it grants now, and saves it
cns mesh list           # meshes, members and limits
```

## What devices did here

```sh
cns audit                            # commands, terminals, sessions, files and skills, newest first
cns audit --peer laptop --since 1h   # one device, the last hour
cns run studio -- cns audit --json   # what devices did on studio
cns audit --follow                   # oldest first, then each new entry as it is written
cns run studio -- cns audit --follow --json   # studio's as they happen, one JSON object a line
```

Each entry names the device, the command line, path, session or forwarded port
(`port.forward`, with its connections and bytes each way in `--json`), each `cns proxy` session
(`net.proxy`, with its connections and refusals, and in `--json` its bytes and first 16
destinations), and how it ended; a command
still running, or cut off by a daemon that stopped, shows as `no end recorded`. A program's
entry names the mesh secrets it got there (`secrets`) and the variables the device gave it, such
as a `--secret` (`variables`), but never their values; file contents and typed keys never appear.
`--follow` shows a command as `started`, then its end when it ends, and never returns by itself:
run it in the background and stop it when done (on studio it ends with the `cns run`); for what
already happened, `--since` returns at once. Piped into `head` or `grep -m1`, it ends only when the
next entry is written, not when they exit.

## Permission denied

A denied call exits 4, does nothing, and names the fix:

```text
Permission denied: shell not granted to laptop. To allow it, run on studio: cns peer grant laptop shell
```

Pass that command to the user to run on that device, if they want it. Do not work around a
denial by other means without their OK.

## Changing access (when the user asks)

```sh
cns peer grant laptop files            # on the granting device: allow more, at once
cns peer grant laptop port:5432,port:8080   # cns forward to those ports, and nothing else
cns peer grant laptop proxy            # cns proxy to the hosts on this device's networks
cns peer revoke laptop shell           # allow less; work that used it ends now
cns peer revoke laptop                 # nothing at all, port words and proxy too
cns peer remove laptop                 # unpair
cns peer remove phone --everywhere --dry-run   # lost or stolen: what would change
cns peer remove phone --everywhere            # and change it
```

`--everywhere` takes a lost device out of every place this device may change already: its
pairing here, the meshes this device runs, the gateway `CNS_GATEWAY` names if this device is an
owner, and each paired device that lets this one run commands, by that device's own
`cns peer remove --fingerprint FINGERPRINT --meshes`. Each place says what became of it and what
to run there or later; pass those on to the user. It exits 4 while a place still needs something
run there, and 1 while one was unreachable or failed. Running it again is safe, but narrows
again a mesh allowed again since; once the device is gone here, name it by the fingerprint
`cns peers` shows on another device:
`cns peer remove --fingerprint FINGERPRINT --everywhere`. A removed device's key goes on the
device's revoked list, so no mesh gives it a record there again; pairing with it directly again
is the only way back. A mesh the removed device runs is narrowed there: its members may use
nothing on that device until the user leaves it (`cns mesh leave MESH`, the step the report
gives, which also drops the secrets taken from it) or allows them again
(`cns mesh allow MESH GRANTS`), only once `cns mesh list MESH` shows no device the user does not
know: whoever has the removed key may have added one. A record of a removed device left or
restored is `removed` in `cns peers`, and cns does not connect to it.

A device that is in a mesh gets its grants from the mesh: `cns peer grant` refuses it, and
`cns mesh allow MESH GRANTS` on the granting device sets what every member may use there.

A port word or `proxy` cannot be given while pairing, to a mesh or in a bot token, where an older
cns would refuse the whole list: pair directly first, then grant it on the device that has the
port or the network, with `cns peer grant NAME port:N` or `cns peer grant NAME proxy`. A mesh's
members forward and proxy with `shell`. A stolen device that holds `proxy` reaches every host on
those networks until it is removed: `cns peer remove NAME --everywhere`.

## Pairing two devices (a person on each)

```sh
studio $ cns pair                          # shows a code such as 42-orbit-canyon-velvet, waits
laptop $ cns pair 42-orbit-canyon-velvet   # both show fingerprints and ask what to allow (Enter: all)
```

`cns pair --long` prints a `cns1:` invite for pairing without the relay. Both daemons must
run (`cns up`).

## One command without pairing (a person on each)

```sh
studio $ cns serve                                       # shows a code and waits; asks before running
laptop $ cns run 42-orbit-canyon-velvet -- 'uname -a'    # runs once there, as with cns run DEVICE
```

- For a device the user will not pair with. The code works for one command, for 5 minutes,
  while `cns serve` waits. Nothing is saved on either device: no pairing, no grant.
- `cns serve` lets the other device run any command as the user there. Run it only when the
  user asks, and never with `--yes` unless they say so: the person at `cns serve` should read
  the command before allowing it.
- When the user gives you a code, run the command with it as with a device's name. Exit 3:
  the code was wrong, used or expired, or `cns serve` stopped there; ask for a new code. Exit 4:
  the command was declined there.

## Meshes: every member reaches every other

```sh
hub    $ cns mesh create home
laptop $ cns mesh join home --via hub --allow shell   # laptop and studio are paired with hub
studio $ cns mesh join home --via hub --allow files
```

Joining lists the device when it may use hub's shell, as pairing gives by default, and every
member then saves it as a peer by itself: nothing to run on hub or on the other members. For a
device hub grants less, such as only `files`, run `cns mesh add home DEVICE` on hub first; the
join's error says so. An admin older than cns 2.34.0 needs that `add` for every device.
`--allow` (default `all`) is what members may use on the joining device; the admin's
`cns mesh add home laptop --limit GRANTS` narrows one member further. A CI runner joins with
a token, written to a new private file on the admin:
`(umask 077; set -C; cns mesh token home ci --allow none >ci.token)`. Move it securely, then
run `cns up --token-file ci.token` on the runner. `cns mesh remove home ci --unpair` revokes it.
A bot may use nothing on the admin unless the token was minted with `--grant GRANTS`, or the
user runs `cns peer grant ci GRANTS` there.

Sandboxes a script starts share one reusable token, each under its own name:
`cns mesh token home sandbox --reusable --limit shell >sandbox.token` on the admin, then in each
sandbox `CNS_TOKEN=... CNS_NAME=SANDBOX_ID cns up` (or the release's `install.sh` with the same
variables). Members forget a sandbox an hour after it goes offline. `cns mesh remove home sandbox`
revokes the token and every sandbox it made. Sandboxes may use nothing on the admin until
`cns mesh allow home GRANTS` runs there.

A device people use joins with the mesh's join token, with no pairing and nothing else online:
`cns mesh token home` on the admin prints it (the same one each time), and on the new device
`cns mesh join --token - --name desk --allow shell` reads it from stdin. Members let the device in
at once; the admin lists it as a member the first time they meet, and it may use nothing on the
admin until `cns mesh allow home GRANTS` there. Anyone with the token gets what members allow,
`all` by default, so `--limit GRANTS` when making it narrows it. `cns mesh token home --rotate`
replaces it and `--revoke` ends it; devices already listed stay. Only the admin removes members.

A member protected with `cns secret protect` gets secrets sealed to its second key, which the
admin endorses: the first one by itself, any later one (after `protect --reset`, or none after
`unprotect`) only when a person runs `cns secret trust DEVICE` on the admin. `cns mesh list`
there shows the keys waiting as `announced FP: cns secret trust DEVICE`. This is the user's
decision: tell them to compare the fingerprint with what `cns secret status` shows on the device
in their hands and run it themselves. Never pass `--key` for them: a key they did not check may
be a thief's, and members would seal every secret to it.

## Claude connectors through the gateway

A connector gets nothing until the user approves its sign-in code on one of their devices:
`cns gateway approve CODE --devices studio --tools read`. Approved for all devices, it also
reaches devices paired with the gateway later, and the members of meshes whose admin added
the gateway with `cns mesh add NAME gateway --gateway`. `run_command` with `peers: "all"`
runs only on the devices the connector was approved for, each under the grants it gives the
gateway. `cns gateway grants`, `cns gateway revoke ID` and `cns gateway log` list, stop and
audit connectors.
