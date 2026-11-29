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
  that file starts over. A recursive copy keeps going file by file. A drop after `renameFile` put
  the copy in place, before its answer came: when every byte was confirmed, the source is unchanged
  and the partial copy is gone, cp hashes NAME on each end, and a match ends the file.
- **Progress.** One line on stderr, redrawn at most 4 times a second, and only when stderr is a TTY:
  `cns: 1.2 GiB of 4.0 GiB  30%  18.4 MiB/s  2:31 left`. A directory's copy has no total, so it
  shows what is in place and the rate. When the copy ends, the line becomes `cns: copied 4.0 GiB in
  3:42`. A copy done within 250 ms shows nothing.
- **Stopping.** Ctrl-C exits with 130 and says the partial copy is kept and that running the same
  cns cp again continues from it. Another failure that leaves a partial copy, such as ENOSPC, says
  the same after its error.

## Option B, as built

- **`hashFile(path, length?)`** returns `{ sha256, bytes }`: the SHA-256 of the file's first
  `length` bytes, or of all of it, and how many it covered. Like `readFile`, it reads no further
  than the size the opened file reports, so a file that reports none, as `/proc/PID/environ`,
  hashes as empty: hashing past that size one byte longer each time would reveal, byte by byte,
  what `readFile` does not. It reads 1 MiB at a time, one call at a time in a session (the next
  waits), stops after 10 minutes or when the session closes, and refuses a link, a directory or a
  pipe. It reveals less than `readFile` already does, and is audited as `file.hash`.
- **`renameFile(from, to, { size?, mode? })`** puts a partial copy in place. `from` must be
  `partName(basename(to))` in `to`'s folder, a regular file with no other name that is this user's
  (below); `to` must be missing or a regular file this user may write, never a link or a directory. A rename needs only the folder to be writable, so without that last check a
  files-only peer could replace a read-only file, or another user's, that `writeFileAt` is refused:
  `renameFile` opens `to` to write, without changing it, and is refused as `writeFileAt` would be,
  except that a running program (ETXTBSY) may be replaced, as installers do.
  It fsyncs `from`, checks that it holds `size` bytes, gives it `to`'s permission bits (or, for a
  new file, its own within `mode`), and renames it over `to`. FAT and exFAT keep no permission bits
  and refuse fchmod (EPERM or ENOTSUP); the copy then keeps those it was made with, as a file
  written in place does. On Windows, and under WSL, a rename
  refused as busy or denied, as a virus scanner causes, is tried again for about 1.5 s. It is
  audited as `file.rename`, by `to`.
- **`writeFileAt`'s `part`** writes a partial copy: never through a link, created (with `O_EXCL`)
  only by a write from its start, so one that went missing is not made again with a hole, and only
  to a regular file with no other name that the call creates or that is this user's, which is
  emptied only once that is known.
- **Whose partial copy.** One that a call creates is its own, whatever owner the file system then
  reports, as FAT, exFAT or NTFS mounted with a umask, sshfs without idmap, or a squashing NFS can.
  One already there must be this user's. Another user's is never written to, not even the folder
  owner's: in a folder that user lets this one write, it would catch what this user copies. On a
  file system that reports another owner, a later run therefore writes the file in place rather
  than continue it.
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
  is read across a link to hash it. Otherwise it is emptied and the file starts over; when a hash
  fails, as one that took more than 10 minutes, cp says why. A partial copy that is a link, has
  another name, or is another user's is never written through: the file is written in place, as
  below.
- **A file this user may not write.** A read-only file, or another user's, is refused as writing
  it in place was: here by `partFor`, before anything is copied; on a device by `renameFile`, once
  the copy is whole, which keeps the partial copy for a later run.
- **No partial copy.** If creating or opening it fails with EACCES or EPERM, as in a folder this
  user may not write to that holds a file it may, or it is not this user's, the file is written in
  place, as before, is not continued by a later run, and cp says so in one line. Only that call
  counts: the first part of the source is read before the destination is opened, so a source that
  cannot be read leaves the destination as it was.
- **A tree** skips names of the form `.*.cns-part` on its source side, as skipped entries, so one
  copy's partial file is never taken for another's.
