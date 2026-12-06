# ADR 0029: The files grant keeps out of the configuration folder, and reads of secrets go on record

- Status: accepted
- Date: 2026-12-06

## Context

Three gaps in how a device keeps what it holds.

The `files` grant lets a paired device read, write, list, hash, rename and move files as the user
running the daemon. The cns configuration folder (`~/.cns`, or `CNS_CONFIG_DIR`) is one of those
files: `identity.json` there is the device's private key, `peers/` says who may connect and with
what grants, and `secrets/` holds the mesh secrets' sealed copies. A device granted `files`, which
`cns mount` and `cns cp` need, could read the key and be this device anywhere, or write a pairing
and grant itself `shell`. No device needs anything in that folder.

`cns audit` recorded what other devices did here, but not what happened on the device itself. A
secret read with `cns secret get` or `cns secret run`, by the user, a script or an agent the user
started, left no trace, so nobody could say afterwards which program had read which key.

A process with secret values in memory, and a command started with them in its environment, wrote
them into a core file if it crashed and the user's limits allowed cores.

The rules are written as models in `specs/filesgrant.qnt` and `specs/audit.qnt`, checked by TLC,
and replayed against the code by `src/filesgrant.spec.test.ts` and `src/audit.spec.test.ts`
(ADR 0026).

## Decision

### The files grant refuses the configuration folder

Two guards, decided by a pure module (`src/files-grant-rules.ts`) on real paths that
`src/files-grant.ts` finds on the disk:

1. An operation whose target is the folder or inside it is refused. The target is the real path
   (`fs/promises` realpath, which resolves every link) of what the path names; for a name not
   there yet, the real path of its folder plus the name; for a link that leads to nothing, the
   name it would create. Both the link itself and what it leads to are checked, so moving or
   statting a link to the folder is refused as well.
2. A rename or move is refused when its source is the folder, inside it or a folder that holds it
   (moving `~` would leave the folder's path finding nothing), or when its destination is inside
   it.

Both sides of every comparison are real paths, compared without letter case on macOS and Windows,
whose disks usually ignore it, and there in one Unicode form (NFC). The folder's own real path is
found the same way, and when it does not exist yet, as the real path of the nearest folder above
it plus the rest. A refusal is an error that starts with `Permission denied:` and says which rule
refused, so the command exits with status 4 as for a grant the device lacks, and the daemon records
it in the audit log under the operation's action (`file.read`, `file.stat`, `file.list` and so
on). Every granted file operation goes through it: `stat`, `access`, `readdir`, `readFile`,
`writeFile`, `writeFileAt` (the partial files of `cns cp` and the drive's writes), `setModified`,
`mkdir`, `hashFile`, `glob` (`cns find`), `renameFile` and `moveFile`, and the `skills` grant's
two reads, whose root a link could turn into the folder.

**Checking and acting are one step.** The model found why this must be a rule: the real calls are
asynchronous, and a check that resolves a path, followed by an act that opens the same path again,
leaks in four steps when a peer can rename a folder in between to put a link into the folder on
the path. So each operation does one of two things, chosen per operation:

- *No other granted file operation runs between its check and its act.* One lock in the daemon,
  which alone serves granted file operations, holds every check together with the act that follows
  it. Read, write, list, stat, access, mkdir, setModified, rename and move take it for the whole
  call. Each of these is bounded: a read or write is one chunk of at most 4 MiB, a listing one
  folder's names, a rename one rename(2), so a long copy is many short turns of the lock, and
  copies in parallel interleave by chunk rather than wait for each other. The act uses the path
  the check resolved (the real path of the folder and the last name as given), never the path as
  given.
- *It acts on the handle it checked.* A hash may read gigabytes, so it checks and opens the file
  under the lock, without following a link, and reads from that handle after the lock is released.
  What happens to the path after that no longer matters. A glob may look at a million entries, so
  it takes the lock for each folder in turn: resolve the folder, refuse it if it is the
  configuration folder or inside it, list it. A search of a home folder lists `.cns` among its
  names, as any listing of the home does, and never enters it.

A rename of a partial file first syncs the file it renames, outside the lock, so that the lock is
held for the rename alone.

A copy, search or drive of a folder that holds the configuration folder passes over it (`cns cp
-r` says it skipped it, `cns find` and `cns mount` leave it out) rather than fail: copying or
searching a home folder is ordinary.

### Every read of a secret's value here goes on record first

Every value read on this device passes `openFound` (`src/commands/secret-cli.ts`), told what it
is for: `get`, `run`, `remote-run` (`--secret` for `cns run` and `cns shell`), `tool` (a program a
paired device starts here), `inject` or `send`. It now reads through `src/secret-reads.ts`, which
follows the phases of `src/secret-read-rules.ts` and of the model:

1. **begin** appends a `secret.read` entry with `phase: "start"` to the audit log, with a writer
   that throws when the line is not written whole (`appendAudit`). If it throws, the read fails
   for good with an error that names the log, and the value is never opened. The daemon's writer
   for every other entry (`auditLog`) is built on the same function and still never throws, so a
   full disk does not stop what a paired device does.
2. **release** opens the value and hands it over, only for a begun read.
3. **refuse**, when the value does not open (two members set the name, or it no longer decrypts),
   appends an entry with `outcome: "refused"` and the reason, if the log takes it.
4. **note** appends an entry with `outcome: "released"`, if the log takes it.

Both lines share an `id`, as a command's start and end lines do, and `cns audit` shows them as one
row. An entry holds the secret's name and mesh, the purpose, and `callers`: this process, then the
one that started it, and so on up, each with its pid and name. It has no field for a value.
`cns audit --secrets` shows only these, with who asked as a chain (`cns secret run <- zsh <-
Terminal`); `--json`, `--since`, `--limit` and `--follow` work as for the rest of the log.

The callers are found without running the user's shell (`src/process-chain.ts`): from
`/proc/PID/stat` on Linux, from one run of `/bin/ps -A -o pid=,ppid=,comm=` elsewhere, with a
2-second limit, and on Windows the parent's pid alone, named `unknown`. At most 16 are kept, names
cut at 64 characters, and a process the system says nothing of ends the chain as `unknown`. A
process finds its chain once.

### No core dumps where secrets are in memory

`src/no-core.ts` lowers this process's soft core size limit (RLIMIT_CORE) to 0 through the C
library's `setrlimit`, called with `bun:ffi`, which works the same in a compiled cns (checked by
running the end-to-end test against `dist/cns`). Every process it starts after that inherits the
limit. It runs in `openFound`, before any value is opened, so `cns secret get`, `cns secret run`
and its command, `--secret` and every later purpose are covered, and once more where `cns secret
run` starts its command. The daemon lowers its own limit as it starts, so the programs it runs for
paired devices, with or without secrets, and the session holders it starts make no cores either.
On Windows it does nothing. When the system refuses, cns says so once and goes on.

