import path from "node:path";
import { z } from "zod";
import { infoSchema } from "./commands/connect-device.js";
import { remotePath } from "./commands/copy.js";
import { failure, type Outcome } from "./commands/multi-run.js";
import type { DeviceLink } from "./device-link.js";
import { errorMessage } from "./errors.js";
import type { ShellInfo } from "./shell.js";
import { plain } from "./terminal.js";

/**
 * Finding files by name on several devices at once, for cns find (commands/find.ts) and the MCP
 * tool find_files (mcp/server.ts). Each device is searched with the files grant's glob and stat
 * calls, as cns cp uses that grant, and what all of them found is listed newest first.
 */

/** Matches taken from one device at most, and listed from all of them. */
export const DEVICE_MATCHES = 200;
export const ALL_MATCHES = 1000;
/** How long one device has to answer, unless the search says otherwise. */
export const FIND_TIMEOUT_MS = 10_000;
/** Paths asked of a device at most, so that links, and folders a [...] lets through, do not count toward its DEVICE_MATCHES. */
const FETCH = 1000;
/** Folders not entered below the one searched, which hold many files and few that anyone saved: hidden ones, such as .git and .cache, and node_modules. */
const SKIPPED = ["**/.*/**", "**/node_modules/**"];
/** A home's folder of app data, not entered when the home is searched: on a Mac, Library holds other apps' containers, caches, mail and cloud drives. */
const APP_DATA: Partial<Record<string, string>> = { darwin: "Library/**", win32: "AppData/**" };
/** The longest pattern the glob call takes. */
const MAX_GLOB = 1024;

export interface Match { device: string; path: string; size: number; mtimeMs: number }
export type Failed = Exclude<Outcome, { state: "exited" }>;
export type Searched = { device: string; state: "found"; matches: Match[]; cut: boolean } | Failed;
/** What a search uses of a device's link: its handshake's info, and the files grant's glob and stat. Closing it ends the device's walk. */
export type Link = Pick<DeviceLink, "remote" | "close">;

/** How messages name what narrows a search: cns find's options, or find_files' arguments. */
export interface Narrowing {
  /** What the pattern is called. */
  pattern: string;
  /** How to name the folder instead of putting it in the pattern. */
  inFolder: string;
  /** What names the folder to search. */
  folder: string;
  /** Searching one folder with it. */
  oneFolder: string;
  /** Waiting `ms` instead. */
  wait(ms: number): string;
  /** Asking fewer devices. */
  fewer: string;
}
export const FIND_OPTIONS: Narrowing = {
  pattern: "PATTERN", inFolder: "name the folder with --in, as in cns find report --in Documents", folder: "--in", oneFolder: "--in PATH",
  wait: (ms) => `--timeout ${ms}`, fewer: "name the devices",
};

// A device chose these: take only what a listing needs, and only values it can show.
const pathsSchema = z.array(z.string().min(1).max(32768)).max(FETCH);
const statSchema = z.object({ kind: z.string(), symlink: z.boolean(), size: z.number().min(0), mtimeMs: z.number().min(-8.64e15).max(8.64e15) });

/** A character, matching in either case: [eE] for e, itself for one without case. */
function eitherCase(char: string): string {
  const cases = new Set([char, char.toLowerCase(), char.toUpperCase()].filter((each) => each.length === 1));
  return cases.size > 1 ? `[${[...cases].join("")}]` : char;
}

/** A code point as a RegExp escape, which stands for itself in a class and out of one. */
const point = (char: string) => `\\u{${char.codePointAt(0)!.toString(16)}}`;

/**
 * Whether a name, which holds no separator, matches `glob` as the device's glob matches it there:
 * * and ? within the name, [...] and [!...] with ranges, {a,b} that may nest, and \ before a
 * character that stands for itself; a [ or { that starts nothing stands for itself, as there.
 * Plain JavaScript, so that the gateway's Worker, which has no Bun, checks names as cns find does.
 */
