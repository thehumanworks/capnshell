import path from "node:path";
import { z } from "zod";
import { infoSchema } from "./commands/connect-device.js";
import { remotePath } from "./commands/copy.js";
import { failure, MAX_REASON_CHARS, type Outcome } from "./at-once.js";
import type { DeviceLink } from "./device-link.js";
import { errorMessage, shorten } from "./errors.js";
import { isConfigRefusal } from "./files-grant-rules.js";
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
/** The longest PATTERN, in characters: as long as a file's name can be on the systems cns runs on. */
const MAX_PATTERN = 255;
/**
 * A name a device sends that is longer, in UTF-16 units, is left out before it is checked: a name
 * of 255 bytes of UTF-8, or Windows' 255 units, is never longer. So is a longer path, which is
 * counted, as Windows may keep one.
 */
const MAX_NAME = 255;
const MAX_PATH = 4096;
/** The steps a search's name checks take at most, on every device together: well under a second of CPU. */
const MATCH_STEPS = 2e8;

export interface Match { device: string; path: string; size: number; mtimeMs: number }
export type Failed = Exclude<Outcome, { state: "exited" }>;
/** `tooLong` counts the paths left out as longer than MAX_PATH, when there were any. */
export type Searched = { device: string; state: "found"; matches: Match[]; cut: boolean; tooLong?: number } | Failed;
/** Whether a name matches, until the steps allowed run out: then `spent` is set, and no name matches. */
export type NameMatcher = ((name: string) => boolean) & { spent: boolean };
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

const code = (char: string) => char.codePointAt(0)!;
/** The character a \ before `char` stands for: itself, but \b, \n, \r and \t, which stand for a backspace, newline, return and tab there. */
const escaped = (char: string) => ({ b: "\b", n: "\n", r: "\r", t: "\t" } as Partial<Record<string, string>>)[char] ?? char;
/** A class: the first and last code point of each range in it, one after the other, and whether it holds what they do not. */
interface CharClass { ranges: number[]; negated: boolean }

/**
 * The class that starts after the [ before `at`, and the index past its ], or undefined when no ]
 * ends it: [!...] or [^...] holds what is not listed, a ] first is a member, a-z is a range, and \
 * makes the next character a member.
 */
function charClass(chars: readonly string[], at: number): { set: CharClass; end: number } | undefined {
  let end = at;
  const negated = chars[end] === "!" || chars[end] === "^";
  if (negated) end++;
  // Each range's first and last code point, one after the other.
  const ranges: number[] = [];
  for (let first = true; end < chars.length && (first || chars[end] !== "]"); first = false) {
    let low = chars[end++]!;
    if (low === "\\" && end < chars.length) low = escaped(chars[end++]!);
    if (chars[end] !== "-" || end + 1 >= chars.length || chars[end + 1] === "]") {
      ranges.push(code(low), code(low));
      continue;
    }
    let high = chars[end + 1]!;
    end += 2;
    if (high === "\\" && end < chars.length) high = escaped(chars[end++]!);
    // A range from a later character to an earlier one holds none.
    ranges.push(code(low), code(high));
  }
  if (end >= chars.length) return undefined;
  return { set: { ranges, negated }, end: end + 1 };
}

/** A part of a glob: one character, as its code point, any but / (?) or one of a class; any run of them (*); or alternatives, each a list of parts. */
type Part = number | "?" | CharClass | "*" | Part[][];
/** What a step of the match takes, when not a code point: nothing, any character but /, or one of the class numbered CLASS - take. */
const NONE = -1;
const ANY = -2;
const CLASS = -3;

/**
 * Whether a name matches `glob` as the device's glob matches it there: * and ? within the name,
 * [...] and [!...] with ranges, {a,b} that may nest, a class in which holds its , and }, and \
 * before a character that then stands for itself, but \b, \n, \r and \t; a [ or { that starts
 * nothing stands for itself, as there. A name holds no /, and one that does matches nothing.
 * Plain JavaScript, so that the gateway's Worker, which has no Bun, checks names as cns find does.
 *
 * A device chose the names: each is read once, a character at a time, keeping every place in the
 * glob it may have reached, as a regular expression engine that never backtracks does. A * outside
 * {...} takes any run of characters, so once a name reaches one, no place before it is kept: a
 * name takes at most its length times the steps between two such *. All the names one matcher
 * checks take at most `budget` steps; after that it sets `spent`, and checks no more.
 */
