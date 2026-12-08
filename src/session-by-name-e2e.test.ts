import assert from "node:assert/strict";
import test from "node:test";
import { stopDaemon } from "./commands/daemon.js";
import { launchCli, testDevices } from "./test-support.js";

// Prints READY, then got:LINE for each line typed, until Ctrl-D.
const program = "printf 'READY\\n'; while IFS= read -r line; do printf 'got:%s\\n' \"$line\"; done";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a session named without its device is used on the device that runs it, two are listed with the command for each, and none names the devices not listed", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-by-name-");
  const [laptop, studio, nas] = await Promise.all(["laptop", "studio", "nas"].map((name) => devices.device(name, { SHELL: "/bin/bash" })));
  await devices.up(studio!);
  await devices.up(nas!);
  await devices.pair(studio!, laptop!);
  await devices.pair(nas!, laptop!);
  const cns = (...args: string[]) => devices.cli(laptop!, args);
  const ok = async (...args: string[]) => {
    const result = await cns(...args);
    assert.equal(result.code, 0, `cns ${args.join(" ")}:\n${result.output}`);
    return result;
  };
  const fails = async (args: string[], stderr: string | RegExp) => {
    const result = await cns(...args);
    assert.deepEqual([result.code, result.stdout], [1, ""], `cns ${args.join(" ")}:\n${result.output}`);
    if (typeof stderr === "string") assert.equal(result.stderr, stderr, `cns ${args.join(" ")}`);
    else assert.match(result.stderr, stderr, `cns ${args.join(" ")}`);
  };
  await ok("shell", "studio", "--name", "claude", "--", program);

  // One device runs it: screen, keys and shell --attach act there as with the device named, and say nothing more.
  const ready = await ok("screen", "claude", "--until", "READY");
  assert.match(ready.stdout, /READY/);
  assert.equal(ready.stderr, "");
  assert.equal((await ok("keys", "--to", "claude", "one", "Enter")).stderr, "");
  const named = await ok("screen", "studio", "claude", "--until", "got:one");
  const found = await ok("screen", "claude");
  assert.deepEqual([found.stdout, found.stderr], [named.stdout, ""]);
  const attached = launchCli(t, ["shell", "--attach", "claude"], { env: laptop!.env });
  await attached.waitFor("got:one");
  attached.child.stdin.write("two\r");
  await attached.waitFor("got:two");
  attached.child.kill();
  await attached.exited;
  // kill ends work, so it never ends what it found: it says the command with the device.
  await fails(["kill", "claude"], "kill ends the session, so it takes the device: cns kill studio claude\n");
  await ok("screen", "studio", "claude", "--until", "got:two");

  // Two devices run one: nothing is done anywhere, and each device's command is listed, as typed with the device.
  await ok("shell", "nas", "--name", "claude", "--", program);
  const two = (...commands: string[]) => `2 devices have a session named claude. Name the one you mean:\n${commands.map((command) => `  ${command}\n`).join("")}`;
  await fails(["screen", "claude", "--until", "READY", "--history", "5"], two("cns screen nas claude --until READY --history 5", "cns screen studio claude --until READY --history 5"));
  await fails(["keys", "-t=claude", "make test", "~/bin/tool", "Enter"], two("cns keys nas claude 'make test' '~/bin/tool' Enter", "cns keys studio claude 'make test' '~/bin/tool' Enter"));
  await fails(["keys", "-l", "--to", "claude", "--", "-n"], two("cns keys nas claude -l -- -n", "cns keys studio claude -l -- -n"));
  await fails(["shell", "--attach", "claude", "--kitty-keys"], two("cns shell nas --attach claude --kitty-keys", "cns shell studio --attach claude --kitty-keys"));
  await fails(["kill", "-s", "claude"], two("cns kill nas -s claude", "cns kill studio -s claude"));
  assert.doesNotMatch((await ok("screen", "studio", "claude")).stdout, /make test/);

  // A session that has ended counts only when none runs, and cns says which it used.
  await ok("keys", "nas", "claude", "C-d");
  for (let tries = 0; JSON.parse((await ok("sessions", "nas", "--json")).stdout)[0].running; tries++) {
    if (tries > 50) assert.fail("claude on nas did not end");
    await pause(100);
  }
  assert.equal((await ok("screen", "claude")).stderr, "cns: Using claude on studio; the one on nas has ended.\n");
  await ok("kill", "studio", "claude");
  const ended = await ok("screen", "claude");
  assert.match(ended.stdout, /READY/);
  assert.equal(ended.stderr, "cns: Using claude on nas, which has ended (exited 0): no device runs one by that name.\n");

  // A device that is offline holds up nothing: the one that runs it is used, and the one not listed is named.
  await ok("shell", "studio", "--name", "claude", "--", program);
  await stopDaemon(nas!.state);
  const offline = await ok("screen", "claude", "--until", "READY");
  assert.equal(offline.stderr, "cns: Using claude on studio; nas could not be listed (cns sessions says why).\n");
  await fails(["screen", "build"], /^No paired device has a session named build\. cns sessions lists every device's sessions\.\nnas: unreachable: .+\. Run cns doctor nas to see why\.\n$/);
  // A device's name alone names no session.
  await fails(["screen", "studio"], /^No paired device has a session named studio\. cns sessions lists every device's sessions\.\nstudio is a paired device: cns sessions studio lists its sessions\.\nnas: unreachable: /);

  // phone does not let laptop list its sessions, but lets it view and type into them: it may run claude too.
  // keys, and shell --attach with its input piped, type, so they do nothing then; screen uses the one listed and says which may have one too.
  const phone = await devices.device("phone", { SHELL: "/bin/bash" });
  await devices.up(phone);
  await devices.pair(phone, laptop!, { hostGrants: "sessions:create,sessions:view,sessions:control" });
  await ok("shell", "phone", "--name", "claude", "--", program);
  const maybe = "studio has a session named claude; phone may have one too, as it does not let this device list its sessions. Name the one you mean:";
  await fails(["keys", "--to", "claude", "hello", "Enter"], [maybe, "  cns keys studio claude hello Enter", "  cns keys phone claude hello Enter", ""].join("\n"));
  const piped = await devices.cli(laptop!, ["shell", "--attach", "claude"], "piped\r");
  assert.deepEqual([piped.code, piped.stdout, piped.stderr], [1, "", [maybe, "  cns shell studio --attach claude", "  cns shell phone --attach claude", ""].join("\n")], piped.output);
  assert.doesNotMatch((await ok("screen", "phone", "claude")).stdout, /got:/);
  const hidden = await ok("screen", "claude");
  assert.doesNotMatch(hidden.stdout, /got:hello|got:piped/);
  assert.equal(hidden.stderr, "cns: Using claude on studio; nas could not be listed (cns sessions says why); phone may have one too, as it does not let this device list its sessions.\n");
});