export function nameMatcher(glob: string): (name: string) => boolean {
  const chars = Array.from(glob);
  // Where the } that closes each { is.
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (let at = 0; at < chars.length; at++) {
    if (chars[at] === "\\") at++;
    else if (chars[at] === "{") open.push(at);
    else if (chars[at] === "}" && open.length) closes.set(open.pop()!, at);
  }
  let at = 0;
  /** The class that starts after a [, or undefined when no ] ends it. */
  const bracket = (): string | undefined => {
    let end = at;
    const negated = chars[end] === "!" || chars[end] === "^";
    if (negated) end++;
    const members: string[] = [];
    // A ] first is a member.
    for (let first = true; end < chars.length && (first || chars[end] !== "]"); first = false) {
      let low = chars[end++]!;
      if (low === "\\" && end < chars.length) low = chars[end++]!;
      if (chars[end] !== "-" || end + 1 >= chars.length || chars[end + 1] === "]") {
        members.push(point(low));
        continue;
      }
      let high = chars[end + 1]!;
      end += 2;
      if (high === "\\" && end < chars.length) high = chars[end++]!;
      // A range from a later character to an earlier one holds none.
      if (low.codePointAt(0)! <= high.codePointAt(0)!) members.push(`${point(low)}-${point(high)}`);
    }
    if (end >= chars.length) return undefined;
    at = end + 1;
    return `[${negated ? "^" : ""}${members.join("")}]`;
  };
  /** The pattern from `at` to its end, or to the , or } at `until` that ends an alternative. */
  const sequence = (until?: number): string => {
    let source = "";
    while (at < chars.length && !(until !== undefined && (at === until || chars[at] === ","))) {
      const char = chars[at++]!;
      if (char === "\\" && at < chars.length) source += point(chars[at++]!);
      else if (char === "*") source += "[^/]*";
      else if (char === "?") source += "[^/]";
      else if (char === "[") source += bracket() ?? point(char);
      else if (char === "{" && closes.has(at - 1)) {
        const end = closes.get(at - 1)!;
        const alternatives = [sequence(end)];
        while (at < end) {
          at++;
          alternatives.push(sequence(end));
        }
        at = end + 1;
        source += `(?:${alternatives.join("|")})`;
      } else source += point(char);
    }
    return source;
  };
  const expression = new RegExp(`^${sequence()}$`, "u");
  return (name) => expression.test(name);
}

/**
 * PATTERN as the glob call takes it, to match a file's name in the folder or any folder below
 * it, and `named`, which says whether a name the device sent matches PATTERN. Letters match in
 * either case, but inside [...], and an accented one written as one character or as its letter
 * and accent, as a Mac may keep it; a PATTERN without * ? [ or { matches names that contain it,
 * as locate does. A name holds no separator, so neither does PATTERN: what the device matches is
 * a path below the folder, which never holds .., and links are never entered.
 */
