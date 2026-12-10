import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { devicesStore, finderAgent, localShell, mountStore, moveCommand, removeCommand, runLine, type DeviceFolder, type MountFiles, type MountView } from "./mount.js";
import { FEATURES, ShellApi } from "./shell.js";
import { CNS_VERSION } from "./version.js";
import { davHandler, DavError } from "./webdav.js";

const FINDER = { "User-Agent": "WebDAVFS/3.0.0 (03008000) Darwin/23.6.0 (arm64)" };

/**
 * A drive over a folder here, as the device's files calls reach it: this ShellApi stands for the
 * device, which says it runs on `platform`. `calls` records each call that writes, in order.
 */
async function drive(t: TestContext, platform: string = process.platform, listed: Array<{ name: string; kind: string }> = []) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-drive-")));
  const api = new ShellApi();
  t.after(async () => { api[Symbol.dispose](); await rm(dir, { recursive: true, force: true }); });
  const said: string[] = [];
  const calls: string[] = [];
  const files = new Proxy(api, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (name === "writeFileAt" || name === "renameFile") calls.push(`${String(name)} ${path.basename(String(args[0]))}`);
        if (name === "readdir" && args[0] === dir) return (value as (...args: unknown[]) => Promise<unknown[]>).apply(target, args).then((found) => [...found, ...listed]);
        return (value as (...args: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as unknown as MountFiles;
  const stores = mountStore({ device: "studio", root: dir, platform, use: async (call) => await call(files, { features: FEATURES, version: CNS_VERSION }), say: (line) => said.push(line) });
  const handle = davHandler({ store: (request) => stores(finderAgent(request.headers.get("User-Agent"))), password: "pw", port: 4918, say: (line) => said.push(line) });
  const ask = (method: string, uri: string, headers: Record<string, string> = {}, body?: string | ReadableStream<Uint8Array>) =>
    handle(new Request(`http://127.0.0.1:4918${uri}`, { method, body, headers: { Host: "127.0.0.1:4918", Authorization: `Basic ${btoa("cns:pw")}`, ...headers } }));
  return { dir, ask, said, calls, at: (...parts: string[]) => path.join(dir, ...parts) };
}

/**
 * The two strings of `[System.IO.Directory]::Move('FROM', 'TO')` as PowerShell reads them: inside
 * single quotes, any single quote, typographic ones too, ends the string unless it is doubled.
 */
function dotnetMove(command: string): string[] | undefined {
  const quoted = (pair: number) => `'((?:[^'\\u2018-\\u201b]|(['\\u2018-\\u201b])\\${pair})*)'`;
  const match = new RegExp(`^\\[System\\.IO\\.Directory\\]::Move\\(${quoted(2)}, ${quoted(4)}\\)$`).exec(command);
  return match ? [match[1]!, match[3]!].map((each) => each.replace(/(['\u2018-\u201b])\1/g, "$1")) : undefined;
}

/** Read a body to its end: rejects when the drive cut it off. */
async function drain(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> }): Promise<number> {
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return size;
    size += value!.byteLength;
  }
}

test("the lines printed for a move or a delete the drive refuses do just that, pasted into a shell here", { skip: process.platform === "win32" }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-hint-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  // A cns that records the words it is given, and the rm and mv the device's shell would run, which record theirs.
  for (const name of ["cns", "rm", "mv"]) {
    await writeFile(path.join(bin, name), `#!/bin/sh\nfor word in "$@"; do printf '%s\\0' "$word"; done > '${dir}/${name}.words'\n`);
    await chmod(path.join(bin, name), 0o755);
  }
  const env = { PATH: `${bin}:${process.env.PATH ?? ""}` };
  const words = async (name: string) => (await readFile(path.join(dir, `${name}.words`), "utf8")).split("\0").slice(0, -1);
  /** What the device's shell runs when `line` is pasted here: cns run joins the words after -- with spaces. */
  const sent = async (line: string) => {
    assert.equal(spawnSync("sh", ["-c", line], { cwd: dir, env }).status, 0, line);
    const given = await words("cns");
    assert.deepEqual(given.slice(0, 3), ["run", "studio", "--"], line);
    return given.slice(3).join(" ");
  };
  const names = ["/home/me/proj/My Folder", "/home/me/it's", "/home/me/$(touch PWNED)", "/home/me/`touch PWNED`", "/home/me/a\\b \"c\"; touch PWNED", "/home/me/*", "/home/me/~x", "/home/me/plain-name.txt", "/home/me/‘curly’ ’"];
  for (const target of names) {
    const command = await sent(runLine("studio", "linux", removeCommand("linux", target, true), "Bash")!);
    assert.equal(spawnSync("sh", ["-c", command], { cwd: dir, env }).status, 0, command);
    assert.deepEqual(await words("rm"), ["-r", "--", target], command);
    const moved = await sent(runLine("studio", "darwin", moveCommand("darwin", target, `${target} 2`), "Bash")!);
    assert.equal(spawnSync("sh", ["-c", moved], { cwd: dir, env }).status, 0, moved);
    assert.deepEqual(await words("mv"), ["--", target, `${target} 2`], moved);
  }
  assert.deepEqual((await readdir(dir)).sort(), ["bin", "cns.words", "mv.words", "rm.words"]);
  assert.equal(runLine("studio", "linux", removeCommand("linux", "/home/me/plain.txt", false), "Bash"), "cns run studio -- 'rm -- /home/me/plain.txt'");

  // A Windows device reads PowerShell: its quotes are doubled, typographic ones too; a plain path is a bare argument.
  const windows = await sent(runLine("studio", "win32", removeCommand("win32", "C:\\Users\\me\\it's ‘x’ $(y)", true), "Bash")!);
  assert.equal(windows, "Remove-Item -LiteralPath 'C:\\Users\\me\\it''s ‘‘x’’ $(y)' -Recurse");
  assert.equal(await sent(runLine("studio", "win32", removeCommand("win32", "C:\\Users\\me\\proj", false), "Bash")!), "Remove-Item -LiteralPath C:\\Users\\me\\proj");
  // Directory.Move takes PowerShell strings, quoted even where a path is plain.
  for (const [from, to] of [["C:\\Users\\me\\proj\\sub", "C:\\Users\\me\\proj\\sub2"], ["C:\\Users\\me\\My Folder", "C:\\Users\\me\\it's ‘here’"]]) {
    const command = await sent(runLine("studio", "win32", moveCommand("win32", from!, to!), "Bash")!);
    assert.deepEqual(dotnetMove(command), [from, to], command);
  }
  assert.equal(await sent(runLine("studio", "win32", moveCommand("win32", "C:\\a\\sub", "C:\\a\\sub2"), "Bash")!), "[System.IO.Directory]::Move('C:\\a\\sub', 'C:\\a\\sub2')");
  // Pasted into PowerShell here: one word in its quotes; none where Windows PowerShell would pass a " on unescaped.
  assert.equal(runLine("studio", "linux", removeCommand("linux", "/home/me/it's", false), "PowerShell"), "cns run studio -- 'rm -- ''/home/me/it''\\''''s'''");
  assert.equal(runLine("studio", "linux", removeCommand("linux", "/home/me/\"q\"", false), "PowerShell"), undefined);
  assert.equal(runLine("studio", "linux", removeCommand("linux", "/home/me/\"q\"", false), "Bash"), "cns run studio -- 'rm -- '\\''/home/me/\"q\"'\\'''");
  // Nor where stderr would not show the name as it is.
  for (const name of ["/home/me/new\nline", "/home/me/\u202ereversed", "/home/me/zero\u200bwidth"]) {
    assert.equal(runLine("studio", "linux", removeCommand("linux", name, false), "Bash"), undefined, JSON.stringify(name));
  }
});

test("a line is quoted for PowerShell on Windows, but for the POSIX shell of Git Bash, MSYS2 or Cygwin there, and for fish where it runs", () => {
  assert.equal(localShell("linux", {}), "Bash");
  assert.equal(localShell("darwin", { SHELL: "/bin/zsh" }), "Bash");
  assert.equal(localShell("win32", {}), "PowerShell");
  assert.equal(localShell("win32", { SHELL: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" }), "PowerShell");
  for (const env of [{ MSYSTEM: "MINGW64" }, { MSYSTEM: "UCRT64", SHELL: "/usr/bin/bash" }, { SHELL: "/bin/bash" }, { SHELL: "C:\\cygwin64\\bin\\zsh.exe" }, { SHELL: "/usr/bin/sh" }]) {
    assert.equal(localShell("win32", env), "Bash", JSON.stringify(env));
  }
  // So Git Bash gets the line a POSIX shell keeps whole.
  assert.equal(runLine("studio", "linux", removeCommand("linux", "/home/me/My Folder", true), localShell("win32", { MSYSTEM: "MINGW64" })), "cns run studio -- 'rm -r -- '\\''/home/me/My Folder'\\'''");

  // fish quotes as bash does, but reads a backslash inside single quotes: a line that holds one is not printed for it.
  assert.equal(localShell("linux", { SHELL: "/usr/bin/fish" }), "Fish");
  assert.equal(localShell("win32", { SHELL: "C:\\msys64\\usr\\bin\\fish.exe", MSYSTEM: "MSYS" }), "Fish");
  assert.equal(runLine("studio", "linux", removeCommand("linux", "/home/me/My Folder", false), "Fish"), "cns run studio -- 'rm -- '\\''/home/me/My Folder'\\'''");
  assert.equal(runLine("studio", "linux", removeCommand("linux", "/home/me/a\\b", false), "Fish"), undefined);
  assert.equal(runLine("studio", "win32", removeCommand("win32", "C:\\Users\\me\\x", false), "Fish"), undefined);
});

test("a read is of the file as it is now, and is cut off when the file changes under it, also to its own size", async (t) => {
  const { ask, said, at } = await drive(t);
  await writeFile(at("a.txt"), "hello");
  assert.equal((await ask("PROPFIND", "/", { Depth: "1" })).status, 207);
  // Rewritten after a listing kept its stat: a read has the new length, and all of it.
  await writeFile(at("a.txt"), "hello, new world");
  assert.equal((await ask("HEAD", "/a.txt")).headers.get("Content-Length"), "16");
  const read = await ask("GET", "/a.txt");
  assert.equal(read.headers.get("Content-Length"), "16");
  assert.equal(await read.text(), "hello, new world");
  assert.equal((await ask("COPY", "/a.txt", { Destination: "http://127.0.0.1:4918/copy.txt" })).status, 201);
  assert.equal(await readFile(at("copy.txt"), "utf8"), "hello, new world");

  // Rewritten while it is read, to another size: the client sees the read fail, never a mix of two files.
  const size = 3 * 1024 * 1024 + 7;
  await writeFile(at("big.bin"), randomBytes(size));
  const reader = (await ask("GET", "/big.bin")).body!.getReader();
  assert.equal((await reader.read()).value?.byteLength, 1024 * 1024);
  await writeFile(at("big.bin"), randomBytes(2 * 1024 * 1024));
  await assert.rejects(drain(reader));
  assert.match(said.join("\n"), /a read of .*big\.bin on studio was cut off: it changed while it was read/);
  // To the same size: the last part waits for a stat, which finds another time.
  await writeFile(at("same.bin"), randomBytes(size));
  await utimes(at("same.bin"), new Date(), new Date(Date.parse("2025-01-01T00:00:00Z")));
  const same = (await ask("GET", "/same.bin")).body!.getReader();
  assert.equal((await same.read()).value?.byteLength, 1024 * 1024);
  await writeFile(at("same.bin"), randomBytes(size));
  await assert.rejects(drain(same));
  // Unchanged, it is read whole.
  assert.equal(await drain((await ask("GET", "/same.bin")).body!.getReader()), size);
});

test("two saves to names that differ in case take turns, as a folder on any device may take them for one, and partial copies stay hidden in any case", async (t) => {
  // A Windows device's paths are written as Windows writes them, which only Windows here reads.
  for (const platform of ["linux", "darwin", ...process.platform === "win32" ? ["win32"] : []]) {
    const { ask, calls, at, dir } = await drive(t, platform);
    // Whether the folder the test runs in tells cases apart, as Linux's do, and a Mac's and Windows' usually do not.
    await writeFile(at("probe"), "");
    const cased = await stat(at("PROBE")).then(() => false, () => true);
    await rm(at("probe"));
    let send!: ReadableStreamDefaultController<Uint8Array>;
    const first = ask("PUT", "/A.txt", {}, new ReadableStream<Uint8Array>({ start(controller) { send = controller; } }));
    send.enqueue(new TextEncoder().encode("first"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = ask("PUT", "/a.txt", {}, "second");
    await new Promise((resolve) => setTimeout(resolve, 50));
    send.close();
    // The second waited for the first to be put in place, and replaced it where the folder here takes the two names for one.
    assert.deepEqual([(await first).status, (await second).status], [201, cased ? 201 : 204], `${platform}, cases told apart: ${cased}`);
    const order = calls.map((call) => call.replace(/^(\w+) .*?([Aa])\.txt.*$/, "$1 $2"));
    assert.deepEqual(order, ["writeFileAt A", "renameFile A", "writeFileAt a", "renameFile a"], platform);
    if (cased) assert.deepEqual((await readdir(dir)).sort(), ["A.txt", "a.txt"]);
    await writeFile(at(".B.txt.CNS-PART"), "partial");
    const listed = await (await ask("PROPFIND", "/", { Depth: "1" })).text();
    assert.equal(listed.includes(".B.txt.CNS-PART"), false, platform);
  }
});

test("a save whose partial copy another program takes is 409, to save again, never a 404 for the name saved", async (t) => {
  const { ask, at } = await drive(t, "linux");
  let send!: ReadableStreamDefaultController<Uint8Array>;
  const saving = ask("PUT", "/c.txt", {}, new ReadableStream<Uint8Array>({ start(controller) { send = controller; } }));
  // More than one call's worth, so the partial copy is made before the save ends.
  send.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
  for (let tries = 0; !(await readdir(at())).includes(".c.txt.cns-part"); tries++) {
    assert.ok(tries < 200, "the partial copy was never made");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await rm(at(".c.txt.cns-part"));
  send.enqueue(new Uint8Array(10));
  send.close();
  const answered = await saving;
  assert.equal(answered.status, 409);
  assert.match(await answered.text(), /changed .* while c\.txt was saved there, so it was not saved: save it again/);
  assert.deepEqual(await readdir(at()), []);
});

test("Finder's ._ and .DS_Store files stay in memory; other clients' files of those names are files on the device", async (t) => {
  const { ask, at } = await drive(t, "darwin");
  await writeFile(at("._own"), "the device's own");
  assert.equal((await ask("PUT", "/._a.txt", FINDER, "Finder's")).status, 201);
  assert.equal((await ask("PUT", "/.ds_store", FINDER, "Finder's view")).status, 201);
  assert.equal((await ask("PUT", "/._b.txt", {}, "Linux's")).status, 201);
  assert.deepEqual((await readdir(at())).sort(), ["._b.txt", "._own"]);
  const names = async (headers: Record<string, string>) => [...(await (await ask("PROPFIND", "/", { Depth: "1", ...headers })).text()).matchAll(/<D:href>\/([^<]*)<\/D:href>/g)].map((match) => decodeURIComponent(match[1]!)).filter(Boolean).sort();
  assert.deepEqual(await names(FINDER), ["._a.txt", ".ds_store"]);
  assert.deepEqual(await names({}), ["._b.txt", "._own"]);
  assert.equal(await (await ask("GET", "/._own")).text(), "the device's own");
  assert.equal((await ask("GET", "/._own", FINDER)).status, 404);
  assert.equal(finderAgent("WebDAVLib/1.3"), true);
  assert.equal(finderAgent("gvfs/1.50.2"), false);
});

test("a name in the device's listing longer than any file system holds is not shown, and the rest of the folder is", async (t) => {
  const { ask, at } = await drive(t, process.platform, [{ name: `x${"A".repeat(2_000_000)}`, kind: "file" }]);
  await writeFile(at("a.txt"), "a");
  const listing = await ask("PROPFIND", "/", { Depth: "1" });
  assert.equal(listing.status, 207);
  const body = await listing.text();
  assert.ok(body.length < 10_000, `${body.length} characters`);
  assert.deepEqual([...body.matchAll(/<D:href>\/([^<]*)<\/D:href>/g)].map((match) => decodeURIComponent(match[1]!)).filter(Boolean), ["a.txt"]);
});

test("a drive of several devices: a folder for each that has a link, a top level that stays as it is, a move between two devices refused and a copy made", async (t) => {
  const said: string[] = [];
  /** A device's drive over a folder here, as in drive(). */
  const device = async (name: string) => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), `cns-${name}-`)));
    const api = new ShellApi();
    t.after(async () => { api[Symbol.dispose](); await rm(dir, { recursive: true, force: true }); });
    const stores = mountStore({ device: name, root: dir, platform: process.platform, use: async (call) => await call(api as unknown as MountFiles, { features: FEATURES, version: CNS_VERSION }), say: (line) => said.push(line) });
    return { at: (...parts: string[]) => path.join(dir, ...parts), folder: { since: 0, view: stores } as DeviceFolder };
  };
  const [studio, nas] = [await device("studio"), await device("nas")];
  await writeFile(studio.at("a.txt"), "studio's");
  await mkdir(studio.at("sub"));
  // One that is slow to answer: what is asked of it waits until `answer` is called.
  const answer = Promise.withResolvers<void>();
  const slow = { stat: async () => { await answer.promise; return { name: "", folder: true, size: 0, mtimeMs: 0 }; } } as unknown as MountView;
  const folders = new Map<string, DeviceFolder>([
    ["studio", studio.folder], ["nas", nas.folder], ["slow", { since: 0, view: () => slow }],
    ["pi", { since: undefined, view: () => { throw new DavError(503, "pi's folder is left out until it can be reached", { "Retry-After": "5" }); } }],
    ["box", { since: undefined, view: () => { throw new DavError(403, "box's folder is left out: box does not let this device use its files."); } }],
  ]);
  const stores = devicesStore(() => folders);
  const handle = davHandler({ store: (request) => stores(finderAgent(request.headers.get("User-Agent"))), password: "pw", port: 4918, say: (line) => said.push(line), lanes: true });
  const ask = (method: string, uri: string, headers: Record<string, string> = {}, body?: string) =>
    handle(new Request(`http://127.0.0.1:4918${uri}`, { method, body, headers: { Host: "127.0.0.1:4918", Authorization: `Basic ${btoa("cns:pw")}`, ...headers } }));
  const hrefs = async (uri: string) => {
    const listed = await ask("PROPFIND", uri, { Depth: "1" });
    assert.equal(listed.status, 207, uri);
    return [...(await listed.text()).matchAll(/<D:href>([^<]*)<\/D:href>/g)].map((match) => decodeURIComponent(match[1]!)).sort();
  };

  // More requests than are served at once wait on the slow device; they hold up no other folder, nor the top level.
  const waiting = Array.from({ length: 10 }, () => ask("PROPFIND", "/slow/", { Depth: "0" }));
  assert.deepEqual(await hrefs("/"), ["/", "/nas/", "/slow/", "/studio/"]);
  assert.deepEqual(await hrefs("/studio/"), ["/studio/", "/studio/a.txt", "/studio/sub/"]);
  answer.resolve();
  for (const each of await Promise.all(waiting)) assert.equal(each.status, 207);
  folders.delete("slow");

  // A device without a link is not listed, and says why, at once.
  const away = await ask("PROPFIND", "/pi/", { Depth: "1" });
  assert.deepEqual([away.status, away.headers.get("Retry-After"), await away.text()], [503, "5", "pi's folder is left out until it can be reached\n"]);
  const refused = await ask("GET", "/box/notes.txt");
  assert.deepEqual([refused.status, await refused.text()], [403, "box's folder is left out: box does not let this device use its files.\n"]);
  assert.equal((await ask("GET", "/nobody/x.txt")).status, 404);
  assert.equal((await ask("PUT", "/nobody/x.txt", {}, "x")).status, 409);

  // Each device's folder is its own drive.
  assert.equal(await (await ask("GET", "/studio/a.txt")).text(), "studio's");
  assert.equal((await ask("PUT", "/nas/b.txt", {}, "nas's")).status, 201);
  assert.equal(await readFile(nas.at("b.txt"), "utf8"), "nas's");
  assert.equal((await ask("PUT", "/studio/.DS_Store", FINDER, "view")).status, 201);
  assert.deepEqual((await readdir(studio.at())).sort(), ["a.txt", "sub"]);

  // The top level: nothing saved or made there, Finder's files neither; no device's folder renamed or deleted.
  const lock = `<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>`;
  for (const [method, uri, headers, body] of [["PUT", "/x.txt", {}], ["PUT", "/.DS_Store", FINDER], ["MKCOL", "/new", {}], ["MKCOL", "/studio", {}], ["DELETE", "/studio", {}], ["DELETE", "/", {}], ["LOCK", "/x.txt", {}, lock]] as const) {
    assert.equal((await ask(method, uri, headers, body)).status, 403, `${method} ${uri}`);
  }
  const move = (from: string, to: string) => ask("MOVE", from, { Destination: `http://127.0.0.1:4918${to}` });
  for (const [from, to] of [["/studio", "/renamed"], ["/studio/a.txt", "/a.txt"], ["/studio/a.txt", "/nas"]]) assert.equal((await move(from!, to!)).status, 403, `${from} to ${to}`);
  assert.match(await (await ask("PUT", "/x.txt", {}, "x")).text(), /the drive's top level is a folder for each device, which stays as it is/);

  // Between two devices a move is refused, so nothing is half moved, with the line that deletes the original; a copy is made; within one, a move is a move.
  const across = await move("/studio/a.txt", "/nas/a.txt");
  assert.deepEqual([across.status, await across.text()], [502, `cns mount moves files within one device's folder, so nothing is half moved: copy a.txt to nas, which the drive does, then delete the original. To delete it, run: ${runLine("studio", process.platform, removeCommand(process.platform, studio.at("a.txt"), false))}\n`]);
  const finders = await ask("MOVE", "/studio/.DS_Store", { ...FINDER, Destination: "http://127.0.0.1:4918/nas/.DS_Store" });
  assert.deepEqual([finders.status, (await finders.text()).split(". ").at(-1)], [502, "The drive deletes this one, as Finder's own files are in its memory.\n"]);
  assert.equal((await move("/studio/gone.txt", "/nas/gone.txt")).status, 404);
  assert.deepEqual([(await readdir(studio.at())).sort(), (await readdir(nas.at())).sort()], [["a.txt", "sub"], ["b.txt"]]);
  assert.equal((await ask("COPY", "/studio/a.txt", { Destination: "http://127.0.0.1:4918/nas/a.txt" })).status, 201);
  assert.equal(await readFile(nas.at("a.txt"), "utf8"), "studio's");
  assert.equal((await move("/studio/a.txt", "/studio/sub/a.txt")).status, 201);
  assert.equal(await readFile(studio.at("sub", "a.txt"), "utf8"), "studio's");

  // A device that leaves the drive is no longer there, and the top level's time and ETag change, so a client that keeps its listing asks again.
  const root = async () => {
    const found = await (await ask("PROPFIND", "/", { Depth: "0" })).text();
    return [/<D:getetag>([^<]*)</.exec(found)![1], /<D:getlastmodified>([^<]*)</.exec(found)![1]];
  };
  const before = await root();
  assert.deepEqual(await root(), before, "the same while the same folders are listed");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  folders.delete("nas");
  assert.deepEqual(await hrefs("/"), ["/", "/studio/"]);
  const after = await root();
  assert.notEqual(after[0], before[0]);
  assert.ok(Date.parse(after[1]!) > Date.parse(before[1]!), `${after[1]} after ${before[1]}`);
  assert.equal((await ask("GET", "/nas/b.txt")).status, 404);
});

test("on a device that tells cases apart, a move to another case of a name is a move over that file", { skip: process.platform !== "linux" }, async (t) => {
  const { ask, at } = await drive(t, "linux");
  await writeFile(at("a.txt"), "a");
  await writeFile(at("A.txt"), "A");
  const move = (overwrite: string) => ask("MOVE", "/a.txt", { Destination: "http://127.0.0.1:4918/A.txt", Overwrite: overwrite });
  assert.equal((await move("F")).status, 412);
  assert.equal((await move("T")).status, 204);
  assert.deepEqual(await readdir(at()), ["A.txt"]);
  assert.equal(await readFile(at("A.txt"), "utf8"), "a");
});

test("on a Mac's or Windows' device whose volume tells cases apart, a link named as a folder in another case is not taken for it", { skip: process.platform !== "linux" }, async (t) => {
  const { ask, at } = await drive(t, "darwin");
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-outside-")));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "secret"), "secret");
  await mkdir(at("docs"));
  await writeFile(at("docs", "readme"), "readme");
  await symlink(outside, at("Docs"));
  // docs/ is listed, and kept, as a real folder: Docs is still the link it is.
  assert.equal((await ask("PROPFIND", "/docs/", { Depth: "1" })).status, 207);
  assert.equal((await ask("GET", "/Docs/secret")).status, 403);
  assert.equal((await ask("PUT", "/Docs/planted", {}, "planted")).status, 403);
  assert.equal((await ask("PROPFIND", "/Docs/", { Depth: "1" })).status, 403);
  assert.equal((await ask("PROPFIND", "/Docs/secret", { Depth: "0" })).status, 403);
  assert.deepEqual(await readdir(outside), ["secret"]);
  // A save to one case drops what was kept for the other, as the device may take them for one.
  assert.equal(await (await ask("GET", "/docs/readme")).text(), "readme");
  assert.equal((await ask("PUT", "/docs/README", {}, "changed")).status, 201);
  assert.match(await (await ask("PROPFIND", "/docs/", { Depth: "1" })).text(), /README/);
});
