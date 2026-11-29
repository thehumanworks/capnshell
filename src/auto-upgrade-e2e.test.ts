import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { readAuditLog } from "./audit.js";
import { AutoUpgrader, readAuto, setAuto } from "./auto-upgrade.js";
import { connectControl } from "./commands/daemon.js";
import { CNS_VERSION } from "./version.js";
import { cliInvocation, cnsAs, testDevices } from "./test-support.js";

// The daily check against a real daemon and the real restart worker: the daemon starts on a copy of
// this source that says it is 2.7.0, a stand-in plays mise, and the cns it "installs" is this one.
// The check runs in this process with the clock and the release feed of the test, and the daemon
// that the restart brings up records how it went. The stand-ins are sh scripts, so not on Windows.

const sh = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

async function script(file: string, body: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

async function daemonAt(state: string): Promise<{ pid: number; version?: string; findsMise?: boolean }> {
  const control = await connectControl(state);
  try { const { pid, version, findsMise } = await control.remote.status(); return { pid, ...version ? { version } : {}, findsMise }; } finally { control.close(); }
}

test("the daily check upgrades this device's daemon through mise and the restart worker, and the daemon that comes back records it", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
  const devices = await testDevices(t, "cns-auto-upgrade-");
  const studio = await devices.device("studio");
  const old = await cnsAs(devices.root, "2.7.0");
  const tools = path.join(devices.root, "studio-tools");
  const fresh = await script(path.join(tools, "installs", "github-thehumanworks-capnshell", CNS_VERSION, "cns"), `exec ${[cliInvocation([]).file, ...cliInvocation([]).args].map(sh).join(" ")} "$@"`);
  const miseLog = path.join(tools, "mise.log");
  await writeFile(miseLog, "");
  // What mise 2026.11.14 prints, cut to what cns reads: the copy of cns that the daemon runs is MISE_TOOL's 2.7.0.
  const listing = { "github:thehumanworks/capnshell": [{ version: "2.7.0", install_path: path.dirname(path.dirname(old[1]!)), source: { type: "mise.toml", path: path.join(studio.dir, ".config", "mise", "config.toml") } }] };
  const mise = await script(path.join(tools, "bin", "mise"), [
    `echo "$*" >> ${sh(miseLog)}`,
    `case "$1" in`,
    `  --version) echo '2026.11.14 linux-x64 (2026-11-24)' ;;`,
    `  ls) echo ${sh(JSON.stringify(listing))} ;;`,
    `  tool) echo '{ "backend": "github:thehumanworks/capnshell" }' ;;`,
    `  use) ;;`,
    `  which) echo ${sh(fresh)} ;;`,
    `  *) exit 2 ;;`,
    `esac`,
  ].join("\n"));
  await devices.up(studio, undefined, old);
  const before = await daemonAt(studio.state);
  assert.equal(before.version, "2.7.0");

  // This process acts as the daemon's check would, on the studio device's files, with mise first on the PATH its steps get.
  const saved = { CNS_CONFIG_DIR: process.env.CNS_CONFIG_DIR, HOME: process.env.HOME, PATH: process.env.PATH };
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  Object.assign(process.env, { CNS_CONFIG_DIR: studio.dir, HOME: studio.dir, PATH: `${path.dirname(mise)}:${process.env.PATH}` });
  const noon = new Date(new Date().setHours(12, 0, 0, 0)).getTime();
  setAuto(true, noon - 2 * 24 * 60 * 60_000);
  const said: string[] = [];
  const checker = new AutoUpgrader({ state: studio.state, say: (line) => said.push(line), audit: () => {} }, {
    now: () => noon, version: "2.7.0", executable: old[1]!, latest: async () => CNS_VERSION, findMise: () => mise,
  });
  await checker.check();
  checker.stop();
  const log = async () => { try { return await readFile(path.join(studio.dir, "restart.log"), "utf8"); } catch (error) { return String(error); } };
  assert.equal(await readFile(miseLog, "utf8"), `--version\nls --installed --json\ntool github:thehumanworks/capnshell --json\nuse -g github:thehumanworks/capnshell@${CNS_VERSION}\nwhich cns --tool github:thehumanworks/capnshell@${CNS_VERSION}\n`);
  assert.ok(said.some((line) => line.includes("restarting the daemon on it through the restart worker")), said.join("\n"));

  // The daemon on the new cns comes up and says how it went, in the setting and the audit log.
  for (const deadline = Date.now() + 30000; readAuto()?.last?.outcome !== "upgraded"; await new Promise((resolve) => setTimeout(resolve, 200))) {
    if (Date.now() > deadline) assert.fail(`No daemon recorded the upgrade: ${JSON.stringify(readAuto())}\n${said.join("\n")}\nThe restart's log:\n${await log()}`);
  }
  const after = await daemonAt(studio.state);
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.version, CNS_VERSION);
  // The restart worker ran with mise first on the PATH, and the daemon it brought up says it finds it.
  assert.equal(after.findsMise, true);
  const settings = readAuto()!;
  assert.deepEqual([settings.last?.from, settings.last?.to, settings.pending], ["2.7.0", CNS_VERSION, undefined]);
  // The daemon that restarted writes the end; the check in this process wrote its start to its own log.
  const entries = readAuditLog().filter((entry) => entry.action === "upgrade");
  assert.deepEqual(entries.map((entry) => [entry.peer, entry.outcome, entry.target]), [["this device", "upgraded", `cns 2.7.0 to ${CNS_VERSION}`]]);
  const status = await devices.cli(studio, ["upgrade", "--auto", "status", "--state", studio.state]);
  assert.equal(status.code, 0, status.output);
  assert.match(status.stdout, new RegExp(`^Last check: +.*, upgraded from cns 2\\.7\\.0 to ${CNS_VERSION.replaceAll(".", "\\.")}\\.$`, "m"));
  assert.doesNotMatch(status.stdout, /does not upgrade itself|No mise/);
  const summary = await devices.cli(studio, ["status", "--state", studio.state]);
  assert.equal(summary.code, 0, summary.output);
  assert.match(summary.stdout, new RegExp(`^Auto-upgrade: on, last check on \\d{4}-\\d\\d-\\d\\d: upgraded to ${CNS_VERSION.replaceAll(".", "\\.")}\\. cns upgrade --auto status says more\\.$`, "m"));
});
