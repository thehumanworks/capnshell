# ADR 0036: Saved jobs

- Status: proposed
- Date: 2026-12-10

## Context

The jobs a person starts again and again, such as an agent in a repository on studio, a build
watcher on beelink or a dev server on lf, each need the device, the folder and the command typed
out, and the person must remember which device runs which. Named sessions (`cns shell DEVICE
--name NAME`) already keep such a job running on its device, and `cns sessions` already asks
every device for its sessions at once.

## Decision

- **What is saved, and where.** `cns task add NAME DEVICE [--cwd DIR] -- COMMAND` saves the
  job's name, the device's name and public key, the folder as typed and the command as typed. They
  are kept in one file on this device: `daemon-tasks.json` in the configuration folder that peers
  and queued commands use (`configDirectory()`: `~/.cns`, or `CNS_CONFIG_DIR`), or for `--state
  FILE`, beside it as kept forwards are (ADR 0020): `FILE` without `.json` plus `-tasks.json`.
  - On write: the folder is made if it is missing (mode 0700; on Windows with a private ACL), then
    `checkPrivateDirectory` must pass (owner and mode 0700 on POSIX; on Windows, an ACL that lets in
    only this user, SYSTEM and Administrators). The file is written through a temporary file, mode
    0600, that is synced and renamed over it.
  - On read: the file is opened without following a link or waiting, must be a regular file of at
    most 2 MiB, and on POSIX owned by this user with mode 0600 or narrower (`readPrivateFile`). On
    Windows a file's mode says nothing, so once the file exists its folder must pass the same
    `checkPrivateDirectory` as on write, on every platform, before anything in it is used. Then
    the strict schema: version 1, at most 100 jobs, no two of one name.
  A file that cannot be read is named in the error, with what to do, and is never written over.
  Jobs are not shared with other devices. `cns task rm NAME` forgets one.
- **The job's name is the session's name.** `cns task NAME` starts the job as the named session
  NAME, so every command that knows sessions (`cns sessions`, `screen`, `keys`, `kill`, `shell
  --attach`, `ui`) reaches it without anything new, and `cns task` learns whether a job runs from
  the session list alone. So a job's name must be a session's name, and may not be `add`, `rm`,
  `list` or `help`, the subcommands of `cns task`.
- **Starting, and joining.** `cns task NAME` makes the calls `cns shell DEVICE --name NAME --
  COMMAND` makes (`startPtySession`) over the link any command uses, waking the device unless
  `--no-wake`. At a terminal, without `-d`, it then joins the session with the code of `cns shell
  DEVICE --attach NAME` (`attachPaired`), with its detach key and reconnects; detaching leaves the
  job running. Without a terminal, or with `-d`, it returns once the job runs and prints the
  commands that show it.
- **Running already, or ended.** When a session NAME runs, it is left as it is; when its command
  is not the saved one, cns says so. A session whose program has ended keeps its name and final
  screen for an hour, and the device refuses a new session by that name, as `cns shell --name`
  finds. `cns task NAME` removes that session, as `cns kill` does, and starts the job again only
  when the device says plainly that it is the job's own earlier run: `running` is `false`, `exit`
  is set, and `command` is the saved command. Its final screen is lost, which help says;
  removing a run another device started needs `sessions:kill` there. Any other session of that
  name (another command, a login shell, or an answer without `running` or `exit`) is left as it
  is: `cns task` changes nothing, exits 1 and says to look at it with `cns screen DEVICE NAME`
  and end it with `cns kill DEVICE NAME` first. A session is taken as running only when
  `running` is `true`.
- **Grants and the device's key.** Starting, joining, removing an ended session and listing are
  today's session calls under the device's existing `sessions` grants: no new grant, no new call
  between devices, and nothing changes in what a device accepts. A refusal keeps the device's
  words with the hint that says which grant to give there. A job starts only on the device paired
  here under the key it was saved with; when its name now belongs to another key, or it is no
  longer paired, `cns task` refuses and says how to save the job again.
- **Listing.** `cns task` asks only the devices its jobs name, all at once, within the 10 seconds
  `cns sessions` gives each, through `listAll` in `sessions-everywhere.ts`. A device that cannot be
  asked is named on stderr with the reason, and its jobs are shown as unknown; the exit status is
  then 1, as it is for a device whose answer is not a list of sessions. Names, folders, commands
  and what devices say are cleaned before they are printed, and what a device says is cut to a
  short line.
- **No secrets yet.** The command is kept as typed in a file on disk, so it must not hold a
  secret's value, and help and the README say so. There is no `--secret` or `--env`: saving a
  secret's name to resolve as the job starts is a possible follow-up, which would need to say
  what a job that starts without a person does when the secrets are locked.

## Consequences

- A job is one line of a private file and one named session: no daemon state, no schedule, no
  stop or restart command (`cns kill DEVICE NAME` ends one).
- Removing the job's own ended run to start again loses its final screen; `cns screen DEVICE NAME`
  reads it first.
- Two `cns task add` at the same moment can lose one of the two jobs: the file is read and
  written whole, without a lock.
