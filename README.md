# Cap’n Shell (`cns`)

Shells, terminals and files on your own devices, on Linux, macOS and Windows. Run one executable on each machine, pair two devices once, and reach each by name: directly, or through the relay built into cns when they are on different networks. Every link is authenticated and encrypted end to end, and each device gets only what the other's owner granted.

## Install

Each [GitHub release](https://github.com/thehumanworks/capnshell/releases) has the executable for Linux (x64, arm64), macOS (Apple Silicon, Intel) and Windows (x64), which [mise](https://mise.jdx.dev) installs:

```sh
mise use -g github:thehumanworks/capnshell
```

Or download `cns-VERSION-OS-ARCH.tar.gz` (`.zip` on Windows) from the release yourself: it holds just `cns`, and `SHA256SUMS` lists every archive's checksum. With Nix, see [Nix](#nix). To build it, see [Build and distribute](#build-and-distribute).

On Linux and macOS without mise, as in a sandbox's setup, each release's `install.sh` does that download for you:

```sh
curl -fsSL https://github.com/thehumanworks/capnshell/releases/latest/download/install.sh | sh
```

It installs the release it comes with (`CNS_VERSION=X.Y.Z` picks another) for this OS and CPU, checks it against `SHA256SUMS`, and puts `cns` in `/usr/local/bin` as root, else `~/.local/bin` (`CNS_INSTALL_DIR` picks another). With `CNS_TOKEN` set it then runs `cns up`, which makes the machine a bot or a sandbox of a mesh (see [Meshes](#meshes)).

## Usage

```sh
# On the machine you want to reach
studio $ cns up                     # start this device's daemon
studio $ cns pair                   # show a short code and wait

# On the other machine
laptop $ cns pair 42-orbit-canyon-velvet   # the code studio's cns pair shows; compare fingerprints, then confirm on both
laptop $ cns run studio -- 'uname -a'
laptop $ cns shell studio
```

[Paired devices](#paired-devices) below covers pairing, grants and the relay. The command string must use the **remote** shell's syntax: on Linux and macOS commands execute in Bash, on Windows in Windows PowerShell, so use e.g. `'$PSVersionTable.PSVersion'` when targeting Windows.

| Command | Purpose |
| --- | --- |
| `up` | Start this device's daemon, which paired devices link to; `--install` makes it a service. |
| `pair [CODE]` | Pair with another device: show a code, or type the one the other device shows (`--long` for a pasteable invite). |
| `peers` | List paired devices, their status and the access each has. |
| `peer grant/revoke/remove/address NAME` | Change a pairing. |
| `peer remove NAME --everywhere` | Take a lost or stolen device out of every place this device may change: other devices, its meshes and the gateway. |
| `status`, `doctor [NAME]` | Show this device's daemon and links, or check how a paired device is reached; `doctor --fix` also makes the safe fixes here. |
| `upgrade DEVICE`, `upgrade --all` | Upgrade cns on paired devices to the latest release and restart their daemons, from here (see [Upgrading](#upgrading)). |
| `upgrade --auto on\|off\|status` | Let this device's daemon upgrade cns itself once a day, at night, with the same steps (see [Upgrading by itself](#upgrading-by-itself)). |
| `wake DEVICE [--via PEER]` | Wake a sleeping device with a Wake-on-LAN packet sent from a device on its network (see [Waking a sleeping device](#waking-a-sleeping-device)); `run`, `cp`, `shell` and `forward` do it themselves for a device that does not answer, unless `--no-wake`; a forward kept with `--keep` never does. |
| `audit` | Show what paired devices did on this device: commands, terminals, sessions, files and skills, and each read of a secret here (`--secrets`); `--follow` as they do it. |
| `run DEVICE -- '<command>'` | Execute one shell command and exit with its status; piped stdin is forwarded. `--secret NAME` gives it mesh secrets as variables. |
| `run DEVICE,DEVICE -- '<command>'`, `run --all -- '<command>'` | Run it on several paired devices at once, each line of output prefixed with its device (see [Several devices at once](#several-devices-at-once)). |
| `run DEVICE --when-online [--at TIME] -- '<command>'` | Queue the command on this device's daemon and return with its ID; it runs once DEVICE is online, not before `--at` (see [Commands for a device that is offline](#commands-for-a-device-that-is-offline)). With `DEVICE,DEVICE` or `--all`, it is queued once for each device as one job. |
| `queue [ID] [--json]`, `queue cancel ID` | List queued commands and how each ended, show one with its output, or cancel one; `--json` prints them as JSON. With a job's ID, show or cancel the job's command on each device. |
| `cp SOURCE DEST` | Copy one file to or from a paired device, with the remote side written `DEVICE:PATH`. |
| `open DEVICE:PATH` | Open a file on a paired device with this device's default app, from a private copy here (see [Opening a file](#opening-a-file)). |
| `find PATTERN [DEVICE...]` | Find files by name on every paired device that grants files, at once, listed as `DEVICE:PATH` newest first (see [Finding a file](#finding-a-file)). |
| `cp --find NAME DEST`, `open --find NAME` | Find the file by name as `cns find` does, then copy it here or open it; several are listed, to choose one (see [Getting a file by its name](#getting-a-file-by-its-name)). |
| `mount DEVICE:PATH [--local PORT]` | Use a folder on a paired device as a drive here, in Finder, Explorer or a Linux file manager: a WebDAV server on 127.0.0.1, behind a password made for each mount (see [A folder as a drive](#a-folder-as-a-drive)). |
| `forward DEVICE PORT [--local LOCALPORT] [--keep]` | Reach a port on localhost on a paired device, such as a database or a dev server: listen on 127.0.0.1 here and carry each connection there (see [Forwarding ports](#forwarding-ports)). `--keep` hands it to this device's daemon, which keeps it without a terminal, across restarts; `--list` and `--stop DEVICE PORT` show and end those. |
| `proxy DEVICE [--local PORT]` | Reach hosts on a paired device's home network, such as a NAS or a router's page: a SOCKS5 proxy on 127.0.0.1 here whose connections leave from there (see [A device's local networks](#a-devices-local-networks)). |
| `shell DEVICE [-- '<command>']` | Open an interactive terminal (PTY): a login shell in a session of its own (`shell-1`, `shell-2`, ...), or one command. |
| `shell DEVICE --name NAME [-- '<command>']` | Start a named PTY session in the background. |
| `shell DEVICE --attach NAME` | Attach to a named session; Ctrl-] detaches. |
| `shell DEVICE -d [--session NAME] [--screen] [-- '<command>']` | Type a command into a shell that keeps running on the device, and return; the first use starts it. With `--screen`, wait for the command to end and print what it showed. |
| `sessions DEVICE` | List a device's named sessions. |
| `keys DEVICE NAME KEY...` | Send keys or text to a named session. |
| `screen DEVICE NAME` | Print a named session's screen, optionally once it shows some text. |
| `kill DEVICE NAME` | End a named session and remove it. |
| `screen NAME`, `keys --to NAME KEY...`, `shell --attach NAME` | The same without the device: on the paired device that runs the session NAME; when two do, list the command for each (see [A session without its device](#a-session-without-its-device)). |
| `agent AGENT DEVICE[,DEVICE] -- '<prompt>'` | Start Claude Code, Codex or Pi on paired devices with a prompt, read-only unless `--write`, queued as `run --when-online` queues a command; `queue ID --json` has the answer (see [Agent runs](#agent-runs)). |
| `task add NAME DEVICE -- '<command>'`, `task NAME`, `task` | Save a job for a device, start it there by name as the session NAME (or join it when it runs), and list every saved job and whether it runs (see [Saved jobs](#saved-jobs)). |
| `mesh create/add/join/token/remove/leave/delete NAME` | Group paired devices so each reaches the others (see [Meshes](#meshes)). |
| `secret set/get/list/rm [MESH:]NAME` | Share secrets, such as API keys, with a mesh's members. |
| `secret run -- '<command>'` | Run a command on this device with those secrets as environment variables. |
| `secret send [MESH:]NAME`, `secret receive CODE` | Hand one secret to a machine that is not paired, by a code that works once (see [Sending a secret to a machine that is not paired](#sending-a-secret-to-a-machine-that-is-not-paired)). |
| `mcp [DEVICE]` | Serve MCP tools on a paired device, or on the devices linked to the daemon. |
| `attach` | Open a console for the local daemon. |
| `stop` | Stop the local daemon and its sessions. |
| `completion SHELL` | Print the tab completion script for `bash`, `zsh`, `fish` or `pwsh` (see [Tab completion](#tab-completion)). |

Use `cns <command> --help` for options, and `cns --version` for the version of this cns. `cns --usage-spec` prints every command and option as a [usage](https://usage.jdx.dev) spec, generated from the commands themselves, for the tools that read one: `cns --usage-spec | usage generate markdown --file -` writes reference documentation, and `usage generate sdk` a typed client, such as the [TypeScript client](#typescript-client) kept in `sdk/`. Every option has a one-letter form as well, such as `-s` for `--session` and `-D` for `--device`. A command that takes a device or a session name as an argument also takes it as an option, so `cns screen -D studio -s work` is `cns screen studio work`, and `cns ui -D studio -s work` is `cns ui studio/work`.

### Tab completion

`cns completion SHELL` prints a script that completes commands and options, paired devices, a device's named sessions, and the remote path of `cns cp DEVICE:PATH`, as of `cns open` and `cns mount`. Load it once per shell:

| Shell | Install |
| --- | --- |
| bash 3.2 or later | Add `eval "$(cns completion bash)"` to `~/.bashrc` (on macOS, `~/.bash_profile`). |
| zsh | Add `source <(cns completion zsh)` to `~/.zshrc`, after `compinit`; or save it as `_cns` in a directory on `$fpath`. |
| fish | `cns completion fish > ~/.config/fish/completions/cns.fish` |
| PowerShell | Add `cns completion pwsh \| Out-String \| Invoke-Expression` to `$PROFILE`. It completes `cns` and `cns.exe`. Checked with PowerShell 7.4 on Linux, in its own argument passing and in the older one of Windows PowerShell 5.1 and PowerShell 7.2; not yet run on Windows. |

Commands and options come from cns itself, so a newer cns completes its own. Device names are the devices saved here, less those removed with `cns peer remove`, and need no network. Session names (`cns screen studio <Tab>`, `--attach`, `--session`, `cns ui studio/<Tab>`, and without a device every device's, as for `cns screen <Tab>` and `cns keys --to <Tab>`) and remote paths (`cns cp studio:~/pro<Tab>`, one directory at a time, hidden entries once a `.` is typed, a link as a file) come from the device through the local daemon's link to it, as `cns sessions` and `cns cp` use it: they need `cns up` running here, and the `sessions` or `files` grant there. A device that does not answer within 300 ms, has no link, or does not grant it completes nothing; completion never dials a device, waits on the relay or starts a daemon. A word with no completion falls back to the shell's own completion of local files, so a local path that starts like a device's name completes as `./name`; in bash, a `DEVICE:PATH` with nothing to offer stays as typed, and in a word whose quote is not yet closed Tab offers nothing and only closes the quote (`'studio:My D` becomes `'studio:My D'`). Names from the device that hold control or formatting characters, line breaks or half of a UTF-16 pair, or are longer than 255, are left out, the rest are quoted for the shell, and at most 200 are offered. Paths on a Windows device keep the separator typed, or `/`.

## Device identity

Pairing (see [docs/paired-peers.md](docs/paired-peers.md)) identifies devices by a long-lived Ed25519 key pair, created on first use:

```sh
cns identity          # Fingerprint: k7qm-3h2x-...   Public key: ...
cns identity --json   # { publicKey, fingerprint, createdAt, path }
```

The key lives in `~/.cns/identity.json` (or `$CNS_CONFIG_DIR/identity.json`), readable only by your user, under the same trusted-path checks as paired devices (see Storage below). The public key is this device's name on the wire; the fingerprint, SHA-256 of the public key in base32, is what people compare when pairing. The file is never replaced: deleting it makes this a new device that every peer must pair with again. On Windows, cns creates `~/.cns` with an ACL that lets in only your user, SYSTEM and Administrators, and refuses a configuration directory whose ACL allows anyone else, as Windows OpenSSH does for `~/.ssh`.

## Paired devices

Two devices you know can pair once and then reach each other by name, each granted only what the other's owner allowed. Pairing uses the device identities above; [docs/paired-peers.md](docs/paired-peers.md) has the design.

```sh
# On the machine you want to reach
studio $ cns up                       # run as a paired peer; creates the identity on first use
studio $ cns pair                     # shows a code and waits
Code: 42-orbit-canyon-velvet

# On the other machine
laptop $ cns pair 42-orbit-canyon-velvet   # shows studio's fingerprint and asks before pairing
# studio's cns pair shows laptop's fingerprint and asks what laptop may use there

laptop $ cns run studio -- 'git status'
laptop $ cns cp ./notes.md studio:~/      # needs only the files grant
laptop $ cns shell studio                 # a login shell of its own, session shell-1, that survives disconnects
laptop $ cns sessions studio            # each terminal's session, and any other named sessions
laptop $ cns sessions                   # every paired device's sessions in one table
laptop $ cns ui                         # all of them in a switcher: Ctrl-] moves between sessions
laptop $ cns peers
NAME    STATUS  CONNECTION  VERSION  ACCESS                  FINGERPRINT
studio  online  direct      1.4.0    shell, files, sessions  k7qm-3h2x-...
```

- **`cns up`** runs this device's peer daemon. It listens on every interface by default (`--bind` narrows it; `CNS_BIND`/`CNS_PORT` apply) and accepts only paired devices: a connection must authenticate with its identity before anything is exported, and an unpaired device, or an older `cns`, is refused with a message saying so. The daemon also dials the saved addresses of paired devices and keeps those links up with backoff, so either side can initiate. Once a link is up, each daemon asks the other where it can be reached now and saves that in its record: the listening and relay addresses the other device advertises replace the ones it advertised before, while hostnames added with `cns peer address` and the address the link was just dialed at are kept. A device that moved networks or changed relays is then dialed where it is, and a device that paired with an inviter learns where to dial it back. A standing link that runs through the relay is replaced by a direct one once either daemon can dial the other directly, ten seconds or more after the link was made, so two devices on one network end up linked directly even when only one of them accepts connections, as with a device in WSL. Each also reports what it currently lets the other do, so the access `cns peers` shows follows grants changed on the other device since pairing. `attach` and `stop` work on it as on any daemon, and `cns up` recovers from the state file a crashed daemon left behind.
- **`cns up --install`** makes the daemon a service, so it survives reboots: a launchd agent (`~/Library/LaunchAgents/com.thehumanworks.cns.plist`, log in `~/.cns/service.log`) on macOS, a systemd user service (`~/.config/systemd/user/cns.service`, log in `journalctl --user -u cns`) on Linux, a Task Scheduler task named `cns-USER` (the definition cns registered in `~/.cns/service.xml`, log in `~/.cns/service.log`) on Windows. The service starts the daemon at login and restarts it if it fails. It keeps the running daemon's `--bind` and `--port` unless you pass new ones, and replaces that daemon: it writes the service, then a moment later a process of its own stops the daemon and starts the service's, as `cns daemon restart` does, so a paired device can run it through that daemon too. On macOS and Linux the service file is private (`0600`). `cns stop` stops the daemon until the next login or `cns up`, which starts it through the service. Run `cns up --install` again to change its settings or after moving `cns`, and `cns up --uninstall` to stop and remove it. It refuses, before writing anything, when a service manager it did not install runs the daemon, such as the NixOS module's system service, which a user service would run a second daemon beside. On Linux, systemd stops user services at logout unless lingering is on (`loginctl enable-linger $USER`); `cns` says so when it is off. On Windows the task starts the daemon at your sign-in, and the daemon stops at sign-out; it runs as you and unelevated, so installing it needs no administrator. It runs `cns` through `conhost --headless` so that no console window opens; if security software blocks that, run `cns up` without `--install`. Task Scheduler restarts only a task it cannot start, so the task's process watches the daemon and starts it again 5 seconds after it fails, and stops with it after `cns stop`. The task gets your account's environment variables, not your shell's: set `CNS_CONFIG_DIR`, `CNS_RELAY` or a CA path for your account with `setx NAME VALUE` (`cns up --install` reminds you when your shell has them), then `cns daemon restart`. Other platforms are refused.
- **`cns pair`** on the device to be reached shows a single-use pairing code, such as `42-orbit-canyon-velvet` (five minutes by default, `--expires`), and waits; the code ends early if that `cns pair` exits. Type it on the other device: `cns pair 42-orbit-canyon-velvet`, with dashes or spaces, in any case, and the first four letters of each word are enough. A word that is not on cns's list is refused before anything is sent. The number names a room on the relay and the three words are a password the two devices check against each other there with a PAKE (CPace), so neither the relay nor anyone watching learns the words or can test guesses offline. A wrong code is reported on both devices, and three wrong ones end it. Once the words match, the inviting device sends its invite, encrypted under the key they agreed, and pairing continues as with an invite. Without the relay (offline, or for scripts), `cns pair --long` prints the invite itself, `cns1:...`, to paste with `cns pair 'cns1:...'`; it is also printed when the relay cannot give a code. [docs/adr/0004-pairing-codes.md](docs/adr/0004-pairing-codes.md) has the design and its threat model. The device with the invite connects to one of the invite's addresses, proves it knows the invite's secret, and proposes a pairing: the name it suggests for itself, what it asks to use (`--request`, default `all`) and what it lets the other device use in return (`--grant`, default `all`). Both people see the other device's fingerprint and confirm, and each side chooses its own alias for the other (`--name`; by default the name the other device suggests, made unique). Without `--grant`, each side asks what the other may use here: the inviting side whether to allow what was requested (Enter allows it), the accepting side `What may studio use on this device?` (`all`, the default, `none`, `shell`, `files`, `sessions` or a comma-separated list). The inviting side grants at most what was requested. `--yes` answers every prompt for scripted setups after you have compared fingerprints yourself, so alone it grants `all` (on the inviting side, all that was requested); pass `--grant` for less, or `--grant none` for nothing. A name already in use, or a device already paired, is refused before anything is sent. Declined or refused pairings, expired or unknown invites and codes, and wrong codes exit 3.
- **Grants** are directional and enforced by the device that grants them: `shell` (run commands and open terminals), `files` (read, write and list files), `skills` (list and read the agent skills in `~/.agents/skills`, and nothing else; see [Skills](#skills)), one port word per port, such as `port:5432`, which lets a device reach that port on localhost with `cns forward` and nothing else (see [Forwarding ports](#forwarding-ports)), `proxy`, which lets it reach hosts on this device's private local networks with `cns proxy` and nothing else (see [A device's local networks](#a-devices-local-networks)), and five session permissions, granted together as `sessions`: `sessions:list` (list them), `sessions:create` (start one), `sessions:view` (read the screen, wait for text and watch it attached), `sessions:control` (type, send keys and resize) and `sessions:kill`. A device may always view, type into and kill the sessions it started, which `cns sessions --json` shows as their `owner`, so `sessions:create` alone amounts to running commands; a viewer without `sessions:control` cannot type into, resize or answer the program's queries on a session it watches. A denied call fails with `Permission denied` and exit status 4, with no side effects; the message names the missing grant and the command to run on the other device, such as `To allow it, run on studio: cns peer grant laptop shell`. `all` is `shell`, `files` and `sessions`: it leaves out `skills`, which `files` covers, so that `all` stays readable by a cns from before skills. It leaves out port words and `proxy` too, which are never sent while pairing. What a device may do on the other is shown under `ACCESS` in `cns peers`, which, for a device that grants this one nothing, says what to run there. `ACCESS` is what was granted at pairing; `cns doctor NAME` asks the device and saves what it says now.
- **The daemon's link.** When this device's daemon (at the default state path, running as this identity) has a standing link to the device a command names, `run`, `shell`, `cp`, `find`, `forward`, `proxy`, `sessions`, `keys`, `screen`, `kill` and `mcp DEVICE` use it instead of dialing: the daemon lends the command a fork of the device's shell over the link, which the device releases, ending the command's commands, terminals and handles, when the command exits, and the command loses its connection if the link drops, as it would its own. The device's grants to this device apply as on any connection. Nothing is dialed, so a device that cannot be dialed at all, such as one in WSL behind its host's firewall, answers as quickly as any other on the network. Without such a link, or with an older daemon, the command dials the device itself.
- **Targets.** `run`, `shell`, `cp`, `forward`, `proxy`, `sessions`, `keys`, `screen`, `kill` and `mcp` take a paired device's name as their first argument. They connect with this device's identity and require the saved identity on the other end: if the device behind the address changed, the command exits 3 and nothing runs. A name that is not a paired device is an error, never a hostname, and names never fall back to another device.
- **Reconnecting terminals.** At a terminal, `cns shell studio` starts a login shell in a named session of its own on that device, `shell-1`, `shell-2` and so on (the first name free there), so every terminal window gets its own shell; `cns shell studio --attach NAME` attaches to a named session, which others may be attached to as well. A session `cns shell studio` started belongs to its terminal: it is removed when its shell exits, and ended when `cns` is stopped or the terminal window closes while the device can be reached, as an ssh session would be. Ctrl-] detaches and leaves it running, and `cns shell studio --attach shell-1` returns to it; `--key` names another key, or none. The session is shown as ssh shows a shell, so its output scrolls into your terminal's own scrollback (see [Named sessions](#named-sessions)). When `cns` cannot end it, such as after giving up on reconnecting, it says that the session keeps running and how to return to or kill it. If the connection drops, either keeps trying to reach the device again, through any of its saved addresses, for ten minutes, and then reattaches to the same session: the screen is redrawn and `cns` reports how many bytes of output were written meanwhile. Input that was in flight is reported as possibly lost and never sent twice; keys typed while disconnected are discarded rather than typed blind, except Ctrl-C, which stops, and Ctrl-], which gives up and leaves the session running. A session that ended and was replaced while disconnected is not joined silently. If the device revoked access (exit 4), no longer accepts this one (exit 3) or the session is gone (exit 1), it says so and stops. Ctrl-] detaches; the session keeps running on the device. Piped input, `cns shell studio -- COMMAND`, and a device that does not let this one start sessions get an unnamed terminal that ends with the connection.
- **`cns status [--json]`** shows this device's fingerprint, the version of this cns and of its daemon, and its live links. Its JSON also has `service`: the service `cns up --install` or Home Manager installed for the daemon, with `kind`, `path`, `runsThis` (it runs this cns) and `managedByNix`, or null; `daemon.sessions`: the named sessions whose program runs (null from a daemon too old to report them); and `daemon.keepsSessions`: whether they outlive a restart of the daemon; and `autoUpgrade`: whether the daemon upgrades cns itself (see [Upgrading by itself](#upgrading-by-itself)). **`cns doctor NAME`** tries each saved address of a paired device with this device's identity, within ten seconds each, and reports `ok`, `unreachable` or the handshake's refusal (`identity-changed`, `not-paired`, `refused`, `protocol`) per address, plus the grants in both directions (this device's access as the device reports it, saved when it changed), the version of cns it runs, with what to upgrade when it differs from this one (`cns upgrade NAME` when the device is behind), and whether the local daemon has a standing link; it exits 3 when an address answered as another device or refused the pairing and 5 when none answered or none is saved. **`cns doctor`** with no name checks this device instead: its identity, whether a paired daemon runs with that identity, the relay and whether the daemon is registered there, and each advertised address marked private or reachable from other networks, with a warning when every one is private or when the daemon runs another version of cns (see [Upgrading](#upgrading)), when systemd stops its user service at logout (lingering off), when a `nix profile` install's cns comes first on `PATH`, ahead of another, or when the relay, or the gateway this device uses, runs a version older than this cns needs (see [Upgrading](#upgrading)); it exits 3 when the daemon runs as another identity and 5 when there is no identity, no paired daemon or no address. **`cns doctor --fix`** also makes the fixes on a short list, each harmless to repeat, and says each one: it restarts a daemon that runs an older cns, the way `cns daemon restart` does, when that starts this cns and ends no named session (the daemon keeps them, or has none), and it removes the state file a crashed daemon left (one whose control endpoint does not answer and whose process is gone). Everything else, such as a systemd drop-in that pins another cns, a unit systemd has not loaded again since it changed, a service that runs another executable, a service manager cns did not install, a `nix profile` install ahead on `PATH` or lingering off, it prints with the command to run and leaves alone; it never touches the identity, pairings, grants, tokens or relay settings. `--fix --dry-run` says what `--fix` would change, changing nothing, and a second `--fix` finds nothing to do. On another device, run it there through its shell grant: `cns run studio -- cns doctor --fix`, which returns before the daemon restarts, as `cns daemon restart` does.
- **`cns audit`** shows what paired devices did on this device, newest first: each command and terminal they ran, when it started and ended and its exit status; each named session they started, attached to or killed, and its end; each file they read, wrote or moved (`cns mount`'s renames, as `file.move` with both names) and each skill file they read; each port they forwarded to, with a line as it starts and one as it ends, whose `--json` gives its connections and bytes each way; each `cns proxy` session, as `net.proxy`, with its connections and refusals, and in `--json` its bytes and first 16 destinations; and what was refused. Each read of a secret's value on this device is there too, as `secret.read` by `this device`, and `--secrets` shows those alone (see [Reads in the audit log](#reads-in-the-audit-log)). A command or terminal gets a line as it starts and another as it ends, so one that is still running, or that was cut off when the daemon stopped, shows as `no end recorded`. The daemon appends one JSON line per action to `~/.cns/audit.log` (or `$CNS_CONFIG_DIR/audit.log`), readable only by your user, naming the device by its name here and its fingerprint. A program's entry names the mesh secrets it got here (`secrets`) and the variables the device gave it, such as a `--secret` from `cns run` or `cns shell` (`variables`), but never their values; file contents and typed keys never appear. The daemon's own upgrades, with `cns upgrade --auto`, are there too, as the action `upgrade` by `this device` (`cns audit --peer "this device"`), each with how it went. Past 10 MB the log moves to `audit.log.1`, so the two hold at most 20 MB, and a log that cannot be written is reported once in the daemon's log and never stops what a device does. `--peer NAME` and `--since 1h` (or a date) narrow it, `--limit` sets how many (50 by default) and `--json` prints the entries. `--follow` (`-f`) prints them oldest first and then each new one as the daemon writes it, until Ctrl-C: a command shows as `started`, and its end follows later; with `--json`, one entry per line. It reads the same file, looking every 250 ms, and carries on when the log moves to `audit.log.1` or is removed and written again. Another device's log is a command away, within the grants you have there: `cns run studio -- cns audit`, or `cns run studio -- cns audit --follow` to watch it, which ends there when you stop it.
- **Changing a pairing.** `cns peer grant NAME shell,files` widens what a paired device may do here, at once and without interrupting its links. `cns peer revoke NAME [grants]` narrows it: the running daemon drops that device's links and dials again, so commands, terminals and session handles that relied on the revoked access end. `cns peer remove NAME` unpairs it and ends its links, also for a mesh member, and puts its key on this device's revoked list (`~/.cns/revoked`): the daemon lets no record of it in, no mesh gives it a record here again, no member list it signs is taken here, nothing it set as a mesh secret is kept, and no mesh bot token for a mesh it runs is used. A mesh it runs stays at its last list here and is narrowed: its members may use nothing here and get none of its secrets from here. `cns mesh leave NAME` ends it, and drops the secrets taken from it before, which a device the thief added may have set. `cns mesh allow NAME GRANTS` undoes the narrowing, but only once `cns mesh list NAME` shows no device you do not know, as whoever has the removed key may have added one; it warns while that mesh's admin is on the revoked list. When there are several records of the key, as through a link, each goes and is named; a key read from a file that is not private, or is a link, is shown with its fingerprint. It names each mesh here that still lists it, which gives it no record here now, and the command for a mesh this device runs (`cns mesh remove NAME DEVICE`). Pairing with it directly again takes it off, and `cns pair` says so on both sides; `cns mesh list` marks it as `(revoked)`, and `cns peers` marks a record of it left or restored here as `removed` (`revoked` in `--json`, and in `cns peer list --json`), which no command connects to: one that names it says so, and `cns sessions`, `cns skills` and `cns ui` leave it out. `cns peer address NAME URL... [--remove]` changes where it is dialed. The daemon finds a device's links by its key, so this also works after renaming its file.
- **A lost or stolen device.** On a device you trust, `cns peer remove phone --everywhere --dry-run` shows what would change and `cns peer remove phone --everywhere` changes it, with only the access this device has: phone's pairing here, the meshes this device runs, the gateway `CNS_GATEWAY` names if this device is one of its owners, and each paired device that lets this one run commands, where it runs that device's own `cns peer remove --fingerprint FINGERPRINT --meshes`. A mesh that phone runs stays at the last list each device took, which may already name a device the thief added, so each narrows it: its members may use nothing there, and `cns mesh leave NAME` ends it (the report gives `cns run DEVICE -- cns mesh leave NAME` for each device it reached). Each of those devices puts its key on its revoked list too. Each place is `removed`, `narrowed`, `already gone`, `not permitted`, `not used`, `unreachable` or `failed`, with what to run there or later, in this device's words: another device's answer gives only its places and outcomes, and nothing it says is quoted; the gateway is not asked to run anything, and without `CNS_GATEWAY` the report says how to remove the device from a gateway this device owns. It exits 0 when done, 4 while a place needs something run there, and 1 while a place was unreachable or failed. Running it again is safe, but narrows again a mesh allowed again since. A key read from a file that is not private, or is a link, is removed everywhere only when `--fingerprint` names it. [docs/adr/0010-removing-a-lost-device.md](docs/adr/0010-removing-a-lost-device.md) has the rules.
- **Links.** Each device uses the other through the other's daemon, whose grants revocation reaches. A command you run (`cns run studio`, `cns shell studio`) only uses the other device and offers nothing back. When both devices run daemons and dial each other at once, exactly one link survives: the device with the smaller public key keeps the one it dialed. A daemon dials only when it has no link, so a dial arriving later replaces the link this side holds, which must have died on the other side. Each side sends a heartbeat every 15 seconds when idle, and a link that delivers nothing for 45 seconds is closed, so a device that vanished shows `offline` within a minute and the daemons redial.
- **`cns peers [--json]`** lists paired devices with status (`online` while the local daemon has a link, `removed` for a record of a device removed here with `cns peer remove`, which cns neither dials nor lets in, else `offline`), the connection path, the version of cns an online device runs (`older` for a release from before devices reported it), the access this device has there, and the fingerprint, then names the online devices that run an older cns than this one, or than the latest release when that is newer, and what upgrades them. It learns the latest release from GitHub at most once a day, within two seconds, and keeps it in `~/.cns/latest-release.json` (readable only by you); when GitHub does not answer, it keeps the release it learned last and asks again a day later. When it knows no release, as offline, it compares with this cns alone and never fails for it. `CNS_RELEASES=off` turns the check off (`cns upgrade` then cannot run). The JSON fields are `name`, `status`, `connection`, `version` (null while offline or not reported), `fingerprint`, `access`, `grants` (what the peer may do here), `addresses`, `mesh` (the mesh the device is here for, or null for a device paired directly) and `revoked` (true for a record of a device removed here). `cns peer list [--json]` prints each device's name, fingerprint and first address, for scripts.
- **Storage.** A paired device is a private JSON file under `~/.cns/peers/<name>` (or `$CNS_CONFIG_DIR/peers`), keyed by its public key. Renaming the file renames the device without changing trust. A device cannot be saved twice under different names, and pairing never replaces an existing name. A file there that is not a paired-device record is reported and skipped by the daemon, and refused when named; remove it with `cns peer remove NAME`. So is a record a newer cns saved with a feature this one does not have, such as one that narrows what the device may do: update cns, then run `cns daemon restart`. The configuration directory and its entire path must be trusted and protected by the user from modification by other users; custom `CNS_CONFIG_DIR` directories must already exist. On Unix, untrusted owners and shared-writable ancestors other than root-owned sticky directories are rejected. These pathname checks are best-effort safeguards, not a filesystem security boundary or a guarantee against path races, and they do not protect against a process running as the same user. On Windows, the configuration and peers directories' ACLs must allow only your user, SYSTEM and Administrators; the error names the `icacls` command that fixes one that allows more.
- **Relay.** Devices that cannot reach each other directly meet at the relay built into cns, with nothing to set up: `cns up` registers this device there by proving its key, and its invites list the relay address after its direct ones. Other devices try the direct addresses first and the relay last, for commands, pairing, `doctor`, MCP, Pi and the daemons' standing link, including for paired devices whose saved record names no relay (`cns doctor` lists that attempt as `[built-in relay]`); `cns peers`, `cns status` and `cns doctor` say which path a link uses. The relay forwards encrypted records it cannot read and cannot impersonate either device. It accepts only cns as a client: every request carries a header made with a key built into cns, which keeps other programs off the relay but not someone who takes cns apart, so the relay is never what keeps a device safe; the end-to-end authentication below is. [docs/adr/0001-built-in-relay.md](docs/adr/0001-built-in-relay.md) records the design and its limits, and [relay/](relay/README.md) is the relay itself, a Cloudflare Worker. A daemon re-registers after the relay restarts or stops answering its pings, answers at most 32 dialers through it at once, and saved addresses are tried direct first and relays last whatever their order.
- **Security.** Links between paired devices are authenticated and encrypted end to end. Both devices prove their identities before anything is exported, and a saved identity that changes is refused. The handshake also exchanges fresh libsodium `crypto_kx` keys, covered by both signatures, so each connection has its own keys for each direction; every later message is a libsodium `secretstream` record (XChaCha20-Poly1305), which is encrypted, authenticated, kept in order and never accepted twice. A tampered, replayed or unencrypted message closes the link. The handshake itself is not encrypted: anyone on the network, or a relay, sees both devices' public keys (so the same devices can be recognized on any network), whether it is a daemon link or one command, an invite's id, refusal reasons, and the size and timing of encrypted messages, but nothing of what they carry. Close frames carry only fixed phrases. The session keys exist for one connection, so a stolen identity file does not decrypt recorded traffic; this device's own copies are wiped when the link closes, though libsodium may leave copies in its memory until reused.

## One command without pairing

To run one command on a device you have not paired with, such as a friend's machine or a fresh VM, the device that runs it shows a code that works once, as with tailcat:

```sh
# On the machine that runs the command
studio $ cns serve                        # shows a code and waits
Code: 42-orbit-canyon-velvet

# On the other machine
laptop $ cns run 42-orbit-canyon-velvet -- uname -a
# studio's cns serve shows laptop's fingerprint and the command, and asks before running it
```

- **What runs.** The command runs on the serving device as its user, in its shell (Bash, or PowerShell on Windows), from its home folder unless `--cwd` says otherwise, with that user's full access, as with `cns run DEVICE` and the shell grant. Output, piped input, `--timeout`, `-n` and the exit status work as with `cns run DEVICE`. `cns serve` shows the other device's fingerprint, the name it gives itself and the command, and asks `Run it?`; `--yes` runs it without asking, so whoever has the code runs what they choose. Then `cns serve` says how the command ended and exits: 0 once it ran, whatever its status; 3 when the code ended unused or the command was declined.
- **Once, and briefly.** The code works for one command, while `cns serve` waits, for 5 minutes unless `--expires` says otherwise (at most 60). The first device to send a command takes it. Three wrong tries end it, as for pairing codes, and so does Ctrl-C on `cns serve`, which also ends a command that is running. Nothing is saved on either device: no pairing, no grant, and the serving device gets no access to the other one. The command is in the serving device's `cns audit`, as from `one-off NAME`, with the other device's fingerprint.
- **How it travels.** The code is exchanged through the relay as a pairing code is, with a PAKE, so the relay never learns the words or what they guard. It stands for a ticket of the invite's shape: the serving device's key, its addresses and a secret. The other device dials those addresses, directly first and through the relay last, pins the key, proves the secret, and sends the command over an encrypted link like a paired device's. Without the relay, `cns serve --long` prints the whole ticket (`cnsrun1:...`) to paste with `cns run 'cnsrun1:...' -- command`.
- **Codes and names.** `cns run X` takes X as a code only when no paired device is saved as X and X is shaped as one: a number and three of cns's code words, or a whole `cnsrun1:` ticket. `--secret`, `--when-online` and `--at` need a paired device, and `CNS_CWD` does not apply. A code that was used, expired or whose `cns serve` stopped exits 3 and says to run `cns serve` again; a declined command exits 4.
- **Its daemon.** `cns serve` uses this device's daemon, which listens and registers at the relay, and starts it if it is not running, as `cns pair` does. The device that runs `cns run CODE` needs no daemon. [ADR 0024](docs/adr/0024-one-off-codes.md) has the design and its threat model; agents get no MCP tool for it.

## Meshes

A mesh lets a group of devices all reach each other without pairing every two of them: one device runs the mesh and lists its members, and the others join it through their pairing with that device.

```sh
hub $ cns mesh create home
laptop $ cns mesh join home --via hub --allow shell   # laptop is paired with hub; members may use only shell here
studio $ cns mesh join home --via hub                 # members may use all here

laptop $ cns run studio -- hostname                # laptop and studio never paired
studio $ cns shell laptop

hub $ cns mesh token home > home.token             # the mesh's join token; keep it like a password
desk $ cns mesh join --token - --name desk < home.token   # nothing else need be online
```

- **Members.** `cns mesh create NAME` makes this device the mesh's admin. A device paired with it joins with `cns mesh join NAME --via ADMIN`, where ADMIN is its name for the admin. Joining fetches the list from the admin over their pairing, so the admin is a device that this device's person already confirmed. When the list does not hold the device yet, the admin lists it then, under the admin's name for it and with no limit, as `cns mesh add` would, and passes the new list on, so no step is needed on the admin or on any member: each member saves the new device within seconds, or when it next links to a member if it was away. The admin does this only for a device that may use its `shell`, as a pairing gives by default: that device could run `cns mesh add` there anyway. For a device that may not, such as one granted only `files` there, run `cns mesh add NAME DEVICE...` on the admin first, which also takes `--limit`; the join's refusal says so. An admin on a cns from before 2.34.0 lists nobody that asks: add the device there, or upgrade it. The admin's audit log (`cns audit`) shows each join it was asked for as `mesh.join`. A member then saves every other member as a paired device marked with the mesh, under the admin's name for it (`name-2` when that name is taken here), so every command that takes a device name works with it, and `cns peers` shows the mesh under `MESH`. A device already paired directly keeps its pairing and its grants. Every member is paired with the admin directly, so nobody saves a mesh record for the admin, and the admin saves none for its members.
- **Joining with the mesh's token.** A device need not be paired with the admin, and no other device need be online. On the admin, `cns mesh token NAME` makes the mesh's join token the first time and prints it alone on stdout; run again, it prints the same token with the newest member list. `--rotate` replaces it and `--revoke` ends it, and `--limit GRANTS` (when it is made) caps what devices that join with it may use on other members. On the device to join, `cns mesh join --token - --name DEVICE` reads it from stdin, or a hidden prompt at a terminal (`--token TOKEN` takes it as an argument, which `ps` and shell history keep); `--allow` says what members may use there, `all` by default as for every join. The device checks the admin's signature on the list in the token, then saves the mesh, a pairing with the admin and the other members, and a certificate for its own key signed with the token; it keeps no copy of the token's key. Its daemon then dials the members, and each admits it as it admits a sandbox (below): with what that member allows members, within the token's limit. The first time it reaches the admin, the admin lists it, under its name (`name-2` when that is taken), pairs with it and passes the new list on; from then on it is a member like any other, and the admin's audit log shows `mesh.join`. On the admin it may use what `cns mesh allow NAME GRANTS` set there, nothing until then. Revoking or replacing the token keeps every device the admin listed (the output names them) and drops the ones it has not listed yet. Removing a device that joined with the token also replaces the token, as it could join again with it; show the new one with `cns mesh token NAME`. Anyone with the token joins and, as members allow `all` by default, may run commands on every member until the token is revoked: keep it like a password, and narrow it with `--limit` or with `cns mesh allow` on members. A member on a cns from before 2.31.0 leaves a mesh with a token, so upgrade members first; one on 2.31.0 to 2.34.x lets token-joined devices in but never dials them. [docs/adr/0025-joining-with-a-token.md](docs/adr/0025-joining-with-a-token.md) has the design.
- **What members may use.** Each member decides what every other member may use on it: `--allow` when it joins (default `all`), or later `cns mesh allow NAME GRANTS`, where `none` takes everything away and ends what used it. The admin can narrow that for one member with `cns mesh add NAME DEVICE --limit GRANTS`: the most that member may use on any other, whatever they allow; adding it again without `--limit` lifts the limit. The admin can never widen what a member allows. `cns peer grant` and `cns peer revoke` refuse a mesh member, whose grants the mesh sets.
- **The member list.** The admin signs each version of the list with its identity. Daemons pass the newest list to each other over their encrypted links: a device takes a list only when the mesh's admin signed it and its version is newer than the one it has, so any member can carry a list but none can change it. A device is offered only the lists of the meshes it is in. A change spreads from the admin's daemon, and members pass it on to each other.
- **Leaving.** `cns mesh remove NAME DEVICE` takes a device out: the other members drop its record, which ends their links to it, and the device leaves the mesh when it next reaches the admin, which no longer offers it the list. `cns mesh leave NAME` forgets a mesh and its members here; the admin still lists the device until it removes it. The admin cannot leave its own mesh: `cns mesh delete NAME` ends it, and only once the admin is its last member, so take the others out first with `cns mesh remove NAME DEVICE...`; the refusal names the ones left. Deleting forgets the mesh and its secrets on the admin, and pairings made by hand stay. A mesh made later under the same name is a new one: it carries on from the deleted one's version, so no member list of the old mesh, on a device that was away when it ended, can replace the new one's. A removed member leaves when it next reaches the admin, which no longer offers it the list. `cns mesh list [NAME] [--json]` shows each mesh, its version and its members. A device makes or joins at most 8 meshes, of up to 64 devices each.
- **Bots.** A machine nobody sits at, such as a CI runner or a server, joins with a token instead of a pairing. On the admin, `cns mesh token NAME BOT` lists a new member BOT and prints a token, once, on stdout: BOT's private key, the signed member list, where to reach the admin, and what members may use on BOT (`--allow`, default `all`; `--limit` as for `add`). The admin keeps only BOT's public key, paired with it as BOT with no grants unless `--grant GRANTS` gives some, such as `--grant all`; `cns peer grant BOT` and `cns peer revoke BOT` change them later. On the bot's machine, with the token in `CNS_TOKEN`, any cns command first makes the machine BOT: it saves BOT's identity, its pairing with the admin and the mesh. `CNS_TOKEN=... cns up` runs it as a member the others reach, and `cns run DEVICE` and the other commands reach members from there. The token works again on a new machine, so a runner that is replaced comes back as the same bot; use it on one machine at a time. A machine that already has an identity of its own refuses it. Anyone with the token can act as BOT, so keep it as a secret.
- **Typing it by hand.** For a machine you can only reach at its keyboard, with no ssh or shared clipboard, add `--code`: `cns mesh token home box --allow shell --code` shows a short code such as `42-orbit-canyon-velvet` and waits. On that machine, `cns mesh join --code 42-orbit-canyon-velvet` makes it the bot, then `cns up` runs it. The code works like a pairing code: once, through the relay, three wrong tries end it, and it expires in 5 minutes (`--expires MINUTES`). Nothing is added to the mesh until the right code is typed. The machine must be new to cns, as for `CNS_TOKEN`.
- **Passing the token.** Capture only stdout from `cns mesh token`; stderr contains instructions, not part of the token. On POSIX, for example, `(umask 077; set -C; cns mesh token home ci --allow none >ci.token)` writes a new private file. After transferring it securely to the bot, run `cns up --token-file ci.token` there. This reads the file directly and takes precedence over `CNS_TOKEN`, even if a launcher such as a Mise shim sets that variable again. For other commands put the global option first, for example `cns --token-file ci.token peers`. If you set the environment directly, `CNS_TOKEN="$(cat ci.token)" cns up` also works. Do not paste a rejected token into a bug report. A valid token can still be refused if the bot's configuration directory already belongs to another identity.
- **Revoking a bot and reusing its name.** On the admin, `cns mesh remove NAME BOT --unpair` removes the member and the direct pairing that holds its name. Other members drop the old key when they receive the updated list. Without `--unpair`, membership ends but the pairing and its grants remain. If you already removed the member, check its fingerprint in `cns peer list`, then run `cns peer remove BOT` on the admin to free the name. Either way the old key goes on the admin's revoked list, which only matters for meshes the admin is a member of. A new token for that name has a **new key**: give the replacement bot its own private configuration directory.
- **Sandboxes.** For machines a script starts in numbers, such as agents' sandboxes or CI jobs, one reusable token serves them all, each under its own name. On the admin, `cns mesh token NAME TOKEN --reusable` lists the token TOKEN, not a device, and prints it once on stdout (`cnsbot2:`); `--allow` and `--limit` work as for a bot. On the admin itself, sandboxes may use nothing until `cns mesh allow NAME GRANTS` there says what, as on any member, within each token's `--limit`; members and bots reach the admin through their pairings with it, so this sets only what sandboxes may use there. In each sandbox, only the name changes:

  ```sh
  hub $ cns mesh token home sandbox --reusable --limit shell > sandbox.token
  # in each sandbox's setup, with the token as a secret in CNS_TOKEN:
  curl -fsSL https://github.com/thehumanworks/capnshell/releases/latest/download/install.sh | CNS_TOKEN="$CNS_TOKEN" CNS_NAME="$SANDBOX_ID" sh
  laptop $ cns run "$SANDBOX_ID" -- make test
  hub $ cns mesh remove home sandbox                # revokes the token and every sandbox
  ```

  Each sandbox makes its own key on first start and a certificate for it, signed with the token, under the name `CNS_NAME` gives (else its hostname); it saves no copy of the token's key. It dials the members and shows the certificate, and a member that has no record of it admits it when its own list still holds the token: it saves the sandbox under that name, with what it allows members within the token's `--limit`. The admin may be off, and the list does not change. A member refuses a name it already uses for another device, a member or a token, and one an online sandbox has; an offline sandbox of the same token gives its name to the new one, as a sandbox started again under the same id. A sandbox reaches every member, and members reach it by its name; members never dial sandboxes, and sandboxes do not reach each other. A member forgets a sandbox that has had no link to it for an hour (`--forget-after MINUTES` when minting, up to a week); one that comes back is admitted again. Sandboxes read the mesh's secrets set for the whole mesh and set none. `cns mesh remove NAME TOKEN` revokes the token: members drop every sandbox it made, and a sandbox that is linked leaves the mesh. `cns peer remove SANDBOX` shuts one out of one device. A mesh holds up to 8 tokens, and a device keeps up to 64 sandboxes per token. Anyone with the token can add sandboxes until it is revoked, so keep it as a secret. Members allow `all` by default, so a sandbox may run commands on them unless the token's `--limit` narrows it, as `--limit shell` or `--limit none` does; give sandboxes a mesh of their own when members hold what sandboxes should not reach. A member on a cns from before 2.31.0 cannot read a list that names a token and leaves the mesh, so upgrade members first. On a machine that is already a cns device the token is refused. [docs/adr/0022-reusable-tokens.md](docs/adr/0022-reusable-tokens.md) has the design.
- **Claude's gateway.** `cns mesh add NAME GATEWAY --gateway` on the admin lists the gateway, which must be paired with the admin, so that Claude's connectors reach every member, now and later, within what each allows members and the gateway's limit (by default what the admin lets the gateway use). Members never dial the gateway or share mesh secrets with it. A member on a cns from before 2.6.0 cannot read a list that names the gateway and leaves the mesh, so upgrade members first. See [gateway/README.md](gateway/README.md#meshes).
- **Trust.** Joining a mesh trusts its admin to choose who else may reach this device, within what `--allow` lets them do here, which is `all` unless it says less: then every member, bots included, may run commands here. The admin lists every device paired with it that may use its shell and asks to join, as that device could run `cns mesh add` there itself: on the admin, give `shell` only to devices you would let into its meshes. Whoever holds a mesh's join token joins it the same way, with no pairing: revoke the token (`cns mesh token NAME --revoke`) when you no longer need it. Someone who steals the admin's identity can add a device to every member's list, and that device then gets what each member allows members. On a member, `cns peer remove ADMIN` shuts it out there: that member takes no new list from the admin, and narrows the mesh so its members may use nothing there; `cns mesh leave NAME` then ends it. From a device you trust, `cns peer remove ADMIN --everywhere` does that on each member it may run commands on. Every member learns the other members' public keys and names, and the addresses the admin saved for them; a member that lets members use something here also tells each of them, over their daemons' link, its network cards for `cns wake` (see [Waking a sleeping device](#waking-a-sleeping-device)). [docs/adr/0005-meshes.md](docs/adr/0005-meshes.md), [docs/adr/0006-mesh-bot-tokens.md](docs/adr/0006-mesh-bot-tokens.md), [docs/adr/0023-joining-without-add.md](docs/adr/0023-joining-without-add.md) and [docs/adr/0025-joining-with-a-token.md](docs/adr/0025-joining-with-a-token.md) have the design.

### Mesh secrets

Members of a mesh can share secrets, such as API keys: one member sets a secret, and every member that may read it gets a copy, including members that join later and bots.

```sh
laptop $ cns secret set OPENAI_API_KEY                        # asks for the value, hidden
laptop $ op read op://dev/npm/token | cns secret set home:NPM_TOKEN --device ci
studio $ cns secret get OPENAI_API_KEY                        # prints the value
studio $ cns secret get home:OPENAI_API_KEY                   # the one in the mesh home, when two meshes hold the name
studio $ cns secret list                                      # names, never values
studio $ cns secret run --only OPENAI_API_KEY -- 'python agent.py'            # here, with the secret as a variable
studio $ cns run laptop --secret home:OPENAI_API_KEY -- 'python agent.py'     # on laptop, the same
studio $ cns secret run --env GH_TOKEN=cns://home/GITHUB_PAT -- gh pr list    # under a variable name you choose
studio $ cns secret run --env-file .env.tpl -- ./server                       # names and references in a file you can commit
studio $ cns secret inject -i config.tpl -o config.json                       # a config file filled from a template
laptop $ cns secret import .env --only 'AWS_*'                                # one secret per variable of an env file
laptop $ cns secret list --older-than 90d                                     # the ones to rotate
laptop $ cns secret rm home:NPM_TOKEN --device ci
```

- **Naming one.** A secret is written `NAME`, or `MESH:NAME` to say which mesh; `MESH NAME` as two words means the same. `get` and `rm` look in every mesh this device is in, so the mesh is needed only when two hold the name, and the refusal then shows both ways to write it. `set` takes a bare `NAME` on a device that is in one mesh; in several it asks which, and never picks one.
- **Running a command with them.** `cns secret run -- COMMAND` runs the command on this device, as `cns run` does on another (words joined with spaces, run by Bash, or PowerShell on Windows), with every secret this device reads as an environment variable of its own name, and exits with the command's status. `--only NAMES` sets just those and `--exclude NAMES` all but those; names are separated by commas or the option is given again. One variable holds one value, so a name that two of the chosen meshes hold stops the command until `--only MESH:NAME` or `--exclude MESH:NAME` settles it. The variables go to that command alone: nothing is exported to your shell or written to disk. Two things to know. As the words are joined, the shell reads them again: a word with spaces or shell characters, such as a file name a script passes on, must be quoted for the shell, as over ssh. And every member of a mesh can set a secret of any name, so without `--only` a variable that tells programs what to run or where to connect (`PATH`, `BASH_ENV`, `LD_PRELOAD`, `NODE_OPTIONS`, `GIT_SSH_COMMAND`, `HTTPS_PROXY` and the like) stops the command when another device set it, until `--only` names it or `--exclude` leaves it out. That list cannot cover every program's variables: where a mesh has members you would not let run commands on this device, name what the command gets with `--only`. To stop a running command from another terminal, send `SIGTERM` (`kill PID`): at a terminal `cns` leaves Ctrl-C to the command, so it ignores a `SIGINT` sent to it alone. A signal reaches the shell that runs the command; programs a pipeline or script started may run on with their variables.
- **Giving them to a command on another device.** `cns run DEVICE --secret NAMES -- COMMAND` and `cns shell DEVICE --secret NAMES` (with `--name`, `-d` or neither) read the named secrets here and set them for the program that starts there. This device opens them, so the other device need not be in their mesh; the values cross the encrypted link beside the command and are never part of the command line, on either device. The program and whatever it starts can read them, as any environment variable, and so can the person who runs that device, so give a device only the secrets you would set for it. That holds for a secret set with `--device` too: the device it was set for can pass its copy on to any device it is paired with. A command that expands a variable into another program's arguments, as `curl -H "Authorization: Bearer $TOKEN"` does, puts the value in that program's command line, where `ps` on the device shows it; prefer programs that read the variable themselves. A session keeps the variables it started with, and `cns sessions` never shows them. The device needs cns 2.0.0 or later; an older one starts nothing and `cns` says so.

- **Who reads it.** Without `--device`, every member of the mesh, now and later, and its sandboxes (see [Meshes](#meshes)), which set none and cannot be named with `--device`. With `--device NAME`, only that member and the device that set it. On a device, `get` returns the secret set for it alone before the mesh's; `get --device NAME` returns the one set for that member, which only it and the device that set it can read.
- **Who changes it.** Only the device that set a secret changes or removes it; `set` on another member refuses the name and says where to run it.
- **Values.** `set` reads the value from a hidden prompt, or from stdin less one final line break, never from an argument, so it stays out of `ps` and shell history. `get` prints it on stdout, with a line break only at a terminal. Values hold up to 16 KiB; names are environment variable names. A value that becomes a variable must be text without a NUL byte; `run` and `--secret` refuse one that is not. A device keeps up to 64 secrets per mesh.
- **How it travels.** The value is encrypted once per version, and its key is sealed to the device key of each member that may read it. Each device keeps its copy in `secrets/` in the configuration directory as a private file that holds only ciphertext, so `get` works offline. Daemons pass secrets to each other over their encrypted links, beside the member list; the relay and the gateway see nothing they can open. A change reaches linked members within seconds, and others when they next link to any member. The setting device's daemon must run for its first copies to go out.
- **Leaving.** A member removed from the mesh, or that leaves it, deletes its copies and gets no new versions, but keeps what it read: after losing a device, change its secrets at their source and set them again. Once the admin removes a member, the others delete the secrets it set. [docs/adr/0007-mesh-secrets.md](docs/adr/0007-mesh-secrets.md) has the design.
- **Which to rotate.** `cns secret list --older-than 90d` lists only the secrets whose current version was set longer ago than that (`s`, `m`, `h` or `d`), in the table and in `--json`.

#### Naming the variable: `--env` and `--env-file`

`--env VAR=VALUE` sets the variable `VAR` to a literal, or to a mesh secret written as a reference, `cns://MESH/NAME`, under whatever name the program reads. `--env-file FILE` does the same for each line of a file, which holds names and references but no value, so it is safe to commit:

```console
$ cns secret run --env GH_TOKEN=cns://home/GITHUB_PAT -- gh pr list

$ cat .env.tpl
DATABASE_URL=cns://home/PROD_DB_URL
LOG_LEVEL=debug
$ cns secret run --env-file .env.tpl -- ./server
$ cns run studio --env-file .env.tpl --env LOG_LEVEL=info -- ./server
```

- **Exactly what is named.** With either option, the command gets the variables they name and no other secret, so `--only` and `--exclude` do not go with them; `cns secret run` refuses the combination and says which to use. The rest of your environment is passed on as always.
- **All or nothing.** Every reference is resolved before the command starts, file after file, then each `--env`. If one does not resolve (no such secret or mesh here, a secret two members set, or a value that is not text), nothing starts, the message names the reference and where it was given, such as `cns://home/PROD_DB_URL (.env.tpl, line 1) does not resolve: ...`, and `cns` exits with status 2. A value that starts with `cns://` is always a reference, so a mistyped one fails rather than passing as text.
- **The last binding wins.** A variable named twice takes its last value: a later line of a file, a later file, and `--env` over `--env-file`. A reference that is overridden is still resolved, so it must exist.
- **The file.** `NAME=VALUE` lines, `#` comments and blank lines, an optional `export ` before a name, and values bare, in single quotes or in double quotes, where `\n`, `\"` and `\\` are read; a quoted value may span lines. Nothing in it is expanded or run: `$(...)`, backticks and `${...}` are plain text. cns reads it with a parser of its own: common dotenv parsers run `$(...)` as they read, which a file someone else may have written must never do. A line it cannot read stops the run with the file and line number, never the line's text.
- **On another device.** `cns run DEVICE` and `cns shell DEVICE` take both options as they take `--secret`: this device resolves the references and sends the variables beside the command, never in it, and `--env` and `--env-file` come after `--secret`, so they win for a variable both name. As with `--secret`, they do not go with `--when-online`, `--at` or `--all`.
- **MCP.** `run_command` and `start_session` keep their `secrets` argument, names that the device running the program opens itself; references are for the command line.

#### Filling a file: `cns secret inject`

Programs that read credentials from a file get one written from a template, in which each `{{ cns://MESH/NAME }}` (spaces inside the braces are optional) becomes that secret's value:

```console
$ cat config.tpl
{"token": "{{ cns://home/API_TOKEN }}", "db": "{{ cns://home/PROD_DB_URL }}"}
$ cns secret inject -i config.tpl -o config.json
Wrote config.json (2 secrets, mode 0600).
$ cns secret inject -i config.tpl          # to stdout
```

- **Values as they are.** A value is put in place without quoting or escaping; the rest of the template is kept byte for byte, other `{{ ... }}` included.
- **Nothing on failure.** Every reference is resolved before anything is written. One that does not resolve writes nothing, names the reference, and exits with status 2.
- **Never half written.** With `-o FILE`, the result goes to a temporary file in `FILE`'s folder, created readable by you alone (mode 0600; on Windows, an ACL for your user, SYSTEM and Administrators) before anything is written to it, then flushed to the disk and renamed over `FILE` in one step. A temporary file left by a run that was killed, which holds the values, is removed by the next run.
- **Not overwriting your edits.** cns notes what it wrote at each `FILE` (its size, modification time and inode, taken from the temporary file just before the rename) in `inject/` in the configuration directory. An existing `FILE` is replaced only when the note matches it: a file inject did not write, or one that changed since, stops the run with the reason and nothing written. `--force` replaces it all the same. A run that was killed between the rename and the note leaves a file the next run does not know as its own; that run then needs `--force`. A write to `FILE` in the moment between cns's last look and its rename is replaced, and an edit that keeps a file's size within one tick of its clock is not seen.

#### Importing an env file: `cns secret import`

```console
$ cns secret import .env --only 'AWS_*'
Set AWS_ACCESS_KEY_ID
Set AWS_SECRET_ACCESS_KEY
Set AWS_REGION
Set 3 secrets on home, readable by every member of home, now and later. .env was not changed.
```

Each variable of the file becomes a secret of its name, set as `cns secret set` sets one: in the mesh `--mesh` names, or the only one this device is in, for every member or with `--device` for one, and readable on members once this device's daemon passes them on. The file is read by the same parser as `--env-file`, so nothing in it runs, and a variable given twice is set to its last value. `--only` and `--exclude` take names or patterns with `*` and `?`, separated by commas or given again. It prints names and a count, never a value, and does not change the file. A variable that `cns secret set` would refuse (a name that is not a secret's name, an empty value, a value over 16 KiB, or a name another member set) is named on stderr and left out, the others are set, and `cns` exits with status 1.

#### Sending a secret to a machine that is not paired

To give one secret, once, to a machine that will not join the mesh, such as a colleague's laptop or a fresh CI runner, without pasting it into a chat:

```console
laptop $ cns secret send NPM_TOKEN
Code: 42-orbit-canyon-velvet
On the other machine, run: cns secret receive 42-orbit-canyon-velvet
Waiting to hand over NPM_TOKEN (the code works once and expires in 10 minutes)...

other $ cns secret receive 42-orbit-canyon-velvet > token
Received NPM_TOKEN. The code no longer works.

laptop: Handed over NPM_TOKEN: the other machine has it. The code no longer works.
```

- **Who can take it.** The first machine that types the code, with cns installed: it needs no pairing, mesh or identity, and the first four letters of each word are enough. `send` reads the secret as `get` does: the one set for this device alone before the mesh's, and `MESH:NAME` when two meshes hold the name. `receive` writes the value to stdout as it is, with a line break only at a terminal, or with `-o FILE` to a new file only you can read (mode 0600; on Windows, an ACL for you, SYSTEM and Administrators). It never replaces a file, and a name that is taken stops it before the code is used.
- **Once.** The value leaves this device once, sealed for the machine that proved the code, and the code is spent as it leaves, not when the other machine has it: this device cannot tell a value that was lost from an acknowledgement that was, and spending it on arrival could deliver twice. If the connection is cut at that moment, the other machine has nothing; run `cns secret send` again. While one machine exchanges the code, another is told it is in use.
- **How it ends.** Three failed tries end the offer, whatever failed: a wrong code, a reply that cannot be read, or a machine that left in the middle of the exchange, which includes the code typed into another command such as `cns pair`. So do the expiry (`--expires MINUTES`, 10 by default, at most 60), Ctrl-C, and losing the relay. An offer that ended answers nothing. `send` says when the value left and whether the other machine said it arrived, when a try failed and how many are left, and why the offer ended. `send` exits 0 once the value left, 3 when the offer ended unused, 130 on Ctrl-C; `receive` exits 0 when the value arrived, 3 when the code was wrong, used, expired or ended, 1 when the relay cannot be reached or another machine is using the code right now.
- **What is kept.** Nothing, on either side. The sending device holds the value in memory while it waits and wipes it as the offer ends; the other machine saves nothing but the file `-o` names.
- **How it travels.** As a pairing code: a PAKE (CPace) through a room on the relay, under a use of its own, so a code from `cns pair`, `cns serve` or `cns mesh token --code` never fetches a secret, and the other way round. The relay sees neither the words nor the value. Anyone who can reach the relay can end an offer by spending its three tries, as rooms are numbered from 1 and a live code's room is easy to find: that stops the handover, and discloses nothing. [ADR 0030](docs/adr/0030-sending-a-secret-with-a-one-time-code.md) has the design.

#### Concealing values in output

A command that was given secrets can print one by accident: a verbose flag, a stack trace, `env`. cns replaces every secret's value it gave the command with `<concealed by cns>` in what the command prints, before you or an agent see it. Only secrets: a literal such as `--env LOG_LEVEL=debug` is shown as printed.

```console
$ cns secret run --only NPM_TOKEN -- npm publish --verbose
npm verb authorization: Bearer <concealed by cns>

$ cns run studio --env LOG_LEVEL=debug --env GH_TOKEN=cns://home/GITHUB_PAT -- 'echo $LOG_LEVEL $GH_TOKEN'
debug <concealed by cns>

$ cns secret run --no-mask --only NPM_TOKEN -- ./needs-a-terminal
```

- **Where.** `cns secret run`; `cns run DEVICE` with `--secret`, or references in `--env` and `--env-file`, on one device or several; and the MCP tool `run_command` with `secrets` or `env`, through `cns mcp` or the gateway.
- **Who conceals.** The device that opened a secret, as only it knows which values are secrets. For `cns secret run` and `cns run`, that is this device: it opens the secrets it sends, conceals them in what it shows, and shows the literals. A variable's last binding decides: `--env TOKEN=plain` after `--secret TOKEN` is a literal, and `--env TOKEN=cns://home/TOKEN` after a literal is a secret. For `run_command`'s `secrets`, the device that runs the command opens them and conceals them before the output leaves it, for `cns mcp` and the gateway alike, unless it runs a cns from before concealing; `cns mcp` conceals the `env` values it sends. A device conceals nothing a caller sent: a caller on a cns from before concealing sees its values as printed, as before.
- **What.** Each value, its URL-encoded form (as `encodeURIComponent` writes it) and its base64 forms, standard and URL-safe, padded and not, on stdout and stderr. Values that overlap or touch show as one mask. A value shorter than 4 bytes is not concealed, as it would match everywhere; `cns secret run` says so on stderr, by the secret's name.
- **However it is cut.** Output arrives in pieces, so text that could be the start of a value waits until the next output or the command's end shows what it is. Output with no value in it passes unchanged, byte for byte, at once; a prompt that ends in the first characters of a value shows without them until then.
- **A pipe, not the terminal.** To conceal, `cns secret run` gives the command pipes for its stdout and stderr; its stdin stays as it was, and its exit status and signals are as before. Programs then see no terminal and may print without colors or progress bars, and `cns secret run` ends once the command's output closes, so a program it leaves running in the background with that output keeps it waiting. `--no-mask` (`-m`) gives the command the terminal and conceals nothing.
- **Not concealed.** Live terminals: `cns shell`, sessions (`--name`, `-d`, `--screen`) and the MCP tools `start_session` and `read_screen`, as control codes can cut a value in ways a filter cannot follow. `cns secret get` prints the value, as asked.
- **It stops accidents.** A command that means to show a value can: reversed, in pieces with other text between them, or in an encoding cns does not list, such as the base64 of a value inside longer text. Give a command only the secrets it needs. [docs/adr/0027-concealing-secret-values.md](docs/adr/0027-concealing-secret-values.md) has the design and [specs/conceal.qnt](specs/conceal.qnt) the rules it keeps.

#### Locking a device's secrets

By default a device's copies are sealed to its device key, a file beside them: whoever copies the configuration directory can open them. `cns secret protect` gives the device a second key, for secrets only, kept under a passphrase, and seals every copy to it. From then on the device is locked or unlocked, and only its daemon opens a value, while unlocked.

```sh
studio $ cns secret protect                 # asks for a passphrase twice; unlocked for 8 hours after
Secrets on this device are now locked with a second key, 4f2a 91c0 77de. Unlocked until 18:42 (8h from now).
studio $ cns secret lock
studio $ cns secret get OPENAI_API_KEY
secrets are locked. Run: cns secret unlock
studio $ cns secret unlock --for 30m        # asks for the passphrase
studio $ cns secret status                  # not protected, locked, or unlocked until when
studio $ cns secret unprotect               # back to the device key alone; needs it unlocked
```

- **Unlocking.** `unlock` reads the passphrase from a hidden prompt, or the first line of stdin, opens the key and hands it to the daemon over its local control connection; the passphrase goes nowhere. The daemon holds the key for `--for` (default 8 hours, at most 7 days), then forgets it; `cns secret lock` and stopping the daemon forget it sooner, and unlocking again starts the time again. While locked, `get`, `run`, `inject`, `send`, `--secret`, `--env` references and the programs a paired device starts here with secrets all stop with `secrets are locked`, and `Run: cns secret unlock`; with no daemon running, with a message that says `cns up`. A run with `--env` references, and `inject`, ask again just before the command starts or the file is written, and stop if secrets were locked meanwhile. A device that is not protected works as before, with or without a daemon.
- **In the audit log.** Each read is on record as on any device (below): the command that asks writes the entry, with its own callers, before it asks the daemon, and a read the daemon refuses, as while locked, is `refused` with that reason.
- **While locked.** `set` still works: sealing needs only the key's public half. The daemon keeps receiving what other members send: a copy sealed to its identity key, it seals to the second key at once; one sealed to the second key waits, and is checked and kept at the next unlock (`cns secret status` shows how many wait). What it cannot pass on is what other members need from it: sending a copy to a member needs the key, so a locked device sends nothing that needs one, and sends it after the next unlock. A device that is the only one online with a secret holds it back from the others until it is unlocked.
- **A machine nobody types at.** `cns secret protect --key-env` prints the key once, with no passphrase, and keeps it nowhere on the device: start the daemon with it, `CNS_SECRETS_KEY=... cns up`, and it is unlocked while it runs; without it, locked. The daemon removes the variable from its environment as it starts, and no command, session or shell cns starts gets it, here or for a paired device, even when it is set where cns runs or a caller sends it. A restart the daemon does itself, the one of [Upgrading by itself](#upgrading-by-itself), `cns daemon restart` or one a paired device asks for, keeps it unlocked: the old daemon hands the key to the restart and locks, and the restart gives it to the new daemon alone, never to disk or a command line, in the new daemon's environment when it starts it itself, else over its control connection, as `cns secret unlock` does, for the rest of the unlock. A stop, a reboot or a start by its service is a start without the key: the daemon comes back locked and says so in its log and in `cns secret status`; unlock it with `CNS_SECRETS_KEY=... cns secret unlock`, or start it with the variable set. A restart from a cns before this one hands nothing on, so the first upgrade to it comes back locked. A passphrase device always restarts locked: its opened key is never handed on.
- **A forgotten passphrase.** `cns secret protect --reset` makes a new key and drops every copy sealed to the old one; the other members that read those secrets send them again. Before it asks for anything it names the secrets no other device can read, which are lost. It refuses while the device is unlocked: then the passphrase is not lost, and `unprotect` followed by `protect` keeps everything under a new one.
- **Which key other members seal to.** A protected device announces its second key's public half to the mesh, signed with its device key, and other members seal what they send it to that key, so a copy of its device key alone opens none of it. Which key that is, the mesh's admin decides: its daemon endorses the first key a device announces by itself, and members take the endorsement from the admin or from any member that has it, keeping the newest and never an older one. Any later change, the new key after `protect --reset` or none after `unprotect`, waits for a person: both commands end by saying to run `cns secret trust DEVICE` on the admin, which shows the key endorsed and the one announced, and asks. Compare the fingerprint with the one `cns secret status` shows on the device in your hands. Until then members seal to the key endorsed before, which the device can no longer open: what they set meanwhile reaches it once the admin trusts the new key.

  ```sh
  laptop $ cns secret protect --reset         # passphrase forgotten
  home: members seal what they send this device to the key 4f2a 91c0 77de, which it can no longer open, until a person runs on hub: cns secret trust laptop, and trusts 2144 23c2 9cda, the key this device has now. Run it there, and compare the fingerprints.
  hub $ cns secret trust laptop               # asks; without a terminal, --key '2144 23c2 9cda'
  laptop announced a new secrets key.
    was  4f2a 91c0 77de
    now  2144 23c2 9cda
  ```

  `cns mesh list` shows each member's endorsed key and the keys waiting for `cns secret trust`; `cns peers` shows the key this device seals each member's secrets to; `cns secret list` says which members seal to this device's key, and which do not yet. A member on a cns from before secrets keys were announced seals to the device key, as before: `protect` names such members, and the protected device seals what it gets from them to its second key as soon as it arrives. Sandboxes and the gateway are not part of this: a sandbox is sealed to as before, and the gateway gets no secrets.
- **Stopping halfway.** The wrapped key is written, and synced, before the first copy is sealed to it, and each copy is saved as it is sealed, so a `protect` or `unprotect` that stops halfway loses nothing: run it again to finish. Until then `cns secret status` says so.
- **Limits.** It protects against someone who gets a copy of the configuration directory, or the disk, while the device is locked: they need the passphrase, or the variable, as well. It does not protect against someone who runs programs as you while the device is unlocked: such a program can ask the daemon for a value as `cns secret get` does. Whoever has the device key can still pose as the device to other members, but what they send it is sealed to the endorsed key, which they do not have. They can announce a key of their own: the admin endorses it by itself only if it is the first the device announces, so a copy of the device key taken before `protect` lets them get in first; `cns secret trust` then shows a person both keys. A member that has not heard the endorsement yet, or runs an older cns, seals to the device key, which they can open. The passphrase is stretched with Argon2id, so a long one is the defence against guessing; it is not recoverable. The second key works the same on macOS, Linux and Windows, in no keychain. Protection is per device: each member decides for itself. Run the same cns on a protected device: an older one cannot read copies sealed to the second key and treats them as unknown, so an older daemon drops them; `protect` refuses while an older daemon runs. [docs/adr/0031-a-second-key-for-secrets.md](docs/adr/0031-a-second-key-for-secrets.md) has the design.

#### Reads in the audit log

Every read of a secret's value on this device goes in its audit log before the value is opened: `cns secret get`, `run`, `inject` and `send`, `--secret` for `cns run` and `cns shell` (read here, then sent), and the secrets a paired device's program gets here. `cns audit --secrets` shows them, newest first; `--json`, `--since` and `--follow` work as for the rest of `cns audit`.

```text
$ cns audit --secrets
TIME (UTC)           ACTION       RESULT    SECRET          ASKED BY
2026-12-06 19:05:40  secret.read  released  home:PROD_DB    cns secret get <- node <- claude <- zsh <- Terminal
2026-12-06 19:02:11  secret.read  released  home:NPM_TOKEN  cns secret run <- zsh <- Terminal
```

- **No entry, no value.** A read writes its entry first, and when the log cannot take it (a full disk, a log that is not a private file) the read fails, names the log, and opens nothing. Other entries never stop what a device does; these do.
- **What an entry holds.** The secret and its mesh, what read it (`purpose`: `get`, `run`, `remote-run`, `tool`, `inject`, `send` or `broker`), and `callers`: the process that read it, then the one that started it, and so on up, with names and pids. Never a value. The result is `released` or `refused` (a secret two members set, or one that does not open). A read whose second line the log could not take, or whose process died between the two, shows as `may have been released`: take it as read.
- **What the callers can tell.** The names are those the system gives, which any program chooses for itself: a script named `zsh` shows as `zsh`. Pids are reused once a process ends. A parent that exited is replaced by whatever adopted the process, such as `launchd`. cns finds them without running a shell: from `/proc` on Linux, where names stop at 15 characters, and from one run of `/bin/ps` elsewhere, which may take up to 2 seconds; Windows gives the parent's pid and no name (`unknown`). At most 16 are kept. For a paired device's program, the reader is the daemon: the device's own `run` entry beside it says which device and command.
- **What the log can tell.** It is a file of your user: cns only appends to it, but you, or a program running as you, can change it. Past 10 MB it moves to `audit.log.1`, replacing the one there, so the oldest reads are gone.
- **No core dumps.** `cns secret run`'s command, and the daemon with everything it runs, have a core size limit of 0 on macOS and Linux, so a crash leaves no core file with the values in it. Only the soft limit is lowered: a command can raise it again. On Linux a crash handler named in `core_pattern` gets the limit and decides; systemd-coredump keeps no core at 0.

### Brokering a key

`--secret` hands the value to the other device. When a program there, such as an agent on a sandbox, needs to call one API and should never hold the key, `--broker` gives it a placeholder and a local URL instead; this device adds the key to each request that keeps to the route and calls the API itself:

```console
laptop $ cns run sandbox --broker 'openai=https://api.openai.com/v1,bearer=cns://home/OPENAI_API_KEY,prefix=/chat,method=POST' -- 'python agent.py'

# what agent.py sees on sandbox
OPENAI_API_KEY=cns_ph_Xq3v...       # a placeholder for this run, never the key
OPENAI_BASE_URL=http://127.0.0.1:53817/openai
```

- **The route.** `NAME=https://HOST/BASE,bearer=cns://MESH/SECRET`, then any number of `prefix=/PATH` (default: everything below `BASE`) and `method=GET|POST` (default: GET, HEAD, POST, PUT, PATCH and DELETE). `NAME` is lower-case letters, digits and `_`; give `--broker` again for another route, up to 8. Only `https` URLs, or `http` to `127.0.0.1` and `[::1]` for tests. The program gets `SECRET` holding the placeholder and `NAME_BASE_URL` holding the listener's URL; most API clients read both, as the OpenAI SDK reads `OPENAI_API_KEY` and `OPENAI_BASE_URL`.
- **What passes.** A request with `Authorization: Bearer PLACEHOLDER`, a method the route allows, and a path under one of its prefixes, compared segment by segment (`prefix=/chat` allows `/chat/completions`, not `/chatty`). A path with `..`, `.`, `//`, an encoded `.`, `/` or `\`, or `;` is refused. Refusals are `403` (`404` for a route the run does not have), with `cns broker: refused: ...` and the reason, and nothing goes to the API.
- **What goes to the API.** This device builds the request: the route's host (whatever `Host` the program sent), the checked path and query, the body as it is, `Authorization: Bearer KEY`, `Accept-Encoding: identity`, and of the program's headers only ordinary ones such as `Content-Type`, `Accept`, `User-Agent`, `Idempotency-Key` and API versions (`OpenAI-Beta`, `anthropic-version`, `X-GitHub-Api-Version`). The key replaces the placeholder in `Authorization` alone: a placeholder in the body or the query stays one.
- **What comes back.** The API's status, headers and body, streamed as they come (server-sent events too), with the key masked wherever it appears, as in [Concealing values in output](#concealing-values-in-output), even cut across two pieces. A redirect is not followed and a compressed reply is refused: both reach the program as `502` with the reason.
- **Only the run's processes.** The listener lets in a connection only when the process that made it is the command or one it started; any other process on the device gets `403`, even with the placeholder. On macOS cns asks `ps` and `lsof`, on Linux `/proc`, once per connection. Windows and other systems are not supported: `cns run` refuses `--broker` there and starts nothing.
- **For as long as the run.** The listener closes when the command ends, the placeholder then does nothing, and `cns run` must keep running here, as this device answers every request. The keys are read here when a request passes, and never cross the link. `--broker` takes one device; it does not go with several, `--all`, `--when-online` or `--at`. The device needs cns 2.40.0 or later; an older one starts nothing and `cns` says so.
- **What it does not stop.** A process that can read the program's memory, as the same user with a debugger can, can use the placeholder as the program does. An API that echoes the key escaped (JSON `\/`, its own URL encoding) is not masked: keys of letters, digits, `-` and `_` are safe from that. A prefix that covers an endpoint handing out other credentials hands those out: keep prefixes narrow. Only bearer keys in `Authorization` are brokered; an API that takes its key in another header, such as `x-api-key`, needs `--secret`. [docs/adr/0032-brokering-a-key-to-another-device.md](docs/adr/0032-brokering-a-key-to-another-device.md) has the design and [specs/broker.qnt](specs/broker.qnt) the rules it keeps.

## Multiple peers

`cns attach` opens a console on the local daemon, which lists and selects the devices linked to it:

```text
:peers
:use p2
:info
```

The daemon remains available after a device disconnects. Each connection owns its shell API and commands; disconnecting one does not stop other connections. Peer IDs are never reused during a daemon's lifetime.

The daemon's log identifies each connection's device, hostname and network address, including its port. Short IDs such as `p1` are used for interactive selection.

The console automatically selects the initial sole peer. When several peers are present, use `:use ID` explicitly. An explicit selection remains until that peer disconnects; commands never silently switch to another peer. Each console keeps working-directory and timeout settings separately for each peer.

| Prompt command | Purpose |
| --- | --- |
| `:peers` | List connected peers and their IDs. |
| `:use ID` | Select the peer to execute commands on. |
| `:info` | Show the selected peer's platform, shell, hostname and process ID. |
| `:cwd [PATH]` | Show/set its working directory; use an absolute remote path without quotes. |
| `:timeout [MS]` | Show/set its deadline; `0` disables it (the default). |
| `:shell [COMMAND]` | Open an interactive terminal on it: its login shell, or `COMMAND`. Returns to the prompt when the program exits. |
| `:sessions` | List its named PTY sessions. |
| `:attach NAME` | Attach to one of them; Ctrl-] returns to the prompt and leaves it running. |
| `:help` | Show prompt help. |
| `:quit` | Exit this CLI; from `attach`, detach the console. |

## Command execution

Everything after the first `--` is the command, in the remote shell's syntax; options after it belong to the command. Several words are joined with spaces, as `ssh` does, so simple commands need no quotes. Your local shell still expands what is unquoted, such as `$HOME`, globs, `|`, `;` and `>`, before `cns` sees it: quote those to have the remote shell handle them. One quoted string reaches the remote shell unchanged. `shell` takes its command the same way.

```sh
cns run studio -- git status
cns run studio -- ls -la /tmp
cns run studio -- 'printf "hello\n"; exit 7'
cns run studio --cwd /tmp --timeout 10000 -- 'pwd; ls -la'
```

### Environment defaults

`CNS_CWD` sets the remote working directory for `run`, `shell` and `mcp` when `--cwd` is not given; by default commands start in the remote user's home. It is an absolute path on the **remote** machine, not the local one. `CNS_BIND` and `CNS_PORT` set the interface and port `cns up` listens on (default every interface, port 47381) when `--bind` and `--port` are not given. Precedence is **CLI flag > environment variable > built-in default**. `CNS_BIND` must be a numeric IPv4 or IPv6 address, and `CNS_PORT` must be an integer from 1 to 65535. Empty or invalid values are rejected unless overridden. In PowerShell, set variables with e.g. `$env:CNS_CWD = 'C:\src'`.

### Output and execution behavior

On a terminal, `cns` prints errors in red, warnings in yellow, results that succeeded in green, and the headers of help and tables in bold. A pipe or a file gets plain text, and so do `--json`, `--usage-spec` and the output of remote commands, which `cns` passes on unchanged. `NO_COLOR=1` turns color off; `FORCE_COLOR=1` turns it on even in a pipe, and `FORCE_COLOR=0` turns it off. Windows Terminal and the Windows 10 and 11 console show it as other terminals do.

`run` streams remote stdout and stderr to the corresponding local streams as they are produced, byte for byte, without prompts or added newlines, and propagates the exit status. The one change: a mesh secret's value given with `--secret`, or by a reference in `--env` or `--env-file`, shows as `<concealed by cns>` (see [Concealing values in output](#concealing-values-in-output)). A timeout exits with status 124. When the local reader goes away, as with `| head`, the remote command is killed and `run` exits with 141, as a local command ends on SIGPIPE.

Every command starts a fresh noninteractive shell. Shell variables and standalone `cd` commands do not persist; use `:cwd` or combine operations in one command. For interactive programs, editors and TUIs, use [`shell`](#interactive-terminals-pty).

Piped or redirected stdin is forwarded to the command, as `ssh` does, and the command sees its end when local input ends. A terminal's stdin is not forwarded, so a command run from an interactive shell still sees closed input. `-n`/`--no-stdin` closes it explicitly, for example inside a `while read` loop whose input belongs to the loop:

```sh
tar czf - src | cns run studio -- 'tar xzf - -C /srv/app'
cns run studio -- 'sha256sum' < build.tar.gz
cns run studio -- 'cat /var/log/app.log' | grep ERROR
```

A command that never reads its input still ends normally. With an open stdin that never ends, a command that waits for input waits too; pass `-n`. A peer running an older `cns` closes the command's input instead.

`run` keeps no output in memory, so it has no output limit. The interactive console's commands still buffer until completion, with a combined 1 MiB capture limit; excess output is drained and discarded, and truncation adds a diagnostic. Commands have no deadline by default; the maximum optional timeout is 2147483647 ms. Stopping a peer or disconnecting its session attempts to kill that session's process trees; deliberately detached processes can escape cleanup.

The daemon allows up to 32 connections and four concurrent commands per connection. Incomplete RPC handshakes expire after five seconds.

### Several devices at once

Name several paired devices, separated by commas, or give `--all` for every one, to run the same command on each at once. Agents do the same with the MCP tool `run_command` and its `peers` ([MCP server](#mcp-server)).

```sh
cns run studio,nas,pi -- 'uname -sr'
cns run --all --timeout 60000 -- 'cns --version'
cns run --all -- 'df -h /' | grep -v Filesystem
```

```
studio: Linux 6.8.0-49-generic
nas: Linux 6.1.0-28-amd64
cns: studio: exited 0
cns: nas: exited 0
cns: pi: unreachable: Timed out connecting to ws://192.168.1.30:47381. Run cns doctor pi to see why.
```

- **Output.** Each line starts with its device's name and goes to the stream it came from, stdout or stderr; the command's own bytes are left as they are. A last line without a newline is printed with one. The `DEVICE: ` in front is cns's own, with the name made printable; what follows it is the device's output as it is, which can still hold terminal escape sequences, as with one device. Lines from different devices interleave as they arrive, but a line is never split, except one that grows past 64 KiB without a newline, which is printed in parts.
- **How each ended.** Once every device is done, stderr gets one line per device, in the order named: `exited N`, `timed out` or `killed by SIGNAL`; `refused` with the reason and, for a missing grant, the `cns peer grant` to run there; `unreachable` with why and `cns doctor DEVICE` to look further; or `failed`, as when the link ended during the command.
- **Exit status.** 0 when the command exited 0 on every device, else 1. 141 when the local reader goes away, as with `| head`, and 130 or 143 when cns is interrupted or terminated; the command then ends on every device, and no summary is printed.
- **Which devices.** Each device's own grants apply, as for one device, and a device that refuses or cannot be reached holds up none of the others: up to 8 run at once, and a device that does not answer is given up on within the usual connect timeouts; give `--timeout` to a command that may hang. A name that is not a paired device, or one removed here with `cns peer remove`, stops the command before it runs anywhere. `--all` is every paired device, the members of a mesh this device is in among them, in name order, but for devices removed here and the cns gateway, which is never dialed. `--secret` goes only with named devices, so that its values reach the devices you name.
- **Input.** stdin is not forwarded: each device's command sees closed input, as with `-n`. To give each the same file, copy it to them first, as in `cns cp ./setup.sh studio,nas,pi:~/bin/` (see [Copying to several devices](#copying-to-several-devices)).

### Commands for a device that is offline

A device asleep on a network cns knows is woken by `cns run` itself, which then waits up to 30 seconds for it (see [Waking a sleeping device](#waking-a-sleeping-device)). A command for a device that sleeps longer or is away need not wait for you: `--when-online` hands it to this device's daemon (`cns up`), which runs it once its link to the device is up, and `--at TIME` not before then. `cns run` prints the command's ID on stdout and returns at once.

```sh
laptop $ cns run studio -n --when-online -- 'cd /srv/app && make test'
3f9a0c1d
laptop $ cns run nas -n --at 02:00 -- './backup.sh'          # tonight at 02:00, or once nas is online after that
laptop $ cns run nas -n --at 2026-12-24T18:30 -- 'uptime'
laptop $ cns queue
ID        STATUS   DEVICE  WHEN                   COMMAND
3f9a0c1d  exit 0   studio  ran 2026-11-28 14:02   cd /srv/app && make test
7b2e4410  waiting  nas     at 2026-11-29 02:00    ./backup.sh
laptop $ cns queue 3f9a0c1d                                  # how it went, with its output
laptop $ cns queue cancel 7b2e4410
laptop $ cns run studio,nas,pi -n --when-online -- 'sudo apt-get upgrade -y'
j5c81e07
cns: queued job j5c81e07, one command for each of 3 devices:
cns:   1a2b3c4d runs on studio now, over this device's link to it.
cns:   5e6f7a8b runs on nas once it is online.
cns:   9c0d1e2f runs on pi once it is online.
cns: cns queue j5c81e07 shows how each went; cns queue cancel j5c81e07 cancels those that have not ended.
laptop $ cns queue j5c81e07
j5c81e07: sudo apt-get upgrade -y
DEVICE  STATUS   ID        WHEN
nas     waiting  5e6f7a8b  when online
pi      exit 0   9c0d1e2f  ran 2026-11-28 14:31
studio  exit 0   1a2b3c4d  ran 2026-11-28 14:05
laptop $ cns queue cancel j5c81e07
nas: cancelled 5e6f7a8b; it did not run.
pi: 9c0d1e2f had ended already (exit 0), so it was left as it is.
studio: 1a2b3c4d had ended already (exit 0), so it was left as it is.
```

- **Who runs it.** This device's daemon, over its standing link to the device, with the same call `cns run` makes through a lent link: the device sees an ordinary command from this one, checks the grants it gives this device as they are then, and logs it in `cns audit`. Nothing is granted or kept on its behalf. The daemon runs a device's queued commands one at a time, in the order they were queued; `--cwd` and `--timeout` apply as for `cns run`.
- **Several devices: one job.** `cns run studio,nas,pi` or `cns run --all`, with `--when-online` or `--at`, queues the command once for each device, as one job, and prints the job's ID: `j` and 7 more characters, so it is never a command's ID. Each device's command is an ordinary queued command, with its own ID: it runs over that device's link, with what that device grants then, and ends on its own. It is all or nothing: when a device is not paired here, or the queue has no room for one command on each, nothing is queued and the error says why. In `cns queue` the `JOB` column says which commands are in a job; `cns queue JOB` prints one line per device with how each ended, and `cns queue ID` still shows one with its output. `cns queue cancel JOB` cancels each command of the job that has not ended, as `cns queue cancel ID` would, prints a line per device, and exits 1 when none was left to cancel. A daemon still running a cns from before jobs refuses them and says to run `cns daemon restart`.
- **When.** `--at` takes this device's local time as `HH:MM` (the next time the clock shows it: today, else tomorrow) or `YYYY-MM-DDTHH:MM` (a space will do for the `T`), each with `:SS` or without, or that date and time with `Z` or `+01:00` for another zone. Anything else, a time that has passed, and a local time the clocks skip or show twice when daylight saving time starts or ends are refused, with a form that works. Once the time has come, the command waits for the device if it is offline then. The daemon looks at the clock at least once a minute, so a sleep or a clock change delays a command by a minute at most.
- **Kept here.** The queue survives restarts of the daemon: each command is a file in `~/.cns/queue` (`CNS_CONFIG_DIR`), private like the other state, mode 0600 in a 0700 directory, or on Windows a directory whose ACL lets in only this user, SYSTEM and Administrators. At most 100 commands wait at once. `--secret` and piped input do not go with `--when-online` and `--at`, so that no secret value is written there; pass `-n` when stdin is a pipe or a file (a terminal or `/dev/null` is fine).
- **At most once.** A command is recorded as running before it is sent. If the link or this device's daemon stops while it runs, it is `interrupted`, also after a crash, and never run again: queue it again if it should run. So that the link does not end under it, the daemon waits until the link has been up 20 seconds, by which time any dial either daemon began before the link was made, which would replace it, has opened or given up. Through the relay it waits a minute, past the first try at a direct link from either side. That covers only the first try: a direct link that starts working later, as when a firewall opens, still replaces the relayed one, and a long command running then is `interrupted`; queue it again.
- **Only to the device it was queued for.** A command is bound to the device's identity. When the device is removed here (`cns peer remove`), or paired again as another identity under the same name, its waiting commands are cancelled, with a line in the daemon's log and the reason in `cns queue`.
- **What `cns queue` shows.** `STATUS` is `waiting`, `running`, `exit N`, `timed out`, `failed` (the device refused it, as when it does not grant `shell`, and the reason says what to run there), `interrupted` or `cancelled`. A device that is only busy, with every shell it gives this device in use, is asked again 15 seconds later; the command waits meanwhile. `cns queue ID` adds the times, how late an `--at` command ran when that was a minute or more, the reason, and the last 64 KiB of the command's stdout and stderr. Finished commands are kept for 7 days, the newest 100 at most. `cns queue cancel ID` cancels a waiting command, or ends a running one on its device. `cns queue --json` prints the commands as JSON, as they are kept, with `status` as the `STATUS` column words it; `cns queue ID --json` prints that one with `stdout`, `stderr`, and `stdoutCut` and `stderrCut`, true when only a stream's last 64 KiB were kept. Both need the daemon running: start it with `cns up`.

### Agent runs

`cns agent` hands a coding agent a prompt on a paired device and returns at once with an ID. The run is an ordinary queued command, so it starts once the device is online, runs at most once, and `cns queue` shows it.

```sh
laptop $ cns agent claude studio --cwd /srv/app -- 'Read the latest commit and summarise its tests.'
3f9a0c1d
laptop $ cns queue 3f9a0c1d                 # how it went; the agent's answer is its stdout
laptop $ cns queue 3f9a0c1d --json          # the same as JSON: status, exitCode, stdout, stderr
laptop $ cns agent codex studio,nas --cwd /srv/app --key nightly-2026-12-12 --at 02:00 -- 'List the failing tests.'
laptop $ git log -1 --format=%B | cns agent pi studio --env ANTHROPIC_API_KEY=cns://home/ANTHROPIC_API_KEY
laptop $ cns agent claude studio --cwd /srv/app --write -- 'Fix the failing test in src/parse.test.ts and run the suite.'
laptop $ cns queue cancel 3f9a0c1d
```

- **What runs.** `claude`, `codex` or `pi`, as the device's user, in `--cwd`, with the prompt on its stdin. The agent may read and search files and may not change them or run commands: Claude Code gets the Read, Glob and Grep tools, Codex its read-only sandbox, Pi its read and search tools, and none keeps a session. This limits the agent; it is not a sandbox, and the user's own agent settings and hooks on the device still apply. `--model NAME` picks the model by the agent's own name for it.
- **`--write`, for a run that should change things.** With it, this one run may also edit files in `--cwd` and run commands: Claude Code gets its Edit, Write and Bash tools, approved beforehand since nobody is there to ask; Codex runs in its `workspace-write` sandbox, which keeps writes to the folder; Pi gets its edit, write and bash tools. Still no MCP tools, extensions or saved session. It is asked for per run and never the default; the queued command holds `--write`, so `cns queue` and the device's `cns audit` show which runs had it. Nothing new is granted: the device already lets this one run commands under `shell`, and a command the agent runs can reach whatever the device's user can, so give `--write` runs a folder and a prompt you would trust a script with. A `--write` run that was `interrupted` may have left the folder half changed: look before queuing it again.
- **What the device needs.** The agent on its daemon's `PATH`, and this cns or a later one as `cns` there, since the queued command is `cns agent exec`, which holds the prompt as base64url so that Bash and PowerShell read it alike. The device checks the `shell` grant it gives this device when the run starts; nothing new is granted. Codex also wants the folder to be a Git checkout.
- **The prompt** is everything after `--`, or what is piped in without one. It is not secret: it is kept in this device's queue and shows, encoded, in the device's `cns audit`. With the rest of the command it must fit a queued command's 8192 characters, about 5,900 bytes of prompt; for more, put the detail in a file on the device and name the file.
- **Keys.** Without `--env` the agent uses the device's own sign-in. `--env VAR=cns://MESH/NAME` gives it a key from a mesh secret, which the device reads when the run starts and conceals in the output: `ANTHROPIC_API_KEY` for claude, `CODEX_API_KEY` for codex, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` for pi. Only the reference is queued. A literal value is refused, and a secret that does not resolve stops the run before the agent starts (exit 2).
- **The answer.** `cns queue ID` shows the status and the last 64 KiB of stdout, the answer, and of stderr. `exit 0` means the agent printed an answer; an agent that exits 0 with none counts as failed (`exit 1`), and `exit 127` means the agent is not on the daemon's `PATH`. Treat the answer as text from a program that read files you may not trust.
- **`--key NAME`, for scripts that may ask twice.** The same run under the same key queues nothing new and prints the first ID again, for as long as the queue keeps that run: finished ones are kept 7 days, the newest 100. Another run under the key is refused. Use a name that says what the run is for, such as a commit or an event's ID.
- **Nothing is retried.** A run that was `interrupted` may have done part of its work. Look at it with `cns queue ID`, then queue it again under a new key if it should run.

## Copying files

`cp` copies a file, or with `-r` a directory, between this device and a paired device, or between two paired devices, or from this device to several at once ([below](#copying-to-several-devices)). It uses the devices' `stat`, `readdir`, `mkdir`, `readFile`, `writeFileAt`, `hashFile` and `renameFile` methods, in parts of up to 1 MiB and 4 MiB, so files of any size work. A remote path is written `DEVICE:PATH` as with `scp`, where `DEVICE` is a paired device's name:

```sh
cns cp ./build.tar.gz studio:/tmp/          # into a remote directory, under the same name
cns cp studio:~/notes.txt .                 # into the local working directory
cns cp studio:logs/app.log ./app.log        # a relative remote path starts at the remote home
cns cp -r ./site studio:/srv/               # a directory and everything in it
cns cp -r studio:~/photos nas:~/backup/     # from one paired device to another
cns cp -r -T ./site studio:/srv/www         # into www itself, never www/site
```

A remote path that is relative or starts with `~/` is resolved against the remote user's home. A destination that is an existing directory, or ends with `/`, receives the source under its own name; otherwise the source is copied to that name, as `scp` does. A source that is a root, or a path ending in `/.`, has no name of its own, so its entries go into that directory, as `cp -r src/. dst/` does; a source path ending in `..`, a name that would be a path or a stream on the destination, such as a Linux file named `a\..\x.bat` or `a:b` copied to Windows, or a name a Windows destination cannot store as given (a device name such as `nul` or `aux.txt`, a name ending in a dot or a space, or one with a control character or `< > " | ? *`), is refused with the `cns cp` that copies it under a name of its own; so is such a name typed for the copy itself on a Windows destination, as in `cns cp notes.txt pc:C:\tmp\nul`. With `-T` (`--no-target-directory`), as in GNU `cp`, the destination is the copy itself and never a directory to copy into: `cns cp -r -T ./site studio:/srv/www` fills `www` whether or not it exists, so a copy under a new name can run again without landing in `www/site`, and a file is never copied over a directory. An existing destination keeps its permission bits; a new one gets the source's, less the umask. `cp` needs only the `files` grant on each paired device it uses. A peer running an older `cns` accepts files of up to 4 MiB.

Without `-r`, a directory is refused. With it, directories are created as needed and their files are copied a few at a time. A link to a file is copied as the file. Links to directories (which could loop), broken links, special files such as sockets, and names from a device's listing that are not one entry's name (such as one with a `/`) or no file system holds (longer than 1,024 characters, or not text), or that a Windows destination cannot store as given are skipped with a note on stderr, and `cp` then exits 1 after copying the rest. A directory of 10,000 entries or more is refused. Copying a file onto itself, or a directory into itself, is refused.

On a terminal, `cp` shows its progress on stderr, redrawn up to 4 times a second, and ends with `cns: copied 4.0 GiB in 3:38`. Piped or redirected, stderr gets none of it:

```
cns: 1.2 GiB of 4.0 GiB  30%  18.4 MiB/s  2:31 left
```

With `-r`, the line shows how much is copied and the rate, as the total is not known in advance.

**Dropped links.** `cp` uses the local daemon's link to each device when there is one, else a connection of its own. When a link drops, as with a sleep, a new network or a daemon restarting, `cp` says so and tries to reach the device again for up to 2 minutes, waiting half a second and then longer between tries. The 2 minutes run from the drop until bytes move again, so a link that keeps coming back only to drop gets no more; a device that no longer accepts this one stops it at once. Each file then continues from the last part the other side confirmed, once `cp` has checked that the source's size and modification time have not changed and that the destination still holds that part; otherwise the file starts over. A drop after a device put the whole copy in place, before it could say so, is not copied again: each end hashes its file, and a match ends it. `CNS_COPY_RETRY_MS` sets another limit. After that, `cp` exits 1 with `Run the same cns cp again: it continues from the partial copy.` Ctrl-C exits 130 and says the same, naming the partial copy it kept; so does any other failure that leaves one, such as a full disk.

**Partial files.** A file is copied to `.NAME.cns-part`, a hidden file beside NAME in the destination folder, on this device or on a paired device. Once whole it is synced to disk, checked to hold the size its source had, and renamed over NAME, so NAME is never half-written. Running the same `cns cp` again continues a `.NAME.cns-part` that an earlier copy left, but only if its bytes hash (SHA-256) as the start of the source does, each end hashed on the device that holds it with `hashFile`, so nothing is read across the link to check it; otherwise the file starts over, and when the hash itself fails, as one that takes longer than 10 minutes, `cp` says why. Only a missing or regular file is replaced this way: a directory there is refused before anything is copied, and a link, a pipe or a device is written in place, as before (`cns cp studio:x /dev/stdout` works). A file this user may not write, read-only or another user's, is refused as writing it in place would be: here before anything is copied, and on a device when the copy would be put in place, which keeps the whole partial copy for a later run. A program that is running may be replaced, as installers do. A partial file is never written through a link or another name, nor when it is another user's, even the folder owner's; then, and in a folder where no partial file can be made, as one this user may not write to that holds a file it may, `cp` says so and writes the file in place, and a later run does not continue it. One that `cp` creates is its own, whatever owner the file system reports, as FAT, exFAT, NTFS and sshfs mounts can, and on FAT and exFAT, which keep no permission bits, it keeps those it was made with. A directory copy skips names of the form `.*.cns-part`.

Two `cns cp` runs to the same destination at once are not supported: run one at a time. They share its partial copy, and the one that finishes second finds it gone and fails, saying so; the file the first put in place may hold zeros where the other started over, even from the same source, or parts of both when their sources differ.

A file `cp` replaces is a new file, as rsync makes by default: it keeps the old file's permission bits, but not its other hard links, its owner, its ACLs or its extended attributes. Each file is synced to disk before it is renamed, which takes a little time per file on a copy of many small ones. On Windows, and under WSL, whose Windows drives refuse renames as Windows does, a rename refused because another program, such as a virus scanner, holds the file is tried again for about a second and a half; a destination that a program keeps open, or that is read-only, cannot be replaced, and the copy then stays whole in `.NAME.cns-part` while the message says so and to run `cns cp` again once it can be.

A paired device on an older `cns`, without `hashFile` and `renameFile` (below), cannot continue a copy: `cp` says so once, writes the file in place there as `scp` does, and a copy to or from it that stops starts over when run again (`Run the same cns cp again to copy it again.`). From one, a copy here that stops leaves its `.NAME.cns-part`, which `cp` names, and the next run copies the file from the start over it. The design, and why the two calls were added, is in docs/adr/0013-resumable-copies.md.

Between two paired devices, `cns` connects to both and the data passes through this device, as `scp -3` does, so this device must be paired with both and the two need not be paired with each other. Within one device (`cns cp -r studio:a studio:b`), one connection serves both ends.

A local path with a colon before any slash would read as remote: write it as `./name:with:colons`. On Windows, a drive letter such as `C:\` is local.

### Copying to several devices

Name several paired devices before the colon, separated by commas, or give `--all` for every one and write the destination as `:PATH`, to copy the same file or folder from this device to each at once:

```sh
cns cp ./setup.sh studio,nas,pi:~/bin/
cns cp -r --all ./dotfiles :~/
```

```
cns: studio: copied 1 file, 2.1 KiB, to /home/me/bin/setup.sh
cns: nas: copied 1 file, 2.1 KiB, to /home/me/bin/setup.sh
cns: pi: unreachable: Timed out connecting to ws://192.168.1.30:47381. Run cns doctor pi to see why.
cns: copied to 2 of 3 devices; to try pi again: cns cp ./setup.sh pi:~/bin/
```

- **Each device.** Each gets the copy `cns cp` makes to one device, under the `files` grant it gives this one: the same rules for a destination that is a folder or ends with `/`, `-r` and `-T`, the same partial files, and the same tries to reach it again when its link drops. Up to 8 devices are copied to at once, as with `cns run --all`, and each copies fewer files at a time, so that all of them together copy as many at once as one device does. On a terminal, one progress line shows how much all of them have got, and the rate.
- **How each ended.** Once every device is done, stderr gets one line per device, in the order named: `copied` with how many files, how much and where; `refused` with the reason and, for a missing grant, the `cns peer grant` to run there; `unreachable` with why and `cns doctor DEVICE` to look further; or `failed`, as when a link did not come back in time, with `cns upgrade DEVICE` for a cns too old to copy to. A device that refuses or cannot be reached holds up none of the others. The last line says how many devices have the copy and gives the `cns cp` that copies to the rest. Copying to a device again continues from its partial copy, as for one device. An entry skipped on each device, such as a link to a directory, is said once, before those lines.
- **Exit status.** 0 when every device got all of it, else 1. Ctrl-C exits 130 and says which partial copies are kept.
- **Which devices.** As for `cns run`: a name that is not a paired device, or one removed here, stops the copy before it reaches any, and `--all` is every paired device but those removed here and the cns gateway, in name order. A device that does not answer is not woken. A source that is missing, or a folder without `-r`, is refused before any device is reached. In PowerShell, quote the devices and path, as in `'studio,nas:C:\bin\'`: a bare comma there makes a list.
- **From this device only.** A source on a paired device is refused: through this device, each copy would read it again. Copy it here first, then from here: `cns cp studio:~/bin/tool .`, then `cns cp ./tool nas,pi:~/bin/`.

### Opening a file

```sh
laptop $ cns open studio:~/report.pdf
Copied studio:/home/me/report.pdf to /tmp/cns-open-a1B2c3/report.pdf; the first cns open a day from now removes it.
```

`cns open DEVICE:PATH` copies one file with the code `cns cp` uses, so it needs the `files` grant on the device and nothing new there, into a new folder in this device's temporary directory (`$TMPDIR`, else `/tmp`) that only your user can open (`0700`); on Windows, into one in `%TEMP%`, in your profile, which only you, SYSTEM and Administrators can open. The copy is not executable, whatever the source's permissions. cns prints where it is, then opens it with the app this device opens such files with: `open` on macOS, `xdg-open` on Linux (or `gio open` without it), `wslview` in WSL, or else Windows PowerShell's `Invoke-Item` there on the Windows path `wslpath -w` gives, and `Invoke-Item` on Windows. Each `cns open` first removes the folders of copies it made more than a day before; one an app still holds open goes on a later run.

- **Types.** Only PDFs, images, audio, video and plain text open: `.pdf .txt .md .log .json .png .jpg .jpeg .gif .webp .bmp .tif .tiff .heic .heif .avif .mp3 .m4a .aac .wav .flac .ogg .opus .mp4 .m4v .mov .mkv .webm .avi`, in any case. Opening any other file can run it as a program, as a `.exe`, `.bat`, `.vbs` or `.lnk` does on Windows, a `.app`, `.command` or `.jar` on macOS, or a `.desktop` file on Linux, so it is refused before anything is copied, and the message gives the `cns cp` that copies it for you to open yourself.
- **Errors.** A missing file, a directory and a refused type say what to run instead; a device that does not grant `files` refuses, with exit status 4 and the `cns peer grant` to run there. When nothing here opens files, or the opener fails, the message gives the copy's path to open yourself. `cns open` returns when the opener does; `xdg-open` outside a desktop environment waits for the app, which runs in a process group of its own, so Ctrl-C leaves it open.

### Finding a file

```sh
laptop $ cns find report
MODIFIED (UTC)    SIZE  FILE
2026-11-27 14:03  4.2M  studio:/home/me/Documents/Report\ 2026.pdf
2026-11-15 10:00   18K  nas:/srv/share/q3-report.txt
cns: pi: unreachable: no answer within 10 seconds. Run cns doctor pi to see why.
laptop $ cns open studio:/home/me/Documents/Report\ 2026.pdf
```

`cns find PATTERN` searches the file names on every paired device that grants this one `files`, or on the devices named after it (`cns find '*.pdf' studio nas`), up to 8 at once, and lists each match as `DEVICE:PATH` with its size and when it was last modified, newest first, to give to `cns cp` or `cns open`. Each device searches its own files with the `glob` and `stat` calls of the `files` grant, as `cns cp` uses it, so nothing new is granted, and a device that grants `files` but not `shell` answers too. This device is not searched. Agents get the same search from the MCP tool `find_files` ([MCP server](#mcp-server)).

- **What matches.** PATTERN is a file's name, not a path: `*`, `?`, `[...]` and `{a,b}` work as in a glob, and letters match in either case, but inside `[...]`. An accented letter matches whether a name holds it as one character or as the letter and its accent, as a Mac may. A PATTERN without any of `* ? [ {` matches every name that holds it, as `locate` does, so `cns find report` finds `Q3-Report.pdf`. A `/` or `\` in it is refused: name the folder with `--in`, and so is a PATTERN over 255 characters, longer than a file's name can be.
- **Where.** The device's home, or the folder `--in PATH` names there (a relative path starts at the home, as in `--in Documents`), and every folder below it but hidden ones, such as `.git` and `.cache`, and `node_modules`. In a home, a Mac's `Library`, which holds other apps' containers, caches, mail and the folders cloud drives sync, and a Windows `AppData` are left out too. `--in` can name any of them, such as `--in Library/CloudStorage`. Only files are listed. Links are neither entered nor listed, so nothing outside the folder is reached through one.
- **Limits.** Each device has 10 seconds to answer (`--timeout MS` changes it). One that does not, cannot be reached or refuses gets a line on stderr with what to run, as with `cns run` on several devices: `cns doctor DEVICE`, the `cns peer grant` to run there, a folder that is there for `--in`, `cns upgrade DEVICE` for a cns too old to search, or a smaller folder with `--in`; a device paired here that does not grant `files` is named as not searched. A device stops searching when cns gives up on it and closes the link (through the daemon's link to a device that grants `files` but not `shell`, it searches on until it is done), and any search ends once it has looked at a million entries, which a whole disk might hold; that is said, with `--in` to search less. At most 200 files are taken from a device, the first it finds, and 1000 are listed, the newest; stderr says when there were more. A path over 4096 characters is skipped, and counted on stderr. Checking the names found against PATTERN takes at most a set number of steps in all, well under a second; a PATTERN with many `*` inside `{...}` can take them before every name is checked, and stderr says so.
- **Output.** Paths are the device's own, with each character shown as itself (control and format characters as `?`), and quoted for this device's shell, bash or PowerShell on Windows, only where a character needs it, so a line's `DEVICE:PATH` can be pasted after `cns cp` or `cns open`. `--json` prints one `{ device, path, size, mtime }` object per line, escaped as `cns audit --json` escapes them. The exit status is 0 when every device searched answered, found or not, else 1.

### Getting a file by its name

```sh
laptop $ cns cp --find 'Report 2026' .
cns: copying 'studio:/home/me/Documents/Report 2026.pdf'
laptop $ cns open --find q3-report
cns: opening nas:/srv/share/q3-report.txt
Copied nas:/srv/share/q3-report.txt to /tmp/cns-open-a1B2c3/q3-report.txt; the first cns open a day from now removes it.
```

`cns cp --find NAME DEST` and `cns open --find NAME` run the search `cns find NAME` runs, on every paired device that grants this one `files`, with its rules, limits and 10 seconds a device, and then copy here, or open, the one file it finds, exactly as `cns cp DEVICE:PATH DEST` and `cns open DEVICE:PATH` do; stderr first says which. Nothing new is granted or called on any device: the search's `glob` and `stat`, then the copy. To narrow the search to some devices or a folder, run `cns find NAME DEVICE` or `cns find NAME --in FOLDER`, then `cns cp` the `DEVICE:PATH` it lists.

- **Several files.** NAME matches any name that holds it, so several often do. cns never guesses: it lists them on stderr, numbered, as `cns find` does. At a terminal (stdin and stderr both) it asks `Which one? 1-N, or Enter to cancel:`; an empty answer, or anything but a listed number, copies or opens nothing and exits 1, and Ctrl-C exits 130. Otherwise it uses none, prints the command for each, as typed with `DEVICE:PATH` in place of `--find NAME` and quoted to paste into this shell, and exits 1:

  ```sh
  laptop $ cns cp --find report ~/in/ < /dev/null
  cns: 2 files are named like report:
     MODIFIED (UTC)    SIZE  FILE
  1  2026-11-27 14:03  4.2M  studio:/home/me/Documents/Report\ 2026.pdf
  2  2026-11-15 10:00   18K  nas:/srv/share/q3-report.txt
  cns: Nothing was copied. Run the one you mean:
    cns cp 'studio:/home/me/Documents/Report 2026.pdf' /home/me/in/
    cns cp nas:/srv/share/q3-report.txt /home/me/in/
  ```

  `--newest` (`-N`) uses the newest without asking, and says so, unless the two newest have the same time: then it lists them as above.
- **Devices not searched.** When nothing is found, stderr names each device that refused, could not be reached, did not answer in time or was cut short, and each that does not grant `files`, with what to run, as `cns find` does, and the exit status is 1. When a file is found but a device did not answer, or was cut short, the file is still copied or opened, since it is only read to this device, and stderr says which devices were not fully searched; devices that do not grant `files` are not named then.
- **Opening.** `cns open --find` leaves out the files `cns open` would refuse as a type that may run as a program, before choosing, and says how many with a few of their names, so a `report.exe` beside `report.pdf` opens the PDF. When only such files match, it says so and gives the `cns cp --find NAME .` that copies one here.
- **Here only.** `cns cp --find` copies to this device: a destination on a paired device, on several or `--all` is refused, with the commands that copy the file there instead.
- **Names.** Into a folder, the copy takes the file's own name, which must be one file's name here: a name the device allows that this device would read as a path or a stream, such as a Linux file named `a\..\x.bat` or `a:b` copied to Windows, or a name Windows cannot store as given there, such as `nul` or `aux.txt` or one ending in a dot or a space, is refused, as with any `cns cp`, with the `cns cp` that gives the copy a name of its own.

## A folder as a drive

`cns mount` serves a folder on a paired device as a WebDAV drive on 127.0.0.1 here, which Finder, Explorer and Linux file managers mount without drivers, so you edit studio's files in your own editor without copying them back and forth:

```
laptop$ cns mount studio:~/projects
Drive:    http://127.0.0.1:4918/  (user: cns, password: Qm3v_8XkTz0rPLa7hWc2dA)
macOS:    Finder > Go > Connect to Server, then the drive's URL
Windows:  net use * http://127.0.0.1:4918/ /user:cns *
Linux:    dav://127.0.0.1:4918/ in GNOME Files, webdav://127.0.0.1:4918/ in Dolphin
cns: serving studio:/home/me/projects via the relay (Ctrl-C stops; eject the drive first)
```

PATH is read as by `cp`: a relative or `~/` path starts at the device's home. It must be a folder there, and may be a link to one. `--local` picks another port than 4918. `cns mount --all` serves every device in one drive ([below](#every-device-in-one-drive)).

- **Grants.** Each request is the files calls `cp` makes (`stat`, `readdir`, `readFile`, `writeFileAt`, `renameFile`, `mkdir`, `setModified`), and `moveFile` for a rename, checked on the device under its `files` grant as any copy is: no other grant is asked for or given. It goes over the daemon's link to the device, or a connection of its own.
- **The password.** Every request, OPTIONS too, needs it: 128 random bits, new for each mount, kept only in memory and printed once; any user name goes with it. It is asked for by Digest, so it never crosses the connection, and Basic is taken too. It listens on 127.0.0.1 only, and a request whose `Host` is not `127.0.0.1:PORT` or `localhost:PORT`, or that has an `Origin`, is refused, so a web page cannot reach it. Another user here who learns the password reaches the folder as this device's `files` grant does, until the mount ends.
- **What works.** Listing (a folder at a time), reading with ranges, saving, new folders, and renaming or moving a file or an empty folder, which also covers saves that write a temporary file and rename it over the old one (Office, JetBrains, TextEdit) and Finder's and Explorer's New Folder. Locks are granted, as Finder and Office ask for them, but enforce nothing on the device.
- **What it refuses**, saying on stderr the line that does it with `cns run` and the `shell` grant: moving or renaming a folder that holds anything (`mv`), and every delete (`rm`; on a Windows device the PowerShell that does it). The line is ready to paste into this device's shell, bash or PowerShell on Windows: the device's command is one quoted word, as `cns run` hands it to the device's shell, and each path in it is quoted for that shell, so `cns run studio -- 'rm -r -- '\''/home/me/My Folder'\'''` deletes that folder and nothing else, whatever its name holds. A name that cannot be written on a command line as it is gets no line: do it on the device. Deletes wait on how a paired device's files are removed: the `removeFile` call that ADR 0017, on syncing folders, has yet to decide. A device on an older `cns`, without `moveFile`, refuses renames with `cns upgrade studio`.
- **Links.** Links, pipes and devices on the device are left out of listings and refused wherever a path ends at or goes through one, so the drive never leads out of the folder.
- **Reads** are of the file as it is when asked for, never as a listing kept it, and a read that finds the file changed under it, to another size or time, is cut off, so the client sees a failed read rather than a mix of two versions.
- **Saves.** A save streams into `.NAME.cns-part` beside NAME and replaces NAME whole, keeping its permission bits, as `cp` does: nobody reads half a save. Of two saves to one file, by two editors or two devices, the last wins whole; a client that sends `If-Match` or `If-Unmodified-Since` gets 412 when the file changed. A device without `renameFile`, or a folder where no partial copy can be made, gets the file written in place, and stderr says so.
- **macOS.** Finder's `._NAME` and `.DS_Store` files live in the mount's memory (16 MiB in all), never on the device, and go when the mount ends. Only Finder's requests, by its `User-Agent`, get that: any other client reads and writes the device's own files of those names, which Finder does not see. Finder deletes on a network drive at once, without the Trash, and reads files for icon previews (View Options turns them off).
- **Windows.** Explorer's WebDAV client, the WebClient service, no longer starts by default: run `net start webclient` as administrator if `net use` says the folder is not valid. It refuses files over 50,000,000 bytes and listings over 1,000,000 bytes (about 2,500 entries) until an administrator raises `FileSizeLimitInBytes` (4294967295 at most) and `FileAttributesLimitInBytes` under `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters` and restarts it; the mount says so once when it hits either.
- **Linux, WSL, NixOS.** GNOME Files and other GVFS file managers, or `gio mount dav://127.0.0.1:4918/` (NixOS needs `services.gvfs.enable`); Dolphin with `webdav://`; davfs2 as root. Under WSL, WSLg's file managers mount it as on Linux, and Explorer reaches it through WSL's localhost forwarding.
- **When the link drops**, the mount reconnects as `cns forward` does and says so. A request waits up to 10 seconds for the link, then gets 503 with `Retry-After: 5`; a read is tried again on the new link, a save never is, and the editor saves again.
- **Exit status.** 1 when the first attempt fails, such as a folder that is not there or `Port 4918 is in use on this device. Pick another: cns mount studio:~/projects --local 14918`; 3 when the device no longer accepts this one, or was removed here; 4 when it no longer lets this one use its files (`cns: studio no longer lets this device use its files. To allow it, run on studio: cns peer grant laptop files`); 130, 143 or 129 on a signal. Eject the drive before Ctrl-C.
- **Audit.** The device records the files calls as `cp`'s: `file.read` per file, `file.write` of the partial copy and `file.rename` per save, `file.mkdir`, and `file.move` with both names. Listing records nothing.

A folder listing is a `stat` per entry, about 8 seconds for 10,000 entries at 50 ms, and shows at most 10,000. Permission bits are neither shown nor changed. A file that grows while it is read, such as a log being written, cannot be read through the mount, as each read finds it changed: copy it with `cns cp`. The lines printed for what the drive refuses are quoted for the shell that `SHELL` or `MSYSTEM` names here, or PowerShell on Windows when neither does (Git Bash, MSYS2 and Cygwin get bash's), so another shell started inside that one may need the line quoted its own way: fish reads `\'` and `\\` inside single quotes, so where `SHELL` names fish, a line with a backslash is not printed. [docs/adr/0018-mount.md](docs/adr/0018-mount.md) has the design.

### Every device in one drive

`cns mount --all` serves one drive with a folder for each paired device that lets this one use its files, named as the device is here. Each folder is that device's home:

```
laptop$ cns mount --all
Drive:    http://127.0.0.1:4918/  (user: cns, password: Qm3v_8XkTz0rPLa7hWc2dA)
macOS:    Finder > Go > Connect to Server, then the drive's URL
Windows:  net use * http://127.0.0.1:4918/ /user:cns *
Linux:    dav://127.0.0.1:4918/ in GNOME Files, webdav://127.0.0.1:4918/ in Dolphin
cns: serving a folder for each paired device that lets this one use its files, once it is reached (Ctrl-C stops; eject the drive first)
cns: serving studio:/home/me as /studio/ via a direct link
cns: serving nas:/srv/me as /nas/ via the relay
cns: pi's folder is left out until it can be reached (Cannot connect to pi: Timed out connecting to ws://192.168.1.30:47381); cns doctor pi says why.
```

To serve only some devices, name them, separated by spaces or, as `cns run` takes them, by commas: `cns mount studio nas`. A `DEVICE:PATH` serves that folder as the device's: `cns mount studio:~/projects nas`, or `cns mount --all studio:~/projects`. Give each `DEVICE:PATH` a word of its own, as a path may hold commas. One `DEVICE:PATH` alone is the drive above, the folder itself, with no folder per device.

- **Each device's folder** is what `cns mount DEVICE:PATH` serves, over that device's own link and its `files` grant, with the same checks and refusals, and a device on an older `cns` with the same limits. No device is asked for anything new. The password reaches every folder on the drive.
- **A device that is not there.** A device that cannot be reached, refuses this one or does not grant `files` is left out of the top level. stderr says so once, with what to run, and the device is asked again, every 15 seconds at most; its folder appears once it answers. A request inside its folder gets 503 while the device cannot be reached, after up to 10 seconds when its link was just lost, and 403 with the reason while it refuses. Each device's folder is served 8 requests at a time apart from the others, so a slow device holds up only its own folder. With `--all`, a device whose record here says it does not grant `files` is not asked: name it to ask it anyway.
- **Devices that come and go.** With `--all`, a device paired later, or that starts granting `files`, appears without restarting the mount, and a device removed here (`cns peer remove`) disappears. A named device that is removed here disappears too. One saved here again as it was, as by pairing it again, comes back.
- **The top level** is read-only: nothing is saved or made there, and no device's folder is renamed or deleted (403).
- **Between two devices**, a move is refused with 502, as WebDAV answers a move to another server, so a file is never half moved. Copy it instead (Option-drag in Finder, Ctrl-drag in Explorer): the drive reads it from one device and saves it whole on the other. Then delete it on the first device: the refusal, also on stderr, has the `cns run` line that does, as a refused delete does.
- **Exit status.** 1 when it cannot start: a name that is not a paired device, no device that grants `files`, or a port in use. Otherwise it ends only on a signal: 130, 143 or 129. A device that refuses or goes away is left out, and the mount goes on.

## Forwarding ports

`cns forward` reaches a service that listens only on localhost on a paired device, such as a database, a dev server or a web UI, without an SSH tunnel and without exposing its port:

```sh
cns forward studio 5432                  # 127.0.0.1:5432 here is localhost:5432 on studio
cns forward studio 3000 --local 13000    # another port here
psql -h 127.0.0.1 -p 5432                # in another terminal
```

It listens on 127.0.0.1 here only, and carries each TCP connection to localhost:PORT on the device, which tries 127.0.0.1 and then ::1, as Node dev servers often listen on ::1 only. It never reaches another machine from there, as it takes no host. As with `ssh -L`, any program on this device can use the forwarded port. Connections cross the link cns holds to the device: the daemon's when it has one, else its own, direct or through the relay, as the first line says. Nothing new is dialed or exposed.

- **Grants.** `shell`, which reaches every port anyway, or the port's word, such as `port:5432`, given on the device that has the port: `cns peer grant laptop port:5432`, or `port:5432,port:8080` for several. A port word is never part of `all`, and lives only in a direct pairing: it is never sent while pairing, in a bot token or by `cns gateway pair`, and no mesh takes one (`cns mesh allow`, `--allow`, `--limit`), as a cns from before `cns forward` would refuse the whole proposal, list or mesh. A mesh's members forward with `shell`. `cns peer revoke laptop port:5432` takes one away, and a bare `cns peer revoke laptop` takes them all. `cns peers` shows them as `ports 5432, 8080`. A record that holds one needs a cns that knows port words, so an older cns leaves that device out and says to update.
- **Limits.** At most 32 connections at once per forward: one more is closed and reported. A device holds at most 8 forwards at once on another. A connection that the device cannot open within 10 seconds is closed. There is no idle timeout, and no limit on bytes: each connection has at most 256 KiB, and each forward 512 KiB, on the link at a time, and while that is full cns stops reading, so TCP slows the programs at both ends and the link stays quick for terminals and commands.
- **When the link drops**, its connections close and the listener stays. It reconnects as `cns shell` does, and a new connection waits up to 10 seconds for it. A half-closed connection works as over TCP.
- **Exit status.** 1 when the first attempt fails, with what to fix, such as `Port 5432 is in use on this device. Pick another: cns forward studio 5432 --local 15432`; 4 when the device does not, or no longer, lets this one reach the port; 3 when it no longer accepts this device, or the device was unpaired here; 130 after Ctrl-C. A device that runs a cns from before `cns forward` is named with `cns upgrade DEVICE`.
- **Audit.** The device records one `port.forward` entry per forward, as it starts and as it ends, with its connections and bytes each way, and none per connection.

[docs/adr/0011-port-forwarding.md](docs/adr/0011-port-forwarding.md) has the design.

### Keeping a forward

A forward you want every day can stay up without a terminal: `--keep` hands it to this device's daemon (`cns up`, or `cns up --install` to start it at login), which keeps it across link losses and its own restarts, and after a reboot once the daemon starts again, until you stop it:

```sh
cns forward studio 5432 --keep                 # returns at once; 127.0.0.1:5432 stays forwarded
cns forward studio 3000 --local 13000 --keep
cns forward --list                             # each kept forward, and what it does now
cns forward --stop studio 5432                 # end one
```

- **The same forward.** The daemon runs `cns forward`'s own loop, listening on 127.0.0.1 only, over its standing link to the device, directly or through the relay. The device checks the same grant, `shell` or `port:5432`, for the forward and for each connection, and the same limits apply: 32 connections at once, and it counts as one of the 8 forwards a device holds on another. Nothing new crosses between the devices.
- **It never wakes the device**, unlike a plain `cns forward`: a device asleep or offline is reached once it is back and its daemon links to this one's.
- **`--list`** shows each one as `listening, via a direct link` (or `the relay`), `waiting for the link to studio`, or `error:` and why, with what to run, as `--json` does too. A port in use here, as when another program took it while the daemon was stopped, is retried, at most 15 seconds apart, and never stops the daemon. When the device refuses the forward, as after `cns peer revoke laptop port:5432` there, the daemon asks again only when a program connects, and no sooner than half a second after the refusal, a pause that doubles with each refusal in a row up to 15 seconds, so that a refusal fills neither device's logs while nothing uses the port. A connection the device refuses closes, and the next one is asked for as it comes.
- **`--keep` itself** listens at once, and refuses a port in use here, a port here that another kept forward has, and a second one to the same port on the device, each with the command to run. When the daemon is linked to the device, it waits for its answer: a refusal is said, with the `cns peer grant` to run there, exits 4, and nothing is kept; it exits 3 when the device no longer accepts this one, or was removed here meanwhile, and 1 for anything else it did not keep. Run again, it says the forward is kept already.
- **Saved** in a private file beside the daemon's state, `~/.cns/daemon-forwards.json` (mode 0600; on Windows, with the ACL of its folder, as the daemon's state), written whole or not at all. It holds each device's name and public key, and the ports: nothing secret.
- **A device removed here** (`cns peer remove`), or paired again as another device, stops its forwards, which are no longer kept; the daemon's log says so, with what to run. The daemon's log also says when each forward links, loses its link, or is refused.

The design is [docs/adr/0020-kept-forwards.md](docs/adr/0020-kept-forwards.md).

## A device's local networks

`cns proxy` reaches hosts on a paired device's home network while you are away, such as a NAS page, a router or a printer, with a SOCKS5 proxy here whose connections leave from that device:

```sh
cns proxy studio                         # SOCKS5 on 127.0.0.1:1080, to studio's local networks
curl -x socks5h://127.0.0.1:1080 http://nas.local:5000/
ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p' admin@nas.local    # BSD nc, as on macOS
```

The first line names the networks the device counts (the first 64, and how many more) and the path the link takes: `cns: SOCKS5 proxy on 127.0.0.1:1080 to studio's local networks (192.168.1.0/24, fd3c:9a1::/64), via the relay (Ctrl-C stops)`. In Firefox, best in a profile kept for home pages (about:profiles): Settings > General > Network Settings > Settings... > Manual proxy configuration, SOCKS Host `127.0.0.1`, Port `1080`, SOCKS v5, tick "Proxy DNS when using SOCKS v5", and leave HTTP Proxy empty. It listens on 127.0.0.1 only, with no authentication, as browsers take no SOCKS password, so any program on this device can use it, as with `ssh -D`. It speaks CONNECT only: no UDP, no BIND.

- **Where it goes.** Only to hosts on the device's private local networks: those of its cards that have a MAC address (not a VPN's tunnel, Tailscale or WireGuard), in 10/8, 172.16/12 or 192.168/16, or fc00::/7 with a prefix of /48 or longer. Never a public address, CGNAT, link-local or multicast, and never the device itself (its loopback and its own addresses) outside what `cns forward` could reach: every port with `shell`, port N with `port:N`. Docker's and VMs' bridges count, so do Hyper-V's and VirtualBox's networks on Windows, and ZeroTier's and other overlays whose TAP adapter has a MAC address. WSL with its default NAT networking reaches only the Windows host, but every port of it at the gateway address with `proxy` alone, as far as the Windows firewall lets it; to reach the home network, run cns on Windows or set `networkingMode=mirrored`. A connection whose route leaves from another card, as a VPN's route over the home prefix does, is refused. On macOS 15 and later, allow what runs cns in System Settings > Privacy & Security > Local Network.
- **Names** resolve on the device, with its hosts file, the home router's names and mDNS `.local`, so set the client to send them (`socks5h`, or Firefox's "Proxy DNS"). Every address a name resolves to is checked, and the device dials the checked address, so a name that resolves only to public addresses or to the device itself is refused, and one that resolves to public and private addresses dials a private one. A name is at most 253 letters, digits, `-`, `_` and dots.
- **Grants.** `proxy`, given on the device that has the network: `cns peer grant laptop proxy`; `shell` allows it too, as it reaches more. Like a port word, `proxy` is never part of `all` and lives only in a direct pairing: never sent while pairing, in a bot token or by `cns gateway pair`, and no mesh takes it. A mesh's members use `cns proxy` with `shell`. `cns peer revoke laptop proxy` takes it away, which ends the proxy with 4 and closes its connections. A record that holds it needs a cns that knows it, so an older cns leaves that device out and says to update.
- **Limits** are a forward's: 32 connections at once, counting those resolving or dialing, one more is closed unanswered, with a line on stderr; 32 names resolving at once, a lookup that took too long keeping its place until it ends, one more gets reply 1; the proxy counts as one of the 8 forwards a device holds on another; resolving and connecting take 10 seconds at most, and the SOCKS request must come within 10 seconds. A refused destination gets reply 2 and one line on stderr, such as `cns: studio refused www.example.com:443: it resolves to 93.184.215.14, on none of the local networks there.`; an unreachable or unresolved one 4, a refused connection 5.
- **Links, reconnects and exit status** are as for `cns forward`: 4 when the device does not, or no longer, lets this one use its networks, with the command to run there; 3 when it no longer accepts this device; 130 after Ctrl-C. A device from before `cns proxy` is named with `cns upgrade DEVICE`.
- **Audit.** The device records one `net.proxy` entry per session, as it starts and as it ends, with its connections, bytes each way, refusals and the first 16 distinct destinations it reached; none per connection. `cns audit` there shows `laptop  net.proxy  ok  local networks: 57 connections, 3 refused`.

A device that holds `proxy` on studio, a stolen laptop too, reaches every TCP port of every host on studio's networks, behind whatever login they ask, until `cns peer remove laptop --everywhere` runs from a device that has `shell` on studio, or `cns peer remove laptop` runs on studio. [docs/adr/0015-socks-proxy.md](docs/adr/0015-socks-proxy.md) has the design.

## Skills

`cns skills` treats the agent skills of this device and of every paired device as one set. Each device keeps its own in `~/.agents/skills` (`%USERPROFILE%\.agents\skills` on Windows, the Linux home in WSL): a skill is a directory there that holds a `SKILL.md`, and its name is the directory's.

```sh
cns skills list                       # every skill once, with its device and description
cns skills load pdf                   # print the newest pdf skill's SKILL.md
cns skills load studio:pdf            # studio's own copy
cns skills ls pdf                     # its files
cns skills cat pdf scripts/fill.py    # one of them
cns skills rg -i 'invoice' pdf        # lines that match, as NAME/FILE:LINE:TEXT
cns skills sync pdf                   # copy it into this device's ~/.agents/skills
cns skills sync --to studio: pdf      # or into studio's (needs the files grant there)
```

- **Which copy.** Where several devices hold a skill of the same name, the one modified last wins: the copy whose newest file has the latest modification time, compared in UTC to the second. A tie goes to this device, then to the paired device whose name sorts first. `NAME` is that copy; `DEVICE:NAME` is a paired device's own. `cns skills list` shows the others under `ALSO ON`; `--json` prints `{ skills: [{ name, device, modified, description, copies: [{ device, modified }] }], devices: [{ device, state, reason }] }`, where `device` is null for this device. The description is the one in `SKILL.md`'s YAML front matter.
- **Reaching devices.** Each paired device is asked at once, through the local daemon's link when it has one, as `cns sessions` does. A device is asked when it grants this one `skills` or `files`. One that grants neither is named on stderr; so is one that refuses or does not answer within 10 seconds, and `list` then exits 1. On a device, `cns peer grant laptop skills` lets laptop read its skills. A device that runs a cns from before 2.2.0 is named with what to install.
- **What a skill is made of.** Its regular files, and links to files inside the skill, at most 1,000. Hidden files and directories, such as `.git`, `.env` or `.python-version`, are not part of a skill: they are not listed, read or copied, so a key kept beside a skill stays on its device. A link that leads out of the skill, or to a directory, is not followed; a skill directory may itself be a link, as skill installers make. `load` prints `SKILL.md` on stdout and names the skill's other files on stderr. `rg` takes a JavaScript regular expression (`-i` ignores case), searches text files of up to 1 MiB, and exits 1 when nothing matches.
- **Sync.** `cns skills sync NAME...` copies each skill to `PATH/NAME`, where `PATH` is this device's `~/.agents/skills` unless `--to [DEVICE:]PATH` says otherwise; `--to DEVICE:` alone is that device's `~/.agents/skills`. Files replace files of the same name there, and other files there are kept. A `PATH/NAME` that is not a skill (it has no `SKILL.md`) is never copied over. Every copied file keeps its source's modification time and permission bits, so a copy ties with its source rather than looking newer, and syncing it again from this device finds it already here. A copy onto a paired device needs the `files` grant there; one within a paired device is refused.
- **Grants.** `skills` is read-only and reaches only skills: names cannot contain separators, paths cannot contain `..` or hidden parts, and every file read must resolve inside its skill's directory. `files` also lets a device read skills, since it can read those files anyway. Both are enforced by the device that holds the skills.

This repository's [skills/](skills/README.md) folder holds skills that teach agents to use cns: running commands and sessions on other devices, sharing skills, using mesh secrets without printing them, reading denials and troubleshooting. Copy them into `~/.agents/skills` on one device, then `cns skills sync --to DEVICE: NAME...` spreads them.

## Interactive terminals (PTY)

`shell` runs a program on a pseudo-terminal on the peer, so interactive CLIs and full-screen TUIs such as `vim`, `top` or Claude Code render and take keyboard input:

```sh
cns shell studio                            # a session of its own (shell-1, ...): the remote user's login shell ($SHELL -l, else Bash; PowerShell on Windows)
cns shell studio --cwd /srv/app -- 'claude' # one command, with the run quoting rules
cns shell studio -- 'htop'
```

From a console, `:shell` and `:shell COMMAND` do the same on the selected peer, on any device linked to the daemon. The console's `:cwd` and `:timeout` apply.

- A local terminal is switched to raw mode, so Ctrl-C, Ctrl-D, Esc and arrow keys go to the remote program. Its size is sent on start and on every resize. The local terminal is restored when the program exits or the connection drops.
- `shell` exits with the remote program's status (124 after `--timeout`, 128 + signal number after a signal). A timeout or `:shell` hang-up sends SIGHUP to the program, then SIGKILL after one second.
- Without a local terminal, for example from an agent, piped stdin is forwarded byte for byte and output is written raw, including escape sequences. Pass `--cols`/`--rows` for a fixed size (default 80×24) and `--term` for `TERM` (default `xterm-256color`). The end of piped input is not sent as a keystroke. Send `\x04` yourself where a program expects Ctrl-D:

  ```sh
  printf 'ls --color\nexit\n' | cns shell studio --cols 120 --rows 40
  printf 'hello\n\x04' | cns shell studio -- 'cat'
  ```

### Rendered screens

Each PTY session renders its output into a headless terminal emulator ([`@xterm/headless`](https://www.npmjs.com/package/@xterm/headless)) on the executing peer, as tmux does for its panes. `--screen` prints what that terminal shows when the program ends, like `tmux capture-pane -p`, instead of the escape sequences that drew it. The renderer only renders; you choose when to look. A program's own exit captures its final screen, and `--timeout` captures a program that keeps running at that moment, then hangs it up:

```sh
cns shell studio --screen --cols 120 --rows 40 --timeout 5000 -- 'htop'
(sleep 1; printf 'ihello\033') | cns shell studio --screen --timeout 3000 -- 'vim notes.txt'
cns shell studio --screen --history 100 -- 'make test'   # include up to 100 scrollback lines
```

Rows are printed with trailing spaces and the blank rows below the last output removed. The remote screen answers terminal queries such as cursor-position reports, at a terminal as well as with `--screen` or without one (see [Named sessions](#named-sessions)). TUIs that wait for such answers, including Claude Code, then draw without a real terminal attached. A program that exits through the alternate screen, as vim does on `:wq`, leaves the normal screen behind; that is what a real terminal shows then, too.

### Named sessions

A named session keeps running between commands, so an agent can work with a TUI in steps, as with `tmux send-keys` and `capture-pane`:

```sh
cns shell studio --name claude --cwd /srv/app -- 'claude'  # start in the background; prints nothing
cns screen studio claude --until 'trust this folder'      # wait for the prompt, then print the screen
cns keys studio claude Down                               # move to "Yes, I trust this folder"
cns screen studio claude --until '❯ Yes'                  # confirm the key landed before pressing Enter
cns keys studio claude Enter
cns keys studio claude 'fix the failing tests' Enter
cns screen studio claude --history 50
cns keys studio claude C-c
cns sessions studio                                       # name, status, size, viewers, command
cns sessions                                              # every paired device's, with a DEVICE column
cns sessions --peek                                       # and the last 5 lines of each one's screen
cns sessions --watch                                      # the same view, redrawn every 2 seconds until Ctrl-C
cns kill studio claude
```

- **`sessions --peek`** prints, for each session on each paired device, a line with its device, name and status, then the last lines of its screen, so the session that stopped to ask a question shows without opening each one. `--lines N` sets how many (default 5, at most 50); blank lines at the bottom of a screen do not count. `cns sessions studio --peek` looks at one device. Each device is asked as `cns sessions` asks it, at once, and has the same 10 seconds to send its list and its screens, so a slow one holds back no other. Screens are read as `cns screen` reads them, with one capture each and no attach, which needs `sessions:view` on that device (or having started the session there): a device that grants `sessions:list` but not `sessions:view` shows its sessions' names, a line for each that says why its screen is not shown, and the command to run there, such as `To allow it, run on nas: cns peer grant NAME sessions:view, NAME being its name for this device.` That line is in this device's own words, whatever the refusal said; a refusal for another reason shows as `the device refused to show it`. Up to 16 sessions per device are shown, and a line says how many more there are. The screens come from other devices, so no control or format character from them reaches your terminal (each shows as `?`), and each line is cut to your terminal's width (500 columns without one). The exit status is `cns sessions`'s. With `--json`, each of the first 16 sessions of a device has `lines`, or `error` when its screen could not be read (whatever a device put in these fields itself is dropped; sessions past the 16th have neither), and a device that refused to show screens has `hint`. A device whose list is not a list of sessions counts as one that did not answer. No grant is added and nothing new is asked of a device, so a device on an older cns works the same; one that cannot show a screen gets its line.
- **`sessions --watch`** shows the `--peek` view on your terminal's alternate screen, redrawn every 2 seconds until Ctrl-C, which returns your terminal to what it showed and exits 0. Each device is asked again over the same link (the local daemon's when it has one) once its last answer is in, so a device that is asleep holds back no other: its last answer stays, or `asking for its sessions...` before its first. A running session whose output has not changed for a minute is marked, as `no new output for 3 minutes`, or `no new output since this watch started, 2 minutes ago` when it has not changed since you started watching. It only reads screens: it types nothing and attaches to no session. Without a terminal it refuses; run `cns sessions --peek` instead. It takes no `--json`.

- **Lifetime:** sessions live on the device, not in a connection. Each runs in a process of its own, which `ps` shows as `cns daemon hold NAME`, so it survives the commands and connections that use it and the device's daemon too: `cns daemon restart`, an upgrade, `cns stop` or a daemon that crashed leave the program, its screen and its scrollback running, and the daemon that starts next takes the session back before it accepts any link, with the same pid and start time. `cns stop` names each session that keeps running with its holder's pid, and `cns stop --end-sessions` ends them, also when no daemon runs, as after a crash. A session ends when it is killed, when its program exits (see below), when `--timeout` passes, or when the device reboots; on Linux, also when you log out while lingering is off, as systemd then stops everything you run (`loginctl enable-linger $USER` keeps it). On Windows, sessions still live in the daemon and end when it stops, and so do they on a daemon whose state file is so deep that the sessions' sockets would not fit the 104 bytes macOS allows a socket's path (108 on Linux); its log says so. The screen and scrollback stay in memory; nothing of them is written to disk. Each of these processes costs about 18 MB of memory of its own (some 49 MB resident, most of it the cns executable, which they share). The daemon reaches them through a socket each, in a directory only your user can read beside its state file (`~/.cns/daemon-sessions`), and only with a token from each one's record there; paired devices still go through the daemon and their grants, never to the sessions directly. A systemd unit stops only the daemon (`KillMode=process`, in the unit `cns up --install` writes and in both Nix modules), which also leaves a command `cns run` started there running if the daemon crashes, until it ends; a unit an older cns installed stops the sessions with it until `cns up --install` writes it again, and `cns status --json` then shows `daemon.keepsSessions: false`, which `cns stop` and `cns daemon restart` explain. A cns from before sessions ran in processes of their own, cns 2.11 or earlier, does not see them: after a downgrade to one, their programs keep running out of its reach until you upgrade again, run `cns stop --end-sessions` from the newer cns (which stops the older daemon too), kill them, or reboot. Each daemon holds up to 16 named sessions, running or finished, including the ones `cns shell DEVICE` terminals start. A finished session keeps its final screen and exit status for an hour after its program ends, then the device removes it. When all 16 places are taken, starting a session removes the finished one that ended first; only when every session is still running, or someone is attached to it, is a new one refused. `--timeout` on `shell --name` limits the session's lifetime.
- **`keys`** takes tmux-style key names: `Enter`, `Tab`, `BTab`, `Escape`, `Space`, `BSpace`, `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PageUp`, `PageDown`, `Insert`, `Delete`, `F1`–`F12`, with `C-`, `M-` and `S-` prefixes such as `C-c` or `C-Left`. Other arguments are typed as text; `--literal` types every argument as text. The executing peer encodes keys, so arrow keys follow the program's cursor-key mode.
- **`screen`** prints the current screen like `shell --screen`. `--until TEXT` first waits for the screen to show TEXT, checking after every chunk of output. It exits 0 when the text appears, 1 if the program ends first and 124 after `--timeout` (default 30000 ms; 0 waits indefinitely). It prints the screen in each case. The renderer does not decide when a program is finished; `--until` is a convenience over it. To confirm that a key took effect, wait for the screen it should produce rather than sleeping.
- **`shell DEVICE` and `shell --attach NAME`** show a session on your terminal's normal screen, as ssh shows a shell. Lines that scroll off the top go to your terminal's own scrollback, so the wheel, selection and your terminal's keys for scrolling and searching work as they do in a local shell. The program's switches to the alternate screen, as vim makes, and its mouse modes reach your terminal as they are. An attachment starts with the session's current screen: what your terminal showed is scrolled into its scrollback, the screen is drawn, and live output follows with your keys going the other way. The scrollback holds what this terminal received while attached. Earlier output, and output written while detached or disconnected, stays on the device, where `cns screen DEVICE NAME --history N` prints it; after a reconnect, the screen from before the outage is in the scrollback above the redrawn one. A program that clears the scrollback, as `clear` does, clears your terminal's, as it does over ssh. Detaching, or the program's exit, leaves the session's output where it is and resets what the program set: the alternate screen, the mouse, bracketed paste. Ctrl-] detaches and leaves the program running; `--key C-b` (or `CNS_KEY`, which `cns ui` reads too) names another control key, and `--key none` sends every key to the session. When `cns` stops, by Ctrl-C while reconnecting, a signal, a closed window or an error of its own, it first gives the terminal back: the normal screen, no mouse reports. Only a `cns` killed outright (`kill -9`) cannot, and `reset` then restores the terminal. `--kitty-keys` (or `CNS_KITTY_KEYS=1`) lets the session's programs tell keys such as Shift+Enter from Enter: see Terminal queries below. Exiting the program ends the attach with its status. Attaching from a terminal resizes the session to that terminal, as in tmux. Several viewers can attach at once. Without a local terminal, `--attach` streams raw output and forwards stdin, without detach key or resize. `cns ui` and the console's `:attach` show a session on the alternate screen instead, as tmux does, and return your terminal to what it showed before.
- **Terminal queries** are answered by the session's screen, on the device that runs the program, so programs keep drawing with no one attached and never wait for an answer to cross the connection. `cns shell` and `cns ui` keep the queries from your terminal: its answer would arrive a round trip later, and one that arrives after the program has exited is typed into the shell, as `62;22c` after leaving Neovim. As in tmux, the program therefore sees the session's terminal and not yours. It is told the terminal has 24-bit colour; kitty graphics queries, in-band resize reports and queries for your terminal's colours or clipboard are not passed on, so a program that picks a light or dark theme from the background colour uses its default.
- **The kitty keyboard protocol** is not passed on by default, so keys that only it tells apart, such as Shift+Enter from Enter, reach the program as the plain key. `cns shell DEVICE --kitty-keys` and `cns shell DEVICE --attach NAME --kitty-keys` (or `CNS_KITTY_KEYS=1` in your shell's startup file) pass it on, for programs that ask for it, such as Claude Code and Neovim. `cns` asks your terminal once whether it speaks the protocol; while such a terminal is attached, the session's screen tells programs that ask that it does, and your terminal is put in the keyboard mode the program sets, on each of its screens, also when you attach after the program set it. `cns` keeps that mode in one entry of its own on your terminal's stack and takes it back when you detach, when the program exits and when `cns` stops by a signal or an error of its own, so your shell gets its keys as before. The detach key keeps working: `cns` finds it as the byte, as a kitty key event and as xterm's modifyOtherKeys reports it, which Vim turns on with or without this option. It needs a terminal that speaks the protocol (kitty, Ghostty, foot, Alacritty, iTerm2, Warp, Windows Terminal and Rex do, WezTerm with `enable_kitty_keyboard` set; Apple Terminal does not) and a `cns` on the device that knows the option (1.10.0 or later). Without either it says so and changes nothing: the session works as without the option. A terminal that takes more than a second to answer is treated as one without the protocol, and its late answer is dropped, not typed into the session. It applies to sessions shown this way, not to `cns ui`, the console, or an unnamed terminal (`cns shell DEVICE -- COMMAND`). When several terminals are attached to one session, a program that asked for the protocol also gets keys from those that do not pass it on, as plain bytes. If `cns` is killed outright (`kill -9`) while a program has set a keyboard mode, your terminal keeps it and types codes such as `9;5u` for keys with a modifier: run `reset`.

At a terminal, `cns shell studio` and `cns shell studio --attach NAME` reconnect by themselves when the connection drops (see [Paired devices](#paired-devices)). Without a terminal, run it again: the new attachment redraws the current screen and streams subsequent output. It does not replay all output missed during the outage, and input in flight when the connection failed may or may not have reached the program; inspect the session before retrying it. Unnamed PTYs end with their connection. Named sessions survive a restart of the device's daemon, which a reconnecting `cns shell` rides out like any other outage (on Windows they end with the daemon). `cns kill` with the same target and session name explicitly ends and removes a named session.

### A session without its device

`cns screen NAME`, `cns keys --to NAME KEYS...` and `cns shell --attach NAME` leave out the device: they use the paired device that runs the session NAME, so you need not remember which one does.

```sh
cns shell studio --name claude -- 'claude'
cns screen claude --until '❯'                             # studio runs claude, so this is cns screen studio claude
cns keys --to claude 'fix the failing tests' Enter
cns shell --attach claude
```

- **Finding the device.** cns asks every paired device for its sessions, as `cns sessions` does: each under the `sessions` grant it gives this device, through the local daemon's link when there is one, within 10 seconds. A device that is offline or refuses is left out, after those 10 seconds at most. When one device runs the session, that one is used, as if it were named. A session that has ended counts only when no device runs one by that name. A device that does not let this one list its sessions, but lets it do what the command does (`sessions:control` for `keys`, `sessions:view` for `screen` and `--attach`), may have one too: `keys`, and `--attach` with its input piped, then do nothing and list the command for each device, and `screen`, and `--attach` from a terminal, use the one listed. cns says on stderr which it used when one has ended, when a device could not be listed, or when one may have the session too. When two devices have the session, nothing is done anywhere, and the command for each is listed: the command as typed, with the device, such as `cns shell studio --attach claude`. When none has it, the devices that could not be asked are named, with what to run. Both exit 1. Nothing new is asked of a device, and no grant is added.
- **Telling the device from the session.** `cns screen` takes one argument as the session's name and two as `DEVICE NAME`, so a device and a session may have the same name: `cns screen studio` is the session `studio`, wherever it runs. `--session NAME` alone is the same as one argument. `cns keys` always takes the device first, as what it types follows the name; `--to NAME` takes the place of both, and every argument is then typed. A device's name first with `--to`, as in `cns keys studio --to claude Enter`, is refused rather than typed. `cns shell --attach NAME` without a device is the same as `cns shell DEVICE --attach NAME`.
- **`kill`** needs the device, as it ends work: `cns kill claude` ends nothing and prints the command with the device, or with each device.

### Saved jobs

The jobs you start again and again, such as an agent in a repository on studio or a build watcher on beelink, can be saved once and started by name, without typing the device, the folder and the command each time:

```sh
cns task add watch beelink --cwd /home/me/code/app -- 'bun run watch'
cns task add agent studio --cwd /srv/app -- claude
cns task watch        # starts watch on beelink, or joins it when it runs; Ctrl-] detaches
cns task agent -d     # starts it and returns
cns task              # NAME, DEVICE, STATUS (running, exited N, not started, unknown), FOLDER, COMMAND
cns task rm watch     # forgets the job; a session watch keeps running until cns kill beelink watch
```

- **A job is a named session.** `cns task NAME` starts the job as the named session NAME on its device, with the saved folder and command, as `cns shell DEVICE --name NAME -- COMMAND` does, under the `sessions` grant the device gives this one; nothing new is asked of the device. So `cns sessions`, `cns screen`, `cns keys`, `cns kill` and `cns shell --attach` reach it by its name too. At a terminal `cns task NAME` then joins the session as `cns shell DEVICE --attach NAME` does, with the same detach key. Without a terminal, or with `-d`, it returns once the job runs and says how to look at it.
- **Running or ended.** A session NAME that runs is left as it is, and joined. One whose program has ended still holds its name, with its final screen, and the device refuses a new session by that name, as `cns shell --name` is refused then. When the device says the ended session ran the job's own command, and how it ended, `cns task NAME` removes it, as `cns kill` does, and starts the job again. Its final screen is lost then: read it first with `cns screen DEVICE NAME` if it matters. Removing a run that another device started needs `sessions:kill` there. Any other ended session of that name, such as one started with another command, is left as it is: `cns task` refuses and says to look at it with `cns screen DEVICE NAME` and end it with `cns kill DEVICE NAME` first.
- **Listing.** `cns task` asks each device that has a saved job for its sessions, at once, within 10 seconds, as `cns sessions` does. A device that cannot be asked (offline, refusing, or not letting this device list its sessions) is named on stderr with the reason, its jobs show as `unknown`, and `cns task` exits 1. `--json` prints the same as `[{ name, device, cwd, command, state, status, reason? }]`.
- **Where jobs are kept.** In one private file on this device, in a folder only your user can use: `~/.cns/daemon-tasks.json` (in `CNS_CONFIG_DIR` when it is set), or beside the file `--state` names. It is written whole or not at all, and read only from a private folder, with a strict schema; a damaged one is named, with what to do. Jobs are not shared with other devices. Each job keeps the device's key and starts only on the device paired under it: when its name now belongs to another device, `cns task` refuses and says how to save the job again.
- **No secrets in it.** The command is kept as typed, so a secret's value does not belong in it. Read secrets on the device instead, for example `cns task add deploy studio -- 'cns secret run --only DEPLOY_KEY -- ./deploy.sh'`.

### Running commands in a shell that stays

`cns shell DEVICE -d` types a command into a login shell that keeps running on the device, and returns at once. The next command goes into the same shell, so its directory, variables and background jobs carry over:

```sh
cns shell studio -d --session work --cwd /srv/app -- 'source .venv/bin/activate'   # starts the session work, then types the command
cns shell studio -d --session work -- pytest -x                                  # the same shell, a moment later
cns shell studio -d --session work --command 'git status'                        # --command is the same as --
cns screen studio work --until passed                                            # what it printed
cns shell studio --attach work                                                   # or join it
name=$(cns shell studio -d -- 'make watch')                                      # no name: the next free shell-N, printed
cns shell -d -D studio -s work -p -- make test                                   # --screen: waits for it to end, prints what it showed
cns kill studio work
```

- **The session.** The first use of a name starts the session, and says so on stderr; without `--session` it is the next free `shell-N`, and stdout carries that name alone. It is a named session like any other: `cns sessions` lists it, `cns screen` and `cns keys` read and drive it, `cns shell --attach` joins it, and it ends with `cns kill`, when its shell exits or when the device reboots, and keeps running across daemon restarts.
- **The command** is typed at the prompt, followed by Enter, as a person would type it. `cns` returns once it is typed, not when it finishes, and its status stays in the shell: read the screen, or `--until` some text, to know how it went. A program still running in the session receives what is typed, as it would from a keyboard. For a session that is starting `cns` first waits for the prompt, up to five seconds; when none shows it says so and types the command anyway. Stopped while it waits, it types nothing.
- **Waiting for the result.** With `--screen` (`-p`), `cns` waits for the command to end, prints what the session shows from the line the command was typed on to the prompt after it, and returns, leaving the session running. It exits 0 whatever the command's status, which stays in the shell, as with `-d` alone. The command has ended once the shell has the terminal back and nothing new has shown for a moment, or once the shell has had it back for two seconds, so a job in the background that prints on does not keep `cns` waiting; the device's cns says which program has the terminal, from 2.1.0 on. An older device's cns, or a Windows device, cannot say, so `cns` waits until nothing new has shown for two seconds and says so: a command that pauses that long is printed before it ends. A command that waits for input, such as a question, keeps `cns` waiting; Ctrl-C stops waiting, exits 130 and leaves the command running. When the shell exits, as with `exit 3`, `cns` prints the screen, says the session ended and exits with the shell's status. It prints at most the device's 1000 lines of scrollback.
- **What only a new session takes.** `--cwd`, `--timeout`, `--term`, `--cols`, `--rows` and `--secret` describe a session being started. Given for one that already runs, the command is refused and nothing is typed, so a command meant for another directory, or one that needs a secret, never runs without it.
- **What it is not for.** A session started with a command of its own (`--name NAME -- COMMAND`) is not a shell to type into, and one that has ended takes nothing; both are refused with what to run instead. `-d` does not go with `--name`, `--attach`, `--history`, `--key` or `--kitty-keys`.

### Switching between sessions

`cns ui` shows one session at a time, with a switcher over every session on every paired device, much like tmux's session chooser:

```sh
cns ui                  # the switcher: each paired device and its sessions
cns ui studio           # the switcher, with studio selected
cns ui studio/claude    # straight into studio's session claude
cns ui --key C-b        # switch with Ctrl-B instead of Ctrl-]
```

- In a session, Ctrl-] (`--key` or `CNS_KEY` choose another control key, such as `C-b`; `CNS_KEY=none` is for `cns shell`, and `cns ui` then keeps Ctrl-]) opens the switcher over it; the session keeps running. Up and Down (or j and k) move, Enter opens the selected session, 1 to 9 open the numbered sessions, Tab opens the session before the last one, Esc returns to the one you came from, `n` (or Enter on a device) starts the next free `shell-N` there, and `x` kills the selected session after asking. When the terminal is at least 90 columns wide, the selected session's screen is shown beside the list.
- `d` or `q` detaches: `cns ui` ends and every session keeps running, including the ones started from it, as does closing the terminal. A session started in `cns ui` is kept so you can return to it, unlike the one `cns shell DEVICE` starts, which ends with its window.
- The switcher asks each device for its sessions when it opens and every three seconds while it shows, each over its own connection, so a slow or unreachable device is marked as such without holding up the others. A device whose saved grants do not include `sessions:list` is shown but not asked. The device's grants apply as everywhere else: without `sessions:control`, a session's output is shown but your keys are not sent, and the switcher says so.
- If the connection to a device drops while one of its sessions is on screen, `cns ui` returns to the switcher and says so; Esc tries again. It does not reconnect by itself as `cns shell` does.
- **Panes.** `+` in the switcher adds the selected session in a pane of its own (on a device, it starts the next `shell-N` there), so up to four sessions are on screen at once: two side by side, three or four in two rows, each under its title. Keys go to the session you came from, whose title is drawn in reverse; picking another session that is in a pane (Enter, a number, Tab or Esc) gives it the keys, and picking one that is not puts it in place of the current one. `-` closes the current session's pane, and the session keeps running. Each session is resized to its pane; one this device may only watch keeps its size and shows as much as fits. A pane whose program ends keeps its last screen until `-` closes it. While several sessions are on screen, `cns ui` draws them itself from its own copy of each screen, as tmux does: each session answers its program's terminal queries, and the mouse does not reach the programs. With one session on screen, that session has the terminal to itself.
- `cns ui` needs a terminal. Without one, use `cns sessions`, `cns screen`, `cns keys` and `cns shell --attach`.

### RPC interface

`ShellApi.openPty(sink, options)` starts the program and returns a `PtySession` stub:

| Method | Purpose |
| --- | --- |
| `write(data)` | Send keystrokes or other input, at most 64 KiB per call. |
| `keys(keys, { literal })` | Send tmux-style key names and text, as `cns keys` does. |
| `resize(cols, rows)` | Resize the terminal (1–1000 each). |
| `capture({ history })` | Render the screen now: `text`, `cols`, `rows`, `cursor`, `alternateScreen` and `title`. Works while the program runs and after it ends, until the session is released. `history` adds up to 1000 scrollback lines. |
| `wait({ text, timeoutMs, history })` | Resolve with `{ matched, running, screen }` once the screen shows `text`, the program ends or `timeoutMs` passes (0, the default, has no deadline). |
| `close()` | Hang up. |

Releasing (disposing) the stub also hangs up and frees the screen. Options are `command`, `cwd`, `timeoutMs`, `cols`, `rows` and `term`, plus `stream: false` to receive no raw output and `respond: true` to have the screen answer terminal queries.

Named sessions use `ShellApi.startPtySession(name, options)` and `ShellApi.ptySession(name)`, which return a `NamedPty` handle, and `ShellApi.ptySessions()`, which lists them. A handle has `write`, `keys`, `resize`, `capture` and `wait`, plus:

| Method | Purpose |
| --- | --- |
| `info()` | Name, command, cwd, pid, size, title, start time, `running`, `exit` and the number of viewers. |
| `attach(sink, { cols, rows, answers })` | Stream the session to `sink`, starting with a redraw of the screen. `cols`/`rows` resize the session first. `answers: true` means the caller's terminal answers terminal queries in place of the session's screen; `cns` itself never asks for that, because an answer that crosses a connection can arrive after the program stopped waiting. Returns a `PtyAttachment` with the same controls; releasing it detaches. |
| `kill()` | Hang up, remove the session and resolve with how it ended. |

Releasing a handle leaves its session running, and ends its pending `wait` calls. A handle only reaches the session it was issued for, never a later one that reuses the name. Handles and the attachments made through them belong to the shell or fork that issued them: when it closes, they are revoked. Their calls then fail with the reason, their pending `wait` calls reject with it, and their viewers are detached with it through the sink's `detached(reason)`. The session is unaffected: it keeps running for every other caller until it is killed or its process stops. A viewer that stops acknowledging output is detached, and its sink's optional `detached(reason)` is called; the program keeps running.

The caller passes `sink`, an `RpcTarget` with `output(bytes)` and `exit(result)`, by reference. The executor waits for each `output` acknowledgement before sending more, coalescing reads into messages of up to 64 KiB. Bun cannot pause PTY reads, so a caller that falls more than 8 MiB behind is hung up with an error. Each connection allows four unnamed PTY sessions until they are released. The daemon proxies all of these stubs between `attach` and its peers.

### Streaming commands and files

`ShellApi.exec(sink, command, options, input?)` runs a command as `run` does, with the same options and limits, but streams its output to `sink.output(stream, bytes)` (`stream` is `"stdout"` or `"stderr"`) in chunks of up to 64 KiB, without an output cap. It waits for each acknowledgement before reading more, so a slow caller slows the command instead of growing the peer's memory; a sink that throws kills the command. With `input`, an `RpcTarget` passed by reference, the command's stdin is a pipe that the peer fills by calling `input.read()`, which resolves with the next chunk of up to 64 KiB as a `Uint8Array`, or `null` at the end. The peer asks for the next chunk only once the pipe has taken the last, so input is flow-controlled the same way. An input that throws, or answers with anything else, kills the command; a command that exits without reading all of it is not an error. Without `input`, stdin is closed. It resolves with `exitCode`, `signal`, `signalNumber`, `timedOut` and `elapsedMs`.

File methods take absolute paths on the executing peer and reject with its system errors, such as `ENOENT`:

| Method | Result |
| --- | --- |
| `stat(path)` | `kind` (`file`, `directory`, `symlink` for a dangling link, or `other`), `symlink`, `size`, `mtimeMs`, `mode`; links are followed. |
| `access(path, { write })` | Resolves if the path is readable, and writable with `write: true`. |
| `readdir(path)` | Up to 10,000 entries, each `{ name, kind }`; links are not followed. |
| `mkdir(path)` | Creates the directory and missing parents. |
| `glob(pattern, cwd, { ignore, limit, directories })` | Up to 10,000 absolute paths of files and links under `cwd` whose relative path matches a glob, hidden ones included, links not followed; with `directories: true`, matching directories too, ending in a separator. Directories matched by an ignore pattern ending in `/**` are not entered. The walk ends once the connection, or the fork that asked, is released, and with an error once it has looked at 1,000,000 entries. |
| `readFile(path, { offset, length })` | `{ data, size, eof }`: up to 1 MiB from `offset`; read larger files in several calls. |
| `writeFile(path, data)` | Replaces a file's contents with up to 4 MiB in place, as a local write does: links are followed and the file keeps its inode, owner and permissions. The data arrives whole before anything is written. Parent directories are not created. |
| `writeFileAt(path, data, { offset, truncate, mode, part })` | Writes up to 4 MiB at `offset`, creating the file if needed, so a larger file is sent in several calls: the first with `truncate: true`, the rest at increasing offsets. `mode` sets the permission bits of a file the call creates, less the umask. Links are followed and an existing file keeps its inode, owner and permissions. A broken connection between calls leaves the file partly written. With `part: true`, for a partial copy that `renameFile` puts in place, links are not followed, the file is created only by a write from its start (with `truncate`), and only a regular file with no other name is written (and emptied, with `truncate`): one this call creates, or one that is this user's. |
| `hashFile(path, length?)` | `{ sha256, bytes }`: the SHA-256 of the file's first `length` bytes, or of all of it, and how many it covered (fewer when the file is shorter). Like `readFile`, it reads no further than the size the file reports, so a `/proc` file, which reports none, hashes as empty. It reads 1 MiB at a time for at most 10 minutes, one file at a time in a session, and stops when the session closes. A link, a directory or a pipe is refused. |
| `renameFile(from, to, { size, mode })` | Puts a partial copy in place: `from` must be `.NAME.cns-part` beside `to`, named for `to`'s NAME, and a regular file with no other name that is this user's; `to` must be missing or a regular file this user may write, as `writeFileAt` would need, never a link or a directory. `from` is synced to disk, checked to hold `size` bytes, given `to`'s permission bits (or, for a new file, its own within `mode`), and renamed over `to`. |
| `moveFile(root, from, to, { overwrite })` | Renames or moves, within the folder `root`, what `from` names to `to`, both `/`-separated names below `root` with no `.`, `..` or empty part: a regular file this user may write, or an empty folder. `to` must be missing or, with `overwrite: true`, a regular file this user may write, never a folder. Every folder on both ways below `root` must be a real one, never a link or a junction, and the move never crosses disks (`EXDEV`). A folder that holds anything is refused (`ENOTEMPTY`). |

`hashFile`, `renameFile` and `moveFile` need the `files` grant like the rest, and a device that has them lists them in its handshake's `features`; an older one answers `'hashFile' is not a function.`

`ShellApi.fork()` returns another `ShellApi` on the same peer, with its own limit of four commands and the same named sessions. Releasing the fork kills its commands and revokes the named-session handles it issued, so a caller can cancel a `run` without closing its connection; the named sessions themselves keep running. Each shell has up to 32 unreleased forks; closing a shell closes them. Daemon control's `runWhileConnected(id, command, options)` uses a fork so the command ends with the control connection, as `cns mcp` needs. Its `run` leaves commands running after an attached console detaches. Peers running a `cns` without `fork` fall back to `run`. Daemon control's `shell(id)` returns a fork of a connected peer's whole `ShellApi`, proxied by the daemon, and `status()` reports the daemon's listener (`url`, `bind`, `port`, `remote`), `pid`, `startedAt`, its number of peers and whether its named sessions outlive it (`keepsSessions`).

Commands you run (`run`, `shell`, `cp`, `sessions`, `keys`, `screen`, `kill` and `cns mcp`) offer the other device only the handshake's `info()`; every other method is refused, whatever this device granted it. What a paired device may do through its daemon's link is set by its grants.

Grants are not a per-user authorization system inside a device. A device that has shell access can use the named sessions in that process, including through a forked shell; a session name is not a credential. Releasing a fork stops its own commands and unnamed PTYs and revokes the named-session handles and attachments it returned; the sessions keep running. Killing a named session invalidates handles to that session, even if its name is reused.

On Windows peers, programs run on a ConPTY in Windows PowerShell, with the same quoting as `run`. **This path is untested.** It compiles, and `src/shell.test.ts` has a Windows-only PTY test, but it has not been run on Windows yet. The `Windows` GitHub Actions workflow (`.github/workflows/windows.yml`), which runs every Monday and on demand, runs both test suites on `windows-latest`, including Windows versions of the named-session tests. Expected differences, from [Bun's ConPTY notes](https://bun.com/docs/runtime/child-process#platform-differences):

- Hang-up and `--timeout` kill the program's process tree; Windows has no SIGHUP for programs to handle.
- ConPTY redraws output itself, so raw output differs from what the program wrote, though rendered screens should match.
- Ctrl-C may not interrupt programs, because the system console host does not always turn it into an interrupt.
- Mouse input needs Windows 11 or Server 2022.

## Background operation

```sh
cns daemon start        # or cns up
cns attach
# :peers, :use p1, then commands; :quit detaches
cns daemon restart      # stop it and start it again as it runs now
cns daemon stop         # or cns stop
```

`cns daemon start` and `cns daemon stop` are `cns up` and `cns stop` under the `daemon` command; both names work. `cns up` starts the daemon as a detached process; `cns up --install` makes it a service that starts at login and restarts if it fails. Its private local state defaults to `~/.cns/daemon.json`. To run separate daemons, use different ports and pass the same custom `--state PATH` to `up`, `attach` and `stop`. Startup prints the log location. The state file allows one daemon per path: `cns up` reports the daemon already running. If a daemon crashed, the next `cns up` removes its state once the control endpoint does not answer and its process no longer exists.

The private control endpoint uses IPv6 loopback (`::1`) when available, falling back to `127.0.0.1` when IPv6 cannot be bound. Its address and random port are recorded in version-2 daemon state; clients also read older version-1 state, which always means IPv4. `--bind` and `--port` configure the paired-device listener, not this control endpoint. Upgrade local clients (including the Pi extension) and restart the daemon together: older clients cannot read version-2 state. Pairings and the device identity are unchanged.

If `cns up` reports **Local daemon connection timed out** while the daemon is running, check local networking before deleting any state. WSL mirrored networking can leave IPv4 localhost connections timing out even when a process is listening, while IPv6 loopback still works. Installing the updated CLI alone does not move an already-running IPv4 daemon: update the service's executable and restart it through its service manager (`systemctl --user restart cns` for a systemd user service). If it was installed with `cns up --install`, install it again from the updated executable; for a Nix-managed service, update its package through Nix instead. A daemon whose `cns status --json` does not show `daemon.keepsSessions: true` ends its named sessions when it restarts. See [ADR 0003](docs/adr/0003-local-control-loopback.md) for the diagnosis, compatibility rules and regression checks.

A device in WSL usually cannot be dialed from other machines: in mirrored networking the Hyper-V firewall drops inbound connections by default, and in NAT mode its address is private to the host. Its own daemon dials out, though, and commands from other devices use that link, as above, so `cns doctor` listing its direct addresses as `unreachable` is expected and needs no firewall change. Keep the daemons running on both devices (`cns up`, or the Nix or systemd service) so the link exists; without it, commands to the device go through the relay, which costs a second or two per command and a round trip to the relay per keystroke. [The WSL latency report](docs/verification/2026-11-10-wsl-latency.md) has the measurements.

Detaching with `:quit` or Ctrl+C leaves the daemon, its links and pending commands running. `stop` shuts down the daemon and its links; named sessions keep running, and it names each with its holder's pid. `stop --end-sessions` ends them too, also when no daemon runs, as after a crash (see [Named sessions](#named-sessions)).

`cns daemon restart` stops the daemon and starts it again the way it runs now. systemd restarts a daemon that runs as its user service, with whatever command the unit and its drop-ins give it; a launchd agent's daemon is stopped and started again by launchd (`launchctl kickstart`), or, after `cns up --install` rewrote the agent's file, the agent is loaded again from it (bootout, then bootstrap, tried five times a second apart while launchd still takes the old one down), and a scheduled task's by running the task again; a daemon `cns up` started is started again detached, with the same `--bind` and `--port`, running the cns you typed. A daemon that was not running is started. When the service does not start a daemon cns stopped, cns starts it detached instead, and says what runs it now; not once the scheduled task is gone, as after a `cns up --uninstall` that ran meanwhile, which leaves the daemon stopped. `~/.cns/restart.log` has each step. A paired device can restart it too, which is how a device you are not at picks up a new cns: `cns run studio -- cns daemon restart` returns at once, the daemon restarts a second later in a process of its own that outlives the command and the daemon, and the link comes back within seconds. Its log is `~/.cns/restart.log` on that device; check with `cns run studio -- cns status`. The device runs the `cns` its daemon's `PATH` finds, which can still be the old one after an upgrade (mise keeps each version in a directory of its own, and cns 2.2.0 and older have no `daemon restart`); name the new executable by its path then, as in `cns run studio -- /path/to/new/cns daemon restart`, or let `cns upgrade studio` do it (see [Upgrading](#upgrading)). A daemon run by a service manager cns did not install, such as the NixOS module's system service, is refused before anything stops, since only that manager can start it again (`sudo systemctl restart cns`). Named sessions keep running across the restart, except on Windows; a daemon that runs a cns from before they did ends them.

### Upgrading

A running daemon keeps the executable it started with, so after you install a new cns, paired devices, and the commands that use the daemon's links, still get the old one until the daemon restarts. `cns up`, `cns status` and `cns doctor` say when the daemon runs another version than the command you typed, and what to run:

- a daemon `cns up` started: `cns daemon restart`;
- a service `cns up --install` made that runs this cns: the same; one that runs another executable, as after mise installed a new version under its own directory: `cns up --install` again, which points the service at this cns and restarts it;
- a Home Manager service: `home-manager switch` to a configuration with the new cns, or `cns daemon restart` when the service already names it; if it still runs the old one, `systemctl --user cat cns` shows what overrides it;
- another service manager, such as the NixOS module: update cns there and restart it (`sudo systemctl restart cns`);
- a systemd drop-in whose `ExecStart` runs another cns, such as `/run/user/1000/systemd/user/cns.service.d/90-recover-daemon.conf` left by an earlier recovery: every restart brings that cns back, so remove it first (`rm FILE && systemctl --user daemon-reload && cns daemon restart`, or delete only its `ExecStart` lines if it sets more); once it is gone, systemd keeps running what it loaded until `systemctl --user daemon-reload`.

`cns doctor --fix` runs `cns daemon restart` itself where that is all it takes (a daemon `cns up` started, or a service that already runs this cns, with no such drop-in) and no named session would end; it prints the rest. A daemon from before named sessions ran in processes of their own ends them when it restarts. A daemon that runs a newer cns than the command means an older cns comes first on `PATH`: `command -v cns` (`Get-Command cns` in PowerShell) shows which one a shell runs. Devices report their version to each other when they connect, so `cns peers`, `cns doctor NAME` and the MCP `list_peers` tool show which devices need upgrading; a release from before this reports none and shows as older.

The relay and the gateway are Workers that their owner deploys by hand ([relay/](relay/README.md), [gateway/](gateway/README.md)), so they do not follow releases. Each prints the version it was deployed from, such as `cns relay 2.20.0` for `curl https://cns.nothuman.work/relay` and `cns gateway 2.20.0` for `curl https://gateway.cns.nothuman.work/`; a relay deployed before 1.4.0 prints no version. `cns doctor` reads them, with one GET each within 3 seconds, and warns only when one is older than this cns needs, naming the command that deploys it again (`cd relay && npx wrangler@4.151.3 deploy`, or `cd gateway && ...`) and the `curl` that checks it took (in Windows PowerShell 5.1, where `curl` is another command and `&&` does not exist: `cd relay; npx wrangler@4.151.3 deploy`, then `Invoke-RestMethod https://cns.nothuman.work/relay`, or `https://gateway.cns.nothuman.work/`); one that prints only `cns relay` (or `cns gateway`), with no version, counts as older. An answer that is not a cns Worker's, such as a redirect, a 404 or a captive portal's page, is never followed or taken for an old Worker. It checks the gateway only when this device uses one: `CNS_GATEWAY` is set, or the gateway is paired here (a mesh lists it, or a direct pairing named `gateway` has no address and grants this device nothing). A gateway paired under another name is checked only with `CNS_GATEWAY` set. A relay that `CNS_RELAY` names, or a Worker that does not answer, is only a note under `Workers:`, and neither changes the exit status. A command whose dial through the built-in relay fails, as with a 404, asks the relay once and, when it is older, adds the same advice to the error, once per process; a dial that works waits for nothing.

Redeploying the gateway leaves its connectors as they were: each keeps the tools it was approved for. To get a tool a release adds, such as `copy_files` in 2.26.0, remove the connector in the client and add it again, then approve it (`cns gateway approve CODE`).

`cns upgrade DEVICE`, or `cns upgrade --all` for every paired device, does this from any device, through the `shell` grant each gives it, with the commands `cns run` would run there:

```sh
laptop $ cns upgrade --all --dry-run       # what each device runs, and what would run there; changes nothing
laptop $ cns upgrade --all
Upgrading build, nas (from mesh home), nixbox, pi, studio to cns 2.11.0, the latest release.
nas: already current (2.11.0)
pi: unreachable (Cannot connect to pi: ...). Later, run cns upgrade pi
build: needs a manual step: restarting its daemon would end its named sessions agent-1. To end them and upgrade, run cns upgrade build --end-sessions.
nixbox: needs a manual step: Nix manages cns there. In its flake directory, run nix flake update capnshell (use your flake's name for this input if it differs, for example cns), then sudo nixos-rebuild switch --flake . (home-manager switch --flake . for Home Manager); or, for a nix profile install: nix profile upgrade capnshell, then cns daemon restart.
studio: upgraded from 2.10.0 to 2.11.0
```

- **Which devices.** `--all` asks every paired device, the members of a mesh this device is in among them, which the first line names with their mesh. The cns gateway is not one: it is a Worker to deploy again after upgrading cns (see [gateway/README.md](gateway/README.md)), and the report says so in a line of its own. A device removed here (`cns peer remove`) whose record is left over is left out, and `cns upgrade NAME` refuses it, as other commands do.
- **Which version.** The latest release, as GitHub names it; `cns upgrade` asks every time and stops when it cannot learn that. It goes on each device's command line only as three numbers and two dots. A device whose daemon runs that version or a newer one is left alone; a prerelease of it, such as 2.9.0-rc.1, is behind it.
- **How.** cns runs `cns status --json` on the device to learn which executable its daemon runs, then asks mise there which of its tools installed it: `mise ls --installed --json` lists where each version is, and `mise tool NAME --json` names the backend of the tool that holds the executable, which must be `github:thehumanworks/capnshell`, also through a tool alias (`[tool_alias]`, or the older `[alias]`). That tool gets the exact version by the name mise's config gives it, `mise use -g NAME@VERSION` (mise would not offer a release a day old as the latest yet), which also pins it in mise's global configuration there: `github:thehumanworks/capnshell`, or the alias, such as `cns` after `[tool_alias] cns = "github:thehumanworks/capnshell"`, so that the alias's version moves rather than a second entry being added beside it. When that tool comes from `github:thehumanworks/capnshell` but no config there asks for it any more, or mise no longer lists the daemon's version, as when the daemon still runs a cns from before a move to a tool alias, the one tool whose installation holds what `mise which cns` gives is upgraded instead, if it too comes from `github:thehumanworks/capnshell`. The new cns, by the path `mise which cns --tool NAME@VERSION` gives, must then say it is that version; it restarts the daemon in a process of its own, so the device keeps a daemon: `cns up --install` when a service `cns up --install` made still runs the old executable, which points it at the new one, else `cns daemon restart`. The upgrade then waits up to a minute for a new daemon to answer with the new version. Each step has a few seconds, mise three minutes, so a device that stops answering holds up only its own line, and each line is printed as soon as its device is done. `--dry-run` asks mise the same, and names that restart.
- **Named sessions.** A daemon whose `cns status --json` shows `daemon.keepsSessions: true` keeps its named sessions across the restart, so it is upgraded with them running. One that does not (Windows, a cns from before sessions ran in processes of their own, or a systemd unit without `KillMode=process`) ends them, where an agent may be at work, and any open shells, so a device whose daemon has named sessions, or runs a cns too old to say, is left as it is: the report names them. cns asks again just before the restart, for sessions started while mise worked. `--end-sessions` upgrades it anyway; a daemon too old to say needs it once, as the new one names its sessions.
- **Left as they are.** A daemon that runs from `/nix/store` is Nix's to upgrade: the report says to update the flake input (`capnshell` as [Nix](#nix) adds it; use your flake's name for it) and rebuild, or to upgrade a `nix profile` install. One installed another way, or a device whose `cns status --json` does not say, is reported with what to install, as is a cns inside another mise tool, such as the Pi package's under mise's node. A tool alias for a capnshell from elsewhere (another owner, another backend, or an `api_url`) is reported with how to point it at `github:thehumanworks/capnshell`, and a capnshell tool of another backend, such as `ubi:thehumanworks/capnshell`, with the `mise use -g` to run instead; options such as `[bin=cns]` do not count. mise output that cns cannot read stops that device as a failed step. A device that does not grant this one `shell` is reported with the `cns peer grant` to run there, and one that does not answer with the command to run later. Each device goes on whatever another one does, and the report ends with a line for each. `cns upgrade` exits 1 when a device did not answer or a step failed there, else 4 when one needs a manual step, else 0; a `--dry-run` whose plans would all go ahead exits 0. `--dry-run` also says, from the `cns status --json` of each device it would upgrade, whether it upgrades itself and how its last check went (see [Upgrading by itself](#upgrading-by-itself)).

### Upgrading by itself

`cns upgrade --auto on` lets this device's daemon upgrade cns itself once a day, with the steps `cns upgrade` takes; `cns upgrade --auto off` stops that, and `cns upgrade --auto status` says whether it is on and how the last check went. It is off until you turn it on, and it is set for one device at a time: for another, run it there, `cns run studio -- cns upgrade --auto on`. The setting is kept in `~/.cns/auto-upgrade` (or `$CNS_CONFIG_DIR/auto-upgrade`), readable only by you, and the daemon reads it each time it looks at the clock, so turning it on or off takes effect within the hour, with no restart. `--state FILE` names the state file of a daemon that does not use the default one.

```sh
studio $ cns upgrade --auto status
Auto-upgrade is on for this device (studio): its daemon upgrades cns itself, with the steps cns upgrade takes.
Checks:       once a day between 03:00 and 05:00 here, or within an hour of waking once a day has passed since the last.
Last check:   2026-11-30 03:41, upgraded from cns 2.19.0 to 2.20.0.
```

- **When.** The daemon looks at the clock a few minutes after it starts (between one and ten, picked at random) and then every hour. A check is due between 03:00 and 05:00 local time when none ran since that night's 03:00, or, for a device that was asleep or off then, once a day has passed since the last check (or since `--auto on`). Since timers stand still while a device sleeps, the hourly look finds that soon after it wakes, and the next check is the next night's. One check runs at a time. A check recorded at a time still to come, as after a clock that ran ahead, makes the next one due at once. A daemon that runs a cns from before `--auto` does not check; `cns upgrade --auto status` says so, and `cns daemon restart` moves it onto this cns.
- **What.** The latest release, which the daemon asks GitHub for as `cns upgrade` does; when it is newer than the cns the daemon runs, the daemon takes the steps `cns upgrade DEVICE` takes on a device, on itself: it asks mise which tool installed the cns it runs, has that tool, by its name or alias, get the exact version (`mise use -g NAME@VERSION`, so mise's minimum release age does not hold it back), checks that the new cns says it is that version, and hands the restart to the restart worker, which runs in a process of its own and logs to `~/.cns/restart.log`. A device whose secrets key is kept in `CNS_SECRETS_KEY` stays unlocked across it (see [Locking a device's secrets](#locking-a-devices-secrets)). The daemon that comes up next records how it went: upgraded (also on a newer cns installed meanwhile), or failed when it came back on an older one, or when none came within ten minutes, with what to run. A release the daemon failed to come back on is then held back: each check skips it, as another restart would end open shells again, until a newer release is out or you run `cns upgrade --auto on` again. `cns upgrade --auto off` while mise works stops the check before the restart.
- **mise on the daemon's `PATH`.** The daemon uses the mise its `PATH` finds, as `cns upgrade` does on another device, and runs the steps in the shell paired devices' commands get, with the daemon's environment. A service that launchd or systemd runs has the `PATH` of the shell `cns up --install` ran in, and a scheduled task on Windows the account's own `PATH`. Whether mise installed the cns is mise's answer, never a folder's name. When there is none, the check fails as `mise not found on the daemon's PATH`, with what to run: `cns up --install` from a shell where mise works (on Windows, mise's folder added to your user `PATH`, then `cns daemon restart`), the upgrade by hand, or `--auto off`. `--auto on` and `--auto status` say so at once when the daemon's status says it finds no mise.
- **Named sessions.** As with `cns upgrade`, without `--end-sessions`: a daemon that keeps its named sessions across a restart (`daemon.keepsSessions: true`) is upgraded with them running, and one that would end them, such as on Windows, is not restarted while any is open, including the ones `cns shell DEVICE` terminals start. The check is then `skipped`, naming them, and the next day's check tries again; `cns upgrade NAME --end-sessions` from another device upgrades it now.
- **Left alone.** A daemon that runs from `/nix/store` is Nix's to upgrade: each check is `left alone`, mise is not asked, and `cns upgrade --auto status` says so with the steps to upgrade it. So is a cns that mise did not install, or that a tool alias for a capnshell from elsewhere holds: the check says what `cns upgrade` would report for it.
- **Downgrades.** The daily check upgrades to the latest release whatever put the daemon on an older one, so run `cns upgrade --auto off` before you downgrade cns on purpose. A `cns upgrade` from another device at the very moment of the daily check is not kept apart from it (which is rare): both may run mise and restart the daemon, and the device ends up on the release.
- **Where it shows.** Each check goes in the setting, the daemon's log and the audit log, as the action `upgrade` by `this device`: one that restarts the daemon has a line as it starts and one, with the same id, that the daemon which comes up writes. `cns status` has a line for it while it is on, `cns status --json` has `autoUpgrade` (`enabled`, `changedAt`, `last` with its `at`, `outcome`, `from`, `to`, `reason` and `next`, `heldBack` and `upgrading`), and `cns upgrade --all --dry-run` reads that from each device it would upgrade, in the `cns status --json` it reads there anyway. `cns peers` does not show it, as that would change what devices tell each other when they connect. The outcomes are `upgraded`, `current`, `skipped`, `left alone` and `failed`.

[docs/adr/0016-auto-upgrade.md](docs/adr/0016-auto-upgrade.md) has the design.

### Waking a sleeping device

A desktop or NAS that sleeps shows `offline` in `cns peers`, and commands to it fail as unreachable. `cns wake` has a device on its network wake it with a Wake-on-LAN packet:

```sh
laptop $ cns wake studio
studio: magic packet sent from nas for 3c:22:fb:12:34:56
If Wake-on-LAN is on there, studio wakes within a minute or so; cns peers shows it online once its daemon has linked again.
laptop $ cns wake studio --via nas     # only nas sends it
```

`cns run`, `cp`, `shell` and `forward` do it themselves when the device does not answer, and wait for it:

```sh
laptop $ cns run studio -- uptime
cns: studio is not answering; waking it through nas and waiting up to 30 s (--no-wake skips this)
cns: studio is awake: it answered 9 s after the wake packet
 09:14:02 up 12 days,  3:01,  0 users,  load average: 0.31, 0.12, 0.04
```

- **What cns knows.** Daemons tell each other their network cards over their standing links, as they tell their addresses: each IPv4 address of a card with a MAC address on a local network (169.254.0.0/16 and one-address networks left out). Each device keeps the last it heard in that device's record, so it still has it once the device sleeps. A daemon tells them only to another daemon it lets use something: one command's connection, a device granted nothing here and the cns gateway, which never opens a daemon link, learn none, and they are never put in a mesh's member lists. So cns can wake a device that grants this one something, through a device on its network that lets this one run commands. A device not seen online since both sides ran a cns that has `cns wake`, each with its daemon running, is not known yet: the error says so, and to wake it by hand this once.
- **Who sends.** This device, when one of its networks holds a card of the sleeping device, and each paired device whose saved cards say the same. Every one of them sends, as two networks far apart can use the same numbers; one is enough. `--via NAME` asks that device alone. A paired device sends through the `shell` grant it gives this one, by running its own `cns wake --mac MAC --address IP` as `cns run` would, so no new grant is needed; only a MAC address and an IPv4 address that match strict patterns go on its command line. One that does not let this device run commands is asked only when no other can send, and then reported with the `cns peer grant` to run there; one whose cns is too old is reported with `cns upgrade NAME`. A sender cns chose gets 5 seconds to connect, and one `--via` names the usual 20, as a device reached only through a slow relay can take longer; a device removed here (`cns peer remove`) is never asked, nor woken.
- **The packet.** Six bytes of 0xFF, then the card's MAC address 16 times, in UDP datagrams to port 9 at the broadcast address of the network that holds the card and at 255.255.255.255, three times over. A broadcast does not cross a router, which is why the sender must be on that network. `cns wake --mac MAC [--address IP]` sends one from this device, also for a machine cns does not know.
- **Which cards.** A packet goes only to a card whose MAC address its maker gave it: Docker's and virtual machines' bridges, Wi-Fi private addresses (locally administered ones) and Hyper-V's virtual cards are never woken, though they still say which networks a device is on. A wired card in a bridge such as `br0` may show only the bridge's own, locally administered address: find the card's own with `ip link` on that device and send it with `cns wake --mac MAC` from a device on its network (`cns run DEVICE -- cns wake --mac MAC` from here). The sleeping machine must have Wake-on-LAN turned on in its firmware and its card's settings, which most machines allow only on a wired card.
- **What cannot send or be woken.** A packet goes out as an IPv4 broadcast, so a device with no IPv4 address on a local network, as one that uses IPv6 only, cannot be woken by cns. A device in WSL with its default NAT networking sees only Hyper-V's virtual card, which no packet wakes, and its broadcasts stay inside the host: it cannot send, and cns cannot wake that machine through it; run cns on the Windows host as well for that. WSL's mirrored networking, Windows itself and macOS are expected to send, but have not been tried: on macOS 15 and later a broadcast from a program not allowed to use the local network fails with "No route to host", which System Settings > Privacy & Security > Local Network allows. A device elsewhere, such as a laptop away from home, says the network it is on now, so it is asked only when that one has the same numbers, and then another device on the sleeping one's network sends as well.
- **Exit status.** 0 when a packet went out, 4 when each sender refused this device, else 1.
- **When a command finds it asleep.** When the first connection of `cns run DEVICE`, `cns cp`, `cns shell` or `cns forward` gets no answer at all, the command sends the packet as `cns wake` would, with its code, but only from this device or through a paired device on the network that lets this one run commands, and only when cns knows one; it never asks one only to report what to grant there. It says so in one line on stderr, then tries to connect again, half a second later at first and then at most two seconds apart, until 30 seconds after the packet went out, the last try as they end, and says when the device answers; `--timeout` limits the command once it runs, as always, not this wait. Those tries open a connection of the command's own, never the daemon's standing link: a link made seconds ago may still be replaced, as [Commands for a device that is offline](#commands-for-a-device-that-is-offline) says, which would end a command running over it, while a command's own connection is never replaced. Only when that last try gets no answer either does the command borrow the daemon's link, so that a device that only its daemon's own outbound link reaches, as one in WSL's mirrored networking with the relay off, is reached after the 30 seconds; a link that new may still be replaced, and a command running over it then fails as one whose link dropped. A device the command can dial itself is never reached that way. A relay that closes the dial, as it does to a device it still lists that does not answer, counts as no answer too. When the device does not answer, or no packet went out, the command fails with the usual error, how long it waited and what to try, which names a device whose cns is not running as well as one still asleep. stdout is the command's alone, in a script too. A device that answers and refuses this one (a missing grant, a changed identity), one removed here, Ctrl-C and anything after the link is up never wake a device, and a command wakes at most one, once, as it starts (`cns cp` between two paired devices connects to the source, then the destination, and wakes the first of them that does not answer and that a packet goes out for): a link that drops later is reconnected to as before, and `cns run` or `cns cp` on several devices, `--when-online` or a forward kept with `cns forward --keep` wake none. Ctrl-C stops the wait, and a sender's `cns wake --mac`, at once. `-z`, `--no-wake` turns it off.

## MCP server

`cns mcp` gives MCP clients such as Claude Code, Codex and Cursor tools that use a paired device the way the commands above do:

| Tool | Purpose |
| --- | --- |
| `list_peers` | Each peer's ID, hostname, OS, shell, home directory and cns version. |
| `run_command` | Run one command as `cns run` does and return its exit code, stdout and stderr, or with `peers` on several peers at once, as `cns run --all` does. `secrets` sets mesh secrets the peer holds as its variables. |
| `start_session` | Start a named PTY session, as `cns shell --name` does, optionally waiting for its first screen. Takes `secrets` too. |
| `send_keys` | Send keys and text, as `cns keys` does, optionally waiting for the screen they produce; without `peer`, to the one peer that runs the session, as `cns keys --to NAME` does. |
| `read_screen` | Return the rendered screen, as `cns screen` does, optionally once it shows some text; without `peer`, of the one peer that runs the session, as `cns screen NAME` does. |
| `list_sessions` | A peer's named sessions, or without `peer` every peer's at once, as `cns sessions` does. |
| `kill_session` | End and remove a named session. |
| `read_file` | Read a text file's lines, 2,000 at a time by default, continuing from `nextOffset`. |
| `write_file` | Create or replace a file with UTF-8 text, up to 4 MiB, creating missing parent directories. |
| `list_directory` | A directory's entries and their kinds. |
| `glob` | Absolute paths of files matching a pattern such as `**/*.ts`, with `ignore` patterns. |
| `find_files` | Find files by name on every peer at once, as `cns find` does: each match's peer, path, size and time, newest first, and a note for each peer that could not be searched. |
| `copy_files` | Copy a file, or a directory with `recursive`, from one peer to another, as `cns cp PEER:PATH OTHER:PATH` does, and return only the file count, total size and each file's SHA-256 on both peers. |
| `list_skills` | The agent skills on every peer, or one, as `cns skills list` shows them: each once, from the newest copy. |
| `read_skill` | A skill's `SKILL.md`, or another of its files, and the list of its files, as `cns skills load` and `cat` do. |
| `search_skills` | Lines of skills that match a regular expression, as `cns skills rg` finds them. |
| `list_secrets` | The mesh secrets a peer holds, by name, as `cns secret list` shows them there; never their values. |

`list_peers` also gives each paired device's `name` and `fingerprint`, and `peer` accepts the name. Results include text for the agent and structured content matching each tool's output schema. A command that exits nonzero is a normal result with its exit code; an unreachable peer, a missing session or invalid arguments are tool errors. `run_command` has a default deadline of 120 seconds (`timeoutMs: 0` removes it) and returns the start and end of output longer than 30,000 characters. Peers still keep at most 1 MiB. With several devices linked to the daemon, calls must name a `peer`, or `peers`.

`run_command` with `peers` runs the same command on several peers in one call, as `cns run studio,nas` and `cns run --all` do. `peers` is a list of names, or `"all"`: for `cns mcp`, every device linked to its daemon and every one paired with this device, answering or not; for `cns mcp DEVICE`, that device; for a gateway connector, every device it was approved for. A device named twice, as by its name and its ID, runs it once, and one named by its ID, or as `p1`, is reported by its name. Up to 8 run at once, each with the call's `timeoutMs`. Each peer has 10 seconds to answer before its command is sent, and 5 seconds past its `timeoutMs` to say how the command ended, so a peer that stops answering holds up none of the others; once all are done, the call closes its connections, which ends a command still running. With `timeoutMs: 0` there is no deadline: the call waits for each peer as long as its link answers, and a link gives up on a device that stops answering within 45 seconds. Each peer gets the same `run` call as one peer does, under the `shell` grant it gives, and writes its own audit line, so nothing new is granted. `results` holds, for each peer it ran on, by name, what a call for one peer returns. The peers it ran on share the output one peer's result holds, 60,000 characters: each stream is shortened to 30,000 characters, or less when it ran on more than two (7,500 with four), and a note says when that cut any. A peer it did not run on takes no share. `notes` has a line for each peer it did not run on, with what to run: one not linked or not answering, one that refuses or lacks `shell`, with the `cns peer grant` to run there, one whose cns is too old for `secrets`, one whose connection was lost, and one whose command did not end 5 seconds past its `timeoutMs`. That happens when the peer stops answering, or when a process the command started in the background keeps its output open: redirect that process's output to a file, or start it with `start_session`. `secrets` goes with `"all"`, as each peer opens its own copies; `env` goes only with peers named, as `cns run --all` refuses `--secret`, so its values reach only those. A call with `peer`, or with neither, returns one peer's result as before. Through the gateway, a connector added before 2.39.0 does not see `peers`: once the gateway is redeployed, remove the connector and add it again.

With several peers connected, `list_sessions` without `peer` is `cns sessions` for agents: it asks every peer the server may reach, as `find_files` does (for `cns mcp`, every device linked to its daemon and every one paired with this device; for a gateway connector, every device it was approved for), up to 8 at a time, each within 10 seconds, with the `ptySessions` call that lists one peer's, under each peer's own `sessions:list` grant, so it adds no grant. `sessions` then gives each session its `peer`, `listed` the peers that answered, and `notes` a line for each peer not listed, with what to run: one that, as saved here, does not grant `sessions:list` (not asked), one that refuses, and one that is not linked or does not answer. A peer whose answer is not a session list, or lists more than 64 sessions, is not listed either, with the note `PEER: not listed: its answer was not a list of at most 64 sessions`, and counts as one that did not answer; a peer's refusal is cut to 300 characters. `read_screen` and `send_keys` without `peer` then use the one peer that runs a session by that `name`, by `cns screen NAME`'s and `cns keys --to NAME`'s rule, and say which in their text and in `peer`. When several do, or none does, they fail, naming each peer and the call to make with `peer`, or which peers were asked and which did not answer. A peer that may run one too, but hides its list, is one that, as saved here, does not let this server list its sessions but lets it control them (for `send_keys`) or view them (for `read_screen`), or, where its grants are not known, as through the gateway, one that refused to list them. `send_keys` types into a session, so it then fails, typing nothing, as `cns keys --to NAME` does; `read_screen` uses the one listed. A peer that did not answer, or is not linked, does not stop either: their `note`, in the text and in structured content, names it, as the name was not checked there. `kill_session` and `start_session` still take `peer`. With `peer`, or with one peer connected, all four answer as before. The gateway's audit line for a call that found its device by name names that device.

The file tools take paths in the peer's own syntax. A relative path starts from `--cwd`, else the peer user's home, and `~` means that home. `read_file` refuses binary files and returns at most 30,000 characters per call. These tools need the `files` grant (`cns peer grant NAME files` on that device); without it they fail with a permission error, while `run_command` only needs `shell`. The skill tools need `skills` or `files`.

`find_files` is `cns find` for agents, with its code: given `pattern`, by `cns find`'s rules, it searches the peers at once, up to 8 at a time, each with the `files` grant's `glob` and `stat` calls, so it adds no grant, and returns the matches newest first, each with its `peer`, absolute `path`, `size` and `modified` time, to pass to `read_file` or `copy_files`. `peers` names the peers to search; without it, `cns mcp DEVICE` searches that device, `cns mcp` every device linked to its daemon and every one paired with this device, and a gateway connector every device it was approved for, whether or not each answers. As with `cns find`, a device that, as saved here, does not let this one use its files is not asked unless named: one line in `notes` names those devices, with the grant to give. `folder` is `cns find`'s `--in`: a relative path starts at the peer user's home, which is searched by default. `timeoutMs` is how long each peer has, 10 seconds by default. As with `cns find`, at most 200 files come from a peer and 1000 are listed, and each peer that cannot be reached, refuses, lacks `files`, runs a cns too old to search, has no such folder, or does not answer in time gets a line in `notes` with what to run, while the others are listed. Through the gateway, a connector added before 2.37.0 has no `find_files`: once the gateway is redeployed, remove the connector and add it again to get it.

`copy_files` moves files between peers without their bytes passing through the agent: it is the copy `cns cp STUDIO:PATH NAS:PATH` makes, with both ends on peers, so the bytes go from one peer to the other through the `cns mcp` process (or the gateway, for a connector), never over a pairing of the two devices with each other. It takes `sourcePeer`, `source`, `destinationPeer`, `destination` and `recursive`, with `cns cp`'s rules for a destination that is a directory or ends with `/`, and `noTargetDirectory` for `cns cp -T`'s. It needs the `files` grant on both peers, as the other file tools do; it adds no grant. Where the copy's path exists it copies nothing, unless `overwrite` is true: then a file there is replaced, and a folder is merged into the one there, its files of the same name replaced and its others kept. Unlike `cns cp`, it follows no link: a source that is a link, a link in a folder, and a file or folder at the destination that is a link, as in a merge, are skipped and listed in `skipped`. Each file is written to a `.NAME.cns-part` beside NAME and renamed into place once whole. After the copy, each peer hashes its own file with `hashFile`, and the result lists up to 100 files with both SHA-256s, by path; `files` counts them all. A peer on a cns from before 2.22.0 cannot hash, and its files show `hash not available: NAME runs an older cns`, rather than being read back. A call stops after `timeoutMs` (5 minutes by default, at most an hour), keeping a file cut short as its partial copy. Its error names the `copy_files` call and the `cns cp` that finish the copy where it went, continuing the partial copies: for a folder under its own name, a copy into the folder that holds it; for one under a new name, a copy to the folder itself with `noTargetDirectory` (`-T`), so a retry never nests the copy inside the first. A longer copy belongs to `cns cp`, which also waits for a dropped link. Through the local daemon, the daemon must run a cns with `copy_files`; an older one gives the `cns daemon restart` to run. Through the gateway, one call copies at most 128 MiB, a file that grows past that while it is copied is stopped, and two copies run at once for the whole gateway ([gateway/README.md](gateway/README.md)). A connector keeps the tools it was approved for, so one added before 2.26.0 has no `copy_files`: once the gateway is redeployed, remove the connector and add it again to get it.

`secrets: ["API_KEY", "work:TOKEN"]` on `run_command` or `start_session` names mesh secrets that the peer itself holds, as a member of their mesh. The peer opens its own copies and sets them as the program's variables, as `cns secret run --only` does there, so the values never pass through `cns mcp`, the gateway or the agent's results, unless the program prints them; then the peer puts `<concealed by cns>` in their place in `run_command`'s output, though not on a session's screen ([Concealing values in output](#concealing-values-in-output)). It needs what the call needs anyway (`shell`, or `sessions:create` for a session), with which a program could read the secrets on that device already, so no grant changes. `list_secrets` needs `shell`. The peer needs cns 2.3.0 or later; an older one refuses before starting anything. There are no tools to print, set or remove a secret: keep a secret off devices agents use with `cns secret set --device`.

`cns mcp --env GITHUB_TOKEN,NPM_TOKEN` (or `CNS_MCP_ENV`) offers variables of the `cns mcp` process itself, such as ones the MCP client's configuration sets, to the same tools: `env: ["GITHUB_TOKEN"]` sets it, with its value there, for the program on the device, and the agent never sees the value unless the program prints it, and then as `<concealed by cns>` in `run_command`'s output. Only the names listed are offered, and the tool's schema lists them; without `--env`, there is no `env` argument. The gateway has no environment of its own to pass on, so it offers `secrets` only.

By default the client starts `cns mcp` and talks to it over stdin and stdout. With a device's name, `cns mcp studio`, the tools use that paired device, reaching it for each call as `cns run` does: over the local daemon's link to it, or a connection of their own. Without one (`--state PATH` names another daemon) they use the devices linked to this device's daemon, chosen by name in each call, which suits devices that only link out to yours. `--cwd PATH` (or `CNS_CWD`) sets the working directory for calls that do not pass `cwd`.

```sh
claude mcp add cns -- /absolute/path/to/cns mcp build-box
codex mcp add cns -- /absolute/path/to/cns mcp
```

Cursor reads `.cursor/mcp.json` or `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "cns": { "command": "/absolute/path/to/cns", "args": ["mcp"] } } }
```

`--http PORT` serves Streamable HTTP at `http://127.0.0.1:PORT/mcp` instead. Every request must carry `Authorization: Bearer TOKEN`, where `TOKEN` is `CNS_MCP_TOKEN` (32 or more characters). Without `CNS_MCP_TOKEN`, a random token is printed at startup and changes on each start. Requests from browsers (any `Origin` header) and loopback requests naming another host are refused. `--http-bind ADDRESS --allow-remote` serves beyond loopback over unencrypted HTTP; use it only on a trusted LAN or VPN.

```sh
export CNS_MCP_TOKEN=$(openssl rand -hex 32)
cns mcp studio --http 47382 &
claude mcp add -t http -H "Authorization: Bearer $CNS_MCP_TOKEN" cns http://127.0.0.1:47382/mcp
codex mcp add cns --url http://127.0.0.1:47382/mcp --bearer-token-env-var CNS_MCP_TOKEN
```

The server speaks MCP 2026-07-28 and serves 2025-era clients too. Over HTTP, a 2025-era client gets a protocol session so that its cancellations reach its calls; the server keeps no events for it to resume from, so a dropped response also cancels its call. Up to 64 sessions can be open; past that the longest-idle one is closed, and a session idle for an hour is closed too. The server connects to the device or daemon for each call and closes the connection when the call ends. Cancelling a call, or a client disconnecting, therefore kills its command and ends its screen wait; named sessions keep running. Through a daemon, cancelling a command needs the daemon and the peer to run a `cns` with this server; with older ones the command runs until it ends. While a long call runs, the server reports elapsed time to clients that ask for progress. Clients impose their own tool-call time limits, for example Codex's 300-second default `tool_timeout_sec`, so pass `until` and `waitMs` rather than waiting indefinitely. A device sees each call as a short-lived connection, but the MCP server refuses its requests: it never gives a device a shell on the MCP server's machine.

### Remote agents: the gateway

For agents in a remote environment, such as Claude on the web, Claude Desktop or Claude Code in the cloud, deploy the gateway in `gateway/` to your Cloudflare account and add `https://gateway.cns.nothuman.work/mcp` as a custom connector. The gateway is itself a paired device: each device pairs with it (`cns pair` there, `cns gateway pair CODE` on a device you own) and grants it what it chooses (it asks for `all` by default, and `--grant` there gives less), and the gateway reaches it through the relay over an end-to-end link, so no device is exposed. Connectors sign in with OAuth; the sign-in page shows a code, and nothing is granted until you run `cns gateway approve CODE` on one of your devices, choosing the devices (all by default, which includes devices paired with the gateway later) and tools (`--tools read` for tools that change nothing). `cns gateway grants`, `revoke` and `log` list connectors, stop one at once, and show the calls they made. Setup and the security model are in [gateway/README.md](gateway/README.md).

## Pi extension

The Pi extension in `pi/` runs [Pi](https://pi.dev)'s own tools on a cns host: while Pi is attached, `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` and `!` commands work on that host's files and shell. `/cns attach HOST` sends the tools to a paired device, reached over its encrypted link within its grants, and `/cns up` (or `CNS_UP=1`) starts Pi's machine's daemon so paired devices can link to it. Nothing falls back to Pi's machine when a host goes away. [pi/README.md](pi/README.md) documents its use; it is also the npm package's README.

```sh
pi install npm:@nothumanwork/pi-cns
```

The npm package is self-contained: the extension bundled for Pi on Node.js or Bun, cns bundled as `cns.js`, and Bun for each platform as an optional dependency, of which npm installs only this machine's. Bun runs `cns.js` without reading `.env` or `bunfig.toml` from Pi's working directory.

```sh
bun run build:pi                  # dist/pi-package
cd dist/pi-package && npm publish
pi -e ./pi/index.ts               # or run the extension from this checkout, with cns or bun on PATH
```

## TypeScript client

`sdk/typescript` is a typed client for cns, generated from cns's own commands. Each command is an object named by its path, with an `exec` method that takes the command's operands and then its options, runs the `cns` executable and resolves to its output and exit status. [sdk/README.md](sdk/README.md) documents its use; it is also the npm package's README.

```sh
npm install @nothumanwork/cns-sdk
```

```ts
import { Cns } from "@nothumanwork/cns-sdk"; // in this checkout: "./sdk/typescript/index.js"

const cns = new Cns(); // or new Cns("/path/to/cns")
const status = await cns.run.exec({ device: "studio", command: ["git", "status", "--short"] }, { cwd: "/srv/app" });
if (!status.ok) throw new Error(status.stderr);
console.log(status.stdout);
```

- **The npm package.** The client compiled to ES modules for Node.js 20 or later and Bun, with its types, and no dependency. It does not contain cns: it runs the `cns` on `PATH`, or the one at the path it is given. Its version is that of the cns whose commands it was generated from.
- **Generated, not written.** `cns --usage-spec` prints the commands as a usage spec, kept in `sdk/cns.usage.kdl`, and `usage generate sdk` writes the client from it. After changing a command, an option or an operand, run `nix develop -c bun run build:sdk`; a test fails while `sdk/` is out of date. The flake's `usage` is nixpkgs' with the fixes in `nix/usage-sdk.patch`, without which the client does not compile.
- **Other languages.** In `nix develop`, `usage generate sdk --language python --file sdk/cns.usage.kdl --output DIR` writes a Python client from the same spec. It is not kept or tested here.

```sh
nix develop -c bun run build:sdk  # write sdk/ again from cns's commands
bun run build:sdk-package         # dist/sdk-package
cd dist/sdk-package && npm publish
```

## Build and distribute

The compiled executable contains its JavaScript runtime and dependencies. Copy the executable built for the destination OS and architecture to that machine; **Bun, Node.js, source files and `node_modules` are not needed at runtime**. Linux/macOS need Bash and the platform's normal system libraries; Windows uses its built-in Windows PowerShell.

To build from source, install Bun 1.4.4 and run:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
./dist/cns --help
```

On Windows the output is `dist\cns.exe`. For development, `bun run start --help` runs the same CLI from source. Compiled builds disable automatic `.env` and `bunfig.toml` loading from the working directory.

Bun also supports cross-compilation; for example:

```sh
bun run build --target=bun-linux-arm64 --outfile=dist/cns-linux-arm64
bun run build --target=bun-linux-x64-baseline --outfile=dist/cns-linux-x64
bun run build --target=bun-windows-x64 --outfile=dist/cns.exe
```

Cross-compilation may download a target runtime. Build for the destination's OS, CPU architecture and libc; a macOS binary cannot run on Linux. Standard Linux targets use glibc; Alpine needs a musl target such as `bun-linux-x64-musl`. Cross-compiling alone does not establish runtime compatibility.

### Nix

The flake supports x86_64 Linux, aarch64 Linux and Apple Silicon macOS:

```sh
nix build
./result/bin/cns --help
nix run . -- up
nix develop
nix flake check
```

`nix develop` opens a shell with the pinned Bun and the [usage](https://usage.jdx.dev) CLI, which reads what `cns --usage-spec` prints and writes the [TypeScript client](#typescript-client). `nix build .#usage` builds that `usage` alone.

Interactive shells also start the [landing page](site/README.md) with live reload and print its Portless URL. Use `nix develop .#site` for just the website or `CNS_SITE_AUTOSTART=0 nix develop` to skip startup. Run `cns-site stop` to stop the background server. `nix build .#site` puts the static site in `result/`.

To install it from GitHub without a checkout:

```sh
nix profile install github:thehumanworks/capnshell
nix run github:thehumanworks/capnshell -- up
```

In a flake configuration, add `inputs.capnshell.url = "github:thehumanworks/capnshell";` and use the package (`capnshell.packages.${system}.default`, or `pkgs.cns` with `capnshell.overlays.default`), or a module that also runs the daemon as a service:

```nix
# Home Manager: a systemd user service on Linux, a launchd agent on macOS
imports = [ inputs.capnshell.homeModules.default ];
services.cns.enable = true;

# NixOS: a system service, started at boot, running as one user
imports = [ inputs.capnshell.nixosModules.default ];
services.cns = { enable = true; user = "alice"; };
```

Both modules install `cns` and take `bind`, `port`, `stateFile` and `environment` like `cns up --install`; the NixOS one also takes `openFirewall` and `path`. They create the device's identity on first start; pair as usual with `cns pair`. Commands paired devices run get the service's `PATH`, which lists the user's Nix profiles and the system's packages, not a login shell's. The built-in relay requires no configuration. Do not put secrets in `environment`, which ends up readable in the Nix store. The Home Manager service has the name and state file `cns up --install` uses, so `cns up` starts it after `cns stop`, and Home Manager keeps it at the current package's path across upgrades; don't also run `cns up --install`. `cns daemon restart` restarts the Home Manager service through systemd. The NixOS service is managed with `systemctl` (`systemctl restart cns`, `journalctl -u cns`): `cns stop` stops it until it restarts, `cns up` would then start a second daemon outside it, and `cns daemon restart` refuses it.

The default package/app is also available as `cns` (and the legacy flake attribute `capnweb-shell`). The package contains the executable with an absolute Nix-provided Bash path; it does not require or install a source checkout. Distribute Nix builds through Nix because their runtime libraries may reference the Nix store.

### Relay TLS trust in services

If direct connections cannot reach a device, pairing and commands automatically try its relay. The target daemon must first register there: `cns status` should say `Relay: ... (registered)`. Merely listing a relay address in an invite does not prove registration succeeded.

A service can fail to register even when the same executable works in a terminal: systemd, launchd and Task Scheduler do not read the login shell's environment. This matters on networks that use a private CA or TLS inspection. Check `journalctl --user -u cns` (NixOS system service: `journalctl -u cns`; macOS and Windows: `~/.cns/service.log`). Registration failures now include the underlying TLS/network error; identical errors are suppressed until the reason changes or registration succeeds. `unable to get local issuer certificate` means the runtime could not verify the certificate chain—not that direct-address fallback needs disabling.

- `cns up --install` preserves `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR` when set. Reinstall from the updated executable to apply this to an existing service. A Windows scheduled task takes no environment from the shell: set them for your account with `setx`, then `cns daemon restart`.
- The **NixOS module** defaults `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE` to `security.pki.caBundle`, including configured system roots.
- The **Home Manager module** copies those three CA variables from `home.sessionVariables` when declared. `services.cns.environment` overrides them; for example, `services.cns.environment.NODE_EXTRA_CA_CERTS = "/etc/ssl/certs/ca-certificates.crt";` uses an existing Linux system bundle for this service only.

Use an existing trusted CA bundle, keep certificate verification enabled, and scope any extra configuration to cns. Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`. After updating and restarting the service, wait for `registered`, then generate a **fresh** `cns pair` invite: a restart invalidates outstanding invites. [The relay verification report](docs/verification/2026-11-09-relay-trust.md) records the reproduced failure and end-to-end tests.

### Releases

Pushing a tag `vX.Y.Z` that matches `package.json`'s version runs `.github/workflows/release.yml`: it builds `cns` on each platform it ships for, runs it there, and publishes the release with one archive per platform and `SHA256SUMS`. Run the workflow from the Actions tab with an existing tag to rebuild that release's assets.

`MIN_RELAY` and `MIN_GATEWAY` in `src/worker-versions.ts` are the oldest relay and gateway this cns works with, which `cns doctor` compares the Workers with (see [Upgrading](#upgrading)). Raise one to the release's version when the release changes code in that Worker that cns relies on: `relay/` or `src/relay-hub.ts`, which the relay bundles; `gateway/` or the `src/` code the gateway bundles; as with a new path, message, tool or admin action, or a changed protocol. Then deploy that Worker. A release that changes neither, or only hardens a Worker against what cns never sends, leaves them as they are, so it never asks anyone to redeploy. A test keeps them plain versions, no newer than `package.json`'s.

`flake.lock` pins nixpkgs; `bun.lock` pins JavaScript dependencies. Nix fetches production dependencies in a fixed-output derivation and builds/tests offline. When production dependencies change, update the hash in `nix/package.nix` using `lib.fakeHash` and the hash reported by Nix; then rerun `nix flake check`.

## Security

A paired device can do on this one what it was granted, as the user running the daemon: `shell` and `sessions:create` amount to running any command, `skills` reads only `~/.agents/skills`, without its hidden files, `port:N` reaches only that port on localhost, and `proxy` reaches every TCP port of the hosts on this device's private local networks, but not this device itself. Pairing, `cns mesh join` and `cns mesh token` let the other side use `all` unless `--grant` or `--allow` says less: give less to a device that does not need it all, and take it back with `cns peer revoke` or `cns mesh allow`. A member of a mesh this device joined can do what `cns mesh allow` lets members do here (see [Meshes](#meshes)), and can read the secrets set for every member of that mesh (see [Mesh secrets](#mesh-secrets)). Only paired devices that authenticate with their identities can connect, and every link is encrypted end to end (see [Paired devices](#paired-devices)), so the daemon listens on every interface by default; `--bind` narrows it. Browser-origin WebSocket requests are rejected. A paired device's daemon that this device lets use something learns this device's network cards over their link, for `cns wake`: each MAC address with its IPv4 address and prefix on a local network, whichever addresses `--bind` listens on. That grants it nothing more; one command's connection, a device granted nothing and the cns gateway, which never opens a daemon link, learn none.

The `files` grant does not reach this device's cns configuration folder (`~/.cns`, or `CNS_CONFIG_DIR`), which holds its private key, its pairings and its secrets. Every file operation a paired device asks for here (read, write, list, stat, hash, search, mkdir, rename, move, and the partial files of `cns cp` and `cns mount`) is refused with `Permission denied` (exit status 4) when its real path is that folder or inside it, whatever links or letter case the path takes to get there, and so is a rename or move of the folder, of anything in it or of a folder that holds it, or into it. Each refusal is in the audit log. A copy, search or drive of a folder that holds it, such as a home folder, passes over it. This is about cns's own folder only. A device with `files` still reads and writes everything else your user can, including files that run code later, such as shell startup files and LaunchAgents, and that code can read the key; `shell` runs any command. What you do yourself is not a granted file operation and is not restricted: `cns cp` of your own files, your commands. A hard link to one of the folder's files that you made elsewhere is not covered, nor is the daemon's state when `--state` or `CNS_CONFIG_DIR` puts it outside the folder. [docs/adr/0029-local-secret-reads-and-the-files-grant.md](docs/adr/0029-local-secret-reads-and-the-files-grant.md) has the design.

A one-off code from `cns serve` lets whoever holds it run one command of their choosing as the serving user, once the person at `cns serve` allows it, or at once with `--yes`. Show the code only to the device it is meant for, and read the command before you allow it.

A code from `cns secret send` gives the secret to the first machine that types it. Show it only to the person it is for. If `cns secret send` says it handed the secret over and that person has nothing, someone else took it: change the secret at its source.

Daemon control uses authenticated Cap’n Web RPC on a separate loopback endpoint, with its token in private local state. Keep the state directory private. Commands queued with `cns run --when-online` or `--at` wait there in plain text, never with a secret's value, and reach only the identity they were queued for, with what it grants when they run. Peer selection prevents accidental routing; it is not an authorization boundary or sandbox.

`cns mcp` gives every MCP client that can reach it shell access as the peers' users. Its tool annotations mark commands and keys as destructive, which some clients use to ask for approval, but annotations are hints, not a sandbox. Over stdio, the client that starts it is trusted. Over HTTP, the bearer token is the only authentication; loopback binding is not an authentication boundary, because any local process can connect. Keep the token secret, and do not combine `--allow-remote` with untrusted networks: plain HTTP sends the token in the clear. It is a static token, not MCP's OAuth authorization.

## Verification

```sh
bun run typecheck
bun run test
bun run test:compiled
```

Tests bind the IPv6 loopback address where the machine has one and `127.0.0.1` otherwise, so they also run in containers without IPv6. The Bun version is pinned, and a pre-commit hook rejects changes that break the pin. Run this once in a checkout to install it, with the tools in `mise.toml`:

```sh
mise install
lefthook install
```

The rules cns must keep whatever happens (a secret's value is never shown, a one-time code is used once) are written as [Quint](https://quint-lang.org) models in [specs/](specs/README.md) and checked by a model checker, which visits every state a model can reach:

```sh
bun run verify:specs            # every model: typecheck, scenarios, exhaustive check
bun run verify:specs protect    # one model
```

`mise install` brings quint and the Java it needs; `nix develop` does too. Tests named `*.spec.test.ts` replay the models' runs in `specs/traces/` against the code, and need neither. [docs/adr/0026-formal-rules-in-quint.md](docs/adr/0026-formal-rules-in-quint.md) says what this does and does not prove.

The hook runs `ast-grep scan . .github`. The rules in `lint/rules` check that every file stating Bun's version agrees, that Nix builds with `nix/bun.nix` and that CI reads the version from `package.json`, and that no `cns` command lets its terminal answer a session's terminal queries. The Tests workflow runs the type check and the tests on Linux for pull requests that change code; the terminal tests run only on POSIX systems, so the weekly Windows run does not cover them.

Tests exercise pairing, grants and links between devices, target selection, disconnect isolation, reverse calls during one-shot commands and PTY sessions, output/exit-status handling, PTY input, sizing, hang-up, timeouts and flow control, rendered screens and scrollback, named sessions across connections and CLI calls (keys, waits, attach redraws, detach, kill and limits), PTY proxying through the daemon, streaming commands with flow control and cancellation (also through the daemon), file operations and their validation, copies that continue after their link drops (here to a device, back, device to device, over the daemon's lent link, and when run again here and on a device, against one on an older cns, after Ctrl-C and after a source that grew), partial copies that are not trusted, are another user's or not put in place, two copies to one file at once, commands refusing every reverse call, process cleanup, connection limits, daemon attachment, startup races and stale-state recovery. MCP tests drive `cns mcp` with the official SDK client over stdio and HTTP, in both protocol eras: every tool, tool errors, cancellation and disconnects killing commands and freeing screen waits, 2025-era session limits, HTTP authentication, origin and host checks, calls beyond Bun's idle timeout with progress, daemon peer selection and the refusal of reverse calls. The Pi extension tests run Pi's agent sessions with a scripted model against paired devices and the daemon: each tool and `!` on a host, results matching Pi's local tools for `grep`, `find`, `ls` and `read`, images, aborts and timeouts stopping the host's command, long commands, sessions sharing one daemon and attaching to its peers, `CNS_UP`, `/cns stop`, lost hosts and failed startup attachments blocking every tool, and continued sessions attaching again. The package tests build the npm package, install it beside a Bun package, and drive it in Pi processes in RPC mode, on Node and with the installed `pi` when there is one, with neither `bun` nor `cns` on `PATH` and hostile `.env` and `bunfig.toml` files where the daemon would read them. The compiled suite additionally tests the executable outside its checkout without a JavaScript runtime on `PATH`.
