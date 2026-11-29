import { AuthError } from "./auth.js";
import { errorMessage, printable } from "./errors.js";
import type { PeerEntry } from "./peers.js";
import { DEFAULT_RELAY } from "./relay-config.js";
import { CNS_VERSION, compareVersions } from "./version.js";

/**
 * The oldest relay (relay/) and gateway (gateway/) Workers this cns works with. Their owner deploys
 * them by hand, so they do not follow releases, and cns doctor warns when one is older than this.
 * Raise one to the release's version only when that release changes code in the Worker that cns
 * relies on: relay/ or src/relay-hub.ts for the relay; gateway/ or the src code it bundles for the
 * gateway, such as a new path, message, tool or admin action, or a changed protocol. A release that
 * changes neither, or only hardens a Worker against what cns never sends, leaves them, so that it
 * never asks for a redeploy. Neither is ever newer than package.json's version (worker-versions.test.ts).
 *
 * The relay: 1.2.0 added the pairing rooms behind pairing codes, and 1.4.0 made it print its
 * version, which is how cns tells; since then only 2.7.2 changed it, to refuse messages cns never
 * sends. The gateway: 2.3.1 listed its version and tools, 2.4.0 let approvals for all devices reach
 * devices paired later, and 2.6.0 lets a mesh's admin add it (cns mesh add NAME GATEWAY --gateway);
 * since then gateway/ changed only in its README, and its tools and admin actions are the same.
 */
export const MIN_RELAY = "1.4.0";
export const MIN_GATEWAY = "2.6.0";

export type WorkerKind = "relay" | "gateway";

/** How long a Worker has to answer: a few seconds, so that cns doctor and a failed dial never wait long. */
export const CHECK_MS = 3000;

const MINIMUM: Record<WorkerKind, string> = { relay: MIN_RELAY, gateway: MIN_GATEWAY };
/** Since when both Workers print their version: before, the relay printed only `cns relay`. */
const PRINTS_VERSION_SINCE = "1.4.0";
/** The wrangler, at one version, that every command cns and the READMEs give for the Workers runs (worker-versions.test.ts checks them). */
export const WRANGLER = "wrangler@4.151.3";

/**
 * What one GET of a Worker's version page found: `current` (at least what this cns needs), `older`
 * (`version` null when it printed none, as a Worker from before 1.4.0 does), or `not checked`, with why.
 */
export type WorkerCheck =
  | { worker: WorkerKind; url: string; result: "current" | "older"; version: string | null }
  | { worker: WorkerKind; url: string; result: "not checked"; detail: string };

/** Where a relay prints its version: its base URL over HTTP, https://cns.nothuman.work/relay for the built-in one. */
export function relayVersionPage(relay: string): string {
  return relay.replace(/^ws(s?):/, "http$1:").replace(/\/+$/, "");
}

/** Where a gateway prints its version: its root, after the origin gatewayUrl gives. */
export const gatewayVersionPage = (origin: string): string => `${origin}/`;

/**
 * What a Worker's page says it runs, from its first line, which is untrusted: the version in
 * `cns relay 2.20.0` or `cns gateway 2.20.0`, three numbers and two dots and nothing else; null
 * for a line that is exactly `cns relay` or `cns gateway`, as a Worker deployed before 1.4.0
 * printed; undefined for anything else, which is no cns Worker's page.
 */
export function statedVersion(worker: WorkerKind, text: string): string | null | undefined {
  const line = new RegExp(`^cns ${worker}(?: (\\d{1,6}\\.\\d{1,6}\\.\\d{1,6}))?(?:\\r?\\n|$)`).exec(text);
  return line ? line[1] ?? null : undefined;
}

/** The start of a response's body, at most `limit` bytes, so that a page of any size costs no more than a short one. */
async function head(response: Response, limit = 1024): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally { void reader.cancel().catch(() => {}); }
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, limit));
}

