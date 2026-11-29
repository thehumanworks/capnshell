# ADR 0013: Copies that survive a dropped link

- Status: accepted. The owner chose option B below on 2026-11-28: two new `files` calls,
  `hashFile` and `renameFile`, under the existing files grant.
- Date: 2026-11-28

## Context

`cns cp` ran inside the one-shot session in `src/commands/peer.ts`. When its link ended, the process
ended too, and a large copy had to start over. The files grant offered `stat`, `access`, `readdir`,
`mkdir`, `glob`, `readFile` (up to 1 MiB from an offset), `writeFile`, `writeFileAt` (up to 4 MiB at an
offset, with optional `truncate` and `mode`) and `setModified`. None of these calls renames, removes,
syncs or hashes a file on the device. An older peer answers a method it lacks with
`'NAME' is not a function.`

## Parts that need no new call

- **Own links.** `cns cp` leaves the one-shot path (`runCopy` in `src/commands/copy-cli.ts`) and
  opens one link per device with `connectDevice`: the daemon's lent link, or a dialed one. When a
  call fails because its link ended, cp opens the link again. It waits 0.5 s at first and doubles
  the wait up to 15 s. Each try gets the time that is left, and is given up when that runs out even
  if it is waiting on an answer. The 2 minutes (`CNS_COPY_RETRY_MS`) run from the drop until a read
  or write moves bytes again, so a link that comes back only to drop again gets no more time. Then
  cp stops: `The link to studio did not come back within 2 minutes (REASON). Run the same cns cp
  again: it continues from the partial copy.` A device that refuses this one (not paired, changed
  identity, bad proof, or `Permission denied`) or that was removed here stops it at once; a closed
  or failed handshake is tried again. Each call is still checked against the device's files grant.
  `cns open` still goes through `startPeer`, so it gains only the partial copy below.
- **Resume within one run.** cp continues each file from the last `writeFileAt` the destination
  confirmed. Before that, it checks two things with `stat`: the source's size and mtime are
  unchanged, and the destination is at least as long as the confirmed part. If either check fails,
  that file starts over. A recursive copy keeps going file by file.
- **Progress.** One line on stderr, redrawn at most 4 times a second, and only when stderr is a TTY:
  `cns: 1.2 GiB of 4.0 GiB  30%  18.4 MiB/s  2:31 left`. A directory's copy has no total, so it
  shows what is in place and the rate. When the copy ends, the line becomes `cns: copied 4.0 GiB in
  3:42`. A copy done within 250 ms shows nothing.
- **Stopping.** Ctrl-C exits with 130 and says the partial copy is kept and that running the same
  cns cp again continues from it. Another failure that leaves a partial copy, such as ENOSPC, says
  the same after its error.

## Option B, as built

- **`hashFile(path, length?)`** returns `{ sha256, bytes }`: the SHA-256 of the file's first
  `length` bytes, or of all of it, and how many it covered. It reads 1 MiB at a time, stops after
  10 minutes, and refuses a link, a directory or a pipe. It reveals less than `readFile` already
  does, and is audited as `file.hash`.
- **`renameFile(from, to, { size?, mode? })`** puts a partial copy in place. `from` must be
  `partName(basename(to))` in `to`'s folder, a regular file this user owns with no other name; `to`
  must be missing or a regular file, never a link or a directory. It fsyncs `from`, checks that it
  holds `size` bytes, gives it `to`'s permission bits (or, for a new file, its own within `mode`),
  and renames it over `to`. On Windows a rename refused as busy or denied, as a virus scanner causes,
  is tried again for about 1.5 s. It is audited as `file.rename`, by `to`.
- **`writeFileAt`'s `part`** writes a partial copy: never through a link, and only to a regular file
  this user owns with no other name, which is emptied only once that is known.
- All three take the same absolute paths as `stat` and `writeFileAt`, need `files` through
  `GrantedShell` like every file call, and add no grant. The files grant has no folder roots: any
  absolute path the device's user can reach is in reach, as it is for `writeFileAt`.
- **Which devices have them.** A device's handshake lists `features: ["hashFile", "renameFile"]`
  (`FEATURES` in `src/shell.ts`). cp reads that leniently: anything but a short list of names is
  dropped, and an older release sends none. No call is tried to find out.

## How a copy is made

- **Every destination that can.** This device, or a paired device with the features: cp writes to
  `.NAME.cns-part` in the destination folder, beside NAME, and renames it over NAME once it is
  whole. `NAME` is the basename cp already writes (a name longer than 200 bytes gets the first 40
  hex digits of its SHA-256), so the partial copy never leaves that folder. Before it is renamed, it
  is fsynced and checked through the handle that wrote it (here) or by `renameFile` (there): it
  must hold the size the source had, and its name must still name that file.
- **What is replaced.** Only a missing or regular file gets a partial copy. A directory is refused
  before anything is read. A link, a pipe or a device node is written in place, as before; a pipe
  gets its bytes in order, without seeking, so `cns cp studio:x /dev/stdout` works.
- **Replaced, not overwritten.** A file cp replaces is a new file, as rsync's default makes: it keeps
  the old file's permission bits, but not its other hard links, owner, ACLs or extended attributes.
  A new file gets the source's permission bits, less the umask. Each file is fsynced before its
  rename, which costs a little time per file on a copy of many small ones.
- **An earlier run's partial copy** is kept only if both ends hash the same over its length, each
  on the device that holds those bytes: here with `hashFile` locally, there with the call. Nothing
  is read across a link to hash it. Otherwise it is emptied and the file starts over. A partial copy
  that is a link, or not this user's, or has another name is refused with what to remove.
- **A folder where no partial copy can be made.** If creating it fails with EACCES or EPERM, as in
  a folder this user may not write to that holds a file it may, the file is written in place, as
  before, and is not continued by a later run.
- **A tree** skips names of the form `.*.cns-part` on its source side, as skipped entries, so one
  copy's partial file is never taken for another's.
- **Windows.** Without `O_NOFOLLOW`, a partial copy is looked at with `lstat` before it is opened,
  and the file opened must have the same device and inode. A rename refused as busy is tried again;
  here, one that still fails says to close the program that has the file open.

## Older devices

A device whose handshake lacks the features falls back to what needs no new call: it is written in
place, and a file from it to a partial copy here starts over, since its source cannot be hashed
there. cp says so once, at the start: `cns: studio runs cns 2.17.0, which cannot continue a partial
copy, so if this copy stops, running it again starts over; update cns there to continue copies`.
The give-up message then says `Run the same cns cp again to copy it again.` Nothing fails.

Nothing locks files. Two copies to the same NAME at once can still interfere with each other, as
they could before.
