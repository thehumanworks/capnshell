import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { connectControl, stopDaemon } from "../commands/daemon.js";
import { GrantedShell } from "../granted-shell.js";
import { ShellApi } from "../shell.js";
import { cliEnvironment, cliInvocation, settledLink, testDevices } from "../test-support.js";
import { createMcpServer } from "./server.js";
import type { McpTarget, PeerFiles, ToolController } from "./target.js";

const text = (result: unknown) => ((result as CallToolResult).content[0] as { text: string }).text;
function found(result: unknown) {
  assert.notEqual((result as CallToolResult).isError, true, text(result));
  return (result as CallToolResult).structuredContent as { matches: Array<{ peer: string; path: string; size: number; modified: string }>; searched: string[]; notes: string[] };
}

/** A file saved at a known time, so the order of matches is known. */
async function file(dir: string, name: string, when: string, content = "x") {
  await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
  await writeFile(path.join(dir, name), content);
  await utimes(path.join(dir, name), new Date(when), new Date(when));
}

test("find_files searches every device linked to the daemon, and every one paired, at once, and names each it could not search with what to run", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-mcp-find-", { config: ".cns" });
  const [laptop, studio, nas, phone, gone] = await Promise.all(["laptop", "studio", "nas", "phone", "gone"].map((name) => devices.device(name)));
  for (const device of [laptop, studio, nas, phone, gone]) await devices.up(device!);
  // studio, nas and gone let laptop use their files; phone lets it use its shell and not its files.
  await devices.pair(studio!, laptop!, { hostGrants: "files" });
  await devices.pair(nas!, laptop!, { hostGrants: "files" });
  await devices.pair(phone!, laptop!, { hostGrants: "shell" });
  await devices.pair(gone!, laptop!, { hostGrants: "files" });
  const control = await connectControl(laptop!.state);
  t.after(() => control.close());
  for (const name of ["studio", "nas", "phone"]) await settledLink(control, name);
  // gone is paired with laptop, but its daemon has stopped.
  await stopDaemon(gone!.state);
  for (const deadline = Date.now() + 15000; (await control.controller.peers()).some((peer) => peer.peer?.name === "gone");) {
    assert.ok(Date.now() < deadline, "laptop's daemon still lists gone");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Each device's home is its directory here.
  await file(studio!.dir, "Documents/Report 2026.pdf", "2026-11-01T10:00:00Z", "pdf bytes");
  await file(studio!.dir, "Documents/notes/report.md", "2026-10-01T10:00:00Z");
  await file(studio!.dir, ".cache/report-cached.txt", "2026-11-20T10:00:00Z");
  await file(nas!.dir, "share/REPORT-nas.txt", "2026-11-15T10:00:00Z", "0123456789");
  await file(phone!.dir, "report-phone.txt", "2026-11-20T10:00:00Z");

  // laptop's cns mcp, as an MCP client starts it, reaches the devices linked to its daemon.
  const invocation = cliInvocation(["mcp", "--state", laptop!.state]);
  const transport = new StdioClientTransport({ command: invocation.file, args: invocation.args, env: cliEnvironment(laptop!.env) as Record<string, string>, stderr: "pipe" });
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "find_files")!;
  assert.equal(tool.annotations?.readOnlyHint, true);

  // Without peers: studio and nas answer, newest first; gone, not linked now, is named without being dialed, and so is phone,
  // which as saved here does not let laptop use its files, with the grant to give.
  const everywhere = await client.callTool({ name: "find_files", arguments: { pattern: "report" } });
  const all = found(everywhere);
  assert.deepEqual(all.matches, [
    { peer: "nas", path: path.join(nas!.dir, "share", "REPORT-nas.txt"), size: 10, modified: "2026-11-15T10:00:00.000Z" },
    { peer: "studio", path: path.join(studio!.dir, "Documents", "Report 2026.pdf"), size: 9, modified: "2026-11-01T10:00:00.000Z" },
    { peer: "studio", path: path.join(studio!.dir, "Documents", "notes", "report.md"), size: 1, modified: "2026-10-01T10:00:00.000Z" },
  ]);
  assert.deepEqual([...all.searched].sort(), ["nas", "studio"]);
  const goneNote = "gone: unreachable: not linked to this device's daemon now. cns doctor gone shows how this device reaches it; its daemon must run there (cns up), and link to this one's.";
  const phoneNote = "phone: not searched: as saved here, it does not let this device use its files. " +
    "To allow it, run on phone: cns peer grant NAME files, NAME being this device's name there; if it has since, cns doctor phone saves what it grants now.";
  assert.deepEqual(all.notes, [goneNote, phoneNote]);
  assert.match(text(everywhere), new RegExp(`^\\[3 files named like "report" on [a-z, ]+, newest first\\]\\n2026-11-15 10:00 UTC {2}10 B {2}nas:${path.join(nas!.dir, "share", "REPORT-nas.txt")}\\n`));
  assert.ok(text(everywhere).endsWith(`\n[${goneNote}]\n[${phoneNote}]`), text(everywhere));

  // phone, named, is asked, and refuses with the grant to give there.
  const named = found(await client.callTool({ name: "find_files", arguments: { pattern: "report", peers: ["phone"] } }));
  assert.deepEqual([named.matches, named.notes], [[], ["phone: refused: Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files"]]);

  // Named peers, and one folder on each: a peer without it says so, with what to pass instead.
  const documents = found(await client.callTool({ name: "find_files", arguments: { pattern: "*.MD", peers: ["studio", "nas"], folder: "Documents" } }));
  assert.deepEqual(documents.matches.map((match) => match.path), [path.join(studio!.dir, "Documents", "notes", "report.md")]);
  assert.deepEqual(documents.notes, [`nas: failed: nas has no folder ${path.join(nas!.dir, "Documents")}. Give \`folder\` a folder it has.`]);

  // A device that is not reached, named alone: nothing is found, and why is said.
  const away = await client.callTool({ name: "find_files", arguments: { pattern: "report", peers: ["gone"] } });
  assert.deepEqual([found(away).matches, found(away).searched], [[], []]);
  assert.equal(text(away), `[No peer could be searched for files named like "report"]\n[${goneNote}]`);

  // A folder in the pattern is refused before any device is asked, with how to name it.
  const folder = await client.callTool({ name: "find_files", arguments: { pattern: "../report" } });
  assert.equal(folder.isError, true);
  assert.equal(text(folder), "`pattern` matches a file's name, without a folder: pass the folder as `folder`, as in { \"pattern\": \"report\", \"folder\": \"Documents\" }.");
});

