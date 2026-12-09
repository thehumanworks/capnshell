import readline from "node:readline";
import { z } from "zod";
import { quote } from "../completion.js";
import { openDeviceLink } from "../device-link.js";
import { strictlyPrintable } from "../errors.js";
import { FIND_OPTIONS, FIND_TIMEOUT_MS, foundNotes, namePattern, newestFirst, searchOn, tooComplex, type Match, type Narrowing, type Searched } from "../find.js";
import { ensureIdentity } from "../identity.js";
import { severalDevices, type ExpectedPeer, type PeerConfig, type SessionCommand } from "../options.js";
import { resolvePeer } from "../peers.js";
import { secureReady } from "../secure.js";
import { MAX_TIMEOUT_MS } from "../shell.js";
import { printableJson } from "./audit-cli.js";
import { atOnce, summaryLine } from "./multi-run.js";
import { opens } from "./open.js";
import { pasteWord } from "../paste.js";
import { takesTokenFile } from "./sessions-everywhere.js";

/**
 * `cns find PATTERN [DEVICE...]`: the files whose names match PATTERN on each paired device that
 * grants this one files, or on those named, at once. Each device is searched with the files
 * grant's glob and stat calls (src/find.ts, which the MCP tool find_files shares), and each match
 * is listed as DEVICE:PATH, newest first, to give to cns cp or cns open. cns cp --find and
 * cns open --find run the same search and then copy or open the one file it finds.
 */

export interface FindOptions { in?: string; timeout?: string; json?: boolean }
type Shell = "bash" | "pwsh";
const thisShell = (): Shell => process.platform === "win32" ? "pwsh" : "bash";

const timeoutSchema = z.string().regex(/^\d+$/, `--timeout takes milliseconds, from 1 to ${MAX_TIMEOUT_MS}.`).transform(Number)
  .pipe(z.int().min(1, `--timeout takes milliseconds, from 1 to ${MAX_TIMEOUT_MS}.`).max(MAX_TIMEOUT_MS, `--timeout takes milliseconds, from 1 to ${MAX_TIMEOUT_MS}.`));

/** A size as ls -lh writes it: bytes, or K, M, G and T of 1024. */
function shortSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < 4) { value /= 1024; unit++; }
  return unit ? `${value < 10 ? value.toFixed(1) : Math.round(value)}${"KMGT"[unit - 1]}` : String(bytes);
}

/**
 * cns find's table of `matches`: a header, then a line each with when it was modified, its size
 * and DEVICE:PATH. A device chose each path: every character shows as itself, and it is quoted
 * only where this shell needs it. `numbered` puts each line's number first, for choosing one.
 */
export function foundTable(matches: readonly Match[], { shell = thisShell(), numbered = false }: { shell?: Shell; numbered?: boolean } = {}): string[] {
  const rows = matches.map((match) => [new Date(match.mtimeMs).toISOString().slice(0, 16).replace("T", " "), shortSize(match.size), quote(shell, strictlyPrintable(`${match.device}:${match.path}`))]);
  const width = Math.max(4, ...rows.map(([, size]) => size!.length));
  const digits = String(matches.length).length;
  return [["MODIFIED (UTC)", "SIZE", "FILE"], ...rows].map(([date, size, file], at) =>
    `${numbered ? `${(at ? String(at) : "").padStart(digits)}  ` : ""}${date!.padEnd(16)}  ${size!.padStart(width)}  ${file}`);
}

/**
 * cns find's lines for stderr: one for each device that was cut short, sent paths too long,
 * refused, could not be reached, did not answer in time or was `skipped`; one when the names took
 * the steps allowed before all were checked (`spent`), and one when more matched than are listed
 * (`over`); and one when the devices that answered have no file named like `pattern`.
 */
export function findNotes(searched: readonly Searched[], { pattern, skipped = [], spent = false, over, words = FIND_OPTIONS }:
  { pattern: string; skipped?: readonly string[]; spent?: boolean; over?: string; words?: Narrowing }): string[] {
  const notes = searched.flatMap((result) => result.state !== "found" ? [summaryLine(result)] : foundNotes(result, words).map((note) => `cns: ${note}`));
  for (const device of skipped) notes.push(`cns: ${device}: not searched: it does not let this device use its files; cns doctor ${device} checks what it grants now.`);
  if (spent) notes.push(`cns: ${tooComplex(words)}`);
  if (over) notes.push(`cns: ${over}`);
  const answered = searched.flatMap((result) => result.state === "found" ? [result] : []);
  if (answered.length && answered.every((result) => !result.matches.length)) {
    notes.push(strictlyPrintable(`cns: no file named like ${pattern} on ${answered.map((result) => result.device).join(", ")}.`));
  }
  return notes;
}

