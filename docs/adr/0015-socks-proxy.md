# ADR 0015: A SOCKS proxy to a device's local networks

- Status: accepted. The owner chose option A: `proxy`, or `shell`.
- Date: 2026-11-29

## Problem

A NAS page, a router or a dev server on the home network is out of reach while you are away, and
`cns forward` cannot help, as it reaches only the home device's own localhost (ADR 0011).
`cns proxy studio` would open a SOCKS5 port here whose connections leave from studio, over the link
the two devices already hold, direct or through the relay.

## What every option shares

- **The command.** `cns proxy DEVICE [--local PORT]`, 1080 by default, listens on 127.0.0.1 only and
  speaks SOCKS5 with no authentication and CONNECT only: BIND and UDP ASSOCIATE get reply 7, and a
  SOCKS4 request is closed. Links, reconnects, exit statuses (3 not accepted, 4 not allowed,
  130/143/129) and stderr follow `cns forward`, whose loop is shared, not copied. `cns proxy` checks
  only the SOCKS syntax; the device decides every destination.
- **Local networks.** At each new connection the device reads `os.networkInterfaces()`, with no
  subprocess, on every platform. A network counts when its card is not internal, has a MAC address
  (tunnels such as utun, tun, wg and Tailscale have none, so most VPNs' networks do not count) and
  its address and prefix are private: IPv4 in 10/8, 172.16/12 or 192.168/16 with a prefix of 8 to 30
  bits, as `usable` in wake.ts; IPv6 in fc00::/7 with a prefix of /48 or longer. Not counted:
  link-local (169.254/16 means no network gave an address; fe80::/10 needs a zone SOCKS cannot
  carry), CGNAT 100.64/10, global IPv6, multicast, and each network's network and broadcast address.
  After connecting, the device checks that the socket's local address is on the card whose network
  holds the destination, and closes it before replying otherwise, so a VPN route that shadows the
  home prefix is refused. A network change applies from the next connection; open ones are left to
  TCP. `cns proxy` prints the networks the device counts when it starts and after each reconnect.
  - macOS: en0 counts with a private Wi-Fi address too; bridge100 (Internet Sharing, VMs) counts.
    macOS 15 and later may keep the daemon off the local network; the refusal says to allow it in
    System Settings > Privacy & Security > Local Network, as `cns wake` does.
  - Linux: docker0, br-* and virbr0 have MAC addresses, so the device's containers and VMs count.
  - Windows: Hyper-V's vEthernet and VirtualBox's host-only networks count, and so does a VPN
    adapter that has a MAC address (OpenVPN's TAP, some company clients) while it is connected.
  - WSL: with its default NAT networking the only local network is the one to the Windows host, so
    the home network is not reached. Run cns on Windows, or set `networkingMode=mirrored`.
- **The device itself.** 127/8, ::1, 0.0.0.0/8, :: and every address of the device's own cards,
  tunnels included, are the device: allowed only on a port `cns forward` could reach, every port
  with `shell` and N with `port:N`. IPv4-mapped and -compatible IPv6 are checked as their IPv4.
- **DNS.** `cns proxy` never resolves a name. One sent as a name (socks5h) crosses as text, at most
  253 characters of letters, digits, `-`, `_` and `.`, and the device resolves it with
  `dns.lookup(name, { all: true })`: its hosts file, the home router's names (fritz.box, nas.lan)
  and mDNS `.local`. A client that resolves here sends an address; IP literals work, home names fail.
- **Rebinding.** The rule applies to addresses, never names. Every address a name resolves to is
  checked, at most 8 allowed ones are tried in order, and the device dials the checked literal, so
  nothing resolves twice. A name that resolves only to public, loopback, own, CGNAT or NAT64
  (64:ff9b::/96) addresses is refused, and so are `localtest.me`, `2130706433` and `0x7f.1`, which
  land on 127.0.0.1. Under A and B no public page loads through the proxy, so none can rebind its own
  name to a home address and read the router's page.
- **Limits.** The forward stream's, unchanged: 64 KiB per call; 4 calls (256 KiB) unanswered per
  connection and 8 (512 KiB) per proxy, each end closing a connection that sends more, before the
  SOCKS reply too. At most 32 connections per proxy, counting those resolving or dialing; one more
  is closed unanswered, as a forward's is, with one stderr line. At most 32 names resolving per
  proxy: `dns.lookup` cannot be cancelled, so one that took too long keeps its place until it ends,
  and one more gets reply 1. The start line names the first 64 networks and how many more. A proxy counts as one of the 8 forwards a device holds on another. The SOCKS request must
  arrive within 10 s, and resolving and connecting take 10 s at most. No idle timeout and no byte
  quota, as for forwards: browsers close idle connections, and the 45 s heartbeat finds dead links.
- **Audit.** One `net.proxy` entry per proxy session: a start line, and an end line with
  `connections`, `bytesIn`, `bytesOut`, `refused` (a count) and `destinations` (the first 16
  distinct `host:port` reached). No line per connection; refusing the session is one line.
- **Wire.** One new call, `proxy()`, returning a handle with `networks()` and
  `connect(host, port, sink)`, which checks the grant again and returns the forward's
  `PortConnection`; `Tunnel`, `Flow` and `carry` are reused. Refusals map to SOCKS replies: 2 not
  allowed, 4 unreachable or not resolved, 5 refused. The relay, the gateway and pairing stay as
  they are.
- **Older cns.** A device without the call answers `'proxy' is not a function`, which becomes
  `studio runs a cns from before cns proxy; update it: cns upgrade studio`. The word `proxy` lives
  only in a direct pairing's record, given with `cns peer grant`: never in `all`, a pairing, a mesh
  file or member list, or a bot token, which `expandGrants` refuses as it refuses port words. A
  record that holds it gets `needs: ["proxy"]`, so a downgraded cns leaves that device out and says
  to update. An older cns here cannot read `granted()` with the word and keeps its saved list, which
  is only shown.

## Options

- **A. `proxy`, or `shell` (recommended).** `cns peer grant laptop proxy` on the device that has
  the network; `cns peer revoke laptop proxy` takes it. `shell` allows it too, with the same
  destinations, and a mesh's members use it with `shell`. The separate word adds a device that opens
  the NAS page without running commands, reading files or reaching studio itself; with `shell`
  alone, reaching the router means handing over all of studio. Trade-off: every device paired with
  `all` can proxy with no step, as it can forward. It gains no reach, since
  `cns run studio -- nc HOST PORT` reaches more, but that reach is now one browser setting away.
- **B. `proxy` only.** The same word and destinations; `shell` does not allow it. Trade-off: no
  pairing gains a proxy on upgrade, but devices that hold `shell` need a second word for nothing
  they could not reach already, which ADR 0011 rejected for ports.
- **C. `proxy` for local networks, `shell` for any host.** As A, and with `shell` the device is an
  exit to public hosts too, as `ssh -D` is: admin pages that allow only the home address, or
  browsing as from home. Trade-off: every `all` device gets an exit through the home connection, and
  a public page in that browser can rebind its own name to 192.168.1.1 and read the router's page,
  which the browser cannot see to stop, as the names resolve on the device.

## Can a paired device reach more than before?

- With `shell`, so with `all`: no, under any option. The proxy reaches a subset of what
  `cns run studio -- nc HOST PORT` reaches. ADR 0011's "a device is never a way into another
  machine" stays true of port words; it was never true of `shell`.
- With `port:N`, `files`, `skills` or `sessions:*`, as a mesh member without `shell`, with a bot
  token, or through the gateway (which offers no proxy tool): no, as none of these allows the call.
- With `proxy`: what the word says, TCP to hosts on studio's private networks; never studio itself
  outside the forward rules, and never a public address.
- One way it grows with no new grant: when studio joins another network, or brings up a VM bridge
  or a VPN adapter with a MAC address, that network is local then. The start and reconnect lines
  show it.

**A stolen laptop that holds `proxy` on studio**, with its cns key, reaches every TCP port of every
host on studio's home networks (the router's admin page, the NAS, printers, cameras) from anywhere,
through the relay if it cannot dial, behind whatever login those services ask. Not studio itself,
not the internet through it, no commands, no files. Studio's audit log shows each session and what
it reached. From any device that has `shell` on studio, `cns peer remove laptop --everywhere` runs
`cns peer remove --fingerprint FP --meshes` there: the key goes on studio's revoked list, its daemon
ends every link from the laptop (`forget`), which closes every proxied connection at once and writes
the end line, and `offerTo` refuses the next link. With no such device, the report says to run
`cns peer remove laptop` on studio and exits 4; until then the laptop keeps its access.

## End to end, option A

    studio$ cns peer grant laptop proxy
    laptop may use this device's: files, proxy.

    laptop$ cns proxy studio
    cns: SOCKS5 proxy on 127.0.0.1:1080 to studio's local networks (192.168.1.0/24, fd3c:9a1::/64), via the relay (Ctrl-C stops)
    cns: studio refused www.example.com:443: it resolves to 93.184.215.14, on none of the local networks there.

Firefox, best in a profile kept for home pages (about:profiles), as public pages are refused:
Settings > General > Network Settings > Settings... > Manual proxy configuration; SOCKS Host
`127.0.0.1`, Port `1080`, SOCKS v5, tick "Proxy DNS when using SOCKS v5", leave HTTP Proxy empty.
Then open `http://192.168.1.1` or `http://nas.local:5000`. From a shell:
`curl -x socks5h://127.0.0.1:1080 http://nas.local:5000/`, or
`ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p' admin@nas.local` (BSD nc, as on macOS).
After `cns peer revoke laptop proxy` on studio, the laptop prints `cns: studio no longer lets this
device use its local networks. To allow it, run on studio: cns peer grant laptop proxy` and exits 4.
`cns audit` on studio shows `laptop  net.proxy  ok  local networks: 57 connections, 3 refused`.

**Complexity: M**, about 600 lines of code and 700 of tests. New: `src/socks.ts` (greeting,
request, replies; ~150), `src/local-networks.ts` (the rule and prefix math, interfaces passed in;
~150), `src/commands/proxy.ts` (~120, with the link loop moved out of `commands/forward.ts`),
their tests and `src/proxy-e2e.test.ts`. Changed: `forward.ts` (dial a checked address),
`shell.ts` and `granted-shell.ts` (`proxy()`), `peers.ts` (the word, `needs`), `audit.ts` and its
table, `cli-program.ts`, completion, the README and the skills.

## Platforms

- **Linux** is tested end to end with real daemons (`src/proxy-e2e.test.ts`): curl and a hand-made
  SOCKS5 client reach a page by name, refusals of a public address, the device itself, a name that
  lands on it and a VPN's route, 32 connections and a 33rd closed, a revoked grant ending with 4, and the
  audit entry. A test machine has no second host on a private network, so the device's daemon
  there runs with `src/test-fixtures/proxy-network.ts`, which gives it a card on 10.77.0.0/24, a
  VPN's tunnel, the name `nas.lan`, and routes to that network that reach services on 127.0.0.1.
  The relay carries a proxy's link as it does any other, and is not tested on its own.
- **macOS, Windows and WSL** run the same code. Their cards' shapes, as `os.networkInterfaces()`
  gives them there (utun, bridge100, awdl0; vEthernet, VirtualBox, a TAP adapter; WSL's NAT and
  mirrored networking), are tested against the rule in `src/local-networks.test.ts`, not on those
  systems. The end-to-end tests skip Windows, as every daemon end-to-end test here does.

## Known limits

- Any program on this device, another user's too, can use the port, as with `ssh -D` and
  `cns forward`; browser settings take no SOCKS password, so there is none.
- The device's own containers and VMs on a bridge are local networks, so a container's unpublished
  port is reachable with `proxy`.
- A host with only a global IPv6 or a link-local address is out of reach; its IPv4 works, by name
  too. UDP is not carried; browsers use TCP through a SOCKS proxy anyway.
- With WSL's default NAT networking, the network to the Windows host is the only local one, and
  `proxy` alone reaches every port of the Windows host at its gateway address, not only those
  `cns forward` could reach, as far as the Windows firewall lets it.
- ZeroTier and other overlays whose TAP adapter has a MAC address count as local networks, as
  OpenVPN's TAP adapter does: a device with `proxy` reaches the overlay's other hosts.
- A name that resolves to public and private addresses dials a private one, so a public name with
  a private record reaches that host on the device's network.

## Alternatives considered

- **Named networks, `net:192.168.1.0/24`.** Narrowest, with no interface rule. Rejected as friction,
  like a grant narrowed to one folder: a renumbered or second network needs another grant.
- **A host in `cns forward`.** Rejected: ADR 0011 promised port words never reach another machine.
- **Resolving names here.** Rejected: home names resolve only there, and an address found here says
  nothing about studio's networks.
