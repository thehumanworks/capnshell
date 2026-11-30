import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Cns } from "../sdk/typescript/index.js";
import { CLIENT, SPEC, sdkSpec } from "../scripts/build-sdk.js";
import { buildSdkPackage, PACKAGE_NAME } from "../scripts/build-sdk-package.js";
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

/** Node.js 20 or newer, the oldest the package says it runs on. */
function suitableNode(): string | undefined {
  const node = Bun.which("node");
  if (!node) return undefined;
  return Number(spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim().slice(1).split(".")[0]) >= 20 ? node : undefined;
}
const node = suitableNode();

/** A project with the package as npm installs it, in node_modules, and the types of Node.js beside it. */
async function projectWithPackage(t: TestContext): Promise<{ project: string; installed: string }> {
  const project = await mkdtemp(path.join(TEST_TMP, "cns-sdk-package-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const installed = path.join(project, "node_modules", ...PACKAGE_NAME.split("/"));
  await buildSdkPackage(installed);
  await mkdir(path.join(project, "node_modules/@types"), { recursive: true });
  await symlink(path.join(PROJECT_ROOT, "node_modules/@types/node"), path.join(project, "node_modules/@types/node"), "junction");
  await writeFile(path.join(project, "package.json"), JSON.stringify({ name: "uses-cns", private: true, type: "module" }));
  return { project, installed };
}

test("the npm package is the client compiled: it names its files, its types and no dependency", async (t) => {
  const { installed } = await projectWithPackage(t);
  const manifest = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"));
  const root = JSON.parse(await readFile(path.join(PROJECT_ROOT, "package.json"), "utf8")) as { version: string };
  assert.deepEqual([manifest.name, manifest.version, manifest.type], [PACKAGE_NAME, root.version, "module"]);
  assert.deepEqual(manifest.exports["."], { types: "./index.d.ts", default: "./index.js" });
  assert.deepEqual(manifest.publishConfig, { access: "public" }, "a scoped package is published as private without it");
  for (const name of ["dependencies", "peerDependencies", "optionalDependencies", "scripts"]) assert.equal(manifest[name], undefined, name);
  const modules = ["client", "index", "runtime", "types"];
  assert.deepEqual(manifest.files, ["README.md", ...modules.flatMap((name) => [`${name}.d.ts`, `${name}.js`])].sort());
  for (const file of manifest.files) await stat(path.join(installed, file));
  // Node.js loads a module by its file's name: each import names a file the package has, or Node.js's own.
  for (const file of manifest.files.filter((name: string) => name !== "README.md")) {
    const imports = [...(await readFile(path.join(installed, file), "utf8")).matchAll(/\bfrom "([^"]+)";$/gm)].map((match) => match[1]!);
    for (const name of imports) assert.ok(name.startsWith("node:") || manifest.files.includes(name.replace(/^\.\//, "")), `${file} imports ${name}`);
  }
  assert.match(await readFile(path.join(installed, "README.md"), "utf8"), new RegExp(`npm install ${PACKAGE_NAME}\\b`));
});

test("the npm package runs cns on Node.js, imported by its name", { skip: !posix || !node, timeout: 60000 }, async (t) => {
  const { project } = await projectWithPackage(t);
  const dir = await temporaryDevice(t);
  await writeFile(path.join(project, "main.js"), [
    `import { Cns, CliError, CliResult } from ${JSON.stringify(PACKAGE_NAME)};`,
    "const cns = new Cns(process.argv[2]);",
    "const identity = await cns.identity.exec({ json: true });",
    `const run = await cns.run.exec({ device: "studio", command: ["ls", "-la"] }, { cwd: "/tmp" });`,
    "const missing = await new Cns(`${process.argv[2]}-missing`).status.exec().catch((error) => error);",
    "console.log(JSON.stringify({ identity, ok: identity.ok, result: identity instanceof CliResult, run, missing: missing instanceof CliError && missing.message }));",
    "",
  ].join("\n"));
  const cns = await executable(dir, { CNS_CONFIG_DIR: dir, HOME: dir });
  const ran = spawnSync(node!, ["main.js", cns], { cwd: project, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  const said = JSON.parse(ran.stdout);
  assert.deepEqual([said.ok, said.result, said.identity.exitCode, said.identity.stderr], [true, true, 0, ""]);
  assert.match(JSON.parse(said.identity.stdout).fingerprint, /^[a-z2-7]{4}(-[a-z2-7]{4}){5}$/);
  assert.equal(said.run.exitCode, 1);
  assert.match(said.run.stderr, /^No paired device is saved as studio\b/);
  assert.equal(said.missing, `CLI binary not found: ${cns}-missing`);
});

test("the npm package's types reach a TypeScript project that resolves modules as Node.js does", { timeout: 60000 }, async (t) => {
  const { project } = await projectWithPackage(t);
  await writeFile(path.join(project, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2022", module: "NodeNext", lib: ["ES2022"], types: ["node"], strict: true, noEmit: true },
    files: ["main.ts"],
  }));
  const main = (lines: string[]) => writeFile(path.join(project, "main.ts"), [
    `import { Cns, type CliResult, type RunFlags } from ${JSON.stringify(PACKAGE_NAME)};`,
    "const cns = new Cns();",
    `const flags: RunFlags = { cwd: "/srv/app", tokenFile: "token" };`,
    `export const result: Promise<CliResult> = cns.run.exec({ device: "studio", command: ["ls"] }, flags);`,
    ...lines, "",
  ].join("\n"));
  const check = () => spawnSync(process.execPath, [path.join(PROJECT_ROOT, "node_modules/typescript/bin/tsc"), "-p", project], { cwd: project, encoding: "utf8" });
  await main([`export const peers = cns.peer.list.exec({ json: true });`]);
  const sound = check();
  assert.equal(sound.status, 0, sound.stdout + sound.stderr);
  // The types are the commands' own, not `any`: an option cns run does not have is refused.
  await main([`cns.run.exec({ device: "studio" }, { colour: true });`]);
  const wrong = check();
  assert.notEqual(wrong.status, 0, wrong.stdout + wrong.stderr);
  assert.match(wrong.stdout, /main\.ts\(5,\d+\): error TS2353: .*'colour' does not exist in type 'RunFlags'/);
});
