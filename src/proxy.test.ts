import assert from "node:assert/strict";
import dns from "node:dns";
import { once } from "node:events";
import net from "node:net";
import type os from "node:os";
import test, { type TestContext } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import type { AuditEntry } from "./audit.js";
import { handshake, networksText, proxyFailure, replyFor } from "./commands/proxy.js";
import { dialFailure, MAX_ADDRESSES, MAX_DESTINATIONS, MAX_FORWARD_CONNECTIONS, MAX_FORWARDS, NetworkProxy, PortForward, type ForwardSink, type Reach } from "./forward.js";
import { GrantedShell, type GrantHolder } from "./granted-shell.js";
import type { Interfaces } from "./local-networks.js";
import { expandGrants } from "./peers.js";
import { ShellApi } from "./shell.js";
import { REPLY } from "./socks.js";

const until = async (check: () => boolean, label: string, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** An echo service on 127.0.0.1, closed after the test. */
async function echo(t: TestContext): Promise<number> {
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => { sockets.add(socket); socket.on("error", () => {}); socket.pipe(socket); });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); listener.close(); });
  return (listener.address() as net.AddressInfo).port;
}

const card = (cidr: string, mac: string) => ({ address: cidr.split("/")[0]!, netmask: "", family: "IPv4", mac, internal: false, cidr }) as os.NetworkInterfaceInfo;
/** A device on 10.0.0.0/24, with a WireGuard tunnel whose address is 10.13.13.2. */
const LAN: Interfaces = { eth0: [card("10.0.0.12/24", "52:54:00:12:34:56")], wg0: [card("10.13.13.2/24", "00:00:00:00:00:00")] };

/**
 * The network the device is on, simulated: names ending in .lan resolve to 10.0.0.5 unless `names`
 * says otherwise, others as DNS here does. A connection to 10.0.0.x reaches the echo service and
 * leaves from eth0's address, but 10.0.0.66, whose route a VPN shadows, leaves from wg0's; those
 * to 10.0.0.70 to 79 are refused. `dialed` and `looked` record what was dialed and resolved.
 */
function simulated(port: number, names: Record<string, string[]> = {}) {
  const dialed: string[] = [];
  const looked: string[] = [];
  const reach: Reach = {
    interfaces: () => LAN,
    async lookup(name) {
      looked.push(name);
      if (name === "nowhere.lan") throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      if (names[name]) return names[name].map((address) => ({ address }));
      return name.endsWith(".lan") ? [{ address: "10.0.0.5" }] : dns.promises.lookup(name, { all: true });
    },
    async connect(address, to) {
      dialed.push(address);
      if (/^10\.0\.0\.7\d$/.test(address)) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      const lan = address.startsWith("10.0.0.");
      const socket = net.connect({ host: lan ? "127.0.0.1" : address, port: lan ? port : to, allowHalfOpen: true });
      await once(socket, "connect");
      if (lan) Object.defineProperty(socket, "localAddress", { get: () => address === "10.0.0.66" ? "10.13.13.2" : "10.0.0.12" });
      return socket;
    },
  };
  return { reach, dialed, looked };
}

/** The forwarding device's end of a connection, as a stub can pass it: what comes is kept. */
class Sink extends RpcTarget implements ForwardSink {
  got = "";
  data(data: Uint8Array) { this.got += Buffer.from(data).toString(); }
  end() {}
  closed() {}
}
/** Send `text` through `connect`'s connection and wait for it back from the echo service. */
async function echoed(connect: (sink: ForwardSink) => Promise<{ write(data: Uint8Array): unknown; [Symbol.dispose](): void }>, text = "hello"): Promise<string> {
  const end = new Sink();
  const connection = await connect(end);
  await connection.write(new TextEncoder().encode(text));
  await until(() => end.got.length >= text.length, `"${text}" back`);
  connection[Symbol.dispose]();
  return end.got;
}
const sink = new Sink();
/** The refusal `promise` rejects with: its SOCKS reply and message. */
async function refusal(promise: Promise<unknown>): Promise<[number | undefined, string]> {
  try { await promise; } catch (error) { return [(error as { reply?: number }).reply, (error as Error).message]; }
  return assert.fail("not refused");
}

