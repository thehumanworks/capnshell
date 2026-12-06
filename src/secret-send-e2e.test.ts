import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { startRelay } from "./relay-server.js";
import { launchCli, testDevices, unusedPort, type TestDevice } from "./test-support.js";

// cns secret send and receive as people run them, through a relay of the test's own. The value
// is fake; assertions compare it, and no test prints it.
const posix = process.platform !== "win32";
const VALUE = "fake-npm-token-for-tests";

/** A device that holds the secret home:FAKE_TOKEN, and a machine with nothing: no identity, no mesh. */
async function setUp(t: test.TestContext) {
  const devices = await testDevices(t, "cns-send-");
  const relayPort = Number(await unusedPort("127.0.0.1"));
  const relay = startRelay({ bind: "127.0.0.1", port: relayPort });
  t.after(() => relay.stop());
  const env = { CNS_RELAY: `ws://127.0.0.1:${relayPort}` };
  const laptop = await devices.device("laptop", env);
  assert.equal((await devices.cli(laptop, ["mesh", "create", "home"])).code, 0);
  const set = await devices.cli(laptop, ["secret", "set", "home:FAKE_TOKEN"], `${VALUE}\n`);
  assert.equal(set.code, 0, set.output);
  const machine = await devices.device("other", env);
  // Its own configuration folder, apart from its home, to show that receive saves nothing there.
  const config = path.join(machine.dir, "cns");
  mkdirSync(config, { mode: 0o700 });
  const other: TestDevice = { ...machine, env: { ...machine.env, CNS_CONFIG_DIR: config } };
  /** Start cns secret send on laptop and return it once it shows its code. */
  const send = async (args: string[] = []) => {
    const sending = launchCli(t, ["secret", "send", "FAKE_TOKEN", ...args], { env: laptop.env });
    sending.child.stdin.end();
    await sending.waitFor("Waiting to hand over FAKE_TOKEN");
    // Assigned, not spread, so its output stays live.
    return Object.assign(sending, { code: /^Code: (\d+-[a-z]+-[a-z]+-[a-z]+)\n/.exec(sending.stdout)![1]! });
  };
  return { devices, laptop, other, config, send };
}

test("a machine that is not paired takes a secret by its code, once, and saves nothing", { skip: !posix, timeout: 60000 }, async (t) => {
  const { devices, other, config, send } = await setUp(t);
  const sending = await send();
  assert.equal(sending.stdout, `Code: ${sending.code}\n`);
  assert.match(sending.stderr, new RegExp(`^On the other machine, run: cns secret receive ${sending.code}\\nWaiting to hand over FAKE_TOKEN \\(the code works once and expires in 10 minutes\\)\\.\\.\\.\\n$`));
  // The first four letters of each word are enough, as for pairing codes.
  const short = sending.code.split("-").map((part) => part.slice(0, 4)).join(" ").split(" ");
  const received = await devices.cli(other, ["secret", "receive", ...short]);
  assert.equal(received.code, 0, received.stderr);
  assert.equal(received.stdout, VALUE);
  assert.equal(received.stderr, "Received FAKE_TOKEN. The code no longer works.\n");
  assert.equal(await sending.exited, 0, sending.output);
  assert.match(sending.stderr, /Handed over FAKE_TOKEN: the other machine has it\. The code no longer works\.\n$/);
  assert.ok(!sending.output.includes(VALUE));
  // Nothing saved on the machine that took it: no identity, no pairing, no mesh.
  assert.deepEqual(readdirSync(config), []);
  const again = await devices.cli(other, ["secret", "receive", sending.code]);
  assert.equal(again.code, 3, again.stderr);
  assert.match(again.stderr, /No device is showing code .*Run cns secret send on the other device for a new code\./);
});

test("-o writes a new file only its user reads, and a name that is taken stops before the code is used", { skip: !posix, timeout: 60000 }, async (t) => {
  const { devices, other, send } = await setUp(t);
  const sending = await send(["--expires", "2"]);
  assert.match(sending.stderr, /expires in 2 minutes/);
  const taken = path.join(other.dir, "taken");
  writeFileSync(taken, "keep me");
  const refused = await devices.cli(other, ["secret", "receive", sending.code, "-o", taken]);
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stderr, /taken exists, and cns secret receive never replaces a file: name a new one\. The code was not used\./);
  assert.equal(readFileSync(taken, "utf8"), "keep me");
  assert.doesNotMatch(sending.stderr, /tries failed/);
  const file = path.join(other.dir, "token");
  const received = await devices.cli(other, ["secret", "receive", sending.code, "--output", file]);
  assert.equal(received.code, 0, received.stderr);
  assert.equal(received.stdout, "");
  assert.equal(received.stderr, `Received FAKE_TOKEN and wrote it to ${file}, readable only by you. The code no longer works.\n`);
  assert.equal(readFileSync(file, "utf8"), VALUE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(await sending.exited, 0, sending.output);
});

