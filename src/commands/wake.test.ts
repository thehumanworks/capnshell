import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AuthError } from "../auth.js";
import { errorMessage } from "../errors.js";
import { fingerprint, generateIdentity } from "../identity.js";
import { revokeDevice, savePairedPeer, type LanCard, type Permission } from "../peers.js";
import { wakeHere, type SendPacket } from "../wake.js";
import { commandLine, type Device, type Reach } from "./upgrade.js";
import { openOrWake, planWake, reportLine, wake, WAKE_RETRY_MAX_MS, wakeArguments, wakeExitCode, type Outcome, type WakeOnUse } from "./wake.js";

const key = () => generateIdentity().publicKey;
const card = (mac: string, cidr: string): LanCard => ({ mac, cidr });
const STUDIO_ETH = card("3c:22:fb:12:34:56", "192.168.1.23/24");
/** A paired device's record as planWake reads it, letting this device run commands unless `outgoing` says otherwise. */
const peer = (name: string, lan?: LanCard[], extra: { outgoing?: Permission[]; gateway?: true; publicKey?: string } = {}) =>
  ({ name, publicKey: extra.publicKey ?? key(), ...lan ? { lan } : {}, ...extra.gateway ? { gateway: true as const } : {}, grants: { incoming: [], outgoing: extra.outgoing ?? ["shell"] } });
const studio = peer("studio", [STUDIO_ETH, card("02:42:ac:11:00:01", "172.17.0.1/16"), card("a6:0b:11:22:33:44", "192.168.1.24/24")]);

test("the packet is sent from this device and from each paired device on the sleeping one's network, and from no other", () => {
  const nas = peer("nas", [card("00:11:32:aa:bb:cc", "192.168.1.10/24")]);
  // Docker's bridge has the same numbers everywhere; the sleeping device's is no card a packet wakes.
  const cloud = peer("cloud", [card("02:42:ac:11:00:02", "172.17.0.1/16"), card("06:aa:bb:cc:dd:ee", "10.0.5.4/24")]);
  const old = peer("old");
  const gateway = peer("gateway", [card("00:11:32:aa:bb:cd", "192.168.1.11/24")], { gateway: true });
  // The sleeping device's own record, under another name, is told by its key, and never sends.
  const again = peer("studio-again", studio.lan, { publicKey: studio.publicKey });
  // Cards on no network a broadcast reaches say nothing: a single address, one no network gave, or
  // one wider than any local network, which would hold every address.
  const lone = peer("lone", [card("00:11:32:aa:bb:ce", "192.168.1.12/32"), card("00:11:32:aa:bb:cf", "169.254.1.1/16"), card("00:11:32:aa:bb:d0", "10.0.0.1/0")]);
  const peers = [cloud, gateway, nas, old, again, lone];
  assert.deepEqual(planWake(studio, [], peers), [{ device: "nas", cards: [STUDIO_ETH] }]);
  // This device is on that network too, by its Wi-Fi card: it sends, and nas is asked as well,
  // since another network with the same numbers, far away, cannot be told apart.
  assert.deepEqual(planWake(studio, [card("a6:00:00:00:00:01", "192.168.1.40/24")], peers), [{ device: null, cards: [STUDIO_ETH] }, { device: "nas", cards: [STUDIO_ETH] }]);
  // --via names the one, whatever its record says.
  assert.deepEqual(planWake(studio, [card("a6:00:00:00:00:01", "192.168.1.40/24")], peers, "cloud"), [{ device: "cloud", cards: [STUDIO_ETH] }]);
  // A sleeping device's card on a network no broadcast reaches is none to wake.
  assert.deepEqual(planWake({ ...studio, lan: [card("3c:22:fb:12:34:57", "192.168.1.25/32"), STUDIO_ETH] }, [], [nas]), [{ device: "nas", cards: [STUDIO_ETH] }]);
});

