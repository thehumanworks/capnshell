---
name: cns-remote
description: Run commands, find and copy files, reach ports and home networks and drive terminal programs on the user's other devices with cns (cns run, cns find, cns cp, cns mount, cns forward, cns proxy, cns shell -d, cns screen, cns keys), keep a forwarded port up without a terminal (cns forward --keep), and queue commands for a device that is offline (cns run --when-online, cns queue), and start the user's saved jobs by name (cns task). Use when a task needs another machine, such as building or testing on another OS, reading a server's logs or using a GPU box, or when the user names one of their devices.
---

# Working on another device with cns

cns reaches the user's paired devices by name. Every command runs as the user who runs cns
on that device, within what that device grants this one.

## First look

```sh
cns peers               # NAME, STATUS (online/offline), VERSION, ACCESS, ...
cns doctor studio       # each address: ok (hostname, linux/Bash, cns 2.2.0, encrypted)
```

`ACCESS` is what this device may use there: `shell` (commands), `files` (cp, file tools),
`sessions` (named terminals), `skills`, `proxy` (cns proxy to its local networks), `ports 5432, 8080` (cns forward to those ports only). `cns doctor DEVICE` shows the device's OS and shell.
Commands use that shell's syntax: Bash on Linux and macOS, Windows PowerShell on Windows.

## One command: cns run

```sh
cns run studio -n -- 'cd /srv/app && git status'
cns run studio -n --cwd /srv/app --timeout 600000 -- 'make test'
tar czf - src | cns run studio -- 'tar xzf - -C /srv/app'
```

- Put the whole command in single quotes after `--`, so your local shell expands nothing.
- Each call starts a fresh non-interactive shell in the remote home: `cd` and variables do not
  carry over. Use `--cwd ABSOLUTE_PATH` or `cd DIR && ...` in the same call.
- Pass `-n` unless you pipe input in. Without it, a command that reads stdin waits on yours.
- There is no deadline by default. Pass `--timeout MS` for anything that could hang (exit 124).
- stdout and stderr stream back unchanged, with no size limit, and the exit status is the
  command's. Filter big output on the device (`| tail -50` inside the quotes).
- A device that is not paired: when the user gives you a code that `cns serve` shows there,
  `cns run 42-orbit-canyon-velvet -n -- 'uname -a'` runs one command with it, once (cns-access).

## Several devices at once

```sh
cns run studio,nas -n -- 'git -C /srv/app status --short'
cns run --all --timeout 60000 -- 'cns --version'
```

- Each line of output starts with `DEVICE: `, on the stream it came from. The prefix is cns's
  own; the rest is the device's output, which can hold escapes as with one device. Then stderr has one
  line per device: `cns: DEVICE: exited N` (or `timed out`), `refused: ...` with the grant to
  ask for, `unreachable: ...` or `failed: ...`.
- Exit 0 only when the command exited 0 on every device, else 1: read those lines to see which.
- Input is never forwarded: each command sees closed stdin. Up to 8 devices run at once.
- `--all` is every paired device, mesh members included. A name that is not paired runs
  nothing anywhere. `--secret` needs the devices named, not `--all`.
- With cns MCP tools, `run_command` with `peers` does the same (see MCP tools below).

## A device that is offline: queue the command

A device that sleeps is often woken for you: when `cns run`, `cns cp`, `cns shell` or
`cns forward` gets no answer and cns knows a device on its network that can send a Wake-on-LAN
packet, it sends one, prints `cns: studio is not answering; waking it through nas ...` on
stderr, and waits up to 30 seconds before going on. stdout stays the command's own. Do not add
your own retry loop around that; add `--no-wake` (`-z`) when waking it is not wanted, as for a
quick check that should fail fast: `cns run studio --no-wake -- uptime`.

When `cns peers` shows the device `offline` and that did not bring it back, or the user wants a
command run later, queue it on this device's daemon rather than retrying:

