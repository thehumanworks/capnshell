import type { RpcStub } from "capnweb";
import { AuthError } from "../auth.js";
import { errorMessage } from "../errors.js";
import { portSchema, type PortForward } from "../forward.js";
import { allowHint } from "../peers.js";
import type { ShellApi } from "../shell.js";
import { Final, overLink } from "./link-loop.js";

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
export function linkFailure(error: unknown, device: string, first: boolean, denied: string, feature: string): Final | undefined {
  if (error instanceof Final) return error;
  const message = errorMessage(error);
  if (error instanceof AuthError && (error.code === "not-paired" || error.code === "identity-changed" || error.code === "invalid-proof")) {
    return new Final(`${device} ${first ? "does not accept" : "no longer accepts"} this device (${message}).`, 3);
  }
  if (/^Permission denied/.test(message)) {
    return new Final(`${device} ${first ? "does not let" : "no longer lets"} this device ${denied}. ${allowHint(message, device) ?? message}`, 4);
  }
  if (new RegExp(`^'${feature}' is not a function`).test(message)) return new Final(`${device} runs a cns from before cns ${feature}; update it: cns upgrade ${device}`, 1);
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

/**
 * `cns forward DEVICE PORT [--local LOCALPORT]`: listen on 127.0.0.1:LOCALPORT here, and carry
 * each TCP connection to localhost:PORT on the paired device (link-loop.ts). Returns the exit
 * status: 3 when the device no longer accepts this one, 4 when it no longer lets it reach the
 * port, 1 for another failure, and 130, 143 or 129 after Ctrl-C or another signal stopped it.
 */
export async function forward(name: string, portText: string, options: { local?: string; wake?: boolean }): Promise<number> {
  const port = portOf(portText, "PORT");
  const local = options.local === undefined ? port : portOf(options.local, "--local");
  return overLink<PortForward>(name, local, {
    what: "forward",
    wake: options.wake !== false,
    instead: (other) => `cns forward ${name} ${port} --local ${other}`,
    async open(remote, first) {
      const handle = await openForward(remote, name, port, first);
      return { handle, line: (via) => first ? `forwarding 127.0.0.1:${local} to localhost:${port} on ${name}, via ${via} (Ctrl-C stops)` : `reconnected to ${name} via ${via}` };
    },
    failure: (error, first) => forwardFailure(error, name, port, first),
    accept: async () => ({ connect: (handle, sink) => handle.connect(sink) }),
  });
}
