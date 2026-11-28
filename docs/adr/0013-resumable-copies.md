# ADR 0013: Copies that survive a dropped link

- Status: proposed. The owner must choose between A and B below, because B adds two files calls.
  The parts the two options share are built (`src/commands/copy.ts`, `copy-cli.ts`). Remote
  destinations are still written in place, which is option A, until the choice is made.
- Date: 2026-11-28

## Context

`cns cp` runs inside the one-shot session in `src/commands/peer.ts`. When its link ends, the process
ends too, and a large copy has to start over. The files grant offers `stat`, `access`, `readdir`,
`mkdir`, `glob`, `readFile` (up to 1 MiB from an offset), `writeFile`, `writeFileAt` (up to 4 MiB at an
offset, with optional `truncate` and `mode`) and `setModified`. None of these calls renames, removes,
syncs or hashes a file on the device. An older peer answers a method it lacks with
`'NAME' is not a function.`

## Parts that need no new call (both options)

- **Own links.** `cns cp` leaves the one-shot path and opens one link per device end with
  `openDeviceLink`: the daemon's lent link, or a dialed one. When a call fails because its link
  ended, cp opens the link again. It waits 0.5 s at first, doubles the wait up to 15 s, and stops
  after 2 minutes with this message: `the link to studio did not come back within 2 minutes; run the
  same cns cp again`, followed by what that does. Each call is still checked against the device's
  files grant. The command no longer goes through `startPeer`. `cns open` still does, so it gains
  only the part file below.
- **Resume within one run.** cp continues each file from the last `writeFileAt` the destination
  confirmed. Before that, it checks two things with `stat`: the source's size and mtime are
  unchanged, and the destination is at least as long as the confirmed part. If either check fails,
  that file starts over. A recursive copy keeps going file by file.
- **Progress.** One line on stderr, redrawn at most 4 times a second, and only when stderr is a TTY:
  `cns: big.iso  1.2 GiB of 4.0 GiB  30%  18.4 MiB/s  2:31 left`.
- **Local destination.** cp writes to `.NAME.cns-part` in the destination folder, fsyncs it and
  renames it over NAME. `NAME` is the basename cp already writes, so the part file never leaves that
  folder. A part file left by an earlier run is kept only if it hashes the same as the source's
  matching range. Otherwise it is truncated. The part file is opened without following links, and
  only if this user owns it and it has no other name, so a file someone else planted in a shared
  folder such as /tmp is refused. An existing destination keeps its permission bits. A
  destination that is a link is written in place.

## What existing calls cannot do

1. **Temporary name on a remote destination.** cp cannot write `.NAME.cns-part`, sync it and rename
   it, because no call renames, syncs or removes a file there.
2. **Cheap check of an earlier run's partial.** To compare hashes with `readFile`, cp has to pull the
   range across the link from whichever end is remote. From a device to here, that costs as much as
   starting over.

## Options

- **A. No new call.** Remote destinations are written in place under NAME, as today and as with
  `scp`. Every direction resumes within a run. A new run starts over: checking a local part file
  would mean reading the source's range across the link, which costs as much. This misses
  criterion 2 ("run it again to continue") and, for remote destinations, criterion 3.
- **B. Two `files` calls.** No grant changes, and both calls are audited.
  - `hashFile(path, {offset, length})` returns the SHA-256 of that range, computed on the device. It
    reveals less than `readFile` already does.
  - `renameFile(part, target)` works only on a regular file named `.*.cns-part`, and only when the
    target is in the same directory. It fsyncs the file, then renames it over the target.

  Every direction then works like the local destination above, and the hashes are computed where the
  bytes are. If a device lacks the calls, that end falls back to A. The retry message can then
  promise that running the same cns cp again continues.
  - Behaviour change: an existing destination is replaced, not overwritten in place. It keeps its
    permission bits (`mode` from `stat`) but gets a new inode and owner. A destination that is a
    link is still written in place.
  - Windows refuses to rename over a file that another program has open. cp then says to close that
    program.

Neither option locks files. Two copies to the same NAME at once can still interfere with each
other, as they can today.
