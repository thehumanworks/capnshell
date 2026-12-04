import { z } from "zod";
import { quote } from "../completion.js";
import { openDeviceLink } from "../device-link.js";
import { strictlyPrintable } from "../errors.js";
import { FIND_TIMEOUT_MS, foundNotes, namePattern, newestFirst, searchOn, tooComplex, type Searched } from "../find.js";
import { ensureIdentity } from "../identity.js";
import { severalDevices, type ExpectedPeer } from "../options.js";
import { secureReady } from "../secure.js";
import { MAX_TIMEOUT_MS } from "../shell.js";
import { printableJson } from "./audit-cli.js";
import { atOnce, summaryLine } from "./multi-run.js";

/**
 * `cns find PATTERN [DEVICE...]`: the files whose names match PATTERN on each paired device that
 * grants this one files, or on those named, at once. Each device is searched with the files
 * grant's glob and stat calls (src/find.ts, which the MCP tool find_files shares), and each match
 * is listed as DEVICE:PATH, newest first, to give to cns cp or cns open.
 */

export interface FindOptions { in?: string; timeout?: string; json?: boolean }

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
 * What cns find prints once each device is done: the matches, newest first, as a table or with
 * `json` one object per line; on stderr a line for each device that was cut short, sent paths too
 * long, refused, could not be reached, did not answer in time or was `skipped`, and one when the
 * names took the steps allowed before all were checked (`spent`); and the exit status.
 */
export function report(searched: readonly Searched[], { pattern, json = false, skipped = [], spent = false, shell = process.platform === "win32" ? "pwsh" : "bash" }:
  { pattern: string; json?: boolean; skipped?: readonly string[]; spent?: boolean; shell?: "bash" | "pwsh" }): { stdout: string; stderr: string; code: number } {
  const { matches: shown, over } = newestFirst(searched);
  // A device chose each path: every character shows as itself, and it is quoted only where this shell needs it.
  const rows = shown.map((match) => [new Date(match.mtimeMs).toISOString().slice(0, 16).replace("T", " "), shortSize(match.size), quote(shell, strictlyPrintable(`${match.device}:${match.path}`))]);
  const width = Math.max(4, ...rows.map(([, size]) => size!.length));
  const lines = json ? shown.map((match) => printableJson({ device: match.device, path: match.path, size: match.size, mtime: new Date(match.mtimeMs).toISOString() }))
    : [["MODIFIED (UTC)", "SIZE", "FILE"], ...rows].map(([date, size, file]) => `${date!.padEnd(16)}  ${size!.padStart(width)}  ${file}`);
  const notes = searched.flatMap((result) => result.state !== "found" ? [summaryLine(result)] : foundNotes(result).map((note) => `cns: ${note}`));
  for (const device of skipped) notes.push(`cns: ${device}: not searched: it does not let this device use its files; cns doctor ${device} checks what it grants now.`);
  if (spent) notes.push(`cns: ${tooComplex()}`);
  if (over) notes.push(`cns: ${over}`);
  const answered = searched.filter((result) => result.state === "found");
  if (answered.length && !shown.length) notes.push(strictlyPrintable(`cns: no file named like ${pattern} on ${answered.map((result) => result.device).join(", ")}.`));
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
  const { stdout, stderr, code } = report(searched, { pattern, json: options.json, skipped, spent: name.named.spent });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  return code;
}
