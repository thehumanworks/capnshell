import { paint } from "../color.js";
import { openDeviceLink, type DeviceLink } from "../device-link.js";
import { errorMessage, shorten, strictlyPrintable } from "../errors.js";
import {
  everywhereExitCode, formatEverywhere, LIST_TIMEOUT_MS, listEverywhere, MAX_REASON_CHARS, notesEverywhere, pickDevice, type DeviceSessions,
} from "../fleet-sessions.js";
import { ensureIdentity } from "../identity.js";
import type { PeekOptions, PeerConfig, SessionCommand } from "../options.js";
import { allowHint, reachablePeers, resolvePeer } from "../peers.js";
import { secureReady } from "../secure.js";
import {
  formatPeek, idleMark, lastLines, MAX_PEEK_COLS, MAX_PEEK_SESSIONS, remember, seenKey, WATCH_MS, watchScreen,
  type PeekedDevice, type PeekedSession, type Seen,
} from "../session-peek.js";
import type { PtySessionInfo } from "../shell.js";
import { plain, type RemoteNamedPty } from "../terminal.js";
import { pasteWord } from "../paste.js";
import { Links, type UiDevice } from "./ui.js";

/**
 * Every paired device's named sessions, for `cns sessions` without a device. Each device is
 * reached as any command reaches it, through the local daemon's standing link when it has one; a
 * device that may not be listed is reported without being dialed.
 */
async function listAll(peers = reachablePeers()): Promise<DeviceSessions[]> {
  const { identity } = ensureIdentity();
  await secureReady();
  const devices = peers.map((peer) => ({ name: peer.name, publicKey: peer.publicKey, addresses: peer.addresses, outgoing: peer.grants.outgoing }));
  return await listEverywhere(devices, async (device, signal) => {
    const link = await openDeviceLink(device, identity, signal);
    // A device that answers too late must not keep this command waiting on its link.
    const close = () => { link.remote[Symbol.dispose](); link.close("Listing ended"); };
    signal.addEventListener("abort", close, { once: true });
    try {
      const sessions = await plain(link.remote.ptySessions() as unknown as Promise<PtySessionInfo[]>);
      return { sessions, via: link.via };
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
  });
}

/** `cns sessions` without a device: every paired device's named sessions in one table; with `peek`, their screens too. */
export async function sessionsEverywhere({ json = false, peek }: { json?: boolean; peek?: PeekOptions } = {}): Promise<number> {
  if (peek) return peek.watch ? await watchSessions(peek) : await peekSessions(peek, json);
  const results = await listAll();
  if (json) process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  else {
    const table = formatEverywhere(results, paint(process.stdout));
    if (table) process.stdout.write(table + "\n");
    for (const note of notesEverywhere(results)) process.stderr.write(`cns: ${note}\n`);
  }
  return everywhereExitCode(results);
}

/** The devices to peek at: the one named, or every paired device. */
function peekDevices(name: string | undefined): UiDevice[] {
  if (name !== undefined) return [resolvePeer(name)];
  return reachablePeers().map((peer) => ({ name: peer.name, publicKey: peer.publicKey, addresses: peer.addresses, outgoing: peer.grants.outgoing }));
}

/** `promise`, or `late` once `deadline` has passed, or the reason `signal` gives once it aborts. */
function within<T>(promise: Promise<T>, deadline: number, late: Error, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const ended = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(late), Math.max(0, deadline - Date.now()));
    stop = () => reject(signal!.reason);
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([promise, ended]).finally(() => { clearTimeout(timer); signal?.removeEventListener("abort", stop); });
}

/** A session's screen as cns screen reads it: a handle on the session, one capture, and the handle released. Nothing attaches. */
async function readScreen(link: DeviceLink, name: string): Promise<string> {
  const handle = await link.remote.ptySession(name) as unknown as RemoteNamedPty;
  try { return (await plain(handle.capture())).text; }
  finally { handle[Symbol.dispose](); }
}

/**
 * Every device's sessions and the last `count` lines of each one's screen, with the calls cns
 * sessions and cns screen make, under the grants they need: listing needs sessions:list, and a
 * screen sessions:view (or having started the session). Each device has LIST_TIMEOUT_MS for both,
 * on its own, so a slow one holds back no other. `links` keeps each device's link for the next call.
 */