test("three failed tries of any kind end the offer: wrong codes, and the code typed into cns pair", { skip: !posix, timeout: 60000 }, async (t) => {
  const { devices, other, send } = await setUp(t);
  const sending = await send();
  const [room, ...words] = sending.code.split("-");
  const wrong = [room, ...words.slice(0, 2), words[2] === "zoo" ? "abandon" : "zoo"].join("-");
  for (const left of ["2 tries left", "1 try left"]) {
    const tried = await devices.cli(other, ["secret", "receive", wrong]);
    assert.equal(tried.code, 3, tried.stderr);
    assert.match(tried.stderr, new RegExp(`The code is wrong\\. Check the words on the other device and try again \\(${left}\\)\\.`));
  }
  // Typed into cns pair, the code says where it goes; leaving the exchange counts as a try.
  const stranger = await devices.device("stranger", other.env);
  const paired = await devices.cli(stranger, ["pair", sending.code, "--yes"]);
  assert.equal(paired.code, 3, paired.stderr);
  assert.match(paired.stderr, new RegExp(`Code ${sending.code} hands over a secret\\. Type it with cns secret receive ${sending.code} instead\\.`));
  assert.equal(await sending.exited, 3, sending.output);
  assert.match(sending.stderr, /A machine typed a wrong code \(1 of 3 tries failed; 2 left\)\.\nA machine typed a wrong code \(2 of 3 tries failed; 1 left\)\.\nA try failed: a machine left in the middle of the exchange or sent something unreadable \(3 of 3 tries failed\)\.\n/);
  assert.match(sending.stderr, /3 tries failed, so the offer ended and FAKE_TOKEN was not sent\. If nobody here mistyped the code, someone else tried it\. Run cns secret send FAKE_TOKEN again for a new code\./);
  const late = await devices.cli(other, ["secret", "receive", sending.code]);
  assert.equal(late.code, 3, late.stderr);
  assert.match(late.stderr, /No device is showing code/);
});

test("Ctrl-C and the expiry end the offer, and the code then reaches nothing", { skip: !posix, timeout: 60000 }, async (t) => {
  const { devices, other, send } = await setUp(t);
  const stopped = await send();
  stopped.child.kill("SIGINT");
  assert.equal(await stopped.exited, 130, stopped.output);
  assert.match(stopped.stderr, /Stopped, so FAKE_TOKEN was not sent\. The code no longer works\.\n$/);
  const afterStop = await devices.cli(other, ["secret", "receive", stopped.code]);
  assert.equal(afterStop.code, 3, afterStop.stderr);

  const expiring = await send(["--expires", "0.05"]);
  assert.equal(await expiring.exited, 3, expiring.output);
  assert.match(expiring.stderr, /The code expired unused, so FAKE_TOKEN was not sent\. Run cns secret send FAKE_TOKEN again for a new code\./);
  const afterExpiry = await devices.cli(other, ["secret", "receive", expiring.code]);
  assert.equal(afterExpiry.code, 3, afterExpiry.stderr);
});

test("what cannot work stops before a code exists, or before it is used", { skip: !posix, timeout: 60000 }, async (t) => {
  const { devices, laptop, other, config } = await setUp(t);
  const missing = await devices.cli(laptop, ["secret", "send", "OTHER_TOKEN"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /This device holds no secret OTHER_TOKEN\./);
  const tooLong = await devices.cli(laptop, ["secret", "send", "FAKE_TOKEN", "--expires", "61"]);
  assert.match(tooLong.stderr, /--expires takes minutes, up to 60\./);
  const off = await devices.cli({ ...laptop, env: { ...laptop.env, CNS_RELAY: "off" } }, ["secret", "send", "FAKE_TOKEN"]);
  assert.equal(off.code, 1);
  assert.match(off.stderr, /through the relay, which is off here \(CNS_RELAY=off\)\. Nothing was sent\./);
  assert.equal(off.stdout, "");
  const typo = await devices.cli(other, ["secret", "receive", "42-orbit-canyon"]);
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /A code is a number and three words, such as 42-orbit-canyon-velvet\. Type the code cns secret send shows on the other machine\./);
  const offHere = await devices.cli({ ...other, env: { ...other.env, CNS_RELAY: "off" } }, ["secret", "receive", "42-orbit-canyon-velvet"]);
  assert.equal(offHere.code, 1);
  assert.match(offHere.stderr, /Codes go through the relay, which is off here/);
  const nobody = await devices.cli(other, ["secret", "receive", "42-orbit-canyon-velvet"]);
  assert.equal(nobody.code, 3);
  assert.match(nobody.stderr, /No device is showing code 42-orbit-canyon-velvet/);
  assert.deepEqual(readdirSync(config), []);
});
