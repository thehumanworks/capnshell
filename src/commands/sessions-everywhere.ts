import { paint } from "../color.js";
import { quote } from "../completion.js";
import { openDeviceLink } from "../device-link.js";
import { everywhereExitCode, formatEverywhere, listEverywhere, notesEverywhere, pickDevice, type DeviceSessions } from "../fleet-sessions.js";
import { ensureIdentity } from "../identity.js";
import type { PeerConfig, SessionCommand } from "../options.js";
import { reachablePeers, resolvePeer } from "../peers.js";
import { secureReady } from "../secure.js";
import type { PtySessionInfo } from "../shell.js";
import { plain } from "../terminal.js";

/**
 * Every paired device's named sessions, for `cns sessions` without a device. Each device is
 * reached as any command reaches it, through the local daemon's standing link when it has one; a
 * device that may not be listed is reported without being dialed.
 */
async function listAll(): Promise<DeviceSessions[]> {
  const { identity } = ensureIdentity();
  await secureReady();
  const devices = reachablePeers().map((peer) => ({ name: peer.name, publicKey: peer.publicKey, addresses: peer.addresses, outgoing: peer.grants.outgoing }));
  return await listEverywhere(devices, async (device, signal) => {
    const link = await openDeviceLink(device, identity, signal);
    // A device that answers too late must not keep this command waiting on its link.
    const close = () => { link.remote[Symbol.dispose](); link.close("Listing ended"); };
    signal.addEventListener("abort", close, { once: true });
    try {
      const sessions = await plain(link.remote.ptySessions() as unknown as Promise<PtySessionInfo[]>);
      return { sessions, via: link.via };
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
  });
}

/** `cns sessions` without a device: every paired device's named sessions in one table. */
export async function sessionsEverywhere({ json = false }: { json?: boolean } = {}): Promise<number> {
  const results = await listAll();
  if (json) process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  else {
    const table = formatEverywhere(results, paint(process.stdout));
    if (table) process.stdout.write(table + "\n");
    for (const note of notesEverywhere(results)) process.stderr.write(`cns: ${note}\n`);
  }
  return everywhereExitCode(results);
}

/**
 * shell --attach, screen and keys given a session's name without its device: the command for the
 * device that `cns sessions` finds runs it (fleet-sessions.ts pickDevice). kill is not run, as it
 * ends work: it says the command with the device instead.
 */
export async function onDeviceOfSession(command: SessionCommand): Promise<PeerConfig> {
  const name = command.name!;
  const { device, note } = pickDevice(await listAll(), name, (device) => withDevice(command, device));
  if (command.role === "kill") throw new Error(`kill ends the session, so it takes the device: ${withDevice(command, device)}`);
  if (note) process.stderr.write(`cns: ${note}\n`);
  return { ...command, expect: resolvePeer(device) };
}

/** The command with its device, quoted for this device's shell: for keys, with what it types. */
function withDevice({ role, name, keys = [], literal }: SessionCommand, device: string): string {
  if (role === "shell") return `cns shell ${device} --attach ${name}`;
  const shell = process.platform === "win32" ? "pwsh" : "bash";
  const typed = keys.map((key) => quote(shell, key));
  return [`cns ${role} ${device} ${name}`, ...literal ? ["--literal"] : [], ...keys.some((key) => key.startsWith("-")) ? ["--"] : [], ...typed].join(" ");
}
