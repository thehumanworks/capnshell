import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { newBunWebSocketRpcSession, RpcTarget, type BunWebSocketTransport } from "capnweb";
import { copy, localSide } from "../commands/copy.js";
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
  assert.equal(tool.annotations?.idempotentHint, false);
  assert.doesNotMatch(tool.description!, /at most .* of files|at once/);

  const directory = failed(await client.callTool(copyArgs(tree, path.join(root, "beta"))));
  assert.match(directory, /is a directory; copy it with cns cp -r/);

  const result = succeeded(await client.callTool(copyArgs(tree, `${path.join(root, "beta")}/`, { recursive: true })));
  const copied = path.join(root, "beta", "tree");
  assert.deepEqual(await hashesUnder(copied), await hashesUnder(tree));
  assert.deepEqual(result.destination, { peer: "beta", path: copied });
  assert.equal(result.files, MAX_HASHED_FILES + 5);
  assert.equal(result.bytes, bytes);
  assert.equal(result.hashed.length, MAX_HASHED_FILES);
  // Listed by path, each hashed on both peers.
  assert.equal(result.hashed[0].path, path.join(copied, "blob.bin"));
  for (const file of result.hashed) {
    assert.equal(file.sha256, sha256(await readFile(file.path)), file.path);
    assert.equal(file.sourceSha256, file.sha256, file.path);
  }
  assert.match(text(await client.callTool(copyArgs(path.join(tree, "blob.bin"), copied, { overwrite: true }))), /^Copied 1 file \(3\.0 MiB\) from alpha:.*[\\/]blob\.bin to beta:.*[\\/]tree[\\/]blob\.bin in [\d.]+ s\. The SHA-256 of the file matches on both peers\.\n[0-9a-f]{64} {2}3\.0 MiB {2}/);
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
    `To copy it all, run cns cp 'alpha:${path.join(root, "big.bin")}' 'beta:${path.join(root, "out", "big.bin")}' in a shell on a device paired with both.`);
  assert.deepEqual(await readdir(path.join(root, "out")), []);

  const tree = failed(await client.callTool(copyArgs(path.join(root, "tree"), path.join(root, "out", "tree"), { recursive: true })));
  // tree is in place under its own name, so cns cp copies it into out again, which holds it.
  assert.equal(tree, `alpha:${path.join(root, "tree", "c")} is 400 B, which would take this copy past the 1000 B copy_files copies in one call here, as this test says. ` +
    `2 files (800 B) are in place at beta:${path.join(root, "out", "tree")}; the rest was not copied. ` +
    `To copy it all, run cns cp -r 'alpha:${path.join(root, "tree")}' 'beta:${path.join(root, "out")}${path.sep}' in a shell on a device paired with both.`);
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
  assert.match(text(await client.callTool(copyArgs(path.join(root, "model.bin"), path.join(root, "copy.bin"), { overwrite: true }))),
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

/** beta, granting files, whose `writeFileAt` calls, counted from 1 across all calls of the tools, each wait for `held` before they are made. */
function holding(held: (write: number) => Promise<void>): Peer {
  let writes = 0;
  return {
    name: "beta",
    files: (signal) => {
      const shell = new GrantedShell(new ShellApi(), ["files"], "mcp-host");
      return new Proxy(shell, {
        get: (inner, key) => {
          const value = Reflect.get(inner, key, inner);
          if (key !== "writeFileAt") return typeof value === "function" ? value.bind(inner) : value;
          return async (...args: Parameters<ShellApi["writeFileAt"]>) => {
            await Promise.race([held(++writes), new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("The call's connection closed.")), { once: true }))]);
            return inner.writeFileAt(...args);
          };
        },
      });
    },
  };
}
/** beta, taking `writes` writes, then waiting on each after them until its call's connection closes. */
const stalling = (writes: number) => holding((write) => write <= writes ? Promise.resolve() : new Promise(() => {}));

