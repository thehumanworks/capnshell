---
name: cns-troubleshoot
description: Diagnose cns failures between the user's devices - a device offline or unreachable, commands that time out or are slow, exit statuses 3 and 5, a daemon still running an old version after an upgrade, relay registration errors, a relay or gateway Worker left on an old version. Use when a cns command fails or hangs, cns peers shows a device offline, or cns behaves like an older release.
---

# Troubleshooting cns

Diagnose before changing anything. These commands only read, so run them freely:

```sh
cns --version           # this cns
cns status              # this device: its daemon's version, relay, live links
cns peers               # each device: online/offline, CONNECTION (direct/relay), VERSION
cns doctor studio       # every saved address of studio: ok, unreachable or a refusal
cns doctor              # this device: identity, daemon, relay registration, addresses, Worker versions
```

Follow what they print: when something is wrong they name the command that fixes it.

`cns doctor --fix` makes the safe fixes itself and says each one: it restarts a daemon on an
older cns as `cns daemon restart` does, only where that starts this cns and ends no named
session, and removes the state file a crashed daemon left. It prints everything else (a
systemd drop-in that pins another cns, a service manager cns did not install, a `nix profile`
install ahead on `PATH`, lingering off) with the command to run, and leaves it alone. Run
`cns doctor --fix --dry-run` first to see what it would change. On another device, through
its shell grant: `cns run studio -- cns doctor --fix --dry-run`, then without `--dry-run`;
it returns before the daemon restarts, and the link comes back within seconds.

## Symptoms

| Symptom | Cause and next step |
| --- | --- |
| `cns peers` says `offline` | That device's daemon is not running, or no path reaches it. `cns doctor NAME`. If every address is `unreachable`, the user must start cns there (`cns up`, or its service). A desktop or NAS that sleeps: `cns run`, `cp`, `shell` and `forward` wake it themselves when cns knows a device on its network that grants this one `shell` (a `cns: NAME is not answering; waking it ...` line on stderr, then up to 30 s of waiting); `cns wake NAME` does it by hand, and says what to do when cns cannot. A command that can wait: `cns run NAME -n --when-online -- 'COMMAND'` runs it once the device is back (see cns-remote). |
| `unreachable` for direct addresses only | Normal for a device in WSL or behind NAT: its own daemon links out, and commands use that link. Fine while `cns peers` shows it `online`. |
| Each command takes a second or two | It goes through the relay: `CONNECTION` says `relay`. Keep both daemons running so a standing link exists. |
| Exit 3, `identity-changed` | Another key answers at that address. The device was reinstalled, or it is not that device. Stop and tell the user; they must check the fingerprint and pair again. |
| Exit 3, `not-paired` | The other device removed this one. It must pair again. |
| Exit 4, `Permission denied` | Not a fault: a grant is missing. See cns-access. |
| Exit 5 from `cns doctor NAME` | No address answered, or none is saved. |
| Exit 124 | `--timeout` passed. Raise it, or use a named session and `cns screen --until`. |
| `is not a function`, or a new feature missing after an upgrade | The daemon, here or there, still runs the old cns. See below. |
| `Relay: ... (registering)` that never turns `registered` | The service cannot reach or verify the relay: read its log (`journalctl --user -u cns` on Linux, `~/.cns/service.log` on macOS and Windows). Never set `NODE_TLS_REJECT_UNAUTHORIZED=0`. |
| Every dial through the relay fails, as with `Expected 101 status code: 404`, or `cns doctor` warns that the relay or the gateway is older than this cns needs | The Worker was not deployed again after a change cns relies on. A 404 alone usually means the device is offline; the warning, and the advice a failed dial adds, come only when the Worker's version is too old. Its owner deploys it by hand with the command the warning names (`cd relay && npx wrangler@4.151.3 deploy`, or `gateway`), then checks with `curl https://cns.nothuman.work/relay` or `curl https://gateway.cns.nothuman.work/` (in Windows PowerShell 5.1, `Invoke-RestMethod` with the same address, and `;` in place of `&&`). Tell the user; do not deploy it yourself. A `not checked` note under `Workers:` (offline, a captive portal, or a relay `CNS_RELAY` names) is not a fault. |
| `Local daemon connection timed out` | Local loopback trouble, as with WSL mirrored networking. Do not delete `~/.cns`; see docs/adr/0003-local-control-loopback.md. |
| A port forwarded with `cns forward --keep` does not answer | `cns forward --list` says why: `waiting for the link to NAME` alone (the device is offline or asleep, and a kept forward never wakes it: `cns peers`, `cns wake NAME`); `waiting for the link to NAME; the daemon's last try to link was refused:` and why (NAME is up and refuses this device, as after `cns peer remove` there: waking it does not help; pair the two again, see cns-access, or `cns forward --stop NAME PORT`), or `error:` with what to run, such as the `cns peer grant` for the device, or a `--local` when the port here is in use, which the daemon retries. Nothing listed: the daemon here is not running (`cns up`), or the device was removed here, which the daemon's log says. |
| Tab completes device names but not a device's sessions or paths | Completion asks a device only through this device's daemon link, within 300 ms, and never dials. It needs `cns up` here, the device `online` in `cns peers` (a `relay` link can be too slow), and the `sessions` or `files` grant there. Installing it per shell: `cns completion --help`; editing the user's shell profile is theirs to approve. |