/**
 * Ask a Worker which version it runs, with one GET of its version page within `timeoutMs`. Only a
 * page that states a version below what this cns needs, or is the bare `cns relay` of a Worker
 * from before 1.4.0, counts as older. Anything else is not checked: a Worker that does not answer
 * in time, and an answer that is not a cns Worker's, such as a redirect, an error, or a captive
 * portal's or proxy's page. Not checked is a note, never a failure or advice to redeploy.
 */
export async function checkWorker(worker: WorkerKind, url: string, timeoutMs = CHECK_MS): Promise<WorkerCheck> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const notChecked = (detail: string): WorkerCheck => ({ worker, url, result: "not checked", detail });
  const notWorker = `it did not answer as a cns ${worker}`;
  let text: string;
  try {
    // Never followed: a redirect is a portal or a proxy, as the Workers serve their pages themselves.
    const response = await fetch(url, { redirect: "manual", signal: timeout });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return notChecked(`${notWorker} (HTTP ${response.status})`);
    }
    text = await head(response);
  } catch (error) {
    if (timeout.aborted) return notChecked(`no answer within ${timeoutMs / 1000} s`);
    return notChecked(`cannot reach it: ${printable(errorMessage(error)).slice(0, 200)}`);
  }
  const version = statedVersion(worker, text);
  if (version === undefined) return notChecked(notWorker);
  return { worker, url, result: version !== null && compareVersions(version, MINIMUM[worker]) >= 0 ? "current" : "older", version };
}

/** A Worker's line in cns doctor: what it runs, or why it was not checked. */
export function describeWorker(check: WorkerCheck): string {
  const at = `${check.worker} ${check.url}`;
  if (check.result === "not checked") return `${at}: not checked (${check.detail})`;
  if (check.result === "current") return `${at}: cns ${check.version}`;
  return `${at}: ${check.version === null ? `prints no version (deployed before cns ${PRINTS_VERSION_SINCE})` : `cns ${check.version}`}; this cns needs ${MINIMUM[check.worker]} or later`;
}

/**
 * What to tell the person about a Worker older than this cns needs: what it runs, the command that
 * deploys it again, and how to check that it took. cns doctor warns with it, and a failed dial
 * through the built-in relay adds it (relayDialHints).
 */
export function redeployAdvice(check: Extract<WorkerCheck, { result: "current" | "older" }>): string {
  const { worker, url, version } = check;
  const runs = version === null ? `prints no version, as a ${worker} deployed before cns ${PRINTS_VERSION_SINCE} does` : `runs cns ${version}`;
  const effect = worker === "relay" ? "dials through it can fail, as with a bare 404" : "what this cns asks of it can fail";
  return `The ${worker} at ${url} ${runs}, and this cns needs one from ${MINIMUM[worker]} on, so ${effect}. ` +
    `Deploy it again from a checkout of cns ${CNS_VERSION} or later (${worker}/README.md): cd ${worker} && npx ${WRANGLER} deploy. ` +
    `Then curl ${url} should print cns ${worker} ${CNS_VERSION}, or the later version deployed.`;
}

/**
 * The Workers cns doctor checks for this device, with one GET each, at once: the relay when it is
 * the built-in one (one CNS_RELAY names gets a note instead; none when it is off), and the gateway
 * at `gateway` when this device uses one (an Error when CNS_GATEWAY is no gateway address).
 * `builtIn` is the built-in relay, but in tests.
 */
export async function checkWorkers(options: { relay: string | undefined; gateway?: string | Error; builtIn?: string; timeoutMs?: number }): Promise<WorkerCheck[]> {
  const { relay, gateway, builtIn = DEFAULT_RELAY, timeoutMs = CHECK_MS } = options;
  const checks: Array<Promise<WorkerCheck>> = [];
  if (relay !== undefined) {
    checks.push(relay === builtIn ? checkWorker("relay", relayVersionPage(relay), timeoutMs)
      : Promise.resolve({ worker: "relay", url: relay, result: "not checked", detail: "CNS_RELAY names a relay other than the built-in one" }));
  }
  if (gateway instanceof Error) checks.push(Promise.resolve({ worker: "gateway", url: "CNS_GATEWAY", result: "not checked", detail: printable(gateway.message).slice(0, 200) }));
  else if (gateway !== undefined) checks.push(checkWorker("gateway", gatewayVersionPage(gateway), timeoutMs));
  return await Promise.all(checks);
}

