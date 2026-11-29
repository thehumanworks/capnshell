import assert from "node:assert/strict";
import type os from "node:os";
import test from "node:test";
import { destination, formatIp, ipOf, leftFromCard, localNetworks, networkText, type Interfaces } from "./local-networks.js";

/** A card's address as os.networkInterfaces() gives it. */
function card(cidr: string, mac: string, internal = false): os.NetworkInterfaceInfo {
  const [address = ""] = cidr.split("/");
  const v6 = address.includes(":");
  return { address, netmask: "", family: v6 ? "IPv6" : "IPv4", mac, internal, cidr, ...v6 ? { scopeid: 0 } : {} } as os.NetworkInterfaceInfo;
}
const NO_MAC = "00:00:00:00:00:00";
const loopback = [card("127.0.0.1/8", NO_MAC, true), card("::1/128", NO_MAC, true)];

/** Shapes os.networkInterfaces() gives on each platform, as seen on real machines. */
const SHAPES: Record<string, { interfaces: Interfaces; local: string[] }> = {
  // Wi-Fi with a private address, a VPN's utun (no MAC), Internet Sharing's bridge, AirDrop's awdl0 (link-local only).
  macos: {
    interfaces: {
      lo0: [...loopback, card("fe80::1/64", NO_MAC, true)],
      en0: [card("fe80::1c2b:3cff:fe4d:5e6f/64", "3a:1b:2c:3d:4e:5f"), card("192.168.1.23/24", "3a:1b:2c:3d:4e:5f"),
        card("fd3c:9a1::1c2b:3cff:fe4d:5e6f/64", "3a:1b:2c:3d:4e:5f"), card("2001:db8:1::23/64", "3a:1b:2c:3d:4e:5f")],
      awdl0: [card("fe80::a0b1:c2ff:fed3:e4f5/64", "a2:b1:c2:d3:e4:f5")],
      utun3: [card("10.8.0.2/24", NO_MAC), card("fe80::9a1:1/64", NO_MAC)],
      bridge100: [card("192.168.64.1/24", "be:d0:74:01:02:64")],
    },
    local: ["192.168.1.0/24", "fd3c:9a1::/64", "192.168.64.0/24"],
  },
  // Docker's bridges and libvirt's have MAC addresses; Tailscale (CGNAT, no MAC) and WireGuard (no MAC) do not count.
  linux: {
    interfaces: {
      lo: loopback,
      eth0: [card("10.0.0.12/24", "52:54:00:12:34:56"), card("fe80::5054:ff:fe12:3456/64", "52:54:00:12:34:56")],
      docker0: [card("172.17.0.1/16", "02:42:ac:11:00:01")],
      "br-1a2b3c4d5e6f": [card("172.18.0.1/16", "02:42:ac:12:00:01")],
      virbr0: [card("192.168.122.1/24", "52:54:00:aa:bb:cc")],
      tailscale0: [card("100.101.102.103/32", NO_MAC), card("fd7a:115c:a1e0::1234/128", NO_MAC)],
      wg0: [card("10.13.13.2/24", NO_MAC)],
    },
    local: ["10.0.0.0/24", "172.17.0.0/16", "172.18.0.0/16", "192.168.122.0/24"],
  },
  // Hyper-V's vEthernet, VirtualBox's host-only network and OpenVPN's TAP adapter (which has a MAC) count.
  windows: {
    interfaces: {
      Ethernet: [card("fe80::a1b2:c3d4:e5f6:789/64", "d4:5d:64:aa:bb:cc"), card("192.168.0.105/24", "d4:5d:64:aa:bb:cc")],
      "vEthernet (WSL)": [card("172.29.48.1/20", "00:15:5d:01:02:03")],
      "VirtualBox Host-Only Network": [card("192.168.56.1/24", "0a:00:27:00:00:0c")],
      "OpenVPN TAP-Windows6": [card("10.8.0.6/24", "00:ff:12:34:56:78")],
      // Wintun, as Tailscale and WireGuard use it, may give an all-zero MAC address: a tunnel, so it does not count.
      Tailscale: [card("100.88.1.2/32", NO_MAC), card("fd7a:115c:a1e0::5/128", NO_MAC)],
      "WireGuard wg-home": [card("10.66.66.2/24", NO_MAC), card("fd42:42:42::2/64", NO_MAC)],
      "Loopback Pseudo-Interface 1": loopback,
    },
    local: ["192.168.0.0/24", "172.29.48.0/20", "192.168.56.0/24", "10.8.0.0/24"],
  },
  // WSL's default NAT networking: the only local network is the one to the Windows host.
  wsl: { interfaces: { lo: loopback, eth0: [card("172.24.160.5/20", "00:15:5d:aa:bb:cc")] }, local: ["172.24.160.0/20"] },
  // WSL with networkingMode=mirrored sees the host's network.
  "wsl mirrored": { interfaces: { lo: loopback, eth0: [card("192.168.1.40/24", "d4:5d:64:aa:bb:cc")], loopback0: [card("fe80::1/64", NO_MAC)] }, local: ["192.168.1.0/24"] },
};

