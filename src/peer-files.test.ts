import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, chmodSync, symlinkSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateIdentity } from "./identity.js";
import { peerNames, queueFiles, removePeerFile, renameRetrying } from "./peer-files.js";
import { getPeer, listPeers, savePairedPeer } from "./peers.js";

let dir: string;
const previous = process.env.CNS_CONFIG_DIR;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "cns-peer-files-")); process.env.CNS_CONFIG_DIR = dir; });
afterEach(() => { if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous; rmSync(dir, { recursive: true, force: true }); });

const save = (name: string) => savePairedPeer(name, { publicKey: generateIdentity().publicKey, addresses: ["ws://127.0.0.1:47381"], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: [] } });

test.skipIf(process.platform === "win32")("a paired device is one private file under its name, and removing it forgets it", () => {
  save("studio");
  expect(peerNames()).toEqual(["studio"]);
  expect(getPeer("studio")?.name).toBe("studio");
  removePeerFile("studio");
  expect(getPeer("studio")).toBeUndefined();
  expect(listPeers()).toEqual([]);
});

test.skipIf(process.platform === "win32")("a rewrite syncs the new file, then its directory, so that a crash leaves the new contents", () => {
  queueFiles.create("0123abcd", "old\n");
  const synced: string[] = [];
  const sync = fs.fsyncSync;
  const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => { synced.push(fs.fstatSync(fd).isDirectory() ? "directory" : "file"); sync(fd); });
  try { queueFiles.rewrite("0123abcd", "new\n"); } finally { spy.mockRestore(); }
  expect(synced).toEqual(["file", "directory"]);
  expect(queueFiles.read("0123abcd")).toBe("new\n");

  // The rename has taken effect by then: a directory that cannot be synced does not make it fail.
  const failing = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" });
    sync(fd);
  });
  try { queueFiles.rewrite("0123abcd", "newer\n"); } finally { failing.mockRestore(); }
  expect(queueFiles.read("0123abcd")).toBe("newer\n");
  // The file's own sync stays strict: a save that may not last is reported, and the old contents stay.
  const strict = spyOn(fs, "fsyncSync").mockImplementation(() => { throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" }); });
  try { expect(() => queueFiles.rewrite("0123abcd", "lost\n")).toThrow("EIO"); } finally { strict.mockRestore(); }
  expect(queueFiles.read("0123abcd")).toBe("newer\n");
});

test.skipIf(process.platform === "win32")("names are validated, and a saved name is never replaced", () => {
  save("studio");
  expect(() => save("studio")).toThrow();
  expect(() => save("../other")).toThrow("peer name");
  expect(() => removePeerFile("../other")).toThrow("peer name");
});

test.skipIf(process.platform === "win32")("rejects peer files readable by other users", () => {
  save("studio");
  chmodSync(path.join(dir, "peers", "studio"), 0o644);
  expect(() => getPeer("studio")).toThrow("private file");
});

test.skipIf(process.platform === "win32")("rejects unsafe directories and symlinked peer files", () => {
  save("studio");
  chmodSync(path.join(dir, "peers"), 0o777);
  expect(() => getPeer("studio")).toThrow("directory must be private");
  chmodSync(path.join(dir, "peers"), 0o700);
  symlinkSync(path.join(dir, "peers", "studio"), path.join(dir, "peers", "link"));
  expect(() => getPeer("link")).toThrow();
});

test.skipIf(process.platform === "win32")("rejects a shared-writable non-sticky ancestor", () => {
  const parent = path.join(dir, "shared");
  mkdirSync(parent, { mode: 0o777 });
  chmodSync(parent, 0o777);
  process.env.CNS_CONFIG_DIR = path.join(parent, "config");
  mkdirSync(process.env.CNS_CONFIG_DIR, { mode: 0o700 });
  expect(() => save("studio")).toThrow("shared-writable ancestor");
});

test.skipIf(process.platform === "win32")("custom configuration directory must already exist", () => {
  process.env.CNS_CONFIG_DIR = path.join(dir, "missing");
  expect(() => save("studio")).toThrow();
});

test.skipIf(process.platform === "win32")("rejects a symlink as the custom configuration directory", () => {
  const target = path.join(dir, "target");
  mkdirSync(target, { mode: 0o700 });
  const link = path.join(dir, "config-link");
  symlinkSync(target, link);
  process.env.CNS_CONFIG_DIR = link;
  expect(() => save("studio")).toThrow("directory must be private");
});

test.skipIf(process.platform !== "win32")("on Windows, a paired device is saved in a private directory and loads back", () => {
  save("studio");
  expect(peerNames()).toEqual(["studio"]);
  expect(getPeer("studio")?.name).toBe("studio");
  removePeerFile("studio");
  expect(getPeer("studio")).toBeUndefined();
});

test("a rename refused as busy or denied is tried again over about a second and a half on Windows and WSL, and nothing else is", () => {
  const busy = (code: string) => Object.assign(new Error(code), { code });
  let tries = 0;
  // Busy twice, then renamed.
  renameRetrying("a", "b", { windows: true, move: () => { if (++tries < 3) throw busy(["EBUSY", "EPERM"][tries - 1]!); } });
  expect(tries).toBe(3);
  // Always busy: given up after about a second and a half.
  tries = 0;
  const started = Date.now();
  expect(() => renameRetrying("a", "b", { windows: true, move: () => { tries++; throw busy("EACCES"); } })).toThrow("EACCES");
  expect(tries).toBe(6);
  expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
  // Elsewhere, or for another error, at once.
  for (const [windows, code] of [[false, "EBUSY"], [true, "ENOENT"]] as const) {
    tries = 0;
    expect(() => renameRetrying("a", "b", { windows, move: () => { tries++; throw busy(code); } })).toThrow(code);
    expect(tries).toBe(1);
  }
});
