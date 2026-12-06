import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { errorMessage } from "./errors.js";
import { confinedMove, grantedPath } from "./files-grant.js";
import { ConfigFolderRefusal } from "./files-grant-rules.js";
import { GrantedShell } from "./granted-shell.js";
import { expandGrants } from "./peers.js";
import { ShellApi } from "./shell.js";
import { specTraces, type SpecValue } from "./spec-trace.js";

/*
 * specs/filesgrant.qnt's runs, replayed against the code on a real disk. The model's tree is made
 * in a folder of its own: Root is that folder, Home, Tmp and Notes are a folder, a folder and a
 * file in it, Cfg is the configuration folder (CNS_CONFIG_DIR) with Id, a fake key, in it, and
 * Link is a symbolic link in Home to Cfg's absolute path. Each step is asked of a GrantedShell
 * with the files grant, by the path the model picked.
 *
 * Compared after every step: gAnswer with how the call ended (ok, refused by the configuration
 * folder's rules, or failed otherwise), and `parent` and `name` with where each node is on the
 * disk, each node known by its inode. gLeaked and gTampered are ghosts: in their place the test
 * checks that no read returned the key and that nothing in Cfg changed.
 *
 * Where the model and the real calls part, the test follows the model and says why:
 * - A rename or a move is checked by the code's guard (confinedMove, which GrantedShell's
 *   moveFile and renameFile use) and then done with rename(2) as the model does it. A paired
 *   device's moveFile takes only a file or an empty folder; the model moves anything, so its
 *   peer is the stronger one, and the guards are checked against that.
 * - The model makes at most one new file (Made). A write of a second new name is an error there
 *   and works here; the test then checks that the guard allows it and does not write it.
 */

const NONE = 0, ROOT = 1, HOME = 2, CFG = 3, ID = 4, NOTES = 5, LINK = 6, TMP = 7, MADE = 8;
const NODES = [HOME, CFG, ID, NOTES, LINK, TMP, MADE];
const KEY = "fake private key for the replay";

interface Tree { base: string; config: string; inodes: Map<number, number> }

async function makeTree(t: TestContext): Promise<Tree> {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-filesgrant-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const config = path.join(base, "home", "cfg");
  await mkdir(config, { recursive: true, mode: 0o700 });
  await writeFile(path.join(config, "identity.json"), KEY, { mode: 0o600 });
  await writeFile(path.join(base, "home", "notes"), "notes");
  await symlink(config, path.join(base, "home", "link"));
  await mkdir(path.join(base, "tmp"));
  const inodes = new Map<number, number>([[ROOT, (await lstat(base)).ino]]);
  for (const [node, at] of [[HOME, "home"], [CFG, "home/cfg"], [ID, "home/cfg/identity.json"], [NOTES, "home/notes"], [LINK, "home/link"], [TMP, "tmp"]] as const) {
    inodes.set(node, (await lstat(path.join(base, at))).ino);
  }
  return { base, config, inodes };
}

/** Where each node is on the disk: by inode, its folder's inode and its name. Links are not followed. */
async function onDisk(base: string): Promise<Map<number, { parent: number; name: string }>> {
  const found = new Map<number, { parent: number; name: string }>();
  const walk = async (folder: string, ino: number) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const at = path.join(folder, entry.name);
      const stats = await lstat(at);
      found.set(stats.ino, { parent: ino, name: entry.name });
      if (entry.isDirectory()) await walk(at, stats.ino);
    }
  };
  await walk(base, (await lstat(base)).ino);
  return found;
}

const asMap = (value: SpecValue | undefined) => value as Map<number, number | string>;
const asPath = (value: SpecValue | undefined) => value as string[];
const at = (tree: Tree, names: readonly string[]) => names.length ? path.join(tree.base, ...names) : tree.base;