// Windows' resolver asks DNS for the numbers below, which can take seconds each.
test("names resolve on the device, every address is checked, and the checked literal is dialed once", { timeout: 30000 }, async (t) => {
  const port = await echo(t);
  const { reach, dialed, looked } = simulated(port, {
    "mixed.lan": ["93.184.215.14", "10.0.0.6"], "rebind.lan": ["93.184.215.14", "127.0.0.1"], "localtest.me": ["127.0.0.1"],
    "many.lan": Array.from({ length: 10 }, (_, index) => `10.0.0.7${index}`),
  });
  const proxy = new NetworkProxy("names", () => "port is not one.", undefined, reach);
  t.after(() => proxy[Symbol.dispose]());
  assert.deepEqual(proxy.networks(), ["10.0.0.0/24"]);
  const through = (host: string, to = port) => (sink: ForwardSink) => proxy.connect(host, to, sink);

  assert.equal(await echoed(through("nas.lan")), "hello");
  assert.equal(await echoed(through("10.0.0.9")), "hello");
  assert.equal(await echoed(through("::ffff:10.0.0.8")), "hello");
  assert.deepEqual(dialed.splice(0), ["10.0.0.5", "10.0.0.9", "10.0.0.8"]);
  // The public address is skipped: only the local one is dialed.
  assert.equal(await echoed(through("mixed.lan")), "hello");
  assert.deepEqual(dialed.splice(0), ["10.0.0.6"]);

  // A name that rebinds to the device itself or a public address is refused, and nothing is dialed.
  assert.deepEqual(await refusal(proxy.connect("rebind.lan", 80, sink)), [REPLY.notAllowed, "it resolves to 93.184.215.14 and 1 more, none allowed, on none of the local networks there."]);
  const itself = "the device itself, which this device reaches only on a port cns forward could reach: port is not one.";
  assert.deepEqual(await refusal(proxy.connect("localtest.me", 80, sink)), [REPLY.notAllowed, `it resolves to 127.0.0.1, ${itself}`]);
  // Numbers that glibc's and macOS's resolvers turn into 127.0.0.1. Windows' resolves none of them
  // (it asks DNS, which knows none), so it refuses them as unresolved; either way none is dialed.
  // Only these, and localhost, ask this machine's resolver: every other name is simulated.
  const numbers = ["2130706433", "0x7f.1", "127.1", "0177.0.0.1", "localhost"];
  const verdicts = await Promise.all(numbers.map((name) => refusal(proxy.connect(name, 80, sink))));
  for (const [index, name] of numbers.entries()) {
    const [reply, message] = verdicts[index]!;
    const itselfRefused = reply === REPLY.notAllowed && message.startsWith("it resolves to ") && message.endsWith(`, ${itself}`);
    // localhost is what the hosts file says, everywhere: 127.0.0.1, ::1 or both, in any order.
    if (name === "localhost") assert.ok(itselfRefused, `${name}: ${reply} ${message}`);
    else if (process.platform !== "win32") assert.deepEqual([reply, message], [REPLY.notAllowed, `it resolves to 127.0.0.1, ${itself}`], name);
    else if (reply === REPLY.notAllowed) assert.ok(itselfRefused, `${name}: ${message}`);
    else {
      assert.equal(reply, REPLY.hostUnreachable, name);
      assert.ok([`${name} does not resolve there.`, `${name} did not resolve within 10 seconds there.`].includes(message), `${name}: ${message}`);
    }
  }
  const unresolved = verdicts.filter(([reply]) => reply !== REPLY.notAllowed).length;
  assert.deepEqual(await refusal(proxy.connect("127.0.0.1", 80, sink)), [REPLY.notAllowed, `127.0.0.1 is ${itself}`]);
  assert.deepEqual(await refusal(proxy.connect("93.184.215.14", 443, sink)), [REPLY.notAllowed, "93.184.215.14 is on none of the local networks there."]);
  assert.deepEqual(dialed, []);

  // A name of 253 characters is resolved; one longer, or with other characters, is refused before that.
  const longest = `${"a".repeat(249)}.lan`;
  assert.equal(await echoed(through(longest)), "hello");
  const names = ["a".repeat(250) + ".lan", "nas lan", "nas.lan\u0000", "nés.lan", ""];
  for (const name of names) assert.deepEqual(await refusal(proxy.connect(name, port, sink)), [REPLY.notAllowed, "cns proxy takes a port from 1 to 65535, and an IP address or a name of at most 253 characters: letters, digits, -, _ and dots."], name);
  assert.deepEqual(await refusal(proxy.connect("nas.lan", 0, sink)), [REPLY.notAllowed, "cns proxy takes a port from 1 to 65535, and an IP address or a name of at most 253 characters: letters, digits, -, _ and dots."]);
  assert.ok(looked.includes(longest) && !names.some((name) => looked.includes(name)), JSON.stringify(looked));

  // Refused there, unresolved, shadowed by a VPN's route, and a name with too many addresses.
  dialed.splice(0);
  assert.deepEqual(await refusal(proxy.connect("10.0.0.77", 8080, sink)), [REPLY.refused, "nothing listens on 10.0.0.77:8080 there."]);
  assert.deepEqual(await refusal(proxy.connect("nowhere.lan", 80, sink)), [REPLY.hostUnreachable, "nowhere.lan does not resolve there."]);
  assert.deepEqual(await refusal(proxy.connect("10.0.0.66", port, sink)),
    [REPLY.notAllowed, "the route to 10.0.0.66 there leaves from 10.13.13.2, not from the card on 10.0.0.0/24, as a VPN's route that covers that network would."]);
  await refusal(proxy.connect("many.lan", 80, sink));
  assert.deepEqual(dialed, ["10.0.0.77", "10.0.0.66", ...Array.from({ length: MAX_ADDRESSES }, (_, index) => `10.0.0.7${index}`)]);

  proxy[Symbol.dispose]();
  const stats = await proxy.ended;
  assert.deepEqual({ ...stats, bytesIn: 0, bytesOut: 0 }, {
    connections: 5, bytesIn: 0, bytesOut: 0, refused: 16 - unresolved,
    destinations: [`nas.lan:${port}`, `10.0.0.9:${port}`, `[::ffff:10.0.0.8]:${port}`, `mixed.lan:${port}`, `${longest}:${port}`],
  });
  assert.deepEqual([stats.bytesIn, stats.bytesOut], [25, 25]);
});