```sh
cns run studio -n --when-online -- 'cd /srv/app && make test'   # prints an ID, returns at once
cns run nas -n --at 02:00 -- './backup.sh'                      # not before 02:00 (local time)
cns queue                                                       # ID, STATUS, DEVICE, WHEN, COMMAND
cns queue list 3f9a0c1d                                         # one, with its output
cns queue cancel 3f9a0c1d
cns run studio,nas,pi -n --when-online -- 'sudo apt-get upgrade -y'   # one job: prints its ID, j5c81e07
cns queue j5c81e07                                              # one line per device: how each ended
cns queue cancel j5c81e07                                       # cancels those that have not ended
```

To hand another coding agent a prompt on a device, read-only, queue it the same way:
`cns agent claude studio --cwd /srv/app -- 'Summarise the failing tests.'` (or `codex`, `pi`)
prints an ID, and `cns queue ID --json` has its answer as `stdout` once `status` is `exit 0`.
`--key NAME` makes asking twice queue it once. Add `--write` only when the user asked for the
agent to change files or run commands there; without it the run cannot. `cns queue --json` lists every queued command.

- The daemon here (`cns up`) runs it once its link to the device has been up 20 seconds (a
  minute through the relay), as `cns run` would, with the device's grants as they are then; one at a
  time per device. A device that is only busy is asked again 15 seconds later. The ID is on stdout.
- With several devices (`studio,nas` or `--all`) it is one job: one command per device, each run as
  above, under one job ID that starts with `j`. All or none are queued: a device that is not paired,
  or a full queue, queues nothing. A daemon from before jobs says to run `cns daemon restart`.
- `--at` takes `HH:MM` (the next one) or `YYYY-MM-DDTHH:MM`, this device's local time, or that
  with `Z` or `+01:00`. It refuses other forms and times the clocks skip or repeat: use what the
  error shows.
- `--secret` and piped input are refused: nothing secret is kept on disk. Pass `-n`.
- `STATUS` ends as `exit N`, `timed out`, `failed` (refused: the note says why), `interrupted`
  (the link or daemon stopped mid-run; it never runs twice, so queue it again if it must run) or
  `cancelled` (also when the device was removed or re-paired). Only the last 64 KiB of each
  stream is kept, so filter big output on the device.
- Do not poll in a tight loop: check `cns queue list ID` when the user asks, or every few minutes.

## Files: cns cp and cns open

```sh
cns cp ./build.tar.gz studio:/tmp/
cns cp studio:logs/app.log ./app.log      # relative or ~/ remote paths start at the remote home
cns cp -r ./site studio:/srv/
cns cp -r studio:~/photos nas:~/backup/   # device to device, through this one
cns cp -r -T ./site studio:/srv/www       # into www itself, never www/site
cns cp ./setup.sh studio,nas,pi:~/bin/    # from here to several devices at once
cns cp -r --all ./dotfiles :~/            # to every paired device: the destination is :PATH
```

`cp` needs the `files` grant on each device it uses. A destination that is a directory, or
ends in `/`, gets the source under its own name, unless `-T`, which makes the destination the
copy itself. An existing file is replaced by a new one that keeps its permission bits (not its
owner, hard links, ACLs or extended attributes); a link, pipe or device there is written in
place, and a directory there is refused.

- Each file is written to a hidden `.NAME.cns-part` beside NAME, on this device or on a paired
  one, and renamed to NAME once it is whole, so NAME is never half-written.
- When a link drops, for example because a device sleeps or changes network, `cp` retries for up
  to 2 minutes and continues where it stopped. Its stderr then says `the link to DEVICE was lost`
  and `reconnected to DEVICE; continuing`.
- If the link does not come back, `cp` exits 1 with `The link to DEVICE did not come back ...
  Run the same cns cp again: it continues from the partial copy.` Run exactly that command again:
  it checks the `.NAME.cns-part` by hash on each device and sends only the rest. Ctrl-C (exit 130)
  and other failures that leave a partial copy say the same. Do not delete `.cns-part` files you
  mean to continue.
- When the `.NAME.cns-part` there is another user's, or none can be made in that folder, `cp`
  says it writes the file in place; such a file starts over if the copy stops.
- Run one `cns cp` to a destination at a time; two at once are not supported. They share its
  partial copy, the one that finishes second fails, and the file the first put in place may hold
  zeros, even when both copy the same source.
