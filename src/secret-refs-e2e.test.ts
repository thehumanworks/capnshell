import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { testDevices, type TestDevice } from "./test-support.js";

test("cns run DEVICE --env and --env-file resolve references here and send only the named variables", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-secret-refs-");
  const hub = await devices.device("hub");
  const laptop = await devices.device("laptop");
  for (const device of [hub, laptop]) await devices.up(device);
  await devices.pair(hub, laptop);
  const mesh = (device: TestDevice, args: string[]) => devices.cli(device, ["mesh", ...args, "--state", device.state]);
  const secret = (device: TestDevice, args: string[], input = "") => devices.cli(device, ["secret", ...args, ...args[0] === "set" ? ["--state", device.state] : []], input);
  assert.equal((await mesh(hub, ["create", "home"])).code, 0);
  assert.equal((await mesh(hub, ["add", "home", "laptop"])).code, 0);
  assert.equal((await mesh(laptop, ["join", "home", "--via", "hub"])).code, 0);
  for (const [name, value] of [["GITHUB_PAT", "ghp-fake-e2e"], ["UNRELATED", "unrelated-fake-e2e"]]) {
    assert.equal((await secret(laptop, ["set", `home:${name}`], `${value}\n`)).code, 0);
  }

  // laptop opens the secret and sends it beside the command; hub runs it with exactly the named variables.
  const show = `printf '%s|%s|%s|%s' "\${GH_TOKEN-unset}" "\${LOG_LEVEL-unset}" "\${GITHUB_PAT-unset}" "\${UNRELATED-unset}"`;
  const envFile = path.join(laptop.dir, "app.env");
  await writeFile(envFile, "GH_TOKEN=cns://home/GITHUB_PAT\nLOG_LEVEL=debug\n");
  // laptop conceals the secret's value in what it shows, and shows the literal as printed (ADR 0027).
  const run = await devices.cli(laptop, ["run", "hub", "--env-file", envFile, "--env", "LOG_LEVEL=info", "--", show]);
  assert.deepEqual([run.code, run.stdout, run.stderr], [0, "<concealed by cns>|info|unset|unset", ""]);
  const which = await devices.cli(laptop, ["run", "hub", "--env-file", envFile, "--", `printf '%s|%s' "\${GH_TOKEN#ghp-}" "$LOG_LEVEL"`]);
  assert.deepEqual([which.code, which.stdout], [0, "fake-e2e|debug"]);
  // A terminal is not concealed.
  const shell = await devices.cli(laptop, ["shell", "hub", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--", show], "");
  assert.deepEqual([shell.code, shell.stdout], [0, "ghp-fake-e2e|unset|unset|unset"]);

  // One reference that does not resolve: nothing reaches hub, and cns exits with status 2.
  const missing = await devices.cli(laptop, ["run", "hub", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--env", "X=cns://home/MISSING", "--", "touch started"]);
  assert.equal(missing.code, 2, missing.output);
  assert.match(missing.stderr, /cns:\/\/home\/MISSING \(--env X\) does not resolve: this device holds no secret MISSING in home\./);
  assert.ok(!missing.output.includes("ghp-fake-e2e"));
  const started = await devices.cli(laptop, ["run", "hub", "--", "test -e started && echo yes || echo no"]);
  assert.equal(started.stdout, "no\n");
});