async function peekAll(devices: readonly UiDevice[], links: Links, count: number, signal?: AbortSignal): Promise<PeekedDevice[]> {
  return await Promise.all(devices.map(async (device): Promise<PeekedDevice> => {
    const deadline = Date.now() + LIST_TIMEOUT_MS;
    let link: DeviceLink | undefined;
    const [result] = await listEverywhere([device], async (one) => {
      link = await links.get(one);
      const sessions: unknown = await plain(link.remote.ptySessions() as unknown as Promise<PtySessionInfo[]>);
      if (!Array.isArray(sessions)) throw new Error("The device's list of sessions is not a list.");
      return { sessions, via: link.via };
    }, { signal });
    if (result!.state !== "listed" || !link) {
      links.drop(device.name);
      return result!;
    }
    const open = link;
    let hint: string | undefined;
    const late = new Error(`no screen within ${Math.round(LIST_TIMEOUT_MS / 1000)} seconds`);
    let slow = false;
    const shown = await Promise.all(result!.sessions.slice(0, MAX_PEEK_SESSIONS).map(async (session): Promise<PeekedSession> => {
      try { return { ...session, lines: lastLines(await within(readScreen(open, session.name), deadline, late, signal), count) }; }
      catch (error) {
        signal?.throwIfAborted();
        slow ||= error === late;
        // The device chose the message: one short line, and the command that allows viewing when it refused for want of a grant.
        const message = strictlyPrintable(shorten(errorMessage(error), MAX_REASON_CHARS));
        hint ??= allowHint(message, device.name);
        return { ...session, error: message };
      }
    }));
    // A link with a screen still unread is closed, which ends the read, so a device that never answers holds nothing open.
    if (!open.open || slow) links.drop(device.name);
    return { ...result!, sessions: [...shown, ...result!.sessions.slice(MAX_PEEK_SESSIONS)], ...hint ? { hint: strictlyPrintable(hint) } : {} };
  }));
}

/** The width to cut lines to: one column short of the terminal's, so no line wraps; without a terminal, MAX_PEEK_COLS. */
const viewWidth = () => process.stdout.isTTY ? Math.max(20, (process.stdout.columns || 80) - 1) : MAX_PEEK_COLS;

/** `cns sessions --peek`: each session's last screen lines, once. Exit status as cns sessions. */
async function peekSessions(peek: PeekOptions, json: boolean): Promise<number> {
  const devices = peekDevices(peek.device);
  const { identity } = ensureIdentity();
  await secureReady();
  const links = new Links(identity, new AbortController().signal);
  let results: PeekedDevice[];
  try { results = await peekAll(devices, links, peek.lines); }
  finally { links.closeAll(); }
  if (json) process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  else {
    const view = formatPeek(results, { width: viewWidth(), p: paint(process.stdout) });
    if (view.length) process.stdout.write(view.join("\n") + "\n");
    for (const note of notesEverywhere(results)) process.stderr.write(`cns: ${note}\n`);
  }
  return everywhereExitCode(results);
}

/**
 * `cns sessions --watch`: the --peek view on this terminal's alternate screen, asked again every
 * WATCH_MS over the same links, until Ctrl-C. A session whose output has not changed for IDLE_MS
 * is marked. It reads screens and types nothing; the terminal is left as it was.
 */
