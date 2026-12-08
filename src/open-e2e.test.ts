import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { FOLDER_PREFIX } from "./commands/open.js";
import { launchCli, TEST_TMP, unusedPort } from "./test-support.js";

// The opener is a script on PATH in place of xdg-open: on macOS and Windows, and in WSL, cns open would start a real app.
const linux = process.platform === "linux" && !process.env.WSL_DISTRO_NAME;

test("cns open copies a file from a paired device through its files grant and hands the copy to xdg-open", { skip: !linux, timeout: 60000 }, async (t) => {
  const root = await realpath(await mkdtemp(path.join(TEST_TMP, "cns-open-e2e-")));
  const cleanups: Array<() => Promise<unknown>> = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await rm(root, { recursive: true, force: true }); });
  const bin = path.join(root, "bin");
  const tmp = path.join(root, "tmp");
  const record = path.join(root, "opened.txt");
  await mkdir(bin);
  await mkdir(tmp);
  const app = path.join(root, "app.pid");
  // As gio or kde-open do, it starts the app and returns at once, the app still running.
  await writeFile(path.join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nsleep 20 &\necho $! > '${app}'\n`);
  await chmod(path.join(bin, "xdg-open"), 0o755);
  cleanups.push(async () => { try { process.kill(Number(await readFile(app, "utf8")), "SIGKILL"); } catch { /* Not started, or ended. */ } });
  // The files grant does not reach the configuration folder, so each device's files are in a home beside it, as ~ and ~/.cns are.
  const device = async (name: string) => {
    const dir = path.join(root, name);
    const config = path.join(dir, ".cns");
    await mkdir(config, { recursive: true, mode: 0o700 });
    return { env: { CNS_CONFIG_DIR: config, HOME: dir, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` }, state: path.join(config, "daemon.json"), dir };
  };
  const cli = async (dev: { env: Record<string, string> }, args: string[]) => {
    const child = launchCli(t, args, { env: dev.env });
    child.child.stdin.end();
    return { code: await child.exited, stdout: child.stdout, stderr: child.stderr };
  };
  const alpha = await device("alpha");
  const client = await device("client");
  const up = await cli(alpha, ["up", "--bind", "127.0.0.1", "--port", await unusedPort("127.0.0.1"), "--state", alpha.state]);
  assert.equal(up.code, 0, up.stderr);
  cleanups.push(() => cli(alpha, ["stop", "--state", alpha.state]));
  const inviting = launchCli(t, ["pair", "--yes", "--name", "client", "--grant", "files", "--state", alpha.state], { env: alpha.env });
  inviting.child.stdin.end();
  await inviting.waitFor("Invite: cns1:");
  const invite = /Invite: (cns1:[A-Za-z0-9_-]+)/.exec(inviting.stdout)![1]!;
  const accepted = await cli(client, ["pair", invite, "--yes", "--name", "alpha", "--request", "files", "--grant", "none"]);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(await inviting.exited, 0, inviting.stderr);

  await mkdir(path.join(alpha.dir, "docs"));
  await writeFile(path.join(alpha.dir, "docs", "report.pdf"), "%PDF-1.7 report", { mode: 0o755 });
  // With its output piped, as an agent or `| cat` reads it, cns ends with the opener, not the app.
  const started = performance.now();
  const opened = await cli(client, ["open", "alpha:docs/report.pdf"]);
  assert.equal(opened.code, 0, opened.stderr);
  assert.ok(performance.now() - started < 10_000, `cns open took ${Math.round(performance.now() - started)} ms`);
  const [folder] = (await readdir(tmp)).filter((name) => name.startsWith(FOLDER_PREFIX));
  const copy = path.join(tmp, folder!, "report.pdf");
  assert.equal(opened.stdout, `Copied alpha:${alpha.dir}/docs/report.pdf to ${copy}; the first cns open a day from now removes it.\n`);
  assert.equal(await readFile(record, "utf8"), `${copy}\n`);
  assert.equal(await readFile(copy, "utf8"), "%PDF-1.7 report");
  assert.equal((await stat(path.join(tmp, folder!))).mode & 0o777, 0o700);
  assert.equal((await stat(copy)).mode & 0o777, 0o600);

  // A type that may run as a program, a directory and a missing file are refused, with what to run instead.
  await writeFile(path.join(alpha.dir, "docs", "setup.sh"), "#!/bin/sh\n");
  const script = await cli(client, ["open", "alpha:docs/setup.sh"]);
  assert.equal(script.code, 1);
  assert.match(script.stderr, new RegExp(`may run as a program\\. To open it anyway, copy it here and open it yourself: cns cp alpha:${alpha.dir}/docs/setup.sh \\.`));
  const directory = await cli(client, ["open", "alpha:~"]);
  assert.equal(directory.code, 1);
  assert.match(directory.stderr, new RegExp(`alpha:${alpha.dir} is a directory; cns open opens one file\\. To copy the directory here: cns cp -r alpha:${alpha.dir} \\.`));
  const missing = await cli(client, ["open", "alpha:docs/nothing.pdf"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /nothing\.pdf: No such file or directory\. With cns completion loaded/);
  assert.equal((await readdir(tmp)).length, 1);

  // Without the files grant, the device refuses, and the message names the grant to give there.
  const revoked = await cli(alpha, ["peer", "revoke", "client", "files", "--state", alpha.state]);
  assert.equal(revoked.code, 0, revoked.stderr);
  const denied = await cli(client, ["open", "alpha:docs/report.pdf"]);
  assert.equal(denied.code, 4, denied.stderr);
  assert.match(denied.stderr, /Permission denied: files not granted to client\. To allow it, run on alpha: cns peer grant client files/);
  assert.equal((await readdir(tmp)).length, 1);
});
