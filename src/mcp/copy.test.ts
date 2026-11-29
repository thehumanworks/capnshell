import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { newBunWebSocketRpcSession, RpcTarget, type BunWebSocketTransport } from "capnweb";
import { connectControl } from "../commands/daemon.js";
import { GrantedShell } from "../granted-shell.js";
import type { Permission } from "../peers.js";
import { ShellApi, type ShellInfo } from "../shell.js";
import { cliEnvironment, cliInvocation, settledLink, testDevices } from "../test-support.js";
import { createMcpServer, MAX_HASHED_FILES, type McpServerOptions } from "./server.js";
import { daemonTarget, type McpTarget, type PeerFiles, type ToolController } from "./target.js";

const posix = process.platform !== "win32";
const text = (result: unknown) => ((result as CallToolResult).content[0] as { text: string }).text;
const structured = (result: unknown) => (result as CallToolResult).structuredContent as Record<string, any>;
function succeeded(result: unknown) {
  assert.notEqual((result as CallToolResult).isError, true, text(result));
  return structured(result);
}
function failed(result: unknown): string {
  assert.equal((result as CallToolResult).isError, true, JSON.stringify(structured(result)));
  return text(result);
}
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-mcp-copy-")));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

/** Every regular file under `dir`, by path relative to it, with its SHA-256. */
async function hashesUnder(dir: string, prefix = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(found, await hashesUnder(dir, relative));
    else if (entry.isFile()) found[relative] = sha256(await readFile(path.join(dir, relative)));
  }
  return found;
}

/** A peer of an in-process target: its files for each call, which ends when `signal` aborts, and what its handshake says. */
interface Peer {
  name: string;
  files: (signal: AbortSignal) => object;
  info?: Partial<ShellInfo>;
}

