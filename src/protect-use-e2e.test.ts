import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { readAuditLog, type AuditEntry } from "./audit.js";
import { connectControl } from "./commands/daemon.js";
import { startRelay } from "./relay-server.js";
import { cliEnvironment, cliInvocation, launchCli, PROJECT_ROOT, testDevices, unusedPort, type TestDevice } from "./test-support.js";

// Every way a value is read on a protected device, unlocked and locked: inject, send, --env
// references, cns run --secret and a paired device's run_command with secrets. Fake passphrase and
// value; assertions compare them, and no test prints one.
const posix = process.platform !== "win32";
const PASSPHRASE = "fake-passphrase-use";
const VALUE = "fake-token-0042";
/** What the command shows of the value: the value without its first word, which is no secret's value. */
const TAIL = "token-0042";
const M = "<concealed by cns>";
const LOCKED = "secrets are locked. Run: cns secret unlock";
/** What a run with references, and inject, say when the lock check before a read stops them. */
const LOCKED_BEFORE = "secrets are locked on this device. Nothing was";
const UNLOCK = "Run: cns secret unlock.";

/** Wait until `check` holds. */
async function eventually(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

test("on a protected device, every read works while unlocked and stops while locked, and each is on record once", { skip: !posix, timeout: 300000 }, async (t) => {
  const devices = await testDevices(t, "cns-protect-use-");
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const RELAY = { CNS_RELAY: `ws://127.0.0.1:${relayPort}` };

  // studio, protected, holds home:TOKEN. It may run commands on hub, and laptop on it.
  const studio = await devices.device("studio");
  // Where commands without --state look, under HOME, as on a real machine.
  studio.state = path.join(studio.dir, ".cns", "daemon.json");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [studio, hub, laptop]) await devices.up(device);
  await devices.pair(hub, studio);
  await devices.pair(studio, laptop);
  const on = async (device: TestDevice, args: string[], input = "") => devices.cli(device, args, input);
  assert.equal((await on(studio, ["mesh", "create", "home"])).code, 0);
  assert.equal((await on(studio, ["secret", "set", "home:TOKEN", "--state", studio.state], `${VALUE}\n`)).code, 0);
  const protectedNow = await on(studio, ["secret", "protect"], `${PASSPHRASE}\n`);
  assert.equal(protectedNow.code, 0, protectedNow.stderr);

  // laptop's agent, through laptop's daemon, linked to studio.
  await eventually("laptop's daemon links to studio", async () => {
    const control = await connectControl(laptop.state);
    try { return (await control.controller.peers()).some((peer) => peer.peer?.name === "studio"); } finally { control.close(); }
  });
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const invocation = cliInvocation(["mcp", "--state", laptop.state]);
  const agent = new Client({ name: "test", version: "1" });
  await agent.connect(new StdioClientTransport({ command: invocation.file, args: invocation.args, env: cliEnvironment(laptop.env) as Record<string, string> }));
  t.after(() => agent.close());
  const runOnStudio = async () => {
    const result = await agent.callTool({ name: "run_command", arguments: { peer: "studio", command: `printf '%s|%s' "$TOKEN" "\${TOKEN#fake-}"`, secrets: ["home:TOKEN"] } });
    const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("\n");
    return { error: result.isError === true, stdout: (result.structuredContent as { stdout?: string } | undefined)?.stdout, text };
  };

  const template = path.join(studio.dir, "app.env.tpl");
  writeFileSync(template, "TOKEN={{ cns://home/TOKEN }}\n");
  const show = `printf '%s' "\${T#fake-}"`;

  // Unlocked: each works.
  const injected = path.join(studio.dir, "app.env");
  let result = await on(studio, ["secret", "inject", "-i", template, "-o", injected]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readFileSync(injected, "utf8"), `TOKEN=${VALUE}\n`);
  result = await on(studio, ["secret", "run", "--env", "T=cns://home/TOKEN", "--", show]);
  assert.deepEqual([result.code, result.stdout, result.stderr], [0, TAIL, ""]);
  result = await on(studio, ["run", "hub", "--secret", "TOKEN", "--", `printf '%s|%s' "$TOKEN" "\${TOKEN#fake-}"`]);
  assert.deepEqual([result.code, result.stdout], [0, `${M}|${TAIL}`], result.stderr);
  result = await on(studio, ["run", "hub", "--env", "T=cns://home/TOKEN", "--", show]);
  assert.deepEqual([result.code, result.stdout], [0, TAIL], result.stderr);
  const ran = await runOnStudio();
  assert.deepEqual([ran.error, ran.stdout], [false, `${M}|${TAIL}`], ran.text);
  const sending = launchCli(t, ["secret", "send", "TOKEN"], { env: { ...studio.env, ...RELAY } });
  sending.child.stdin.end();
  await sending.waitFor("Waiting to hand over TOKEN");
  const code = /^Code: (\d+-[a-z]+-[a-z]+-[a-z]+)\n/.exec(sending.stdout)![1]!;
  const other = await devices.device("other", RELAY);
  const received = await on(other, ["secret", "receive", code]);
  assert.deepEqual([received.code, received.stdout], [0, VALUE], received.stderr);
  assert.equal(await sending.exited, 0, sending.stderr);

  // One read, one entry: written by the command that asked, before it asked the daemon, with its callers.
  const log = path.join(studio.config ?? studio.dir, "audit.log");
  const reads = () => readAuditLog(log).filter((entry) => entry.action === "secret.read");
  const daemonPid = (JSON.parse(readFileSync(studio.state, "utf8")) as { pid: number }).pid;
  const before = reads().length;
  result = await on(studio, ["secret", "get", "home", "TOKEN"]);
  assert.equal(result.stdout, VALUE, result.stderr);
  const got = reads().slice(before);
  assert.deepEqual(got.map((entry) => [entry.phase ?? entry.outcome, entry.purpose, entry.target]), [["start", "get", "TOKEN"], ["released", "get", "TOKEN"]]);
  assert.equal(got[0]!.id, got[1]!.id);
  assert.notEqual(got[0]!.callers![0]!.pid, daemonPid);
  assert.ok(!readFileSync(log, "utf8").includes(VALUE));

  // Locked: each stops, and nothing is written, started or sent.
  assert.equal((await on(studio, ["secret", "lock"])).code, 0);
  const lockedOut = path.join(studio.dir, "locked.env");
  result = await on(studio, ["secret", "inject", "-i", template, "-o", lockedOut]);
  assert.equal(result.code, 2);
  assert.equal(result.stderr.trim(), `cns://home/TOKEN does not resolve: ${LOCKED_BEFORE} written. ${UNLOCK}`);
  assert.ok(!existsSync(lockedOut));
  const marker = path.join(studio.dir, "started");
  result = await on(studio, ["secret", "run", "--env", "T=cns://home/TOKEN", "--", `touch '${marker}'`]);
  assert.equal(result.code, 2);
  assert.equal(result.stderr.trim(), `cns://home/TOKEN (--env T) does not resolve: ${LOCKED_BEFORE} started. ${UNLOCK}`);
  const hubMarker = path.join(hub.dir, "started");
  result = await on(studio, ["run", "hub", "--env", "T=cns://home/TOKEN", "--", `touch '${hubMarker}'`]);
  assert.equal(result.code, 2);
  assert.ok(result.stderr.includes(`${LOCKED_BEFORE} started. ${UNLOCK}`), result.stderr);
  result = await on(studio, ["run", "hub", "--secret", "TOKEN", "--", `touch '${hubMarker}'`]);
  assert.notEqual(result.code, 0);
  assert.ok(result.stderr.includes(LOCKED), result.stderr);
  assert.ok(!existsSync(marker) && !existsSync(hubMarker));
  const refused = await runOnStudio();
  assert.equal(refused.error, true);
  assert.ok(refused.text.includes(LOCKED), refused.text);
  result = await on({ ...studio, env: { ...studio.env, ...RELAY } }, ["secret", "send", "TOKEN"]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(LOCKED), result.stderr);
  assert.equal(result.stdout, "");
  // A read the daemon refuses is on record as refused, with why; the lock check before a reference reads nothing.
  const refusedBefore = reads().length;
  result = await on(studio, ["secret", "get", "home", "TOKEN"]);
  assert.ok(result.stderr.includes(LOCKED), result.stderr);
  const last: AuditEntry[] = reads().slice(refusedBefore);
  assert.deepEqual(last.map((entry) => entry.phase ?? entry.outcome), ["start", "refused"]);
  assert.ok(last[1]!.error?.includes("secrets are locked"), String(last[1]!.error));

  // Unlocked again, each works again.
  assert.equal((await on(studio, ["secret", "unlock"], `${PASSPHRASE}\n`)).code, 0);
  assert.deepEqual((await runOnStudio()).stdout, `${M}|${TAIL}`);
  result = await on(studio, ["secret", "run", "--env", "T=cns://home/TOKEN", "--", show]);
  assert.deepEqual([result.code, result.stdout], [0, TAIL], result.stderr);
});