test("a device that does not let this one run commands is asked only when no other one can send", () => {
  const nas = peer("nas", [card("00:11:32:aa:bb:cc", "192.168.1.10/24")]);
  const tv = peer("tv", [card("00:11:32:aa:bb:dd", "192.168.1.13/24")], { outgoing: ["files"] });
  assert.deepEqual(planWake(studio, [], [nas, tv]).map((sender) => sender.device), ["nas"]);
  assert.deepEqual(planWake(studio, [card("a6:00:00:00:00:01", "192.168.1.40/24")], [tv]).map((sender) => sender.device), [null]);
  // Then its refusal says what to grant there.
  assert.deepEqual(planWake(studio, [], [tv]).map((sender) => sender.device), ["tv"]);
  assert.deepEqual(planWake(studio, [], [nas, tv], "tv").map((sender) => sender.device), ["tv"]);
});

test("planning says what to do when no card of the device is known, none wakes it, or no device is on its network", () => {
  assert.throws(() => planWake(peer("studio"), [], []),
    /^Error: cns does not know studio's network card yet: this device's daemon learns it from studio's daemon over their link, while studio is awake and both run a cns that has cns wake\. Wake studio by hand this once\. Then keep a daemon running here \(cns up\), and once cns peers shows studio online, run cns upgrade studio if it shows an older cns there; cns wake studio works from then on\.$/);
  // Its wired card sits in a bridge, whose address is locally administered: the way out is the card's own address.
  assert.throws(() => planWake(peer("nas", [card("e2:4f:01:02:03:04", "192.168.1.10/24")]), [], []),
    /^Error: cns knows no card of nas that a packet wakes: e2:4f:01:02:03:04 is virtual or locally administered, as a bridge such as br0, a virtual machine's or WSL's card, or a Wi-Fi private address is\. If its wired card sits in a bridge, find that card's MAC address on nas \(ip link\), then send the packet from a device on its network: cns wake --mac MAC on that device, or cns run DEVICE -- cns wake --mac MAC from here\.$/);
  assert.throws(() => planWake(peer("wsl", [card("00:15:5d:01:02:03", "172.23.80.5/20")]), [], []), /^Error: cns knows no card of wsl that a packet wakes: 00:15:5d:01:02:03 is virtual/);
  // Nothing with an IPv4 address on a local network, as on a device that uses IPv6 only.
  for (const lan of [[], [card("3c:22:fb:12:34:57", "169.254.3.4/16")]]) {
    assert.throws(() => planWake(peer("pi", lan), [], []),
      /^Error: pi said it has no network card with an IPv4 address on a local network, and a Wake-on-LAN packet goes out as an IPv4 broadcast, so cns cannot wake pi, as when it uses IPv6 only\. Wake it by hand\.$/);
  }
  // A daemon tells its cards only to a device it lets use something.
  assert.throws(() => planWake(peer("vault", [], { outgoing: [] }), [], []),
    /^Error: vault lets this device use nothing, so it tells this one none of its network cards\. Have vault grant this device what it should use there \(cns peer grant on vault\); once cns peers shows vault online with that access, cns wake vault works\. Until then, send the packet from a device on its network: cns wake --mac MAC there\.$/);
  assert.throws(() => planWake(studio, [card("a6:00:00:00:00:01", "10.0.0.2/24")], [peer("nas", [card("00:11:32:aa:bb:cc", "192.168.2.10/24")])]),
    /^Error: No device cns knows to be on studio's network \(192\.168\.1\.23\/24\) can send the packet: this device is not on it, and no paired device has said it is\. Name one that is: cns wake studio --via DEVICE\./);
});

test("only a checked MAC address and IPv4 address go on the sending device's command line", () => {
  assert.equal(commandLine("Bash", "cns", wakeArguments(STUDIO_ETH, "Bash")), "cns wake --mac '3c:22:fb:12:34:56' --address '192.168.1.23'");
  assert.equal(commandLine("PowerShell", "cns", wakeArguments(STUDIO_ETH, "PowerShell")),
    "& cns wake --mac '3c:22:fb:12:34:56' --address '192.168.1.23'; if ($null -eq $LASTEXITCODE) { exit 127 }; exit $LASTEXITCODE");
  // A record is checked when it is read; this is checked again, right where the command is made.
  for (const bad of [
    card("3c:22:fb:12:34:56'; id; '", "192.168.1.23/24"), card("x3c:22:fb:12:34:56", "192.168.1.23/24"), card("3C:22:FB:12:34:56", "192.168.1.23/24"),
    card("3c:22:fb:12:34:56", "192.168.1.023/24"), card("3c:22:fb:12:34:56", "$(id)/24"), card("3c:22:fb:12:34:56", "x192.168.1.23/24"), card("3c:22:fb:12:34:56", "192.168.1.23x/24"),
  ]) {
    assert.throws(() => wakeArguments(bad, "Bash"), /is not a card cns sends a packet for/);
  }
});

test("the exit status is 0 when a packet went out, 4 when each sender refused this device, else 1", () => {
  const sent: Outcome = { from: "nas", result: "sent", macs: [STUDIO_ETH.mac] };
  const refused: Outcome = { from: "pi", result: "failed", reason: "Permission denied", refused: true };
  const away: Outcome = { from: "pi", result: "failed", reason: "unreachable" };
  assert.equal(wakeExitCode([refused, sent]), 0);
  assert.equal(wakeExitCode([refused, refused]), 4);
  assert.equal(wakeExitCode([refused, away]), 1);
  assert.equal(reportLine("studio", { from: null, result: "sent", macs: [STUDIO_ETH.mac], to: ["192.168.1.255", "255.255.255.255"] }),
    "studio: magic packet sent from this device for 3c:22:fb:12:34:56 to 192.168.1.255, 255.255.255.255");
  // What a device said shows each character as itself.
  assert.equal(reportLine("studio", { from: "nas", result: "failed", reason: "bad‮txt.exe" }), "studio: not sent from nas: bad?txt.exe");
});

/** Paired devices saved in a configuration directory of a test's own, as cns wake reads them. */
async function fleet(t: test.TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-wake-")));
  const previous = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const save = (name: string, lan?: LanCard[], gateway?: true) => {
    const publicKey = key();
    savePairedPeer(name, { publicKey, addresses: [], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: ["shell"] }, ...lan ? { lan } : {}, ...gateway ? { gateway } : {} });
    return publicKey;
  };
  save("studio", [STUDIO_ETH]);
  save("nas", [card("00:11:32:aa:bb:cc", "192.168.1.10/24")]);
  save("pi", [card("b8:27:eb:01:02:03", "192.168.1.11/24")]);
  save("laptop", [card("a6:00:00:00:00:01", "10.0.0.2/24")]);
  // Its daemon never told this one its cards: a cns from before cns wake, as far as cns can tell.
  save("box");
  return { save };
}

/** Devices as cns wake reaches them: each runs what it is told, and answers as `answers` says. */
function devices(answers: Record<string, (command: string) => { code: number; stdout?: string; stderr?: string }>, shells: Record<string, Device["shell"]> = {}) {
  const commands: Array<[string, string]> = [];
  const reached: string[] = [];
  const reach: Reach = async (name) => {
    reached.push(name);
    const answer = answers[name];
    if (!answer) throw new Error(`Cannot connect to ${name}: connect ECONNREFUSED 192.168.1.9:47381`);
    const shell = shells[name] ?? "Bash";
    return {
      platform: shell === "Bash" ? "linux" : "win32", shell, version: "2.11.0",
      async run(command) { commands.push([name, command]); return { stdout: "", stderr: "", ...answer(command) }; },
      close() {},
    };
  };
  return { reach, commands, reached };
}

/** Run cns wake, keeping what it prints. */
async function run(name: string | undefined, options: Parameters<typeof wake>[1], reach: Reach, here: LanCard[] = [], send?: SendPacket) {
  const out: string[] = [];
  const err: string[] = [];
  const { log, error } = console;
  console.log = (line: string) => out.push(line);
  console.error = (line: string) => err.push(line);
  try { return { code: await wake(name, options, reach, () => here, send), out, err }; }
  finally { console.log = log; console.error = error; }
}

test("cns wake has each paired device on the network run its own cns wake --mac, and reports each", async (t) => {
  await fleet(t);
  const sent = { code: 0, stdout: "Sent a magic packet for 3c:22:fb:12:34:56 to 192.168.1.255, 255.255.255.255, UDP port 9." };
  const { reach, commands } = devices({ nas: () => sent, pi: () => sent }, { pi: "PowerShell" });
  const result = await run("studio", {}, reach);
  assert.equal(result.code, 0);
  assert.deepEqual(result.out.sort(), ["studio: magic packet sent from nas for 3c:22:fb:12:34:56", "studio: magic packet sent from pi for 3c:22:fb:12:34:56"]);
  assert.match(result.err.join("\n"), /If Wake-on-LAN is on there, studio wakes within a minute or so/);
  assert.deepEqual(commands.sort(), [
    ["nas", "cns wake --mac '3c:22:fb:12:34:56' --address '192.168.1.23'"],
    ["pi", "& cns wake --mac '3c:22:fb:12:34:56' --address '192.168.1.23'; if ($null -eq $LASTEXITCODE) { exit 127 }; exit $LASTEXITCODE"],
  ]);
  // One that sends is enough; one that does not answer is reported with what to run.
  const half = devices({ nas: () => sent });
  const some = await run("studio", {}, half.reach);
  assert.equal(some.code, 0);
  assert.deepEqual(some.out.sort(), [
    "studio: magic packet sent from nas for 3c:22:fb:12:34:56",
    "studio: not sent from pi: unreachable (Cannot connect to pi: connect ECONNREFUSED 192.168.1.9:47381). cns doctor pi shows how it is reached",
  ]);
});

test("this device sends the packet itself when it is on the network, and --via asks only the device it names", async (t) => {
  await fleet(t);
  const { reach, commands } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }), laptop: () => ({ code: 0 }) });
  const packets: string[][] = [];
  const send: SendPacket = async (mac, to) => { packets.push([mac, ...to]); return { sent: [...to], failed: [] }; };
  const here = await run("studio", {}, reach, [card("a6:00:00:00:00:09", "192.168.1.40/24")], send);
  assert.equal(here.code, 0);
  assert.ok(here.out.includes("studio: magic packet sent from this device for 3c:22:fb:12:34:56 to 192.168.1.255, 255.255.255.255"));
  assert.deepEqual(packets, [["3c:22:fb:12:34:56", "192.168.1.255", "255.255.255.255"]]);
  commands.length = 0;
  packets.length = 0;
  // laptop says it is elsewhere, but --via is the person's call: it is asked, and it alone.
  const via = await run("studio", { via: "laptop" }, reach, [card("a6:00:00:00:00:09", "192.168.1.40/24")], send);
  assert.equal(via.code, 0);
  assert.deepEqual(via.out, ["studio: magic packet sent from laptop for 3c:22:fb:12:34:56"]);
  assert.deepEqual(commands.map(([name]) => name), ["laptop"]);
  assert.deepEqual(packets, []);
  await assert.rejects(run("studio", { via: "studio" }, reach), /studio cannot wake itself\. Name a device on its network: cns wake studio --via DEVICE\./);
});

