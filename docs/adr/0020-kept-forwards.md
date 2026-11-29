# ADR 0020: Forwards the daemon keeps

- Status: accepted (the owner accepted the idea)
- Date: 2026-11-29

## Context

`cns forward DEVICE PORT` (ADR 0011) ends with its terminal, or when the laptop restarts, so the
same forwards are started again by hand every morning. This device's daemon already outlives
every CLI call, holds a standing link to each paired device, knows when each comes up, offers
local commands an authenticated control endpoint, and keeps queued commands on disk (ADR 0012).

## Decision

- **Who runs it.** This device's daemon. `cns forward DEVICE PORT --keep [--local LOCALPORT]`
  hands the forward to the daemon through the control endpoint and returns. The daemon runs
  `cns forward`'s own loop (`overLink` in `src/commands/link-loop.ts`, with `Keeping`), in the
  daemon on every platform, Windows' scheduled task included. No holder process: the forward is
  started again from the file whenever the daemon starts.
- **Over the standing link only.** The loop uses the daemon's standing link to the device (a
  reference to the device's shell on it, no fork), and waits for it while there is none, woken
  when a link that authenticated as the device's key answers. It never dials a link of its own
  and never wakes the device (`Carrying.wake` unset, as for `cns proxy`): a device asleep is
  reached once it wakes and the daemons link. A plain `cns forward` keeps its wake.
- **Same grant, same limits, same RPC.** `shell.forward(port)` and `connect(sink)` on the
  handle, so the device checks `shell` or `port:N` for the forward and again for each
  connection, and counts it as one of its 8 forwards for this device; 32 connections per
  forward here. No new grant, and no new call between devices. The control endpoint gains
  `forwardKeep`, `forwardList` and `forwardStop`, local only.
- **Loopback only.** It listens on 127.0.0.1, as `cns forward`, with no option to listen
  elsewhere.
- **The file.** `daemon-forwards.json` beside the daemon's state (`~/.cns/` by default; for
  `--state FILE`, `FILE` without `.json` plus `-forwards.json`), written through a private
  temporary file that is synced and renamed over it, so a crash leaves either version whole.
  Mode 0600; on Windows it has its folder's ACL, as the daemon's state file does. It is read
  only when it is a private regular file of this user, opened without following a link. It
  holds each forward's device name and public key, both ports and when it was kept: nothing
  secret. The daemon is its only writer. A file that cannot be read starts nothing, is never
  written over, and refuses `--keep` until it is fixed or removed and the daemon restarted.
- **Bound to a key.** A forward reaches only a link that authenticated as the key it was kept
  for, while that key is paired here and not removed. The loop checks for each link and each
  connection, and the daemon checks whenever it forgets a device (`cns peer remove`, a mesh's
  list) and at each `--list` and start. A device removed here, or paired again as another key,
  stops the forward and takes it out of the file; the daemon's log says so, with what to run.
- **States.** `--list` shows `listening` (with `via` a direct link or the relay), `waiting` for
  the link, or `error` and why. A port in use here as the daemon starts is retried with the
  backoff of `cns shell` (0.5 s doubling to 15 s), and never stops the daemon. A device that
  refuses the forward or a connection is said once in the log. A refused connection closes,
  and the next one is asked for as it comes, as with `cns forward`. A refused forward is asked
  for again only once a program connects, and no sooner than a pause that starts at 0.5 s and
  doubles with each refusal in a row up to 15 s, so a refusal fills neither device's log (the
  device writes an audit line for each refusal) while nothing uses the port. A link lost while
  the forward was asked for is waited for again, not taken for a refusal.
- **`--keep` itself.** It listens at once and refuses, with the command to run: a port in use
  here, a port here that another kept forward has, a second forward to the same port on the
  same device, more than 64 kept forwards. When the daemon is linked to the device, it waits up
  to 5 s for the device's answer: a refusal is said and nothing is kept (exit 4 for a missing
  grant, 3 when the device no longer accepts this one or was removed here meanwhile, as
  `cns forward`, else 1). The same forward again says it is kept already, exit 0.
- **`--stop DEVICE PORT`** takes the forward out of the file first, then ends it: one that
  cannot be taken out stays kept, and running.

## Platforms

- **Linux and macOS.** systemd, launchd or `cns up` run the daemon; ports below 1024 need root
  on Linux, which shows as an error that names `--local`.
- **Windows.** The daemon runs in its scheduled task and keeps the forwards in its own process.
  Reserved port ranges fail as `EACCES`, said the same way. Renaming over the file replaces it
  (MoveFileEx), as cns does for peers.
- **WSL.** The daemon in WSL listens on WSL's 127.0.0.1. With WSL 2's default localhost
  forwarding, programs on the Windows host can reach that port too, as they can a plain
  `cns forward` there; nothing on the network can.
- **NixOS and Home Manager.** The modules run the daemon with `--state`; the file sits beside
  it, in the directory the daemon already writes. `cns forward --keep --state FILE` reaches a
  daemon whose state is not at the default path.

## Known limits

- Every program on this device can use a kept port until `--stop`, as with `cns forward`.
- A link that has just come up may still be replaced (ADR 0012), which closes the forward's
  connections once; it carries on over the link that stays.
- One daemon per state file keeps forwards; daemons with other state files keep their own.

## Alternatives considered

- **A process per forward, outliving the CLI**, as named sessions' holders: rejected. The
  daemon has the link and restarts already; a forward has nothing to keep across a restart but
  its settings.
- **Dialing the device from the forward, as `cns forward` does without a daemon**: rejected. It
  would dial beside the daemon's own dial loop for the same device, and wake it.
- **Retrying a refusal on a timer**: rejected, as each try is an audit line on the device.
- **Keeping a forward the device refused at `--keep` time**: rejected; the person is there to
  grant it, and a forward that cannot work is not left behind.