test("a copy that runs past its time limit stops, keeps its partial copy and names the call that continues it", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(path.join(root, "slow.bin"), randomBytes(3 * 1024 * 1024));
  const client = await peersClient(t, [granted("alpha"), stalling(1)]);
  const started = Date.now();
  const message = failed(await client.callTool(copyArgs(path.join(root, "slow.bin"), path.join(root, "out.bin"), { timeoutMs: 1000 })));
  assert.ok(Date.now() - started < 10_000);
  assert.equal(message, `The copy did not finish within 1 second. No file was copied; the partial copy at beta:${path.join(root, ".out.bin.cns-part")} is kept. ` +
    `To finish it, call copy_files again with destination: ${JSON.stringify(path.join(root, "out.bin"))}, overwrite: true and a larger timeoutMs, ` +
    `or, for a copy that takes this long, run cns cp 'alpha:${path.join(root, "slow.bin")}' 'beta:${path.join(root, "out.bin")}' in a shell on a device paired with both; either continues from the partial copy.`);
  assert.equal(existsSync(path.join(root, "out.bin")), false);

  // Called again, the copy continues from the partial copy, which both peers hash the same.
  const continued = succeeded(await (await peersClient(t, [granted("alpha"), granted("beta")])).callTool(copyArgs(path.join(root, "slow.bin"), path.join(root, "out.bin"))));
  assert.deepEqual(await readFile(path.join(root, "out.bin")), await readFile(path.join(root, "slow.bin")));
  assert.equal(continued.hashed[0].sha256, sha256(await readFile(path.join(root, "slow.bin"))));
  assert.equal(existsSync(path.join(root, ".out.bin.cns-part")), false);
});

