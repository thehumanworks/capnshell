import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AuditEntry } from "./audit.js";
import { partName } from "./files.js";
import { confinedSkill, exclusively, reach } from "./files-grant.js";
import { moveRule, pathStyle, reachRule, refusalMessage, within } from "./files-grant-rules.js";
import { GrantedShell } from "./granted-shell.js";
import { expandGrants } from "./peers.js";
import { ShellApi } from "./shell.js";

const posix = process.platform !== "win32";
const unix = pathStyle("linux");
const mac = pathStyle("darwin");
const windows = pathStyle("win32");

test("the rules compare real paths, a folder by its own path and what is below it", () => {
  const cases: [string, string, boolean][] = [
    ["/home/u/.cns", "/home/u/.cns", true],
    ["/home/u/.cns", "/home/u/.cns/identity.json", true],
    ["/home/u/.cns", "/home/u/.cns/", true],
    ["/home/u/.cns/", "/home/u/.cns/peers/laptop", true],
    ["/home/u/.cns", "/home/u/.cnsx", false],
    ["/home/u/.cns", "/home/u/.cn", false],
    ["/home/u/.cns", "/home/u", false],
    ["/", "/anything", true],
  ];
  for (const [folder, target, expected] of cases) assert.equal(within(folder, target, unix), expected, `${target} in ${folder}`);
  // Case counts on Linux, not on a Mac or on Windows.
  assert.equal(within("/home/u/.cns", "/home/u/.CNS/identity.json", unix), false);
  assert.equal(within("/Users/u/.cns", "/Users/u/.CNS/identity.json", mac), true);
  assert.equal(within("C:\\Users\\u\\.cns", "c:\\users\\U\\.CNS\\identity.json", windows), true);
  assert.equal(within("C:\\Users\\u\\.cns", "C:\\Users\\u\\.cnsx", windows), false);
  assert.equal(within("C:\\", "C:\\Users", windows), true);
  // Unicode forms are one name on a Mac.
  assert.equal(within("/Users/u/caf\u00e9", "/Users/u/cafe\u0301/x", mac), true);
});