/** Tools whose peers are files in this process, by name, as a daemon's linked devices are. */
async function peersClient(t: TestContext, peers: Peer[], options: McpServerOptions = {}) {
  const target: McpTarget = {
    label: "the test peers",
    unreachable: (name) => `cns doctor ${name} shows why.`,
    async open() {
      const ended = new AbortController();
      const handshake = new ShellApi().info();
      return {
        controller: {
          peers: async () => peers.map((peer) => ({ id: peer.name, info: { ...handshake, ...peer.info }, peer: { name: peer.name, fingerprint: "test", daemon: true, via: "direct" as const } })),
          files: async (id: string) => peers.find((peer) => peer.name === id)!.files(ended.signal) as PeerFiles,
        } as unknown as ToolController,
        async peer(requested) {
          if (!peers.some((peer) => peer.name === requested)) throw new Error(`Unknown peer ${requested}.`);
          return requested!;
        },
        lost: false,
        close() { ended.abort(); },
      };
    },
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(target, options);
  await server.connect(serverSide);
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

/** A peer whose files are this machine's, as a paired device that grants `grants` to the MCP server's device, mcp-host. */
const granted = (name: string, grants: Permission[] = ["files"], info?: Partial<ShellInfo>): Peer =>
  ({ name, files: () => new GrantedShell(new ShellApi(), grants, "mcp-host"), info });

/** The file calls a peer received, by name. */
function counted(peer: Peer): { peer: Peer; calls: Map<string, number> } {
  const calls = new Map<string, number>();
  return {
    calls,
    peer: {
      ...peer,
      files: (signal) => {
        const files = peer.files(signal) as Record<string, (...args: unknown[]) => unknown>;
        return new Proxy(files, {
          get: (inner, key: string) => typeof inner[key] === "function"
            ? (...args: unknown[]) => { calls.set(key, (calls.get(key) ?? 0) + 1); return inner[key]!(...args); }
            : inner[key],
        });
      },
    },
  };
}

const copyArgs = (source: string, destination: string, more: Record<string, unknown> = {}) =>
  ({ name: "copy_files", arguments: { sourcePeer: "alpha", source, destinationPeer: "beta", destination, ...more } });

test("copy_files copies a tree, hashing each file on both peers, and lists at most MAX_HASHED_FILES of them", async (t) => {
  const root = await temporaryDirectory(t);
  const tree = path.join(root, "alpha", "tree");
  await mkdir(path.join(tree, "many"), { recursive: true });
  await mkdir(path.join(root, "beta"));
  let bytes = 3 * 1024 * 1024 + 5;
  await writeFile(path.join(tree, "blob.bin"), randomBytes(bytes));
  for (let index = 0; index < MAX_HASHED_FILES + 4; index++) {
    const content = `file ${index}\n`;
    bytes += content.length;
    await writeFile(path.join(tree, "many", `f${String(index).padStart(3, "0")}.txt`), content);
  }
  const alpha = counted(granted("alpha"));
  const beta = counted(granted("beta"));
  const client = await peersClient(t, [alpha.peer, beta.peer]);
  const { tools } = await client.listTools();
  const tool = tools.find((candidate) => candidate.name === "copy_files")!;
  assert.equal(tool.annotations?.destructiveHint, true);
  assert.doesNotMatch(tool.description!, /at most .* of files/);

  const directory = failed(await client.callTool(copyArgs(tree, path.join(root, "beta"))));
  assert.match(directory, /is a directory; copy it with cns cp -r/);

  const result = succeeded(await client.callTool(copyArgs(tree, `${path.join(root, "beta")}/`, { recursive: true })));
  const copied = path.join(root, "beta", "tree");
  assert.deepEqual(await hashesUnder(copied), await hashesUnder(tree));
  assert.deepEqual(result.destination, { peer: "beta", path: copied });
  assert.equal(result.files, MAX_HASHED_FILES + 5);
  assert.equal(result.bytes, bytes);
  assert.equal(result.hashed.length, MAX_HASHED_FILES);
  assert.equal(result.unlisted, 5);
  // Listed by path, each hashed on both peers.
  assert.equal(result.hashed[0].path, path.join(copied, "blob.bin"));
  for (const file of result.hashed) {
    assert.equal(file.sha256, sha256(await readFile(file.path)), file.path);
    assert.equal(file.sourceSha256, file.sha256, file.path);
  }
  assert.match(text(await client.callTool(copyArgs(path.join(tree, "blob.bin"), copied))), /^Copied 1 file \(3\.0 MiB\) from alpha:.*\/blob\.bin to beta:.*\/tree\/blob\.bin in [\d.]+ s\. The SHA-256 of the file matches on both peers\.\n[0-9a-f]{64} {2}3\.0 MiB {2}/);
  // The bytes went from one peer to the other, and only hashes came back: the destination read nothing.
  assert.equal(beta.calls.get("readFile"), undefined);
  assert.ok(alpha.calls.get("hashFile")! >= MAX_HASHED_FILES && beta.calls.get("hashFile")! >= MAX_HASHED_FILES);
  assert.deepEqual((await readdir(copied)).filter((name) => name.endsWith(".cns-part")), []);
});

test("a size limit refuses a file before any of it is copied, and stops a tree there, saying to run cns cp", async (t) => {
  const root = await temporaryDirectory(t);
  await mkdir(path.join(root, "tree"));
  for (const name of ["a", "b", "c", "d"]) await writeFile(path.join(root, "tree", name), Buffer.alloc(400, name));
  await writeFile(path.join(root, "big.bin"), Buffer.alloc(2048, 1));
  await mkdir(path.join(root, "out"));
  const client = await peersClient(t, [granted("alpha"), granted("beta")], { copy: { maxBytes: 1000, parallelFiles: 1, reason: "as this test says" } });
  const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "copy_files")!;
  assert.match(tool.description!, /Here one call copies at most 1000 B of files, as this test says: for more, run cns cp in a shell/);

  const big = failed(await client.callTool(copyArgs(path.join(root, "big.bin"), path.join(root, "out", "big.bin"))));
  assert.equal(big, `alpha:${path.join(root, "big.bin")} is 2.0 KiB, more than the 1000 B copy_files copies in one call here, as this test says. Nothing was copied. ` +
    `To copy it all, run cns cp alpha:${path.join(root, "big.bin")} beta:${path.join(root, "out", "big.bin")} in a shell on a device paired with both.`);
  assert.deepEqual(await readdir(path.join(root, "out")), []);

  const tree = failed(await client.callTool(copyArgs(path.join(root, "tree"), path.join(root, "out", "tree"), { recursive: true })));
  assert.match(tree, /^alpha:.*\/tree\/c is 400 B, which would take this copy past the 1000 B copy_files copies in one call here, as this test says\. 2 files \(800 B\) are in place at beta:.*\/out\/tree; the rest was not copied\. To copy it all, run cns cp -r alpha:/);
  assert.deepEqual((await readdir(path.join(root, "out", "tree"))).sort(), ["a", "b"]);
});

test("a peer on an older cns gets its copy written in place, and its hash is said to be unavailable rather than read here", async (t) => {
  const root = await temporaryDirectory(t);
  const data = randomBytes(1024 * 1024 + 3);
  await writeFile(path.join(root, "model.bin"), data);
  const older = counted(granted("beta", ["files"], { version: "2.20.0", features: undefined }));
  const client = await peersClient(t, [granted("alpha"), older.peer]);
  const result = succeeded(await client.callTool(copyArgs(path.join(root, "model.bin"), path.join(root, "copy.bin"))));
  assert.deepEqual(await readFile(path.join(root, "copy.bin")), data);
  assert.deepEqual(result.hashed, [{ path: path.join(root, "copy.bin"), bytes: data.byteLength, sha256: null, sourceSha256: sha256(data), note: "hash not available: beta runs an older cns, 2.20.0" }]);
  assert.match(text(await client.callTool(copyArgs(path.join(root, "model.bin"), path.join(root, "copy.bin")))),
    /The SHA-256 of 0 of the 1 files listed matches on both peers; the others could not be compared\.\n\(no hash\) {2}1\.0 MiB {2}.*copy\.bin {2}\[hash not available: beta runs an older cns, 2\.20\.0\]/);
  // Neither hashed nor read back: an older peer gets only the writes it has always taken.
  assert.equal(older.calls.get("hashFile"), undefined);
  assert.equal(older.calls.get("readFile"), undefined);
  assert.equal(older.calls.get("renameFile"), undefined);
});

test("copy_files needs the files grant on each peer, and a refusal names the command to run there", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(path.join(root, "note.txt"), "note");
  const shellOnlySource = await peersClient(t, [granted("alpha", ["shell"]), granted("beta")]);
  assert.match(failed(await shellOnlySource.callTool(copyArgs(path.join(root, "note.txt"), path.join(root, "copy.txt")))),
    /^Permission denied: files not granted to mcp-host\. To allow it, run on alpha: cns peer grant mcp-host files$/);
  const shellOnlyDestination = await peersClient(t, [granted("alpha"), granted("beta", ["shell", "sessions:create"])]);
  assert.match(failed(await shellOnlyDestination.callTool(copyArgs(path.join(root, "note.txt"), path.join(root, "copy.txt")))),
    /^Permission denied: files not granted to mcp-host\. To allow it, run on beta: cns peer grant mcp-host files$/);
  assert.equal(existsSync(path.join(root, "copy.txt")), false);
  assert.deepEqual((await readdir(root)).sort(), ["note.txt"]);

  const unknown = failed(await shellOnlyDestination.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: path.join(root, "note.txt"), destinationPeer: "ghost", destination: root } }));
  assert.equal(unknown, "Cannot reach ghost: Unknown peer ghost. cns doctor ghost shows why.");
});

