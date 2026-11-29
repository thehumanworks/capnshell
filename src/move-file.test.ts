import assert from "node:assert/strict";
import { chmod, chown, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { partOfPath } from "./files.js";
import { ShellApi } from "./shell.js";

const windows = process.platform === "win32";

/** A folder for one test, and a shell that moves within it. */
async function folder(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-move-")));
  const api = new ShellApi();
  t.after(async () => { api[Symbol.dispose](); await rm(dir, { recursive: true, force: true }); });
  return { dir, api, at: (...parts: string[]) => path.join(dir, ...parts) };
}

test("moveFile renames a file or an empty folder within its root, and replaces only a file, only with overwrite", async (t) => {
  const { dir, api, at } = await folder(t);
  await writeFile(at("a.txt"), "a");
  await mkdir(at("sub"));
  await api.moveFile(dir, "a.txt", "b.txt");
  await api.moveFile(dir, "b.txt", "sub/b.txt");
  assert.equal(await readFile(at("sub", "b.txt"), "utf8"), "a");
  assert.deepEqual((await readdir(dir)).sort(), ["sub"]);
  // A name taken: refused without overwrite, a regular file replaced with it, a folder never.
  await writeFile(at("c.txt"), "c");
  await assert.rejects(api.moveFile(dir, "c.txt", "sub/b.txt"), { code: "EEXIST", message: `EEXIST: ${at("sub", "b.txt")} exists already.` });
  assert.equal(await readFile(at("sub", "b.txt"), "utf8"), "a");
  await api.moveFile(dir, "c.txt", "sub/b.txt", { overwrite: true });
  assert.equal(await readFile(at("sub", "b.txt"), "utf8"), "c");
  await writeFile(at("d.txt"), "d");
  await assert.rejects(api.moveFile(dir, "d.txt", "sub", { overwrite: true }), { code: "EISDIR" });
  // An empty folder moves; one that holds anything does not, nor onto a file.
  await mkdir(at("empty"));
  await api.moveFile(dir, "empty", "sub/moved");
  assert.ok((await stat(at("sub", "moved"))).isDirectory());
  await assert.rejects(api.moveFile(dir, "sub", "other"), { code: "ENOTEMPTY", message: `ENOTEMPTY: ${at("sub")} is a folder that holds files or folders: a move takes a file or an empty folder.` });
  await mkdir(at("empty"));
  await assert.rejects(api.moveFile(dir, "empty", "d.txt", { overwrite: true }), { code: "EISDIR" });
  // What is missing, and a folder that is not one.
  await assert.rejects(api.moveFile(dir, "gone.txt", "x.txt"), { code: "ENOENT" });
  await assert.rejects(api.moveFile(dir, "d.txt", "nowhere/d.txt"), { code: "ENOENT" });
  await assert.rejects(api.moveFile(dir, "d.txt/x", "x"), { code: "ENOTDIR" });
  // Another case of the same name renames it, also where the file system takes the two for one,
  // when it numbers its files (Windows' FAT may not, and the name is then taken).
  if ((await stat(at("d.txt"))).ino !== 0) {
    await api.moveFile(dir, "d.txt", "D.txt");
    assert.ok((await readdir(dir)).includes("D.txt"));
  } else await rename(at("d.txt"), at("D.txt"));
  assert.equal(await readFile(at("D.txt"), "utf8"), "d");
  // Only names below the root, joined by /.
  for (const bad of ["..", "../x", "sub/../D.txt", "", "/D.txt", "sub//b.txt", "./D.txt", "sub/"]) {
    await assert.rejects(api.moveFile(dir, bad, "x"), bad === "" ? /too_small|>=1/ : { code: "EINVAL" }, bad);
    await assert.rejects(api.moveFile(dir, "D.txt", bad), bad === "" ? /too_small|>=1/ : { code: "EINVAL" }, bad);
  }
  await assert.rejects(api.moveFile("relative", "D.txt", "x"), /absolute/);
  await assert.rejects(api.moveFile(at("D.txt"), "x", "y"), { code: "ENOTDIR" });
  await assert.rejects(api.moveFile(dir, "D.txt", "x", { overwrite: true, follow: true } as never), /Unrecognized key/);
  assert.equal(await readFile(at("D.txt"), "utf8"), "d");
});

test("moveFile neither goes through nor takes a link, and follows the root alone", { skip: windows }, async (t) => {
  const { dir, api, at } = await folder(t);
  await mkdir(at("inside"));
  await mkdir(at("outside"));
  await writeFile(at("outside", "secret"), "secret");
  await writeFile(at("inside", "a.txt"), "a");
  await symlink(at("outside"), at("inside", "out"));
  const root = at("inside");
  await assert.rejects(api.moveFile(root, "out/secret", "secret"), { code: "ELOOP", message: `ELOOP: ${at("inside", "out")} is a link, which a move does not go through.` });
  await assert.rejects(api.moveFile(root, "a.txt", "out/a.txt"), { code: "ELOOP" });
  await assert.rejects(api.moveFile(root, "out", "elsewhere"), { code: "EPERM", message: `EPERM: ${at("inside", "out")} is a link, which a move does not take.` });
  await symlink(at("outside", "secret"), at("inside", "victim"));
  await assert.rejects(api.moveFile(root, "a.txt", "victim", { overwrite: true }), { code: "EISDIR" });
  assert.deepEqual((await readdir(at("outside"))).sort(), ["secret"]);
  assert.equal(await readFile(at("outside", "secret"), "utf8"), "secret");
  // A second name of the same file is not replaced by the first, which would leave both.
  await link(at("inside", "a.txt"), at("inside", "hard"));
  await assert.rejects(api.moveFile(root, "a.txt", "hard", { overwrite: true }), { code: "EEXIST", message: `EEXIST: ${at("inside", "hard")} is another name of the file ${at("inside", "a.txt")}.` });
  // The root itself may be a link, as cns mount's folder may.
  await symlink(root, at("root-link"));
  await api.moveFile(at("root-link"), "a.txt", "b.txt");
  assert.equal(await readFile(at("inside", "b.txt"), "utf8"), "a");
});

test("moveFile moves and replaces only files and folders this user may write: not a read-only one, nor another user's", { skip: windows }, async (t) => {
  const { dir, api, at } = await folder(t);
  await writeFile(at("read-only"), "kept");
  await chmod(at("read-only"), 0o444);
  await writeFile(at("mine"), "mine");
  await mkdir(at("read-only folder"));
  await chmod(at("read-only folder"), 0o555);
  const targets = [at("read-only")];
  const folders = [at("read-only folder")];
  // Root may write any file, so as root this runs as nobody, whose the folder and its files are, and root's file is not.
  const root = process.geteuid?.() === 0;
  if (root) {
    await writeFile(at("root's"), "kept");
    await chmod(at("root's"), 0o644);
    targets.push(at("root's"));
    // Root's empty folder, which anyone may write, in nobody's: nobody may rename it, but it is not nobody's.
    await mkdir(at("root's folder"));
    await chmod(at("root's folder"), 0o777);
    folders.push(at("root's folder"));
    for (const file of [dir, at("read-only"), at("mine"), at("read-only folder")]) await chown(file, 65534, 65534);
    process.setegid!(65534);
    process.seteuid!(65534);
  }
  try {
    for (const target of targets) {
      const name = path.basename(target);
      await assert.rejects(api.moveFile(dir, name, "moved"), { code: "EACCES" });
      await assert.rejects(api.moveFile(dir, "mine", name, { overwrite: true }), { code: "EACCES" });
      assert.equal(await readFile(target, "utf8"), "kept");
    }
    for (const empty of folders) {
      await assert.rejects(api.moveFile(dir, path.basename(empty), "moved"), { code: "EACCES" }, empty);
      assert.ok((await stat(empty)).isDirectory());
    }
    assert.equal(await readFile(at("mine"), "utf8"), "mine");
  } finally {
    if (root) {
      process.seteuid!(0);
      process.setegid!(0);
    }
  }
});

test("moveFile never crosses disks", { skip: process.platform !== "linux" }, async (t) => {
  const { dir, api, at } = await folder(t);
  const shm = await lstat("/dev/shm").catch(() => undefined);
  if (!shm?.isDirectory() || shm.dev === (await stat(dir)).dev || !dir.startsWith("/tmp/") || !(await lstat("/tmp")).isDirectory()) return t.skip("no second file system below / here");
  await writeFile(at("a.txt"), "a");
  const from = path.relative("/", at("a.txt"));
  await assert.rejects(api.moveFile("/", from, `dev/shm/${path.basename(dir)}-a.txt`), { code: "EXDEV" });
  assert.equal(await readFile(at("a.txt"), "utf8"), "a");
});

test("partOfPath takes names alone, and on Windows only those it can hold", () => {
  for (const name of ["a.txt", ".hidden", "...", "with space", "ünïcode", "a\\b", "con.txt", "x:y"]) assert.equal(partOfPath(name, "linux"), true, name);
  for (const name of ["", ".", "..", "a/b", "nul\0"]) assert.equal(partOfPath(name, "linux"), false, JSON.stringify(name));
  for (const name of ["a\\b", "x:y", "x*", "q?", "\"q\"", "<a>", "a|b", "tab\t", "dot.", "space ", "CON", "con.txt", "Lpt1.log", "COM9", "COM0", "com\u00b9", "LPT\u00b3.txt", "CONIN$", "conout$.log", "CLOCK$"]) assert.equal(partOfPath(name, "win32"), false, name);
  for (const name of ["a.txt", "console", "com10", ".hidden", "ünïcode", "conin", "clock", "com\u00b4"]) assert.equal(partOfPath(name, "win32"), true, name);
});