export function nameMatcher(glob: string, budget = MATCH_STEPS): NameMatcher {
  const chars = Array.from(glob);
  // Where the } that closes each { is; a , or } in a class, or after \, is the class's or itself.
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (let at = 0; at < chars.length; at++) {
    if (chars[at] === "\\") at++;
    else if (chars[at] === "[") at = (charClass(chars, at + 1)?.end ?? at + 1) - 1;
    else if (chars[at] === "{") open.push(at);
    else if (chars[at] === "}" && open.length) closes.set(open.pop()!, at);
  }
  let at = 0;
  /** The parts from `at` to the end, or to the , or } at `until` that ends an alternative. */
  const sequence = (until?: number): Part[] => {
    const parts: Part[] = [];
    while (at < chars.length && !(until !== undefined && (at === until || chars[at] === ","))) {
      const char = chars[at++]!;
      const set = char === "[" ? charClass(chars, at) : undefined;
      if (char === "\\" && at < chars.length) parts.push(code(escaped(chars[at++]!)));
      else if (char === "*") {
        if (parts.at(-1) !== "*") parts.push("*");
      } else if (char === "?") parts.push("?");
      else if (set) {
        parts.push(set.set);
        at = set.end;
      } else if (char === "{" && closes.has(at - 1)) {
        const end = closes.get(at - 1)!;
        const alternatives = [sequence(end)];
        while (at < end) {
          at++;
          alternatives.push(sequence(end));
        }
        at = end + 1;
        parts.push(alternatives);
      } else parts.push(code(char));
    }
    return parts;
  };
  const parts = sequence();
  // The steps of the match, built from the end: each takes what `takes` says, then goes on to every step `next` lists;
  // `levels` counts the * outside {...} before it. Step 0 is the end of the glob, where a name that reaches it matches.
  const takes: number[] = [];
  const classes: CharClass[] = [];
  const next: number[][] = [];
  const levels: number[] = [];
  let level = parts.filter((part) => part === "*").length;
  const add = (take: number, after: number[]) => {
    takes.push(take);
    next.push(after);
    levels.push(level);
    return takes.length - 1;
  };
  add(NONE, []);
  const build = (parts: readonly Part[], then: number, outside: boolean): number => {
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index]!;
      if (part === "*") {
        // Take a character and come back, or go on.
        const loop = add(NONE, []);
        next[loop]!.push(add(ANY, [loop]), then);
        then = loop;
        if (outside) level--;
      } else if (typeof part === "number") then = add(part, [then]);
      else if (part === "?") then = add(ANY, [then]);
      else if (Array.isArray(part)) then = add(NONE, part.map((alternative) => build(alternative, then, false)));
      else then = add(CLASS - classes.push(part) + 1, [then]);
    }
    return then;
  };
  const start = build(parts, 0, true);
  const take = Int32Array.from(takes);
  const depth = Int32Array.from(levels);
  // Each class's ranges, one after another: those of class k from bounds[k] to bounds[k + 1], each a first and a last code point.
  const bounds = new Int32Array(classes.length + 1);
  classes.forEach((set, index) => { bounds[index + 1] = bounds[index]! + set.ranges.length; });
  const ranges = Int32Array.from(classes.flatMap((set) => set.ranges));
  const negated = Uint8Array.from(classes.map((set) => set.negated ? 1 : 0));
  /** Whether `step` takes `char`. */
  const allows = (step: number, char: number): boolean => {
    const wants = take[step]!;
    if (wants >= 0) return wants === char;
    if (wants === ANY) return char !== 0x2f;
    const set = CLASS - wants;
    for (let range = bounds[set]!; range < bounds[set + 1]!; range += 2) if (ranges[range]! <= char && char <= ranges[range + 1]!) return negated[set] === 0;
    return negated[set] === 1;
  };
  // Each step's next steps, one after another: those of step i from first[i] to first[i + 1].
  const first = new Int32Array(takes.length + 1);
  for (let step = 0; step < takes.length; step++) first[step + 1] = first[step]! + next[step]!.length;
  const targets = Int32Array.from(next.flat());
  const seen = new Float64Array(takes.length);
  let round = 0;
  // The steps taken so far, by every name this matcher checked: each place reached, or tried on a character, counts one.
  let used = 0;
  const pending = new Int32Array(targets.length + 1);
  let places = new Int32Array(takes.length);
  let reached = new Int32Array(takes.length);
  /**
   * Into `reached`, the steps that take a character reached without taking one from the `waiting`
   * in `pending`, but those before the last * outside {...} reached: how many, or -1 minus that when the end is reached.
   */
  const reach = (waiting: number): number => {
    round++;
    let found = 0;
    let end = false;
    let past = 0;
    let taken = 0;
    while (waiting) {
      taken++;
      const step = pending[--waiting]!;
      if (seen[step] === round) continue;
      seen[step] = round;
      if (take[step] !== NONE) {
        reached[found++] = step;
        if (depth[step]! > past) past = depth[step]!;
      } else if (step === 0) end = true;
      else for (let target = first[step]!; target < first[step + 1]!; target++) pending[waiting++] = targets[target]!;
    }
    let kept = 0;
    for (let each = 0; each < found; each++) if (depth[reached[each]!]! >= past) reached[kept++] = reached[each]!;
    used += taken + found;
    return end ? -1 - kept : kept;
  };
  const matcher = Object.assign((name: string): boolean => {
    if (matcher.spent || name.includes("/")) return false;
    pending[0] = start;
    let result = reach(1);
    for (let index = 0; index < name.length; index++) {
      const live = result < 0 ? -1 - result : result;
      if (!live) return false;
      used += live;
      if (used > budget) {
        matcher.spent = true;
        return false;
      }
      const swap = places;
      places = reached;
      reached = swap;
      const char = name.codePointAt(index)!;
      if (char > 0xffff) index++;
      let taken = 0;
      for (let place = 0; place < live; place++) if (allows(places[place]!, char)) pending[taken++] = targets[first[places[place]!]!]!;
      result = reach(taken);
    }
    return result < 0;
  }, { spent: false });
  return matcher;
}