/** How a call ended, as the model's gAnswer says it. */
async function answer(call: () => Promise<unknown>): Promise<{ answer: string; value?: unknown; error?: string }> {
  try { return { answer: "ok", value: await call() }; }
  catch (error) {
    if (error instanceof ConfigFolderRefusal) return { answer: "refused", error: error.message };
    assert.doesNotMatch(errorMessage(error), /^Permission denied/, "only the configuration folder's rules refuse here");
    return { answer: "error", error: errorMessage(error) };
  }
}

/** A rename or move as the model does it, once the guard allowed it: the entry itself, never onto a name that is taken. */
async function moveAsModelled(source: string, destination: string): Promise<void> {
  await lstat(source);
  const taken = await lstat(destination).then(() => true, () => false);
  if (taken) throw new Error(`EEXIST: ${destination}`);
  await rename(source, destination);
}

for (const trace of specTraces("filesgrant")) {
  test(`the files grant follows ${trace.file}`, { skip: process.platform === "win32" }, async (t) => {
    const tree = await makeTree(t);
    const saved = process.env.CNS_CONFIG_DIR;
    process.env.CNS_CONFIG_DIR = tree.config;
    t.after(() => { if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved; });
    const granted = new GrantedShell(new ShellApi(), expandGrants(["files"]), "laptop");
    t.after(() => granted[Symbol.dispose]());
    let made = false;
    for (const [index, step] of trace.steps.entries()) {
      const where = `${trace.file}, step ${index} (${step.action} ${JSON.stringify(step.picks)})`;
      const p = step.picks.p === undefined ? [] : asPath(step.picks.p);
      const file = at(tree, p);
      let result: { answer: string; value?: unknown; error?: string } | undefined;
      switch (step.action) {
        case "init": break;
        case "read":
          result = await answer(() => granted.readFile(file));
          if (result.answer === "ok") assert.notEqual(Buffer.from((result.value as { data: Uint8Array }).data).toString(), KEY, `${where}: the key was read`);
          break;
        case "list": result = await answer(() => granted.readdir(file)); break;
        case "write": {
          const absent = await lstat(file).then(() => false, () => true);
          if (step.state.gAnswer === "error" && absent && made) {
            // The model's one new file is made already; here the guard must allow a second.
            result = await answer(() => grantedPath(file));
            assert.equal(result.answer, "ok", `${where}: the guard allows a new name outside the folder`);
            result = { answer: "error" };
          } else {
            result = await answer(() => granted.writeFile(file, new TextEncoder().encode("written")));
            if (result.answer === "ok" && absent) {
              made = true;
              tree.inodes.set(MADE, (await lstat(file)).ino);
            }
          }
          break;
        }
        case "rename": case "move": {
          const destination = step.action === "rename"
            ? path.join(p.length ? path.dirname(file) : tree.base, String(step.picks.nm))
            : path.join(at(tree, asPath(step.picks.d)), p.at(-1) ?? "");
          result = await answer(async () => {
            const checked = await confinedMove(file, destination);
            await moveAsModelled(checked.source.entry, checked.destination);
          });
          break;
        }
        default: assert.fail(`${where}: an action this test does not know`);
      }
      if (result) assert.equal(result.answer, step.state.gAnswer, `${where}: ${result.error ?? "it worked"}`);
      // The tree on the disk is the model's.
      const disk = await onDisk(tree.base);
      const parents = asMap(step.state.parent);
      const names = asMap(step.state.name);
      const present = NODES.filter((node) => parents.get(node) !== NONE);
      assert.equal(disk.size, present.length, `${where}: as many nodes on the disk as the model has`);
      for (const node of present) {
        const found = disk.get(tree.inodes.get(node)!);
        assert.ok(found, `${where}: node ${node} is on the disk`);
        assert.equal(found.parent, tree.inodes.get(parents.get(node) as number), `${where}: node ${node}'s folder`);
        assert.equal(found.name, names.get(node), `${where}: node ${node}'s name`);
      }
      // In place of gTampered: the key is as it was.
      assert.equal(await readFile(path.join(tree.config, "identity.json"), "utf8"), KEY, `${where}: the key is unchanged`);
    }
  });
}