/** A file's name, the last part of its path on any device. */
const baseName = (file: string) => file.split(/[\\/]/).at(-1)!;

const lines = (each: readonly string[]) => each.length ? each.join("\n") + "\n" : "";

/**
 * What cns find prints once each device is done: the matches, newest first, as a table or with
 * `json` one object per line; on stderr findNotes' lines; and the exit status.
 */
export function report(searched: readonly Searched[], { pattern, json = false, skipped = [], spent = false, shell = thisShell() }:
  { pattern: string; json?: boolean; skipped?: readonly string[]; spent?: boolean; shell?: Shell }): { stdout: string; stderr: string; code: number } {
  const { matches: shown, over } = newestFirst(searched);
  const listed = json ? shown.map((match) => printableJson({ device: match.device, path: match.path, size: match.size, mtime: new Date(match.mtimeMs).toISOString() }))
    : foundTable(shown, { shell });
  const notes = findNotes(searched, { pattern, skipped, spent, over });
  return { stdout: shown.length ? lines(listed) : "", stderr: lines(notes), code: searched.every((result) => result.state === "found") ? 0 : 1 };
}

/**
 * Search the devices `names` names, or with none each paired device that grants this one files,
 * at once: what each found, the paired devices not asked, and whether the names took the steps
 * allowed before all were checked.
 */
async function search(pattern: string, names: readonly string[], { folder = "~", timeoutMs = FIND_TIMEOUT_MS, words = FIND_OPTIONS }: { folder?: string; timeoutMs?: number; words?: Narrowing } = {}):
  Promise<{ searched: Searched[]; skipped: string[]; spent: boolean }> {
  const name = namePattern(pattern, words);
  const paired = severalDevices(names);
  if (!paired.length) throw new Error("No paired devices to search. Pair with one first: cns pair.");
  // Unless named, a device that does not let this one use its files, as saved here, is not asked.
  const devices = names.length ? paired : paired.filter((device) => device.outgoing.includes("files"));
  if (!devices.length) throw new Error("No paired device lets this one use its files; cns peers shows what each grants. To allow it, run on one: cns peer grant NAME files, with this device's name there.");
  const { identity } = ensureIdentity();
  await secureReady();
  const open = (device: ExpectedPeer, signal: AbortSignal) => openDeviceLink(device, identity, signal);
  const searched = await atOnce(devices, (device) => searchOn(device, open, name, folder, timeoutMs, words));
  const skipped = paired.filter((device) => !devices.includes(device)).map((device) => device.name);
  return { searched, skipped, spent: name.named.spent };
}

/** Run cns find and return its exit status: 0 when every device searched answered, else 1. */
export async function find(pattern: string, names: readonly string[], options: FindOptions): Promise<number> {
  const timeoutMs = options.timeout === undefined ? FIND_TIMEOUT_MS : timeoutSchema.parse(options.timeout);
  const { searched, skipped, spent } = await search(pattern, names, { folder: options.in, timeoutMs });
  const { stdout, stderr, code } = report(searched, { pattern, json: options.json, skipped, spent });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  return code;
}

/** How the messages of cp --find and open --find name what narrows a search: cns find PATTERN, which takes --in, --timeout and devices. */
export function findFlagWords(pattern: string, shell: Shell = thisShell()): Narrowing {
  const find = `cns find ${pasteWord(pattern, shell)}`;
  return {
    pattern: "With --find, NAME", inFolder: "search a folder with cns find NAME --in FOLDER, as in cns find report --in Documents, then copy or open what it lists",
    folder: `${find} --in`, oneFolder: `${find} --in PATH`, wait: (ms) => `${find} --timeout ${ms}`, fewer: `name the devices with ${find} DEVICE`,
  };
}