test("a copy that runs past its time limit stops, keeps its partial copy and says to use cns cp", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(path.join(root, "slow.bin"), randomBytes(3 * 1024 * 1024));
  /** A destination that takes the first write, then hangs on the next until the call's connection closes. */
  const stalling: Peer = {
    name: "beta",
    files: (signal) => {
      const shell = new GrantedShell(new ShellApi(), ["files"], "mcp-host");
      let writes = 0;
      return new Proxy(shell, {
        get: (inner, key) => {
          const value = Reflect.get(inner, key, inner);
          if (key !== "writeFileAt") return typeof value === "function" ? value.bind(inner) : value;
          return (...args: Parameters<ShellApi["writeFileAt"]>) => writes++ === 0
            ? inner.writeFileAt(...args)
            : new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("The call's connection closed.")), { once: true }));
        },
      });
    },
  };
  const client = await peersClient(t, [granted("alpha"), stalling]);
  const started = Date.now();
  const message = failed(await client.callTool(copyArgs(path.join(root, "slow.bin"), path.join(root, "out.bin"), { timeoutMs: 1000 })));
  assert.ok(Date.now() - started < 10_000);
  assert.equal(message, `The copy did not finish within 1 second. No file was copied; the partial copy at beta:${path.join(root, ".out.bin.cns-part")} is kept, which copy_files or cns cp continues. ` +
    `For a copy that takes this long, run cns cp alpha:${path.join(root, "slow.bin")} beta:${path.join(root, "out.bin")} in a shell on a device paired with both, or call copy_files again with a larger timeoutMs.`);
  assert.equal(existsSync(path.join(root, "out.bin")), false);

  // Called again, the copy continues from the partial copy, which both peers hash the same.
  const continued = succeeded(await (await peersClient(t, [granted("alpha"), granted("beta")])).callTool(copyArgs(path.join(root, "slow.bin"), path.join(root, "out.bin"))));
  assert.deepEqual(await readFile(path.join(root, "out.bin")), await readFile(path.join(root, "slow.bin")));
  assert.equal(continued.hashed[0].sha256, sha256(await readFile(path.join(root, "slow.bin"))));
  assert.equal(existsSync(path.join(root, ".out.bin.cns-part")), false);
});

