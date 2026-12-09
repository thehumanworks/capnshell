import { setTimeout as delay } from "node:timers/promises";
import { AuthError, authExitCode } from "../auth.js";
import { errorMessage, strictlyPrintable } from "../errors.js";
import { explainDenial, getPeer, IPV4_PATTERN, MAC_PATTERN, reachablePeers, resolvePeer, type LanCard, type PeerEntry } from "../peers.js";
import { RETRY_MIN_MS } from "../shell-recovery.js";
import { cardAddress, holds, lanCards, macAddress, sendMagicPacket, usable, WAKE_PORT, wakeable, wakeHere, type SendPacket } from "../wake.js";
import { hintedError } from "../worker-versions.js";
import { connectDevice } from "./connect-device.js";
import { shellWord } from "../paste.js";
import { commandLine, reachDevice, why, type Device, type Reach } from "./upgrade.js";

/**
 * `cns wake DEVICE`: wake a sleeping paired device with a Wake-on-LAN packet sent from a device on
 * its network, as its last saved network cards say (wake.ts): this device, and each paired device
 * that said it is on that network, through the shell grant it gives this one, by running its own
 * `cns wake --mac MAC --address IP` there, as cns run would. Each is asked, as two networks far
 * apart can have the same numbers; one that sends is enough. --via names the one that sends.
 */

/** Who sends the packet, null for this device, and for which of the sleeping device's cards. */
export interface Sender { device: string | null; cards: LanCard[] }

type Peer = Pick<PeerEntry, "name" | "publicKey" | "lan" | "gateway" | "grants">;

/**
 * Who sends the packet to wake `sleeper`: `via` alone when it is named, else this device when one of
 * its networks holds a card of the sleeping device, and each paired device whose saved cards say the
 * same of it, leaving out those that do not let this one run commands while another can send. The
 * cns gateway, which is on no local network, never sends one. Throws, with what to do, when cns
 * knows no card of the device that a packet wakes, or no device on its network.
 */
export function planWake(sleeper: Pick<PeerEntry, "name" | "publicKey" | "lan" | "grants">, here: readonly LanCard[], peers: readonly Peer[], via?: string): Sender[] {
  const { name } = sleeper;
  if (sleeper.lan === undefined) {
    throw new Error(`cns does not know ${name}'s network card yet: this device's daemon learns it from ${name}'s daemon over their link, while ${name} is awake and both run a cns that has cns wake. ` +
      `Wake ${name} by hand this once. Then keep a daemon running here (cns up), and once cns peers shows ${name} online, run cns upgrade ${name} if it shows an older cns there; cns wake ${name} works from then on.`);
  }
  // A daemon tells its cards only to a device it lets use something.
  if (!sleeper.lan.length && !sleeper.grants.outgoing.length) {
    throw new Error(`${name} lets this device use nothing, so it tells this one none of its network cards. Have ${name} grant this device what it should use there (cns peer grant on ${name}); once cns peers shows ${name} online with that access, cns wake ${name} works. ` +
      `Until then, send the packet from a device on its network: cns wake --mac MAC there.`);
  }
  const known = sleeper.lan.filter(usable);
  if (!known.length) {
    throw new Error(`${name} said it has no network card with an IPv4 address on a local network, and a Wake-on-LAN packet goes out as an IPv4 broadcast, so cns cannot wake ${name}, as when it uses IPv6 only. Wake it by hand.`);
  }
  const cards = known.filter(wakeable);
  if (!cards.length) {
    throw new Error(`cns knows no card of ${name} that a packet wakes: ${known.map((card) => card.mac).join(", ")} ${known.length === 1 ? "is" : "are"} virtual or locally administered, as a bridge such as br0, a virtual machine's or WSL's card, or a Wi-Fi private address is. ` +
      `If its wired card sits in a bridge, find that card's MAC address on ${name} (ip link), then send the packet from a device on its network: cns wake --mac MAC on that device, or cns run DEVICE -- cns wake --mac MAC from here.`);
  }
  if (via !== undefined) return [{ device: via, cards }];
  const on = (mine: readonly LanCard[]) => cards.filter((card) => mine.filter(usable).some((own) => holds(own.cidr, cardAddress(card))));
  const candidates: Array<Sender & { shell: boolean }> = [{ device: null, cards: on(here), shell: true }];
  for (const peer of peers) {
    if (peer.publicKey !== sleeper.publicKey && !peer.gateway) candidates.push({ device: peer.name, cards: on(peer.lan ?? []), shell: peer.grants.outgoing.includes("shell") });
  }
  const chosen = candidates.filter((candidate) => candidate.cards.length);
  if (!chosen.length) {
    throw new Error(`No device cns knows to be on ${name}'s network (${cards.map((card) => card.cidr).join(", ")}) can send the packet: this device is not on it, and no paired device has said it is. ` +
      `Name one that is: cns wake ${name} --via DEVICE. A device tells this one which networks it is on when its daemon links to this one's, while it lets this device use something and both run a cns that has cns wake; cns peers shows which are online.`);
  }
  // Only when none of them may send is each asked anyway, so that the report says what to grant.
  const able = chosen.filter((candidate) => candidate.shell);
  return (able.length ? able : chosen).map(({ device, cards }) => ({ device, cards }));
}

