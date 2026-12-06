import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { connectControl } from "./commands/daemon.js";
import { runLine } from "./mount.js";
import { cliEnvironment, cliInvocation, cnsAt, holdsCommit, launchCli, settledLink, testDevices, unusedPort, type TestDevice } from "./test-support.js";

/*
 * cns mount with real daemons, driven by a small WebDAV client over fetch that answers Digest as
 * Finder and WebClient do, and by curl --digest where there is one.
 */

const posix = process.platform !== "win32";
const curl = Bun.which("curl");
/** A release whose files calls neither rename nor move files. CI fetches its tag (test.yml). */
const OLDER = "v2.20.0";
const olderHeld = holdsCommit(OLDER);
const md5 = (text: string) => createHash("md5").update(text).digest("hex");
/** What Finder sends, whose ._ and .DS_Store files the drive keeps in memory. */
const FINDER = { "User-Agent": "WebDAVFS/3.0.0 (03008000) Darwin/23.6.0 (arm64)" };
/** The line cns mount prints for what it refuses, for a device like this one. */
const hint = (command: (quote: (value: string) => string) => string) => runLine("studio", process.platform, command)!;

/** A WebDAV client of the drive at `port` with `password`: Digest, as file managers answer it. */
function davClient(port: string, password: string) {
  let challenge: { nonce: string; realm: string } | undefined;
  let count = 0;
  const authorization = (method: string, uri: string) => {
    const nc = (++count).toString(16).padStart(8, "0");
    const cnonce = randomBytes(8).toString("hex");
    const ha1 = md5(`cns:${challenge!.realm}:${password}`);
    const response = md5(`${ha1}:${challenge!.nonce}:${nc}:${cnonce}:auth:${md5(`${method}:${uri}`)}`);
    return `Digest username="cns", realm="${challenge!.realm}", nonce="${challenge!.nonce}", uri="${uri}", algorithm=MD5, qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
  };
  return async (method: string, uri: string, init: { headers?: Record<string, string>; body?: string | Uint8Array | ReadableStream<Uint8Array> } = {}) => {
    for (let attempt = 0; ; attempt++) {
      const headers = { ...challenge ? { Authorization: authorization(method, uri) } : {}, ...init.headers };
      const response = await fetch(`http://127.0.0.1:${port}${uri}`, { method, headers, body: init.body });
      if (response.status !== 401 || attempt || init.headers?.Authorization) return response;
      const header = response.headers.get("WWW-Authenticate") ?? "";
      challenge = { nonce: /nonce="([^"]+)"/.exec(header)![1]!, realm: /realm="([^"]+)"/.exec(header)![1]! };
      await response.arrayBuffer();
    }
  };
}
type Dav = ReturnType<typeof davClient>;

/** The hrefs a PROPFIND lists, decoded. */
async function listing(dav: Dav, uri: string, depth = "1", headers: Record<string, string> = {}): Promise<string[]> {
  const response = await dav("PROPFIND", uri, { headers: { Depth: depth, ...headers } });
  assert.equal(response.status, 207, `${uri}: ${response.status}`);
  return [...(await response.text()).matchAll(/<D:href>([^<]*)<\/D:href>/g)].map((match) => decodeURIComponent(match[1]!)).sort();
}

/** `cns mount` of `folder`, or with those words, on `device`, once it serves: the child, its port and its password. */
async function mounting(t: TestContext, device: TestDevice, folder: string | string[], cns?: string[]) {
  const port = await unusedPort("127.0.0.1");
  const child = launchCli(t, ["mount", ...[folder].flat(), "--local", port], { env: device.env }, cns);
  child.child.stdin.end();
  await child.waitFor("cns: serving ");
  const password = /password: ([A-Za-z0-9_-]{22})\)/.exec(child.stdout)?.[1];
  assert.ok(password, child.output);
  return { child, port, password, dav: davClient(port, password) };
}