## Version drift

A running daemon keeps the executable it started with. After installing a new cns,
`cns status`, `cns up` and `cns doctor` say when the daemon runs another version, and print
the restart command that fits how it was started: usually `cns daemon restart`, or
`cns up --install` again for a service that points at another executable. Use the command
they print; where it is `cns daemon restart` and no named session would end,
`cns doctor --fix` runs it.

- Named sessions keep running when the daemon restarts if `cns status --json` shows
  `daemon.keepsSessions: true`. Otherwise restarting ends them: check `cns sessions` first and
  ask the user. They outlive `cns stop` too, which names each with its holder's pid;
  `cns stop --end-sessions` ends them, so use it only when the user agrees.
- `cns --version` older than `cns status`'s daemon: an older cns comes first on `PATH`
  (`command -v cns`, or `Get-Command cns` in PowerShell).
- A daemon that stays old after a restart on Linux: `systemctl --user cat cns` shows a
  drop-in or another `ExecStart` that overrides the service, such as
  `/run/user/1000/systemd/user/cns.service.d/90-recover-daemon.conf`; `cns doctor` names it
  and the `rm`, `systemctl --user daemon-reload` and `cns daemon restart` to run. Ask the
  user before removing it. Without the `daemon-reload`, systemd keeps restarting the old
  command; `cns doctor` says so, and `--fix` does not restart it then.
- `cns peers` and `cns doctor NAME` show which other devices run an older cns.
  `cns upgrade NAME --dry-run` shows how cns would upgrade one from here; with the user's
  go-ahead, `cns upgrade NAME` (or `--all`) does it. A daemon whose named sessions outlive
  a restart (`daemon.keepsSessions` in `cns status --json`) is upgraded with them running.
  It skips one whose sessions would end, or too old to say; add `--end-sessions` only when
  the user agrees to end them.
- A device can upgrade itself: `cns upgrade --auto status` there
  (`cns run NAME -- cns upgrade --auto status`) says whether its daemon does (once a day,
  between 03:00 and 05:00 its time) and how the last check went, with what to run: skipped
  for open named sessions, left alone under Nix, or failed, as with `mise not found on the
  daemon's PATH` for a service made from a shell without mise (`cns up --install` again
  from one with it). A release the daemon did not come back on is held back until a newer
  one, or `cns upgrade --auto on` again. `cns audit --peer "this device"` there lists each
  check, and the restart's own log is `~/.cns/restart.log`. Turning it on or off
  (`cns upgrade --auto on`, or `off`) is the user's choice for that device; ask first, and
  turn it off before downgrading cns there, as the next night's check undoes a downgrade.

## Never

- Delete `~/.cns/identity.json`: the device becomes a new one that every peer must pair again.
- Remove and re-pair a device, or widen grants, to make an error go away without the user.
- Disable TLS checks to get past a relay error.
