import assert from "node:assert/strict";
import { mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import test from "node:test";
import { stopDaemon } from "./commands/daemon.js";
import { testDevices } from "./test-support.js";

test("cns find lists the files named like PATTERN on each device that grants files, newest first, and one that refuses or does not answer holds up none of the others", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  // Each device keeps its configuration in ~/.cns, which the files grant does not reach, and its files beside it.
  const devices = await testDevices(t, "cns-find-", { config: ".cns" });
  const device = async (name: string) => {
    const made = await devices.device(name);
    // The daemon at the default state path, in ~/.cns, whose links cns find borrows, as on a real device.
    made.state = path.join(made.dir, ".cns", "daemon.json");
    return made;
  };
  const [laptop, studio, nas, phone, gone, slow] = await Promise.all(["laptop", "studio", "nas", "phone", "gone", "slow"].map(device));
  for (const each of [laptop, studio, nas, phone, gone, slow]) await devices.up(each!);
  const find = (...args: string[]) => devices.cli(laptop!, ["find", ...args]);
  const alone = await find("report");
  assert.deepEqual([alone.code, alone.stderr], [1, "No paired devices to search. Pair with one first: cns pair.\n"]);
  // laptop may use everything on studio, gone and slow; nas lets it use files and not shell, phone shell and not files.
  await devices.pair(studio!, laptop!);
  await devices.pair(nas!, laptop!, { hostGrants: "files" });
  await devices.pair(phone!, laptop!, { hostGrants: "shell" });
  await devices.pair(gone!, laptop!);
  await devices.pair(slow!, laptop!);
  await stopDaemon(gone!.state);

  // Each device's home is its directory here. Files saved at known times, so the order is known.
  const file = async (dir: string, name: string, when: string, text = "x") => {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), text);
    await utimes(path.join(dir, name), new Date(when), new Date(when));
  };
  await file(studio!.dir, "Documents/Report 2026.pdf", "2026-11-01T10:00:00Z", "pdf bytes");
  await file(studio!.dir, "Documents/notes/report.md", "2026-10-01T10:00:00Z");
  await file(studio!.dir, "report\u001b[2J.txt", "2026-09-01T10:00:00Z");
  await file(studio!.dir, ".private/report-hidden.txt", "2026-11-20T10:00:00Z");
  await file(studio!.dir, "app/node_modules/pkg/report.js", "2026-11-20T10:00:00Z");
  await file(nas!.dir, "share/REPORT-nas.txt", "2026-11-15T10:00:00Z", "0123456789");
  // Links are neither entered nor listed: nothing outside the folder searched is reached through one.
  await file(devices.root, "outside/report-outside.txt", "2026-11-25T10:00:00Z");
  await symlink(path.join(devices.root, "outside"), path.join(studio!.dir, "linked"));
  await symlink(path.join(devices.root, "outside", "report-outside.txt"), path.join(studio!.dir, "report-link.txt"));

  // Every device that grants files, at once: studio and nas answer, gone cannot be reached, and phone is not asked.
  const everywhere = await find("report");
  assert.equal(everywhere.code, 1, everywhere.output);
  assert.equal(everywhere.stdout, [
    "MODIFIED (UTC)    SIZE  FILE",
    "2026-11-15 10:00    10  nas:" + path.join(nas!.dir, "share", "REPORT-nas.txt"),
    "2026-11-01 10:00     9  studio:" + path.join(studio!.dir, "Documents", "Report\\ 2026.pdf"),
    "2026-10-01 10:00     1  studio:" + path.join(studio!.dir, "Documents", "notes", "report.md"),
    "2026-09-01 10:00     1  studio:" + path.join(studio!.dir, "report\\?\\[2J.txt"),
    "",
  ].join("\n"));
  assert.match(everywhere.stderr, /^cns: gone: unreachable: .+\. Run cns doctor gone to see why\.\ncns: phone: not searched: it does not let this device use its files; cns doctor phone checks what it grants now\.\n$/);

  // Named, phone is asked, and refuses with the grant to give there. A device named twice is searched once.
  const named = await find("report", "studio,phone", "studio");
  assert.equal(named.code, 1, named.output);
  assert.equal(named.stdout.split("\n").length, 5);
  assert.equal(named.stderr, "cns: phone: refused: Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files\n");

  // --in searches one folder on each device, a hidden one too; a relative path starts at the home there.
  const hidden = await find("report", "studio", "--in", ".private");
  assert.deepEqual([hidden.code, hidden.stderr], [0, ""]);
  assert.match(hidden.stdout, /\n2026-11-20 10:00 +1 {2}studio:\S+\/\.private\/report-hidden\.txt\n$/);
  const documents = await find("*.md", "studio", "nas", "--in", "~/Documents");
  assert.equal(documents.code, 1, "nas has no Documents folder");
  assert.match(documents.stdout, /^MODIFIED \(UTC\) {4}SIZE {2}FILE\n2026-10-01 10:00 +1 {2}studio:\S+\/Documents\/notes\/report\.md\n$/);
  assert.equal(documents.stderr, `cns: nas: failed: nas has no folder ${path.join(nas!.dir, "Documents")}. Give --in a folder it has.\n`);

  // --json: one object per line, as cns audit --json escapes them.
  const json = await find("Report 2026", "studio", "--json");
  assert.deepEqual([json.code, json.stderr], [0, ""]);
  assert.deepEqual(json.stdout.trimEnd().split("\n").map((line) => JSON.parse(line)), [
    { device: "studio", path: path.join(studio!.dir, "Documents", "Report 2026.pdf"), size: 9, mtime: "2026-11-01T10:00:00.000Z" },
  ]);
  const escaped = await find("2J", "studio", "--json");
  assert.match(escaped.stdout, /"path":"[^"]+report\\u001b\[2J\.txt"/);

  // Nothing found is said, and is no failure.
  const nothing = await find("no-such-file", "studio", "nas");
  assert.deepEqual([nothing.code, nothing.stdout, nothing.stderr], [0, "", "cns: no file named like no-such-file on studio, nas.\n"]);

  // At most 200 from a device, and stderr says so.
  await Promise.all(Array.from({ length: 205 }, (_, index) => file(nas!.dir, `bulk/part-${index}.dat`, "2026-01-01T00:00:00Z")));
  // Links that match are neither listed nor counted toward the 200.
  await Promise.all(Array.from({ length: 300 }, (_, index) => symlink(`part-${index % 205}.dat`, path.join(nas!.dir, "bulk", `part-link-${index}.dat`))));
  const bulk = await find("part-", "nas");
  assert.equal(bulk.code, 0, bulk.output);
  assert.equal(bulk.stdout.trimEnd().split("\n").length, 201);
  assert.equal(bulk.stderr, "cns: nas: more files match there; these are the first 200 found. Give more of the name, or search one folder with --in PATH.\n");

  // A device that takes a connection and never answers is given up on within --timeout, and the others are listed.
  await stopDaemon(slow!.state);
  const held: Socket[] = [];
  const silent = createServer((socket) => { held.push(socket); });
  await new Promise<void>((resolve) => silent.listen(Number(slow!.port), "127.0.0.1", resolve));
  t.after(() => { for (const socket of held) socket.destroy(); silent.close(); });
  const started = Date.now();
  const late = await find("report", "slow", "studio", "--timeout", "1500");
  assert.ok(Date.now() - started < 8000, `gave up within the limit, in ${Date.now() - started} ms`);
  assert.equal(late.code, 1, late.output);
  assert.equal(late.stdout.split("\n").length, 5);
  assert.equal(late.stderr, "cns: slow: unreachable: no answer within 1500 ms. Run cns doctor slow to see why.\n");

  // A PATTERN with a folder in it is refused before any device is asked.
  const folder = await find("../report", "studio");
  assert.deepEqual([folder.code, folder.stdout], [1, ""]);
  assert.match(folder.stderr, /PATTERN matches a file's name, without a folder: name the folder with --in/);
  const unknown = await find("report", "studio", "nobody");
  assert.match(unknown.stderr, /No paired device is saved as nobody/);
});
