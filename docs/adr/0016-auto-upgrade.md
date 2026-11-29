# ADR 0016: A daemon that upgrades its own cns

- Status: proposed
- Date: 2026-11-29

## Context

`cns upgrade DEVICE` upgrades another device from here, through the `shell` grant it gives
this one: it learns the latest release, asks mise there which tool installed the cns its
daemon runs, has that tool get the exact version, checks that the new cns reports it, and
hands the restart to the detached restart worker. A device that nobody upgrades stays behind,
and the person who owns it has to remember. Its daemon already runs all day, often under a
service manager (launchd, systemd, Task Scheduler, Home Manager) with a short `PATH`.

## Decision

- **Opt-in, per device.** `cns upgrade --auto on|off|status`, for this device only; another
  is set by running it there (`cns run DEVICE -- cns upgrade --auto on`), within the grants it
  gives. Off by default. The setting is a private file, `~/.cns/auto-upgrade`, through the
  helper that keeps peers and meshes (0600 in a 0700 directory, a private ACL on Windows),
  checked as it is read; the daemon reads it at each look at the clock, so no restart is needed.
- **The same steps.** `cns upgrade` is split into `prepareUpgrade` (status, mise, the exact
  version, the new binary's version, the session check) and `restartOn` (the restart worker,
  through `NEW daemon restart` or `NEW up --install`). The daemon runs them on a device that is
  itself: commands go through the shell its paired devices' commands get, with the found mise's
  directory first on `PATH`. Only the wording differs ("here" for "there"). The exact version
  is what `cns upgrade` installs, so mise's minimum release age does not apply.
- **When.** Once a day at a minute between 03:00 and 05:00 local time, derived from a random
  seed in the setting and the date, so the minute differs by device and by day. Timers do not
  run while a device sleeps, so the daemon looks at the wall clock 1 to 10 minutes after it
  starts and then hourly; a device that missed its minute checks once 24 hours have passed
  since its last check, but not inside a window before that night's minute. Checks are at
  least 12 hours apart, one at a time, and a daemon never starts a second within 12 hours even
  when it cannot save the first. One daemon per configuration directory (ADR 0012) means no
  lock between daemons.
- **Sessions.** As `cns upgrade` without `--end-sessions`: a daemon whose named sessions
  outlive a restart (`keepsSessions`) is restarted with them; any other is not restarted while
  one is open, asked again just before the restart, and the check is `skipped`, to try the next
  day. The daemon never ends sessions on its own.
- **Finding mise.** The daemon's `PATH`, then a login shell's
  (`$SHELL -l -c 'command -v mise'`, POSIX shells and fish only, ten seconds), then the places
  mise's installers and package managers use. Whether mise installed the cns is mise's own answer
  (`mise ls --installed --json`, `mise tool NAME --json`), never a folder's name, so tool
  aliases work. No mise is a recorded `failed: mise not found` with what to run, not an
  exception.
- **Left alone.** A daemon that runs from `/nix/store` is never handed to mise; each check is
  `left alone` with the Nix steps, and `--auto status` says so up front. Other installs get
  what `cns upgrade` would report for them.
- **Across the restart.** Before the restart the daemon writes `pending` (an id, the target
  and the new path) to the setting and a start line to the audit log. The daemon that comes up
  next settles it: `upgraded` when it runs the target, else `failed`; a `pending` that no new
  daemon settled within ten minutes is `failed`, pointing at `restart.log`.
- **Records.** Each check goes to the setting (last check, last upgrade), the daemon's log
  and the audit log as action `upgrade`, peer `this device` (a name no pairing can take, as
  device names have no spaces), with `outcome`: `upgraded`, `current`, `skipped`,
  `left alone` or `failed`.
- **No wire change.** `cns peers` would need devices to tell each other at the handshake, so
  it does not show the setting. `cns status --json` carries `autoUpgrade`, which
  `cns upgrade --all --dry-run` reads from each device through the commands it already runs
  there; the local control endpoint's status says whether the daemon runs the check at all
  (`upgradesItself`), so `--auto status` can name a daemon too old to.

## Platforms

- **Linux (systemd user service, a daemon `cns up` started, WSL).** Tested here, end to end
  with a stand-in mise and the real restart worker. The unit `cns up --install` writes keeps
  sessions across a restart, so the check upgrades with them running; an older unit without
  `KillMode=process` reports `keepsSessions: false` and is skipped while sessions are open.
  WSL is Linux to cns: the window is in the distribution's time zone, and a distribution that
  was shut down at its minute checks a few minutes after its daemon starts again, once a day
  has passed. Not run under WSL here.
- **macOS (launchd agent).** launchd gives the agent a minimal `PATH`; mise is found through
  the login shell (zsh by default) or Homebrew's and mise's installer's places. The restart is
  the one `cns daemon restart` does (`launchctl kickstart`, or bootout and bootstrap after
  `cns up --install` rewrote the agent). Not run here.
- **Windows (Task Scheduler).** No login-shell step; mise is looked for on `PATH` and in the
  WinGet, Scoop, Chocolatey, cargo and `%LOCALAPPDATA%\mise\bin` places, and commands run in
  Windows PowerShell as paired devices' commands do. Sessions live in the daemon there, so a
  device with named sessions open is skipped until a night without them. Not run here.
- **NixOS and Home Manager.** The daemon runs from `/nix/store` and is left alone; the update
  is a flake input and a rebuild, which cns never runs.

## Not done

- Unnamed work in flight, such as a `cns run` command, is not checked before the restart, as
  `cns upgrade` does not check it either; the night window makes it rare.
- No release channel or pinned version: the latest release, as `cns upgrade` takes it.
