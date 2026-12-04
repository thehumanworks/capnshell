---
name: cns-rex
description: Connect the Rex app (macOS, Windows, iPhone) to a Rex server on another of the user's devices through cns forward and Tailscale Serve, with no inbound port, VPN or public URL - find or add a loopback listener on the server, keep a forward to it on a free local port, publish that port on the tailnet with Tailscale Serve on a free HTTPS port, and add the https://...ts.net:PORT URL as a Rex remote host, which then works on every device including the phone. Use when the user wants Rex on a machine behind a firewall, NAT, a corporate network or WSL, asks how to add such a machine to the Rex app or reach it from a phone, or a Rex host reached through cns gives 502, 404, connection reset, the wrong account or "waiting for the link".
---

# Rex through cns forward and Tailscale Serve

The Rex app talks to a Rex server over HTTP and WebSockets. cns carries that TCP connection to
a server that accepts no inbound connections, and Tailscale Serve on CLIENT gives it one HTTPS
address for every device:

```text
Rex app, any device -> https://CLIENT-NAME.TAILNET.ts.net:SERVE   Tailscale Serve on CLIENT
                    -> 127.0.0.1:LOCAL on CLIENT                   cns forward
                    => link, direct or via the relay
                    -> 127.0.0.1:PORT on SERVER                    the Rex server
```

- SERVER runs the Rex server. CLIENT is an always-on machine on the tailnet that runs this
  device's cns daemon (`cns up`) and keeps the forward. Use the names `cns peers` shows.
- Why cns rather than a public tunnel: it carries raw TCP, so the WebSocket compression the Rex
  app relies on survives (behind a proxy that drops it, such as a Cloudflare Quick Tunnel, the
  app reconnects in a loop with close code 1009); the address never changes; and only a paired
  device with the grant gets in, where a tunnel URL is an anonymous shell for whoever finds it.

Run the checks, the forward and the Tailscale Serve entry yourself: they only add to CLIENT,
and Serve answers the tailnet alone. Leave pairing, grants and changes to a server's Rex setup
to the user, or ask first: give them the commands below. Never stop or change a forward or a
Tailscale Serve entry this task did not create: other hosts and phones depend on them. Never
use `tailscale funnel`, which would put the server's anonymous shell on the public internet.

## 1. Look first

On CLIENT, see what is already taken:

```sh
cns doctor SERVER                                      # its OS and shell (win32/PowerShell, linux/Bash), and what it grants this device now
cns forward --list                                     # forwards the daemon keeps: LOCAL ports taken, and where each goes
tailscale serve status                                 # SERVE ports in use, and the LOCAL port each proxies
lsof -nP -iTCP:LOCAL -sTCP:LISTEN                      # empty when LOCAL is free here
```

`cns doctor` tries every saved address, 10 s each: a few `unreachable` lines (VPN, Hyper-V or
WSL adapters) are normal, and one `ok` line is enough. `cns forward --list` shows only forwards
kept with `--keep`; one running in a terminal shows up in `lsof` alone. A `Warning: client
version ... != tailscaled server version` line from `tailscale` is harmless. If `tailscale
status` says Tailscale is not running or logged in, tell the user, do steps 1 to 4, and add
`http://127.0.0.1:LOCAL` on CLIENT alone in step 6.

Reuse what exists rather than adding a second one: if `cns forward --list` already has SERVER
and PORT, check it as in step 4; if `tailscale serve status` already proxies that LOCAL, check
that URL as in step 5.

On SERVER, find Rex listeners. Commands run in SERVER's shell: on Windows that is PowerShell,
so inside `cns run SERVER -n -- '...'` give PowerShell strings in double quotes (`-n` closes
stdin, which a remote command never needs here).

```sh
cns run SERVER -n -- 'ss -ltnp | grep -E "rex|:729[0-9]\b"; rex version'     # Linux, WSL
cns run SERVER -n -- 'Get-NetTCPConnection -State Listen | Where-Object { (Get-Process -Id $_.OwningProcess).ProcessName -eq "rex-server" } | ForEach-Object { "{0} port {1}" -f $_.LocalAddress,$_.LocalPort }'
cns run SERVER -n -- 'Get-NetTCPConnection -State Listen -LocalPort PORT -ErrorAction SilentlyContinue | ForEach-Object { "{0} port {1} {2}" -f $_.LocalAddress,$_.LocalPort,(Get-Process -Id $_.OwningProcess).ProcessName }'
```

The second and third are for Windows: the Rex server's ports, then who owns one port (no output
means it is free). Read the result:

- A `rex` (Linux) or `rex-server` (Windows) process already listens on TCP: use its port as PORT
  and go to step 3. On Windows, the Rex app starts that server, and its command line shows the
  flags: `cns run SERVER -n -- 'Get-CimInstance Win32_Process | Where-Object Name -eq rex-server.exe | Select-Object ProcessId,CommandLine | Format-List'`.
  An address of `0.0.0.0` or `::` means every network: tell the user that anyone who reaches
  that port gets a shell, and that cns needs no more than `127.0.0.1`. Changing it is theirs
  to do.
- On Windows, `wslrelay` on `127.0.0.1` port N is a WSL distro's listener, which WSL relays to
  Windows. A forward to the Windows device at N reaches that distro's Rex, not Windows'. For
  the distro's Rex, forward to the distro's own cns device instead, and make no second forward
  through Windows.
- No Rex listener: step 2.

## 2. A loopback listener on SERVER

Only when step 1 found none. Rex accepts TCP only with `--allow-anonymous`, which gives every
caller a full shell as the account that runs Rex, so bind it to 127.0.0.1 and let cns decide
who reaches it. Pick a PORT that step 1 showed free; 7297 is Rex's usual one.

- Linux, by hand, as the account whose shell the user wants (never root):

  ```sh
  rex server start --extra-listen http://127.0.0.1:7297 --allow-anonymous   # detached
  ```

  `rex server start` leaves a running server's settings alone: `rex server stop` first (it
  saves the sessions, and the next start restores them). `rex server run` does the same in the
  foreground.
- NixOS or home-manager with the rex flake's module, a systemd user service named `rex`:

  ```nix
  services.rex = {
    enable = true;
    extraListen = [ "http://127.0.0.1:7298" ];
    allowAnonymous = true;
  };
  ```

  Then `loginctl enable-linger` once, so it runs with no one logged in. A switch never restarts
  a running server; `systemctl --user restart rex` does, and ends its sessions.
- Windows: the Rex app already runs the account's server on a named pipe, so `rex server run`
  fails with `server endpoint is already in use at npipe:... Access is denied`. Do not start a
  second one: the app decides that server's listeners.
- WSL: a distro is a device of its own for cns (its own daemon) and for Rex. WSL2 distros share
  one network stack, separate from Windows in NAT mode, so pick a port that is free in every
  distro and on Windows, such as 7298 when Windows has 7297. If `rex` there is a wrapper for
  the Windows `rex.com`, `rex server run` fails with `Unix server endpoint ... must contain an
  absolute path`: use the native Linux rex.

Check on SERVER that Rex answers: `rex -S http://127.0.0.1:PORT whoami`, or `curl -s -o
/dev/null -w '%{http_code}\n' http://127.0.0.1:PORT/` on Linux and `curl.exe -s -o NUL -w
"%{http_code}" http://127.0.0.1:PORT/` on Windows (plain `curl` there is PowerShell's
`Invoke-WebRequest`). `404` means Rex answers; it serves only its API paths.

## 3. Pair and grant

Skip this when `cns doctor SERVER` says this device may use its `shell`: that reaches every
port. (`cns peers` shows what was granted at pairing; `cns doctor` asks the device now.) For a
device not paired yet, the user runs these, in order, and grants the port alone:

```sh
cns pair --grant none --name CLIENT           # on SERVER: shows a code and waits
cns pair CODE --name SERVER --grant none      # on CLIENT: SERVER may do nothing here
cns peer grant CLIENT port:PORT               # on SERVER: CLIENT may reach that port only
```

## 4. Keep the forward on CLIENT

Run it on CLIENT. Run on SERVER by mistake, it says `waiting for the link to SERVER` and never
listens where Tailscale Serve looks.

Choose LOCAL that is in none of step 1's lists: not kept by `cns forward --list`, not proxied
by `tailscale serve status`, and empty in `lsof`. Taking the next free port from 17297 upward
keeps them together.

```sh
cns forward SERVER PORT --local LOCAL --keep
cns forward --list                                                    # listening, via a direct link or via the relay
rex -S http://127.0.0.1:LOCAL whoami                                  # acting as ACCOUNT ... instance: ID
cns run SERVER -n -- 'rex -S http://127.0.0.1:PORT whoami'            # the same instance: ID
```

The two whoami must show the same `instance:`, and `acting as` the account you expect, such as
`AD\user` for a Windows server or the Linux user for a distro's. A forward to the wrong port
still answers `404` and whoami, only for another server. With no `rex` CLI on CLIENT, `curl -s
-o /dev/null -w '%{http_code}\n' http://127.0.0.1:LOCAL/` prints `404` when something answers,
`000` when nothing listens at PORT on SERVER.

