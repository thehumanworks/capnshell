# ADR 0012: Commands that wait for a device

- Status: accepted (Tomas, who also asked for a set time)
- Date: 2026-11-28

## Context

A command for a device that sleeps or is offline fails as unreachable, so today it means
waiting and retrying by hand. The daemon already holds one standing link per paired device,
knows the moment each comes up (`register()` in `src/commands/peer.ts`), outlives every CLI
call, and offers local commands an authenticated control endpoint (bearer token in the private
daemon state).

## Decision

- **Who runs it.** This device's daemon. `cns run --when-online DEVICE -- CMD`, and `--at TIME`,
  hand the command to the daemon through new calls on the existing control endpoint, print an
  id and return. When the standing link to DEVICE has answered, and the time has come, the
  daemon forks DEVICE's shell on that link and calls `exec`, exactly what `cns run` does through
  a lent link. DEVICE checks its grants to this device then, as for any command: nothing is
  captured or widened, and no new call crosses the wire. A device's queued commands run one at a
  time, in the order queued.
- **On a settled link.** A link just made may be replaced: by the one the smaller key dials,
  when both daemons dial at once or that dial began earlier and opens later, however old the
  link is by then; and when it runs through the relay, by a direct one. Either would end the
  command, which then is not run again. So the daemon starts it only once the link has outlived
  that (`settledAt` in `src/link-rules.ts`), by a timer: for a direct link, the longest a dial
  takes to open or fail (relay head start + `CONNECT_MS` + `HANDSHAKE_MS`, 20.3 seconds); for a
  relayed one, the first try at a direct link from either side too (60.3 seconds). A direct link
  that starts working only later still replaces a relayed one, and a command running then is
  interrupted. Keeping the replaced link open instead would not help: the other
  device closes its end under the same rules.
- **Where the queue lives.** On this device, in `~/.cns/queue/` (`CNS_CONFIG_DIR`), one file per
  command, through the helper that keeps peers, meshes and secrets: 0600 files in a 0700
  directory, on Windows a directory whose ACL cns makes private and checks. The daemon is its
  only writer; `cns queue` and `cns queue cancel ID` ask the daemon.
- **Why.** The daemon has the link, its events and a life of its own, so the queue needs no
  second process, no polling for devices, no wire RPC and no grant. The time is a timer that
  wakes at least once a minute, so a sleep or a clock change delays it a minute at most.
- **At most once.** The file says `running`, written and synced, before `exec` is sent. A
  daemon that finds `running` at startup records `interrupted` and never runs it again; a link
  that drops mid-run does the same.
- **Bound to a key.** An entry holds DEVICE's public key, and runs only over a link that
  authenticated as that key while it is still paired here. A device removed, or paired again as
  another identity, has its waiting commands cancelled, with a line in the daemon log and in
  `cns queue`.
- **Nothing secret on disk.** `--secret` and piped input are refused with these options.
- **Bounds.** 100 waiting commands; the last 64 KiB of each stream; finished entries are kept
  7 days, at most 100.
- **Times are local.** `HH:MM` (the next one), `YYYY-MM-DDTHH:MM` (or a space for `T`), each
  with optional `:SS`, and the ISO form with `Z` or `+HH:MM`. Anything else, a past time, or a
  local time that the clocks skip or repeat, is refused with a form that works.
- **`cns queue`** lists, `cns queue ID` shows one command with its output, and `cns queue cancel
  ID` cancels one, also while it runs. Nothing else: retry is a new `cns run --when-online`.

One daemon per configuration directory runs the queue; separate daemons need separate
`CNS_CONFIG_DIR`s, as they already do for their identities.
