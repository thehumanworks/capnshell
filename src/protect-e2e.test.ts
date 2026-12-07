import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { testDevices, type TestDevice } from "./test-support.js";

// Fake passphrases and values, for these tests only. No test prints a key: on failure, only stderr is shown.
const PASSPHRASE = "fake-passphrase-e2e";
const LOCKED = "secrets are locked. Run: cns secret unlock";

/** What the device's daemons wrote to their logs, beside the state file. */
const daemonLogs = (device: TestDevice) => readdirSync(path.dirname(device.state)).filter((file) => file.endsWith(".log"))
  .map((file) => readFileSync(path.join(path.dirname(device.state), file), "utf8")).join("\n");

/** The files under `folder` that hold `text`, of those changed since `since`; whatever cannot be read is passed over. */
function filesHolding(folder: string, text: string, since = 0): string[] {
  const found: string[] = [];
  let names: string[];
  try { names = readdirSync(folder); } catch { return found; }
  for (const name of names) {
    const file = path.join(folder, name);
    try {
      const info = lstatSync(file);
      if (info.isDirectory()) found.push(...filesHolding(file, text, since));
      else if (info.isFile() && info.mtimeMs >= since && info.size < 50_000_000 && readFileSync(file).includes(text)) found.push(file);
    } catch { /* Gone meanwhile, or another user's. */ }
  }
  return found;
}