/** What cp --find or open --find chose, or else what it prints and its exit status. */
export interface FileChoice {
  /** The file to copy or open. */
  match?: Match;
  /** Several files, numbered from 1 as listed: at a terminal, the one to use is asked for. */
  ask?: Match[];
  /** For stderr, before anything is done. */
  stderr: string;
  /** The exit status when no file is chosen. */
  code: number;
}

/** What cp --find or open --find says it does with `match`; `which` comes before the file. */
export const using = (role: "cp" | "open", match: Match, shell: Shell = thisShell(), which = "") =>
  strictlyPrintable(`cns: ${role === "cp" ? "copying" : "opening"} ${which}${pasteWord(`${match.device}:${match.path}`, shell)}`);

/**
 * Which file cp --find or open --find uses, from what the search found: the one file named like
 * `pattern`, or with `newest` the newest of several, unless the two newest have the same time.
 * Several are listed numbered, as cns find lists them: at a `terminal` the caller asks which;
 * otherwise none is used, and `again` gives the command for each. open leaves out the files cns
 * open would refuse, and says so. When a device that answered was cut short, or one did not
 * answer, a file found is still used, and stderr names those devices. Nothing found exits 1, with
 * each device that could not be searched, `skipped` ones too, and what to run.
 */
export function chooseFile(searched: readonly Searched[], { role, pattern, newest = false, terminal, again, skipped = [], spent = false, shell = thisShell(), words = findFlagWords(pattern, shell) }: {
  role: "cp" | "open"; pattern: string; newest?: boolean; terminal: boolean; again: (match: Match) => string;
  skipped?: readonly string[]; spent?: boolean; shell?: Shell; words?: Narrowing;
}): FileChoice {
  const { matches: all, over } = newestFirst(searched, words);
  // cns open refuses a type that may run as a program: such a file is never one to choose.
  const refused = role === "open" ? all.filter((match) => !opens(baseName(match.path))) : [];
  const matches = all.filter((match) => !refused.includes(match));
  // A device that does not let this one use its files is named only when nothing was found.
  const notes = findNotes(searched, { pattern, skipped: all.length ? [] : skipped, spent, over, words });
  if (refused.length) {
    const names = refused.slice(0, 3).map((match) => baseName(match.path));
    const more = refused.length > names.length ? `, and ${refused.length - names.length} more` : "";
    notes.push(strictlyPrintable(`cns: left out ${refused.length} ${refused.length === 1 ? "file" : "files"} named like ${pattern} that cns open does not open, as ${refused.length === 1 ? "it" : "they"} may run as a program: ${names.join(", ")}${more}.`));
  }
  if (!matches.length) {
    if (refused.length) notes.push(`cns: To copy one here and open it yourself: cns cp --find ${pasteWord(pattern, shell)} .`);
    else if (!searched.some((result) => result.state === "found")) notes.push(strictlyPrintable(`cns: no file named like ${pattern} was found: no device could be searched.`));
    return { stderr: lines(notes), code: 1 };
  }
  const count = `${matches.length}${over ? "+" : ""}`;
  const tie = matches.length > 1 && matches[0]!.mtimeMs === matches[1]!.mtimeMs;
  if (matches.length === 1 || (newest && !tie)) {
    // A device not searched, or not fully, may have another such file; this one is only read here, so a note does.
    const partly = searched.filter((result) => result.state !== "found" || result.cut).map((result) => result.device);
    if (partly.length) notes.push(`cns: ${partly.join(", ")} ${partly.length === 1 ? "was" : "were"} not fully searched, so another file named like this may be there.`);
    else if (spent) notes.push("cns: not every name was checked, so another file named like this may be there.");
    return { match: matches[0]!, stderr: lines([...notes, using(role, matches[0]!, shell, matches.length === 1 ? "" : `the newest of ${count} files that match: `)]), code: 0 };
  }
  const head = [
    strictlyPrintable(`cns: ${count} files are named like ${pattern}${newest ? "; the two newest have the same time, so --newest does not choose" : ""}:`),
    ...foundTable(matches, { shell, numbered: true }),
  ];
  if (terminal) return { ask: matches, stderr: lines([...notes, ...head]), code: 1 };
  const nothing = role === "cp" ? "Nothing was copied" : "Nothing was opened";
  return { stderr: lines([...notes, ...head, `cns: ${nothing}. Run the one you mean:`, ...matches.map((match) => `  ${again(match)}`)]), code: 1 };
}