- A device on an older `cns` gets one line saying it cannot continue a partial copy: there,
  files are written in place and a copy that stops starts over. A copy from one to here that
  stops leaves its `.NAME.cns-part`, which the next run copies over from the start.
- Progress shows only when stderr is a terminal, so piped output holds no progress lines.
- To several devices, each gets the copy `cns cp` makes to one, up to 8 at once. stderr then has
  one line per device: `cns: DEVICE: copied N files, SIZE, to PATH`, or `refused: ...` with the
  grant to ask for, `unreachable: ...` or `failed: ...`, and a last line with the `cns cp` for the
  devices that did not get it. Run that one, not the whole command again. Exit 0 only when every
  device got all of it. The source must be on this device: copy one from a device here first.

When you do not know which device or folder holds a file:

```sh
cns find report                                  # MODIFIED (UTC), SIZE, DEVICE:PATH, newest first
cns find '*.pdf' studio nas --in Documents --json  # one { device, path, size, mtime } per line
```

- It searches every device that grants `files` (or those named) at once, from the home or
  `--in PATH` down, skipping hidden folders and `node_modules`, and in a home a Mac's
  `Library` or a Windows `AppData`; `--in` names any of them to search it.
- PATTERN is a file's name, not a path, in either case; a word without `* ? [ {` matches
  names that contain it. Each `DEVICE:PATH` is quoted for the shell, ready for `cns cp`.
- At most 200 per device and 1000 in all. stderr says when it cut, and has a line for each
  device that refused or did not answer within 10 s (`--timeout MS`). Exit 1 if one did not.

To copy a file here, or open it, by its name, in one step:

```sh
cns cp --find 'Report 2026' ./      # stderr: cns: copying 'studio:/home/me/Documents/Report 2026.pdf'
cns cp --find '*.pdf' --newest ./   # the newest of several; refused when the two newest tie
cns open --find q3-report
```

- It runs the `cns find` search on every device that grants `files`, then copies or opens the
  one file found as `cns cp DEVICE:PATH DEST` and `cns open DEVICE:PATH` do. DEST is a path here.
- When several match, and stdin is not a terminal, as when you run it, nothing is copied: stderr
  lists them numbered with the exact `cns cp DEVICE:PATH DEST` for each, and it exits 1. Pick one
  and run that command, or give more of the name; do not add `--newest` unless the newest is
  what the user wants.
- Nothing found exits 1 and names the devices that could not be searched, with what to run. A
  file found while a device was not fully searched is still used, and stderr names the device.
- `cns open --find` leaves out types `cns open` refuses, and says so.
- To search some devices or one folder, use `cns find NAME DEVICE --in FOLDER`, then `cns cp`.

To show the user a file from another device on this device's screen, when they ask for that:

```sh
cns open studio:~/report.pdf   # prints: Copied studio:/home/me/report.pdf to /tmp/cns-open-.../report.pdf; ...
```

It copies the file into a private temporary folder here and opens it with this device's
default app. It opens only PDFs, images, audio, video and plain text; another type is refused
with the `cns cp` to run instead. To read a file yourself, use `cns cp` or `cns run`, not
`cns open`.

## A folder as a drive: cns mount

When the user wants to browse or edit a folder of another device in their own apps (Finder,
Explorer, an editor), rather than copy files back and forth:

```sh
cns mount studio:~/projects                  # WebDAV on 127.0.0.1:4918, until Ctrl-C
cns mount studio:/srv/www --local 14918      # another port here when 4918 is taken
cns mount --all                              # one drive, a folder for each device that grants files
cns mount studio:~/projects nas              # one drive: /studio/ is ~/projects there, /nas/ nas's home
```

- With `--all` or several devices, the drive has a folder per device, named as the device is
  here, and stderr says `cns: serving studio:PATH as /studio/ via ...` for each as it is
  reached. A device that cannot be reached or refuses is left out, with a line that says why and
  what to run, and joins once it answers; the mount goes on. Nothing can be saved at the top
  level, and a move between two devices' folders is refused (502): copy, then delete on the
  first device with the `cns run` line the refusal prints.

