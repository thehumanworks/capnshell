import assert from "node:assert/strict";
import { access, chmod, mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { stopDaemon } from "./commands/daemon.js";
import { FOLDER_PREFIX } from "./commands/open.js";
import { testDevices } from "./test-support.js";

// The opener is a script on PATH in place of xdg-open: on macOS and Windows, and in WSL, cns open would start a real app.
const linux = process.platform === "linux" && !process.env.WSL_DISTRO_NAME;
const exists = (file: string) => access(file).then(() => true, () => false);
/** A path as a regular expression matches it. */
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("cp --find and open --find copy or open the one file named like NAME, list the command for each of several, and name the devices not searched", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  // Each device keeps its configuration in ~/.cns, which the files grant does not reach, and its files beside it.
  const devices = await testDevices(t, "cns-find-get-", { config: ".cns" });
  const bin = path.join(devices.root, "bin");
  const tmp = path.join(devices.root, "tmp");
  const opened = path.join(devices.root, "opened.txt");
  await mkdir(bin);
  await mkdir(tmp);
  await writeFile(path.join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${opened}'\n`);
  await chmod(path.join(bin, "xdg-open"), 0o755);
  const device = async (name: string, env: Record<string, string> = {}) => {
    const made = await devices.device(name, env);
    made.state = path.join(made.dir, ".cns", "daemon.json");
    return made;
  };
  const laptop = await device("laptop", { TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` });
  const [studio, nas, gone] = await Promise.all(["studio", "nas", "gone"].map((name) => device(name)));
  for (const each of [laptop, studio!, nas!, gone!]) await devices.up(each);
  for (const each of [studio!, nas!, gone!]) await devices.pair(each, laptop, { hostGrants: "files" });
  const cns = (...args: string[]) => devices.cli(laptop, args);

  const file = async (dir: string, name: string, when: string, text: string) => {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), text);
    await utimes(path.join(dir, name), new Date(when), new Date(when));
    return path.join(dir, name);
  };
  const pdf = await file(studio!.dir, "Documents/Report 2026.pdf", "2026-11-01T10:00:00Z", "%PDF-1.7 report");
  const md = await file(studio!.dir, "Documents/notes/report.md", "2026-10-01T10:00:00Z", "# notes");
  const budget = await file(nas!.dir, "share/budget.txt", "2026-09-01T10:00:00Z", "0123456789");
  const here = (name: string) => path.join(laptop.dir, name);

  // One file matches: it is copied here, as cns cp DEVICE:PATH DEST copies it, and stderr says which.
  const one = await cns("cp", "--find", "budget", here("budget.txt"));
  assert.deepEqual([one.code, one.stdout, one.stderr], [0, "", `cns: copying nas:${budget}\n`], one.output);
  assert.equal(await readFile(here("budget.txt"), "utf8"), "0123456789");

  // Several match and stdin is no terminal: nothing is copied, and each file's command is listed, the options kept.
  const several = await cns("cp", "--find", "-T", "REPORT", here("report"));
  assert.deepEqual([several.code, several.stdout], [1, ""], several.output);
  assert.equal(several.stderr, [
    "cns: 2 files are named like REPORT:",
    "   MODIFIED (UTC)    SIZE  FILE",
    `1  2026-11-01 10:00    15  studio:${pdf.replace(" ", "\\ ")}`,
    `2  2026-10-01 10:00     7  studio:${md}`,
    "cns: Nothing was copied. Run the one you mean:",
    `  cns cp -T 'studio:${pdf}' ${here("report")}`,
    `  cns cp -T studio:${md} ${here("report")}`,
    "",
  ].join("\n"));
  assert.equal(await exists(here("report")), false);
  // Each listed command does what it says.
  const listed = await cns("cp", "-T", `studio:${md}`, here("report"));
  assert.deepEqual([listed.code, listed.stderr], [0, ""], listed.output);
  assert.equal(await readFile(here("report"), "utf8"), "# notes");

  // --newest takes the newest of them.
  const newest = await cns("cp", "--find", "report", "--newest", here("newest.pdf"));
  assert.deepEqual([newest.code, newest.stderr], [0, `cns: copying the newest of 2 files that match: 'studio:${pdf}'\n`], newest.output);
  assert.equal(await readFile(here("newest.pdf"), "utf8"), "%PDF-1.7 report");

  // A destination on a paired device is refused before anything is searched, with what to run.
  const there = await cns("cp", "--find", "budget", "studio:~/in/");
  assert.deepEqual([there.code, there.stderr], [1, "cp --find copies the file it finds to this device only, so the destination is a path here. To copy it to studio, find it with cns find budget, then copy it there: cns cp DEVICE:PATH 'studio:~/in/'\n"]);

  // DEVICE:PATH is as before.
  const plain = await cns("cp", `studio:${pdf}`, here("plain.pdf"));
  assert.deepEqual([plain.code, plain.stderr], [0, ""], plain.output);
  assert.equal(await readFile(here("plain.pdf"), "utf8"), "%PDF-1.7 report");

  if (linux) {
    // open --find opens the one file named like NAME, as cns open DEVICE:PATH does; and that is as before.
    // A file beside it of a type cns open does not open is left out, and named.
    await file(studio!.dir, "Documents/Report 2026.sh", "2026-11-02T10:00:00Z", "#!/bin/sh\n");
    const opening = await cns("open", "--find", "Report 2026");
    assert.equal(opening.code, 0, opening.output);
    assert.equal(opening.stderr, `cns: left out 1 file named like Report 2026 that cns open does not open, as it may run as a program: Report 2026.sh.\ncns: opening 'studio:${pdf}'\n`);
    const script = await cns("open", "--find", "2026.sh");
    assert.deepEqual([script.code, script.stdout], [1, ""], script.output);
    assert.equal(script.stderr, "cns: left out 1 file named like 2026.sh that cns open does not open, as it may run as a program: Report 2026.sh.\ncns: To copy one here and open it yourself: cns cp --find 2026.sh .\n");
    const [folder] = (await readdir(tmp)).filter((name) => name.startsWith(FOLDER_PREFIX));
    const copy = path.join(tmp, folder!, "Report 2026.pdf");
    assert.equal(opening.stdout, `Copied studio:${pdf} to ${copy}; the first cns open a day from now removes it.\n`);
    assert.equal(await readFile(opened, "utf8"), `${copy}\n`);
    const direct = await cns("open", `studio:${md}`);
    assert.deepEqual([direct.code, direct.stderr], [0, ""], direct.output);
    assert.match(direct.stdout, new RegExp(`^Copied studio:${escaped(md)} to `));
    // Several: the command for each, without --find and --newest.
    const tied = await file(nas!.dir, "share/report-copy.md", "2026-11-01T10:00:00Z", "# copy");
    const both = await cns("open", "-F", "-N", "report");
    assert.equal(both.code, 1, both.output);
    assert.match(both.stderr, /^cns: left out 1 file named like report that cns open does not open, as it may run as a program: Report 2026\.sh\.\ncns: 3 files are named like report; the two newest have the same time, so --newest does not choose:\n/);
    assert.match(both.stderr, new RegExp(`\ncns: Nothing was opened\\. Run the one you mean:\n {2}cns open nas:${escaped(tied)}\n {2}cns open 'studio:`));
  }

  // A device that is offline holds up nothing: a file found elsewhere is still copied, and the device is named.
  await stopDaemon(gone!.state);
  const started = Date.now();
  const partly = await cns("cp", "--find", "budget", here("budget-2.txt"));
  assert.ok(Date.now() - started < 30_000, `${Date.now() - started} ms`);
  assert.equal(partly.code, 0, partly.output);
  assert.match(partly.stderr, new RegExp(`^cns: gone: unreachable: .+\\. Run cns doctor gone to see why\\.\ncns: gone was not fully searched, so another file named like this may be there\\.\ncns: copying nas:${escaped(budget)}\n$`));
  assert.equal(await readFile(here("budget-2.txt"), "utf8"), "0123456789");
  // No file matches: it says so, and names the device not searched with what to run.
  const none = await cns("cp", "--find", "no-such-file", here("none"));
  assert.deepEqual([none.code, none.stdout], [1, ""], none.output);
  assert.match(none.stderr, /^cns: gone: unreachable: .+\. Run cns doctor gone to see why\.\ncns: no file named like no-such-file on (studio, nas|nas, studio)\.\n$/);
  assert.equal(await exists(here("none")), false);
});