/** `promise`, or a failure that says what was awaited and shows `output`. */
async function within<T>(promise: Promise<T>, what: string, output: () => string, ms = 20000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Waiting for ${what}:\n${output()}`)), ms); })]); }
  finally { clearTimeout(timer); }
}

test("a folder as a drive: list, read, save, rename and move, new folders; links, non-empty folders and deletes refused; a revoke ends it with 4",
  { skip: !posix, timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-mount-", { config: ".cns" });
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  await devices.up(studio);
  await devices.pair(studio, laptop, { hostGrants: "files" });
  const proj = path.join(studio.dir, "proj");
  const outside = path.join(studio.dir, "outside");
  await mkdir(path.join(proj, "sub"), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(proj, "a.txt"), "0123456789");
  await writeFile(path.join(proj, "sub", "b.txt"), "b");
  await writeFile(path.join(outside, "secret"), "secret");
  await symlink(outside, path.join(proj, "out"));
  await symlink(path.join(outside, "secret"), path.join(proj, "link.txt"));
  await writeFile(path.join(proj, ".a.txt.cns-part"), "partial");
  await writeFile(path.join(proj, "._a.txt"), "studio's own");

  // A folder that is not there ends the first attempt with 1.
  const none = await devices.cli(laptop, ["mount", "studio:nowhere", "--local", await unusedPort("127.0.0.1")]);
  assert.equal(none.code, 1, none.output);
  assert.match(none.stderr, /There is no folder studio:.*\/nowhere to mount/);

  const { child, port, password, dav } = await mounting(t, laptop, "studio:proj");
  assert.equal(child.stdout, [
    `Drive:    http://127.0.0.1:${port}/  (user: cns, password: ${password})`,
    "macOS:    Finder > Go > Connect to Server, then the drive's URL",
    `Windows:  net use * http://127.0.0.1:${port}/ /user:cns *`,
    `Linux:    dav://127.0.0.1:${port}/ in GNOME Files, webdav://127.0.0.1:${port}/ in Dolphin`,
    "",
  ].join("\n"));
  assert.match(child.stderr, new RegExp(`^cns: serving studio:${proj.replaceAll("/", "\\/")} via a direct link \\(Ctrl-C stops; eject the drive first\\)\\n`));
  // A second mount on the same port fails at once.
  const taken = await devices.cli(laptop, ["mount", "studio:proj", "--local", port]);
  assert.equal(taken.code, 1, taken.output);
  assert.match(taken.stderr, new RegExp(`Port ${port} is in use on this device\\. Pick another: cns mount studio:proj --local ${Number(port) + 10000}`));

  // Every request needs the password, OPTIONS too; only this device's names for it; no web page.
  const base = `http://127.0.0.1:${port}/`;
  const bare = await fetch(base, { method: "OPTIONS" });
  assert.equal(bare.status, 401);
  assert.match(bare.headers.get("WWW-Authenticate") ?? "", /^Digest realm="cns", qop="auth", algorithm=MD5, nonce="[^"]+"$/);
  const basic = (secret: string) => ({ Authorization: `Basic ${Buffer.from(`anyone:${secret}`).toString("base64")}` });
  assert.equal((await fetch(base, { method: "OPTIONS", headers: basic("wrong") })).status, 401);
  assert.equal((await fetch(base, { method: "OPTIONS", headers: basic(password) })).status, 200);
  assert.equal((await fetch(base, { method: "OPTIONS", headers: { ...basic(password), Host: "evil.example:80" } })).status, 403);
  assert.equal((await fetch(base, { method: "OPTIONS", headers: { ...basic(password), Origin: "https://evil.example" } })).status, 403);
  const options = await dav("OPTIONS", "/");
  assert.equal(options.status, 200);
  assert.equal(options.headers.get("DAV"), "1, 2");

  // Listings leave out links and partial copies, and for Finder studio's own ._ files; infinity is refused.
  assert.deepEqual(await listing(dav, "/"), ["/", "/._a.txt", "/a.txt", "/sub/"]);
  assert.deepEqual(await listing(dav, "/", "1", FINDER), ["/", "/a.txt", "/sub/"]);
  assert.deepEqual(await listing(dav, "/sub/"), ["/sub/", "/sub/b.txt"]);
  assert.equal((await dav("PROPFIND", "/", { headers: { Depth: "infinity" } })).status, 403);
  assert.match(await (await dav("PROPFIND", "/a.txt", { headers: { Depth: "0" } })).text(), /<D:getcontentlength>10<\/D:getcontentlength>/);

  // Reads, whole and ranged; links and partial copies are not reached.
  assert.equal(await (await dav("GET", "/a.txt")).text(), "0123456789");
  const ranged = await dav("GET", "/a.txt", { headers: { Range: "bytes=2-4" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("Content-Range"), "bytes 2-4/10");
  assert.equal(await ranged.text(), "234");
  assert.equal((await dav("GET", "/a.txt", { headers: { Range: "bytes=20-" } })).status, 416);
  assert.equal((await dav("HEAD", "/a.txt")).headers.get("Content-Length"), "10");
  for (const uri of ["/out/secret", "/link.txt"]) assert.equal((await dav("GET", uri)).status, 403, uri);
  assert.equal((await dav("GET", "/.a.txt.cns-part")).status, 404);
  assert.equal((await dav("GET", "/sub/..%2f..%2foutside%2fsecret")).status, 400);

  // A save, streamed, goes through a partial copy and is put in place whole.
  const big = randomBytes(9 * 1024 * 1024 + 5);
  const stream = () => new ReadableStream<Uint8Array>({
    start(controller) { for (let at = 0; at < big.length; at += 65536) controller.enqueue(big.subarray(at, at + 65536)); controller.close(); },
  });
  assert.equal((await dav("PUT", "/new.bin", { body: stream() })).status, 201);
  assert.ok(big.equals(await readFile(path.join(proj, "new.bin"))));
  assert.equal((await dav("PUT", "/new.bin", { body: "smaller" })).status, 204);
  assert.equal(await readFile(path.join(proj, "new.bin"), "utf8"), "smaller");
  assert.equal(await (await dav("GET", "/new.bin")).text(), "smaller");
  assert.deepEqual((await readdir(proj)).filter((name) => name.endsWith(".cns-part")), [".a.txt.cns-part"]);
  // Not through a link, and not over a file changed since the client read it.
  assert.equal((await dav("PUT", "/out/evil", { body: "evil" })).status, 403);
  assert.equal((await dav("PUT", "/link.txt", { body: "evil" })).status, 403);
  assert.deepEqual(await readdir(outside), ["secret"]);
  assert.equal(await readFile(path.join(outside, "secret"), "utf8"), "secret");
  assert.equal((await dav("PUT", "/a.txt", { body: "stale", headers: { "If-Match": "\"1-1\"" } })).status, 412);
  assert.equal(await readFile(path.join(proj, "a.txt"), "utf8"), "0123456789");
  assert.equal((await dav("PUT", "/missing/x.txt", { body: "x" })).status, 409);

  // New folders, once.
  assert.equal((await dav("MKCOL", "/made")).status, 201);
  assert.ok((await stat(path.join(proj, "made"))).isDirectory());
  assert.equal((await dav("MKCOL", "/made")).status, 405);
  assert.equal((await dav("MKCOL", "/missing/made")).status, 409);

  // Renames and moves: a file, an empty folder, over a file with Overwrite; never a folder that holds anything, nor a link.
  const move = (from: string, to: string, overwrite?: "T" | "F") => dav("MOVE", from, { headers: { Destination: `${base.slice(0, -1)}${to}`, ...overwrite ? { Overwrite: overwrite } : {} } });
  assert.equal((await move("/a.txt", "/sub/a%20moved.txt")).status, 201);
  assert.equal(await readFile(path.join(proj, "sub", "a moved.txt"), "utf8"), "0123456789");
  assert.equal((await move("/made", "/Made%20Renamed")).status, 201);
  assert.ok((await stat(path.join(proj, "Made Renamed"))).isDirectory());
  assert.equal((await move("/new.bin", "/sub/b.txt", "F")).status, 412);
  assert.equal((await move("/new.bin", "/sub/b.txt")).status, 204);
  assert.equal(await readFile(path.join(proj, "sub", "b.txt"), "utf8"), "smaller");
  const before = child.stderr.length;
  assert.equal((await move("/sub", "/sub2")).status, 403);
  await child.waitFor(`To move it, run: ${hint((quote) => `mv -- ${quote(path.join(proj, "sub"))} ${quote(path.join(proj, "sub2"))}`)}\n`, before);
  assert.equal((await move("/link.txt", "/plain.txt")).status, 403);
  assert.equal((await move("/sub/b.txt", "/out/b.txt")).status, 403);
  assert.deepEqual((await readdir(proj)).sort(), ["._a.txt", ".a.txt.cns-part", "Made Renamed", "link.txt", "out", "sub"]);

  // Deletes wait on ADR 0017's removeFile: refused, with the command that deletes.
  const deleted = await dav("DELETE", "/sub/a%20moved.txt");
  assert.equal(deleted.status, 403);
  assert.match(await deleted.text(), /cns mount does not delete files yet/);
  await child.waitFor(`To delete it, run: ${hint((quote) => `rm -- ${quote(path.join(proj, "sub", "a moved.txt"))}`)}\n`, before);
  assert.equal(await readFile(path.join(proj, "sub", "a moved.txt"), "utf8"), "0123456789");

  // Finder's own files stay in the mount's memory and never reach studio; another client's are studio's files.
  assert.equal((await dav("PUT", "/sub/._b.txt", { body: "attributes", headers: FINDER })).status, 201);
  assert.equal((await dav("PUT", "/.DS_Store", { body: "view", headers: FINDER })).status, 201);
  assert.deepEqual(await listing(dav, "/sub/", "1", FINDER), ["/sub/", "/sub/._b.txt", "/sub/a moved.txt", "/sub/b.txt"]);
  assert.deepEqual(await listing(dav, "/sub/"), ["/sub/", "/sub/a moved.txt", "/sub/b.txt"]);
  assert.equal(await (await dav("GET", "/sub/._b.txt", { headers: FINDER })).text(), "attributes");
  assert.equal((await dav("GET", "/._a.txt", { headers: FINDER })).status, 404);
  assert.equal(await (await dav("GET", "/._a.txt")).text(), "studio's own");
  assert.deepEqual((await readdir(path.join(proj, "sub"))).sort(), ["a moved.txt", "b.txt"]);
  assert.equal((await dav("DELETE", "/sub/._b.txt", { headers: FINDER })).status, 204);
  assert.equal((await dav("PUT", "/.DS_Store", { body: randomBytes(1024 * 1024 + 1), headers: FINDER })).status, 507);

  // A lock is granted and enforces nothing; a lock on a missing name makes an empty file.
  const locked = await dav("LOCK", "/locked.txt", { headers: { Timeout: "Second-7200" }, body: `<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner>me</D:owner></D:lockinfo>` });
  assert.equal(locked.status, 201);
  assert.match(locked.headers.get("Lock-Token") ?? "", /^<opaquelocktoken:[0-9a-f-]{36}>$/);
  assert.match(await locked.text(), /<D:timeout>Second-3600<\/D:timeout>/);
  assert.equal(await readFile(path.join(proj, "locked.txt"), "utf8"), "");
  assert.equal((await dav("UNLOCK", "/locked.txt", { headers: { "Lock-Token": locked.headers.get("Lock-Token")! } })).status, 204);
  // Explorer's modification time is set there; every other property is answered and dropped.
  const patched = await dav("PROPPATCH", "/locked.txt", { body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:"><D:set><D:prop><Z:Win32LastModifiedTime>Wed, 01 Jan 2025 00:00:00 GMT</Z:Win32LastModifiedTime><Z:Win32FileAttributes>00000020</Z:Win32FileAttributes></D:prop></D:set></D:propertyupdate>` });
  assert.equal(patched.status, 207);
  assert.match(await patched.text(), /<x:Win32LastModifiedTime xmlns:x="urn:schemas-microsoft-com:"\/><x:Win32FileAttributes xmlns:x="urn:schemas-microsoft-com:"\/>/);
  assert.equal((await stat(path.join(proj, "locked.txt"))).mtimeMs, Date.parse("2025-01-01T00:00:00Z"));
  // A copy of a file reads and writes it through the link.
  assert.equal((await dav("COPY", "/sub/b.txt", { headers: { Destination: `${base}copied.txt` } })).status, 201);
  assert.equal(await readFile(path.join(proj, "copied.txt"), "utf8"), "smaller");

  if (curl) {
    // A real client's Digest.
    const run = (args: string[]) => promisify(execFile)(curl, ["-sS", "--digest", "-u", `cns:${password}`, ...args], { env: { PATH: process.env.PATH ?? "" } });
    await writeFile(path.join(laptop.dir, "upload.txt"), "by curl");
    await run(["-T", path.join(laptop.dir, "upload.txt"), `${base}curl.txt`]);
    assert.equal(await readFile(path.join(proj, "curl.txt"), "utf8"), "by curl");
    assert.match((await run(["-X", "PROPFIND", "-H", "Depth: 1", base])).stdout, /<D:href>\/curl\.txt<\/D:href>/);
  } else t.diagnostic("no curl here: only the fetch client was tested");

  // What studio recorded: the saves' partial copies put in place, the folder made, each move by both names.
  const entries = JSON.parse((await devices.cli(studio, ["audit", "--json", "--limit", "200"])).stdout) as Array<Record<string, string>>;
  const moves = entries.filter((entry) => entry.action === "file.move" && entry.error === undefined).map((entry) => [entry.target, entry.to]).reverse();
  assert.deepEqual(moves, [
    [path.join(proj, "a.txt"), path.join(proj, "sub", "a moved.txt")], [path.join(proj, "made"), path.join(proj, "Made Renamed")], [path.join(proj, "new.bin"), path.join(proj, "sub", "b.txt")],
  ]);
  assert.ok(entries.some((entry) => entry.action === "file.move" && entry.target === path.join(proj, "sub") && /^ENOTEMPTY/.test(entry.error ?? "")));
  assert.ok(entries.some((entry) => entry.action === "file.rename" && entry.target === path.join(proj, "new.bin")));
  assert.ok(entries.some((entry) => entry.action === "file.mkdir" && entry.target === path.join(proj, "made")));

  // Revoked: the mount ends with 4 and says what to run.
  const revoked = await devices.cli(studio, ["peer", "revoke", "laptop", "files", "--state", studio.state]);
  assert.equal(revoked.code, 0, revoked.output);
  void dav("PROPFIND", "/", { headers: { Depth: "1" } }).catch(() => {});
  assert.equal(await within(child.exited, "the mount ending on revoke", () => child.output), 4, child.output);
  assert.match(child.stderr, /cns: studio no longer lets this device use its files\. To allow it, run on studio: cns peer grant laptop files\n$/);
});

test("a dropped link: a request waits for it and the mount goes on; a device that no longer accepts this one ends it with 3; Ctrl-C with 130",
  { skip: !posix, timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-mount-drop-", { config: ".cns" });
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  await devices.up(studio);
  await devices.pair(studio, laptop, { hostGrants: "files" });
  await writeFile(path.join(studio.dir, "notes.txt"), "notes");
  const { child, dav } = await mounting(t, laptop, "studio:");
  assert.equal(await (await dav("GET", "/notes.txt")).text(), "notes");

  // The daemon restarts: the mount says so, and a request made meanwhile is answered once it is back.
  const before = child.output.length;
  const stopped = await devices.cli(studio, ["stop", "--state", studio.state]);
  assert.equal(stopped.code, 0, stopped.output);
  await child.waitFor("cns: the link to studio was lost; reconnecting (Ctrl-C stops)", before);
  const waiting = dav("GET", "/notes.txt");
  await devices.up(studio, studio.port);
  const answered = await within(waiting, "the read made while the link was down", () => child.output);
  assert.equal(answered.status, 200, child.output);
  assert.equal(await answered.text(), "notes");
  await child.waitFor("cns: reconnected to studio via a direct link", before);

  // Ctrl-C ends a mount with 130.
  const second = await mounting(t, laptop, "studio:");
  second.child.child.kill("SIGINT");
  assert.equal(await second.child.exited, 130, second.child.output);

  // Studio removes this device: its link ends, and the mount with 3.
  const removed = await devices.cli(studio, ["peer", "remove", "laptop", "--state", studio.state]);
  assert.equal(removed.code, 0, removed.output);
  assert.equal(await within(child.exited, "the mount ending once studio removed this device", () => child.output), 3, child.output);
  assert.match(child.stderr, /cns: studio no longer accepts this device \(.+\)\.\n$/);
});

test("over this device's daemon's link, as when it runs: the drive works, and the lines it prints for what it refuses, pasted into a shell, do just that on studio",
  { skip: !posix, timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-mount-lent-", { config: ".cns" });
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  // At the default path, where cns mount and cns run find the daemon that lends them its link.
  laptop.state = path.join(laptop.dir, ".cns", "daemon.json");
  await devices.up(studio);
  await devices.pair(studio, laptop, { hostGrants: "files,shell" });
  await devices.up(laptop);
  const control = await connectControl(laptop.state);
  t.after(() => control.close());
  await settledLink(control, "studio");
  const proj = path.join(studio.dir, "proj");
  const odd = "it's $(touch PWNED) `touch PWNED`";
  await mkdir(path.join(proj, odd), { recursive: true });
  await writeFile(path.join(proj, odd, "inside.txt"), "inside");
  // A delete of "My Folder" that split its name would take these.
  for (const folder of ["My", "Folder", "My Folder"]) await mkdir(path.join(proj, folder));
  await writeFile(path.join(proj, "My Folder", "held.txt"), "held");

  const { child, port, dav } = await mounting(t, laptop, "studio:proj");
  assert.match(child.stderr, /via this device's daemon \(directly\)/);
  assert.equal((await dav("PUT", "/notes.txt", { body: "notes" })).status, 201);
  assert.equal(await (await dav("GET", "/notes.txt")).text(), "notes");
  assert.equal((await dav("MOVE", "/notes.txt", { headers: { Destination: `http://127.0.0.1:${port}/My/notes.txt` } })).status, 201);
  assert.deepEqual(await listing(dav, "/My/"), ["/My/", "/My/notes.txt"]);

  // Each refusal's line, pasted into a shell here, with cns on its PATH.
  const bin = path.join(laptop.dir, "bin");
  await mkdir(bin);
  const cns = cliInvocation([]);
  await writeFile(path.join(bin, "cns"), `#!/bin/sh\nexec ${[cns.file, ...cns.args].map((word) => `'${word}'`).join(" ")} "$@"\n`, { mode: 0o755 });
  const paste = async (needle: string, before: number) => {
    await child.waitFor(needle, before);
    const line = new RegExp(`${needle}(.+)\\n`).exec(child.stderr.slice(before))![1]!;
    const env = cliEnvironment({ ...laptop.env, PATH: `${bin}:${process.env.PATH ?? ""}` });
    const pasted = await promisify(execFile)("sh", ["-c", line], { cwd: laptop.dir, env }).catch((error: unknown) => error as { stdout: string; stderr: string; code: number });
    assert.ok(!("code" in pasted) || !pasted.code, `${line}\n${JSON.stringify(pasted)}`);
  };
  let before = child.stderr.length;
  assert.equal((await dav("MOVE", `/${encodeURIComponent(odd)}`, { headers: { Destination: `http://127.0.0.1:${port}/moved%20odd` } })).status, 403);
  await paste("To move it, run: ", before);
  assert.equal(await readFile(path.join(proj, "moved odd", "inside.txt"), "utf8"), "inside");
  before = child.stderr.length;
  assert.equal((await dav("DELETE", "/My%20Folder")).status, 403);
  await paste("To delete it, run: ", before);
  assert.deepEqual((await readdir(proj)).sort(), ["Folder", "My", "moved odd"]);
  assert.deepEqual(await readdir(path.join(proj, "My")), ["notes.txt"]);
  // Nothing in a name ran as a command, here or on studio.
  const everything = await readdir(devices.root, { recursive: true });
  assert.deepEqual(everything.filter((name) => name.includes("PWNED")), []);

  child.child.kill("SIGINT");
  assert.equal(await child.exited, 130, child.output);
});

test("a device on a cns without moveFile or renameFile: saves are written in place, said once, and moves are refused with cns upgrade", {
  skip: !posix ? true : !olderHeld && !process.env.CI ? `this clone's history does not hold ${OLDER}: git fetch --depth=1 origin tag ${OLDER}` : false,
  timeout: 120000,
}, async (t) => {
  assert.ok(olderHeld, `${OLDER} is not in this clone's history: fetch it with git fetch --depth=1 origin tag ${OLDER}, as test.yml does`);
  const devices = await testDevices(t, "cns-mount-older-", { config: ".cns" });
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  await devices.up(studio, undefined, await cnsAt(devices.root, OLDER));
  await devices.pair(studio, laptop, { hostGrants: "files" });
  await writeFile(path.join(studio.dir, "notes.txt"), "notes");
  const { child, port, dav } = await mounting(t, laptop, "studio:~");
  assert.equal((await dav("PUT", "/notes.txt", { body: "edited" })).status, 204);
  assert.equal((await dav("PUT", "/other.txt", { body: "new" })).status, 201);
  assert.equal(await readFile(path.join(studio.dir, "notes.txt"), "utf8"), "edited");
  assert.equal(await readFile(path.join(studio.dir, "other.txt"), "utf8"), "new");
  const inPlace = "cns: studio runs cns 2.20.0, which cannot put a save in place whole, so saves are written in place there, and one cut off leaves the file half written; update it: cns upgrade studio\n";
  assert.equal(child.stderr.split(inPlace).length, 2, child.stderr);
  const moved = await dav("MOVE", "/notes.txt", { headers: { Destination: `http://127.0.0.1:${port}/renamed.txt` } });
  assert.equal(moved.status, 403);
  assert.equal(await moved.text(), "studio runs cns 2.20.0, which cannot rename or move files; update it: cns upgrade studio\n");
  assert.equal(await readFile(path.join(studio.dir, "notes.txt"), "utf8"), "edited");
  assert.deepEqual((await readdir(studio.dir)).filter((name) => name.endsWith(".cns-part")), []);

  // Studio removed here: the next request is refused, and the mount ends with 3.
  const removed = await devices.cli(laptop, ["peer", "remove", "studio"]);
  assert.equal(removed.code, 0, removed.output);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal((await dav("PROPFIND", "/", { headers: { Depth: "0" } })).status, 403);
  assert.equal(await within(child.exited, "the mount ending once studio was removed here", () => child.output), 3, child.output);
  assert.match(child.stderr, /cns: No paired device is saved as studio\. Pair with it first: cns pair\. cns peers lists the paired devices\.\n$/);
});

/** What the drive's top level lists, asked again until `ready` holds for it, for up to `ms`. */
async function until(dav: Dav, ready: (listed: string[]) => boolean, what: string, output: () => string, ms = 45000): Promise<string[]> {
  for (const deadline = Date.now() + ms; ;) {
    const listed = await listing(dav, "/");
    if (ready(listed)) return listed;
    if (Date.now() > deadline) throw new Error(`Waiting for ${what}; the drive lists ${listed.join(" ")}:\n${output()}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test("--all: a folder for each paired device that grants files; one that cannot be reached or does not grant files holds up nothing; the top level stays; a move between two devices is refused; a device paired later joins, one unpaired leaves",
  { skip: !posix, timeout: 180000 }, async (t) => {
  const devices = await testDevices(t, "cns-mount-all-", { config: ".cns" });
  const laptop = await devices.device("laptop");
  const [studio, nas, box, pi] = [await devices.device("studio"), await devices.device("nas"), await devices.device("box"), await devices.device("pi")];
  for (const device of [studio, nas, box, pi]) await devices.up(device);
  for (const device of [studio, nas, pi]) await devices.pair(device, laptop, { hostGrants: "files" });
  await devices.pair(box, laptop, { hostGrants: "shell" });
  await writeFile(path.join(studio.dir, "a.txt"), "studio's");
  await writeFile(path.join(nas.dir, "n.txt"), "nas's");
  await symlink(path.join(nas.dir, "n.txt"), path.join(studio.dir, "link.txt"));
  // pi stops, and its port takes connections and answers none: each attempt to reach it waits until it gives up.
  assert.equal((await devices.cli(pi, ["stop", "--state", pi.state])).code, 0);
  const sockets = new Set<net.Socket>();
  const silent = net.createServer((socket) => { sockets.add(socket); socket.on("error", () => {}); });
  await new Promise<void>((resolve) => silent.listen(Number(pi.port), "127.0.0.1", resolve));
  const quiet = () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); silent.close(resolve); });
  t.after(quiet);

  const { child, port, password, dav } = await mounting(t, laptop, "--all");
  assert.equal(child.stdout, [
    `Drive:    http://127.0.0.1:${port}/  (user: cns, password: ${password})`,
    "macOS:    Finder > Go > Connect to Server, then the drive's URL",
    `Windows:  net use * http://127.0.0.1:${port}/ /user:cns *`,
    `Linux:    dav://127.0.0.1:${port}/ in GNOME Files, webdav://127.0.0.1:${port}/ in Dolphin`,
    "",
  ].join("\n"));
  assert.match(child.stderr, /^cns: serving a folder for each paired device that lets this one use its files, once it is reached \(Ctrl-C stops; eject the drive first\)\n/);
  await child.waitFor(`cns: serving studio:${studio.dir} as /studio/ via a direct link\n`);
  await child.waitFor(`cns: serving nas:${nas.dir} as /nas/ via a direct link\n`);

  // While the first attempt to reach pi still waits, the top level and the other folders answer at once, and pi's says why.
  assert.deepEqual(await listing(dav, "/"), ["/", "/nas/", "/studio/"]);
  assert.ok((await listing(dav, "/studio/")).includes("/studio/a.txt"));
  const reaching = await dav("PROPFIND", "/pi/", { headers: { Depth: "1" } });
  assert.equal(reaching.status, 503);
  assert.equal(await reaching.text(), "pi is being reached; its folder shows on the drive once it is.\n");
  assert.equal(child.stderr.includes("pi's folder"), false, child.stderr);

  // Each folder is the drive cns mount DEVICE:PATH serves, over that device's link: links refused, deletes refused with the line that deletes.
  assert.equal(await (await dav("GET", "/studio/a.txt")).text(), "studio's");
  assert.equal((await dav("GET", "/studio/link.txt")).status, 403);
  assert.equal((await dav("PUT", "/nas/new.txt", { body: "new" })).status, 201);
  assert.equal(await readFile(path.join(nas.dir, "new.txt"), "utf8"), "new");
  let before = child.stderr.length;
  assert.equal((await dav("DELETE", "/studio/a.txt")).status, 403);
  await child.waitFor(`To delete it, run: ${hint((quote) => `rm -- ${quote(path.join(studio.dir, "a.txt"))}`)}\n`, before);

  // The top level: nothing saved or made there, and no device's folder renamed or deleted.
  for (const [method, uri] of [["PUT", "/x.txt"], ["MKCOL", "/made"], ["DELETE", "/studio/"], ["DELETE", "/"]] as const) {
    assert.equal((await dav(method, uri, method === "PUT" ? { body: "x" } : {})).status, 403, `${method} ${uri}`);
  }
  const move = (from: string, to: string) => dav("MOVE", from, { headers: { Destination: `http://127.0.0.1:${port}${to}` } });
  assert.equal((await move("/studio/", "/renamed/")).status, 403);
  assert.equal((await move("/studio/a.txt", "/a.txt")).status, 403);
  assert.deepEqual(await listing(dav, "/"), ["/", "/nas/", "/studio/"]);

  // Between two devices a move is refused, with the line that deletes the original, and nothing moves; a copy is made, and saved whole.
  before = child.stderr.length;
  assert.equal((await move("/studio/a.txt", "/nas/a.txt")).status, 502);
  await child.waitFor(`MOVE /studio/a.txt: cns mount moves files within one device's folder, so nothing is half moved: copy a.txt to nas, which the drive does, then delete the original. To delete it, run: ${hint((quote) => `rm -- ${quote(path.join(studio.dir, "a.txt"))}`)}\n`, before);
  assert.deepEqual((await readdir(nas.dir)).filter((name) => name.includes("a.txt")), []);
  assert.equal((await dav("COPY", "/studio/a.txt", { headers: { Destination: `http://127.0.0.1:${port}/nas/a.txt` } })).status, 201);
  assert.deepEqual([await readFile(path.join(studio.dir, "a.txt"), "utf8"), await readFile(path.join(nas.dir, "a.txt"), "utf8")], ["studio's", "studio's"]);

  // box does not let this device use its files: it is not asked, nor on the drive.
  assert.equal((await dav("PROPFIND", "/box/", { headers: { Depth: "0" } })).status, 404);
  assert.equal(child.stderr.includes("box"), false, child.stderr);

  // pi could not be reached: said once, and its folder says why; once it is back, it joins.
  await child.waitFor("cns: pi's folder is left out until it can be reached (");
  const away = await dav("GET", "/pi/x.txt");
  assert.equal(away.status, 503);
  assert.match(await away.text(), /^pi's folder is left out until it can be reached \(.+\); cns doctor pi says why\.\n$/);
  await quiet();
  await devices.up(pi, pi.port);
  await until(dav, (listed) => listed.includes("/pi/"), "pi to join", () => child.output);
  await child.waitFor(`cns: serving pi:${pi.dir} as /pi/ via a direct link\n`);
  assert.equal(child.stderr.split("pi's folder is left out").length, 2, child.stderr);

  // nas stops, and is asked again while its record here is away and once it is back: no request comes between, and nas comes back.
  const record = path.join(laptop.config!, "peers", "nas");
  const aside = path.join(path.dirname(laptop.dir), "nas-record");
  before = child.output.length;
  assert.equal((await devices.cli(nas, ["stop", "--state", nas.state])).code, 0);
  await child.waitFor("cns: nas's folder is left out until it can be reached (", before);
  await rename(record, aside);
  await child.waitFor("cns: nas's folder is left out: No paired device is saved as nas. Pair with it first: cns pair.", before);
  await rename(aside, record);
  await devices.up(nas, nas.port);
  await child.waitFor("cns: reconnected to nas via a direct link\n", before);
  assert.deepEqual(await listing(dav, "/"), ["/", "/nas/", "/pi/", "/studio/"]);
  assert.equal(await (await dav("GET", "/nas/n.txt")).text(), "nas's");

  // A device paired later joins; one removed here leaves.
  const late = await devices.device("late");
  await devices.up(late);
  await devices.pair(late, laptop, { hostGrants: "files" });
  await until(dav, (listed) => listed.includes("/late/"), "late to join", () => child.output);
  assert.equal((await devices.cli(laptop, ["peer", "remove", "nas"])).code, 0);
  await until(dav, (listed) => !listed.includes("/nas/"), "nas to leave", () => child.output);
  await child.waitFor("cns: nas's folder left the drive: nas is no longer paired here as it was, or no longer lets this device use its files.\n");
  assert.equal((await dav("GET", "/nas/n.txt")).status, 404);
  assert.deepEqual(await listing(dav, "/"), ["/", "/late/", "/pi/", "/studio/"]);

  child.child.kill("SIGINT");
  assert.equal(await child.exited, 130, child.output);
});

test("named devices: DEVICE:PATH names a device's folder; one that does not grant files is left out with what to run there, and joins once it does",
  { skip: !posix, timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-mount-named-", { config: ".cns" });
  const laptop = await devices.device("laptop");
  const [studio, box] = [await devices.device("studio"), await devices.device("box")];
  for (const device of [studio, box]) await devices.up(device);
  await devices.pair(studio, laptop, { hostGrants: "files" });
  await devices.pair(box, laptop, { hostGrants: "shell" });
  await mkdir(path.join(studio.dir, "proj"));
  await writeFile(path.join(studio.dir, "proj", "p.txt"), "p");
  await writeFile(path.join(box.dir, "b.txt"), "b");

  // A DEVICE:PATH is a word of its own; each name is a paired device; --all needs one that grants files.
  const joined = await devices.cli(laptop, ["mount", "box,studio:proj"]);
  assert.equal(joined.code, 1, joined.output);
  assert.match(joined.stderr, /Give each DEVICE:PATH a word of its own, as a PATH may hold commas: cns mount box studio:proj\n/);
  const unknown = await devices.cli(laptop, ["mount", "studio,nowhere"]);
  assert.equal(unknown.code, 1, unknown.output);
  assert.match(unknown.stderr, /No paired device is saved as nowhere\./);
  const none = await devices.cli(box, ["mount", "--all"]);
  assert.equal(none.code, 1, none.output);
  assert.match(none.stderr, /No paired device lets this one use its files; cns peers shows what each grants\. To allow it, run on one: cns peer grant NAME files/);

  const { child, dav } = await mounting(t, laptop, ["studio:proj", "box"]);
  await child.waitFor(`cns: serving studio:${path.join(studio.dir, "proj")} as /studio/ via a direct link\n`);
  const refusal = "box's folder is left out: box does not let this device use its files. To allow it, run on box: cns peer grant laptop files";
  await child.waitFor(`cns: ${refusal}\n`);
  assert.deepEqual(await listing(dav, "/"), ["/", "/studio/"]);
  assert.deepEqual(await listing(dav, "/studio/"), ["/studio/", "/studio/p.txt"]);
  const refused = await dav("GET", "/box/b.txt");
  assert.deepEqual([refused.status, await refused.text()], [403, `${refusal}\n`]);

  // Granted on box: its folder joins once box is asked again.
  assert.equal((await devices.cli(box, ["peer", "grant", "laptop", "files", "--state", box.state])).code, 0);
  await until(dav, (listed) => listed.includes("/box/"), "box to join", () => child.output);
  assert.equal(await (await dav("GET", "/box/b.txt")).text(), "b");
  assert.equal(child.stderr.split(refusal).length, 2, "said once, though asked again");
  child.child.kill("SIGINT");
  assert.equal(await child.exited, 130, child.output);
});