To change where a forward made for this task goes, `cns forward --stop SERVER PORT` and keep it
again; a LOCAL another forward holds says `127.0.0.1:LOCAL is kept already`: choose another.

## 5. Publish it on the tailnet with Tailscale Serve on CLIENT

Choose SERVE that `tailscale serve status` does not list: `--https` on a listed port replaces
that entry and cuts off whoever uses it. Taking the next free port from 8884 upward keeps them
together; 443 and 8443 are often taken.

```sh
tailscale serve --bg --https=SERVE http://127.0.0.1:LOCAL     # tailnet only; stays until turned off
tailscale serve status                                         # https://CLIENT-NAME.TAILNET.ts.net:SERVE (tailnet only)
rex -S https://CLIENT-NAME.TAILNET.ts.net:SERVE whoami          # the same instance: as step 4
```

Without a `rex` CLI, `curl -s -o /dev/null -w '%{http_code}\n' URL` printing `404` shows Rex
answers there. Every tailnet device the Tailscale ACLs allow can now open the server's
anonymous shell: tell the user, with the URL.

## 6. Add the host in Rex

In the Rex app: File > Add Remote Host..., enter `https://CLIENT-NAME.TAILNET.ts.net:SERVE` and
press Return. Rex syncs hosts to every device that follows the same Rex home, so one host
serves the computers and the phone alike, as long as each is on the tailnet. Use the HTTPS URL
rather than `http://127.0.0.1:LOCAL`: that one works on CLIENT alone, since on any other
device `127.0.0.1` is the device itself, and iOS may refuse plain `http://`.

- `rex hosts list` shows the hosts the app already has. Two hosts may share a label;
  `rex hosts add LABEL URL` sets one, but an older `rex` CLI's host changes may not reach the
  app's list: confirm in the app. Remove a host with File > Remove Host....
- The host works while CLIENT is awake with its cns daemon running, and SERVER is online.

Give the user the URL, which account it acts as, and the `0.0.0.0` warning if step 1 found one.

## When it fails

| Symptom | Cause | Fix |
| --- | --- | --- |
| 502 from the tailnet URL | Tailscale reached LOCAL, and cns dropped the connection | Step 4's checks: the forward names the wrong device or port, or nothing listens at PORT on SERVER |
| The tailnet URL times out on one device | That device is off the tailnet, or the ACLs bar it | Turn Tailscale on there; the user checks the ACLs |
| `curl` to LOCAL prints `000`, or `connection reset by peer` | Nothing listens at PORT on SERVER | Steps 1 and 2 |
| whoami names another account, or another `instance:` than on SERVER | PORT on SERVER is another server's, such as a WSL distro's through `wslrelay` | Step 1's check of who owns PORT |
| `waiting for the link to SERVER` | The forward was made on the wrong machine, or SERVER is offline | Run it on CLIENT; `cns peers`, `cns doctor SERVER` |
| cns forward exits 4 | SERVER does not grant this device the port | The user runs `cns peer grant CLIENT port:PORT` on SERVER |
| `server endpoint is already in use at npipe` on Windows | The Rex app's server owns the pipe | Use that server (step 1) |
| `Unix server endpoint ... must contain an absolute path` on WSL | `rex` runs the Windows `rex.com` | Use the native Linux rex |
| `curl` on Windows asks for `SessionVariable` | PowerShell's `curl` alias | `curl.exe` |
| The Rex app reconnects in a loop, close code 1009 | A proxy in the path drops WebSocket compression | Reach the server through cns forward instead |

## What to expect

Measured with cns 2.36 and Rex 1.0 (`rex version`), through the relay to a server in a US
datacenter:

- Typing feels normal: keystroke echo about 12 ms above the plain network round trip, with
  more jitter.
- Terminal output runs at about 8 MB/s, `rex cp` and `rex forward` at about 1.7 MB/s, since
  cns keeps at most 256 KiB in flight per connection. A direct link is quicker.
- A silent link is dropped after 45 s. The Rex app reconnects and resumes the same session 1 to
  3 s after the link is back, and 2 to 3 s after a cns daemon restarts on either side. 16
  minutes idle is fine.
- A forward takes at most 32 connections; the Rex app used 2 for one window with one terminal.

## Undo

```sh
tailscale serve --https=SERVE off      # on CLIENT
cns forward --stop SERVER PORT         # on CLIENT
cns peer revoke CLIENT port:PORT       # on SERVER, by the user
```

Then remove the host in Rex, and the listener from SERVER's Rex setup.