test("a sender on an older cns is named with cns upgrade, one whose PATH has an older cns than its daemon so, and one that refuses with the grant to give", async (t) => {
  await fleet(t);
  const old = { code: 1, stderr: "error: unknown command 'wake'\n\nUsage: cns [options] [command]" };
  const before = await run("studio", { via: "box" }, devices({ box: () => old }).reach);
  assert.equal(before.code, 1);
  assert.deepEqual(before.out, ["studio: not sent from box: box runs a cns from before cns wake. Run cns upgrade box, then cns wake studio again"]);
  assert.deepEqual(before.err, []);
  // nas's daemon told this one its cards, so it has cns wake: the cns its PATH finds is the old one.
  assert.deepEqual((await run("studio", { via: "nas" }, devices({ nas: () => old }).reach)).out,
    ["studio: not sent from nas: its daemon, cns 2.11.0, has cns wake, but the cns its daemon's PATH finds is older. On nas, command -v cns shows which cns that is; put the daemon's cns first on its PATH, then run cns wake studio again"]);
  assert.match((await run("studio", { via: "nas" }, devices({ nas: () => old }, { nas: "PowerShell" }).reach)).out[0]!, /On nas, Get-Command cns shows which cns that is/);
  const missing = devices({ nas: () => ({ code: 127, stderr: "bash: cns: command not found" }) });
  assert.deepEqual((await run("studio", { via: "nas" }, missing.reach)).out,
    ["studio: not sent from nas: cns is not on its daemon's PATH. To see it there: cns run nas -- cns wake --mac 3c:22:fb:12:34:56 --address 192.168.1.23"]);
  const elsewhere = devices({ nas: () => ({ code: 1, stderr: "No network of this device holds 192.168.1.23, so a packet from here would not reach 3c:22:fb:12:34:56: a broadcast does not cross a router. Send it from a device on that network." }) });
  assert.match((await run("studio", { via: "nas" }, elsewhere.reach)).out[0]!, /^studio: not sent from nas: No network of this device holds 192\.168\.1\.23, so a packet/);
  // What a Mac that cannot send says reaches the report with what to change there, however long its errors.
  let refusal = "";
  try { await wakeHere(STUDIO_ETH.mac, "192.168.1.23", [card("a6:00:00:00:00:09", "192.168.1.40/24")], async (_mac, to) => ({ sent: [], failed: to.map((address) => ({ to: address, error: `send EHOSTUNREACH ${address}:9 ${"x".repeat(80)}` })) }), "darwin"); }
  catch (error) { refusal = (error as Error).message; }
  const mac = devices({ nas: () => ({ code: 1, stderr: `${refusal}\n` }) });
  assert.match((await run("studio", { via: "nas" }, mac.reach)).out[0]!, /^studio: not sent from nas: macOS may keep cns off the local network: allow what runs it in System Settings > Privacy & Security > Local Network\. /);
  const denied: Reach = async () => { throw new Error("Permission denied: shell not granted to laptop."); };
  const refused = await run("studio", { via: "nas" }, denied);
  assert.equal(refused.code, 4);
  assert.deepEqual(refused.out, ["studio: not sent from nas: Permission denied: shell not granted to laptop. To allow it, run on nas: cns peer grant laptop shell"]);
});