/**
 * PATTERN as the glob call takes it, to match a file's name in the folder or any folder below
 * it, and `named`, which says whether a name the device sent matches PATTERN. Letters match in
 * either case, but inside [...], and an accented one written as one character or as its letter
 * and accent, as a Mac may keep it; a PATTERN without * ? [ or { matches names that contain it,
 * as locate does. A name holds no separator, so neither does PATTERN: what the device matches is
 * a path below the folder, which never holds .., and links are never entered.
 */
export function namePattern(pattern: string, words: Narrowing = FIND_OPTIONS, budget = MATCH_STEPS): { glob: string; named: NameMatcher } {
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
  if (glob.length + 3 > MAX_GLOB || Array.from(pattern).length > MAX_PATTERN) throw new Error(`${words.pattern} is too long: give a shorter part of the name.`);
  // A [...] can match the separator, as Doc[!x]* matches Doc/x.pdf: the name alone must match too.
  // One search's names, from every device, share the matcher's steps.
  return { glob: `**/${glob}`, named: nameMatcher(glob, budget) };
}

/** What the device leaves out when it searches `folder`: hidden folders and node_modules, and when that is the home, its app data. */
export function leftOut(info: Pick<ShellInfo, "platform" | "cwd">, folder: string): string[] {
  const data = folder === info.cwd ? APP_DATA[info.platform] : undefined;
  return data ? [...SKIPPED, data] : SKIPPED;
}

/**
 * Whether a stat failed for the file itself, as when it went meanwhile, rather than for the link;
 * or because the file, through a link, is in the device's cns configuration folder (files-grant.ts).
 */
const systemError = (error: unknown) => /^E[A-Z]+\b/.test(errorMessage(error)) || isConfigRefusal(errorMessage(error));

/** The files under `folder` on a device whose names match, at most DEVICE_MATCHES of them, whether there were more, and how many paths were too long. */
async function matchesOn(remote: Link["remote"], device: string, info: ShellInfo, folder: string, pattern: ReturnType<typeof namePattern>):
  Promise<{ matches: Match[]; cut: boolean; tooLong?: number }> {
  const paths = info.platform === "win32" ? path.win32 : path.posix;
  const found = pathsSchema.parse(await plain(remote.glob(pattern.glob, folder, { ignore: leftOut(info, folder), limit: FETCH })));
  const tooLong = found.filter((each) => each.length > MAX_PATH).length;
  const named = found.filter((each) => {
    if (each.length > MAX_PATH) return false;
    const name = paths.basename(each);
    return name.length <= MAX_NAME && pattern.named(name);
  });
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
  return { matches: files.slice(0, DEVICE_MATCHES), cut: files.length > DEVICE_MATCHES || found.length >= FETCH, ...tooLong ? { tooLong } : {} };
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
  const message = shorten(errorMessage(error), MAX_REASON_CHARS);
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

/** What to say of a device that answered: that it found more files than it gave, with how to narrow the search, and how many paths were too long. */
export function foundNotes(result: Extract<Searched, { state: "found" }>, words: Narrowing = FIND_OPTIONS): string[] {
  const notes = result.cut ? [`${result.device}: more files match there; these are the first ${result.matches.length} found. Give more of the name, or search one folder with ${words.oneFolder}.`] : [];
  const one = result.tooLong === 1;
  if (result.tooLong) notes.push(`${result.device}: ${result.tooLong} ${one ? "path" : "paths"} longer than ${MAX_PATH} characters ${one ? "was" : "were"} skipped.`);
  return notes;
}

/** What to say when the names took more steps to check than one search may, and the rest were not checked. */
export const tooComplex = (words: Narrowing = FIND_OPTIONS) =>
  `the pattern is too complex for this many names: use fewer * inside {...}, ${words.fewer}, or search one folder with ${words.oneFolder}.`;
