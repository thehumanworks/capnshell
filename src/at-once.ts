import { authExitCode } from "./auth.js";
import { errorMessage } from "./errors.js";
import { explainDenial } from "./peers.js";
import type { ExecResult } from "./shell.js";

/*
 * Running one thing on several devices at once, shared by cns run, cns copy and cns find (in
 * commands/) and by the MCP server's tools, which the gateway Worker bundles. It lives apart from
 * commands/multi-run.ts so that the Worker's bundle never reaches the CLI's commands, which import
 * Bun-only modules such as no-core.ts (bun:ffi) that no Worker can load.
 */

/** Devices the command runs on at once; the others wait for a place. */
export const AT_ONCE = 8;

export type Outcome =
  | { device: string; state: "exited"; exit: Pick<ExecResult, "exitCode" | "signal" | "signalNumber" | "timedOut"> }
  /** The device refused: it no longer accepts this one, or does not grant it shell. */
  | { device: string; state: "refused"; reason: string }
  /** No connection to the device. */
  | { device: string; state: "unreachable"; reason: string }
  /** Connected, but the command did not finish there, as when the link ended. */
  | { device: string; state: "failed"; reason: string };

/** A refusal, with the command that allows it, or else `otherwise`: a closed connection is no refusal. */
export function failure(device: string, error: unknown, otherwise: "unreachable" | "failed"): Exclude<Outcome, { state: "exited" }> {
  const message = errorMessage(error);
  if (authExitCode(error) !== 1) return { device, state: "refused", reason: explainDenial(message, device) };
  return { device, state: otherwise, reason: message };
}

/** `work` on each of `devices`, AT_ONCE at a time, until `signal` aborts; each result where its device was. */
export async function atOnce<T, R>(devices: readonly T[], work: (device: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, devices.length) }, async () => {
    while (next < devices.length && !signal?.aborted) {
      const at = next++;
      results[at] = await work(devices[at]!);
    }
  }));
  return results;
}