test("cns wake refuses a device removed here, as a sleeping one or as a sender, and asks none removed", async (t) => {
  const { save } = await fleet(t);
  const { reach, reached } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }) });
  // On studio's network as nas is, but removed here: its record is left, as from a backup.
  const removed = save("old-nas", [card("00:11:32:aa:bb:ff", "192.168.1.12/24")]);
  revokeDevice(fingerprint(removed));
  await assert.rejects(run("studio", { via: "old-nas" }, reach), /old-nas was removed from this device \(cns peer remove\), so cns does not connect to it/);
  await assert.rejects(run("old-nas", {}, reach), /old-nas was removed from this device \(cns peer remove\), so cns does not connect to it/);
  assert.deepEqual(reached, []);
  const result = await run("studio", {}, reach);
  assert.equal(result.code, 0);
  assert.deepEqual(reached.sort(), ["nas", "pi"]);
  await assert.rejects(run("nobody", {}, reach), /No paired device is saved as nobody\. Pair with it first: cns pair\./);
});

test("the cns gateway is neither woken nor asked to send", async (t) => {
  const { save } = await fleet(t);
  save("gateway", [card("00:11:32:aa:bb:ee", "192.168.1.14/24")], true);
  const { reach, reached } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }), gateway: () => ({ code: 0 }) });
  const gateway = /gateway is the cns gateway, a Worker on no local network, which neither sleeps nor sends a packet\. Name one of your devices\./;
  await assert.rejects(run("gateway", {}, reach), gateway);
  await assert.rejects(run("studio", { via: "gateway" }, reach), gateway);
  await run("studio", {}, reach);
  assert.deepEqual(reached.sort(), ["nas", "pi"]);
});

