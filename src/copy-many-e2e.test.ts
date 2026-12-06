import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { stopDaemon } from "./commands/daemon.js";
import { testDevices } from "./test-support.js";

test("cns cp to several devices copies to each at once, and one that refuses or cannot be reached stops none of the others", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  // Each device keeps its configuration in ~/.cns, which the files grant does not reach, and its files beside it.
  const devices = await testDevices(t, "cns-copy-many-", { config: ".cns" });
  const device = async (name: string) => {
    const made = await devices.device(name);
    // The daemon at the default state path, in ~/.cns, whose links cns cp borrows, as on a real device.
    made.state = path.join(made.dir, ".cns", "daemon.json");
    return made;
  };
  const [laptop, studio, nas, phone, gone] = await Promise.all(["laptop", "studio", "nas", "phone", "gone"].map(device));
  for (const each of [laptop, studio, nas, phone, gone]) await devices.up(each!);
  const script = path.join(laptop!.dir, "setup.sh");
  await writeFile(script, "#!/bin/sh\necho set up\n", { mode: 0o755 });
  const alone = await devices.cli(laptop!, ["cp", "--all", script, ":"]);
  assert.deepEqual([alone.code, alone.stderr], [1, "No paired devices to copy to. Pair with one first: cns pair.\n"]);
  // laptop may use the files of studio, nas and gone; phone lets it run commands only. gone then goes offline.
  await devices.pair(studio!, laptop!, { hostGrants: "files" });
  await devices.pair(nas!, laptop!, { hostGrants: "files" });
  await devices.pair(gone!, laptop!, { hostGrants: "files" });
  await devices.pair(phone!, laptop!, { hostGrants: "shell" });
  await stopDaemon(gone!.state);
  for (const each of [studio, nas]) await mkdir(path.join(each!.dir, "bin"));
  const cp = (args: string[]) => devices.cli(laptop!, ["cp", ...args]);

  // Each device that can be reached and grants files gets the file; then a line for each, in the
  // order named, and a last one with the cns cp for the others.
  const mixed = await cp([script, "studio,nas,phone,gone:bin/"]);
  assert.equal(mixed.code, 1, mixed.output);
  assert.equal(mixed.stdout, "");
  assert.match(mixed.stderr, new RegExp(`^${[
    `cns: studio: copied 1 file, 22 B, to ${studio!.dir}/bin/setup.sh`,
    `cns: nas: copied 1 file, 22 B, to ${nas!.dir}/bin/setup.sh`,
    "cns: phone: refused: Permission denied: files not granted to laptop\\. To allow it, run on phone: cns peer grant laptop files",
    "cns: gone: unreachable: .+\\. Run cns doctor gone to see why\\.",
    `cns: copied to 2 of 4 devices; to try phone, gone again: cns cp ${script} phone,gone:bin/`,
  ].join("\n")}\n$`));
  for (const each of [studio, nas]) {
    const copied = path.join(each!.dir, "bin", "setup.sh");
    assert.equal(await readFile(copied, "utf8"), "#!/bin/sh\necho set up\n");
    assert.equal((await stat(copied)).mode & 0o777, 0o755);
  }

  // --all is every paired device, in name order, each with the same folder rules as for one. An
  // entry skipped on each is said once, and the copy then exits 1, as for one device.
  const tree = path.join(laptop!.dir, "dotfiles");
  await mkdir(path.join(tree, "sub"), { recursive: true });
  await writeFile(path.join(tree, "a.conf"), "a");
  await writeFile(path.join(tree, "sub", "b.conf"), "bb");
  await symlink("sub", path.join(tree, "linkdir"));
  const all = await cp(["-r", "--all", tree, ":"]);
  assert.equal(all.code, 1, all.output);
  assert.match(all.stderr, new RegExp(`^${[
    `cns: skipped ${tree}/linkdir: a link to a directory, which is not followed`,
    "cns: gone: unreachable: .+",
    `cns: nas: copied 2 files, 3 B, to ${nas!.dir}/dotfiles; 1 skipped`,
    "cns: phone: refused: .+",
    `cns: studio: copied 2 files, 3 B, to ${studio!.dir}/dotfiles; 1 skipped`,
    `cns: copied to 2 of 4 devices; to try gone, phone again: cns cp -r ${tree} gone,phone:`,
  ].join("\n")}\n$`));
  for (const each of [studio, nas]) {
    assert.deepEqual((await readdir(path.join(each!.dir, "dotfiles"))).sort(), ["a.conf", "sub"]);
    assert.equal(await readFile(path.join(each!.dir, "dotfiles", "sub", "b.conf"), "utf8"), "bb");
  }
  // -T on each device: into the folder itself, which exists there now.
  await unlink(path.join(tree, "linkdir"));
  const into = await cp(["-r", "-T", tree, "studio,nas:dotfiles"]);
  assert.deepEqual([into.code, into.stderr], [0, [
    `cns: studio: copied 2 files, 3 B, to ${studio!.dir}/dotfiles`,
    `cns: nas: copied 2 files, 3 B, to ${nas!.dir}/dotfiles`,
    "cns: copied to 2 of 2 devices",
    "",
  ].join("\n")], into.output);
  assert.deepEqual((await readdir(path.join(studio!.dir, "dotfiles"))).sort(), ["a.conf", "sub"]);

  // What is wrong with the source is said once, before any device is reached.
  const missing = await cp([path.join(laptop!.dir, "nothing"), "studio,nas:"]);
  assert.deepEqual([missing.code, missing.stderr], [1, `${laptop!.dir}/nothing: No such file or directory.\n`]);
  const folder = await cp([tree, "studio,nas:"]);
  assert.deepEqual([folder.code, folder.stderr], [1, `${tree} is a directory; copy it with cns cp -r.\n`]);
  // A source on a paired device is not copied to several: copy it here first.
  const remote = await cp(["-r", "studio:dotfiles", "nas,phone:"]);
  assert.deepEqual([remote.code, remote.stderr], [1, "cp copies to several devices only from this device. Copy the source here first, then from here:\n  cns cp -r studio:dotfiles .\n  cns cp -r ./dotfiles nas,phone:\n"]);
  // A name that is not a paired device copies nothing anywhere.
  await writeFile(script, "changed");
  const misspelt = await cp([script, "studio,nsa:bin/"]);
  assert.equal(misspelt.code, 1);
  assert.match(misspelt.stderr, /No paired device is saved as nsa/);
  assert.equal(await readFile(path.join(studio!.dir, "bin", "setup.sh"), "utf8"), "#!/bin/sh\necho set up\n");

  // One device copies as before: nothing on stderr when it is not a terminal, the refusal and its status.
  const one = await cp([script, "studio:bin/"]);
  assert.deepEqual([one.code, one.stdout, one.stderr], [0, "", ""]);
  assert.equal(await readFile(path.join(studio!.dir, "bin", "setup.sh"), "utf8"), "changed");
  const refused = await cp([script, "phone:"]);
  assert.deepEqual([refused.code, refused.stderr], [4, "Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files\n"]);
});
