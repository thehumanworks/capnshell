import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { stopDaemon } from "./commands/daemon.js";
import { makePrivateDirectory } from "./config.js";
import { launchCli, testDevices } from "./test-support.js";

test("cns run on several devices runs on each at once, and one that refuses or cannot be reached stops none of the others", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-multi-run-");
  const device = async (name: string) => {
    const made = await devices.device(name);
    // The daemon at the default state path, whose links cns run borrows, as on a real device.
    makePrivateDirectory(path.join(made.dir, ".cns"));
    made.state = path.join(made.dir, ".cns", "daemon.json");
    return made;
  };
  const [laptop, studio, nas, phone, gone] = await Promise.all(["laptop", "studio", "nas", "phone", "gone"].map(device));
  for (const each of [laptop, studio, nas, phone, gone]) await devices.up(each!);
  const alone = await devices.cli(laptop!, ["run", "--all", "--", "true"]);
  assert.deepEqual([alone.code, alone.stderr], [1, "No paired devices to run on. Pair with one first: cns pair.\n"]);
  // laptop may run commands on studio, nas and gone; phone lets it copy files only. gone then goes offline.
  await devices.pair(studio!, laptop!);
  await devices.pair(nas!, laptop!);
  await devices.pair(gone!, laptop!);
  await devices.pair(phone!, laptop!, { hostGrants: "files" });
  await stopDaemon(gone!.state);
  const run = (args: string[], input = "") => devices.cli(laptop!, ["run", ...args], input);

  // Each line is printed with its device's name on the stream it came from, a last line without a
  // newline too; then how it ended on each device, in the order named. Piped input reaches none of them.
  const command = 'case "$HOME" in */nas) echo "nas err" >&2; exit 3;; esac; read -r line && echo "read $line"; printf "one\\ntwo"';
  const mixed = await run(["studio,nas,phone,gone", "--", command], "piped\n");
  assert.equal(mixed.code, 1, mixed.output);
  assert.equal(mixed.stdout, "studio: one\nstudio: two\n");
  assert.match(mixed.stderr, new RegExp([
    "^nas: nas err",
    "cns: studio: exited 0",
    "cns: nas: exited 3",
    "cns: phone: refused: Permission denied: shell not granted to laptop\\. To allow it, run on phone: cns peer grant laptop shell",
    "cns: gone: unreachable: .+\\. Run cns doctor gone to see why\\.\n$",
  ].join("\n")));

  // --all is every paired device, in name order.
  const all = await run(["--all", "--", "echo hi"]);
  assert.equal(all.code, 1, all.output);
  assert.deepEqual(all.stdout.split("\n").sort(), ["", "nas: hi", "studio: hi"]);
  assert.match(all.stderr, /^cns: gone: unreachable: .+\ncns: nas: exited 0\ncns: phone: refused: .+\ncns: studio: exited 0\n$/);

  // Once the command exits 0 everywhere, so does cns run.
  const fine = await run(["studio,nas", "--", "true"]);
  assert.deepEqual([fine.code, fine.stdout, fine.stderr], [0, "", "cns: studio: exited 0\ncns: nas: exited 0\n"]);
  // One device runs as before: no names, no summary, and the command's status.
  const one = await run(["studio", "--", "printf one; exit 5"]);
  assert.deepEqual([one.code, one.stdout, one.stderr], [5, "one", ""]);

  // When nobody reads the output any more, the command ends on every device, as a local one ends on
  // SIGPIPE: also on nas, which prints nothing, so it never learns that from its own output.
  const started = path.join(nas!.dir, "started");
  const stillRan = path.join(nas!.dir, "still-ran");
  const unread = launchCli(t, ["run", "studio,nas", "--", `case "$HOME" in */nas) touch ${started}; sleep 4; touch ${stillRan};; *) yes;; esac`], { env: laptop!.env });
  unread.child.stdin.end();
  await unread.waitFor("studio: y\n");
  while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 50));
  unread.child.stdout.destroy();
  assert.equal(await unread.exited, 141, unread.stderr);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(existsSync(stillRan), false, "the command was ended on nas");
  // Interrupted, it ends the command on every device too, at once.
  const interrupted = launchCli(t, ["run", "studio,nas", "--", "echo started; sleep 30"], { env: laptop!.env });
  interrupted.child.stdin.end();
  await interrupted.waitFor("studio: started");
  await interrupted.waitFor("nas: started");
  const sent = Date.now();
  interrupted.child.kill("SIGINT");
  assert.equal(await interrupted.exited, 130, interrupted.output);
  assert.ok(Date.now() - sent < 5000, "the command ended at once");

  // A device removed here is left out of --all, and naming it runs nothing anywhere.
  assert.equal((await devices.cli(laptop!, ["peer", "remove", "gone", "--state", laptop!.state])).code, 0);
  const rest = await run(["--all", "--", "echo hi"]);
  assert.match(rest.stderr, /^cns: nas: exited 0\ncns: phone: refused: .+\ncns: studio: exited 0\n$/);
  const named = await run(["studio,gone", "--", "echo hi"]);
  assert.deepEqual([named.code, named.stdout], [1, ""]);
  assert.match(named.stderr, /No paired device is saved as gone/);

  // A link that ends during the command ends it there, through the local daemon's link and on a
  // connection of its own alike, and holds up nothing.
  const linkEnds = async (stopped: typeof nas) => {
    const running = launchCli(t, ["run", "studio,nas", "--", `case "$HOME" in */${stopped!.name}) echo started; sleep 30;; esac`], { env: laptop!.env });
    running.child.stdin.end();
    await running.waitFor(`${stopped!.name}: started`);
    const since = Date.now();
    await stopDaemon(stopped!.state);
    assert.equal(await running.exited, 1, running.output);
    assert.ok(Date.now() - since < 10000, "the command ended with the link");
    return running.stderr;
  };
  assert.match(await linkEnds(nas), /^cns: studio: exited 0\ncns: nas: failed: .+\n$/);
  await stopDaemon(laptop!.state);
  assert.match(await linkEnds(studio), /^cns: studio: failed: .+\ncns: nas: unreachable: .+\n$/);
});