async function watchSessions(peek: PeekOptions): Promise<number> {
  if (!process.stdout.isTTY) throw new Error("--watch needs a terminal to draw on. Without one, run cns sessions --peek, which prints the same view once.");
  const devices = peekDevices(peek.device);
  if (!devices.length) throw new Error("No paired devices. Run cns pair to pair with another device.");
  const { identity } = ensureIdentity();
  await secureReady();
  const stop = new AbortController();
  let exitCode = 0;
  // Ctrl-C is how a watch ends, so it exits 0; the terminal is not in raw mode, and Ctrl-C reaches cns as SIGINT.
  const handlers = Object.entries({ SIGINT: 0, SIGTERM: 143, SIGHUP: 129 }).map(([signal, code]) => {
    const handler = () => { exitCode = code; stop.abort(new Error("cns sessions --watch was stopped.")); };
    try { process.once(signal, handler); } catch { /* A platform without this signal never sends it. */ }
    return [signal, handler] as const;
  });
  const ignore = () => {};
  process.stdout.on("error", ignore);
  const links = new Links(identity, stop.signal);
  const p = paint(process.stdout);
  const started = Date.now();
  let at = started;
  let seen = new Map<string, Seen>();
  let last: PeekedDevice[] | undefined;
  const render = () => {
    if (stop.signal.aborted) return;
    const width = viewWidth();
    const view = last ? formatPeek(last, { width, p, mark: (device, session) => idleMark(seen.get(seenKey(device, session)), session, at, started) }) : [];
    const notes = last ? notesEverywhere(last) : ["Asking every device for its sessions..."];
    const title = `cns sessions --watch: every ${WATCH_MS / 1000} seconds${last ? `, last at ${new Date(at).toLocaleTimeString()}` : ""}. Ctrl-C stops.`;
    const lines = watchScreen(title, view, notes, { width, rows: process.stdout.rows || 24 });
    process.stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[J`);
  };
  // The alternate screen, as cns ui uses, keeps what the terminal showed before; the cursor is hidden while the view redraws.
  process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
  process.stdout.on("resize", render);
  try {
    render();
    while (!stop.signal.aborted) {
      let results: PeekedDevice[];
      try { results = await peekAll(devices, links, peek.lines, stop.signal); }
      catch { break; }
      at = Date.now();
      seen = remember(seen, results, at);
      last = results;
      render();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, WATCH_MS);
        function done() { clearTimeout(timer); stop.signal.removeEventListener("abort", done); resolve(); }
        stop.signal.addEventListener("abort", done, { once: true });
      });
    }
  } finally {
    stop.abort();
    links.closeAll();
    process.stdout.off("resize", render);
    await new Promise<void>((resolve) => process.stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l", () => resolve()));
    for (const [signal, handler] of handlers) process.off(signal, handler);
    process.stdout.off("error", ignore);
  }
  return exitCode;
}

/**
 * shell --attach, screen and keys given a session's name without its device: the command for the
 * device that `cns sessions` finds runs it (fleet-sessions.ts pickDevice). A device that may not be
 * listed but lets this one do what the command does may run one too. keys, kill and shell --attach
 * with its input piped write to the session, so they use no device when a hidden one may run it.
 * kill is not run, as it ends work: it says the command with the device instead.
 */
export async function onDeviceOfSession(command: SessionCommand): Promise<PeerConfig> {
  const peers = reachablePeers();
  const results = await listAll(peers);
  const needs = command.role === "keys" ? "sessions:control" : command.role === "kill" ? "sessions:kill" : "sessions:view";
  const hidden = results.flatMap((result) => result.state === "not-granted" && peers.find((peer) => peer.name === result.device)?.grants.outgoing.includes(needs) ? [result.device] : []);
  const writes = command.role === "keys" || command.role === "kill" || (command.role === "shell" && !process.stdin.isTTY);
  const { device, note } = pickDevice(results, command.name!, (device) => withDevice(command, device), { hidden, writes });
  if (command.role === "kill") throw new Error(`kill ends the session, so it takes the device: ${withDevice(command, device)}`);
  if (note) process.stderr.write(`cns: ${note}\n`);
  return { ...command, expect: resolvePeer(device) };
}

/**
 * The command as typed, with the device after the command's name, to paste into this device's
 * shell. For keys, DEVICE NAME takes the place of --to NAME (or -t NAME, --to=NAME, -t=NAME, or
 * -t last of several short options, as -lt NAME or -lt=NAME, which leave -l), before what it types.
 */
export function withDevice({ role, name, argv }: Pick<SessionCommand, "role" | "name" | "argv">, device: string, shell: "bash" | "pwsh" = process.platform === "win32" ? "pwsh" : "bash"): string {
  // The command's name, which no option before it takes as its value: only -f, --token-file does.
  const at = argv.findIndex((word, index) => word === role && !takesTokenFile(argv[index - 1]));
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  // Whether the next word is --to's value. The CLI refuses -tNAME, so a value is never attached to -t but with =.
  const takesTo = (word: string | undefined) => word === "--to" || /^-[A-Za-z]*t$/.test(word ?? "");
  const rest = argv.slice(at + 1).flatMap((word, index, words) => {
    if (role !== "keys" || at + 1 + index >= end) return [word];
    if (takesTo(words[index - 1])) return [];
    // --to, -t, or -t last of several short options, with its value or with =NAME: the other options stay, as -l of -lt=NAME.
    const to = /^(--to|-([A-Za-z]*)t)(=|$)/.exec(word);
    return to ? (to[2] ? [`-${to[2]}`] : []) : [word];
  });
  const words = [...argv.slice(0, at + 1), device, ...role === "keys" ? [name!] : [], ...rest];
  return `cns ${words.map((word) => pasteWord(word, shell)).join(" ")}`;
}

/** Whether the next word is the token file's: after --token-file, or -f alone or last of several short options, as in -rf. */
export const takesTokenFile = (word: string | undefined) => word === "--token-file" || /^-[A-Za-z]*f$/.test(word ?? "");