test("cns wake --mac sends from this device, and refuses what is not a MAC address or an IPv4 address", async () => {
  const unused: Reach = async () => { throw new Error("not asked"); };
  const packets: string[][] = [];
  const send: SendPacket = async (mac, to) => { packets.push([mac, ...to]); return { sent: [...to], failed: [] }; };
  const here = [card("a6:00:00:00:00:09", "192.168.1.40/24"), card("02:42:ac:11:00:01", "172.17.0.1/16")];
  const result = await run(undefined, { mac: "3C-22-FB-12-34-56", address: "192.168.1.23" }, unused, here, send);
  assert.equal(result.code, 0);
  assert.deepEqual(result.out, ["Sent a magic packet for 3c:22:fb:12:34:56 to 192.168.1.255, 255.255.255.255, UDP port 9."]);
  // Without an address, to every network here.
  await run(undefined, { mac: "3c:22:fb:12:34:56" }, unused, here, send);
  assert.deepEqual(packets, [["3c:22:fb:12:34:56", "192.168.1.255", "255.255.255.255"], ["3c:22:fb:12:34:56", "192.168.1.255", "172.17.255.255", "255.255.255.255"]]);
  await assert.rejects(run(undefined, { mac: "3c:22:fb:12:34" }, unused, here, send), /3c:22:fb:12:34 is not a MAC address: write it as six pairs of hex digits/);
  for (const address of ["192.168.1.300", "x192.168.1.23", "192.168.1.23x", "192.168.1"]) {
    await assert.rejects(run(undefined, { mac: "3c:22:fb:12:34:56", address }, unused, here, send), new RegExp(`--address takes the card's IPv4 address, such as 192\\.168\\.1\\.23, not ${address.replaceAll(".", "\\.")}\\.`));
  }
  await assert.rejects(run("studio", { mac: "3c:22:fb:12:34:56" }, unused, here, send), /Name a paired device or give --mac, not both/);
  await assert.rejects(run("studio", { address: "192.168.1.23" }, unused, here, send), /--address goes with --mac/);
  await assert.rejects(run(undefined, {}, unused, here, send), /Name the paired device to wake: cns wake DEVICE\./);
  assert.equal(packets.length, 2);
});

