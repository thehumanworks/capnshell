import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { startRelay } from "./relay-server.js";
import { launchCli, testDevices, unusedPort } from "./test-support.js";

const posix = process.platform !== "win32";

/** Two devices that never paired, each with its own configuration, and a relay of their own. */
async function strangers(t: test.TestContext) {
  // Made first, so its hooks stop the daemon before the relay stops.
  const devices = await testDevices(t, "cns-one-off-");
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const env = { CNS_RELAY: `ws://127.0.0.1:${relayPort}` };
  const studio = await devices.device("studio", env);
  const laptop = await devices.device("laptop", env);
  await devices.up(studio);
  return { devices, studio, laptop };
}

test("a device that is not paired runs one command by a short code, and the code works once", { skip: !posix, timeout: 120000 }, async (t) => {
  const { devices, studio, laptop } = await strangers(t);
  const serving = launchCli(t, ["serve", "--yes", "--state", studio.state], { env: studio.env });
  serving.child.stdin.end();
  await serving.waitFor("Waiting for it (the code works once and expires in 5 minutes)");
  const code = /Code: (\d+-[a-z]+-[a-z]+-[a-z]+)\n/.exec(serving.stdout)![1]!;
  assert.match(serving.stderr, new RegExp(`On the other device, run: cns run ${code} -- COMMAND\\n`));
  assert.doesNotMatch(serving.output, /cnsrun1:/, "the whole code is not shown");

  // Typed into cns pair, the code says which command it is for and costs no try.
  const wrongCommand = await devices.cli(laptop, ["pair", code, "--yes"]);
  assert.equal(wrongCommand.code, 3, wrongCommand.stderr);
  assert.match(wrongCommand.stderr, new RegExp(`Code ${code} runs one command on the device that shows it\\. Type it with cns run ${code} -- COMMAND instead\\.`));

  // The words reach the remote shell as typed; stdout, stderr and the status come back.
  const ran = await devices.cli(laptop, ["run", code, "--", "printf", "'out:%s'", "\"$(pwd)\";", "echo", "err", ">&2;", "exit", "7"]);
  assert.equal(ran.code, 7, ran.stderr);
  assert.equal(ran.stdout, `out:${studio.dir}`);
  assert.match(ran.stderr, /^err$/m);
  assert.equal(await serving.exited, 0, serving.output);
  assert.match(serving.stderr, /\(fingerprint [^)]+\) asks to run this command as your user:\n {2}printf 'out:%s' "\$\(pwd\)"; echo err >&2; exit 7\n {2}in your home folder\n/);
  assert.match(serving.stdout, /Ran it for [^:]+: exited 7, after \d+\.\d s\.\n/);

  // The code worked once, and neither device saved the other.
  const again = await devices.cli(laptop, ["run", code, "--", "true"]);
  assert.equal(again.code, 3, again.stderr);
  assert.match(again.stderr, /No device is showing code/);
  assert.deepEqual(await readdir(path.join(studio.dir, "peers")).catch(() => []), []);
  assert.deepEqual(await readdir(path.join(laptop.dir, "peers")).catch(() => []), []);
  // The command is in the serving device's audit log, under a name no paired device can have.
  const audit = (await readFile(path.join(studio.dir, "audit.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { peer: string; action: string; exitCode?: number; phase?: string });
  assert.ok(audit.some((entry) => entry.action === "run" && entry.peer.startsWith("one-off ") && entry.exitCode === 7), JSON.stringify(audit));
});

test("a whole code pastes without the short exchange, forwards stdin, and stops working once used", { skip: !posix, timeout: 120000 }, async (t) => {
  const { devices, studio, laptop } = await strangers(t);
  const serving = launchCli(t, ["serve", "--yes", "--long", "--expires", "2", "--state", studio.state], { env: studio.env });
  serving.child.stdin.end();
  await serving.waitFor("Waiting for it (the code works once and expires in 2 minutes)");
  const code = /Code: (cnsrun1:[A-Za-z0-9_-]+)\n/.exec(serving.stdout)![1]!;
  assert.match(serving.stderr, /On the other device, run: cns run 'cnsrun1:[A-Za-z0-9_-]+' -- COMMAND\n/);
  const ran = await devices.cli(laptop, ["run", code, "--", "tr a-z A-Z"], "piped in\n");
  assert.deepEqual([ran.code, ran.stdout], [0, "PIPED IN\n"], ran.stderr);
  assert.equal(await serving.exited, 0, serving.output);
  const again = await devices.cli(laptop, ["run", code, "--", "true"]);
  assert.equal(again.code, 3, again.stderr);
  assert.match(again.stderr, /The code no longer works: it was used, it expired, or cns serve stopped on the other device\. Run cns serve there for a new code\./);
});

test("stopping cns serve ends the code's command on its device", { skip: !posix, timeout: 120000 }, async (t) => {
  const { devices, studio, laptop } = await strangers(t);
  const serving = launchCli(t, ["serve", "--yes", "--state", studio.state], { env: studio.env });
  serving.child.stdin.end();
  await serving.waitFor("Waiting for it");
  const code = /Code: (\d+-[a-z]+-[a-z]+-[a-z]+)\n/.exec(serving.stdout)![1]!;
  const marker = path.join(studio.dir, "still-running");
  const running = launchCli(t, ["run", code, "--", `sleep 20 && touch ${marker}`], { env: laptop.env });
  running.child.stdin.end();
  await serving.waitFor("asks to run");
  // Give the command a moment to start before stopping cns serve.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  serving.child.kill("SIGTERM");
  assert.equal(await running.exited, 3, running.output);
  assert.match(running.stderr, /cns serve stopped on the device that showed the code\. The command was ended\./);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await readdir(studio.dir).then((names) => names.includes("still-running")), false);
});

test("cns serve asks on a terminal, and run options that need a paired device are refused for a code", { skip: !posix }, async (t) => {
  const devices = await testDevices(t, "cns-one-off-");
  const studio = await devices.device("studio", { CNS_RELAY: "off" });
  const serving = await devices.cli(studio, ["serve"]);
  assert.equal(serving.code, 1);
  assert.match(serving.stderr, /cns serve asks before it runs the command, on a terminal\. Pass --yes to run it without asking\./);
  const secret = await devices.cli(studio, ["run", "12-orbit-canyon-velvet", "--secret", "KEY", "--", "true"]);
  assert.equal(secret.code, 1);
  assert.match(secret.stderr, /--secret needs a paired device; a one-off code runs one command at once/);
  const offline = await devices.cli(studio, ["run", "12-orbit-canyon-velvet", "--", "true"]);
  assert.equal(offline.code, 1);
  assert.match(offline.stderr, /Short codes go through the relay, which is off here \(CNS_RELAY=off\)\. Run cns serve --long on the other device/);
  // Not shaped as a code: still the paired device it names.
  const unknown = await devices.cli(studio, ["run", "12-orbit-canyon", "--", "true"]);
  assert.match(unknown.stderr, /No paired device is saved as 12-orbit-canyon/);
});
