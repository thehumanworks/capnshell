import dns from "node:dns";
import net from "node:net";
import os from "node:os";

/*
 * A home network for src/proxy-e2e.test.ts, which loads this into the device's daemon with
 * BUN_OPTIONS=--preload: a test machine has no second host on a private network to reach. The
 * device's cards are lo, eth9 on 10.77.0.0/24 and a VPN's utun3, which has no MAC address.
 * nas.lan resolves to 10.77.0.5. A connection to a host on 10.77.0.0/24 reaches the same port on
 * 127.0.0.1 and leaves from eth9's 10.77.0.1, except one to 10.77.0.66, whose route the VPN
 * shadows, which leaves from utun3's 10.8.0.2. Everything else is as it is.
 */

const card = (address: string, prefix: number, mac: string, internal = false): os.NetworkInterfaceInfo =>
  ({ address, netmask: "", family: "IPv4", mac, internal, cidr: `${address}/${prefix}` }) as os.NetworkInterfaceInfo;
os.networkInterfaces = () => ({
  lo: [card("127.0.0.1", 8, "00:00:00:00:00:00", true)],
  eth9: [card("10.77.0.1", 24, "02:00:00:00:00:09")],
  utun3: [card("10.8.0.2", 24, "00:00:00:00:00:00")],
});

const lookup = dns.promises.lookup;
dns.promises.lookup = ((name: string, options: dns.LookupAllOptions) =>
  name === "nas.lan" ? Promise.resolve([{ address: "10.77.0.5", family: 4 }]) : lookup(name, options)) as typeof dns.promises.lookup;

const connect = net.connect;
net.connect = ((options: net.NetConnectOpts, ...rest: unknown[]) => {
  const host = typeof options === "object" ? (options as net.TcpNetConnectOpts).host : undefined;
  if (!host || !/^10\.77\.0\.\d+$/.test(host)) return (connect as (...args: unknown[]) => net.Socket)(options, ...rest);
  const socket = connect({ ...options as net.TcpNetConnectOpts, host: "127.0.0.1" });
  const local = host === "10.77.0.66" ? "10.8.0.2" : "10.77.0.1";
  Object.defineProperty(socket, "localAddress", { get: () => local });
  return socket;
}) as typeof net.connect;
