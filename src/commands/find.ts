import path from "node:path";
import type { RpcStub } from "capnweb";
import { z } from "zod";
import { quote } from "../completion.js";
import { openDeviceLink, type DeviceLink } from "../device-link.js";
import { errorMessage, strictlyPrintable } from "../errors.js";
import { ensureIdentity } from "../identity.js";
import { severalDevices, type ExpectedPeer } from "../options.js";
import { secureReady } from "../secure.js";
import { MAX_TIMEOUT_MS, type ShellApi, type ShellInfo } from "../shell.js";
import { plain } from "../terminal.js";
import { printableJson } from "./audit-cli.js";
import { infoSchema } from "./connect-device.js";
import { remotePath } from "./copy.js";
import { atOnce, failure, summaryLine, type Outcome } from "./multi-run.js";

/**
 * `cns find PATTERN [DEVICE...]`: the files whose names match PATTERN on each paired device that
 * grants this one files, or on those named, at once. Each device is searched with the files
 * grant's glob and stat calls, as cns cp uses that grant, and each match is listed as
 * DEVICE:PATH, newest first, to give to cns cp or cns open.
 */

/** Matches taken from one device at most, and listed from all of them. */
export const DEVICE_MATCHES = 200;
export const ALL_MATCHES = 1000;
/** How long one device has to answer, unless --timeout says otherwise. */
export const FIND_TIMEOUT_MS = 10_000;
/** Paths asked of a device at most, so that links, and folders a [...] lets through, do not count toward its DEVICE_MATCHES. */
const FETCH = 1000;
/** Folders not entered below the one searched, which hold many files and few that anyone saved: hidden ones, such as .git and .cache, and node_modules. */
const SKIPPED = ["**/.*/**", "**/node_modules/**"];
/** A home's folder of app data, not entered when the home is searched: on a Mac, Library holds other apps' containers, caches, mail and cloud drives. */
const APP_DATA: Partial<Record<string, string>> = { darwin: "Library/**", win32: "AppData/**" };
/** The longest pattern the glob call takes. */
const MAX_GLOB = 1024;

export interface FindOptions { in?: string; timeout?: string; json?: boolean }
export interface Match { device: string; path: string; size: number; mtimeMs: number }
type Failed = Exclude<Outcome, { state: "exited" }>;
export type Searched = { device: string; state: "found"; matches: Match[]; cut: boolean } | Failed;
/** What a search uses of a device's link. */
export type Link = Pick<DeviceLink, "remote" | "close">;

const timeoutSchema = z.string().regex(/^\d+$/, `--timeout takes milliseconds, from 1 to ${MAX_TIMEOUT_MS}.`).transform(Number)
  .pipe(z.int().min(1, `--timeout takes milliseconds, from 1 to ${MAX_TIMEOUT_MS}.`).max(MAX_TIMEOUT_MS, `--timeout takes milliseconds, from 1 to ${MAX_TIMEOUT_MS}.`));
// A device chose these: take only what a listing needs, and only values it can show.
const pathsSchema = z.array(z.string().min(1).max(32768)).max(FETCH);
const statSchema = z.object({ kind: z.string(), symlink: z.boolean(), size: z.number().min(0), mtimeMs: z.number().min(-8.64e15).max(8.64e15) });

/** A character, matching in either case: [eE] for e, itself for one without case. */
function eitherCase(char: string): string {
  const cases = new Set([char, char.toLowerCase(), char.toUpperCase()].filter((each) => each.length === 1));
  return cases.size > 1 ? `[${[...cases].join("")}]` : char;
}

/**
 * PATTERN as the glob call takes it, to match a file's name in the folder or any folder below
 * it, and `named`, which says whether a name the device sent matches PATTERN. Letters match in
 * either case, but inside [...], and an accented one written as one character or as its letter
 * and accent, as a Mac may keep it; a PATTERN without * ? [ or { matches names that contain it,
 * as locate does. A name holds no separator, so neither does PATTERN: what the device matches is
 * a path below the folder, which never holds .., and links are never entered.
 */