/** The cns cp an error says to run, with the peers' names taken off its paths: every peer here is this machine. */
function advisedCp(message: string) {
  const [, flags, source, destination] = /run cns cp ((?:-[rT] )*)'([^']*)' '([^']*)' in a shell/.exec(message) ?? assert.fail(message);
  return { recursive: flags!.includes("-r"), noTargetDirectory: flags!.includes("-T"), source: source!.replace(/^\w+:/, ""), destination: destination!.replace(/^\w+:/, "") };
}

/** The arguments of the copy_files call an error says to make. */
function advisedCall(message: string): Record<string, unknown> {
  const [, list] = /call copy_files again with (.*?), or/.exec(message) ?? assert.fail(message);
  return Object.fromEntries(list!.split(/, | and /).filter((item) => item !== "a larger timeoutMs").map((item) => {
    const [key, value] = item.split(/: (.*)/);
    return [key!, JSON.parse(value!)];
  }));
}

test("a folder copied under a new name that stopped is finished where it went, by the cns cp or the copy_files call its error names, without nesting", async (t) => {
  const root = await temporaryDirectory(t);
  const site = path.join(root, "site");
  await mkdir(site);
  for (const name of ["a", "b", "c", "d"]) await writeFile(path.join(site, name), Buffer.alloc(400, name));
  const capped = await peersClient(t, [granted("alpha"), granted("beta")], { copy: { maxBytes: 1000, parallelFiles: 1 } });

  // To www, which is new: two files are in place there, and www is the copy itself from now on.
  const www = path.join(root, "www");
  const stopped = failed(await capped.callTool(copyArgs(site, www, { recursive: true })));
  assert.match(stopped, /2 files \(800 B\) are in place at beta:.*[\\/]www; the rest was not copied\. To copy it all, run cns cp -r -T 'alpha:.*[\\/]site' 'beta:.*[\\/]www' in a shell/);
  const cp = advisedCp(stopped);
  // Run as cns cp runs it, here on both ends.
  assert.equal(await copy(localSide(), cp.source, localSide(), cp.destination, cp), 0);
  assert.deepEqual(await hashesUnder(www), await hashesUnder(site));

  // Into out, under its own name: cns cp is to copy it into out again.
  const out = path.join(root, "out");
  await mkdir(out);
  const into = advisedCp(failed(await capped.callTool(copyArgs(site, out, { recursive: true }))));
  assert.deepEqual([into.destination, into.noTargetDirectory], [`${out}${path.sep}`, false]);
  await copy(localSide(), into.source, localSide(), into.destination, into);
  assert.deepEqual(await readdir(out), ["site"]);
  assert.deepEqual(await hashesUnder(path.join(out, "site")), await hashesUnder(site));

  // Stopped by its time limit, the copy_files call it names finishes it in place too.
  const mirror = path.join(root, "mirror");
  const timedOut = failed(await (await peersClient(t, [granted("alpha"), stalling(2)])).callTool(copyArgs(site, mirror, { recursive: true, timeoutMs: 1000 })));
  assert.match(timedOut, / are in place at beta:.*[\\/]mirror\. To finish it, call copy_files again with destination: ".*[\\/]mirror", recursive: true, noTargetDirectory: true, overwrite: true and a larger timeoutMs, or, for a copy that takes this long, run cns cp -r -T /);
  const next = advisedCall(timedOut);
  const finished = succeeded(await (await peersClient(t, [granted("alpha"), granted("beta")])).callTool(copyArgs(site, next.destination as string, next)));
  assert.deepEqual(finished.destination, { peer: "beta", path: mirror });
  assert.equal(finished.files, 4);
  assert.deepEqual(await hashesUnder(mirror), await hashesUnder(site));
});

test("copy_files refuses a destination that exists unless overwrite, with which a file is replaced and a directory merged", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(path.join(root, "new.txt"), "new");
  await writeFile(path.join(root, "old.txt"), "old");
  await mkdir(path.join(root, "site"));
  await writeFile(path.join(root, "site", "index.html"), "new page");
  await mkdir(path.join(root, "www"));
  await writeFile(path.join(root, "www", "index.html"), "old page");
  await writeFile(path.join(root, "www", "keep.txt"), "kept");
  const client = await peersClient(t, [granted("alpha"), granted("beta")]);
  const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "copy_files")!;
  assert.match(tool.description!, /nothing is copied unless overwrite: with it, a file there is replaced, and a directory is merged into the one there, its files of the same name replaced and its others kept\./);

  assert.equal(failed(await client.callTool(copyArgs(path.join(root, "new.txt"), path.join(root, "old.txt")))),
    `beta:${path.join(root, "old.txt")} exists, so nothing was copied. To replace it, or to finish a copy to it that stopped, call copy_files again with overwrite: true.`);
  assert.equal(await readFile(path.join(root, "old.txt"), "utf8"), "old");
  succeeded(await client.callTool(copyArgs(path.join(root, "new.txt"), path.join(root, "old.txt"), { overwrite: true })));
  assert.equal(await readFile(path.join(root, "old.txt"), "utf8"), "new");

  const T = { recursive: true, noTargetDirectory: true };
  assert.equal(failed(await client.callTool(copyArgs(path.join(root, "site"), path.join(root, "www"), T))),
    `beta:${path.join(root, "www")} exists, so nothing was copied. To copy into it, replacing its files of the same name and keeping its others, ` +
    "or to finish a copy to it that stopped, call copy_files again with overwrite: true.");
  assert.equal(await readFile(path.join(root, "www", "index.html"), "utf8"), "old page");
  const merged = succeeded(await client.callTool(copyArgs(path.join(root, "site"), path.join(root, "www"), { ...T, overwrite: true })));
  assert.deepEqual(merged.destination, { peer: "beta", path: path.join(root, "www") });
  assert.deepEqual((await readdir(path.join(root, "www"))).sort(), ["index.html", "keep.txt"]);
  assert.equal(await readFile(path.join(root, "www", "index.html"), "utf8"), "new page");
  // Without noTargetDirectory, www receives site under its own name, which is not there yet.
  succeeded(await client.callTool(copyArgs(path.join(root, "site"), path.join(root, "www"), { recursive: true })));
  assert.deepEqual((await readdir(path.join(root, "www"))).sort(), ["index.html", "keep.txt", "site"]);
});