test("the networks that count on macOS, Linux, Windows and WSL: private, on a card with a MAC address", () => {
  for (const [platform, { interfaces, local }] of Object.entries(SHAPES)) {
    assert.deepEqual(localNetworks(interfaces).map(networkText), local, platform);
  }
  // Node before 18.4 gave the family as a number.
  const numeric = { eth0: [{ ...card("192.168.1.9/24", "52:54:00:00:00:01"), family: 4 as unknown as "IPv4" }] };
  assert.deepEqual(localNetworks(numeric).map(networkText), ["192.168.1.0/24"]);
});

test("a network counts only within a private range, with a prefix of 8 to 30 bits, or /48 and longer for IPv6", () => {
  const networks = (cidr: string) => localNetworks({ eth0: [card(cidr, "52:54:00:00:00:01")] }).map(networkText);
  assert.deepEqual(networks("10.1.2.3/8"), ["10.0.0.0/8"]);
  assert.deepEqual(networks("192.168.1.2/30"), ["192.168.1.0/30"]);
  for (const outside of ["192.168.1.2/31", "192.168.1.2/32", "192.168.1.2/15", "172.16.0.1/11", "172.32.0.1/16", "100.64.1.1/10", "169.254.3.4/16",
    "8.8.8.8/24", "192.0.2.2/24", "224.0.0.1/24", "fd00:1::1/47", "fe80::1/64", "2001:db8::1/64", "ff02::1/64"]) {
    assert.deepEqual(networks(outside), [], outside);
  }
  assert.deepEqual(networks("fd00:1::1/48"), ["fd00:1::/48"]);
  assert.deepEqual(networks("fc00::5/64"), ["fc00::/64"]);
  // A card without a MAC address, or internal, never counts.
  assert.deepEqual(localNetworks({ tun0: [card("10.0.0.2/24", NO_MAC)], lo: [card("192.168.9.1/24", "52:54:00:00:00:01", true)], x: [card("10.9.0.1/24", "not a mac")] }), []);
});

const linux = SHAPES.linux!.interfaces;
/** The device itself on port 5432 only, as with port:5432. */
const itself = (port: number) => port === 5432 ? undefined : `port ${port} is not one.`;
const reach = (address: string, port = 80, interfaces = linux) => destination(address, port, interfaces, itself);
const refused = (address: string, port = 80) => { const verdict = reach(address, port); return "why" in verdict ? verdict.why : undefined; };

test("a host on a local network is reached as the literal that was checked", () => {
  assert.deepEqual(reach("10.0.0.5"), { dial: "10.0.0.5", networks: [{ card: "eth0", base: ipOf("10.0.0.0"), prefix: 24 }] });
  assert.equal((reach("172.17.0.2") as { dial: string }).dial, "172.17.0.2");
  assert.equal((reach("192.168.122.50") as { dial: string }).dial, "192.168.122.50");
  // IPv4-mapped and -compatible IPv6 are checked, and dialed, as their IPv4.
  assert.equal((reach("::ffff:10.0.0.5") as { dial: string }).dial, "10.0.0.5");
  assert.equal((reach("::ffff:a00:5") as { dial: string }).dial, "10.0.0.5");
  assert.equal((reach("::10.0.0.5") as { dial: string }).dial, "10.0.0.5");
  const macos = SHAPES.macos!.interfaces;
  assert.equal((destination("fd3c:9a1::a", 80, macos, itself) as { dial: string }).dial, "fd3c:9a1::a");
  assert.equal((destination("FD3C:09A1:0:0::A", 80, macos, itself) as { dial: string }).dial, "fd3c:9a1::a");
});