export function namePattern(pattern: string): { glob: string; named: (name: string) => boolean } {
  if (!pattern) throw new Error("Give part of the file's name: cns find report, or cns find '*.pdf'.");
  if (/[\\/]/.test(pattern)) throw new Error("PATTERN matches a file's name, without a folder: name the folder with --in, as in cns find report --in Documents.");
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
  if (glob.length + 3 > MAX_GLOB) throw new Error("PATTERN is too long: give a shorter part of the name.");
  // A [...] can match the separator, as Doc[!x]* matches Doc/x.pdf: the name alone must match too.
  const matcher = new Bun.Glob(glob);
  return { glob: `**/${glob}`, named: (each) => matcher.match(each) };
}

/** What the device leaves out when it searches `folder`: hidden folders and node_modules, and when that is the home, its app data. */
export function leftOut(info: Pick<ShellInfo, "platform" | "cwd">, folder: string): string[] {
  const data = folder === info.cwd ? APP_DATA[info.platform] : undefined;
  return data ? [...SKIPPED, data] : SKIPPED;
}

/** Whether a stat failed for the file itself, as when it went meanwhile, rather than for the link. */
const systemError = (error: unknown) => /^E[A-Z]+\b/.test(errorMessage(error));

/** The files under `folder` on a device whose names match, at most DEVICE_MATCHES of them, and whether there were more. */
async function matchesOn(remote: RpcStub<ShellApi>, device: string, info: ShellInfo, folder: string, pattern: ReturnType<typeof namePattern>): Promise<{ matches: Match[]; cut: boolean }> {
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
export function searchFailure(device: string, error: unknown, { linked, folder, timedOutMs }: { linked: boolean; folder: string; timedOutMs?: number }): Failed {
  if (timedOutMs !== undefined) {
    const within = timedOutMs % 1000 ? `${timedOutMs} ms` : `${timedOutMs / 1000} second${timedOutMs === 1000 ? "" : "s"}`;
    return linked
      ? { device, state: "failed", reason: `no answer within ${within}. Search one folder with --in PATH, or wait longer with --timeout ${Math.max(timedOutMs * 3, 30_000)}.` }
      : { device, state: "unreachable", reason: `no answer within ${within}` };
  }
  const outcome = failure(device, error, linked ? "failed" : "unreachable") as Failed;
  if (outcome.state !== "failed") return outcome;
  const message = errorMessage(error);
  // Only the folder searched fails the glob for what is on the disk: a folder below it that cannot be read is passed over.
  const reason = /^(ENOENT|ENOTDIR)\b/.test(message) ? `${device} has no folder ${folder}. Give --in a folder it has.`
    : /^EACCES|^EPERM/.test(message) ? `${device} does not let cns read the folder ${folder}. Give --in a folder it can read.`
    : /^The search stopped after looking at/.test(message) ? `the search there looked at too many files and stopped. Search one folder with --in PATH.`
    : /is not a function|unrecognized.key/i.test(message) ? `${device} runs a cns too old to search. Run cns upgrade ${device}.`
    : `${message.replace(/[.\s]*$/, ".")} Run cns doctor ${device} to see why.`;
  return { device, state: "failed", reason };
}

/**
 * Search one device, which has `timeoutMs` to answer: one that does not is given up on, and its
 * link closed, which ends its walk. `open` reaches the device as any command does.
 */
export async function searchOn(device: ExpectedPeer, open: (device: ExpectedPeer, signal: AbortSignal) => Promise<Link>,
  pattern: ReturnType<typeof namePattern>, given: string, timeoutMs: number): Promise<Searched> {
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
    return searchFailure(device.name, error, { linked, folder, timedOutMs: signal.aborted ? timeoutMs : undefined });
  }
}

/** A size as ls -lh writes it: bytes, or K, M, G and T of 1024. */
function shortSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < 4) { value /= 1024; unit++; }
  return unit ? `${value < 10 ? value.toFixed(1) : Math.round(value)}${"KMGT"[unit - 1]}` : String(bytes);
}