test("copy_files follows no link: one in a folder, a source that is one and a destination file that is one are skipped and listed", { skip: !posix }, async (t) => {
  const root = await temporaryDirectory(t);
  const site = path.join(root, "site");
  await mkdir(path.join(site, "docs"), { recursive: true });
  await writeFile(path.join(site, "index.html"), "page");
  await writeFile(path.join(root, "secret.txt"), "outside");
  await symlink(path.join(root, "secret.txt"), path.join(site, "file-link"));
  await symlink(path.join(site, "docs"), path.join(site, "dir-link"));
  const client = await peersClient(t, [granted("alpha"), granted("beta")]);
  const skippedLink = (file: string) => ({ path: `alpha:${file}`, reason: "a link, which this copy does not follow" });

  const tree = succeeded(await client.callTool(copyArgs(site, path.join(root, "www"), { recursive: true })));
  assert.deepEqual((await readdir(path.join(root, "www"))).sort(), ["docs", "index.html"]);
  assert.deepEqual(tree.skipped, [skippedLink(path.join(site, "dir-link")), skippedLink(path.join(site, "file-link"))]);
  // Only the file is listed, hashed on both peers.
  assert.deepEqual(tree.hashed, [{ path: path.join(root, "www", "index.html"), bytes: 4, sha256: sha256("page"), sourceSha256: sha256("page") }]);

  const source = succeeded(await client.callTool(copyArgs(path.join(site, "file-link"), path.join(root, "copy.txt"))));
  assert.deepEqual([source.files, source.hashed, source.skipped], [0, [], [skippedLink(path.join(site, "file-link"))]]);
  assert.equal(existsSync(path.join(root, "copy.txt")), false);

  await symlink(path.join(root, "secret.txt"), path.join(root, "www", "linked.html"));
  const through = await client.callTool(copyArgs(path.join(site, "index.html"), path.join(root, "www", "linked.html"), { overwrite: true }));
  assert.deepEqual(succeeded(through).skipped, [{ path: `alpha:${path.join(site, "index.html")}`, reason: `beta:${path.join(root, "www", "linked.html")} is a link, which this copy does not write through` }]);
  assert.match(text(through), /^Copied 0 files \(0 B\) .*\n\[skipped alpha:.*[\\/]index\.html: beta:.*[\\/]linked\.html is a link, which this copy does not write through\]$/);
  assert.equal(await readFile(path.join(root, "secret.txt"), "utf8"), "outside");
});

test("merged into a folder with overwrite, copy_files writes through no folder there that is a link, the copy's own or one inside it", { skip: !posix }, async (t) => {
  const root = await temporaryDirectory(t);
  const site = path.join(root, "site");
  await mkdir(path.join(site, "docs"), { recursive: true });
  await writeFile(path.join(site, "index.html"), "page");
  await writeFile(path.join(site, "docs", "guide.md"), "guide");
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(path.join(root, "www"));
  await symlink(elsewhere, path.join(root, "www", "docs"));
  await symlink(elsewhere, path.join(root, "linked"));
  const client = await peersClient(t, [granted("alpha"), granted("beta")]);
  const throughLink = (source: string, link: string) => ({ path: `alpha:${source}`, reason: `beta:${link} is a link, which this copy does not write through` });
  const merge = { recursive: true, noTargetDirectory: true, overwrite: true };

  const merged = succeeded(await client.callTool(copyArgs(site, path.join(root, "www"), merge)));
  assert.deepEqual([merged.files, merged.skipped], [1, [throughLink(path.join(site, "docs"), path.join(root, "www", "docs"))]]);
  assert.equal(await readFile(path.join(root, "www", "index.html"), "utf8"), "page");
  const own = succeeded(await client.callTool(copyArgs(site, path.join(root, "linked"), merge)));
  assert.deepEqual([own.files, own.skipped], [0, [throughLink(site, path.join(root, "linked"))]]);
  assert.deepEqual(await readdir(elsewhere), []);
});