/**
 * A command's opening of its link to a device: it fails as `failure` says on try N, as unreachable by
 * default, and then opens, when `opens` lets a try that borrows the daemon's link or one that does not.
 */
function link(fails: number, failure: (attempt: number) => unknown = () => new Error("Timed out connecting to ws://192.168.1.23:47381."), opens = (_lend: boolean) => true) {
  const target = {
    tries: 0,
    /** Whether each try could borrow the daemon's link. */
    lends: [] as boolean[],
    async open(lend: boolean) { target.lends.push(lend); if (++target.tries <= fails || !opens(lend)) throw failure(target.tries); return "link"; },
  };
  return target;
}

/** openOrWake as cns run, cp, shell and forward call it, keeping what it says, on stderr too; null `wake` is --no-wake. */
async function opening(name: string, target: ReturnType<typeof link>, reach: Reach, wake: WakeOnUse | null = {}, signal = new AbortController().signal) {
  const lines: string[] = [];
  const options = { waitMs: 3000, here: () => [], reach, ...wake, say: (line: string) => lines.push(line) };
  const write = process.stderr.write;
  process.stderr.write = ((text: string) => lines.push(text) > 0) as typeof write;
  try { return { value: await openOrWake(name, (_signal, lend) => target.open(lend), signal, wake !== null, options), lines }; }
  catch (error) { return { error, lines }; }
  finally { process.stderr.write = write; }
}

test("a command that finds a device not answering wakes it through a device on its network, as cns wake does, and opens a link of its own once it answers", async (t) => {
  await fleet(t);
  const { reach, commands } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }) });
  const target = link(2);
  let sent = 0;
  const { value, lines } = await opening("studio", target, reach, { sent: () => sent++ });
  assert.equal(value, "link");
  assert.equal(sent, 1);
  // The daemon's link first, as always; once woken, never: a link that new may still be replaced.
  assert.deepEqual(target.lends, [true, false, false]);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "studio is not answering; waking it through nas, pi and waiting up to 3 s (--no-wake skips this)");
  assert.match(lines[1]!, /^studio is awake: it answered \d+ s after the wake packet$/);
  assert.deepEqual(commands.sort(), [["nas", "cns wake --mac '3c:22:fb:12:34:56' --address '192.168.1.23'"], ["pi", "cns wake --mac '3c:22:fb:12:34:56' --address '192.168.1.23'"]]);
  // This device sends it itself when it is on that network.
  const packets: string[][] = [];
  const send: SendPacket = async (mac, to) => { packets.push([mac, ...to]); return { sent: [...to], failed: [] }; };
  const here = await opening("studio", link(1), devices({}).reach, { here: () => [card("a6:00:00:00:00:09", "192.168.1.40/24")], send });
  assert.equal(here.value, "link");
  assert.equal(here.lines[0], "studio is not answering; waking it through this device, nas, pi and waiting up to 3 s (--no-wake skips this)");
  assert.deepEqual(packets, [["3c:22:fb:12:34:56", "192.168.1.255", "255.255.255.255"]]);
});