test("find_files gives each peer its own time, so a slow one holds up none of the others, and names one too old to search", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-mcp-find-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await file(root, "report.txt", "2026-11-01T10:00:00Z");
  // fast searches this folder as its home; slow never answers the glob; old has no glob, as a cns too old to search.
  const files: Record<string, object> = {
    fast: new GrantedShell(new ShellApi(), ["files"], "mcp-host"),
    slow: { glob: () => new Promise(() => {}), stat: () => new Promise(() => {}) },
    old: { stat: () => new Promise(() => {}) },
  };
  const handshake = { ...new ShellApi().info(), cwd: root };
  const target: McpTarget = {
    label: "the test peers",
    async open() {
      return {
        controller: {
          peers: async () => Object.keys(files).map((name) => ({ id: name, info: handshake, peer: { name, fingerprint: "test", daemon: true, via: "direct" as const } })),
          info: async () => handshake,
          files: async (id: string) => files[id] as PeerFiles,
        } as unknown as ToolController,
        async peer(requested) { return requested!; },
        lost: false,
        close() {},
      };
    },
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(target);
  await server.connect(serverSide);
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await server.close(); });

  const started = Date.now();
  const result = found(await client.callTool({ name: "find_files", arguments: { pattern: "REPORT", timeoutMs: 500 } }));
  assert.ok(Date.now() - started < 5000, `within the limit: ${Date.now() - started} ms`);
  assert.deepEqual(result.matches, [{ peer: "fast", path: path.join(root, "report.txt"), size: 1, modified: "2026-11-01T10:00:00.000Z" }]);
  assert.deepEqual(result.searched, ["fast"]);
  assert.deepEqual(result.notes, [
    "slow: failed: no answer within 500 ms. Search one folder with `folder`, or wait longer with `timeoutMs: 30000`.",
    "old: failed: old runs a cns too old to search. Run cns upgrade old.",
  ]);
});
