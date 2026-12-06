import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { generateIdentity } from "../src/identity.js";
import { revokeDevice, savePairedPeer } from "../src/peers.js";
import { launchCli, unusedPort } from "../src/test-support.js";
import { connectPaired } from "./host.js";
import { parseTarget, targetLabel } from "./target.js";

const posix = process.platform !== "win32";

test("Pi attaches to a paired device by name over an encrypted link, within its grants", { skip: !posix, timeout: 90000 }, async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-pi-paired-")));
  // Hooks run in the order they were added: stop the daemon, then remove the directory.
  const cleanups: Array<() => Promise<unknown>> = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await rm(root, { recursive: true, force: true }); });
  const device = async (name: string) => {
    const dir = path.join(root, name);
    // Its configuration in ~/.cns, which the files grant does not reach, and its files beside it.
    const config = path.join(dir, ".cns");
    await mkdir(config, { mode: 0o700, recursive: true });
    return { env: { CNS_CONFIG_DIR: config, HOME: dir }, state: path.join(dir, "daemon.json"), dir, config };
  };
  const studio = await device("studio");
  const pi = await device("pi");
  const reader = await device("reader");
  const cli = async (dev: { env: Record<string, string> }, args: string[]) => {
    const child = launchCli(t, args, { env: dev.env });
    child.child.stdin.end();
    return { code: await child.exited, stdout: child.stdout, stderr: child.stderr };
  };
  const port = await unusedPort("127.0.0.1");
  assert.equal((await cli(studio, ["up", "--bind", "127.0.0.1", "--port", port, "--state", studio.state])).code, 0);
  cleanups.push(() => cli(studio, ["stop", "--state", studio.state]));
  const pair = async (other: typeof pi, grant: string) => {
    const inviting = launchCli(t, ["pair", "--yes", "--name", path.basename(other.dir), "--grant", grant, "--state", studio.state], { env: studio.env });
    inviting.child.stdin.end();
    await inviting.waitFor("Invite: cns1:");
    const invite = /Invite: (cns1:[A-Za-z0-9_-]+)/.exec(inviting.stdout)![1]!;
    assert.equal((await cli(other, ["pair", invite, "--yes", "--name", "studio"])).code, 0);
    assert.equal(await inviting.exited, 0);
  };
  const shellOnly = await device("shellonly");
  await pair(pi, "shell,files");
  await pair(reader, "files");
  await pair(shellOnly, "shell");

  const previous = process.env.CNS_CONFIG_DIR;
  t.after(() => { if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous; });
  process.env.CNS_CONFIG_DIR = pi.config;
  const target = parseTarget("studio");
  assert.equal(target.kind, "paired");
  assert.equal(targetLabel(target), "studio");
  assert.throws(() => parseTarget("elsewhere"), /No paired device is saved as elsewhere/, "an unknown word is not a hostname");
  const host = await connectPaired(target as Extract<typeof target, { kind: "paired" }>, AbortSignal.timeout(10000));
  t.after(() => host.close());
  assert.equal(host.info.hostname, os.hostname());
  let output = "";
  const result = await host.exec("printf from-studio", host.home, { onData: (data: Buffer) => { output += data.toString(); }, signal: AbortSignal.timeout(10000) } as never);
  assert.deepEqual([result.exitCode, output], [0, "from-studio"]);
  host.close();

  // A device granted only files can read there, but Pi's commands are refused there.
  process.env.CNS_CONFIG_DIR = reader.config;
  const limited = await connectPaired(parseTarget("studio") as never, AbortSignal.timeout(10000));
  t.after(() => limited.close());
  assert.equal((await limited.stat(limited.home)).kind, "directory");
  await assert.rejects(limited.exec("printf x", limited.home, { onData: () => {}, signal: AbortSignal.timeout(10000) } as never), /Permission denied: shell not granted to reader/);

  // A device granted only shell attaches: bash works, and the file tools say what is missing.
  process.env.CNS_CONFIG_DIR = shellOnly.config;
  const shelled = await connectPaired(parseTarget("studio") as never, AbortSignal.timeout(10000));
  t.after(() => shelled.close());
  let ran = "";
  await shelled.exec("printf shell-only", shelled.home, { onData: (data: Buffer) => { ran += data.toString(); }, signal: AbortSignal.timeout(10000) } as never);
  assert.equal(ran, "shell-only");
  await assert.rejects(shelled.stat(shelled.home), /Permission denied: files not granted/);

  // A saved name that cannot be read is an error, never a hostname.
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(shellOnly.config, "peers", "broken"), '{"version":9}', { mode: 0o600 });
  assert.throws(() => parseTarget("broken"), /The saved peer broken cannot be read/);

  // A device removed here is not dialed, by a record of it left or restored, as from a backup.
  let dialed = 0;
  const server = net.createServer((socket) => { dialed++; socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const lost = generateIdentity();
  savePairedPeer("phone", { publicKey: lost.publicKey, addresses: [`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: ["shell"] } });
  revokeDevice(lost.fingerprint, lost.publicKey);
  await assert.rejects(connectPaired(parseTarget("phone") as never, AbortSignal.timeout(10000)), /^Error: phone was removed from this device \(cns peer remove\), so cns does not connect to it\./);
  assert.equal(dialed, 0);
});
