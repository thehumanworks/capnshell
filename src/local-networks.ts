import type os from "node:os";
import { macAddress } from "./wake.js";

/*
 * Where cns proxy may go from a device (docs/adr/0015-socks-proxy.md): hosts on its private local
 * networks, as its network cards give them, and the device itself only on a port cns forward could
 * reach. Pure: the cards are passed in as os.networkInterfaces() gives them, on every platform.
 */

export type Interfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

/** An address as it is checked: IPv4 as 32 bits, IPv6 as 128. */
export interface Ip { v6: boolean; value: bigint }

/** A local network: the card it is on, its network address and prefix. */
export interface Network { card: string; base: Ip; prefix: number }

function parse4(text: string): bigint | undefined {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)) return undefined;
  return parts.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function parse6(text: string): bigint | undefined {
  // A dotted IPv4 tail is two groups.
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  const v4 = tail ? parse4(tail[2]!) : undefined;
  if (tail && v4 === undefined) return undefined;
  const written = tail ? `${tail[1]}${(v4! >> 16n).toString(16)}:${(v4! & 0xffffn).toString(16)}` : text;
  const halves = written.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  if (!groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) return undefined;
  return groups.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n);
}

/**
 * An IP literal as it is checked, or undefined for anything else, a zone included: IPv4-mapped
 * (::ffff:a.b.c.d) and -compatible (::a.b.c.d) IPv6 as the IPv4 they hold. NAT64 (64:ff9b::/96)
 * stays IPv6, so that it is on no local network.
 */
export function ipOf(text: string): Ip | undefined {
  const v4 = parse4(text);
  if (v4 !== undefined) return { v6: false, value: v4 };
  const v6 = parse6(text);
  if (v6 === undefined) return undefined;
  const high = v6 >> 32n;
  // :: and ::1 are themselves, not 0.0.0.0 and 0.0.0.1.
  if ((high === 0xffffn || high === 0n) && v6 > 1n) return { v6: false, value: v6 & 0xffffffffn };
  return { v6: true, value: v6 };
}

/** An address as people write it: dotted IPv4, or IPv6 with its longest run of zero groups as ::. */
export function formatIp(ip: Ip): string {
  if (!ip.v6) return [24n, 16n, 8n, 0n].map((shift) => String((ip.value >> shift) & 255n)).join(".");
  const groups = Array.from({ length: 8 }, (_, index) => Number((ip.value >> BigInt(112 - 16 * index)) & 0xffffn));
  let start = -1;
  let length = 1;
  for (let at = 0; at < 8;) {
    let end = at;
    while (end < 8 && groups[end] === 0) end++;
    if (end - at > length) { start = at; length = end - at; }
    at = Math.max(end, at + 1);
  }
  const hex = groups.map((group) => group.toString(16));
  return start < 0 ? hex.join(":") : `${hex.slice(0, start).join(":")}::${hex.slice(start + length).join(":")}`;
}

const width = (ip: Ip) => ip.v6 ? 128 : 32;
const mask = (ip: Ip, prefix: number) => ((1n << BigInt(width(ip))) - 1n) ^ ((1n << BigInt(width(ip) - prefix)) - 1n);
/** Whether the network `base`/`prefix` holds `ip`. */
const holds = (base: Ip, prefix: number, ip: Ip) => base.v6 === ip.v6 && (ip.value & mask(ip, prefix)) === base.value;
const block = (text: string, prefix: number) => ({ base: ipOf(text)!, prefix });
const sameIp = (a: Ip, b: Ip) => a.v6 === b.v6 && a.value === b.value;

/** The private ranges a local network lies within, with the prefixes its card may have: as `usable` in wake.ts for IPv4. */
const PRIVATE = [
  { ...block("10.0.0.0", 8), longest: 30 }, { ...block("172.16.0.0", 12), longest: 30 }, { ...block("192.168.0.0", 16), longest: 30 },
  { base: { v6: true, value: 0xfcn << 120n }, prefix: 7, shortest: 48, longest: 128 },
];
/** Addresses that are the device itself whatever its cards say: 127/8, 0.0.0.0/8, :: and ::1. */
const ITSELF = [block("127.0.0.0", 8), block("0.0.0.0", 8), block("::", 128), block("::1", 128)];