test("a run with references stops when secrets are locked between resolving and starting, by the device's real state", { skip: !posix, timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-protect-start-");
  const studio = await devices.device("studio");
  studio.state = path.join(studio.dir, ".cns", "daemon.json");
  await devices.up(studio);
  assert.equal((await devices.cli(studio, ["mesh", "create", "home"])).code, 0);
  assert.equal((await devices.cli(studio, ["secret", "set", "home:TOKEN", "--state", studio.state], `${VALUE}\n`)).code, 0);
  assert.equal((await devices.cli(studio, ["secret", "protect"], `${PASSPHRASE}\n`)).code, 0);
  // The references glue, as cns secret run calls it, with the device's real lock state: the
  // daemon is locked just before the start's own check asks it, after the value was read.
  const scripts = path.join(devices.root, "scripts");
  mkdirSync(scripts);
  const script = path.join(scripts, "lock-before-start.ts");
  const src = (file: string) => JSON.stringify(path.join(PROJECT_ROOT, "src", file));
  writeFileSync(script, [
    `import { boundEnv } from ${src("commands/secret-refs.ts")};`,
    `import { setup } from ${src("commands/secret-cli.ts")};`,
    `import { secretsLocked } from ${src("commands/secret-open.ts")};`,
    `import { connectControl } from ${src("commands/daemon.ts")};`,
    "const identity = await setup();",
    "let asked = 0;",
    "const locked = async () => {",
    "  if (++asked === 2) { const control = await connectControl(); try { await control.remote.secretsLock(); } finally { control.close(); } }",
    "  return await secretsLocked(identity);",
    "};",
    "try { await boundEnv({ env: ['T=cns://home/TOKEN'] }, 'run', locked); console.log('started'); }",
    "catch (error) { console.log(`${asked}: ${error.message} (${process.exitCode})`); process.exitCode = 0; }",
  ].join("\n"));
  const ran = spawnSync(process.execPath, [script], { encoding: "utf8", env: cliEnvironment(studio.env), timeout: 60000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "2: secrets were locked on this device before the command started. Nothing was started. Run: cns secret unlock. (2)");
  assert.equal(JSON.parse((await devices.cli(studio, ["secret", "status", "--json"])).stdout).unlocked, false);
});