/**
 * Whether this device uses a gateway, so that cns doctor checks it: CNS_GATEWAY names one, or a
 * paired device is the gateway. A mesh's record says so; a pairing made with cns gateway pair is
 * a direct one, saved under the name the gateway suggests, gateway (gateway-2 when that was
 * taken), with no address and granting this device nothing, as worthDialing in link-rules.ts
 * tells the gateway's. A gateway paired under another name is checked only with CNS_GATEWAY set.
 * A device that never set up a gateway has none of these, so cns doctor says nothing of one.
 */
export function usesGateway(peers: readonly Pick<PeerEntry, "name" | "addresses" | "grants" | "mesh" | "gateway">[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CNS_GATEWAY) return true;
  return peers.some((peer) => peer.gateway === true || (peer.mesh === undefined && /^gateway(-\d+)?$/.test(peer.name) && !peer.addresses.length && !peer.grants.outgoing.length));
}

/** What relayDialHints gives: the advice for a dial of `addresses` that failed with `error`, or undefined. */
export type RelayHints = (error: unknown, addresses: readonly string[], signal?: AbortSignal) => Promise<string | undefined>;

/** Whether a dial's failure may be the relay's doing: anything but the device refusing this one, which it can do only once reached, or a cancel. */
function mayBeRelayFault(error: unknown): boolean {
  if (error instanceof AuthError) return error.code === "closed";
  return error instanceof Error && error.name !== "AbortError" && error.name !== "TimeoutError";
}

/**
 * For dials through the relay at `relay`: given a dial that failed, redeployAdvice when that relay
 * is older than this cns needs, once per process; else undefined. It asks the relay only after a
 * dial that included it failed without the device refusing (a 404, a connection that closed, or a
 * direct address's failure, which hides the relay's 404 when it comes later), and once per
 * process, within `timeoutMs` and the caller's signal: a dial that works waits for nothing.
 */
export function relayDialHints(relay: string, timeoutMs = CHECK_MS): RelayHints {
  const prefix = `${relay.replace(/\/+$/, "")}/v1/dial/`;
  let check: Promise<WorkerCheck> | undefined;
  let given = false;
  return async (error, addresses, signal) => {
    if (given || signal?.aborted || !addresses.some((address) => address.startsWith(prefix)) || !mayBeRelayFault(error)) return undefined;
    check ??= checkWorker("relay", relayVersionPage(relay), timeoutMs);
    const found = await new Promise<WorkerCheck | undefined>((resolve) => {
      const cancel = () => resolve(undefined);
      signal?.addEventListener("abort", cancel, { once: true });
      void check!.then(resolve).finally(() => signal?.removeEventListener("abort", cancel));
    });
    if (given || found?.result !== "older") return undefined;
    given = true;
    return redeployAdvice(found);
  };
}

/** relayDialHints for the relay built into cns. A relay CNS_RELAY names is a developer's own, and gets none. */
export const builtInRelayHint = relayDialHints(DEFAULT_RELAY);

/** `message` with a hint after it, as one sentence follows another. */
export function withHint(message: string, hint: string): string {
  return `${message}${/[.!?]$/.test(message) ? "" : "."} ${hint}`;
}

/**
 * A dial's error with a hint after its message, as a new error with the original as its cause, so
 * that nothing is set on the original, which a DOMException refuses. It keeps what callers read
 * from it: the original's text first, and an AuthError's class and code, which pick the exit status.
 */
export function hintedError(error: unknown, hint: string): Error {
  const message = withHint(error instanceof Error ? error.message : String(error), hint);
  const hinted = error instanceof AuthError ? new AuthError(error.code, message) : new Error(message);
  hinted.cause = error;
  return hinted;
}
