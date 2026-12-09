import { paint } from "../color.js";
import { openDeviceLink } from "../device-link.js";
import { everywhereExitCode, formatEverywhere, listEverywhere, notesEverywhere, pickDevice, type DeviceSessions } from "../fleet-sessions.js";
import { ensureIdentity } from "../identity.js";
import type { PeerConfig, SessionCommand } from "../options.js";
import { reachablePeers, resolvePeer } from "../peers.js";
import { secureReady } from "../secure.js";
import type { PtySessionInfo } from "../shell.js";
import { plain } from "../terminal.js";
import { shellWord } from "./upgrade.js";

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

/** `cns sessions` without a device: every paired device's named sessions in one table. */
export async function sessionsEverywhere({ json = false }: { json?: boolean } = {}): Promise<number> {
  const results = await listAll();
  if (json) process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  else {
    const table = formatEverywhere(results, paint(process.stdout));
    if (table) process.stdout.write(table + "\n");
    for (const note of notesEverywhere(results)) process.stderr.write(`cns: ${note}\n`);
  }
  return everywhereExitCode(results);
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
 * shell. For keys, DEVICE NAME takes the place of --to NAME (or -t NAME, --to=NAME, -t=NAME),
 * before what it types.
 */
export function withDevice({ role, name, argv }: Pick<SessionCommand, "role" | "name" | "argv">, device: string, shell: "bash" | "pwsh" = process.platform === "win32" ? "pwsh" : "bash"): string {
  // The command's name, which no option before it takes as its value: only -f, --token-file does.
  const at = argv.findIndex((word, index) => word === role && !takesTokenFile(argv[index - 1]));
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const rest = argv.slice(at + 1).filter((word, index, words) => role !== "keys" || at + 1 + index >= end
    || !(/^(--to|-t)(=|$)/.test(word) || words[index - 1] === "--to" || words[index - 1] === "-t"));
  const words = [...argv.slice(0, at + 1), device, ...role === "keys" ? [name!] : [], ...rest];
  return `cns ${words.map((word) => pasteWord(word, shell)).join(" ")}`;
}

/** Whether the next word is the token file's: after --token-file, or -f alone or last of several short options, as in -rf. */
export const takesTokenFile = (word: string | undefined) => word === "--token-file" || /^-[A-Za-z]*f$/.test(word ?? "");

/** Control characters, and format and line or paragraph separators, such as U+202E, which turns the text after it around. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * One word of a command to paste into a shell. A plain word goes as it is and any other in single
 * quotes (shellWord), so a leading ~ stays as typed. A word with control characters, such as a
 * newline, or format characters, such as U+202E, goes as $'...' in bash and in double quotes in
 * PowerShell, each one written as an escape.
 */
export function pasteWord(word: string, shell: "bash" | "pwsh"): string {
  // PowerShell may read --, and a word such as -a.b or -a:b, itself, so those are quoted there.
  const plainWord = shell === "bash" ? /^[\w./:@%+=,-]+$/.test(word) : /^[\w./:+=-]+$/.test(word) && word !== "--" && !/^-.*[.:]/.test(word);
  if (plainWord) return word;
  if (!CONTROL.test(word)) return shellWord(word, shell === "bash" ? "Bash" : "PowerShell");
  if (shell === "bash") {
    const named: Record<string, string> = { "\n": "\\n", "\t": "\\t", "\r": "\\r", "\\": "\\\\", "'": "\\'" };
    const bytes = (char: string) => [...Buffer.from(char)].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
    return `$'${[...word].map((char) => named[char] ?? (CONTROL.test(char) ? bytes(char) : char)).join("")}'`;
  }
  // PowerShell also ends a double-quoted string at the typographic double quotes, U+201C to U+201E.
  const named: Record<string, string> = { "\n": "`n", "\t": "`t", "\r": "`r" };
  const code = (char: string) => {
    const point = char.codePointAt(0)!;
    return point > 0xffff ? `$([char]::ConvertFromUtf32(0x${point.toString(16)}))` : `$([char]0x${point.toString(16).padStart(2, "0")})`;
  };
  return `"${[...word].map((char) => named[char] ?? (/[`"$“-„]/.test(char) ? `\`${char}` : CONTROL.test(char) ? code(char) : char)).join("")}"`;
}