## Consequences

- A paired device with `files` cannot read the key, write a pairing or move the folder away.
  Everything else under the grant works as before.
- Granted file operations in one daemon run one at a time between check and act. Each turn is
  short; a large hash or a large search does not hold the others back. A call that hangs in the
  system, as on a network disk that stops answering, holds the others until it returns.
- `cns audit` has a new action, `secret.read`, by `this device`, and the log grows by two lines per
  read. A read fails when the log cannot be written, where before nothing was recorded at all.
- Test fixtures that put a device's configuration in its home folder itself (`CNS_CONFIG_DIR =
  HOME`) now see their whole home refused under `files`; they keep it in `~/.cns`, as a real
  device does.
- `cns audit --secrets` is a new option, so the generated `sdk/` needs `bun run build:sdk`.

## Limits

- **Only cns's own folder.** A device with `files` still reads and writes everything else the user
  can, including files that run code later (shell startup files, LaunchAgents, systemd user units),
  and that code can read the key. `shell` runs any command. This closes the quiet, direct route.
- **The user's own actions are not restricted.** A local `cns cp`, a command the user runs, and
  commands under `shell` are not granted file operations.
- **Hard links.** A hard link to a file of the folder, made elsewhere by the user, has a real path
  outside it. A paired device cannot make one: no granted operation creates links.
- **The daemon's state.** Its default path is `~/.cns/daemon.json`, inside the folder. With
  `--state`, or with `CNS_CONFIG_DIR` set to another folder, the state and its control token can be
  outside it, and the rule does not cover them.
- **A link a paired device makes.** None can be made: no granted operation creates a link, and
  `moveFile` moves only regular files and empty folders. The lock is there all the same, so that
  the guard does not depend on that staying true.
- **The callers.** Names are what the system gives, and any program chooses its own: a script
  named `zsh` shows as `zsh`. Pids are reused. A parent that exited is replaced by whatever
  adopted the process. Linux names stop at 15 characters. For `tool`, the reader is the daemon:
  the paired device's own `run` entry beside it says which device.
- **The outcome comes after the value.** A log that fails between release and note, or a crash
  there, leaves the `start` line alone, which `cns audit` shows as `may have been released`; only
  the start is proof of the read, and it is always written first.
- **The log belongs to the user.** cns only appends; the user, or any program running as the
  user, can edit or remove it. Past 10 MiB it moves whole to `audit.log.1`, replacing the one
  there, as for every entry: what that file held is gone. The model's rules hold between two such
  moves.
- **Cores.** Only the soft limit is lowered, so a command may raise it again, for a crash it
  debugs. A Linux `core_pattern` that pipes to a handler gives the handler the limit to honour,
  as systemd-coredump does; the kernel does not. A debugger the user runs reads memory regardless.

## Alternatives considered

- **Compare inodes instead of paths.** Check that the opened file's device and inode are not
  those of a file in the folder. It covers files but not names not there yet, nor a folder's
  listing, and it needs the folder's whole tree known at every call. The model's guards are on
  paths, with the lock making a path check a check on the nodes.
- **Act on handles everywhere.** Open with `O_NOFOLLOW` along every component (`openat` from the
  root), or compare the opened file's own path (`/proc/self/fd`, `F_GETPATH`) with the checked one.
  Neither exists in Bun's API for every call cns makes (rename, mkdir, utimes by path), and the
  second differs on each system. Used where a call is long, the hash; the lock for the rest.
- **One lock for every whole operation.** Simple, but a hash of a large file or a search of a
  home folder would hold every other device's file operations for minutes.
- **Refuse the files grant's paths by text.** `~/.cns` as typed misses links, `..` and letter case,
  which the model shows each lead in.
- **Write the secret's entry after the read.** Then a full disk, or a crash, releases values with
  nothing on record. The model's `failClosed` and `releasedWasLogged` rule it out.
- **One entry per read, rewritten with its outcome.** The log would no longer only grow, which the
  model's `appendOnly` rule keeps, and a rewrite cut short could lose the start line.
- **Find callers with `ps` through a shell, or with the user's tools.** The user's shell runs
  startup files; cns runs `/bin/ps` directly, or reads `/proc`.
- **Turn off cores with `prctl(PR_SET_DUMPABLE, 0)` on Linux.** It also blocks ptrace by the same
  user, but `execve` resets it, so it does not reach the commands cns starts, and macOS has no
  such call. The core size limit is inherited and works on both.
- **Set the limit in the service files (launchd, systemd).** It covers the daemon only when it
  runs as a service, not when started by hand, and not `cns secret run`.
