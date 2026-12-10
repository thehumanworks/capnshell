import { isIP } from "node:net";
import { reachablePeers, resolvePeer, type Grant } from "./peers.js";
import type { CopyRequest } from "./commands/copy.js";
import type { BrokerRoute } from "./broker.js";
import type { KeyOpener } from "./broker-home.js";
import { printable } from "./errors.js";

/**
 * What the commands that reach a paired device are given, once their command line is read, and
 * the reading that needs no command line: addresses, DEVICE:PATH, --at's times. The commands
 * themselves, with their options, are in peer-commands.ts.
 */

/** A command that reaches a paired device. */
export type PeerRole = "run" | "shell" | "cp" | "open" | "sessions" | "keys" | "screen" | "kill";
/** A paired device a command reaches: the identity it must prove and every address saved for it. */
export type ExpectedPeer = { name: string; publicKey: string; outgoing: Grant[]; addresses: string[] };
/**
 * The daemon `cns up` starts, or the service runs: it listens for paired devices at
 * `url`, registers at the relay and keeps standing links to every paired device.
 */
export interface DaemonConfig {
  role: "daemon";
  bind: string;
  port: number;
  url: string;
  /** The listener accepts connections from other machines. */
  remote: boolean;
  /** Run in the foreground under launchd or systemd: it serves its control endpoint without a parent. */
  service: boolean;
  /** Run the daemon with --service and start it again after it fails: the Windows scheduled task's command. */
  supervise?: true;
  state: string;
}

/** `cns sessions` without a device: every paired device's named sessions. */
export interface SessionsEverywhereConfig {
  role: "sessions";
  everywhere: true;
  json: boolean;
  /** --peek and --watch: each session's last screen lines too, on every device or the one named. */
  peek?: PeekOptions;
}

/** `cns sessions --peek` and `--watch`: the screen lines per session, and the one device named, if any. */
export interface PeekOptions { lines: number; watch: boolean; device?: string }

/** One command on a paired device. */
export interface PeerConfig {
  role: PeerRole;
  /** The paired device the command reaches, from its saved name. */
  expect: ExpectedPeer;
  /** The shell string for run; optional for shell, which otherwise starts a login shell. */
  command?: string;
  cwd?: string;
  timeoutMs?: number;
  cols?: number;
  rows?: number;
  term?: string;
  /** For shell: print the rendered screen when the program ends instead of streaming. For screen: its scrollback. */
  screen?: { history: number };
  /** The named PTY session to start (shell --name), attach to (shell --attach), run a command in (shell -d --session) or address. */
  name?: string;
  attach?: boolean;
  /**
   * For shell -d: type the command into the session `name`, a login shell that keeps running
   * on the device, starting it first when there is none. Without a name, the next free shell-N.
   */
  detached?: boolean;
  /** For shell -d: the options given that apply only when a session starts, so a running one cannot take them. */
  startOnly?: string[];
  /** For run and shell: the mesh secrets to set in the program's environment, each NAME or MESH:NAME. */
  secrets?: string[];
  /** For run and shell: --env VAR=VALUE and --env-file FILE, whose references are resolved on this device (commands/secret-refs.ts). */
  bindings?: { env?: string[]; envFile?: string[] };
  /** The variables those secrets and bindings become, read on this device just before it connects. */
  env?: Record<string, string>;
  /**
   * The variables of `env` that hold secrets, not literals: concealed in the output here (ADR 0027).
   * Only `env` is sent; the device conceals none of it.
   */
  secretVariables?: string[];
  /** For run --broker: the routes, whose keys stay on this device (broker.ts). */
  broker?: BrokerRoute[];
  /** For run --broker: opens a route's key here for a request that passed, set once the routes' secrets were found (commands/broker-cli.ts). */
  brokerKeys?: KeyOpener;
  /**
   * For shell at a terminal: the key that detaches from a named session, or null when every
   * key goes to the session. Ctrl-] when not set.
   */
  detachKey?: { byte: number; label: string } | null;
  /** For shell at a terminal: pass the kitty keyboard protocol between the session's programs and this terminal. */
  kittyKeys?: boolean;
  /** For keys: tmux-style key names and literal text. */
  keys?: string[];
  literal?: boolean;
  /** For screen: wait until the screen shows this text. */
  until?: string;
  json?: boolean;
  /** For run: forward this process's stdin when it is not a terminal (the default). */
  stdin?: boolean;
  /**
   * For run on several devices, or cp to several, DEVICE,DEVICE or --all: each of them, in order;
   * `expect` is the first. For cp, the copy's destination is then the path on each.
   */
  fleet?: ExpectedPeer[];
  /** For run --when-online or --at: queue the command on this device's daemon, to run once the device is online, not before `at`. */
  queue?: { at?: number };
  /** For run, shell and cp, unless --no-wake: wake the device as cns wake would when it does not answer (commands/wake.ts openOrWake). */
  wake?: boolean;
  /** For cp: what to copy, from where to where. */
  copy?: CopyRequest;
  /** For cp between two paired devices: the destination, which `expect`, the source, is not. */
  copyTo?: ExpectedPeer;
  /** For open: the file's path on the device, as typed after DEVICE:. */
  open?: string;
  /**
   * For cp --find and open --find: the name to search every paired device that grants files for,
   * as cns find does, and whether to take the newest of several. The file found is then the
   * copy's source or the file opened (commands/find.ts onDeviceOfFile).
   */
  find?: { pattern: string; newest: boolean };
}

