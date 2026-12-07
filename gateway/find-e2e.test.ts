import assert from "node:assert/strict";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { stopDaemon } from "../src/commands/daemon.js";
import { TOOL_NAMES } from "../src/mcp/server.js";
import { startRelay } from "../src/relay-server.js";
import { launchCli, testDevices, unusedPort, type TestDevice } from "../src/test-support.js";
import type { GrantProps } from "./object.js";
import { gatewayObject, type GatewayObject } from "./test-object.js";

const text = (result: unknown) => ((result as CallToolResult).content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
function found(result: unknown) {
  assert.notEqual((result as CallToolResult).isError, true, text(result));
  return (result as CallToolResult).structuredContent as { matches: Array<{ peer: string; path: string }>; searched: string[]; notes: string[] };
}

/** A connector's tools, as the gateway builds them for each of its requests. */
async function connector(t: test.TestContext, object: GatewayObject, devices: GrantProps["devices"]) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = object.connectorServer({ grant: crypto.randomUUID(), client: "Claude", devices, tools: [...TOOL_NAMES] });
  await server.connect(serverSide);
  const client = new Client({ name: "cns-tests", version: "1" });
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test("through the gateway, find_files searches only the devices approved for the connector, and names one that does not answer", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const RELAY = `ws://127.0.0.1:${relayPort}`;
  const devices = await testDevices(t, "cns-gateway-find-", { config: ".cns" });
  const { object } = await gatewayObject({ env: { RELAY } });
  // Two devices, each paired with the gateway and granting it files.
  const pair = async (name: string): Promise<TestDevice> => {
    const device = await devices.device(name, { CNS_RELAY: RELAY });
    await devices.up(device);
    const inviting = launchCli(t, ["pair", "--long", "--yes", "--name", "gateway", "--grant", "files", "--state", device.state], { env: device.env });
    inviting.child.stdin.end();
    await inviting.waitFor("Invite: cns1:");
    const paired = await object.pair(/Invite: (cns1:[A-Za-z0-9_-]+)/.exec(inviting.stdout)![1]!, { name, requests: ["files"] });
    assert.equal(paired.paired, true, inviting.output);
    assert.equal(await inviting.exited, 0, inviting.output);
    return device;
  };
  const alpha = await pair("alpha");
  const beta = await pair("beta");
  for (const [device, name, when] of [[alpha, "notes/report-alpha.md", "2026-10-01T10:00:00Z"], [beta, "report-beta.txt", "2026-11-01T10:00:00Z"]] as const) {
    await mkdir(path.dirname(path.join(device.dir, name)), { recursive: true });
    await writeFile(path.join(device.dir, name), "x");
    await utimes(path.join(device.dir, name), new Date(when), new Date(when));
  }
  const find = { name: "find_files", arguments: { pattern: "report" } };

  // A connector approved for alpha alone searches alpha, and beta, named, is not reached through it.
  const alphaOnly = await connector(t, object, [object.status().devices.find((device) => device.name === "alpha")!.publicKey]);
  const one = found(await alphaOnly.callTool(find));
  assert.deepEqual([one.matches.map((match) => match.path), one.searched, one.notes], [[path.join(alpha.dir, "notes", "report-alpha.md")], ["alpha"], []]);
  const named = found(await alphaOnly.callTool({ name: "find_files", arguments: { pattern: "report", peers: ["alpha", "beta"] } }));
  assert.deepEqual(named.searched, ["alpha"]);
  assert.equal(named.notes.length, 1);
  assert.match(named.notes[0]!, /^beta: unreachable: Unknown peer beta\. This connector reaches: alpha\. .* cns gateway status, on an owner device, shows the gateway's devices and connectors\.$/);

  // Approved for all, both, newest first; the audit log keeps the pattern and the devices asked.
  const all = await connector(t, object, "all");
  const both = found(await all.callTool(find));
  assert.deepEqual(both.matches.map((match) => `${match.peer}:${match.path}`), [`beta:${path.join(beta.dir, "report-beta.txt")}`, `alpha:${path.join(alpha.dir, "notes", "report-alpha.md")}`]);
  assert.deepEqual([...both.searched].sort(), ["alpha", "beta"]);
  // Newest first: this call, then alphaOnly's with beta named, then its call that named none.
  assert.deepEqual(object.auditLog(3).map((entry) => [entry.peer, entry.detail]), [[null, "report on alpha, beta"], ["alpha", "report on alpha, beta"], ["alpha", "report on alpha"]]);

  // A device whose daemon stopped is named, with what it takes to reach it, and the other is searched.
  await stopDaemon(beta.state);
  const away = found(await all.callTool({ name: "find_files", arguments: { pattern: "report", timeoutMs: 5000 } }));
  assert.deepEqual([away.matches.map((match) => match.peer), away.searched], [["alpha"], ["alpha"]]);
  assert.equal(away.notes.length, 1);
  assert.match(away.notes[0]!, /^beta: unreachable: .+ To reach beta, the gateway must be paired with it or in a mesh with it, its daemon must run \(cns up there\)/);
});