test("a file that grows while it is copied is stopped once what crossed passes the size limit, not only what was found", async (t) => {
  const root = await temporaryDirectory(t);
  const log = path.join(root, "log.txt");
  await writeFile(log, Buffer.alloc(600, "a"));
  // alpha's file grows by 2 KiB once the copy has found it 600 B and starts to read it.
  const growing: Peer = {
    name: "alpha",
    files: () => {
      const shell = new GrantedShell(new ShellApi(), ["files"], "mcp-host");
      let grown = false;
      return new Proxy(shell, {
        get: (inner, key) => {
          const value = Reflect.get(inner, key, inner);
          if (key !== "readFile") return typeof value === "function" ? value.bind(inner) : value;
          return async (...args: Parameters<ShellApi["readFile"]>) => {
            if (!grown) await appendFile(log, Buffer.alloc(2048, "b"));
            grown = true;
            return inner.readFile(...args);
          };
        },
      });
    },
  };
  const client = await peersClient(t, [growing, granted("beta")], { copy: { maxBytes: 1000, reason: "as this test says" } });
  const message = failed(await client.callTool(copyArgs(log, path.join(root, "copy.txt"))));
  assert.equal(message, "A file grew while it was copied, which took this copy past the 1000 B copy_files copies in one call here, as this test says, so it was stopped. " +
    `No file was copied; the partial copy at beta:${path.join(root, ".copy.txt.cns-part")} is kept. ` +
    `To copy it all, run cns cp 'alpha:${log}' 'beta:${path.join(root, "copy.txt")}' in a shell on a device paired with both.`);
  assert.equal(existsSync(path.join(root, "copy.txt")), false);
});

test("copy_files runs at most maxCopies at once, across every server given the same limits, and says to wait or to run cns cp", async (t) => {
  const root = await temporaryDirectory(t);
  for (const name of ["a", "b", "c"]) await writeFile(path.join(root, `${name}.txt`), name);
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let arrived!: () => void;
  const both = new Promise<void>((resolve) => { arrived = resolve; });
  // beta holds each copy's first write until released, once two have come.
  const beta = holding((write) => {
    if (write === 2) arrived();
    return released;
  });
  const limits = { maxCopies: 2, reason: "as this test says" };
  const first = await peersClient(t, [granted("alpha"), beta], { copy: limits });
  const second = await peersClient(t, [granted("alpha"), beta], { copy: limits });
  const tool = (await first.listTools()).tools.find((candidate) => candidate.name === "copy_files")!;
  assert.match(tool.description!, /Here at most 2 copies run at once, as this test says: for more, run cns cp in a shell on a device paired with both peers\.$/);
  const out = (name: string) => path.join(root, `${name}.copy`);
  const running = [first.callTool(copyArgs(path.join(root, "a.txt"), out("a"))), second.callTool(copyArgs(path.join(root, "b.txt"), out("b")))];
  await both;
  assert.equal(failed(await first.callTool(copyArgs(path.join(root, "c.txt"), out("c")))),
    "copy_files runs at most 2 copies at once here, as this test says, and 2 are running. " +
    "Wait for one to finish and call copy_files again, or run cns cp, which has no such limit, in a shell on a device paired with both peers.");
  assert.equal(existsSync(out("c")), false);
  release();
  for (const result of await Promise.all(running)) succeeded(result);
  // Each copy gave back its place once it ended, a refused one too.
  for (const client of [first, second]) succeeded(await client.callTool(copyArgs(path.join(root, "c.txt"), out("c"), { overwrite: true })));
  assert.equal(await readFile(out("c"), "utf8"), "c");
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
  const devices = await testDevices(t, "cns-mcp-copy-", { config: ".cns" });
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
  assert.deepEqual([file.files, file.bytes, file.skipped], [1, data.byteLength, []]);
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
