import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { readAuditLog } from "../audit.js";
import { connectControl, stopDaemon } from "../commands/daemon.js";
import { ShellApi, type RunResult } from "../shell.js";
import { cliEnvironment, cliInvocation, settledLink, testDevices } from "../test-support.js";
import { CNS_VERSION } from "../version.js";
import { createMcpServer, MAX_PEERS_OUTPUT_CHARS, MAX_RESULT_CHARS } from "./server.js";
import type { McpTarget, ToolController } from "./target.js";

interface Ran { peer: string; exitCode: number | null; timedOut: boolean; stdout: string; stderr: string; truncated: boolean }
const text = (result: unknown) => ((result as CallToolResult).content[0] as { text: string }).text;
function ran(result: unknown) {
  assert.notEqual((result as CallToolResult).isError, true, text(result));
  return (result as CallToolResult).structuredContent as { results: Ran[]; notes: string[] };
}
const byPeer = (results: readonly Ran[]) => [...results].sort((a, b) => a.peer < b.peer ? -1 : 1);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("run_command with peers runs the command on each device at once, and names each it did not run on with what to run", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-mcp-run-");
  const [laptop, studio, nas, phone, gone] = await Promise.all(["laptop", "studio", "nas", "phone", "gone"].map((name) => devices.device(name)));
  for (const device of [laptop, studio, nas, phone, gone]) await devices.up(device!);
  // studio, nas and gone let laptop run commands; phone lets it use its files only.
  await devices.pair(studio!, laptop!);
  await devices.pair(nas!, laptop!);
  await devices.pair(phone!, laptop!, { hostGrants: "files" });
  await devices.pair(gone!, laptop!);
  const control = await connectControl(laptop!.state);
  t.after(() => control.close());
  const studioId = await settledLink(control, "studio");
  for (const name of ["nas", "phone"]) await settledLink(control, name);
  // gone is paired with laptop, but its daemon has stopped.
  await stopDaemon(gone!.state);
  for (const deadline = Date.now() + 15000; (await control.controller.peers()).some((peer) => peer.peer?.name === "gone");) {
    assert.ok(Date.now() < deadline, "laptop's daemon still lists gone");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // laptop's cns mcp, as an MCP client starts it, reaches the devices linked to its daemon.
  const invocation = cliInvocation(["mcp", "--state", laptop!.state]);
  const transport = new StdioClientTransport({ command: invocation.file, args: invocation.args, env: cliEnvironment(laptop!.env) as Record<string, string>, stderr: "pipe" });
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = (args: Record<string, unknown>) => client.callTool({ name: "run_command", arguments: args });

  // On all: studio and nas run it, each with its own exit code and output; phone refuses with the grant to give, and gone,
  // not linked now, is named without being dialed.
  const command = 'case "$HOME" in */nas) echo "nas err" >&2; exit 3;; esac; basename "$HOME"';
  const everywhere = await call({ command, peers: "all" });
  const all = ran(everywhere);
  assert.deepEqual(byPeer(all.results).map(({ peer, exitCode, stdout, stderr }) => ({ peer, exitCode, stdout, stderr })), [
    { peer: "nas", exitCode: 3, stdout: "", stderr: "nas err\n" },
    { peer: "studio", exitCode: 0, stdout: "studio\n", stderr: "" },
  ]);
  const phoneNote = "phone: refused: Permission denied: shell not granted to laptop. To allow it, run on phone: cns peer grant laptop shell";
  const goneNote = "gone: unreachable: not linked to this device's daemon now. cns doctor gone shows how this device reaches it; its daemon must run there (cns up), and link to this one's.";
  assert.deepEqual(all.notes, [phoneNote, goneNote]);
  assert.match(text(everywhere), /^\[Ran on 2 of 4 peers: (studio, nas|nas, studio)\]\n=== /);
  assert.match(text(everywhere), /\n=== studio ===\nExit code 0 \(\d+ ms\)\.\n--- stdout ---\nstudio\n/);
  assert.match(text(everywhere), /\n=== nas ===\nExit code 3 \(\d+ ms\)\.\n--- stderr ---\nnas err\n/);
  assert.ok(text(everywhere).endsWith(`\n[${phoneNote}]\n[${goneNote}]`), text(everywhere));
  // Each device ran it under its own grant, and wrote its own audit line.
  const runs = (device: typeof studio, line: string) => readAuditLog(path.join(device!.dir, "audit.log"))
    .filter((entry) => entry.action === "run" && entry.peer === "laptop" && entry.target === line && entry.phase === undefined).length;
  assert.deepEqual([runs(studio, command), runs(nas, command)], [1, 1]);

  // studio named by its name and by its ID now is one device: the command runs there once.
  const twice = ran(await call({ command, peers: ["studio", studioId] }));
  assert.deepEqual([twice.results.map((result) => result.peer), twice.notes], [["studio"], [`${studioId}: the same peer as studio, so asked once.`]]);
  assert.equal(runs(studio, command), 2);
  // Named by its ID alone, studio's result goes by its name.
  const byId = ran(await call({ command, peers: [studioId] }));
  assert.deepEqual([byId.results.map((result) => [result.peer, result.stdout]), byId.notes], [[["studio", "studio\n"]], []]);
  assert.equal(runs(studio, command), 3);

  // Named, they run at the same time: each exits 0 only once it sees that the other has started.
  const started = (device: typeof studio) => `'${path.join(device!.dir, "started")}'`;
  const together = ran(await call({
    command: `touch "$HOME/started"; for i in $(seq 100); do [ -e ${started(studio)} ] && [ -e ${started(nas)} ] && exit 0; sleep 0.1; done; exit 9`,
    peers: ["studio", "nas"],
  }));
  assert.deepEqual([together.results.map((result) => [result.peer, result.exitCode]), together.notes], [[["studio", 0], ["nas", 0]], []]);

  // A slow one is ended at its own timeoutMs, and holds up none of the others.
  const before = Date.now();
  const slow = ran(await call({ command: 'case "$HOME" in */nas) sleep 30;; esac; echo done', peers: ["studio", "nas"], timeoutMs: 2000 }));
  assert.ok(Date.now() - before < 15000, `${Date.now() - before} ms`);
  assert.deepEqual(slow.results.map(({ peer, timedOut, stdout }) => ({ peer, timedOut, stdout })), [
    { peer: "studio", timedOut: false, stdout: "done\n" }, { peer: "nas", timedOut: true, stdout: "" },
  ]);

  // Devices that cannot run it, named alone: nothing ran, and why is said.
  const none = await call({ command: "true", peers: ["phone", "gone"] });
  assert.deepEqual([ran(none).results, ran(none).notes], [[], [phoneNote, goneNote]]);
  assert.equal(text(none), `[Ran on 0 of 2 peers]\n[${phoneNote}]\n[${goneNote}]`);

  // One peer, as before: its ID, its own fields and no list.
  const one = await call({ command: 'basename "$HOME"', peer: "studio" });
  const only = (one as CallToolResult).structuredContent as Ran & { results?: unknown };
  assert.deepEqual([only.stdout, only.exitCode, only.results], ["studio\n", 0, undefined]);
  assert.match(only.peer, /^p\d+$/);
  assert.match(text(one), /^Exit code 0 \(\d+ ms\)\.\n--- stdout ---\nstudio\n$/);
  const both = await call({ command: "true", peer: "studio", peers: ["nas"] });
  assert.equal((both as CallToolResult).isError, true);
  assert.equal(text(both), "Pass peer for one peer, or peers for several, not both.");

  // nas's daemon stops answering mid-command: studio's result comes, and nas is given up on soon after its timeoutMs, not when its link times out.
  // As nas was reached, the note says the command did not end: nas stopped answering, or a process left in the background keeps its output open.
  const marker = path.join(nas!.dir, "started-stopped");
  const daemon = (JSON.parse(readFileSync(nas!.state, "utf8")) as { pid: number }).pid;
  t.after(() => { try { process.kill(daemon, "SIGCONT"); } catch { /* Gone. */ } });
  const sent = Date.now();
  const stopping = call({ command: `touch "$HOME/started-stopped"; sleep 1; basename "$HOME"`, peers: ["studio", "nas"], timeoutMs: 3000 });
  while (!existsSync(marker)) await pause(20);
  process.kill(daemon, "SIGSTOP");
  const stopped = ran(await stopping);
  process.kill(daemon, "SIGCONT");
  assert.ok(Date.now() - sent < 15000, `${Date.now() - sent} ms`);
  assert.deepEqual(stopped.results.map((result) => [result.peer, result.stdout]), [["studio", "studio\n"]]);
  assert.deepEqual(stopped.notes, ["nas: failed: the command did not end within 8000 ms, its timeoutMs and 5 seconds more. " +
    "Either nas stopped answering, or a process the command started in the background kept its output open: " +
    "then redirect that process's output to a file, or start it with start_session."]);
});