/** What became of one sender. Every text in it is strictlyPrintable when reportLine prints it. */
export type Outcome =
  | { from: string | null; result: "sent"; macs: string[]; to?: string[] }
  /** `refused`: the device did not accept this one, or does not let it run commands. */
  | { from: string | null; result: "failed"; reason: string; next?: string; refused?: boolean };

/** The report's line for one sender. */
export function reportLine(sleeper: string, outcome: Outcome): string {
  const from = outcome.from ?? "this device";
  const line = outcome.result === "sent"
    ? `${sleeper}: magic packet sent from ${from} for ${outcome.macs.join(", ")}${outcome.to ? ` to ${outcome.to.join(", ")}` : ""}`
    : `${sleeper}: not sent from ${from}: ${outcome.reason.replace(/\.$/, "")}${outcome.next ? `. ${outcome.next}` : ""}`;
  // Devices said much of it: each character shows as itself.
  return strictlyPrintable(line);
}

/** 0 when a packet went out, else 4 when each sender refused this device, as for a missing grant, else 1. */
export function wakeExitCode(outcomes: readonly Outcome[]): number {
  if (outcomes.some((outcome) => outcome.result === "sent")) return 0;
  return outcomes.length && outcomes.every((outcome) => outcome.result === "failed" && outcome.refused) ? 4 : 1;
}

/**
 * The words of cns wake --mac for a device's command line. Only checked text goes there: a MAC
 * address and an IPv4 address that match strict patterns, quoted for the device's shell besides.
 */
export function wakeArguments(card: LanCard, shell: Device["shell"]): string[] {
  const address = cardAddress(card);
  if (!MAC_PATTERN.test(card.mac) || !IPV4_PATTERN.test(address)) throw new Error(`${strictlyPrintable(card.mac)} at ${strictlyPrintable(address)} is not a card cns sends a packet for.`);
  return ["wake", "--mac", shellWord(card.mac, shell), "--address", shellWord(address, shell)];
}

/** How long cns wake may run on a device: it sends for a third of a second. */
const RUN_MS = 15_000;
/**
 * How long a sender has to answer: one cns chose may sleep too and must not hold up the command for
 * long, while one --via names gets as long as cns run's, as it may be reached only through a slow relay.
 */
const CONNECT_MS = 5_000;
const VIA_CONNECT_MS = 20_000;
const reachWithin = (ms: number, signal?: AbortSignal): Reach => (name) =>
  reachDevice(name, (device) => connectDevice(resolvePeer(device), signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)));