- Run it as a background process and wait for its stderr line `cns: serving studio:PATH via
  ...`. stdout has the drive's URL, a password made for this mount, and how to mount it on
  macOS, Windows and Linux: give the user those lines. Stop it when they are done, after they
  eject the drive.
- It needs `files` on the device, as cp does. Saves go through a hidden `.NAME.cns-part` and
  replace NAME whole; of two saves to one file, the last wins. Links on the device are neither
  shown nor followed.
- A rename or move takes a file or an empty folder. A folder that holds anything, and every
  delete, are refused (403 in the file manager), and stderr gives the line that does it with
  `shell`, as `cns run studio -- 'rm -r -- '\''/home/me/My Folder'\'''`. Give the user that
  line exactly as printed: it is quoted for the shell `SHELL` or `MSYSTEM` names here (or
  PowerShell on Windows) and, inside, for the device's, so retyping or requoting it, or running
  it through another shell, can touch other files. Do not run it for them unasked. A name that cannot go
  on a command line gets no line: it is done on the device.
- It exits 4 when the device no longer lets this one use its files, with the command to run
  there, and 3 when it no longer accepts this one. A device whose cns cannot rename files gets
  `update it: cns upgrade studio` on stderr when a move is tried.
- To read or change files yourself, use `cns cp` or `cns run`, not a mount.

## A port on the device: cns forward

To reach a database, dev server or web UI that listens only on localhost on the device:

```sh
cns forward studio 5432                  # 127.0.0.1:5432 here is localhost:5432 on studio
cns forward studio 3000 --local 13000    # another port here when 3000 is taken
```

- It runs until stopped, so run it as a background process, and wait for its stderr line
  `cns: forwarding 127.0.0.1:5432 to localhost:5432 on studio, via ...` before connecting,
  such as with `psql -h 127.0.0.1 -p 5432`. Stop it when the task is done: it listens on
  127.0.0.1 only, but every program on this device can use the port meanwhile.
- It needs `shell` or that port's grant (`port:5432`) on the device. It exits 4 when it may
  not reach the port, with the command to run there, and 3 when the device no longer accepts
  this one. `Port 5432 is in use on this device` gives a `--local` to use instead. A device
  that runs a cns from before cns forward is named with `cns upgrade DEVICE`.
- A dropped link closes the open connections; cns forward reconnects on its own and says so.
  Connect again rather than restarting it.

When the user wants the port to stay forwarded, without a terminal and across restarts and
reboots, hand it to this device's daemon instead of keeping a process running:

```sh
cns forward studio 5432 --keep       # returns at once: cns: kept: 127.0.0.1:5432 to localhost:5432 on studio, ...
cns forward --list                   # each kept forward: listening, waiting for the link, or error: why
cns forward --list --json            # the same, as JSON
cns forward --stop studio 5432       # end it when the user no longer needs it
```

- It needs this device's daemon (`cns up`); without one it exits 1 and says so. It listens on
  127.0.0.1 only, with the same grant, checked for each connection, and the same limits.
- It exits 4, keeping nothing, when the device refuses the port, with the `cns peer grant` to
  run there; 3 when the device no longer accepts this one; 1 when the port here is in use or
  kept already, with a `--local` to use instead.
- A kept forward never wakes a sleeping device: it waits for the link. Check `--list` before
  connecting; an `error:` line says why and what to run. A device removed here (`cns peer
  remove`) stops its kept forwards. Do not keep a forward the user did not ask to keep: it
  stays until `--stop`, and every program on this device can use the port meanwhile.

## Hosts on the device's network: cns proxy

To reach a NAS page, a router or another machine on the device's home network:

```sh
cns proxy studio                         # SOCKS5 on 127.0.0.1:1080, leaving from studio
cns proxy studio --local 1081            # another port here when 1080 is taken
curl -x socks5h://127.0.0.1:1080 http://nas.local:5000/
```

- Run it as a background process, wait for its stderr line `cns: SOCKS5 proxy on
  127.0.0.1:1080 to studio's local networks (...)`, and stop it when done. Use `socks5h`, so
  that studio resolves the names: home names such as `nas.local` resolve only there.
