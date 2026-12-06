import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { readAuditLog } from "../src/audit.js";
import { stopDaemon } from "../src/commands/daemon.js";
import { TOOL_NAMES } from "../src/mcp/server.js";
import { startRelay } from "../src/relay-server.js";
import { launchCli, testDevices, unusedPort, type TestDevice } from "../src/test-support.js";
import type { GrantProps } from "./object.js";
import { gatewayObject, type GatewayObject } from "./test-object.js";

const text = (result: unknown) => ((result as CallToolResult).content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
function ran(result: unknown) {
  assert.notEqual((result as CallToolResult).isError, true, text(result));
  return (result as CallToolResult).structuredContent as { results: Array<{ peer: string; exitCode: number; stdout: string }>; notes: string[] };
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

test("through the gateway, run_command on several peers runs only on the devices approved for the connector, and names one that refuses or does not answer", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const RELAY = `ws://127.0.0.1:${relayPort}`;
  const devices = await testDevices(t, "cns-gateway-run-");
  const { object } = await gatewayObject({ env: { RELAY } });
  // Each paired with the gateway: alpha and beta let it run commands, gamma lets it use its files only.
  const pair = async (name: string, grant: "shell" | "files"): Promise<TestDevice> => {
    const device = await devices.device(name, { CNS_RELAY: RELAY });
    await devices.up(device);
    const inviting = launchCli(t, ["pair", "--long", "--yes", "--name", "gateway", "--grant", grant, "--state", device.state], { env: device.env });
    inviting.child.stdin.end();
    await inviting.waitFor("Invite: cns1:");
    const paired = await object.pair(/Invite: (cns1:[A-Za-z0-9_-]+)/.exec(inviting.stdout)![1]!, { name, requests: [grant] });
    assert.equal(paired.paired, true, inviting.output);
    assert.equal(await inviting.exited, 0, inviting.output);
    return device;
  };
  const alpha = await pair("alpha", "shell");
  const beta = await pair("beta", "shell");
  await pair("gamma", "files");
  const command = 'basename "$HOME"';
  const runs = (device: TestDevice) => readAuditLog(path.join(device.dir, "audit.log")).filter((entry) => entry.action === "run" && entry.target === command && entry.phase === undefined).length;

  // A connector approved for alpha alone runs on alpha for all, and beta, named, is never dialed through it.
  const alphaOnly = await connector(t, object, [object.status().devices.find((device) => device.name === "alpha")!.publicKey]);
  const one = ran(await alphaOnly.callTool({ name: "run_command", arguments: { command, peers: "all" } }));
  assert.deepEqual([one.results.map((result) => [result.peer, result.stdout]), one.notes], [[["alpha", "alpha\n"]], []]);
  const named = ran(await alphaOnly.callTool({ name: "run_command", arguments: { command, peers: ["alpha", "beta"] } }));
  assert.deepEqual(named.results.map((result) => result.peer), ["alpha"]);
  assert.equal(named.notes.length, 1);
  assert.match(named.notes[0]!, /^beta: unreachable: Unknown peer beta\. This connector reaches: alpha\. .* cns gateway status, on an owner device, shows the gateway's devices and connectors\.$/);
  assert.equal(runs(beta), 0);

  // Approved for all, alpha and beta run it, each under its own grant to the gateway, and gamma refuses with the grant to give.
  const all = await connector(t, object, "all");
  const every = ran(await all.callTool({ name: "run_command", arguments: { command, peers: "all" } }));
  assert.deepEqual(every.results.map((result) => [result.peer, result.exitCode, result.stdout]), [["alpha", 0, "alpha\n"], ["beta", 0, "beta\n"]]);
  assert.deepEqual(every.notes, ["gamma: refused: Permission denied: shell not granted to gateway. To allow it, run on gamma: cns peer grant gateway shell"]);
  assert.deepEqual([runs(alpha), runs(beta)], [3, 1]);
  // The gateway's log keeps the command and the devices each call asked, newest first.
  assert.deepEqual(object.auditLog(3).map((entry) => [entry.peer, entry.detail]), [
    [null, `${command} on alpha, beta, gamma`], ["alpha", `${command} on alpha, beta`], ["alpha", `${command} on alpha`],
  ]);

  // A device whose daemon stopped is named, with what it takes to reach it, and the others run.
  await stopDaemon(beta.state);
  const away = ran(await all.callTool({ name: "run_command", arguments: { command, peers: ["alpha", "beta"] } }));
  assert.deepEqual(away.results.map((result) => result.peer), ["alpha"]);
  assert.equal(away.notes.length, 1);
  assert.match(away.notes[0]!, /^beta: unreachable: .+ To reach beta, the gateway must be paired with it or in a mesh with it, its daemon must run \(cns up there\)/);
});