/**
 * screen, keys or kill given a session's name without its device, or shell --attach NAME without
 * one: the command before the device that runs the session is found (commands/sessions-everywhere.ts),
 * and its words after cns as typed, for the command with each device when several may run it.
 * Also cp --find and open --find, before the device that has the file is found (commands/find.ts).
 */
export type SessionCommand = Omit<PeerConfig, "expect"> & { expect?: undefined; argv: readonly string[] };

export function isLoopback(host: string): boolean {
  const unwrapped = host.replace(/^\[|\]$/g, "");
  return unwrapped === "::1" || (isIP(unwrapped) === 4 && unwrapped.startsWith("127."));
}

export const endpointUrl = (bind: string, port: number) => `ws://${isIP(bind) === 6 ? `[${bind}]` : bind}:${port}`;

/** For a command whose device may be left out: the one named either way, refusing it named both ways. */
export function oneDevice(command: string, argument: string | undefined, option: string | undefined): string | undefined {
  if (argument !== undefined && option !== undefined) throw new Error(`Name the device once: cns ${command} ${option}, or cns ${command} --device ${option}.`);
  return option ?? argument;
}
/**
 * For a command that needs a device: the one --device names, else its first argument, and the
 * arguments after it. The DEVICE argument is filled first, so with --device given, what
 * it holds is the first of the others.
 */
export function deviceAndRest(command: string, operands: string[], option: string | undefined, usage = "DEVICE"): { device: string; rest: string[] } {
  if (option !== undefined) return { device: option, rest: operands };
  const [device, ...rest] = operands;
  if (device === undefined) throw new Error(`${command} requires a paired device's name: cns ${command} ${usage}, or --device DEVICE.`);
  return { device, rest };
}

const pad = (value: number) => String(value).padStart(2, "0");
/** A date as YYYY-MM-DD on this device's clock. */
export const localDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
/** A time of day as HH:MM, or HH:MM:SS, on this device's clock. */
export const localTime = (date: Date, seconds = false) => `${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? `:${pad(date.getSeconds())}` : ""}`;

/**
 * When cns run --at runs its command, in milliseconds since the epoch. It takes HH:MM, the next
 * time this device's clock shows it, or YYYY-MM-DDTHH:MM in local time (a space will do for the
 * T), each with :SS or without; or that date and time with Z or +HH:MM for another zone. Any other
 * form is refused, and so are a time that has passed and a local time that the clocks skip or show
 * twice, as when daylight saving time starts or ends: each error shows a form that works.
 */