- It reaches only hosts on studio's private networks, never a public address, and studio
  itself only on ports cns forward could reach. A refused host gets SOCKS reply 2 and a
  `cns: studio refused HOST:PORT: ...` line saying why.
- It needs `proxy` or `shell` on the device; it exits 4 without, with the command to run there,
  and 3 when the device no longer accepts this one. A device that runs a cns from before cns
  proxy is named with `cns upgrade DEVICE`.

## State that persists: a shell that stays

When later commands depend on earlier ones (a virtualenv, `cd`, exported variables, a
background job), type them into one login shell that keeps running on the device:

```sh
cns shell studio -d -s work -p --cwd /srv/app -- 'source .venv/bin/activate'
cns shell studio -d -s work -p -- 'pytest -x; echo "exit=$?"'
cns kill studio work                      # when done
```

`-d` types the command and returns; `-p` (`--screen`) waits for it to end and prints what it
showed. cns exits 0 whatever the command's status, so append `echo "exit=$?"` when it matters.
`--cwd`, `--timeout` and `--secret` apply only to the first call, which starts the session.

## Interactive programs: named sessions

For REPLs, TUIs, servers and watchers:

```sh
cns shell studio --name repl -- 'python3 -q'
cns screen studio repl --until '>>>' --timeout 30000
cns keys studio repl 'print(6*7)' Enter
cns screen studio repl --until '42'
cns keys studio repl C-c
cns kill studio repl
```

- Wait with `cns screen --until TEXT`, never with `sleep`. It exits 0 when the text shows,
  1 if the program ended first and 124 on timeout, and prints the screen each time.
- `keys` takes tmux key names (`Enter`, `Tab`, `Escape`, `Up`, `C-c`, `M-x`, `F1`) and types
  other arguments as text. Put `--` before text that starts with `-`.
- `cns screen DEVICE NAME --history 200` adds scrollback.
- Without the device, `cns screen NAME`, `cns keys --to NAME KEYS...` and `cns shell --attach NAME`
  use the one paired device that runs the session NAME. When two may (for keys and a piped
  `--attach`, also a device that hides its list),
  they do nothing, print the command for each and exit 1: pick one, and ask the user if unsure. `cns kill` always needs the device. Name the
  device when you know it.
- `cns sessions [DEVICE]` lists sessions; `--json` shows each one's `owner` fingerprint.
  Kill only sessions you started. Others may belong to the user's open terminals.
- `cns sessions --peek` prints the last 5 lines of every session's screen on every device
  (`--lines N`, up to 50; `--json` adds `lines` or `error` to each session), to find the one
  waiting for an answer. It reads screens only, under `sessions:view`; a device without it
  shows the command to run there. `cns sessions --watch` is for a person at a terminal.
- A device holds 16 sessions. They end when killed, when their program exits or the device
  reboots; they keep running when its daemon restarts (except on Windows).

Do not run bare `cns shell DEVICE`, `cns shell --attach` or `cns ui` yourself: they are for
a person at a terminal.

## Saved jobs: cns task

The user may have saved the jobs they start often, each a command in a folder on one device:

```sh
cns task                                             # NAME, DEVICE, STATUS, FOLDER, COMMAND
cns task --json                                      # state: running, ended, not-started or unknown
cns task watch -d                                    # start it on its device; returns at once
cns screen beelink watch --until 'ready'             # the job runs as the session of its name
cns task add watch beelink --cwd /home/me/app -- 'bun run watch'
cns task rm watch                                    # forgets it; a running session keeps running
```

- Always pass `-d` (or run without a terminal): `cns task NAME` at a terminal joins the session,
  as `cns shell --attach` does, which is for a person.
- It starts the job as the named session NAME with the device's sessions grant, or leaves it
  when it runs. The job's own ended run is removed (its final screen is lost) and started again:
  read it first with `cns screen DEVICE NAME` if it matters. Another ended session of that name
  is left alone and `cns task` exits 1; do not `cns kill` it without asking the user.
