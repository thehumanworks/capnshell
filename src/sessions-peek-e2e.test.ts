import assert from "node:assert/strict";
import test from "node:test";
import { stopDaemon } from "./commands/daemon.js";
import { testDevices } from "./test-support.js";

test("cns sessions --peek shows the last lines of every session on every device, and a device that may not be viewed says what to run there", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-peek-");
  const [laptop, studio, nas] = await Promise.all(["laptop", "studio", "nas"].map((name) => devices.device(name, { SHELL: "/bin/bash" })));
  await devices.up(studio!);
  await devices.up(nas!);
  await devices.pair(studio!, laptop!);
  // nas lets laptop list its sessions, but not view them. studio may do anything there, and starts one.
  await devices.pair(nas!, laptop!, { hostGrants: "sessions:list" });
  await devices.pair(nas!, studio!);
  const cns = (...args: string[]) => devices.cli(laptop!, args);
  const ok = async (device: typeof laptop, ...args: string[]) => {
    const result = await devices.cli(device!, args);
    assert.equal(result.code, 0, `cns ${args.join(" ")}:\n${result.output}`);
    return result;
  };

  // claude asks a question; build prints more lines than are shown, then blank lines; title holds
  // an escape sequence and a right-to-left override, which must not reach this terminal.
  await ok(laptop, "shell", "studio", "--name", "claude", "--", "printf 'Working...\\nAllow edit of src/app.ts? (y/n)\\n'; sleep 600");
  await ok(laptop, "shell", "studio", "--name", "build", "--", "for i in 1 2 3 4 5 6 7 8; do printf 'step %s\\n' $i; done; printf 'DONE\\n\\n\\n'; sleep 600");
  await ok(laptop, "shell", "studio", "--name", "title", "--", "printf 'safe \\342\\200\\256txt.exe\\033[31m red\\n'; sleep 600");
  await ok(studio, "shell", "nas", "--name", "secret", "--", "printf 'TOPSECRET\\n'; sleep 600");
  await ok(laptop, "screen", "studio", "claude", "--until", "Allow edit");
  await ok(laptop, "screen", "studio", "build", "--until", "DONE");
  await ok(laptop, "screen", "studio", "title", "--until", "red");
  await ok(studio, "screen", "nas", "secret", "--until", "TOPSECRET");

  const peek = await cns("sessions", "--peek");
  assert.equal(peek.code, 0, peek.output);
  const out = peek.stdout.split("\n");
  // Sessions come in the order each device lists them; check each one's block.
  const block = (head: RegExp) => { const at = out.findIndex((line) => head.test(line)); assert.ok(at >= 0, `${head}:\n${peek.output}`); return out.slice(at + 1); };
  assert.deepEqual(block(/^studio {2}claude {2}running$/).slice(0, 2), ["  Working...", "  Allow edit of src/app.ts? (y/n)"]);
  assert.deepEqual(block(/^studio {2}build {2}running$/).slice(0, 5), ["  step 5", "  step 6", "  step 7", "  step 8", "  DONE"]);
  const [title] = block(/^studio {2}title {2}running$/);
  assert.equal(title, "  safe ?txt.exe red");
  assert.doesNotMatch(peek.stdout, /[\u001b‮]/);
  // nas lists its session but does not show its screen: one line says why, and one what to run on nas.
  assert.deepEqual(block(/^nas {2}secret {2}running$/).slice(0, 1), ["  screen not shown: sessions:view is not granted to this device"]);
  assert.ok(out.includes("nas: To allow it, run on nas: cns peer grant NAME sessions:view, NAME being its name for this device."), peek.output);
  assert.doesNotMatch(peek.stdout, /TOPSECRET/);
  assert.equal(peek.stderr, "");

  // One device, and fewer lines.
  const one = await cns("sessions", "studio", "--peek", "--lines", "1");
  assert.equal(one.code, 0, one.output);
  assert.doesNotMatch(one.stdout, /^nas/m);
  assert.deepEqual(one.stdout.split("\n").slice(0, 6).sort(), ["  Allow edit of src/app.ts? (y/n)", "  DONE", "  safe ?txt.exe red", "studio  build  running", "studio  claude  running", "studio  title  running"].sort());

  // --json: each session's lines, or why there are none.
  const json = await cns("sessions", "--peek", "--json", "-n", "2");
  assert.equal(json.code, 0, json.output);
  const results = JSON.parse(json.stdout) as Array<{ device: string; state: string; hint?: string; sessions: Array<{ name: string; lines?: string[]; error?: string }> }>;
  const byName = (device: string, name: string) => results.find((result) => result.device === device)!.sessions.find((session) => session.name === name)!;
  assert.deepEqual(byName("studio", "build").lines, ["step 8", "DONE"]);
  assert.deepEqual(byName("studio", "title").lines, ["safe ?txt.exe red"]);
  assert.equal(byName("nas", "secret").error, "sessions:view is not granted to this device");
  assert.equal(results.find((result) => result.device === "nas")!.hint, "To allow it, run on nas: cns peer grant NAME sessions:view, NAME being its name for this device.");

  // --watch draws on a terminal only, and says what to run instead.
  const watch = await cns("sessions", "--watch");
  assert.deepEqual([watch.code, watch.stdout], [1, ""], watch.output);
  assert.match(watch.stderr, /--watch needs a terminal.*cns sessions --peek/);

  // A device that does not answer holds up nothing: the others show, and the exit status says one did not answer.
  await stopDaemon(nas!.state);
  const offline = await cns("sessions", "--peek");
  assert.equal(offline.code, 1, offline.output);
  assert.match(offline.stdout, /^studio {2}claude {2}running\n {2}Working\.\.\.\n/m);
  assert.match(offline.stderr, /^cns: nas: unreachable: /m);
});