/** Send from this device, for each card. */
async function fromHere(cards: readonly LanCard[], here: readonly LanCard[], send: SendPacket): Promise<Outcome> {
  const macs: string[] = [];
  const to = new Set<string>();
  let reason = "";
  for (const card of cards) {
    try {
      for (const address of await wakeHere(card.mac, cardAddress(card), here, send)) to.add(address);
      macs.push(card.mac);
    } catch (error) { reason = errorMessage(error); }
  }
  return macs.length ? { from: null, result: "sent", macs, to: [...to] } : { from: null, result: "failed", reason };
}

/** An error reaching the device or running the command there: refused, so a person must act, or no answer. */
function fault(name: string, error: unknown): Outcome {
  const message = errorMessage(error);
  if (error instanceof AuthError || /^Permission denied/.test(message)) return { from: name, result: "failed", reason: explainDenial(message, name), refused: true };
  return { from: name, result: "failed", reason: `unreachable (${message.replace(/\.$/, "")})`, next: `cns doctor ${name} shows how it is reached` };
}

/**
 * Have paired device `name` send the packet, for each card, by its own cns wake --mac. `hasWake`:
 * its daemon has told this one its cards, so the daemon has cns wake, whatever cns its PATH finds.
 */
async function fromDevice(name: string, sleeper: string, cards: readonly LanCard[], hasWake: boolean, reach: Reach, signal?: AbortSignal): Promise<Outcome> {
  let device: Device;
  try { device = await reach(name); } catch (error) { return fault(name, error); }
  // A command stopped meanwhile, as with Ctrl-C, ends the link, and so the run on it, at once.
  let open = true;
  const close = () => { if (open) { open = false; device.close(); } };
  signal?.addEventListener("abort", close, { once: true });
  try {
    const macs: string[] = [];
    let failure: Outcome | undefined;
    for (const card of cards) {
      const result = await device.run(commandLine(device.shell, "cns", wakeArguments(card, device.shell)), RUN_MS);
      if (result.code === 0) { macs.push(card.mac); continue; }
      if (/unknown command 'wake'/.test(result.stderr)) {
        if (!hasWake) return { from: name, result: "failed", reason: `${name} runs a cns from before cns wake`, next: `Run cns upgrade ${name}, then cns wake ${sleeper} again` };
        const which = device.shell === "PowerShell" ? "Get-Command cns" : "command -v cns";
        return { from: name, result: "failed", reason: `its daemon${device.version ? `, cns ${device.version},` : ""} has cns wake, but the cns its daemon's PATH finds is older`,
          next: `On ${name}, ${which} shows which cns that is; put the daemon's cns first on its PATH, then run cns wake ${sleeper} again` };
      }
      failure = { from: name, result: "failed", reason: why(result, "cns"), next: `To see it there: cns run ${name} -- cns wake --mac ${card.mac} --address ${cardAddress(card)}` };
    }
    return macs.length ? { from: name, result: "sent", macs } : failure!;
  } catch (error) { return fault(name, error); }
  finally { signal?.removeEventListener("abort", close); close(); }
}

export interface WakeOptions { via?: string; mac?: string; address?: string }

/** The saved record of a paired device a command names, refused as other commands refuse it: not saved, or removed here (cns peer remove). */
function named(name: string): PeerEntry {
  resolvePeer(name);
  const entry = getPeer(name)!;
  if (entry.gateway) throw new Error(`${name} is the cns gateway, a Worker on no local network, which neither sleeps nor sends a packet. Name one of your devices.`);
  return entry;
}

/**
 * `cns wake DEVICE [--via PEER]`, or `cns wake --mac MAC [--address IP]` to send the packet from
 * this device, which is what each sender runs. Prints a line for each sender as soon as it is
 * known, and returns the exit status (wakeExitCode).
 */
