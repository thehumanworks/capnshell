import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectControl } from "./commands/daemon.js";
import { launchCli, settledLink, testDevices, unusedPort } from "./test-support.js";

const posix = process.platform !== "win32";

test("cns cp copies directories both ways and between two paired devices", { skip: !posix, timeout: 90000 }, async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-copy-")));
  const cleanups: Array<() => Promise<unknown>> = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await rm(root, { recursive: true, force: true }); });
  const device = async (name: string) => {
    const dir = path.join(root, name);
    await mkdir(dir, { mode: 0o700 });
    return { env: { CNS_CONFIG_DIR: dir, HOME: dir }, state: path.join(dir, "daemon.json"), dir };
  };
  const cli = async (dev: { env: Record<string, string> }, args: string[], options: { cwd?: string } = {}) => {
    const child = launchCli(t, args, { env: dev.env, cwd: options.cwd });
    child.child.stdin.end();
    return { code: await child.exited, stdout: child.stdout, stderr: child.stderr };
  };
  const alpha = await device("alpha");
  const beta = await device("beta");
  const client = await device("client");
  // Alpha and beta run daemons and grant the client only their files.
  for (const [name, dev] of [["alpha", alpha], ["beta", beta]] as const) {
    const up = await cli(dev, ["up", "--bind", "127.0.0.1", "--port", await unusedPort("127.0.0.1"), "--state", dev.state]);
    assert.equal(up.code, 0, up.stderr);
    cleanups.push(() => cli(dev, ["stop", "--state", dev.state]));
    const inviting = launchCli(t, ["pair", "--yes", "--name", "client", "--grant", "files", "--state", dev.state], { env: dev.env });
    inviting.child.stdin.end();
    await inviting.waitFor("Invite: cns1:");
    const invite = /Invite: (cns1:[A-Za-z0-9_-]+)/.exec(inviting.stdout)![1]!;
    const accepted = await cli(client, ["pair", invite, "--yes", "--name", name, "--request", "files", "--grant", "none"]);
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.equal(await inviting.exited, 0, inviting.stderr);
  }

  // A tree on the client: nested directories, an empty file, an executable, a link to a file and one to a directory.
  const tree = path.join(client.dir, "tree");
  await mkdir(path.join(tree, "sub", "deeper"), { recursive: true });
  await writeFile(path.join(tree, "a.txt"), "alpha text");
  await writeFile(path.join(tree, "empty"), "");
  await writeFile(path.join(tree, "sub", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  const big = Buffer.alloc(5 * 1024 * 1024 + 17, 7);
  await writeFile(path.join(tree, "sub", "deeper", "big.bin"), big);
  await symlink("a.txt", path.join(tree, "link.txt"));
  await symlink("sub", path.join(tree, "linkdir"));
  /** Each regular file under `dir` by relative path, with its hash; links are followed to files only. */
  const contents = async (dir: string, prefix = ""): Promise<Record<string, string>> => {
    const found: Record<string, string> = {};
    for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
      const relative = path.join(prefix, entry.name);
      if (entry.isDirectory()) Object.assign(found, await contents(dir, relative));
      else if (entry.isFile()) found[relative] = new Bun.CryptoHasher("sha256").update(await readFile(path.join(dir, relative))).digest("hex");
    }
    return found;
  };
  // The link to a file arrives as the file.
  const expected = { ...await contents(tree), "link.txt": new Bun.CryptoHasher("sha256").update("alpha text").digest("hex") };

  // A directory needs -r.
  const refused = await cli(client, ["cp", tree, "alpha:"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /is a directory; copy it with cns cp -r/);

  // Into an existing remote directory, under its own name; the link to a directory is skipped and the status says so.
  const uploaded = await cli(client, ["cp", "-r", tree, "alpha:"]);
  assert.equal(uploaded.code, 1, uploaded.stderr);
  assert.match(uploaded.stderr, /^cns: skipped \/.*\/client\/tree\/linkdir: a link to a directory, which is not followed$/m);
  assert.deepEqual(await contents(path.join(alpha.dir, "tree")), expected);
  assert.equal((await stat(path.join(alpha.dir, "tree", "sub", "run.sh"))).mode & 0o777, 0o755);

  // From one paired device to another, through this one, to a new name.
  const across = await cli(client, ["cp", "-r", "alpha:tree", "beta:~/copied"]);
  assert.equal(across.code, 0, across.stderr);
  assert.deepEqual(await contents(path.join(beta.dir, "copied")), expected);
  const file = await cli(client, ["cp", "alpha:tree/a.txt", "beta:"]);
  assert.equal(file.code, 0, file.stderr);
  assert.equal(await readFile(path.join(beta.dir, "a.txt"), "utf8"), "alpha text");

  // Back to the client into a directory that ends with /, and within one device.
  await mkdir(path.join(client.dir, "back"));
  const downloaded = await cli(client, ["cp", "-r", "beta:copied", "back/"], { cwd: client.dir });
  assert.equal(downloaded.code, 0, downloaded.stderr);
  assert.deepEqual(await contents(path.join(client.dir, "back", "copied")), expected);
  const within = await cli(client, ["cp", "-r", "beta:copied", "beta:again"]);
  assert.equal(within.code, 0, within.stderr);
  assert.deepEqual(await contents(path.join(beta.dir, "again")), expected);

  // Copies that would destroy their source are refused.
  const self = await cli(client, ["cp", "beta:a.txt", "beta:~/a.txt"]);
  assert.match(self.stderr, /are the same file/);
  const into = await cli(client, ["cp", "-r", "beta:copied", "beta:copied/sub"]);
  assert.match(into.stderr, /into itself/);
  const notDirectory = await cli(client, ["cp", "-r", "alpha:tree", "beta:a.txt"]);
  assert.match(notDirectory.stderr, /exists and is not a directory/);
  for (const result of [self, into, notDirectory]) assert.equal(result.code, 1);
  const missing = await cli(client, ["cp", "alpha:nothing", "beta:"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /alpha:.*\/nothing: No such file or directory/);
});

test("cns cp continues after its link drops, both ways and between two devices, and a copy here that gave up continues when run again", { skip: !posix, timeout: 120000 }, async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-copy-drop-")));
  const cleanups: Array<() => Promise<unknown>> = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await rm(root, { recursive: true, force: true }); });
  const device = async (name: string) => {
    const dir = path.join(root, name);
    await mkdir(dir, { mode: 0o700 });
    return { env: { CNS_CONFIG_DIR: dir, HOME: dir } as Record<string, string>, state: path.join(dir, "daemon.json"), dir };
  };
  const cli = async (dev: { env: Record<string, string>; dir: string }, args: string[], env: Record<string, string> = {}) => {
    const child = launchCli(t, args, { env: { ...dev.env, ...env }, cwd: dev.dir });
    child.child.stdin.end();
    return { code: await child.exited, stdout: child.stdout, stderr: child.stderr };
  };
  const alpha = await device("alpha");
  const beta = await device("beta");
  const client = await device("client");
  const ports: Record<string, string> = {};
  for (const [name, dev] of [["alpha", alpha], ["beta", beta]] as const) {
    ports[name] = await unusedPort("127.0.0.1");
    const up = await cli(dev, ["up", "--bind", "127.0.0.1", "--port", ports[name]!, "--state", dev.state]);
    assert.equal(up.code, 0, up.stderr);
    cleanups.push(() => cli(dev, ["stop", "--state", dev.state]));
    const inviting = launchCli(t, ["pair", "--yes", "--name", "client", "--grant", "files", "--state", dev.state], { env: dev.env });
    inviting.child.stdin.end();
    await inviting.waitFor("Invite: cns1:");
    const invite = /Invite: (cns1:[A-Za-z0-9_-]+)/.exec(inviting.stdout)![1]!;
    const accepted = await cli(client, ["pair", invite, "--yes", "--name", name, "--request", "files", "--grant", "none"]);
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.equal(await inviting.exited, 0, inviting.stderr);
  }

  // The client reaches alpha through a proxy that, once armed, cuts every connection after some
  // bytes have crossed, and refuses new ones for a while, as a sleep or a change of network does.
  let refusing = false;
  let cutAfter = Infinity;
  let refuseMs = 1200;
  let crossed = 0;
  const sockets: net.Socket[] = [];
  const proxyPort = Number(await unusedPort("127.0.0.1"));
  const cut = () => {
    cutAfter = Infinity;
    refusing = true;
    for (const socket of sockets.splice(0)) socket.destroy();
    if (Number.isFinite(refuseMs)) setTimeout(() => { refusing = false; }, refuseMs);
  };
  const arm = (bytes: number, refusingFor = 1200) => { crossed = 0; cutAfter = bytes; refuseMs = refusingFor; };
  const proxy = net.createServer((socket) => {
    if (refusing) { socket.destroy(); return; }
    const upstream = net.connect(Number(ports.alpha), "127.0.0.1");
    sockets.push(socket, upstream);
    const count = (chunk: Buffer) => { if ((crossed += chunk.length) > cutAfter) cut(); };
    socket.on("data", count);
    upstream.on("data", count);
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(proxyPort, "127.0.0.1", resolve));
  cleanups.push(async () => { for (const socket of sockets) socket.destroy(); proxy.close(); });
  const record = path.join(client.dir, "peers", "alpha");
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), addresses: [`ws://127.0.0.1:${proxyPort}`] }), { mode: 0o600 });

  const big = randomBytes(24 * 1024 * 1024 + 99);
  await writeFile(path.join(client.dir, "big.bin"), big);
  const same = async (file: string) => assert.ok(big.equals(await readFile(file)), `${file} is the source, byte for byte`);
  const reconnected = (stderr: string) => {
    assert.match(stderr, /^cns: the link to alpha was lost; trying to reach it again for up to 2 minutes \(Ctrl-C stops\)$/m);
    assert.match(stderr, /^cns: reconnected to alpha; continuing$/m);
    // Piped stderr gets no progress line.
    assert.doesNotMatch(stderr, /\r|MiB/);
  };
  const parts = async (dir: string) => (await readdir(dir)).filter((name) => name.endsWith(".cns-part"));

  // Here to alpha: the link drops a third of the way.
  arm(8 * 1024 * 1024);
  const uploaded = await cli(client, ["cp", "big.bin", "alpha:"]);
  assert.equal(uploaded.code, 0, uploaded.stderr);
  reconnected(uploaded.stderr);
  await same(path.join(alpha.dir, "big.bin"));

  // Alpha to here, to a new name: no partial file is left beside it.
  arm(8 * 1024 * 1024);
  const downloaded = await cli(client, ["cp", "alpha:big.bin", "back.bin"]);
  assert.equal(downloaded.code, 0, downloaded.stderr);
  reconnected(downloaded.stderr);
  await same(path.join(client.dir, "back.bin"));
  assert.deepEqual(await parts(client.dir), []);

  // Alpha to beta, through here.
  arm(8 * 1024 * 1024);
  const across = await cli(client, ["cp", "alpha:big.bin", "beta:copied.bin"]);
  assert.equal(across.code, 0, across.stderr);
  reconnected(across.stderr);
  await same(path.join(beta.dir, "copied.bin"));

  // A link that stays down: the copy gives up, says what to run, and keeps what arrived.
  arm(8 * 1024 * 1024, Infinity);
  const gaveUp = await cli(client, ["cp", "alpha:big.bin", "again.bin"], { CNS_COPY_RETRY_MS: "1500" });
  assert.equal(gaveUp.code, 1, gaveUp.stderr);
  assert.match(gaveUp.stderr, /^The link to alpha did not come back within 2 seconds \(.+\)\. Run the same cns cp again: it continues from the partial copy\.$/m);
  const part = path.join(client.dir, ".again.bin.cns-part");
  const kept = (await stat(part)).size;
  assert.ok(kept > 0 && kept < big.length, `the partial copy holds part of the file: ${kept} bytes`);
  // Run again once alpha can be reached: it continues from the partial copy and renames it into place.
  refusing = false;
  const resumed = await cli(client, ["cp", "alpha:big.bin", "again.bin"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  await same(path.join(client.dir, "again.bin"));
  assert.deepEqual(await parts(client.dir), []);
});