/**
 * What cns find prints once each device is done: the matches, newest first, as a table or with
 * `json` one object per line; on stderr a line for each device that was cut short, refused, could
 * not be reached, did not answer in time or was `skipped`; and the exit status.
 */
export function report(searched: readonly Searched[], { pattern, json = false, skipped = [], shell = process.platform === "win32" ? "pwsh" : "bash" }:
  { pattern: string; json?: boolean; skipped?: readonly string[]; shell?: "bash" | "pwsh" }): { stdout: string; stderr: string; code: number } {
  const all = searched.flatMap((result) => result.state === "found" ? result.matches : [])
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.device < b.device ? -1 : a.device > b.device ? 1 : a.path < b.path ? -1 : 1));
  const shown = all.slice(0, ALL_MATCHES);
  // A device chose each path: every character shows as itself, and it is quoted only where this shell needs it.
  const rows = shown.map((match) => [new Date(match.mtimeMs).toISOString().slice(0, 16).replace("T", " "), shortSize(match.size), quote(shell, strictlyPrintable(`${match.device}:${match.path}`))]);
  const width = Math.max(4, ...rows.map(([, size]) => size!.length));
  const lines = json ? shown.map((match) => printableJson({ device: match.device, path: match.path, size: match.size, mtime: new Date(match.mtimeMs).toISOString() }))
    : [["MODIFIED (UTC)", "SIZE", "FILE"], ...rows].map(([date, size, file]) => `${date!.padEnd(16)}  ${size!.padStart(width)}  ${file}`);
  const notes = searched.flatMap((result) => result.state !== "found" ? [summaryLine(result)]
    : result.cut ? [`cns: ${result.device}: more files match there; these are the first ${result.matches.length} found. Give more of the name, or search one folder with --in PATH.`] : []);
  for (const device of skipped) notes.push(`cns: ${device}: not searched: it does not let this device use its files; cns doctor ${device} checks what it grants now.`);
  if (all.length > ALL_MATCHES) notes.push(`cns: more than ${ALL_MATCHES} files match; these are the ${ALL_MATCHES} newest. Give more of the name, name the devices, or search one folder with --in PATH.`);
  const answered = searched.filter((result) => result.state === "found");
  if (answered.length && !all.length) notes.push(strictlyPrintable(`cns: no file named like ${pattern} on ${answered.map((result) => result.device).join(", ")}.`));
  const text = (each: readonly string[]) => each.length ? each.join("\n") + "\n" : "";
  return { stdout: shown.length ? text(lines) : "", stderr: text(notes), code: answered.length === searched.length ? 0 : 1 };
}

/** Run cns find and return its exit status: 0 when every device searched answered, else 1. */
export async function find(pattern: string, names: readonly string[], options: FindOptions): Promise<number> {
  const name = namePattern(pattern);
  const timeoutMs = options.timeout === undefined ? FIND_TIMEOUT_MS : timeoutSchema.parse(options.timeout);
  const paired = severalDevices(names);
  if (!paired.length) throw new Error("No paired devices to search. Pair with one first: cns pair.");
  // Unless named, a device that does not let this one use its files, as saved here, is not asked.
  const devices = names.length ? paired : paired.filter((device) => device.outgoing.includes("files"));
  if (!devices.length) throw new Error("No paired device lets this one use its files; cns peers shows what each grants. To allow it, run on one: cns peer grant NAME files, with this device's name there.");
  const { identity } = ensureIdentity();
  await secureReady();
  const open = (device: ExpectedPeer, signal: AbortSignal) => openDeviceLink(device, identity, signal);
  const searched = await atOnce(devices, (device) => searchOn(device, open, name, options.in ?? "~", timeoutMs));
  const skipped = paired.filter((device) => !devices.includes(device)).map((device) => device.name);
  const { stdout, stderr, code } = report(searched, { pattern, json: options.json, skipped });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  return code;
}