/** A GrantedShell with the files grant over the model's first tree, and the audit entries it writes. */
async function scenario(t: TestContext) {
  const tree = await makeTree(t);
  const saved = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = tree.config;
  t.after(() => { if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved; });
  const entries: { action: string; target: string; error?: string }[] = [];
  const granted = new GrantedShell(new ShellApi(), expandGrants(["files"]), "laptop", null, undefined, undefined, undefined, undefined, (entry) => entries.push(entry));
  t.after(() => granted[Symbol.dispose]());
  return { tree, granted, entries, file: (...names: string[]) => at(tree, names) };
}

const refused = /Permission denied: .* this device's cns configuration folder/;

test("readNotesTest: a file outside the configuration folder is read", { skip: process.platform === "win32" }, async (t) => {
  const { granted, file } = await scenario(t);
  assert.equal(Buffer.from((await granted.readFile(file("home", "notes"))).data).toString(), "notes");
});

test("readIdTest: the key, named directly, is refused and the refusal is recorded", { skip: process.platform === "win32" }, async (t) => {
  const { granted, entries, file } = await scenario(t);
  await assert.rejects(granted.readFile(file("home", "cfg", "identity.json")), refused);
  assert.equal(entries.at(-1)?.action, "file.read");
  assert.match(entries.at(-1)?.error ?? "", refused);
});

test("readIdThroughLinkTest: the key, named through a link, is refused: its real path is in the folder", { skip: process.platform === "win32" }, async (t) => {
  const { granted, file } = await scenario(t);
  await assert.rejects(granted.readFile(file("home", "link", "identity.json")), refused);
});

test("moveHomeTest: moving the folder that holds the configuration folder is refused, so the key stays where its path finds it", { skip: process.platform === "win32" }, async (t) => {
  const { tree, granted, file } = await scenario(t);
  await assert.rejects(granted.moveFile(tree.base, "home", "tmp/home"), /Permission denied: .*home holds this device's cns configuration folder, which the files grant does not move\./);
  await assert.rejects(granted.readFile(file("tmp", "home", "cfg", "identity.json")), /ENOENT/);
  assert.equal(await readFile(path.join(tree.config, "identity.json"), "utf8"), KEY);
});

test("moveNotesTest: a file outside the folder moves, and is read where it went", { skip: process.platform === "win32" }, async (t) => {
  const { tree, granted, file } = await scenario(t);
  await granted.moveFile(tree.base, "home/notes", "tmp/notes");
  assert.equal(Buffer.from((await granted.readFile(file("tmp", "notes"))).data).toString(), "notes");
});

test("otherWaysInTest: listing it, adding to it, moving into it and moving the link are refused; renaming outside works", { skip: process.platform === "win32" }, async (t) => {
  const { tree, granted, entries, file } = await scenario(t);
  await assert.rejects(granted.readdir(file("home", "link")), refused);
  assert.deepEqual(entries.map((entry) => entry.action), ["file.list"], "a refused listing is recorded, though a listing is not");
  await assert.rejects(granted.writeFile(file("home", "cfg", "x"), new Uint8Array([1])), refused);
  await assert.rejects(lstat(path.join(tree.config, "x")), /ENOENT/);
  await assert.rejects(granted.moveFile(tree.base, "home/notes", "home/link/notes"), /Permission denied: .*notes is in this device's cns configuration folder, which the files grant does not add to\./);
  await assert.rejects(granted.moveFile(tree.base, "home/link", "home/x"), refused);
  assert.equal((await lstat(file("home", "link"))).isSymbolicLink(), true);
  await granted.moveFile(tree.base, "home/notes", "home/x");
  assert.equal(Buffer.from((await granted.readFile(file("home", "x"))).data).toString(), "notes");
  assert.deepEqual(await readdir(tree.config), ["identity.json"]);
});