export function namePattern(pattern: string, words: Narrowing = FIND_OPTIONS): { glob: string; named: (name: string) => boolean } {
  if (!pattern) throw new Error("Give part of the file's name: cns find report, or cns find '*.pdf'.");
  if (/[\\/]/.test(pattern)) throw new Error(`${words.pattern} matches a file's name, without a folder: ${words.inFolder}.`);
  const name = (/[*?[{]/.test(pattern) ? pattern : `*${pattern}*`).normalize("NFC");
  let glob = "";
  for (let at = 0; at < name.length; at++) {
    const char = name[at]!;
    if (char === "[") {
      // A class stays as typed; so does the rest after a [ that is never closed, which the glob takes as itself.
      const end = name.indexOf("]", at + 2);
      glob += name.slice(at, end < 0 ? undefined : end + 1);
      if (end < 0) break;
      at = end;
      continue;
    }
    const decomposed = char.normalize("NFD");
    glob += decomposed === char ? eitherCase(char) : `{${eitherCase(char)},${[...decomposed].map(eitherCase).join("")}}`;
  }
  if (glob.length + 3 > MAX_GLOB) throw new Error(`${words.pattern} is too long: give a shorter part of the name.`);
  // A [...] can match the separator, as Doc[!x]* matches Doc/x.pdf: the name alone must match too.
  return { glob: `**/${glob}`, named: nameMatcher(glob) };
}

/** What the device leaves out when it searches `folder`: hidden folders and node_modules, and when that is the home, its app data. */
export function leftOut(info: Pick<ShellInfo, "platform" | "cwd">, folder: string): string[] {
  const data = folder === info.cwd ? APP_DATA[info.platform] : undefined;
  return data ? [...SKIPPED, data] : SKIPPED;
}

/** Whether a stat failed for the file itself, as when it went meanwhile, rather than for the link. */
const systemError = (error: unknown) => /^E[A-Z]+\b/.test(errorMessage(error));

/** The files under `folder` on a device whose names match, at most DEVICE_MATCHES of them, and whether there were more. */
async function matchesOn(remote: Link["remote"], device: string, info: ShellInfo, folder: string, pattern: ReturnType<typeof namePattern>): Promise<{ matches: Match[]; cut: boolean }> {
  const paths = info.platform === "win32" ? path.win32 : path.posix;
  const found = pathsSchema.parse(await plain(remote.glob(pattern.glob, folder, { ignore: leftOut(info, folder), limit: FETCH })));
  const named = found.filter((each) => pattern.named(paths.basename(each)));
  const files: Match[] = [];
  // A few at a time, until one more than DEVICE_MATCHES: a link is neither entered nor listed, nor counted.
  for (let at = 0; at < named.length && files.length <= DEVICE_MATCHES; at += DEVICE_MATCHES + 1) {
    files.push(...(await Promise.all(named.slice(at, at + DEVICE_MATCHES + 1).map(async (file): Promise<Match[]> => {
      let stat;
      try { stat = statSchema.parse(await plain(remote.stat(file))); }
      catch (error) { if (systemError(error)) return []; throw error; }
      return stat.kind === "file" && !stat.symlink ? [{ device, path: file, size: stat.size, mtimeMs: stat.mtimeMs }] : [];
    }))).flat());
  }
  return { matches: files.slice(0, DEVICE_MATCHES), cut: files.length > DEVICE_MATCHES || found.length >= FETCH };
}

/** What a search that did not end says, with what to run next. `timedOutMs` is set when the device took too long. */
export function searchFailure(device: string, error: unknown, { linked, folder, timedOutMs, words = FIND_OPTIONS }: { linked: boolean; folder: string; timedOutMs?: number; words?: Narrowing }): Failed {
  if (timedOutMs !== undefined) {
    const within = timedOutMs % 1000 ? `${timedOutMs} ms` : `${timedOutMs / 1000} second${timedOutMs === 1000 ? "" : "s"}`;
    return linked
      ? { device, state: "failed", reason: `no answer within ${within}. Search one folder with ${words.oneFolder}, or wait longer with ${words.wait(Math.max(timedOutMs * 3, 30_000))}.` }
      : { device, state: "unreachable", reason: `no answer within ${within}` };
  }
  const outcome = failure(device, error, linked ? "failed" : "unreachable") as Failed;
  if (outcome.state !== "failed") return outcome;
  const message = errorMessage(error);
  // Only the folder searched fails the glob for what is on the disk: a folder below it that cannot be read is passed over.
  const reason = /^(ENOENT|ENOTDIR)\b/.test(message) ? `${device} has no folder ${folder}. Give ${words.folder} a folder it has.`
    : /^EACCES|^EPERM/.test(message) ? `${device} does not let cns read the folder ${folder}. Give ${words.folder} a folder it can read.`
    : /^The search stopped after looking at/.test(message) ? `the search there looked at too many files and stopped. Search one folder with ${words.oneFolder}.`
    : /is not a function|unrecognized.key/i.test(message) ? `${device} runs a cns too old to search. Run cns upgrade ${device}.`
    : `${message.replace(/[.\s]*$/, ".")} Run cns doctor ${device} to see why.`;
  return { device, state: "failed", reason };
}

/**
 * Search one device, which has `timeoutMs` to answer: one that does not is given up on, and its
 * link closed, which ends its walk. `open` reaches the device as any command does.
 */
export async function searchOn<Device extends { name: string }>(device: Device, open: (device: Device, signal: AbortSignal) => Promise<Link>,
  pattern: ReturnType<typeof namePattern>, given: string, timeoutMs: number, words: Narrowing = FIND_OPTIONS): Promise<Searched> {
  const signal = AbortSignal.timeout(timeoutMs);
  let linked = false;
  let folder = given;
  try {
    const found = await Promise.race([
      (async () => {
        const link = await open(device, signal);
        linked = true;
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          link.remote[Symbol.dispose]();
          link.close("Search ended");
        };
        signal.addEventListener("abort", close, { once: true });
        if (signal.aborted) close();
        try {
          const info = infoSchema.parse(await plain(link.remote.info()));
          folder = remotePath(info, given);
          return await matchesOn(link.remote, device.name, info, folder, pattern);
        } finally {
          signal.removeEventListener("abort", close);
          close();
        }
      })(),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ]);
    return { device: device.name, state: "found", ...found };
  } catch (error) {
    return searchFailure(device.name, error, { linked, folder, timedOutMs: signal.aborted ? timeoutMs : undefined, words });
  }
}

/** What every device found, newest first, at most ALL_MATCHES, and `over`, saying how to narrow the search, when more matched. */
export function newestFirst(searched: readonly Searched[], words: Narrowing = FIND_OPTIONS): { matches: Match[]; over?: string } {
  const all = searched.flatMap((result) => result.state === "found" ? result.matches : [])
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.device < b.device ? -1 : a.device > b.device ? 1 : a.path < b.path ? -1 : 1));
  if (all.length <= ALL_MATCHES) return { matches: all };
  return { matches: all.slice(0, ALL_MATCHES), over: `more than ${ALL_MATCHES} files match; these are the ${ALL_MATCHES} newest. Give more of the name, ${words.fewer}, or search one folder with ${words.oneFolder}.` };
}

/** What to say of a device that found more files than it gave, with how to narrow the search. */
export const cutShort = (result: { device: string; matches: readonly Match[] }, words: Narrowing = FIND_OPTIONS) =>
  `${result.device}: more files match there; these are the first ${result.matches.length} found. Give more of the name, or search one folder with ${words.oneFolder}.`;