/** The index of the file `answer` names by its number, from 1 to `count`; undefined for anything else, which cancels. */
export function chosenNumber(answer: string, count: number): number | undefined {
  const typed = answer.trim();
  if (!/^\d{1,9}$/.test(typed)) return undefined;
  const number = Number(typed);
  return number >= 1 && number <= count ? number - 1 : undefined;
}

/**
 * cp --find or open --find as typed, `argv` being the words after cns, with `match`'s DEVICE:PATH
 * in place of the name and without --find and --newest: to paste into this device's shell.
 */
export function withFile({ role, argv }: { role: "cp" | "open"; argv: readonly string[] }, match: Match, shell: Shell = thisShell()): string {
  // The command's name, which no option before it takes as its value: only -f, --token-file does.
  const value = takesTokenFile;
  const at = argv.findIndex((word, index) => word === role && !value(argv[index - 1]));
  const words = argv.slice(0, at + 1);
  let delimited = false;
  let replaced = false;
  argv.slice(at + 1).forEach((word, index) => {
    const before = argv[at + index];
    if (!delimited && word === "--") {
      delimited = true;
      words.push(word);
    } else if (!delimited && word.startsWith("-") && word !== "-") {
      // --find and --newest go, and -F and -N, alone or among other short options, as in -rF.
      if (/^--(find|newest)(=.*)?$/.test(word)) return;
      const kept = /^-[A-Za-z]+$/.test(word) ? `-${word.slice(1).replace(/[FN]/g, "")}` : word;
      if (kept !== "-") words.push(kept);
    } else if (!replaced && (delimited || !value(before))) {
      replaced = true;
      words.push(`${match.device}:${match.path}`);
    } else words.push(word);
  });
  return `cns ${words.map((word) => pasteWord(word, shell)).join(" ")}`;
}

/** Ask at this terminal which of `count` files to use: its index; undefined when the answer cancels, and "interrupted" for Ctrl-C. */
async function askNumber(count: number): Promise<number | undefined | "interrupted"> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string | undefined | "interrupted">((resolve) => {
      rl.once("close", () => resolve(undefined));
      rl.once("SIGINT", () => { resolve("interrupted"); rl.close(); });
      rl.question(`Which one? 1-${count}, or Enter to cancel: `, resolve);
    });
    return answer === undefined || answer === "interrupted" ? answer : chosenNumber(answer, count);
  } finally { rl.close(); }
}

/**
 * cp --find and open --find: search every paired device that grants files, as cns find does,
 * and give the command for the file chosen (chooseFile), as cp DEVICE:PATH DEST or open
 * DEVICE:PATH would be; or, when none is, the exit status.
 */
export async function onDeviceOfFile(command: SessionCommand & { role: "cp" | "open"; find: NonNullable<PeerConfig["find"]> }): Promise<PeerConfig | number> {
  const { pattern, newest } = command.find;
  const words = findFlagWords(pattern);
  const { searched, skipped, spent } = await search(pattern, [], { words });
  const terminal = !!(process.stdin.isTTY && process.stderr.isTTY);
  const choice = chooseFile(searched, { role: command.role, pattern, newest, terminal, again: (match) => withFile(command, match), skipped, spent, words });
  process.stderr.write(choice.stderr);
  let match = choice.match;
  if (!match && choice.ask) {
    const at = await askNumber(choice.ask.length);
    if (at === undefined || at === "interrupted") {
      process.stderr.write(`${at ? "\n" : ""}cns: cancelled; ${command.role === "cp" ? "nothing was copied" : "nothing was opened"}.\n`);
      // Ctrl-C exits 130, as it does from the copy.
      return at ? 130 : 1;
    }
    match = choice.ask[at]!;
    process.stderr.write(`${using(command.role, match)}\n`);
  }
  if (!match) return choice.code;
  const { find: _find, argv: _argv, ...config } = command;
  const expect = resolvePeer(match.device);
  if (command.role === "open") return { ...config, expect, open: match.path };
  return { ...config, expect, copy: { ...command.copy!, source: { device: match.device, path: match.path } } };
}