test("when the woken device does not answer in time, the command fails with the usual error and what to try; one that refuses fails at once", async (t) => {
  await fleet(t);
  const { reach } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 1, stderr: "nope" }) });
  const sleeping = link(Infinity);
  const asleep = await opening("studio", sleeping, reach, { waitMs: 1200 });
  assert.equal(asleep.lines.length, 1);
  // Its own connection while it waits, then the daemon's link once more.
  assert.deepEqual([sleeping.lends[0], sleeping.lends.at(-1)], [true, true]);
  assert.ok(sleeping.lends.length >= 3 && sleeping.lends.slice(1, -1).every((lend) => !lend), String(sleeping.lends));
  // However long the last tries took past the wait: what it says is how long it was.
  assert.match((asleep.error as Error).message, /^Timed out connecting to ws:\/\/192\.168\.1\.23:47381\. studio had not answered \d+ s after the wake packet\. It may need longer, have Wake-on-LAN off, or not run cns \(cns up there\): cns peers shows it online once its daemon has linked again, then run this again; cns doctor studio shows how it is reached\.$/);
  // A relay that closes a dial to a device it still lists, which does not answer, refused nothing:
  // that wakes it too, with one packet from each sender however often it closes, and what it was stays, for the exit status.
  const relayed = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }) });
  const closing = link(Infinity, () => new AuthError("closed", "The relay closed the connection."));
  const closed = await opening("studio", closing, relayed.reach, { waitMs: 1600 });
  assert.match(closed.lines[0]!, /^studio is not answering; waking it through nas, pi/);
  assert.ok(closed.error instanceof AuthError && closed.error.code === "closed");
  assert.equal(relayed.commands.length, 2);
  assert.ok(closing.tries >= 4 && closing.tries <= 5, `${closing.tries} tries`);
  // It woke, and does not take this device any more: that says so, and nothing waits longer.
  const changed = await opening("studio", link(2, (attempt) => attempt === 1 ? new Error("unreachable") : new AuthError("identity-changed", "studio's identity changed.")), reach);
  assert.ok(changed.error instanceof AuthError && changed.error.code === "identity-changed");
  // No packet went out: each sender's line says why, and the command fails as it did.
  let sent = 0;
  const none = await opening("studio", link(1), devices({}).reach, { sent: () => sent++ });
  assert.equal((none.error as Error).message, "Timed out connecting to ws://192.168.1.23:47381.");
  assert.equal(sent, 0);
  assert.deepEqual(none.lines.slice(1).sort(), [
    "studio: not sent from nas: unreachable (Cannot connect to nas: connect ECONNREFUSED 192.168.1.9:47381). cns doctor nas shows how it is reached",
    "studio: not sent from pi: unreachable (Cannot connect to pi: connect ECONNREFUSED 192.168.1.9:47381). cns doctor pi shows how it is reached",
  ]);
});

test("a woken device is tried until the wait ends, the last try as it ends, so one that answers late in it is reached over the command's own connection, never a borrowed one", async (t) => {
  await fleet(t);
  const { reach } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }) });
  let clock = 0;
  const timing = { waitMs: 30_000, now: () => clock, sleep: async (ms: number) => { clock += ms; } };
  for (const answersAt of [20_000, 29_900]) {
    clock = 0;
    const at: number[] = [];
    // Each dial fails at once until the device answers; the daemon's link, once it has one, always opens.
    const target = {
      tries: 0,
      lends: [] as boolean[],
      async open(lend: boolean) {
        at.push(clock);
        target.lends.push(lend);
        if (lend && ++target.tries > 1) return "borrowed";
        if (lend || clock < answersAt) throw new Error("Cannot connect to studio: connect ECONNREFUSED 192.168.1.23:47381");
        return "own";
      },
    };
    const { value, lines } = await opening("studio", target, reach, timing);
    assert.equal(value, "own", `${answersAt}: ${target.lends}`);
    assert.ok(target.lends.slice(1).every((lend) => !lend), `${answersAt}: ${target.lends}`);
    // Never more than WAKE_RETRY_MAX_MS apart, to the end of the wait.
    assert.ok(at.at(-1)! <= Math.min(answersAt + WAKE_RETRY_MAX_MS, 30_000), `${answersAt}: tries at ${at}`);
    assert.equal(lines.length, 2);
  }
});