test("run_command with peers shares the output among the peers it ran on, names a peer too old for the call, and sends env only to peers named", async (t) => {
  const handshake = (version: string) => ({ ...new ShellApi().info(), version });
  const infos: Record<string, ReturnType<typeof handshake>> = { loud: handshake(CNS_VERSION), quiet: handshake(CNS_VERSION), old: handshake("2.2.0"), late: handshake(CNS_VERSION) };
  const given: Record<string, object> = {};
  const target: McpTarget = {
    label: "the test peers",
    async open() {
      return {
        controller: {
          peers: async () => Object.entries(infos).map(([name, info]) => ({ id: name, info, peer: { name, fingerprint: "test", daemon: true, via: "direct" as const } })),
          info: async (id: string) => infos[id]!,
          async run(id: string, _command: string, options: object): Promise<RunResult> {
            given[id] = options;
            // A cns from before secrets for agents refuses the option, as its schema did.
            if (id === "old" && "secrets" in options) throw new Error('Unrecognized key: "secrets"');
            const stdout = id === "loud" ? `start${"x".repeat(MAX_RESULT_CHARS * 2)}end` : id === "late" ? "" : "quiet";
            return { stdout, stderr: "", exitCode: id === "late" ? null : 0, signal: null, signalNumber: null, timedOut: id === "late", truncated: false, elapsedMs: 1 };
          },
        } as unknown as ToolController,
        async peer(requested) { return requested!; },
        lost: false,
        close() {},
      };
    },
  };
  process.env.CNS_TEST_RUN_TOKEN = "token";
  t.after(() => { delete process.env.CNS_TEST_RUN_TOKEN; });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(target, { env: ["CNS_TEST_RUN_TOKEN"] });
  await server.connect(serverSide);
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await server.close(); });

  const called = await client.callTool({ name: "run_command", arguments: { command: "x", peers: "all", secrets: ["API_KEY"] } });
  const result = ran(called);
  const [loud, quiet, late] = result.results;
  // The three peers it ran on share the output one result holds, not the four named: each stream at most a sixth of it.
  const share = MAX_PEERS_OUTPUT_CHARS / 6;
  const omitted = MAX_RESULT_CHARS * 2 + 8 - share;
  assert.deepEqual([loud!.peer, loud!.truncated], ["loud", true]);
  assert.equal(loud!.stdout, `start${"x".repeat(share / 5 - 5)}\n[... ${omitted} characters omitted ...]\n${"x".repeat(share - share / 5 - 3)}end`);
  assert.deepEqual([quiet!.peer, quiet!.truncated, quiet!.stdout], ["quiet", false, "quiet"]);
  assert.deepEqual([late!.peer, late!.timedOut], ["late", true]);
  assert.deepEqual(result.notes, [
    "old: failed: old runs cns 2.2.0, from before secrets for agents, so nothing was done there. Update cns on old to 2.3.0 or later.",
    `each peer's stdout and stderr were shortened to ${share} characters, as the 3 peers it ran on share the ${MAX_PEERS_OUTPUT_CHARS} one result holds. Name fewer peers, or redirect the output to a file and read it with read_file.`,
  ]);
  assert.match(text(called), /\n=== late ===\nTimed out after 120000 ms; its processes were killed \(1 ms\)\.\n\(no output\)\n\[To let it finish, pass a larger timeoutMs; for work that keeps running, use start_session\.\]\n/);

  // Values from where the server runs go only to the peers a call names.
  const everyone = await client.callTool({ name: "run_command", arguments: { command: "x", peers: "all", env: ["CNS_TEST_RUN_TOKEN"] } }) as CallToolResult;
  assert.deepEqual([everyone.isError, text(everyone)], [true, 'env gives its values to each peer: name the peers, as in peers: ["studio", "nas"], rather than "all".']);
  ran(await client.callTool({ name: "run_command", arguments: { command: "x", peers: ["quiet"], env: ["CNS_TEST_RUN_TOKEN"] } }));
  assert.deepEqual((given.quiet as { env?: object }).env, { CNS_TEST_RUN_TOKEN: "token" });
});