test("a name that did not resolve in time keeps its place until its lookup ends: 32 at once at most", { timeout: 30000 }, async (t) => {
  const port = await echo(t);
  const { reach, looked } = simulated(port);
  // Lookups of slow.lan end only when the test says: dns.lookup cannot be cancelled.
  const ends: Array<() => void> = [];
  const slow: Reach = { ...reach, lookup: (name) => name === "slow.lan" ? new Promise((resolve) => { ends.push(() => resolve([{ address: "10.0.0.5" }])); }) : reach.lookup(name) };
  const proxy = new NetworkProxy("lookups", () => undefined, undefined, slow);
  t.after(() => proxy[Symbol.dispose]());
  const late = await Promise.all(Array.from({ length: MAX_FORWARD_CONNECTIONS }, () => refusal(proxy.connect("slow.lan", port, sink))));
  for (const each of late) assert.deepEqual(each, [REPLY.hostUnreachable, "slow.lan did not resolve within 10 seconds there."]);
  // Their connections are gone and their lookups still run: another name waits, an address needs none.
  assert.deepEqual(await refusal(proxy.connect("nas.lan", port, sink)), [REPLY.failure, `${MAX_FORWARD_CONNECTIONS} names are still resolving there for this proxy; try again once one has.`]);
  assert.equal(await echoed((given) => proxy.connect("10.0.0.9", port, given)), "hello");
  assert.ok(!looked.includes("nas.lan"));
  ends.shift()!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await echoed((given) => proxy.connect("nas.lan", port, given)), "hello");
  for (const end of ends) end();
});

test("a device with more local networks than cns proxy names, as with many Docker networks, names the first 64 and how many more", () => {
  const bridges: Interfaces = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`br-${index}`, [card(`172.${16 + (index >> 4)}.${index & 15}.1/24`, "02:42:ac:11:00:01")]]));
  const proxy = new NetworkProxy("bridges", () => undefined, undefined, { ...simulated(1).reach, interfaces: () => bridges });
  const networks = proxy.networks();
  proxy[Symbol.dispose]();
  // The device still checks every one of them.
  assert.equal(networks.length, 70);
  assert.equal(networksText(networks), `${networks.slice(0, 64).join(", ")} and 6 more`);
  assert.equal(networksText(networks.slice(0, 64)), networks.slice(0, 64).join(", "));
  assert.equal(networksText([]), "none now");
  assert.throws(() => networksText([7]));
});

test("a host that cannot be reached says why, and on macOS that the device may need Local Network access", () => {
  const unreachable = Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH" });
  assert.deepEqual([dialFailure(unreachable, "192.168.1.9:80", "darwin").message, dialFailure(unreachable, "192.168.1.9:80", "darwin").reply],
    ["192.168.1.9:80 cannot be reached there (EHOSTUNREACH). macOS may keep cns off the local network there: allow what runs it in System Settings > Privacy & Security > Local Network.", REPLY.hostUnreachable]);
  assert.equal(dialFailure(unreachable, "192.168.1.9:80", "linux").message, "192.168.1.9:80 cannot be reached there (EHOSTUNREACH).");
  assert.equal(dialFailure(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), "[fd00::9]:80", "win32").message, "[fd00::9]:80 did not answer within 10 seconds there.");
});