export async function wake(name: string | undefined, options: WakeOptions, reach: Reach = reachWithin(options.via === undefined ? CONNECT_MS : VIA_CONNECT_MS), here: () => LanCard[] = lanCards, send: SendPacket = sendMagicPacket): Promise<number> {
  if (options.mac !== undefined) {
    if (name !== undefined || options.via !== undefined) throw new Error("Name a paired device or give --mac, not both: cns wake DEVICE, or cns wake --mac MAC.");
    const mac = macAddress(options.mac);
    if (!mac) throw new Error(`${strictlyPrintable(options.mac)} is not a MAC address: write it as six pairs of hex digits, such as 3c:22:fb:12:34:56.`);
    if (options.address !== undefined && !IPV4_PATTERN.test(options.address)) throw new Error(`--address takes the card's IPv4 address, such as 192.168.1.23, not ${strictlyPrintable(options.address)}.`);
    const to = await wakeHere(mac, options.address, here(), send);
    console.log(`Sent a magic packet for ${mac} to ${to.join(", ")}, UDP port ${WAKE_PORT}.`);
    return 0;
  }
  if (options.address !== undefined) throw new Error("--address goes with --mac: cns wake --mac MAC --address IP.");
  if (name === undefined) throw new Error("Name the paired device to wake: cns wake DEVICE. For a machine cns does not know: cns wake --mac MAC.");
  const sleeper = named(name);
  if (options.via !== undefined && named(options.via).publicKey === sleeper.publicKey) throw new Error(`${name} cannot wake itself. Name a device on its network: cns wake ${name} --via DEVICE.`);
  const cards = here();
  // As soon as each is known: a device that is slow to answer holds up only its own line.
  const outcomes = await sendFrom(planWake(sleeper, cards, reachablePeers(), options.via), name, cards, reach, send, (outcome) => console.log(reportLine(name, outcome)));
  if (outcomes.some((outcome) => outcome.result === "sent")) console.error(`If Wake-on-LAN is on there, ${name} wakes within a minute or so; cns peers shows it online once its daemon has linked again.`);
  return wakeExitCode(outcomes);
}

/** Have each sender send the packet for its cards; `told` hears each outcome once it is known. */
function sendFrom(senders: readonly Sender[], sleeper: string, here: readonly LanCard[], reach: Reach, send: SendPacket, told: (outcome: Outcome) => void = () => {}, signal?: AbortSignal): Promise<Outcome[]> {
  return Promise.all(senders.map(async (sender) => {
    const outcome = sender.device === null ? await fromHere(sender.cards, here, send)
      : await fromDevice(sender.device, sleeper, sender.cards, getPeer(sender.device)?.lan !== undefined, reach, signal);
    told(outcome);
    return outcome;
  }));
}

/** How long cns run, cp, shell and forward wait for a device they woke, before their own limits apply. */
export const WAKE_WAIT_MS = 30_000;

/** The longest pause between tries at a woken device: cns shell's backoff, kept short so that the tries go on until the wait ends. */
export const WAKE_RETRY_MAX_MS = 2_000;

/**
 * Where openOrWake says what it does, what it calls once a wake packet went out (cns cp, which
 * wakes one device of two at most, counts so), and for tests, how it reaches senders, how long it
 * waits and its clock.
 */