/** A daemon from before copy_files: it lists two devices and passes on their reads, but not the calls a copy writes with. */
class OlderFiles extends RpcTarget {
  #shell = new ShellApi();
  stat(file: string) { return this.#shell.stat(file); }
  readdir(directory: string) { return this.#shell.readdir(directory); }
  mkdir(directory: string) { return this.#shell.mkdir(directory); }
  readFile(file: string, options?: { offset?: number }) { return this.#shell.readFile(file, options); }
}
class OlderControlApi extends RpcTarget {
  peers() {
    const info = new ShellApi().info();
    return ["alpha", "beta"].map((name, index) => ({ id: `p${index + 1}`, info, peer: { name, fingerprint: "test", daemon: true, via: "direct" } }));
  }
  files() { return new OlderFiles(); }
}

test("copy_files tells a daemon from before it to restart instead of failing with 'writeFileAt' is not a function", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(path.join(root, "note.txt"), "note");
  const statePath = path.join(root, "daemon.json");
  const server = Bun.serve<{ transport?: BunWebSocketTransport<unknown> }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) { return server.upgrade(request, { data: {} }) ? undefined : new Response("upgrade", { status: 400 }); },
    websocket: {
      open(ws) { ws.data.transport = newBunWebSocketRpcSession(ws, new OlderControlApi()).transport as BunWebSocketTransport<unknown>; },
      message(ws, message) { ws.data.transport?.dispatchMessage(message); },
      close(ws, code, reason) { ws.data.transport?.dispatchClose(code, reason); },
    },
  });
  t.after(() => server.stop(true));
  await writeFile(statePath, JSON.stringify({ version: 1, pid: process.pid, port: server.port, token: "a".repeat(64) }), { mode: 0o600 });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = createMcpServer(daemonTarget(statePath));
  await mcp.connect(serverSide);
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await mcp.close(); });
  const message = failed(await client.callTool(copyArgs(path.join(root, "note.txt"), path.join(root, "copy.txt"))));
  assert.doesNotMatch(message, /is not a function/);
  assert.match(message, /^The local daemon runs an older cns than this one and does not offer copies between devices\. Restart it with cns daemon restart --state .*daemon\.json;/);
  assert.equal(existsSync(path.join(root, "copy.txt")), false);
});