test("a proxy names its first 16 destinations, and counts as one of a device's 8 forwards", async (t) => {
  const port = await echo(t);
  const proxy = new NetworkProxy("destinations", () => undefined, undefined, simulated(port).reach);
  for (let at = 1; at <= MAX_DESTINATIONS + 4; at++) (await proxy.connect(`10.0.0.${at}`, port, sink))[Symbol.dispose]();
  proxy[Symbol.dispose]();
  const { destinations, connections } = await proxy.ended;
  assert.equal(connections, MAX_DESTINATIONS + 4);
  assert.deepEqual(destinations, Array.from({ length: MAX_DESTINATIONS }, (_, index) => `10.0.0.${index + 1}:${port}`));

  const held = [...Array.from({ length: MAX_FORWARDS - 1 }, () => new PortForward(port, "eight")), new NetworkProxy("eight", () => undefined)];
  assert.throws(() => new NetworkProxy("eight", () => undefined), new RegExp(`at most ${MAX_FORWARDS} forwards`));
  for (const each of held) each[Symbol.dispose]();
  new NetworkProxy("eight", () => undefined)[Symbol.dispose]();
});

/** A device's shell over RPC, as `holder` lets a paired device use it; `audit` gets its entries. */
function remoteShell(t: TestContext, holder: GrantHolder, audit: AuditEntry[]) {
  const { port1, port2 } = new MessageChannel();
  const granted = new GrantedShell(new ShellApi(undefined, { owner: "proxy-grants" }), holder, "laptop", "proxy-grants", undefined, undefined, undefined, undefined, (entry) => audit.push(entry));
  newMessagePortRpcSession(port1, granted);
  const remote = newMessagePortRpcSession<ShellApi>(port2);
  t.after(() => { remote[Symbol.dispose](); granted[Symbol.dispose](); port1.close(); port2.close(); });
  return remote;
}
type ProxyStub = RpcStub<NetworkProxy>;

test("proxy needs the proxy word or shell, checked at each connection; the device itself needs its port; one audit entry", async (t) => {
  const port = await echo(t);
  const holder: GrantHolder = { current: expandGrants(["files"], { direct: true }) };
  const audit: AuditEntry[] = [];
  const remote = remoteShell(t, holder, audit);
  await assert.rejects(async () => { await remote.proxy(); }, /^Error: Permission denied: proxy not granted to laptop\.$/);
  assert.equal(audit.at(-1)?.error, "Permission denied: proxy not granted to laptop.");

  holder.current = expandGrants(["files", "proxy"], { direct: true });
  const proxy = await remote.proxy() as unknown as ProxyStub;
  assert.ok(Array.isArray(await proxy.networks()));
  // The reply crosses the link with the refusal: the device itself needs a port word, a public address is refused.
  assert.deepEqual(await refusal(proxy.connect("127.0.0.1", port, sink) as Promise<unknown>),
    [REPLY.notAllowed, `127.0.0.1 is the device itself, which this device reaches only on a port cns forward could reach: port ${port} is not one. To allow it, run there: cns peer grant laptop port:${port}`]);
  assert.deepEqual(await refusal(proxy.connect("93.184.215.14", 443, sink) as Promise<unknown>), [REPLY.notAllowed, "93.184.215.14 is on none of the local networks there."]);

  // Widened in place: the port, then shell, reach the device itself.
  holder.current = expandGrants(["proxy", `port:${port}`], { direct: true });
  assert.equal(await echoed((given) => proxy.connect("127.0.0.1", port, given) as never), "hello");
  holder.current = expandGrants(["shell"]);
  assert.equal(await echoed((given) => proxy.connect("::ffff:127.0.0.1", port, given) as never, "again"), "again");
  // Revoked: the next connection is refused.
  holder.current = [];
  await assert.rejects(async () => { await proxy.connect("127.0.0.1", port, sink); }, /^Error: Permission denied: proxy not granted to laptop\.$/);

  proxy[Symbol.dispose]();
  await until(() => audit.some((entry) => entry.action === "net.proxy" && entry.connections !== undefined), "the proxy's end line");
  const lines = audit.filter((entry) => entry.action === "net.proxy" && entry.error === undefined);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.phase, "start");
  const { start, end, id, peer, fingerprint, ...rest } = lines[1]!;
  assert.ok(start && end && id === lines[0]!.id);
  assert.deepEqual({ peer, fingerprint }, { peer: "laptop", fingerprint: "proxy-grants" });
  assert.deepEqual(rest, { action: "net.proxy", target: "local networks", connections: 2, bytesIn: 10, bytesOut: 10, refused: 2, destinations: [`127.0.0.1:${port}`, `[::ffff:127.0.0.1]:${port}`] });
});