test("public, CGNAT, link-local, multicast, NAT64 and tunnel addresses are on no local network", () => {
  for (const address of ["93.184.215.14", "8.8.8.8", "192.0.2.7", "100.64.0.1", "100.101.102.200", "169.254.10.10", "224.0.0.251", "255.255.255.255",
    "fe80::1", "2001:db8:1::5", "ff02::fb", "fd7a:115c:a1e0::1", "10.13.13.1", "::ffff:93.184.215.14", "::ffff:100.64.0.1",
    // NAT64 holds an IPv4 address, but a NAT64 gateway, not this device's networks, would reach it.
    "64:ff9b::10.0.0.5", "64:ff9b::a00:5", "64:ff9b:1::a00:5"]) {
    assert.equal(refused(address), "on none of the local networks there.", address);
  }
  assert.equal(refused("10.0.0.0"), "the network address of 10.0.0.0/24.");
  assert.equal(refused("10.0.0.255"), "the broadcast address of 10.0.0.0/24.");
  assert.equal(refused("::ffff:10.0.0.255"), "the broadcast address of 10.0.0.0/24.");
  assert.equal(refused("172.17.255.255"), "the broadcast address of 172.17.0.0/16.");
  // Cards whose networks overlap: an address is refused when it is the network or broadcast address of any of them.
  const overlapping = { eth0: [card("10.0.0.5/8", "52:54:00:00:00:01")], br0: [card("10.1.0.1/24", "52:54:00:00:00:02")] };
  const why = (address: string) => { const verdict = destination(address, 80, overlapping, itself); return "why" in verdict ? verdict.why : verdict.dial; };
  assert.equal(why("10.1.0.0"), "the network address of 10.1.0.0/24.");
  assert.equal(why("10.1.0.255"), "the broadcast address of 10.1.0.0/24.");
  assert.equal(why("10.255.255.255"), "the broadcast address of 10.0.0.0/8.");
  assert.equal(why("10.1.0.7"), "10.1.0.7");
});

test("the device itself, loopback and its own addresses, tunnels too, only on a port cns forward could reach", () => {
  const device = "the device itself, which this device reaches only on a port cns forward could reach: port 22 is not one.";
  for (const address of ["127.0.0.1", "127.8.9.10", "0.0.0.0", "0.1.2.3", "::1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1", "::7f00:1",
    "10.0.0.12", "172.17.0.1", "100.101.102.103", "fd7a:115c:a1e0::1234", "10.13.13.2", "fe80::5054:ff:fe12:3456", "::ffff:10.0.0.12"]) {
    assert.equal(refused(address, 22), device, address);
    assert.ok("dial" in reach(address, 5432), address);
  }
  assert.deepEqual(reach("::1", 5432), { dial: "::1", networks: [] });
  assert.deepEqual(reach("::ffff:127.0.0.1", 5432), { dial: "127.0.0.1", networks: [] });
  assert.deepEqual(reach("10.0.0.12", 5432), { dial: "10.0.0.12", networks: [] });
});

test("only IP literals are checked: names, zones and numbers that resolve to addresses are not addresses", () => {
  for (const text of ["localhost", "localtest.me", "2130706433", "0x7f.1", "127.1", "0177.0.0.1", "010.0.0.5", "fe80::1%eth0", "10.0.0.256", "1::2::3", ":::", "12345::", "::ffff:1.2.3.256", ""]) {
    assert.equal(ipOf(text), undefined, text);
    assert.equal(refused(text), "not an IP address.", text);
  }
});

test("IPv6 is written with its longest run of zero groups as ::", () => {
  for (const [text, written] of [["fd3c:09a1:0:0:0:0:0:0", "fd3c:9a1::"], ["0:0:0:0:0:0:0:1", "::1"], ["::", "::"], ["1:0:0:1:0:0:0:1", "1:0:0:1::1"],
    ["1:0:1:1:1:1:1:1", "1:0:1:1:1:1:1:1"], ["64:ff9b::a00:5", "64:ff9b::a00:5"]] as const) {
    assert.equal(formatIp(ipOf(text)!), written, text);
  }
  assert.equal(formatIp(ipOf("::ffff:10.0.0.5")!), "10.0.0.5");
});

test("a connection to a local network must leave from the card on it, not a VPN's tunnel that shadows it", () => {
  const verdict = reach("10.0.0.5") as { dial: string; networks: Parameters<typeof leftFromCard>[1] };
  assert.equal(leftFromCard("10.0.0.12", verdict.networks, linux), true);
  assert.equal(leftFromCard("::ffff:10.0.0.12", verdict.networks, linux), true);
  // eth0's other address is on the card too.
  assert.equal(leftFromCard("fe80::5054:ff:fe12:3456", verdict.networks, linux), true);
  for (const local of ["10.13.13.2", "100.101.102.103", "172.17.0.1", "10.0.0.13", undefined]) assert.equal(leftFromCard(local, verdict.networks, linux), false, String(local));
});
