# ADR 0016: A daemon that upgrades its own cns

- Status: proposed
- Date: 2026-11-29

## Context

`cns upgrade DEVICE` upgrades another device from here, through the `shell` grant it gives
this one: it learns the latest release, asks mise there which tool installed the cns its
daemon runs, has that tool get the exact version, checks that the new cns reports it, and
hands the restart to the detached restart worker. A device that nobody upgrades stays behind,
and the person who owns it has to remember. Its daemon already runs all day, often under a
service manager (launchd, systemd, Task Scheduler, Home Manager).

## Decision

- **Opt-in, per device.** `cns upgrade --auto on|off|status`, for this device only; another
  is set by running it there (`cns run DEVICE -- cns upgrade --auto on`), within the grants it
  gives. Off by default. The setting is a private file, `~/.cns/auto-upgrade`, through the
  helper that keeps peers and meshes (0600 in a 0700 directory, a private ACL on Windows, never
  through a link), checked as it is read; the daemon reads it at each look at the clock, so no
  restart is needed.
- **The same steps.** `cns upgrade` is split into `prepareUpgrade` (status, mise, the exact
  version, the new binary's version, the session check) and `restartOn` (the restart worker,
  through `NEW daemon restart` or `NEW up --install`). The daemon runs them on a device that is
  itself: commands go through the shell its paired devices' commands get, with the daemon's
  environment. Only the wording differs ("here" for "there"). The exact version is what
  `cns upgrade` installs, so mise's minimum release age does not apply.
- **When.** The daemon looks at the wall clock 1 to 10 minutes after it starts, at random, and
  then hourly, as timers do not run while a device sleeps. A check is due from 03:00 to 05:00
  local time when none ran since that night's 03:00, or once 24 hours have passed since the
  last check (or since it was turned on), as for a device asleep through the window, which then
  comes back to the window the next night. The start delay and the hourly looks spread devices
  out; there is no seed or minute. The one gap: a setting that can be read but not saved would
  say a check is due at each hourly look, each asking GitHub and running mise, so a daemon whose
  save failed makes no check for 20 hours. It counts from the failed save, not from every check,
  as a gap after each would keep a catch-up at 19:00 from leaving the next 03:00 check to run,
  night after night. A check recorded at a time still to come (a
  clock that was once ahead) makes the next one due at once, and a restart handed off at such a
  time is over, so neither stops the checks until the clock catches up. One check at a time;
  one daemon per configuration directory (ADR 0012) means no lock between daemons.
- **Sessions.** As `cns upgrade` without `--end-sessions`: a daemon whose named sessions
  outlive a restart (`keepsSessions`) is restarted with them; any other is not restarted while
  one is open, asked again just before the restart, and the check is `skipped`, to try the next
  day. The daemon never ends sessions on its own.
- **Finding mise.** On the daemon's `PATH`, as `cns upgrade` finds it on a paired device.
  `cns up --install` gives a launchd or systemd service the `PATH` of the shell it ran in; a
  scheduled task has the account's. A login-shell lookup was dropped: a profile helper that
  keeps the shell's output open would hold the check, and with it every later one, for the
  daemon's life. So was a search of installer locations, which would run a mise from paths
  nobody in particular owns. Whether mise installed the cns is mise's own answer
  (`mise ls --installed --json`, `mise tool NAME --json`), never a folder's name, so tool
  aliases work. No mise is a recorded `failed: mise not found on the daemon's PATH`, with
  `cns up --install` from a shell where mise works as what to run; on Windows, whose task
  passes no environment, mise's folder added to the user `PATH`, then `cns daemon restart`.
  The daemon's control status says whether it finds mise (`findsMise`, looked up at each call),
  so `--auto on` and `--auto status` warn at once rather than after the first night.
- **Left alone.** A daemon that runs from `/nix/store` is never handed to mise; each check is
  `left alone` with the Nix steps, and `--auto status` says so up front. Other installs get
  what `cns upgrade` would report for them.
- **Across the restart.** Before the restart the daemon reads the setting again and writes
  `pending` (an id, the target and the new path) and a start line to the audit log; if the
  setting was turned off meanwhile, it skips the restart instead. The daemon that comes up next
  settles it: `upgraded` when it runs the target or a newer cns, else `failed`; a `pending` that
  no new daemon settled within ten minutes is `failed`, pointing at `restart.log`.
- **Held back.** A failed restart holds that release back (`heldBack`): a second try would end
  open shells again and likely fail the same way, so each check skips it until a newer release
  is out or the owner runs `cns upgrade --auto on` again. `--auto status` names it.
- **Records.** Each check goes to the setting (`last`, with reasons cut at 1000 characters so
  the save never fails), the daemon's log and the audit log as action `upgrade`, peer
  `this device` (a name no pairing can take, as device names have no spaces), with `outcome`:
  `upgraded`, `current`, `skipped`, `left alone` or `failed`.
- **No wire change.** `cns peers` would need devices to tell each other at the handshake, so
  it does not show the setting. `cns status --json` carries `autoUpgrade`, which
  `cns upgrade --all --dry-run` reads from the status it already runs on each device it would
  upgrade, with no extra call for devices already current; the local control endpoint's status
  says whether the daemon runs the check at all (`upgradesItself`), so `--auto status` can name
  a daemon too old to.

## Platforms

- **Linux (systemd user service, a daemon `cns up` started, WSL).** Tested here, end to end
  with a stand-in mise and the real restart worker. The unit `cns up --install` writes keeps
  sessions across a restart, so the check upgrades with them running; an older unit without
  `KillMode=process` reports `keepsSessions: false` and is skipped while sessions are open.
  WSL is Linux to cns: the window is in the distribution's time zone, and a distribution that
  was shut down at night checks a few minutes after its daemon starts again, once a day has
  passed. Not run under WSL here.
- **macOS (launchd agent).** The agent has the `PATH` `cns up --install` recorded; one made
  from a shell without mise on it reports `mise not found` until `cns up --install` runs again
  from one that has it. The restart is the one `cns daemon restart` does (`launchctl
  kickstart`, or bootout and bootstrap after `cns up --install` rewrote the agent). Not run here.
- **Windows (Task Scheduler).** The task passes no environment, so the daemon has the account's
  `PATH`; commands run in Windows PowerShell as paired devices' commands do. Sessions live in
  the daemon there, so a device with named sessions open is skipped until a night without them.
  Not run here.
- **NixOS and Home Manager.** The daemon runs from `/nix/store` and is left alone; the update
  is a flake input and a rebuild, which cns never runs.

## Not done

- Unnamed work in flight, such as a `cns run` command, is not checked before the restart, as
  `cns upgrade` does not check it either; the night window makes it rare.
- A `cns upgrade` from another device at the same moment as the daily check is not kept apart
  from it (rare): both may run mise and restart the daemon.
- A deliberate downgrade is undone the next night: turn auto-upgrade off first.
- No release channel or pinned version: the latest release, as `cns upgrade` takes it.
