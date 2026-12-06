import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { TOOL_NAMES } from "../src/mcp/server.js";
import { startRelay } from "../src/relay-server.js";
import { launchCli, testDevices, unusedPort, type TestDevice } from "../src/test-support.js";
import type { GrantProps } from "./object.js";
import { gatewayObject, type GatewayObject } from "./test-object.js";

const text = (result: unknown) => ((result as CallToolResult).content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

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

test("through the gateway, copy_files copies between devices approved for the connector, within the Worker's size limit", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const RELAY = `ws://127.0.0.1:${relayPort}`;
  const devices = await testDevices(t, "cns-gateway-copy-", { config: ".cns" });
  const { object } = await gatewayObject({ env: { RELAY } });
  // Two devices, each paired with the gateway alone and granting it files: neither is paired with the other.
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
  const data = randomBytes(1024 * 1024 + 99);
  await writeFile(path.join(alpha.dir, "data.bin"), data);
  const copyData = { name: "copy_files", arguments: { sourcePeer: "alpha", source: "~/data.bin", destinationPeer: "beta", destination: "~/data.bin" } };

  // A connector approved for alpha alone does not reach beta, which is never dialed for it.
  const alphaOnly = await connector(t, object, [object.status().devices.find((device) => device.name === "alpha")!.publicKey]);
  const refused = await alphaOnly.callTool(copyData);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /^Cannot reach beta: Unknown peer beta\. This connector reaches: alpha\. .*cns gateway status, on an owner device, shows the gateway's devices and connectors\.$/);
  assert.equal(existsSync(path.join(beta.dir, "data.bin")), false);

  const all = await connector(t, object, "all");
  const tool = (await all.listTools()).tools.find((candidate) => candidate.name === "copy_files")!;
  assert.match(tool.description!, /Here one call copies at most 128\.0 MiB of files, and at most 2 copies run at once, as the gateway runs in a Cloudflare Worker, with 30 s of CPU for each request and 128 MB of memory for all its connectors, .*: for more, run cns cp in a shell on a device paired with both peers\.$/);
  const copied = await all.callTool(copyData);
  assert.notEqual(copied.isError, true, text(copied));
  assert.deepEqual(await readFile(path.join(beta.dir, "data.bin")), data);
  assert.deepEqual((copied.structuredContent as { hashed: unknown[] }).hashed, [{ path: path.join(beta.dir, "data.bin"), bytes: data.byteLength, sha256: sha256(data), sourceSha256: sha256(data) }]);
  assert.equal(object.auditLog(1)[0]!.detail, "alpha:~/data.bin to beta:~/data.bin");

  // Past the limit, a file is refused before any of it crosses, with the cns cp to run instead.
  // Sparse, so it takes no room: it is never read.
  await writeFile(path.join(alpha.dir, "huge.bin"), "");
  await truncate(path.join(alpha.dir, "huge.bin"), 200 * 1024 * 1024);
  const huge = await all.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: "huge.bin", destinationPeer: "beta", destination: "~/" } });
  assert.equal(huge.isError, true);
  assert.equal(text(huge), `alpha:${path.join(alpha.dir, "huge.bin")} is 200.0 MiB, more than the 128.0 MiB copy_files copies in one call here, ` +
    "as the gateway runs in a Cloudflare Worker, with 30 s of CPU for each request and 128 MB of memory for all its connectors, and decrypts and encrypts again every byte it passes on. " +
    `Nothing was copied. To copy it all, run cns cp 'alpha:${path.join(alpha.dir, "huge.bin")}' 'beta:${path.join(beta.dir, "huge.bin")}' in a shell on a device paired with both.`);
  assert.equal(existsSync(path.join(beta.dir, "huge.bin")), false);
  assert.equal(existsSync(path.join(beta.dir, ".huge.bin.cns-part")), false);

  // Two copies at once for the whole gateway: of three started together, from two connectors, each
  // through servers of its own, one is refused, with what to do instead, and the other two copy.
  const other = await connector(t, object, "all");
  const started = await Promise.all([all, other, all].map((client, index) =>
    client.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: "~/data.bin", destinationPeer: "beta", destination: `~/at-once-${index}.bin` } })));
  const refusals = started.filter((result) => result.isError);
  assert.deepEqual(refusals.map(text), ["copy_files runs at most 2 copies at once here, as the gateway runs in a Cloudflare Worker, with 30 s of CPU for each request and 128 MB of memory for all its connectors, " +
    "and decrypts and encrypts again every byte it passes on, and 2 are running. Wait for one to finish and call copy_files again, or run cns cp, which has no such limit, in a shell on a device paired with both peers."]);
  for (const [index, result] of started.entries()) {
    assert.equal(existsSync(path.join(beta.dir, `at-once-${index}.bin`)), !result.isError, text(result));
  }
  // Once they ended, each gave back its place.
  const after = await other.callTool({ name: "copy_files", arguments: { sourcePeer: "alpha", source: "~/data.bin", destinationPeer: "beta", destination: "~/after.bin" } });
  assert.notEqual(after.isError, true, text(after));
});