test("a woken device that only its daemon's link to this one's reaches, as one in WSL with the relay off, is reached over it once the wait ends, never before", async (t) => {
  await fleet(t);
  const { reach } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }) });
  // Nothing this device dials answers; the daemon's link is up by the time the wait ends.
  const wsl = link(1, undefined, (lend) => lend);
  const { value, lines } = await opening("studio", wsl, reach, { waitMs: 1200 });
  assert.equal(value, "link");
  // Borrowed only once the command's own tries all went unanswered: a link that new may still be replaced while they go on.
  assert.deepEqual([wsl.lends[0], wsl.lends.at(-1)], [true, true]);
  assert.ok(wsl.lends.length >= 3 && wsl.lends.slice(1, -1).every((lend) => !lend), String(wsl.lends));
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /^studio is awake: it answered \d+ s after the wake packet$/);
});

test("Ctrl-C while a sender runs cns wake --mac ends its link and the command at once", async (t) => {
  await fleet(t);
  const ended: string[] = [];
  // Each sender's run answers only once its link closes.
  const hanging: Reach = async (name) => {
    let stop = () => {};
    return { platform: "linux", shell: "Bash", run: () => new Promise((_, reject) => { stop = () => reject(new Error("The link closed.")); }), close: () => { ended.push(name); stop(); } };
  };
  const stopping = new AbortController();
  setTimeout(() => stopping.abort(), 200);
  const began = Date.now();
  const stopped = await opening("studio", link(1), hanging, {}, stopping.signal);
  assert.ok(Date.now() - began < 2000, `${Date.now() - began} ms`);
  assert.equal((stopped.error as Error).name, "AbortError");
  assert.deepEqual(ended.sort(), ["nas", "pi"]);
  assert.equal(stopped.lines.length, 1);
});

test("nothing changes with --no-wake, for a device whose card cns does not know or with no device on its network, or when that one does not let this one run commands", async (t) => {
  const { save } = await fleet(t);
  // tv's network has hub on it, which lets this device use only its files.
  save("tv", [card("3c:22:fb:00:00:01", "192.168.5.23/24")]);
  savePairedPeer("hub", { publicKey: key(), addresses: [], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: ["files"] }, lan: [card("00:11:32:00:00:02", "192.168.5.10/24")] });
  const { reach, reached } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }), hub: () => ({ code: 0 }) });
  const cases: Array<[string, WakeOnUse | null]> = [["studio", null], ["box", {}], ["laptop", {}], ["tv", {}], ["nobody", {}]];
  for (const [name, wake] of cases) {
    const failure = new Error(`Timed out connecting to ${name}.`);
    const target = link(1, () => failure);
    const result = await opening(name, target, reach, wake);
    assert.equal(result.error, failure, name);
    assert.deepEqual(result.lines, [], name);
    assert.deepEqual(target.lends, [true], name);
  }
  assert.deepEqual(reached, []);
});

test("only a device that does not answer is woken: never one that refused, one removed here, nor after Ctrl-C", async (t) => {
  const { save } = await fleet(t);
  const removed = save("old", [card("3c:22:fb:00:00:03", "192.168.1.30/24")]);
  revokeDevice(fingerprint(removed));
  const { reach, reached } = devices({ nas: () => ({ code: 0 }), pi: () => ({ code: 0 }) });
  const refusals: Array<[string, unknown]> = [
    ["studio", new AuthError("identity-changed", "studio's identity changed.")],
    ["studio", new AuthError("not-paired", "Not paired with this device.")],
    ["studio", new AuthError("refused", "Refused.")],
    ["studio", new Error("Permission denied: shell not granted to laptop.")],
    ["old", new Error("old was removed from this device (cns peer remove), so cns does not connect to it.")],
  ];
  for (const [name, failure] of refusals) {
    const result = await opening(name, link(1, () => failure), reach);
    assert.equal(result.error, failure, errorMessage(failure));
    assert.deepEqual(result.lines, []);
  }
  const stopped = new AbortController();
  stopped.abort();
  assert.deepEqual((await opening("studio", link(1), reach, {}, stopped.signal)).lines, []);
  assert.deepEqual(reached, []);
});