- The command is kept as typed in a private file on this device: never save a secret's value in
  it. Ask the user before adding or removing their saved jobs.

## MCP tools

If your tools include cns MCP tools (from `cns mcp` or the gateway connector), they do the
same work: `list_peers`, `run_command` (120 s default deadline), `start_session`,
`send_keys`, `read_screen`, `list_sessions`, `kill_session`, and `read_file`, `write_file`,
`list_directory`, `glob`, which need the `files` grant. Pass `peer` when several are linked.
To see what runs where, call `list_sessions` without `peer`: it lists every device's
sessions at once, each with its `peer`, and `notes` names each device not listed. `read_screen`
and `send_keys` with a session's `name` and no `peer` use the one device that runs it and say
which. When several devices run it, they do nothing and give the call to make with `peer`.
`send_keys` also does nothing while a device that may run it does not let it list sessions;
`read_screen` then reads the one listed. Their `note` names each device that may have one
too, or did not answer, where the name was not checked.
To run the same command on several devices, such as to check disk space, the cns version or
a service on each, call `run_command` once with `peers` (names, or `"all"`) rather than once
per device: it runs on up to 8 at once, each within `timeoutMs`, and returns `results`, each
with its `peer`, `exitCode`, `stdout` and `stderr`, and `notes` naming each device it did not
run on (offline, refusing, without the `shell` grant, on a cns too old, or with a command
not ended 5 s after `timeoutMs`), with what to run there. A command ends only once every
process it started closes its output, so redirect a background process's output to a file,
or start it with `start_session`. The devices it ran on share one result's 60,000 characters
of output, so filter big output on the device. Report each device, those in `notes` too.
When you do not know which device or folder holds a file, call `find_files` (`pattern`, as
`cns find` takes it; optional `peers`, `folder`, `timeoutMs`) before listing folders one
device at a time: it searches every device the server reaches at once and returns each
match's `peer`, `path`, `size` and `modified`, newest first, with `notes` naming each device
it could not search, with what to run there. Pass a match's `path` and `peer` to `read_file`
or `copy_files`.
To move a file or folder from one device to another, call `copy_files` (`sourcePeer`,
`source`, `destinationPeer`, `destination`, `recursive` for a folder) rather than reading it
with `read_file` and writing it back: it copies as `cns cp studio:PATH nas:PATH` does, the
bytes never enter your context, and it returns the file count, total size and each file's
SHA-256 on both devices, which match when the bytes do. It needs `files` on both. Where the
copy's path exists it copies nothing unless you pass `overwrite: true`, which replaces a file
and merges a folder into the one there, replacing its files of the same name. It follows no
link: links are skipped and listed in `skipped`. `noTargetDirectory: true` copies a folder to
the destination itself, as `cns cp -T` does. It stops after `timeoutMs` (5 minutes by
default) and, through the gateway, at 128 MiB per call, with two copies at once for the whole
gateway; its error then names the `copy_files` call, or the `cns cp` to run in a shell, that
finishes the copy where it went: make that call as it says, not the first one again, which
would copy a folder into the copy.
`list_skills`, `read_skill` and `search_skills` work like `cns skills` (see the cns-skills
skill). `list_secrets` and the `secrets` argument of `run_command` and `start_session` give
a program mesh secrets by name (see the cns-secrets skill). An `env` argument appears only
when the user started `cns mcp --env NAMES`, and passes those variables of the `cns mcp`
process.

## Exit statuses

| Status | Meaning |
| --- | --- |
| 0 / other | The remote command's own status (`run`) |
| 1 | cns error, `screen --until` saw the program end, or `run` on several devices did not exit 0 on all |
| 3 | The device's identity changed or it no longer accepts this one: stop, see cns-troubleshoot. With a code: it was wrong, used or expired; ask for a new one |
| 4 | Permission denied: the message names the grant and the command to run on the device |
| 5 | `cns doctor`: no address answered |
| 124 | `--timeout` passed |
| 141 | The local reader closed early, as with `| head` |

For a denial (4), tell the user the command the message names; see cns-access. For a
device that is offline, slow or refusing, see cns-troubleshoot. For API keys, see
cns-secrets.
