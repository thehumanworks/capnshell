import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { launchCli, PROJECT_ROOT, testDevices, unusedPort, type TestDevice } from "./test-support.js";

/*
 * cns proxy with real daemons. A test machine has no second host on a private network, so the
 * device's daemon runs with src/test-fixtures/proxy-network.ts: its cards, nas.lan, and the
 * routes to 10.77.0.0/24, which reach services on 127.0.0.1 here, are simulated; the rest is real.
 */

const posix = process.platform !== "win32";
// A compiled cns loads no preload, so it has no simulated network.
const simulated = posix && !process.env.CAPNWEB_TEST_BINARY;
const network = path.join(PROJECT_ROOT, "src", "test-fixtures", "proxy-network.ts");
const curl = Bun.which("curl");

/** A service on 127.0.0.1, which the simulated 10.77.0.0/24 reaches: each connection goes to `handle`. */
async function service(t: TestContext, handle: (socket: net.Socket) => void): Promise<number> {
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => { sockets.add(socket); socket.on("error", () => {}); handle(socket); });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); listener.close(); });
  return (listener.address() as net.AddressInfo).port;
}
/** A web page on 127.0.0.1, as a NAS serves one. */
async function page(t: TestContext): Promise<number> {
  const server = http.createServer((request, response) => { response.end(`the NAS page for ${request.headers.host}`); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (server.address() as net.AddressInfo).port;
}

/** Reads exactly so many bytes from `socket`, or what came before it closed. */
function reader(socket: net.Socket) {
  let buffered = Buffer.alloc(0);
  let closed = false;
  let wake = () => {};
  socket.on("data", (data: Buffer) => { buffered = Buffer.concat([buffered, data]); wake(); });
  socket.on("close", () => { closed = true; wake(); });
  return {
    async read(length: number): Promise<Buffer> {
      while (buffered.length < length && !closed) await new Promise<void>((resolve) => { wake = resolve; });
      const got = buffered.subarray(0, length);
      buffered = buffered.subarray(length);
      return got;
    },
    get closed() { return closed; },
  };
}

/** A SOCKS5 CONNECT through cns proxy at `local`, as a browser sends it: the reply code, and the connection. */
async function socks(local: string, host: string, port: number, command = 1) {
  const socket = net.connect({ host: "127.0.0.1", port: Number(local) });
  socket.on("error", () => {});
  await once(socket, "connect");
  const { read } = reader(socket);
  socket.write(Buffer.from([5, 1, 0]));
  assert.deepEqual([...await read(2)], [5, 0]);
  const address = net.isIPv4(host) ? [1, ...host.split(".").map(Number)] : [3, host.length, ...Buffer.from(host)];
  socket.write(Buffer.from([5, command, 0, ...address, port >> 8, port & 255]));
  const reply = await read(10);
  return { reply: reply[1], socket, read };
}
/** Send `text` and wait for it back, from an echo service. */
async function echoed(connection: Awaited<ReturnType<typeof socks>>, text: string): Promise<string> {
  connection.socket.write(text);
  return String(await connection.read(text.length));
}
/** `promise`, or a failure that says what was awaited and shows `output`. */
async function within<T>(promise: Promise<T>, what: string, output: () => string, ms = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Waiting for ${what}:\n${output()}`)), ms); })]); }
  finally { clearTimeout(timer); }
}
/** `cns proxy` on `device`, once it says it is listening. */
async function proxying(t: TestContext, device: TestDevice, args: string[]) {
  const child = launchCli(t, ["proxy", ...args], { env: device.env });
  child.child.stdin.end();
  await child.waitFor("cns: SOCKS5 proxy on 127.0.0.1:");
  return child;
}

test("a browser-like client reaches a host on the device's network by name; public, the device itself and a VPN's route are refused; 32 connections; a revoked grant ends it with 4",
  { skip: !simulated, timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-proxy-");
  const studio = await devices.device("studio", { BUN_OPTIONS: `--preload ${network}` });
  const laptop = await devices.device("laptop");
  await devices.up(studio);
  await devices.pair(studio, laptop, { hostGrants: "files" });
  const web = await page(t);
  const echo = await service(t, (socket) => { socket.pipe(socket); });
  const local = await unusedPort("127.0.0.1");

  // Not granted: the first attempt ends with 4, and says what to run.
  const denied = await devices.cli(laptop, ["proxy", "studio", "--local", local]);
  assert.equal(denied.code, 4, denied.output);
  assert.equal(denied.stderr, "cns: studio does not let this device use its local networks. To allow it, run on studio: cns peer grant laptop proxy\n");
  // The word never travels in a pairing, nor in anything of a mesh.
  const pairing = await devices.cli(studio, ["pair", "--yes", "--grant", "files,proxy", "--state", studio.state]);
  assert.equal(pairing.code, 1, pairing.output);
  assert.match(pairing.stderr, /proxy is given only on the device that has the network, to a device paired with it directly: cns peer grant NAME proxy\./);
  const meshed = await devices.cli(laptop, ["mesh", "allow", "home", "proxy"]);
  assert.equal(meshed.code, 1, meshed.output);
  assert.match(meshed.stderr, /a mesh's members use cns proxy with shell\./);

  const granted = await devices.cli(studio, ["peer", "grant", "laptop", "proxy", "--state", studio.state]);
  assert.equal(granted.code, 0, granted.output);
  assert.equal(granted.stdout, "laptop may use this device's: files, proxy.\n");
  const proxy = await proxying(t, laptop, ["studio", "--local", local]);
  assert.match(proxy.stderr, new RegExp(`^cns: SOCKS5 proxy on 127\\.0\\.0\\.1:${local} to studio's local networks \\(10\\.77\\.0\\.0/24\\), via a direct link \\(Ctrl-C stops\\)\\n`));

  // A browser's request, with the name resolved on the device.
  if (curl) {
    const { stdout } = await promisify(execFile)(curl, ["-sS", "--max-time", "10", "-x", `socks5h://127.0.0.1:${local}`, `http://nas.lan:${web}/`],
      { env: { PATH: process.env.PATH ?? "" } });
    assert.equal(stdout, `the NAS page for nas.lan:${web}`);
  } else t.diagnostic("no curl here: only the hand-made client was tested");
  const byName = await socks(local, "nas.lan", web);
  assert.equal(byName.reply, 0);
  byName.socket.write(`GET / HTTP/1.1\r\nHost: nas.lan:${web}\r\nConnection: close\r\n\r\n`);
  const response = String(await byName.read(4096));
  assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(response, new RegExp(`the NAS page for nas\\.lan:${web}$`));

  // Refused: a public address, the device itself without a port word, a name that lands on it, and a VPN's route.
  const refusals: Array<[string, number, string]> = [
    ["93.184.215.14", 443, "studio refused 93.184.215.14:443: 93.184.215.14 is on none of the local networks there."],
    ["127.0.0.1", echo, `studio refused 127.0.0.1:${echo}: 127.0.0.1 is the device itself, which this device reaches only on a port cns forward could reach: port ${echo} is not one. To allow it, run there: cns peer grant laptop port:${echo}`],
    ["2130706433", echo, `studio refused 2130706433:${echo}: it resolves to 127.0.0.1, the device itself,`],
    ["10.77.0.66", echo, `studio refused 10.77.0.66:${echo}: the route to 10.77.0.66 there leaves from 10.8.0.2, not from the card on 10.77.0.0/24, as a VPN's route that covers that network would.`],
  ];
  for (const [host, port, line] of refusals) {
    const refused = await socks(local, host, port);
    assert.equal(refused.reply, 2, host);
    await proxy.waitFor(`cns: ${line}`);
  }
  const nothing = await socks(local, "10.77.0.9", 1);
  assert.equal(nothing.reply, 5);
  await proxy.waitFor("cns: studio could not reach 10.77.0.9:1: nothing listens on 10.77.0.9:1 there.");
  assert.equal((await socks(local, "10.77.0.5", echo, 2)).reply, 7);
  assert.equal((await socks(local, "93.184.215.14", 443)).reply, 2);

  // 32 connections at once, and the 33rd is closed unanswered, as cns forward's is, and is said so.
  const open = await Promise.all(Array.from({ length: 32 }, () => socks(local, "10.77.0.5", echo)));
  assert.deepEqual(open.map((each) => each.reply), open.map(() => 0));
  assert.deepEqual(await Promise.all(open.map((each, index) => echoed(each, `c${index}`))), open.map((_, index) => `c${index}`));
  const extra = net.connect({ host: "127.0.0.1", port: Number(local) });
  extra.on("error", () => {});
  const heard: Buffer[] = [];
  extra.on("data", (chunk: Buffer) => heard.push(chunk));
  extra.write(Buffer.from([5, 1, 0]));
  // A reset, as the proxy closes it while the greeting is sent, is a close too.
  await new Promise((resolve) => extra.once("close", resolve));
  assert.equal(Buffer.concat(heard).length, 0);
  await proxy.waitFor(`cns: refused a connection to 127.0.0.1:${local}: 32 connections are open through this proxy already, as many as it carries.`);
  open.pop()!.socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const replacement = await socks(local, "10.77.0.5", echo);
  assert.equal(await echoed(replacement, "again"), "again");
  for (const each of open) each.socket.destroy();

  // Revoked: the open connection closes, and the proxy ends with 4.
  const closed = once(replacement.socket, "close");
  const revoked = await devices.cli(studio, ["peer", "revoke", "laptop", "proxy", "--state", studio.state]);
  assert.equal(revoked.code, 0, revoked.output);
  await within(closed, "the connection closing on revoke", () => proxy.output);
  assert.equal(await within(proxy.exited, "the proxy exiting on revoke", () => proxy.output), 4, proxy.output);
  assert.match(proxy.stderr, /cns: studio no longer lets this device use its local networks\. To allow it, run on studio: cns peer grant laptop proxy\n$/);
  assert.equal(proxy.stderr.split("\n").filter((line) => line.includes("93.184.215.14")).length, 2, proxy.stderr);

  // One entry for the session, with what it carried; each refused session is one line too: before the grant, and after the revoke.
  const entries = JSON.parse((await devices.cli(studio, ["audit", "--json", "--limit", "100"])).stdout) as Array<Record<string, unknown>>;
  const proxies = entries.filter((entry) => entry.action === "net.proxy");
  const ended = proxies.filter((entry) => entry.connections !== undefined);
  assert.equal(ended.length, 1, JSON.stringify(proxies));
  const session = ended[0]!;
  assert.equal(session.target, "local networks");
  assert.equal(session.connections, (curl ? 1 : 0) + 1 + 32 + 1);
  assert.equal(session.refused, 5);
  assert.ok(Number(session.bytesIn) > 0 && Number(session.bytesOut) > 0, JSON.stringify(session));
  assert.deepEqual(session.destinations, [...curl ? [`nas.lan:${web}`] : [], `nas.lan:${web}`, `10.77.0.5:${echo}`].filter((value, index, all) => all.indexOf(value) === index));
  assert.deepEqual(proxies.flatMap((entry) => typeof entry.error === "string" ? [entry.error] : []), Array(2).fill("Permission denied: proxy not granted to laptop."));
  assert.equal(proxies.length, 3, JSON.stringify(proxies));
  const table = await devices.cli(studio, ["audit", "--limit", "100"]);
  assert.match(table.stdout, new RegExp(`laptop +net\\.proxy +ok +local networks: ${session.connections} connections, 5 refused`));

  // With shell, the device itself is reached on any port; Ctrl-C ends the proxy with 130.
  await devices.cli(studio, ["peer", "grant", "laptop", "shell", "--state", studio.state]);
  const withShell = await proxying(t, laptop, ["studio", "--local", local]);
  const itself = await socks(local, "127.0.0.1", echo);
  assert.equal(itself.reply, 0);
  assert.equal(await echoed(itself, "itself"), "itself");
  withShell.child.kill("SIGINT");
  assert.equal(await withShell.exited, 130, withShell.output);
});
