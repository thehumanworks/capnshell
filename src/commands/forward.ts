import type { RpcStub } from "capnweb";
import { AuthError } from "../auth.js";
import { errorMessage, strictlyPrintable } from "../errors.js";
import { columns, paint } from "../color.js";
import { isConfigRefusal } from "../files-grant-rules.js";
import { portSchema, type PortForward } from "../forward.js";
import type { KeepRequest, KeepResult, KeptForward } from "../kept-forwards.js";
import { allowHint, resolvePeer } from "../peers.js";
import type { ShellApi } from "../shell.js";
import { connectControl, type ControlConnection } from "./daemon.js";
import { Final, overLink, say, type Carrying } from "./link-loop.js";

export { Final, say } from "./link-loop.js";

/** A port operand or option: a number from 1 to 65535. */
export function portOf(value: string, what: string): number {
  const port = portSchema.safeParse(/^\d+$/.test(value) ? Number(value) : NaN);
  if (!port.success) throw new Error(`${what} is a port number from 1 to 65535, not ${value}.`);
  return port.data;
}

/**
 * What a failure to reach the device means, or undefined when it is worth trying again: `first`
 * when nothing was carried yet, `denied` what the device does not let this one do, and `feature`
 * the command a device from before it lacks. The device's own words go through strictlyPrintable.
 */
export function linkFailure(error: unknown, device: string, first: boolean, denied: string, feature?: string): Final | undefined {
  if (error instanceof Final) return error;
  const message = errorMessage(error);
  if (error instanceof AuthError && (error.code === "not-paired" || error.code === "identity-changed" || error.code === "invalid-proof")) {
    return new Final(`${device} ${first ? "does not accept" : "no longer accepts"} this device (${message}).`, 3);
  }
  // A refusal of one path, the device's cns configuration folder, is not a refusal of the device: it fails that request alone.
  if (/^Permission denied/.test(message) && !isConfigRefusal(message)) {
    return new Final(`${device} ${first ? "does not let" : "no longer lets"} this device ${denied}. ${allowHint(message, device) ?? message}`, 4);
  }
  if (feature && new RegExp(`^'${feature}' is not a function`).test(message)) return new Final(`${device} runs a cns from before cns ${feature}; update it: cns upgrade ${device}`, 1);
  return undefined;
}

/** What a failure to reach the forward means, or undefined when it is worth trying again. */
export const forwardFailure = (error: unknown, device: string, port: number, first: boolean) => linkFailure(error, device, first, `reach port ${port}`, "forward");

/** Ask the device for a forward to `port` over `remote`, its shell. */
export async function openForward(remote: RpcStub<ShellApi>, device: string, port: number, first: boolean): Promise<RpcStub<PortForward>> {
  try { return await remote.forward(port) as unknown as RpcStub<PortForward>; }
  catch (error) {
    throw forwardFailure(error, device, port, first) ?? new Error(`${device}: ${errorMessage(error)}`, { cause: error });
  }
}

/** What a forward to `port` on `name` carries over the loop: each connection to that port there. */
function carrying(name: string, port: number, rest: Pick<Carrying<PortForward>, "wake" | "instead"> & { line(via: string, first: boolean): string }): Carrying<PortForward> {
  return {
    what: "forward",
    ...rest.wake === undefined ? {} : { wake: rest.wake },
    instead: rest.instead,
    async open(remote, first) {
      const handle = await openForward(remote, name, port, first);
      return { handle, line: (via) => rest.line(via, first) };
    },
    failure: (error, first) => forwardFailure(error, name, port, first),
    accept: async () => ({ connect: (handle, sink) => handle.connect(sink) }),
  };
}

/**
 * `cns forward DEVICE PORT [--local LOCALPORT]`: listen on 127.0.0.1:LOCALPORT here, and carry
 * each TCP connection to localhost:PORT on the paired device (link-loop.ts). Returns the exit
 * status: 3 when the device no longer accepts this one, 4 when it no longer lets it reach the
 * port, 1 for another failure, and 130, 143 or 129 after Ctrl-C or another signal stopped it.
 */
export async function forward(name: string, portText: string, options: { local?: string; wake?: boolean }): Promise<number> {
  const port = portOf(portText, "PORT");
  const local = options.local === undefined ? port : portOf(options.local, "--local");
  return overLink<PortForward>(name, local, carrying(name, port, {
    wake: options.wake !== false,
    instead: (other) => `cns forward ${name} ${port} --local ${other}`,
    line: (via, first) => first ? `forwarding 127.0.0.1:${local} to localhost:${port} on ${name}, via ${via} (Ctrl-C stops)` : `reconnected to ${name} via ${via}`,
  }));
}

