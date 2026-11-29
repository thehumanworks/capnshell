import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Cns } from "../sdk/typescript/index.js";
import { CLIENT, SPEC, sdkSpec } from "../scripts/build-sdk.js";
import { specs } from "./cli-kit.js";
import { createCli } from "./cli-program.js";
import { makePrivateDirectory } from "./config.js";
import { cliInvocation, PROJECT_ROOT, TEST_TMP, testDevices } from "./test-support.js";

// sdk/ is generated on Linux or macOS, and its client runs cns as one executable.
const posix = process.platform !== "win32";

/**
 * cns as a client is given it, one executable: a script that runs this cns with `env`, and
 * without the variables that stand in for options.
 */
async function executable(dir: string, env: Record<string, string>): Promise<string> {
  const quoted = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`;
  const { file, args } = cliInvocation([]);
  const script = path.join(dir, "cns-for-sdk");
  await writeFile(script, [
    "#!/bin/sh", "unset CNS_BIND CNS_PORT CNS_CWD CNS_KEY CNS_KITTY_KEYS CNS_TOKEN",
    ...Object.entries(env).map(([name, value]) => `export ${name}=${quoted(value)}`),
    `exec ${[file, ...args].map(quoted).join(" ")} "$@"`, "",
  ].join("\n"), { mode: 0o755 });
  return script;
}

async function temporaryDevice(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(TEST_TMP, "cns-sdk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  makePrivateDirectory(dir);
  return dir;
}

test("sdk/ is generated from the commands cns has now", { skip: !posix }, async () => {
  const again = "sdk/ is out of date: nix develop -c bun run build:sdk";
  assert.equal(await readFile(path.join(PROJECT_ROOT, SPEC), "utf8"), await sdkSpec(), again);
  // A class for each command a client may call, named by the command's whole path.
  const client = await readFile(path.join(PROJECT_ROOT, CLIENT, "client.ts"), "utf8");
  const classes = [...client.matchAll(/^export class (\w+) \{$/gm)].map((match) => match[1]!);
  const root = createCli();
  const hidden = specs(root).filter((command) => command.unlisted).map((command) => command.path.join(" "));
  const callable = specs(root).filter((command) => !hidden.some((path) => command.path.join(" ") === path || command.path.join(" ").startsWith(`${path} `)));
  const named = callable.map((command) => command.path.length === 1 ? "Cns" : command.path.slice(1).map((word) => word[0]!.toUpperCase() + word.slice(1)).join(""));
  assert.deepEqual([...classes].sort(), [...named].sort(), again);
  assert.equal(new Set(classes).size, classes.length);
});

test("the generated client runs cns: each command by its path, its options before its operands", { skip: !posix }, async (t) => {
  const dir = await temporaryDevice(t);
  const cns = new Cns(await executable(dir, { CNS_CONFIG_DIR: dir, HOME: dir }));
  const identity = await cns.identity.exec({ json: true });
  assert.deepEqual([identity.ok, identity.exitCode], [true, 0], identity.stderr);
  assert.match(JSON.parse(identity.stdout).fingerprint, /^[a-z2-7]{4}(-[a-z2-7]{4}){5}$/);
  // Two commands named list, under two commands: each its own class.
  assert.deepEqual(JSON.parse((await cns.peer.list.exec({ json: true })).stdout), []);
  assert.deepEqual(JSON.parse((await cns.mesh.list.exec({ name: undefined }, { json: true })).stdout), []);
  assert.match((await cns.completion.exec({ shell: "bash" })).stdout, /^_cns\(\) \{$/m);
  // cns run's command goes after --, which the client writes: without it cns asks for the --, and
  // with the options after it they would be the remote command's.
  const run = await cns.run.exec({ device: "studio", command: ["ls", "-la"] }, { cwd: "/tmp", noStdin: true });
  assert.deepEqual([run.exitCode, run.stdout], [1, ""]);
  assert.match(run.stderr, /^No paired device is saved as studio\b/);
  // cns shell without a command gets no -- at all: alone, the -- would be an empty command.
  assert.match((await cns.shell.exec({ device: "studio" }, { name: "work" })).stderr, /^No paired device is saved as studio\b/);
  // An option's value that starts with a dash stays that option's value.
  assert.match((await cns.shell.exec({ device: "studio" }, { command: "-v; ls" })).stderr, /^No paired device is saved as studio\b/);
  // The option every command reads is passed to any of them.
  const token = await cns.peer.list.exec({ tokenFile: path.join(dir, "no-such-token") });
  assert.equal(token.ok, false);
  assert.match(token.stderr, /^Cannot read --token-file\./);
  // A command line cns cannot read is a result, with cns's words for it, not an exception.
  const wrong = await cns.upgrade.exec({}, { auto: "sometimes" as "on" });
  assert.deepEqual([wrong.exitCode, wrong.stdout], [1, ""]);
  assert.match(wrong.stderr, /^error: option '-A, --auto <mode>' argument 'sometimes' is invalid\. Allowed choices are on, off, status\./);
});

test("the generated client runs a command on a paired device and returns its output and status", { skip: !posix, timeout: 60000 }, async (t) => {
  const devices = await testDevices(t, "cns-sdk-e2e-");
  const studio = await devices.device("studio");
  const laptop = await devices.device("laptop");
  await devices.up(studio);
  await devices.pair(studio, laptop);
  const cns = new Cns(await executable(laptop.dir, laptop.env));
  const peers = JSON.parse((await cns.peer.list.exec({ json: true })).stdout) as Array<{ name: string }>;
  assert.deepEqual(peers.map((peer) => peer.name), ["studio"]);
  // The words after -- are the remote shell's, dashes and all; the options before them are cns's.
  const listed = await cns.run.exec({ device: "studio", command: ["printf", "'%s\\n'", "-n", "--cwd"] }, { cwd: studio.dir, timeout: "20000" });
  assert.deepEqual([listed.exitCode, listed.stdout, listed.stderr], [0, "-n\n--cwd\n", ""]);
  const where = await cns.run.exec({ command: ["pwd; exit 7"] }, { device: "studio", cwd: studio.dir });
  assert.deepEqual([where.ok, where.exitCode, where.stdout], [false, 7, `${studio.dir}\n`]);
  // The client gives the command no input: one that reads its input sees the end at once.
  const read = await cns.run.exec({ device: "studio", command: ["cat; echo done"] });
  assert.deepEqual([read.exitCode, read.stdout], [0, "done\n"]);
});