test("cns cp over the local daemon's link continues after that link drops", { skip: !posix, timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-copy-lent-");
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  // At the default path, where cns cp finds the daemon that lends it its link.
  laptop.state = path.join(laptop.dir, ".cns", "daemon.json");
  const studioPort = await devices.up(studio);
  await devices.pair(studio, laptop, { hostGrants: "files" });
  // Laptop's daemon reaches studio through a proxy that cuts every connection once, after 8 MiB.
  let crossed = 0;
  let refusing = false;
  let connections = 0;
  let connectionsAtCut = 0;
  const sockets: net.Socket[] = [];
  const proxyPort = Number(await unusedPort("127.0.0.1"));
  const proxy = net.createServer((socket) => {
    if (refusing) { socket.destroy(); return; }
    connections++;
    const upstream = net.connect(Number(studioPort), "127.0.0.1");
    sockets.push(socket, upstream);
    const count = (chunk: Buffer) => {
      if ((crossed += chunk.length) <= 8 * 1024 * 1024 || refusing || crossed === Infinity) return;
      crossed = Infinity;
      connectionsAtCut = connections;
      refusing = true;
      for (const open of sockets.splice(0)) open.destroy();
      setTimeout(() => { refusing = false; }, 1200);
    };
    socket.on("data", count);
    upstream.on("data", count);
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(proxyPort, "127.0.0.1", resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); proxy.close(); });
  const record = path.join(laptop.dir, "peers", "studio");
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), addresses: [`ws://127.0.0.1:${proxyPort}`] }), { mode: 0o600 });
  await devices.up(laptop);
  const control = await connectControl(laptop.state);
  t.after(() => control.close());
  await settledLink(control, "studio");

  const big = randomBytes(24 * 1024 * 1024 + 7);
  await writeFile(path.join(laptop.dir, "big.bin"), big);
  crossed = 0;
  connections = 0;
  const copied = await devices.cli(laptop, ["cp", path.join(laptop.dir, "big.bin"), "studio:"]);
  // The copy went over the daemon's link: it dialed nothing of its own before the cut.
  assert.equal(connectionsAtCut, 0);
  assert.equal(copied.code, 0, copied.output);
  assert.match(copied.stderr, /^cns: the link to studio was lost; .*\ncns: reconnected to studio; continuing$/m);
  assert.ok(big.equals(await readFile(path.join(studio.dir, "big.bin"))), "studio has the file, byte for byte");
});