test("cns mcp copies a binary file and a folder between two devices linked to the daemon, and refuses a device that does not grant files", { skip: !posix, timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-mcp-copy-");
  const studio = await devices.device("studio");
  await devices.up(studio);
  const watcher = await connectControl(studio.state);
  t.after(() => watcher.close());
  // Each device links to studio's daemon and lets studio use what it grants; none is paired with another.
  const linked = async (name: string, grants: string) => {
    const device = await devices.device(name);
    await devices.up(device);
    await devices.pair(studio, device, { hostGrants: "none", guestGrants: grants });
    await settledLink(watcher, name);
    return device;
  };
  const alpha = await linked("alpha", "files");
  const beta = await linked("beta", "files");
  const gamma = await linked("gamma", "shell");

  const invocation = cliInvocation(["mcp", "--state", studio.state]);
  const transport = new StdioClientTransport({ command: invocation.file, args: invocation.args, env: cliEnvironment(studio.env) as Record<string, string>, stderr: "pipe" });
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(transport);
  t.after(async () => { await client.close(); });

  // A binary file holding every byte value, over several reads, to a directory named with a trailing slash.
  const data = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, index) => index)), randomBytes(2 * 1024 * 1024 + 11)]);
  await writeFile(path.join(alpha.dir, "model.bin"), data);
  await mkdir(path.join(beta.dir, "models"));
  const file = succeeded(await client.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: "~/model.bin", destinationPeer: "beta", destination: "models/" } }));
  assert.deepEqual(await readFile(path.join(beta.dir, "models", "model.bin")), data);
  assert.deepEqual([file.files, file.bytes, file.unlisted], [1, data.byteLength, 0]);
  assert.deepEqual(file.source, { peer: "alpha", path: path.join(alpha.dir, "model.bin") });
  assert.deepEqual(file.hashed, [{ path: path.join(beta.dir, "models", "model.bin"), bytes: data.byteLength, sha256: sha256(data), sourceSha256: sha256(data) }]);

  // A folder, with nested folders, an empty file and an executable, under a new name.
  const tree = path.join(alpha.dir, "site");
  await mkdir(path.join(tree, "assets", "img"), { recursive: true });
  await writeFile(path.join(tree, "index.html"), "<h1>hi</h1>\n");
  await writeFile(path.join(tree, "empty"), "");
  await writeFile(path.join(tree, "build.sh"), "#!/bin/sh\necho built\n", { mode: 0o755 });
  await writeFile(path.join(tree, "assets", "img", "logo.png"), randomBytes(70_000));
  const folder = succeeded(await client.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: "site", destinationPeer: "beta", destination: "~/www", recursive: true } }));
  const copied = path.join(beta.dir, "www");
  const expected = await hashesUnder(tree);
  assert.deepEqual(await hashesUnder(copied), expected);
  assert.equal(folder.files, 4);
  assert.deepEqual(folder.destination, { peer: "beta", path: copied });
  assert.deepEqual(Object.fromEntries(folder.hashed.map((entry: { path: string; sha256: string; sourceSha256: string }) => {
    assert.equal(entry.sourceSha256, entry.sha256);
    return [path.relative(copied, entry.path), entry.sha256];
  })), expected);
  assert.equal((await stat(path.join(copied, "build.sh"))).mode & 0o111, 0o111);

  // gamma grants studio no files: refused with the grant to give there, and nothing is written.
  const refused = failed(await client.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: "~/model.bin", destinationPeer: "gamma", destination: "~/model.bin" } }));
  assert.match(refused, /^Permission denied: files not granted to studio\. To allow it, run on gamma: cns peer grant studio files$/);
  assert.equal(existsSync(path.join(gamma.dir, "model.bin")), false);

  const unknown = failed(await client.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: "~/model.bin", destinationPeer: "ghost", destination: "~/model.bin" } }));
  assert.match(unknown, /^Cannot reach ghost: Unknown peer ghost\. Connected peers: .* cns doctor ghost shows how this device reaches it; its daemon must run there \(cns up\), and link to this one's\.$/);
});
