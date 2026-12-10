import { authExitCode } from "./auth.js";
import { columns, plain, type Paint } from "./color.js";
import { errorMessage, printable, shorten, strictlyPrintable } from "./errors.js";
import { explainDenial, type Grant } from "./peers.js";
import { describeExit } from "./session-text.js";
import type { PtySessionInfo } from "./shell.js";

/**
 * Every paired device's named sessions at once, for `cns sessions` without a device and for
 * `cns ui`. Each device is asked over its own connection, in parallel, so one that is slow or
 * unreachable delays the answer by at most `timeoutMs` and never hides the others.
 */

/** How long one device has to answer before it is reported unreachable. */
export const LIST_TIMEOUT_MS = 10_000;

/** A saved paired device, as much of it as deciding whether to ask it needs. */
export interface FleetDevice {
  name: string;
  /** What the device said it lets this one do; the daemon refreshes it whenever it links. Unknown, as for the gateway's devices: it is asked. */
  outgoing?: readonly Grant[];
}

export type DeviceSessions =
  /** The device answered. */
  | { device: string; state: "listed"; sessions: PtySessionInfo[]; via?: "direct" | "relay" }
  /** Not asked: as saved, the device does not let this one list its sessions. */
  | { device: string; state: "not-granted"; reason: string }
  /** Asked, and the device refused: it no longer accepts this one, or a grant was taken back. */
  | { device: string; state: "refused"; reason: string }
  /** Asked, and no answer came: offline, unreachable or too slow. */
  | { device: string; state: "unreachable"; reason: string };

/** Ask one device for its sessions; `signal` aborts when the device has taken too long. */
export type AskDevice<T extends FleetDevice = FleetDevice> = (device: T, signal: AbortSignal) => Promise<{ sessions: PtySessionInfo[]; via?: "direct" | "relay" }>;

/** Whether to ask a device at all: listing needs `sessions:list`, which a device without it would refuse. */
export function shouldAsk(device: FleetDevice): DeviceSessions | undefined {
  if (!device.outgoing || device.outgoing.includes("sessions:list")) return undefined;
  return {
    device: device.name, state: "not-granted",
    reason: `${device.name} does not let this device list its sessions (sessions:list); cns doctor ${device.name} checks what it grants now`,
  };
}

/** The most of a device's own message a reason keeps. */
export const MAX_REASON_CHARS = 300;

/** What a failed ask means: refused by the device, or no answer from it. `timedOutMs` is set when it took too long. */
export function failure(device: string, error: unknown, timedOutMs?: number): DeviceSessions {
  if (timedOutMs !== undefined) return { device, state: "unreachable", reason: `no answer within ${timedOutMs < 1000 ? `${timedOutMs} ms` : `${Math.round(timedOutMs / 1000)} seconds`}` };
  // A device chose the message, and may send megabytes of it: a reason is a line.
  const message = printable(shorten(errorMessage(error), MAX_REASON_CHARS));
  // A connection that closed, as the relay closes one to a device that does not answer, refused nothing.
  if (authExitCode(error) !== 1) return { device, state: "refused", reason: explainDenial(message, device) };
  return { device, state: "unreachable", reason: message };
}