export interface WakeOnUse {
  say?: (message: string) => void;
  sent?: () => void;
  waitMs?: number;
  reach?: Reach;
  here?: () => LanCard[];
  send?: SendPacket;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

/** Whether opening a link failed as nothing answered, or a relay closed it so: not a refusal by the device, such as a changed identity, nor a cancel. */
const unanswered = (error: unknown, signal: AbortSignal) => !signal.aborted && (error instanceof AuthError ? error.code === "closed" : authExitCode(error) === 1);

/**
 * `open` a link to paired device `name` for cns run, cp, shell or forward, borrowing the daemon's.
 * With `wake` (not --no-wake), when nothing answers, wake it as cns wake would, but only from this
 * device or through a paired device that lets this one run commands, once, and open a connection
 * of the command's own, with cns shell's backoff capped at WAKE_RETRY_MAX_MS, until one opens or
 * WAKE_WAIT_MS ends, the last try as it ends, saying so on stderr. Its own, as the daemons' link to
 * a device just woken may still be replaced, which would end it under the command. Only when that
 * last try is unanswered too does it borrow the daemon's link, for a device only its own daemon's
 * link reaches. Without anyone to send, or for any other failure, as for a device removed here, it
 * fails as `open` did.
 */
export async function openOrWake<T>(name: string, open: (signal: AbortSignal, lend: boolean) => Promise<T>, signal: AbortSignal, wake: boolean, options: WakeOnUse = {}): Promise<T> {
  try { return await open(signal, true); }
  catch (error) {
    if (!wake || !unanswered(error, signal)) throw error;
    const {
      say = (line: string) => { process.stderr.write(`cns: ${strictlyPrintable(line)}\n`); },
      waitMs = WAKE_WAIT_MS, reach = reachWithin(CONNECT_MS, signal), here = lanCards, send = sendMagicPacket,
      now = Date.now, sleep = (ms: number, at: AbortSignal) => delay(ms, undefined, { signal: at }).catch(() => {}),
    } = options;
    const cards = here();
    const peers = reachablePeers(() => {});
    let senders: Sender[] = [];
    // Those cns wake would ask, but for one asked only so that its refusal says what to grant there.
    try { senders = planWake(named(name), cards, peers).filter(({ device }) => device === null || peers.some((peer) => peer.name === device && peer.grants.outgoing.includes("shell"))); }
    catch {}
    if (!senders.length) throw error;
    const seconds = (ms: number) => `${Math.max(1, Math.round(ms / 1000))} s`;
    say(`${name} is not answering; waking it through ${senders.map(({ device }) => device ?? "this device").join(", ")} and waiting up to ${seconds(waitMs)} (--no-wake skips this)`);
    const outcomes = await sendFrom(senders, name, cards, reach, send, undefined, signal);
    signal.throwIfAborted();
    if (!outcomes.some((outcome) => outcome.result === "sent")) {
      for (const outcome of outcomes) say(reportLine(name, outcome));
      throw error;
    }
    options.sent?.();
    const started = now();
    const deadline = started + waitMs;
    let last = error;
    /** Open the link `lend` says, saying so; undefined when nothing answered. */
    const reached = async (lend: boolean): Promise<{ opened: T } | undefined> => {
      try {
        const opened = await open(signal, lend);
        say(`${name} is awake: it answered ${seconds(now() - started)} after the wake packet`);
        return { opened };
      } catch (failed) {
        signal.throwIfAborted();
        if (!unanswered(failed, signal)) throw failed;
        last = failed;
        return undefined;
      }
    };
    // Each try runs as long as a dial does, never cut short by the wait's end, and the last starts as it ends.
    for (let wait = RETRY_MIN_MS; ; wait = Math.min(WAKE_RETRY_MAX_MS, wait * 2)) {
      const ending = now() + wait >= deadline;
      await sleep(Math.max(0, ending ? deadline - now() : wait), signal);
      signal.throwIfAborted();
      const own = await reached(false);
      if (own) return own.opened;
      if (ending) break;
    }
    // Not even as the wait ended: then the daemon's link, which a device that only its daemon's own link
    // reaches, as one in WSL's mirrored networking with the relay off, has made to this one's by now. A link
    // that new may still be replaced, as a dial in flight opens, and the command then ends as on a dropped
    // link; a device the command can dial itself is reached over its own connection, and never gets here.
    const lent = await reached(true);
    if (lent) return lent.opened;
    throw hintedError(last, `${name} had not answered ${seconds(now() - started)} after the wake packet. It may need longer, have Wake-on-LAN off, or not run cns (cns up there): cns peers shows it online once its daemon has linked again, then run this again; cns doctor ${name} shows how it is reached.`);
  }
}
