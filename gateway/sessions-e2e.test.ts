import assert from "node:assert/strict";
import test from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { stopDaemon } from "../src/commands/daemon.js";
import { TOOL_NAMES } from "../src/mcp/server.js";
import type { Permission } from "../src/peers.js";
import { startRelay } from "../src/relay-server.js";
import { launchCli, testDevices, unusedPort, type TestDevice } from "../src/test-support.js";
import type { GrantProps } from "./object.js";
import { gatewayObject, type GatewayObject } from "./test-object.js";

const text = (result: unknown) => ((result as CallToolResult).content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
function succeeded(result: unknown) {
  assert.notEqual((result as CallToolResult).isError, true, text(result));
  return (result as CallToolResult).structuredContent as Record<string, any>;
}
const SESSIONS: Permission[] = ["sessions:list", "sessions:create", "sessions:view", "sessions:control", "sessions:kill"];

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

test("through the gateway, list_sessions lists the sessions of each device approved for the connector, and send_keys finds a session's device by its name", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const RELAY = `ws://127.0.0.1:${relayPort}`;
  const devices = await testDevices(t, "cns-gateway-sessions-");
  const { object } = await gatewayObject({ env: { RELAY } });
  // Each paired with the gateway: alpha and beta let it use their sessions, gamma its files only.
  const pair = async (name: string, grant: "sessions" | "files"): Promise<TestDevice> => {
    const device = await devices.device(name, { CNS_RELAY: RELAY });
    await devices.up(device);
    const inviting = launchCli(t, ["pair", "--long", "--yes", "--name", "gateway", "--grant", grant, "--state", device.state], { env: device.env });
    inviting.child.stdin.end();
    await inviting.waitFor("Invite: cns1:");
    const paired = await object.pair(/Invite: (cns1:[A-Za-z0-9_-]+)/.exec(inviting.stdout)![1]!, { name, requests: grant === "sessions" ? SESSIONS : ["files"] });
    assert.equal(paired.paired, true, inviting.output);
    assert.equal(await inviting.exited, 0, inviting.output);
    return device;
  };
  await pair("alpha", "sessions");
  const beta = await pair("beta", "sessions");
  await pair("gamma", "files");
  const key = (name: string) => object.status().devices.find((device) => device.name === name)!.publicKey;

  const all = await connector(t, object, "all");
  for (const [peer, name] of [["alpha", "build"], ["alpha", "agent"], ["beta", "agent"]]) {
    succeeded(await all.callTool({ name: "start_session", arguments: { name, peer, command: "cat" } }));
  }
  const listed = succeeded(await all.callTool({ name: "list_sessions", arguments: {} }));
  assert.deepEqual(listed.sessions.map(({ peer, name }: Record<string, string>) => `${peer}/${name}`).sort(), ["alpha/agent", "alpha/build", "beta/agent"]);
  assert.deepEqual([listed.listed, listed.notes], [["alpha", "beta"], ["gamma: refused: Permission denied: sessions:list not granted to gateway. To allow it, run on gamma: cns peer grant gateway sessions:list"]]);
  // The gateway does not know gamma's grants, and gamma refused to list: it may run build. Reading uses alpha and says so; typing refuses.
  const read = await all.callTool({ name: "read_screen", arguments: { name: "build" } });
  assert.deepEqual([succeeded(read).peer, succeeded(read).note], ["alpha", "Using build on alpha; gamma may have one too, as it does not let this device list its sessions."]);
  assert.match(text(read), /^\[Using build on alpha; gamma may have one too, as it does not let this device list its sessions\.\]\n/);
  const refused = await all.callTool({ name: "send_keys", arguments: { name: "build", keys: ["x"] } });
  assert.equal(refused.isError, true);
  const allow = (tool: string) => `For ${tool} without peer, let gamma list its sessions here: Permission denied: sessions:list not granted to gateway. To allow it, run on gamma: cns peer grant gateway sessions:list`;
  assert.equal(text(refused), 'alpha has a session named build; gamma may have one too, as it does not let this device list its sessions. Name the one you mean:\n  send_keys with peer "alpha"\n  send_keys with peer "gamma"\n' + allow("send_keys"));
  const both = await all.callTool({ name: "read_screen", arguments: { name: "agent" } });
  assert.equal(both.isError, true);
  assert.equal(text(both), "2 peers have a session named agent; gamma may have one too, as it does not let this device list its sessions. Name the one you mean:\n" +
    `  read_screen with peer "alpha"\n  read_screen with peer "beta"\n  read_screen with peer "gamma"\n${allow("read_screen")}`);

  // A connector approved for alpha and beta types into build on alpha; one for beta alone never reaches alpha's.
  const pairOnly = await connector(t, object, [key("alpha"), key("beta")]);
  const sent = succeeded(await pairOnly.callTool({ name: "send_keys", arguments: { name: "build", keys: ["typed", "Enter"], until: "typed" } }));
  assert.deepEqual([sent.peer, sent.matched], ["alpha", true]);
  const betaOnly = await connector(t, object, [key("beta")]);
  assert.deepEqual(succeeded(await betaOnly.callTool({ name: "list_sessions", arguments: {} })).sessions.map((session: { name: string }) => session.name), ["agent"]);
  const outside = await betaOnly.callTool({ name: "read_screen", arguments: { name: "build" } });
  assert.equal(outside.isError, true);
  assert.doesNotMatch(text(outside), /alpha/);
  // The audit log keeps the device each call found by name, and the devices list_sessions asked.
  assert.deepEqual(object.auditLog(7).map((entry) => [entry.tool, entry.peer, entry.detail, entry.ok]), [
    ["read_screen", "beta", "build", false], ["list_sessions", "beta", "", true], ["send_keys", "alpha", "build: 2 keys", true],
    ["read_screen", null, "agent", false], ["send_keys", null, "build: 1 keys", false], ["read_screen", "alpha", "build", true],
    ["list_sessions", null, "on alpha, beta, gamma", true],
  ]);

  // Once beta's daemon stops, send_keys by name still types into alpha's build, as cns keys --to does, and says beta was not asked.
  await stopDaemon(beta.state);
  const away = succeeded(await pairOnly.callTool({ name: "send_keys", arguments: { name: "build", keys: ["x"] } }));
  assert.deepEqual([away.peer, away.note], ["alpha", "Using build on alpha; beta could not be listed (list_sessions says why)."]);
});