export function parseAt(text: string, now = new Date()): number {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const forms = `--at takes HH:MM, the next time this device's clock shows it, or a date and time, such as --at 18:30 or --at ${localDay(tomorrow)}T18:30 (local time; add Z or +01:00 for another zone)`;
  const match = /^(?:(\d{4})-(\d{2})-(\d{2})[T ])?(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/.exec(text);
  if (!match || (match[7] && !match[1])) throw new Error(`${forms}. ${JSON.stringify(printable(text))} is neither.`);
  const [hour, minute, second] = [match[4], match[5], match[6] ?? "0"].map(Number) as [number, number, number];
  const [year, month, day] = match[1] ? [Number(match[1]), Number(match[2]) - 1, Number(match[3])] : [now.getFullYear(), now.getMonth(), now.getDate()];
  const calendar = new Date(Date.UTC(year, month, day));
  const zone = match[7];
  if (hour > 23 || minute > 59 || second > 59 || calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month || calendar.getUTCDate() !== day
    || (zone && zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59))) {
    throw new Error(`${printable(text)} is not a date and time. ${forms}.`);
  }
  const passed = (at: number) => {
    if (at > now.getTime()) return at;
    throw new Error(`${printable(text)} has passed: it is ${localDay(now)} ${localTime(now)} here. ${forms}.`);
  };
  if (zone) {
    const offset = zone === "Z" ? 0 : (zone[0] === "-" ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4)));
    return passed(Date.UTC(year, month, day, hour, minute, second) - offset * 60_000);
  }
  // Each instant at which this device's clock shows the time on that day: none when the clocks
  // skip it, two when they go back over it. Offsets are looked up for 14 hours either side.
  const instants = (y: number, m: number, d: number) => {
    const wall = Date.UTC(y, m, d, hour, minute, second);
    const offsets = new Set(Array.from({ length: 29 }, (_, index) => new Date(wall + (index - 14) * 3_600_000).getTimezoneOffset()));
    return [...offsets].map((offset) => wall + offset * 60_000).filter((instant) => new Date(instant).getTimezoneOffset() * 60_000 === instant - wall).sort((a, b) => a - b);
  };
  let found = instants(year, month, day);
  let on = new Date(year, month, day);
  // HH:MM is the next one: today's, or else tomorrow's.
  if (!match[1] && !(found = found.filter((at) => at > now.getTime())).length) {
    on = tomorrow;
    found = instants(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate());
  }
  const wall = `${localDay(on)}T${match[4]}:${match[5]}${match[6] ? `:${match[6]}` : ""}`;
  const withOffset = (at: number) => {
    const offset = -new Date(at).getTimezoneOffset();
    return `${wall}${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  };
  if (!found.length) throw new Error(`The clocks here skip ${wall}, so it never comes. Give another time, such as --at ${localDay(on)}T${pad((hour + 1) % 24)}:${match[5]}.`);
  if (found.length > 1) throw new Error(`${wall} comes twice here, as the clocks go back: say which, --at ${withOffset(found[0]!)} for the first or --at ${withOffset(found[1]!)} for the second.`);
  return passed(found[0]!);
}

/**
 * The devices a command reaches several of at once: each that `names` names, which must be a
 * paired device, so a misspelt or removed one reaches nothing anywhere; or with none, as for
 * cns upgrade --all, every paired device but those removed here and the gateway, which is never dialed.
 */
export function severalDevices(names: readonly string[]): ExpectedPeer[] {
  const devices = names.length ? names.map((each) => resolvePeer(each))
    : reachablePeers().filter((peer) => !peer.gateway).map((peer) => resolvePeer(peer.name));
  // Once each, by key: on a filesystem that ignores case, studio,Studio names one device twice.
  const seen = new Set<string>();
  return devices.filter((device) => !seen.has(device.publicKey) && !!seen.add(device.publicKey));
}

/**
 * `DEVICE:PATH` names a path on a paired device, as with scp: a colon before any slash. A
 * Windows drive letter such as C:\\ stays local, and a local path with a colon can be written ./a:b.
 */
export function splitRemote(value: string, platform: NodeJS.Platform = process.platform): { target: string; path: string } | undefined {
  const colon = value.indexOf(":");
  if (colon < 0) return undefined;
  const prefix = value.slice(0, colon);
  if (/[\\/]/.test(prefix)) return undefined;
  if (platform === "win32" && /^[A-Za-z]$/.test(prefix)) return undefined;
  if (!prefix) throw new Error(`Name the paired device before the colon: DEVICE${value}.`);
  return { target: prefix, path: value.slice(colon + 1) };
}

export interface McpConfig {
  /** The paired device the tools reach; without one, the devices linked to the local daemon. */
  expect?: { name: string; publicKey: string; addresses: string[] };
  /** The local daemon's state file, when the tools use its linked devices. */
  state?: string;
  cwd?: string;
  /** Variables of this process that tool calls may set for their programs, by name. */
  env?: string[];
  /** Serve Streamable HTTP rather than stdio. */
  http?: { bind: string; port: number; remote: boolean };
}