- **Windows.** Without `O_NOFOLLOW`, a partial copy is looked at with `lstat` before and after it
  is opened, and the file opened must have the same device and inode both times, so a link put there
  after it was found missing is not written through. A rename refused as busy is tried again, and
  under WSL too, whose Windows drives refuse renames as Windows does; here, one that still fails says
  the file may be read-only or open in another program.

## Older devices

A device whose handshake lacks the features falls back to what needs no new call: it is written in
place, and a file from it to a partial copy here starts over, since its source cannot be hashed
there. cp says so once, at the start: `cns: studio runs cns 2.20.0, which cannot continue a partial
copy, so if this copy stops, running it again starts over; update cns there to continue copies`.
The give-up message then says `Run the same cns cp again to copy it again.` Nothing fails. A copy
from such a device that stops leaves its partial copy here; cp names it, and the next run copies
the file from the start over it.

## Known limits

- Nothing locks files, so two cns cp runs to the same NAME at once are not supported. They share
  `.NAME.cns-part`; the one that finishes second finds it gone and fails, saying to run one cns cp
  to a file at a time. The file the first put in place may hold zeros, where the other emptied the
  partial copy to start over, even when both copy the same source, or parts of both when their
  sources differ.
- A read that hangs, as on a stalled network file system, blocks later `hashFile` calls in that
  session until it returns: the 10-minute limit and the session's end are checked between reads.

## Copies for agents (copy_files)

Added after this decision: the MCP tool `copy_files` (`src/mcp/server.ts`) makes the copy `cns cp
STUDIO:PATH NAS:PATH` makes, so an agent moving a file no longer reads it into its conversation and
writes it back.

- **The same engine.** Both ends are `remoteSide`s over the call's own link: the daemon's
  `files(id)` for `cns mcp`, the device's shell for `cns mcp DEVICE`, the gateway's link to each
  device for a connector. Paths resolve as the other file tools resolve them. The bytes pass through
  the process that serves MCP, never over the two devices' own pairing, and every call is checked
  against the files grant on the device it reaches; nothing is granted. The daemon's `files(id)`
  passes on `writeFileAt`, `hashFile` and `renameFile` for it; an older daemon is named with
  `cns daemon restart`.
- **What comes back.** The file count, the total size, and for up to 100 files, by path, the
  SHA-256 each end works out with `hashFile` once the copy is done, so equal hashes show the bytes
  match without them crossing again. A device without the feature gets `hash not available: NAME
  runs an older cns` and is written in place, as above. Hashes that differ fail the call.
- **No waiting for a dropped link.** A call has one link and a deadline, `timeoutMs` (5 minutes by
  default, at most an hour). When either ends, the call fails, keeping the partial copies, which
  the call it names, or `cns cp`, continues; `cns cp` is what the error names for a long copy.
- **A retry lands where the copy went.** A copy creates its folder before its files, so the same
  call made again would find that folder and copy into it, nesting the source inside. The call
  and the `cns cp` an error names are built from where the copy went: a folder under its own
  name is copied into the folder that holds it again, and one under a new name to itself with
  `noTargetDirectory`, which `cns cp -T` also offers, as GNU `cp -T` does. A copy whose path
  exists is refused unless `overwrite`, which merges a folder into the one there and replaces
  its files of the same name, so a retry is a choice, not an accident; the tool is not marked
  idempotent.
- **Links are skipped.** `cns cp` copies a link to a file as the file. `copy_files` follows no
  link, whether the source, an entry of a folder, or a file or folder at the destination, as in a
  merge, and lists each in `skipped`, so an agent sees what was left out and no copy goes out of
  the folder it named or writes through a link there.
- **The gateway's limit.** The gateway's Durable Object has Cloudflare's default limits, as its
  `wrangler.toml` sets none: 30 s of CPU per request and 128 MB of memory shared by every connector.
  It decrypts and encrypts again every byte it passes on, so `copy_files` there copies at most
  128 MiB per call, two files at a time (`GATEWAY_COPY`): a file that would pass it is not started,
  one that grows past it while it is copied is stopped once what crossed passes it, and the error
  names the `cns cp` to run instead. Two copies run at once for the whole gateway: the MCP handler
  builds a server for each request, so they are counted on one object that the Durable Object
  holds for all its connectors.
