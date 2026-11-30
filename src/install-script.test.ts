import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = readFileSync(path.join(ROOT, "scripts/install.sh"), "utf8");
const TAG = "v9.9.9";
const platform = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const ASSET = `cns-${TAG}-${platform}-${arch}.tar.gz`;

/** What the release workflow uploads: the script with the release's tag written in. */
function stamped(tag: string): string {
  const workflow = readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
  assert.match(workflow, /sed "s\/\^CNS_RELEASE=\\"\\"\\\$\/CNS_RELEASE=\\"\$TAG\\"\/" scripts\/install\.sh > install\.sh/);
  const text = SCRIPT.replace(/^CNS_RELEASE=""$/m, `CNS_RELEASE="${tag}"`);
  assert.notEqual(text, SCRIPT);
  return text;
}

/** A release of a stand-in cns, served as GitHub serves releases, that logs how it was started. */
async function fakeReleases(t: test.TestContext, sums?: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cns-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const build = path.join(dir, "build");
  mkdirSync(build);
  writeFileSync(path.join(build, "cns"), `#!/bin/sh\n[ "$1" = --version ] && { echo "9.9.9"; exit 0; }\nprintf '%s|%s|%s\\n' "$*" "\${CNS_TOKEN:-}" "\${CNS_NAME:-}" >> "$CNS_FAKE_LOG"\n`);
  chmodSync(path.join(build, "cns"), 0o755);
  assert.equal(spawnSync("tar", ["-czf", path.join(dir, ASSET), "-C", build, "cns"]).status, 0);
  const archive = readFileSync(path.join(dir, ASSET));
  const files: Record<string, string | Buffer> = {
    [`/download/${TAG}/${ASSET}`]: archive,
    [`/download/${TAG}/SHA256SUMS`]: sums ?? `${createHash("sha256").update(archive).digest("hex")}  ${ASSET}\n${"0".repeat(64)}  cns-${TAG}-other.tar.gz\n`,
  };
  const requested: string[] = [];
  const server: Server = createServer((request, response) => {
    requested.push(request.url ?? "");
    if (request.url === "/latest") { response.writeHead(302, { location: `/tag/${TAG}` }).end(); return; }
    if (request.url === `/tag/${TAG}`) { response.writeHead(200).end("release"); return; }
    const body = files[request.url ?? ""];
    response.writeHead(body === undefined ? 404 : 200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const log = path.join(dir, "started.log");
  const install = path.join(dir, "bin");
  const run = (script: string, env: Record<string, string> = {}) => new Promise<{ code: number | null; stderr: string; log: string }>((resolve) => {
    const child = spawn("sh", ["-s"], { env: { PATH: process.env.PATH, HOME: dir, CNS_RELEASES_URL: url, CNS_INSTALL_DIR: install, CNS_FAKE_LOG: log, ...env }, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => stderr += chunk);
    child.on("close", (code) => resolve({ code, stderr, log: existsSync(log) ? readFileSync(log, "utf8") : "" }));
    child.stdin.end(script);
  });
  return { run, cns: path.join(install, "cns"), requested };
}

test("the install script installs the latest release, checked against SHA256SUMS, and starts a sandbox from CNS_TOKEN", { skip: process.platform === "win32" }, async (t) => {
  const releases = await fakeReleases(t);
  const first = await releases.run(SCRIPT, { CNS_TOKEN: "cnsbot2:abc", CNS_NAME: "sb-1" });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, new RegExp(`Downloading ${ASSET}`));
  assert.match(first.stderr, /Installed cns 9\.9\.9 at .*\/bin\/cns/);
  assert.match(first.stderr, /is not on PATH/);
  assert.equal(first.log, "up|cnsbot2:abc|sb-1\n");
  assert.ok(releases.requested.includes("/latest"));
  // Again, as the script a release carries, without a token: it installs its own release over cns, and starts nothing.
  releases.requested.length = 0;
  const stampedRun = await releases.run(stamped(TAG));
  assert.equal(stampedRun.code, 0, stampedRun.stderr);
  assert.equal(stampedRun.log, first.log);
  assert.deepEqual(releases.requested, [`/download/${TAG}/${ASSET}`, `/download/${TAG}/SHA256SUMS`]);
});

test("the install script installs nothing that does not match its checksum, or a release that does not exist", { skip: process.platform === "win32" }, async (t) => {
  const tampered = await fakeReleases(t, `${"0".repeat(64)}  ${ASSET}\n`);
  const refused = await tampered.run(SCRIPT);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /does not match its checksum in SHA256SUMS\. Nothing was installed/);
  assert.ok(!existsSync(tampered.cns));
  const unlisted = await fakeReleases(t, `${"0".repeat(64)}  cns-${TAG}-other.tar.gz\n`);
  assert.match((await unlisted.run(SCRIPT)).stderr, /SHA256SUMS of v9\.9\.9 does not list/);
  const releases = await fakeReleases(t);
  const missing = await releases.run(SCRIPT, { CNS_VERSION: "1.0.0" });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Could not download .*\/download\/v1\.0\.0\/cns-v1\.0\.0-/);
  assert.match((await releases.run(SCRIPT, { CNS_VERSION: "latest" })).stderr, /CNS_VERSION is vlatest, not a version/);
  assert.ok(!existsSync(releases.cns));
});