test("a device from before cns proxy, and one that does not grant it, are named with what to run", async (t) => {
  class Older extends RpcTarget { info() { return {}; } }
  const { port1, port2 } = new MessageChannel();
  newMessagePortRpcSession(port1, new Older());
  const remote = newMessagePortRpcSession<ShellApi>(port2);
  t.after(() => { remote[Symbol.dispose](); port1.close(); port2.close(); });
  const older = await remote.proxy().then(() => undefined, (error: unknown) => error);
  const final = proxyFailure(older, "studio", true);
  assert.deepEqual([final?.message, final?.code], ["studio runs a cns from before cns proxy; update it: cns upgrade studio", 1]);
  const denied = proxyFailure(new Error("Permission denied: proxy not granted to laptop."), "studio", false);
  assert.deepEqual([denied?.message, denied?.code], ["studio no longer lets this device use its local networks. To allow it, run on studio: cns peer grant laptop proxy", 4]);
  assert.equal(proxyFailure(new Error("The link closed."), "studio", false), undefined);
  assert.deepEqual([replyFor(Object.assign(new Error("x"), { reply: 5 })), replyFor(new Error("Permission denied: proxy not granted to laptop.")), replyFor(new Error("x")), replyFor(Object.assign(new Error("x"), { reply: 0 }))],
    [REPLY.refused, REPLY.notAllowed, REPLY.failure, REPLY.failure]);
});

/** A local connection as cns proxy accepts it, and the client's end of it. */
async function accepted(t: TestContext): Promise<{ client: net.Socket; inner: net.Socket }> {
  const listener = net.createServer({ allowHalfOpen: true, pauseOnConnect: true });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const connection = once(listener, "connection") as Promise<[net.Socket]>;
  const client = net.connect({ host: "127.0.0.1", port: (listener.address() as net.AddressInfo).port });
  client.on("error", () => {});
  const [inner] = await connection;
  t.after(() => { client.destroy(); inner.destroy(); listener.close(); });
  return { client, inner };
}
/** Everything until the other side closes. */
const readAll = (socket: net.Socket) => new Promise<number[]>((resolve) => {
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.once("close", () => resolve([...Buffer.concat(chunks)]));
});

test("the SOCKS handshake: a greeting and request in one write leave what follows, and what is not CONNECT is answered and closed", async (t) => {
  const { client, inner } = await accepted(t);
  const method = once(client, "data");
  client.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, 7]), Buffer.from("nas.lan"), Buffer.from([0, 80]), Buffer.from("GET / HTTP/1.1\r\n")]));
  assert.deepEqual(await handshake(inner), { host: "nas.lan", port: 80 });
  assert.deepEqual([...(await method)[0] as Buffer], [5, 0]);
  const rest = once(inner, "data");
  inner.resume();
  assert.equal(String((await rest)[0]), "GET / HTTP/1.1\r\n");

  for (const [sent, answer] of [
    [[5, 1, 0, 5, 2, 0, 1, 10, 0, 0, 5, 0, 80], [5, 0, 5, REPLY.unsupportedCommand, 0, 1, 0, 0, 0, 0, 0, 0]],
    [[5, 1, 0, 5, 3, 0, 1, 0, 0, 0, 0, 0, 0], [5, 0, 5, REPLY.unsupportedCommand, 0, 1, 0, 0, 0, 0, 0, 0]],
    [[5, 1, 0, 5, 1, 0, 9, 1, 2], [5, 0, 5, REPLY.unsupportedAddress, 0, 1, 0, 0, 0, 0, 0, 0]],
    [[5, 1, 2], [5, 0xff]],
    [[4, 1, 0, 80, 10, 0, 0, 5, 0], []],
  ]) {
    const { client, inner } = await accepted(t);
    const answered = readAll(client);
    client.write(Buffer.from(sent!));
    assert.equal(await handshake(inner), undefined);
    assert.deepEqual(await answered, answer, JSON.stringify(sent));
  }
});