/** A card's address and prefix, when it gives a valid one. */
function entryIp(entry: os.NetworkInterfaceInfo): { ip: Ip; prefix: number } | undefined {
  const [address, bits] = (entry.cidr ?? "").split("/");
  const ip = ipOf(address ?? "");
  const prefix = Number(bits);
  return ip && Number.isInteger(prefix) && prefix >= 0 && prefix <= width(ip) ? { ip, prefix } : undefined;
}

/**
 * The networks that count as local: on a card that is not internal and has a MAC address (so no
 * tunnel: utun, tun, wg and Tailscale have none, or an all-zero one, as Wintun on Windows may
 * give), whose network lies within 10/8, 172.16/12 or
 * 192.168/16 with a prefix of 30 bits at most, or within fc00::/7 with a prefix of /48 or longer.
 * So never link-local, CGNAT 100.64/10, global IPv6 or multicast. Each network once.
 */
export function localNetworks(interfaces: Interfaces): Network[] {
  const seen = new Set<string>();
  return Object.entries(interfaces).flatMap(([card, entries]) => (entries ?? []).flatMap((entry): Network[] => {
    const mac = macAddress(entry.mac ?? "");
    const given = entryIp(entry);
    if (entry.internal || !mac || mac === "00:00:00:00:00:00" || !given) return [];
    const { ip, prefix } = given;
    const range = PRIVATE.find((range) => holds(range.base, range.prefix, ip));
    if (!range || prefix < Math.max(range.prefix, range.shortest ?? 0) || prefix > range.longest) return [];
    const base = { v6: ip.v6, value: ip.value & mask(ip, prefix) };
    const key = `${card} ${formatIp(base)}/${prefix}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ card, base, prefix }];
  }));
}

/** A network as people write it: 192.168.1.0/24. */
export const networkText = (network: Network) => `${formatIp(network.base)}/${network.prefix}`;

/** Every address of every card here, tunnels and loopback included: each is the device itself. */
function ownAddresses(interfaces: Interfaces): Ip[] {
  return Object.values(interfaces).flatMap((entries) => (entries ?? []).flatMap((entry) => ipOf(entry.address) ?? []));
}

/**
 * Whether cns proxy may reach `address` on `port`: as `dial`, the literal to connect to, with the
 * networks that hold it, whose card the connection must leave from (none for the device itself).
 * Else why not, a sentence to follow the address: "ADDRESS is ..." for a literal, "it resolves to
 * ADDRESS, ..." for a name. `itself` says why the device itself may not be reached on `port`, or
 * undefined when it may.
 */
export function destination(address: string, port: number, interfaces: Interfaces, itself: (port: number) => string | undefined):
  { dial: string; networks: Network[] } | { why: string } {
  const ip = ipOf(address);
  if (!ip) return { why: "not an IP address." };
  if (ITSELF.some((range) => holds(range.base, range.prefix, ip)) || ownAddresses(interfaces).some((own) => sameIp(own, ip))) {
    const refused = itself(port);
    return refused === undefined ? { dial: formatIp(ip), networks: [] } : { why: `the device itself, which this device reaches only on a port cns forward could reach: ${refused}` };
  }
  const networks = localNetworks(interfaces).filter((network) => holds(network.base, network.prefix, ip));
  if (!networks.length) return { why: "on none of the local networks there." };
  // Cards may overlap, as a bridge's /24 within a /8: refused as the network or broadcast address of any of them.
  for (const network of networks) {
    if (sameIp(network.base, ip)) return { why: `the network address of ${networkText(network)}.` };
    const host = (1n << BigInt(32 - network.prefix)) - 1n;
    if (!ip.v6 && (ip.value & host) === host) return { why: `the broadcast address of ${networkText(network)}.` };
  }
  return { dial: formatIp(ip), networks };
}

/**
 * Whether a connection to a local network left from `local`, an address of a card on one of
 * `networks`: a VPN's route that shadows the home prefix leaves from the tunnel's address instead.
 */
export function leftFromCard(local: string | undefined, networks: readonly Network[], interfaces: Interfaces): boolean {
  const ip = ipOf(local ?? "");
  if (!ip) return false;
  const cards = new Set(networks.map((network) => network.card));
  return Object.entries(interfaces).some(([card, entries]) => cards.has(card) && (entries ?? []).some((entry) => {
    const own = ipOf(entry.address);
    return own !== undefined && sameIp(own, ip);
  }));
}