/** Ask every device that may be asked, in parallel, and report each in the order given. */
export async function listEverywhere<T extends FleetDevice>(devices: readonly T[], ask: AskDevice<T>, { timeoutMs = LIST_TIMEOUT_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<DeviceSessions[]> {
  return await Promise.all(devices.map(async (device): Promise<DeviceSessions> => {
    const skipped = shouldAsk(device);
    if (skipped) return skipped;
    const deadline = AbortSignal.timeout(timeoutMs);
    const aborted = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const answer = await new Promise<Awaited<ReturnType<AskDevice<T>>>>((resolve, reject) => {
        const stop = () => reject(aborted.reason);
        if (aborted.aborted) return stop();
        aborted.addEventListener("abort", stop, { once: true });
        ask(device, aborted).then(resolve, reject).finally(() => aborted.removeEventListener("abort", stop));
      });
      return { device: device.name, state: "listed", sessions: answer.sessions, ...answer.via ? { via: answer.via } : {} };
    } catch (error) {
      signal?.throwIfAborted();
      return failure(device.name, error, deadline.aborted ? timeoutMs : undefined);
    }
  }));
}

/** One table of every listed session, with a header (`p` colors it for a terminal), or "" when no device holds any. */
export function formatEverywhere(results: readonly DeviceSessions[], p: Paint = plain): string {
  // Devices chose every cell but the first: each character shows as itself, so none can add a row.
  const rows = results.flatMap((result) => result.state !== "listed" ? [] : result.sessions.map((session) => [
    result.device, ...[session.name, session.exit ? describeExit(session.exit) : "running", `${session.cols}x${session.rows}`,
      String(session.viewers), session.title || session.command || "(login shell)"].map(strictlyPrintable),
  ]));
  if (!rows.length) return "";
  return columns([["DEVICE", "NAME", "STATUS", "SIZE", "ATTACHED", "TITLE OR COMMAND"], ...rows], p, (cell, column) => column === 2 && cell === "running" ? "green" : undefined);
}

/** What a device that could not be listed says, as `device: state: reason`. */
const unlisted = (result: Exclude<DeviceSessions, { state: "listed" }>) => `${result.device}: ${result.state === "not-granted" ? "not listed" : result.state}: ${strictlyPrintable(result.reason)}`;

/** A line for each device that could not be listed, and a summary when nothing was listed at all. */
export function notesEverywhere(results: readonly DeviceSessions[]): string[] {
  const notes = results.flatMap((result) => result.state === "listed" ? [] : [unlisted(result)]);
  const listed = results.filter((result) => result.state === "listed");
  if (!results.length) notes.push("No paired devices. Run cns pair to pair with another device.");
  else if (listed.length && listed.every((result) => !result.sessions.length)) {
    notes.push(`No named sessions on ${listed.map((result) => result.device).join(", ")}.`);
  }
  return notes;
}

/** The exit status: 1 when a device that was asked did not answer, else 0. */
export const everywhereExitCode = (results: readonly DeviceSessions[]) => results.some((result) => result.state === "refused" || result.state === "unreachable") ? 1 : 0;

/** What pickDevice's errors and notes say to run: cns commands, or for cns mcp its tools and arguments. */
export interface PickWords {
  /** The first line when no device has the session; `listed` are the devices that answered. */
  none(name: string, listed: readonly string[]): string;
  /** What lists one device's sessions. */
  listOne(device: string): string;
  /** What lists every device's sessions. */
  listAll: string;
  /** What to run for a device that did not answer. */
  unreachable(device: string): string;
  /** What the devices are called, in the plural: devices, or peers. */
  noun: string;
  /** What asks: this device, or this server. */
  asker: string;
}
const CLI_WORDS: PickWords = {
  none: (name) => `No paired device has a session named ${name}. cns sessions lists every device's sessions.`,
  listOne: (device) => `cns sessions ${device}`,
  listAll: "cns sessions",
  unreachable: (device) => `Run cns doctor ${device} to see why.`,
  noun: "devices",
  asker: "this device",
};

/**
 * The device to use for a session named without its device: the one device whose session `name`
 * runs, or else whose session by that name has ended. Several are an error that gives `again`, the
 * command with each device, and none an error that names each device that could not be listed.
 * `hidden` are the devices not asked, as they do not let this one list sessions, that let it do what
 * the command does: each may have one too. A command that `writes` (keys, kill) is then an error as
 * for several; another uses the one listed. The note says which was chosen when it or another has
 * ended, or a device could not be listed or asked. A device in `hidden` that refused when asked, as
 * one whose grants are not known here, is said once, as hidden. `words` say what to run, cns
 * commands by default.
 */
export function pickDevice(results: readonly DeviceSessions[], name: string, again: (device: string) => string,
  { hidden = [], writes = false, words = CLI_WORDS }: { hidden?: readonly string[]; writes?: boolean; words?: PickWords } = {}): { device: string; note?: string } {
  const found = results.flatMap((result) => result.state !== "listed" ? [] : result.sessions.filter((session) => session.name === name).map((session) => ({ device: result.device, session })));
  const running = found.filter(({ session }) => session.running);
  const chosen = running.length ? running : found;
  const maybe = hidden.map((device) => `${device} may have one too, as it does not let ${words.asker} list its sessions`);
  if (chosen.length > 1 || (chosen.length === 1 && writes && hidden.length)) {
    const head = chosen.length > 1 ? `${chosen.length} ${words.noun} have a session named ${name}` : `${chosen[0]!.device} has a session named ${name}`;
    throw new Error([[head, ...maybe].join("; ") + ". Name the one you mean:", ...[...chosen.map(({ device }) => device), ...hidden].map((device) => `  ${again(device)}`)].join("\n"));
  }
  if (!chosen.length) {
    if (!results.length) throw new Error("No paired devices. Run cns pair to pair with another device.");
    const notes = results.flatMap((result) => result.state === "listed" ? [] : [result.state === "unreachable" ? `${unlisted(result).replace(/[.\s]*$/, "")}. ${words.unreachable(result.device)}` : unlisted(result)]);
    // cns screen studio names the session studio, not the device.
    const paired = results.some((result) => result.device === name) ? [`${name} is a paired device: ${words.listOne(name)} lists its sessions.`] : [];
    const listed = results.flatMap((result) => result.state === "listed" ? [result.device] : []);
    throw new Error([words.none(name, listed), ...paired, ...notes].join("\n"));
  }
  const [{ device, session }] = chosen as [typeof found[number]];
  const ended = found.filter((match) => match.device !== device).map((match) => match.device);
  const silent = results.filter((result) => (result.state === "refused" || result.state === "unreachable") && !hidden.includes(result.device)).map((result) => result.device);
  const said = [
    session.running ? `Using ${name} on ${device}` : `Using ${name} on ${device}, which has ended (${session.exit ? strictlyPrintable(describeExit(session.exit)) : "ended"}): no ${words.noun.slice(0, -1)} runs one by that name`,
    ...ended.length ? [`the one on ${ended.join(", ")} has ended`] : [],
    ...silent.length ? [`${silent.join(", ")} could not be listed (${words.listAll} says why)`] : [],
    ...maybe,
  ];
  return { device, ...!session.running || said.length > 1 ? { note: `${said.join("; ")}.` } : {} };
}