test("guard 1 refuses what reaches the folder; guard 2 a move of it, of what holds it, or into it", () => {
  const config = "/home/u/.cns";
  assert.equal(reachRule(config, ["/home/u/notes"], unix), undefined);
  assert.equal(reachRule(config, ["/home/u/link", "/home/u/.cns"], unix), "inside", "a link's own path is outside; what it leads to is not");
  const cases: [string[], string, string | undefined][] = [
    [["/home/u/notes"], "/tmp/notes", undefined],
    [["/home/u/.cns/identity.json"], "/tmp/identity.json", "inside"],
    [["/home/u/.cns"], "/tmp/.cns", "inside"],
    [["/home/u"], "/tmp/u", "holds"],
    [["/home"], "/tmp/home", "holds"],
    [["/"], "/x", "holds"],
    [["/tmp/x"], "/home/u/.cns/x", "into"],
    [["/tmp/x"], "/home/u/.cns", "into"],
    [["/tmp/x"], "/home/u/x", undefined],
    // The link itself moves, but its target is the folder.
    [["/home/u/link", "/home/u/.cns"], "/tmp/link", "inside"],
  ];
  for (const [sources, destination, rule] of cases) assert.equal(moveRule(config, sources, destination, unix), rule, `${sources.join(" -> ")} to ${destination}`);
  assert.equal(moveRule("C:\\Users\\u\\.cns", ["C:\\Users\\U"], "D:\\u", windows), "holds");
  assert.match(refusalMessage("inside", "/x"), /^Permission denied: \/x is in this device's cns configuration folder, which the files grant does not reach\.$/);
});

/** A device's files with its configuration folder in them, as CNS_CONFIG_DIR, and a GrantedShell with the files grant. */
async function device(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-files-grant-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = path.join(home, ".cns");
  await mkdir(config, { mode: 0o700 });
  await writeFile(path.join(config, "identity.json"), "fake key", { mode: 0o600 });
  await mkdir(path.join(home, "work"));
  await writeFile(path.join(home, "work", "notes.txt"), "notes");
  await symlink(config, path.join(home, "work", "settings"));
  const saved = { CNS_CONFIG_DIR: process.env.CNS_CONFIG_DIR, HOME: process.env.HOME };
  Object.assign(process.env, { CNS_CONFIG_DIR: config, HOME: home });
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  const entries: AuditEntry[] = [];
  const granted = new GrantedShell(new ShellApi(), expandGrants(["files"]), "laptop", "k7qm", undefined, undefined, undefined, undefined, (entry) => entries.push(entry));
  t.after(() => granted[Symbol.dispose]());
  return { home, config, granted, entries };
}

const refused = /Permission denied: .* this device's cns configuration folder/;

test("every file operation a paired device has refuses the configuration folder, directly and through a link, and records it", { skip: !posix }, async (t) => {
  const { home, config, granted, entries } = await device(t);
  const key = path.join(config, "identity.json");
  const linked = path.join(home, "work", "settings", "identity.json");
  const bytes = new TextEncoder().encode("x");
  for (const target of [key, linked, config, path.join(home, "work", "settings")]) {
    await assert.rejects(granted.stat(target), refused);
    await assert.rejects(granted.access(target), refused);
    await assert.rejects(granted.readFile(target), refused);
    await assert.rejects(granted.hashFile(target), refused);
    await assert.rejects(granted.setModified(target, 0), refused);
    await assert.rejects(granted.writeFile(target, bytes), refused);
    await assert.rejects(granted.writeFileAt(target, bytes, { truncate: true }), refused);
  }
  await assert.rejects(granted.readdir(config), refused);
  await assert.rejects(granted.readdir(path.join(home, "work", "settings")), refused);
  await assert.rejects(granted.glob("*", config), refused);
  // New names, new folders, partial copies and a rename into it.
  await assert.rejects(granted.writeFile(path.join(home, "work", "settings", "peers.json"), bytes), refused);
  await assert.rejects(granted.mkdir(path.join(config, "a", "b")), refused);
  await assert.rejects(granted.mkdir(path.join(home, "work", "settings", "a")), refused);
  await assert.rejects(granted.mkdir(path.join(home, "work", "new", "..", "..", ".cns", "x")), refused, "a .. after a folder not there yet is followed as mkdir -p would");
  await assert.rejects(granted.writeFileAt(path.join(config, partName("identity.json")), bytes, { truncate: true, part: true }), refused);
  await writeFile(path.join(home, "work", partName("notes.txt")), "copy");
  await assert.rejects(granted.renameFile(path.join(config, partName("identity.json")), key), refused);
  await assert.rejects(granted.moveFile(home, "work/notes.txt", ".cns/notes.txt"), refused);
  await assert.rejects(granted.moveFile(home, ".cns/identity.json", "work/identity.json"), refused);
  await assert.rejects(granted.moveFile(path.dirname(home), path.basename(home), "elsewhere"), /holds this device's cns configuration folder, which the files grant does not move/);
  // A link left dangling into the folder is not a way to make a file there.
  await symlink(path.join(config, "planted.json"), path.join(home, "work", "dangling"));
  await assert.rejects(granted.writeFile(path.join(home, "work", "dangling"), bytes), refused);
  await assert.rejects(granted.writeFileAt(path.join(home, "work", "dangling"), bytes, { truncate: true }), refused);
  assert.deepEqual((await readdir(config)).sort(), ["identity.json"], "nothing was added to the folder");
  assert.equal(await readFile(key, "utf8"), "fake key", "nor changed in it");
  assert.equal((await stat(key)).mtimeMs > 0, true);
  // Each refusal is in the audit log as a permission error, stat and listing included.
  const actions = new Set(entries.filter((entry) => refused.test(entry.error ?? "")).map((entry) => entry.action));
  assert.deepEqual([...actions].sort(), ["file.hash", "file.list", "file.mkdir", "file.move", "file.read", "file.rename", "file.stat", "file.write"]);
  assert.ok(entries.every((entry) => entry.peer === "laptop" && entry.fingerprint === "k7qm"));
});

test("everything outside the configuration folder works as before, and a search walks past it without looking in", { skip: !posix }, async (t) => {
  const { home, granted } = await device(t);
  const notes = path.join(home, "work", "notes.txt");
  assert.equal((await granted.stat(notes)).kind, "file");
  await granted.access(notes, { write: true });
  assert.equal(Buffer.from((await granted.readFile(notes)).data).toString(), "notes");
  assert.equal((await granted.hashFile(notes)).bytes, 5);
  await granted.writeFile(path.join(home, "work", "new.txt"), new TextEncoder().encode("new"));
  await granted.mkdir(path.join(home, "work", "a", "b"));
  await granted.setModified(notes, 0);
  assert.deepEqual((await granted.readdir(home)).map((entry) => entry.name).sort(), [".cns", "work"], "the folder's name shows where it is; what it holds does not");
  await granted.writeFileAt(path.join(home, "work", partName("copy.txt")), new TextEncoder().encode("copy"), { truncate: true, part: true });
  await granted.renameFile(path.join(home, "work", partName("copy.txt")), path.join(home, "work", "copy.txt"), { size: 4 });
  await granted.moveFile(home, "work/copy.txt", "copy.txt");
  const found = await granted.glob("**", home, { directories: true });
  assert.ok(found.includes(path.join(home, "copy.txt")));
  assert.ok(found.includes(`${path.join(home, ".cns")}${path.sep}`), "the folder is named");
  assert.ok(!found.some((file) => file.startsWith(`${path.join(home, ".cns")}${path.sep}identity`)), "and not entered");
  assert.ok(found.includes(path.join(home, "work", "settings")), "the link is named, not followed");
});

test("a skill that is a link into the configuration folder, or around it, is not read or listed", { skip: !posix }, async (t) => {
  const { home, config } = await device(t);
  // GrantedShell's skills are in the real home's ~/.agents/skills, which a test does not touch: the check is asked here with its root.
  const skills = path.join(home, ".agents", "skills");
  await mkdir(path.join(skills, "real"), { recursive: true });
  await writeFile(path.join(skills, "real", "SKILL.md"), "---\ndescription: real\n---\n");
  await symlink(config, path.join(skills, "keys"));
  await symlink(home, path.join(skills, "everything"));
  await confinedSkill("real", undefined, skills);
  await confinedSkill("real", "SKILL.md", skills);
  await assert.rejects(confinedSkill("keys", "identity.json", skills), refused);
  await assert.rejects(confinedSkill("keys", undefined, skills), refused);
  await assert.rejects(confinedSkill("everything", undefined, skills), /Permission denied: everything holds this device's cns configuration folder, which the files grant does not list\./);
  await assert.rejects(confinedSkill("everything", ".cns/identity.json", skills), refused);
  // A skill that is not there, or a name that is not one, is left for the call to say so.
  await confinedSkill("missing", undefined, skills);
  await confinedSkill("../escape", undefined, skills);
});

test("a path is resolved as the system resolves it: links followed, .. after a link taken from its target, a name not there by its folder", { skip: !posix }, async (t) => {
  const { home, config } = await device(t);
  await mkdir(path.join(home, "deep", "inner"), { recursive: true });
  await symlink(path.join(config), path.join(home, "deep", "inner", "up"));
  // .. after the link leaves the folder's parent as the system goes: home, not deep/inner.
  assert.deepEqual(await reach(`${path.join(home, "deep", "inner", "up")}/../work`), { entry: path.join(home, "work"), target: path.join(home, "work") });
  assert.deepEqual(await reach(path.join(home, "work", "settings")), { entry: path.join(home, "work", "settings"), target: config });
  assert.deepEqual(await reach(path.join(home, "work", "settings", "new")), { entry: path.join(config, "new"), target: path.join(config, "new") });
  assert.deepEqual(await reach(path.join(home, "no", "such", "x"), { create: true }), { entry: path.join(home, "no", "such", "x"), target: path.join(home, "no", "such", "x") });
  await assert.rejects(reach(path.join(home, "no", "such", "x")), /ENOENT/);
  if (process.platform === "darwin") {
    // The case on disk, on a Mac's usual file system: ~/.CNS is ~/.cns.
    assert.equal((await reach(path.join(home, ".CNS", "identity.json"))).target, path.join(config, "identity.json"));
    const { granted } = await device(t);
    await assert.rejects(granted.readFile(path.join(process.env.HOME!, ".CNS", "identity.json")), refused);
  }
  await assert.rejects(lstat(path.join(home, "no")), /ENOENT/, "resolving makes nothing");
});

test("granted file operations take turns between their check and their act", async () => {
  const order: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const first = exclusively(async () => { order.push("first checks"); await held; order.push("first acts"); });
  const second = exclusively(async () => { order.push("second checks"); });
  const failing = exclusively(async () => { throw new Error("refused"); });
  const third = exclusively(async () => { order.push("third checks"); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["first checks"]);
  release();
  await Promise.all([first, second, third, failing.catch(() => {})]);
  assert.deepEqual(order, ["first checks", "first acts", "second checks", "third checks"], "a failure does not stop the ones after it");
});