/** Wait until `check` holds. */
async function eventually(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * Devices whose daemon keeps its state where commands without --state look, under HOME, as on
 * a real machine: cns secret get and run find the daemon there.
 */
async function protectDevices(t: test.TestContext, prefix: string) {
  const devices = await testDevices(t, prefix);
  const device = async (name: string) => {
    const made = await devices.device(name);
    made.state = path.join(made.dir, ".cns", "daemon.json");
    return made;
  };
  const cli = async (on: TestDevice, args: string[], input = "") => devices.cli(on, args, input);
  const secret = (on: TestDevice, args: string[], input = "") => cli(on, ["secret", ...args], input);
  /** How each copy on disk holds its key: identity, locked or none, by secret name. */
  const forms = (on: TestDevice) => (existsSync(path.join(on.dir, "secrets")) ? readdirSync(path.join(on.dir, "secrets")) : []).map((file) => {
    const copy = JSON.parse(readFileSync(path.join(on.dir, "secrets", file), "utf8")) as { text: string; key?: string; locked?: unknown };
    return `${(JSON.parse(copy.text) as { name: string }).name}:${copy.key ? "identity" : copy.locked ? "locked" : "none"}`;
  }).sort();
  const files = (on: TestDevice) => readdirSync(path.join(on.dir, "secrets")).map((file) => readFileSync(path.join(on.dir, "secrets", file), "utf8")).join("\n");
  return { ...devices, device, cli, secret, forms, files };
}

test("protect, lock, unlock and unprotect a device's secrets, through its daemon", { skip: process.platform === "win32", timeout: 240000 }, async (t) => {
  const devices = await protectDevices(t, "cns-protect-");
  const { secret } = devices;
  const studio = await devices.device("studio");
  await devices.up(studio);
  assert.equal((await devices.cli(studio, ["mesh", "create", "home", "--state", studio.state])).code, 0);
  assert.equal((await secret(studio, ["set", "home", "API_KEY", "--state", studio.state], "sk-fake-one\n")).code, 0);

  let result = await secret(studio, ["status"]);
  assert.match(result.stdout, /^Not protected/);
  // Too short a passphrase changes nothing.
  result = await secret(studio, ["protect"], "short\n");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /at least 8 characters\. Nothing was changed\./);
  assert.deepEqual(devices.forms(studio), ["API_KEY:identity"]);

  result = await secret(studio, ["protect"], `${PASSPHRASE}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /If you forget the passphrase, a secret only this device can read is lost\./);
  assert.match(result.stdout, /now locked with a second key, [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}\. Unlocked until .+ \(8h from now\)\./);
  assert.deepEqual(devices.forms(studio), ["API_KEY:locked"]);
  assert.ok(!devices.files(studio).includes("sk-fake-one"));
  const key = readFileSync(path.join(studio.dir, "secrets-key"), "utf8");
  assert.ok(!key.includes(PASSPHRASE));
  // Unlocked after protect: reads go through the daemon.
  result = await secret(studio, ["get", "home", "API_KEY"]);
  assert.equal(result.stdout, "sk-fake-one", result.stderr);
  let status = JSON.parse((await secret(studio, ["status", "--json"])).stdout) as Record<string, unknown>;
  assert.deepEqual([status.protected, status.phase, status.from, status.daemon, status.unlocked], [true, "protected", "passphrase", true, true]);
  assert.match(String(status.until), /^\d{4}-/);
  assert.match((await secret(studio, ["status"])).stdout, /STATE\s+unlocked until/);
  result = await secret(studio, ["protect"], `${PASSPHRASE}\n`);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /already protected/);

  // Locked: no read, by get or run; setting still works, sealed to the public half.
  assert.match((await secret(studio, ["lock"])).stdout, /^Locked\./);
  result = await secret(studio, ["get", "home", "API_KEY"]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(LOCKED), result.stderr);
  assert.equal(result.stdout, "");
  result = await secret(studio, ["run", "--only", "API_KEY", "--", "echo ran"]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(LOCKED) && !result.stdout.includes("ran"), result.stderr);
  assert.equal((await secret(studio, ["set", "home", "DB_URL", "--state", studio.state], "postgres://fake\n")).code, 0);
  assert.deepEqual(devices.forms(studio), ["API_KEY:locked", "DB_URL:locked"]);
  assert.match((await secret(studio, ["status"])).stdout, /STATE\s+locked \(cns secret unlock\)/);

  // A wrong passphrase opens nothing.
  result = await secret(studio, ["unlock"], "fake-wrong-passphrase\n");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /That passphrase does not open this device's secrets key\. Secrets stay locked\./);
  assert.equal(JSON.parse((await secret(studio, ["status", "--json"])).stdout).unlocked, false);
  result = await secret(studio, ["unlock", "--for", "soon"], `${PASSPHRASE}\n`);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--for takes a time such as 30m, 8h or 2d/);

  // Unlocked for 2 seconds, then the timer locks.
  result = await secret(studio, ["unlock", "--for", "2s"], `${PASSPHRASE}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Unlocked until .+ \((1|2)s from now\)\./);
  assert.equal((await secret(studio, ["get", "home", "DB_URL"])).stdout, "postgres://fake");
  await eventually("the timer locks", async () => (await secret(studio, ["get", "home", "DB_URL"])).stderr.includes(LOCKED), 10000);

  // A restart never hands a passphrase device's opened key on: it comes back locked.
  assert.equal((await secret(studio, ["unlock"], `${PASSPHRASE}\n`)).code, 0);
  result = await devices.cli(studio, ["daemon", "restart", "--state", studio.state]);
  assert.equal(result.code, 0, result.stderr);
  status = JSON.parse((await secret(studio, ["status", "--json"])).stdout) as Record<string, unknown>;
  assert.deepEqual([status.daemon, status.unlocked], [true, false]);
  assert.ok((await secret(studio, ["get", "home", "DB_URL"])).stderr.includes(LOCKED));

  // Unprotect needs it unlocked, and leaves every copy sealed to the identity.
  result = await secret(studio, ["unprotect"]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(LOCKED), result.stderr);
  assert.equal((await secret(studio, ["unlock"], `${PASSPHRASE}\n`)).code, 0);
  result = await secret(studio, ["unprotect"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /sealed to its identity key again, and the second key is gone/);
  assert.deepEqual(devices.forms(studio), ["API_KEY:identity", "DB_URL:identity"]);
  assert.match((await secret(studio, ["status"])).stdout, /^Not protected/);
  // Not protected, reads need no daemon, as before.
  assert.equal((await devices.cli(studio, ["stop", "--state", studio.state])).code, 0);
  assert.equal((await secret(studio, ["get", "home", "API_KEY"])).stdout, "sk-fake-one");

  // Protected with no daemon running: the command seals everything and it stays locked.
  result = await secret(studio, ["protect"], `${PASSPHRASE}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /daemon is not running, so they stay locked: cns up, then cns secret unlock/);
  assert.deepEqual(devices.forms(studio), ["API_KEY:locked", "DB_URL:locked"]);
  result = await secret(studio, ["get", "home", "API_KEY"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /secrets are locked: this device's daemon holds the key, and it is not running\. Run: cns up, then cns secret unlock/);
  assert.match((await secret(studio, ["status"])).stdout, /STATE\s+locked: the daemon is not running/);

  // A lost passphrase: --reset names what only this device read, and drops what the old key sealed.
  await devices.up(studio);
  result = await secret(studio, ["protect", "--reset"], "fake-passphrase-new\n");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /No other device can read home:API_KEY, home:DB_URL, so they are lost\./);
  assert.deepEqual(devices.forms(studio), []);
  result = await secret(studio, ["get", "home", "API_KEY"]);
  assert.equal(result.code, 1);
  assert.ok(!result.stderr.includes(LOCKED));
  assert.equal(JSON.parse((await secret(studio, ["status", "--json"])).stdout).unlocked, true);
  // Reset is refused while unlocked: the passphrase is not lost.
  result = await secret(studio, ["protect", "--reset"], "fake-passphrase-new\n");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /unlocked, so the passphrase is not lost/);
});

test("with --key-env, the daemon takes the key from CNS_SECRETS_KEY, needs no passphrase, and keeps it across its own restarts", { skip: process.platform === "win32", timeout: 240000 }, async (t) => {
  const began = Date.now();
  const devices = await protectDevices(t, "cns-protect-env-");
  const { secret } = devices;
  const bot = await devices.device("bot");
  await devices.up(bot);
  assert.equal((await devices.cli(bot, ["mesh", "create", "home", "--state", bot.state])).code, 0);
  assert.equal((await secret(bot, ["set", "home", "TOKEN", "--state", bot.state], "fake-token\n")).code, 0);
  // A command for another configuration folder that finds this daemon hands it nothing.
  const other = await devices.device("other");
  other.env.HOME = bot.dir;
  const elsewhere = await secret(other, ["protect", "--key-env"]);
  assert.equal(elsewhere.code, 1);
  assert.match(elsewhere.stderr, /The daemon that answers is another device's: it runs with another configuration folder\./);
  assert.equal(elsewhere.stdout, "");
  assert.ok(!existsSync(path.join(other.dir, "secrets-key")));
  const protectedNow = await secret(bot, ["protect", "--key-env"]);
  assert.equal(protectedNow.code, 0, protectedNow.stderr);
  // The private half goes to stdout, once, and nowhere on disk.
  const privateKey = protectedNow.stdout.trim();
  assert.match(privateKey, /^[0-9a-f]{64}$/);
  assert.match(protectedNow.stderr, /CNS_SECRETS_KEY=\.\.\. cns up/);
  assert.ok(!readdirSync(bot.dir).some((file) => { try { return readFileSync(path.join(bot.dir, file), "utf8").includes(privateKey); } catch { return false; } }));
  assert.equal((await secret(bot, ["get", "home", "TOKEN"])).stdout, "fake-token");
  let status = JSON.parse((await secret(bot, ["status", "--json"])).stdout) as Record<string, unknown>;
  assert.deepEqual([status.from, status.unlocked, status.until], ["variable", true, null]);

  // Stopped and started without the variable: locked, says so, and unlock asks for it rather than a passphrase.
  assert.equal((await devices.cli(bot, ["stop", "--state", bot.state])).code, 0);
  await devices.up(bot);
  assert.ok((await secret(bot, ["get", "home", "TOKEN"])).stderr.includes(LOCKED));
  assert.match((await secret(bot, ["status"])).stdout, /STATE\s+locked \(CNS_SECRETS_KEY=\.\.\. cns secret unlock; the daemon's own restarts and upgrades keep the key, a stop or a reboot does not\)/);
  assert.match(daemonLogs(bot), /Secrets: locked\. This device's secrets key is kept in CNS_SECRETS_KEY, which this daemon was started without\. A restart cns does itself hands the key on/);
  const asked = await secret(bot, ["unlock"]);
  assert.equal(asked.code, 1);
  assert.match(asked.stderr, /kept in CNS_SECRETS_KEY, not under a passphrase/);
  // Another key in the variable is refused, and never repeated.
  bot.env.CNS_SECRETS_KEY = "ab".repeat(32);
  const otherKey = await secret(bot, ["unlock"]);
  delete bot.env.CNS_SECRETS_KEY;
  assert.equal(otherKey.code, 1);
  assert.match(otherKey.stderr, /CNS_SECRETS_KEY is not this device's secrets key/);
  assert.ok(!otherKey.stderr.includes("ab".repeat(32)));

  // Started with it: unlocked while it runs.
  assert.equal((await devices.cli(bot, ["stop", "--state", bot.state])).code, 0);
  bot.env.CNS_SECRETS_KEY = privateKey;
  await devices.up(bot);
  delete bot.env.CNS_SECRETS_KEY;
  status = JSON.parse((await secret(bot, ["status", "--json"])).stdout) as Record<string, unknown>;
  assert.deepEqual([status.unlocked, status.until], [true, null]);
  assert.match((await secret(bot, ["status"])).stdout, /STATE\s+unlocked while the daemon runs/);
  assert.equal((await secret(bot, ["get", "home", "TOKEN"])).stdout, "fake-token");

  // No program cns starts gets the variable: not cns secret run's command, though it is set where cns runs,
  const shown = `printf '%s|%s' "\${CNS_SECRETS_KEY-unset}" "\${TOKEN#fake-}"`;
  bot.env.CNS_SECRETS_KEY = privateKey;
  const run = await secret(bot, ["run", "--only", "TOKEN", "--", shown]);
  const named = await secret(bot, ["run", "--env", "CNS_SECRETS_KEY=fake", "--", "true"]);
  delete bot.env.CNS_SECRETS_KEY;
  assert.deepEqual([run.code, run.stdout], [0, "unset|token"], run.stderr);
  assert.equal(named.code, 1);
  assert.match(named.stderr, /--env CNS_SECRETS_KEY: no command cns starts gets CNS_SECRETS_KEY, which holds this device's secrets key, so it cannot be set for one\./);
  // and not one a paired device starts through the daemon, which was started with it, nor a named session there.
  const laptop = await devices.device("laptop");
  await devices.pair(bot, laptop);
  const remote = await devices.cli(laptop, ["run", "bot", "--", `printf '%s' "\${CNS_SECRETS_KEY-unset}"`]);
  assert.deepEqual([remote.code, remote.stdout], [0, "unset"], remote.stderr);
  const sent = await devices.cli(laptop, ["run", "bot", "--env", "CNS_SECRETS_KEY=fake", "--", "true"]);
  assert.equal(sent.code, 1);
  const seen = path.join(bot.dir, "session-saw");
  const session = await devices.cli(laptop, ["shell", "bot", "--name", "probe", "--", `printf '%s' "\${CNS_SECRETS_KEY-unset}" > '${seen}'; sleep 30`]);
  assert.equal(session.code, 0, session.stderr);
  await eventually("the session writes what it saw", () => existsSync(path.join(bot.dir, "session-saw")) && readFileSync(seen, "utf8") !== "");
  assert.equal(readFileSync(seen, "utf8"), "unset");

  // A restart cns does itself keeps it unlocked, with nobody setting the variable again: the old
  // daemon hands the key to the restart and locks, and the restart gives it to the new daemon alone.
  const restartLog = path.join(path.dirname(bot.state), "restart.log");
  let restarted = await devices.cli(bot, ["daemon", "restart", "--state", bot.state]);
  assert.equal(restarted.code, 0, restarted.stderr);
  status = JSON.parse((await secret(bot, ["status", "--json"])).stdout) as Record<string, unknown>;
  assert.deepEqual([status.daemon, status.unlocked, status.until], [true, true, null]);
  assert.equal((await secret(bot, ["get", "home", "TOKEN"])).stdout, "fake-token");
  assert.match(readFileSync(restartLog, "utf8"), /The new daemon has this device's secrets key, from its environment: unlocked while it runs\./);
  assert.match(daemonLogs(bot), /Secrets: handed the key to the restart, for the next daemon; locked here\./);
  // The new daemon's programs see no CNS_SECRETS_KEY either.
  const afterRestart = await devices.cli(laptop, ["run", "bot", "--", `printf '%s' "\${CNS_SECRETS_KEY-unset}"`]);
  assert.deepEqual([afterRestart.code, afterRestart.stdout], [0, "unset"], afterRestart.stderr);
  const afterLocal = await secret(bot, ["run", "--only", "TOKEN", "--", shown]);
  assert.deepEqual([afterLocal.code, afterLocal.stdout], [0, "unset|token"], afterLocal.stderr);

  // An unlock with an end goes on for the time left, over the new daemon's control connection.
  bot.env.CNS_SECRETS_KEY = privateKey;
  assert.equal((await secret(bot, ["unlock", "--for", "1h"])).code, 0);
  delete bot.env.CNS_SECRETS_KEY;
  const until = Date.parse(String(JSON.parse((await secret(bot, ["status", "--json"])).stdout).until));
  restarted = await devices.cli(bot, ["daemon", "restart", "--state", bot.state]);
  assert.equal(restarted.code, 0, restarted.stderr);
  status = JSON.parse((await secret(bot, ["status", "--json"])).stdout) as Record<string, unknown>;
  assert.equal(status.unlocked, true);
  assert.ok(Math.abs(Date.parse(String(status.until)) - until) < 5000, `${String(status.until)} is not ${new Date(until).toISOString()}`);
  assert.match(readFileSync(restartLog, "utf8"), /Handed this device's secrets key to the new daemon over its control connection: unlocked until /);
  assert.equal((await secret(bot, ["get", "home", "TOKEN"])).stdout, "fake-token");

  // Nothing on disk holds the key: not the configuration folder, its logs, or temporary files.
  assert.deepEqual([...filesHolding(devices.root, privateKey), ...filesHolding(os.tmpdir(), privateKey, began)], []);
});

test("a locked device keeps receiving its mesh's secrets, and passes its own on once unlocked", { skip: process.platform === "win32", timeout: 240000 }, async (t) => {
  const devices = await protectDevices(t, "cns-protect-mesh-");
  const { secret } = devices;
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [hub, laptop]) await devices.up(device);
  await devices.pair(hub, laptop);
  assert.equal((await devices.cli(hub, ["mesh", "create", "home", "--state", hub.state])).code, 0);
  assert.equal((await devices.cli(hub, ["mesh", "add", "home", "laptop", "--state", hub.state])).code, 0);
  assert.equal((await devices.cli(laptop, ["mesh", "join", "home", "--via", "hub", "--state", laptop.state])).code, 0);

  // laptop protects, then locks. hub, the admin, endorses laptop's first key by itself.
  const protectedNow = await secret(laptop, ["protect"], `${PASSPHRASE}\n`);
  assert.equal(protectedNow.code, 0, protectedNow.stderr);
  const key = /second key, ([0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4})\./.exec(protectedNow.stdout)![1]!;
  assert.match(protectedNow.stderr, /home: hub, its admin, endorses this key by itself once it hears of it; members then seal what they send this device to it\./);
  assert.equal((await secret(laptop, ["lock"])).code, 0);
  const endorsedOnHub = async () => (JSON.parse((await devices.cli(hub, ["mesh", "list", "--json"])).stdout) as { members: { name: string; secretsKey: string | null }[] }[])[0]!.members.find((member) => member.name === "laptop")!.secretsKey;
  await eventually("hub endorses laptop's key", async () => await endorsedOnHub() === key);
  // hub sets one, sealed to laptop's secrets key: the locked laptop cannot check it, so it waits, and is kept at the next unlock.
  assert.equal((await secret(hub, ["set", "home", "API_KEY", "--state", hub.state], "sk-fake-hub\n")).code, 0);
  await eventually("hub's secret waits on the locked laptop", async () => (JSON.parse((await secret(laptop, ["status", "--json"])).stdout) as { waiting: number }).waiting === 1);
  assert.deepEqual(devices.forms(laptop), []);
  assert.match((await secret(laptop, ["get", "home", "API_KEY"])).stderr, /This device holds no secret API_KEY/);

  // laptop sets one while locked: it cannot pass it on until it is unlocked.
  assert.equal((await secret(laptop, ["set", "home", "FROM_LAPTOP", "--state", laptop.state], "sk-fake-laptop\n")).code, 0);
  assert.equal((await secret(laptop, ["unlock"], `${PASSPHRASE}\n`)).code, 0);
  assert.equal((await secret(laptop, ["get", "home", "API_KEY"])).stdout, "sk-fake-hub");
  await eventually("hub reads laptop's secret once laptop is unlocked", async () => (await secret(hub, ["get", "home", "FROM_LAPTOP"])).stdout === "sk-fake-laptop");
  // hub's copies stay sealed to hub's identity: protection is per device.
  assert.deepEqual(devices.forms(hub), ["API_KEY:identity", "FROM_LAPTOP:identity"]);
  assert.deepEqual(devices.forms(laptop), ["API_KEY:locked", "FROM_LAPTOP:locked"]);
});