/**
 * What a forward this device's daemon keeps carries (kept-forwards.ts): cns forward's, saying
 * each link in the daemon's log. It never wakes the device: a device asleep is reached once it
 * wakes and its daemon links to this one's.
 */
export function keptCarrying(name: string, port: number): Carrying<PortForward> {
  return carrying(name, port, {
    instead: (other) => `cns forward --stop ${name} ${port}, then cns forward ${name} ${port} --local ${other} --keep`,
    line: (via) => `forwarding to localhost:${port} on ${name}, via ${via}.`,
  });
}

/** This device's daemon, which keeps forwards, or an error that says to start it. */
async function keeper(state: string | undefined): Promise<ControlConnection> {
  try { return await connectControl(state); }
  catch (error) {
    const none = error instanceof Error && "code" in error && error.code === "ENOENT";
    throw new Error(`${none ? "No daemon runs on this device" : errorMessage(error)}. This device's daemon keeps forwards: start it with cns up (cns up --install starts it at login too), then run this again.`, { cause: error });
  }
}

/** A call to the daemon's kept forwards, or an error that says to restart a daemon from before them. */
async function ask<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); }
  catch (error) {
    if (/'forward\w+' is not a function/.test(errorMessage(error))) throw new Error("This device's daemon runs a cns from before cns forward --keep. Restart it on this cns with cns daemon restart, then run this again.", { cause: error });
    throw error;
  }
}

/** What a kept forward does now, in a few words. */
export function keptState(forward: KeptForward): string {
  if (forward.state === "listening") return `listening, via ${forward.via}`;
  if (forward.state === "waiting") return `waiting for the link to ${forward.device}${forward.why === undefined ? "" : `; the daemon's last try to link was refused: ${forward.why}`}`;
  return `error: ${forward.why}`;
}

/**
 * `cns forward DEVICE PORT --keep [--local LOCALPORT]`: hand the forward to this device's daemon,
 * which listens on 127.0.0.1:LOCALPORT, carries each connection over its standing link to the
 * device, and keeps it, across link losses and its own restarts, until --stop. Returns the exit
 * status: 0 once kept; when it was not kept, 4 when the device refused this one the port, 3 when
 * it no longer accepts this one or was removed here meanwhile, else 1.
 */
export async function keepForward(name: string, portText: string, options: { local?: string; state?: string }): Promise<number> {
  const port = portOf(portText, "PORT");
  const local = options.local === undefined ? port : portOf(options.local, "--local");
  const { publicKey } = resolvePeer(name);
  const control = await keeper(options.state);
  try {
    const request: KeepRequest = { publicKey, port, local };
    const result = await ask(() => control.remote.forwardKeep(request) as unknown as Promise<KeepResult>);
    if ("refused" in result) {
      say(`not kept: ${result.refused}`);
      return result.code;
    }
    say(`${result.already ? "kept already" : "kept"}: 127.0.0.1:${local} to localhost:${port} on ${name}, by this device's daemon; ${keptState(result.kept)}. ` +
      `cns forward --list shows it; cns forward --stop ${name} ${port} ends it.`);
    return 0;
  } finally { control.close(); }
}

/** `cns forward --list`: the forwards this device's daemon keeps, one line each, with what each does now. */
export async function listKept(options: { json?: boolean; state?: string }): Promise<number> {
  const control = await keeper(options.state);
  let forwards: KeptForward[];
  try { forwards = await ask(() => control.remote.forwardList() as unknown as Promise<KeptForward[]>); }
  finally { control.close(); }
  if (options.json) { console.log(JSON.stringify(forwards, null, 2)); return 0; }
  if (!forwards.length) { console.error("No forward is kept here. cns forward DEVICE PORT --keep keeps one."); return 0; }
  const table = [["DEVICE", "PORT", "LOCAL", "STATE"], ...forwards.map((each) => [strictlyPrintable(each.device), String(each.port), `127.0.0.1:${each.local}`, strictlyPrintable(keptState(each))])];
  console.log(columns(table, paint(process.stdout)));
  return 0;
}

/** `cns forward --stop DEVICE PORT`: end the forward this device's daemon keeps there. */
export async function stopKept(name: string, portText: string, options: { state?: string }): Promise<number> {
  const port = portOf(portText, "PORT");
  const control = await keeper(options.state);
  try {
    const stopped = await ask(() => control.remote.forwardStop(name, port) as unknown as Promise<KeptForward>);
    say(`stopped: 127.0.0.1:${stopped.local} to localhost:${port} on ${name} is no longer kept.`);
    return 0;
  } finally { control.close(); }
}
