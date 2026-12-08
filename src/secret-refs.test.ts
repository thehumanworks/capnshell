import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { olderThan, setup } from "./commands/secret-cli.js";
import { boundEnv } from "./commands/secret-refs.js";
import { makePrivateDirectory } from "./config.js";
import { InjectRun, temporaryFile } from "./inject-file.js";
import { readMesh } from "./mesh.js";
import { binding, secretVariables, UnresolvedReference } from "./refs.js";
import { keepSecret, sealSecret } from "./secrets.js";
import { cliEnvironment, cliInvocation } from "./test-support.js";

/**
 * --env and --env-file, cns secret inject, import and list --older-than, run as cns runs them,
 * on one device with a mesh of its own and fake values. The scenarios of specs/refs.qnt and
 * specs/inject.qnt are here as tests of the real commands, each named after its scenario.
 */

const GITHUB_PAT = "ghp-fake-0001";
const NPM_PUBLISH = "npm-fake-0002";
const UNRELATED = "unrelated-fake-0003";

let root: string;
let config: string;
let work: string;

/** Run cns here, in the folder `work`, with this test's configuration. */
function cns(args: string[], input = "") {
  const { file, args: words } = cliInvocation(args);
  const result = spawnSync(file, words, { cwd: work, input, encoding: "utf8", env: cliEnvironment({ CNS_CONFIG_DIR: config, HOME: root }) });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** `use` with this test's configuration directory, as the commands' own code reads it. */
async function inConfig<T>(use: () => Promise<T> | T): Promise<T> {
  const saved = { dir: process.env.CNS_CONFIG_DIR, exitCode: process.exitCode };
  process.env.CNS_CONFIG_DIR = config;
  try { return await use(); } finally {
    if (saved.dir === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved.dir;
    // What a refused run sets for cns's exit is not this test process's.
    // Bun keeps an exit code set to undefined, so 0 stands for none.
    process.exitCode = saved.exitCode ?? 0;
  }
}

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "cns-secret-refs-"));
  config = path.join(root, "config");
  work = path.join(root, "work");
  makePrivateDirectory(config);
  mkdirSync(work);
  expect(cns(["mesh", "create", "home"]).code).toBe(0);
  for (const [name, value] of [["GITHUB_PAT", GITHUB_PAT], ["NPM_PUBLISH", NPM_PUBLISH], ["UNRELATED", UNRELATED]]) {
    const set = cns(["secret", "set", `home:${name}`], `${value}\n`);
    expect(set.code, set.stderr).toBe(0);
  }
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const show = `printf '%s|%s|%s|%s' "\${GH_TOKEN-unset}" "\${NPM_TOKEN-unset}" "\${GITHUB_PAT-unset}" "\${UNRELATED-unset}"`;
/** What a secret's value shows as in the output (ADR 0027). */
const M = "<concealed by cns>";
/** The two tokens without their first word, which is no secret's value: shows which secret each variable got. */
const ends = `printf '%s|%s' "\${GH_TOKEN#ghp-}" "\${NPM_TOKEN#npm-}"`;

// The commands here are Bash's; on Windows PowerShell runs them.
describe.skipIf(process.platform === "win32")("--env and --env-file on cns secret run (specs/refs.qnt)", () => {
  test("twoReferencesStart: the command gets both, under the names given", () => {
    const run = cns(["secret", "run", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--env", "NPM_TOKEN=cns://home/NPM_PUBLISH", "--", show]);
    expect([run.code, run.stdout, run.stderr]).toEqual([0, `${M}|${M}|unset|unset`, ""]);
    const which = cns(["secret", "run", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--env", "NPM_TOKEN=cns://home/NPM_PUBLISH", "--", ends]);
    expect([which.code, which.stdout]).toEqual([0, "fake-0001|fake-0002"]);
  });

  test("onlyTheNamedSecret: no other secret reaches the command", () => {
    const run = cns(["secret", "run", "--env", "NPM_TOKEN=cns://home/NPM_PUBLISH", "--", `${show}; env | grep -c fake-000 || true`]);
    expect([run.code, run.stdout]).toEqual([0, `unset|${M}|unset|unset1\n`]);
  });

  test("a literal is shown as printed, beside a secret's value, which is concealed", () => {
    const run = cns(["secret", "run", "--env", "LOG_LEVEL=verbose-debug", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--",
      `printf '%s|%s|%s' "$LOG_LEVEL" "$GH_TOKEN" verbose-debug`]);
    expect([run.code, run.stdout, run.stderr]).toEqual([0, `verbose-debug|${M}|verbose-debug`, ""]);
  });

  test("a later literal leaves a variable no secret to conceal, and a later reference makes it one", () => {
    writeFileSync(path.join(work, "order.env"), "GH_TOKEN=cns://home/GITHUB_PAT\nNPM_TOKEN=plain-npm-token\n");
    const replaced = cns(["secret", "run", "--env-file", "order.env", "--env", "GH_TOKEN=plain-gh-token", "--env", "NPM_TOKEN=cns://home/NPM_PUBLISH", "--", show]);
    expect([replaced.code, replaced.stdout]).toEqual([0, `plain-gh-token|${M}|unset|unset`]);
    // The file alone: its reference is concealed, its literal shown.
    const kept = cns(["secret", "run", "--env-file", "order.env", "--", show]);
    expect([kept.code, kept.stdout]).toEqual([0, `${M}|plain-npm-token|unset|unset`]);
    const twice = (first: string, second: string) => secretVariables([binding("A", first, "test"), binding("A", second, "test"), binding("B", "b", "test")]);
    expect([twice("cns://home/X", "literal"), twice("literal", "cns://home/X"), twice("cns://home/X", "cns://home/Y")]).toEqual([[], ["A"], ["A"]]);
  });

  test("oneMissingFailsAll: nothing starts, exit status 2, and the message names the reference and no value", () => {
    const marker = path.join(root, "started");
    const run = cns(["secret", "run", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--env", "NPM_TOKEN=cns://home/MISSING", "--", `touch '${marker}'`]);
    expect(run.code).toBe(2);
    expect(existsSync(marker)).toBe(false);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("cns://home/MISSING (--env NPM_TOKEN) does not resolve: this device holds no secret MISSING in home. cns secret list home shows the ones here. Nothing was started.");
    for (const value of [GITHUB_PAT, NPM_PUBLISH, UNRELATED]) expect(run.stderr.includes(value)).toBe(false);
  });

  test("a reference that is not one, to a mesh this device is not in, fails the same way", () => {
    for (const [binding, message] of [
      ["GH_TOKEN=cns://home", "--env GH_TOKEN: cns://home is not a reference to a mesh secret: write cns://MESH/NAME, such as cns://home/GITHUB_PAT. Nothing was started."],
      ["GH_TOKEN=cns://work/GITHUB_PAT", "cns://work/GITHUB_PAT (--env GH_TOKEN) does not resolve: this device has no mesh named work. cns mesh list shows its meshes. Nothing was started."],
    ]) {
      const run = cns(["secret", "run", "--env", binding!, "--", "true"]);
      expect([run.code, run.stderr.trim()]).toEqual([2, message!]);
    }
  });

  test("duplicateTakesLater: --env wins over --env-file, and a later line over an earlier one", () => {
    writeFileSync(path.join(work, ".env.tpl"), "# safe to commit\nGH_TOKEN=cns://home/GITHUB_PAT\nNPM_TOKEN=x\nexport NPM_TOKEN='cns://home/NPM_PUBLISH'\n");
    const fromFile = cns(["secret", "run", "--env-file", ".env.tpl", "--", show]);
    expect([fromFile.code, fromFile.stdout]).toEqual([0, `${M}|${M}|unset|unset`]);
    expect(cns(["secret", "run", "--env-file", ".env.tpl", "--", ends]).stdout).toBe("fake-0001|fake-0002");
    const overridden = cns(["secret", "run", "--env-file", ".env.tpl", "--env", "GH_TOKEN=y", "--", show]);
    expect([overridden.code, overridden.stdout]).toEqual([0, `y|${M}|unset|unset`]);
  });

  test("an env file is read by cns's own reader: nothing in it runs, and a line it cannot read names the line", () => {
    const marker = path.join(root, "expanded");
    writeFileSync(path.join(work, "run.env"), `GH_TOKEN=$(touch '${marker}')\nNPM_TOKEN=\`touch '${marker}'\`\n`);
    const run = cns(["secret", "run", "--env-file", "run.env", "--", show]);
    expect([run.code, run.stdout]).toEqual([0, `$(touch '${marker}')|\`touch '${marker}'\`|unset|unset`]);
    expect(existsSync(marker)).toBe(false);
    writeFileSync(path.join(work, "broken.env"), `A=1\n${GITHUB_PAT}\n`);
    const broken = cns(["secret", "run", "--env-file", "broken.env", "--", "true"]);
    expect([broken.code, broken.stderr.trim()]).toEqual([1, "broken.env, line 2: is not NAME=VALUE, a # comment or a blank line."]);
  });

  test("--env and --env-file do not go with --only or --exclude", () => {
    const run = cns(["secret", "run", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--exclude", "UNRELATED", "--", "true"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("--env and --env-file name every variable the command gets, so they do not go with --exclude.");
  });

  test("literalOnlyStartsWhileLocked, referenceWhileLockedFails, lockAfterResolvingFails", async () => {
    await inConfig(async () => {
      expect(await boundEnv({ env: ["GH_TOKEN=x"] }, "run", () => true)).toEqual({ GH_TOKEN: "x" });
      const locked = await boundEnv({ env: ["GH_TOKEN=cns://home/GITHUB_PAT"] }, "run", () => true).catch((error: unknown) => error as Error);
      expect(locked).toBeInstanceOf(UnresolvedReference);
      expect((locked as Error).message).toBe("cns://home/GITHUB_PAT (--env GH_TOKEN) does not resolve: secrets are locked on this device. Nothing was started. Run: cns secret unlock.");
      expect(process.exitCode).toBe(2);
      // The lock lands after the last reference resolved: the start's own check stops the run.
      let asked = 0;
      await expect(boundEnv({ env: ["GH_TOKEN=cns://home/GITHUB_PAT"] }, "run", () => ++asked > 1))
        .rejects.toThrow("secrets were locked on this device before the command started. Nothing was started.");
      expect(asked).toBe(2);
    });
  });
});

describe("cns run DEVICE --env refuses what it cannot keep", () => {
  test("with --all, and with a queued command, which is kept on disk", () => {
    const all = cns(["run", "--all", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--", "true"]);
    expect([all.code, all.stderr.trim()]).toEqual([1, "--env gives its values to each device: name them, as in cns run studio,nas --env VAR=cns://MESH/NAME -- command, rather than --all."]);
    const queued = cns(["run", "studio", "--when-online", "--env-file", ".env.tpl", "--", "true"]);
    expect(queued.code).toBe(1);
    expect(queued.stderr).toContain("--env-file does not go with --when-online or --at");
  });
});

const TEMPLATE = "{\"token\": \"{{ cns://home/GITHUB_PAT }}\", \"npm\": \"{{cns://home/NPM_PUBLISH}}\", \"again\": \"{{ cns://home/GITHUB_PAT }}\", \"theirs\": \"{{ name }}\"}\n";
const FILLED = `{"token": "${GITHUB_PAT}", "npm": "${NPM_PUBLISH}", "again": "${GITHUB_PAT}", "theirs": "{{ name }}"}\n`;
const modeOf = (file: string) => statSync(file).mode & 0o777;
const posix = process.platform !== "win32";

describe("cns secret inject (specs/inject.qnt)", () => {
  const target = () => path.join(work, "config.json");
  const inject = (...extra: string[]) => cns(["secret", "inject", "-i", "config.tpl", "-o", "config.json", ...extra]);
  beforeAll(() => writeFileSync(path.join(work, "config.tpl"), TEMPLATE));

  test("to stdout: each reference becomes its value, and the rest stays as it was", () => {
    const run = cns(["secret", "inject", "-i", "config.tpl"]);
    expect([run.code, run.stdout, run.stderr]).toEqual([0, FILLED, ""]);
  });

  test("firstInjectCreates, then secondInjectReplacesItsOwn", () => {
    const first = inject();
    expect([first.code, first.stdout]).toEqual([0, `Wrote config.json (2 secrets, ${posix ? "mode 0600" : "readable by your user alone"}).\n`]);
    expect(readFileSync(target(), "utf8")).toBe(FILLED);
    if (posix) expect(modeOf(target())).toBe(0o600);
    expect(existsSync(temporaryFile(target()))).toBe(false);
    const second = inject();
    expect(second.code).toBe(0);
    expect(readFileSync(target(), "utf8")).toBe(FILLED);
  });

  test("userEditRefused: an edit since is kept, and the message says why", () => {
    appendFileSync(target(), "// mine\n");
    const run = inject();
    expect([run.code, run.stderr.trim()]).toEqual([1, "config.json changed since cns secret inject wrote it. Nothing was written. To replace it all the same: cns secret inject -i config.tpl -o config.json --force."]);
    expect(readFileSync(target(), "utf8")).toBe(`${FILLED}// mine\n`);
    expect(existsSync(temporaryFile(target()))).toBe(false);
  });

  test("forceReplaces, also after an edit", () => {
    expect(inject("--force").code).toBe(0);
    expect(readFileSync(target(), "utf8")).toBe(FILLED);
    appendFileSync(target(), "// mine\n");
    expect(inject("--force").code).toBe(0);
    expect(readFileSync(target(), "utf8")).toBe(FILLED);
  });

  test("foreignFileRefused: a file inject did not write keeps its content and mode", () => {
    writeFileSync(path.join(work, "theirs.json"), "theirs\n");
    chmodSync(path.join(work, "theirs.json"), 0o644);
    const run = cns(["secret", "inject", "-i", "config.tpl", "-o", "theirs.json"]);
    expect([run.code, run.stderr.trim()]).toEqual([1, "theirs.json is there already, and cns secret inject did not write it. Nothing was written. To replace it: cns secret inject -i config.tpl -o theirs.json --force."]);
    expect(readFileSync(path.join(work, "theirs.json"), "utf8")).toBe("theirs\n");
    if (posix) expect(modeOf(path.join(work, "theirs.json"))).toBe(0o644);
  });

  test("missingReferenceWritesNothing: exit status 2, no file and no temporary file", () => {
    writeFileSync(path.join(work, "missing.tpl"), "a={{ cns://home/GITHUB_PAT }}\nb={{ cns://home/MISSING }}\n");
    const run = cns(["secret", "inject", "-i", "missing.tpl", "-o", "missing.json"]);
    expect([run.code, run.stdout, run.stderr.trim()]).toEqual([2, "", "cns://home/MISSING (the template) does not resolve: this device holds no secret MISSING in home. cns secret list home shows the ones here. Nothing was written."]);
    expect(existsSync(path.join(work, "missing.json")) || existsSync(temporaryFile(path.join(work, "missing.json")))).toBe(false);
    writeFileSync(path.join(work, "malformed.tpl"), "a=1\nb={{ cns://home/no-such-name }}\n");
    const malformed = cns(["secret", "inject", "-i", "malformed.tpl"]);
    expect([malformed.code, malformed.stdout, malformed.stderr.trim()]).toEqual([2, "", "malformed.tpl, line 2: cns://home/no-such-name is not a reference to a mesh secret: write cns://MESH/NAME, such as cns://home/GITHUB_PAT. Nothing was written."]);
  });

  test("crashAfterTempLeavesTarget: the next run removes the leftover and writes its own", async () => {
    const file = path.join(work, "crash.json");
    writeFileSync(file, "old\n");
    await inConfig(() => {
      const run = new InjectRun(file, true);
      run.resolve(Buffer.from(FILLED));
      run.writeTemp();
      run.close(); // The process ends here.
    });
    expect(readFileSync(file, "utf8")).toBe("old\n");
    expect(existsSync(temporaryFile(file))).toBe(true);
    if (posix) expect(modeOf(temporaryFile(file))).toBe(0o600);
    expect(cns(["secret", "inject", "-i", "config.tpl", "-o", "crash.json", "--force"]).code).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(FILLED);
    expect(existsSync(temporaryFile(file))).toBe(false);
  });

  test("crashBeforeNoteRefuses: a file renamed into place but never noted needs --force", async () => {
    const file = path.join(work, "unnoted.json");
    expect(cns(["secret", "inject", "-i", "config.tpl", "-o", "unnoted.json"]).code).toBe(0);
    await inConfig(() => {
      const run = new InjectRun(file, false);
      run.resolve(Buffer.from(`${FILLED} `));
      run.writeTemp();
      run.finishTemp();
      run.renameOver();
      run.close(); // The process ends before the note.
    });
    const next = cns(["secret", "inject", "-i", "config.tpl", "-o", "unnoted.json"]);
    expect(next.code).toBe(1);
    expect(next.stderr).toContain("unnoted.json changed since cns secret inject wrote it.");
  });

  test("editBetweenRenameAndNote: the note is the file inject wrote, so the user's edit is not taken for it", async () => {
    const file = path.join(work, "raced.json");
    await inConfig(() => {
      const run = new InjectRun(file, false);
      run.resolve(Buffer.from(FILLED));
      run.writeTemp();
      run.finishTemp();
      run.renameOver();
      appendFileSync(file, "// the user's, a moment after\n");
      run.note();
    });
    const next = cns(["secret", "inject", "-i", "config.tpl", "-o", "raced.json"]);
    expect(next.code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(`${FILLED}// the user's, a moment after\n`);
  });

  test("a template is never its own output, and a folder is not replaced", () => {
    expect(cns(["secret", "inject", "-i", "config.tpl", "-o", "./config.tpl"]).stderr).toContain("The result would replace the template.");
    mkdirSync(path.join(work, "folder"));
    const run = cns(["secret", "inject", "-i", "config.tpl", "-o", "folder", "--force"]);
    expect([run.code, run.stderr.trim()]).toEqual([1, `folder is a folder. Name the file to write in it: cns secret inject -i config.tpl -o ${path.join("folder", "FILE")}.`]);
  });
});

describe("cns secret import", () => {
  const ENV = "AWS_ACCESS_KEY_ID=AKIA-fake\nAWS_SECRET_ACCESS_KEY=\"fake/secret\"\nAWS_REGION=eu-west-1\nOTHER=$(id)\nEMPTY=\nbad-name=x\n";
  beforeAll(() => writeFileSync(path.join(work, ".env"), ENV));

  test("--only sets the variables it names, prints names and a count, never a value, and leaves the file", () => {
    const run = cns(["secret", "import", ".env", "--only", "AWS_*"]);
    expect(run.code).toBe(0);
    expect(run.stdout.split("\n").slice(0, 4)).toEqual([
      "Set AWS_ACCESS_KEY_ID", "Set AWS_SECRET_ACCESS_KEY", "Set AWS_REGION",
      "Set 3 secrets on home, readable by every member of home, now and later. .env was not changed.",
    ]);
    for (const value of ["AKIA-fake", "fake/secret", "eu-west-1"]) expect(run.stdout.includes(value) || run.stderr.includes(value)).toBe(false);
    expect(readFileSync(path.join(work, ".env"), "utf8")).toBe(ENV);
    const got = cns(["secret", "get", "home:AWS_SECRET_ACCESS_KEY"]);
    expect(got.stdout).toBe("fake/secret");
  });

  test("names and values cns secret set would refuse are named and left out; the rest are set, with exit status 1", () => {
    const run = cns(["secret", "import", ".env", "--exclude", "AWS_SECRET_*,AWS_ACCESS_KEY_ID"]);
    expect(run.code).toBe(1);
    expect(run.stdout.split("\n").slice(0, 3)).toEqual(["Changed AWS_REGION", "Set OTHER", "Set 2 secrets on home, readable by every member of home, now and later. 2 not set. .env was not changed."]);
    expect(run.stderr.trim().split("\n")).toEqual([
      "Not set: EMPTY (.env, line 5): its value is empty.",
      "Not set: bad-name (.env, line 6): a secret's name has letters, digits and underscores, up to 128, and does not start with a digit.",
    ]);
    // Imported as written: nothing in the file is run or expanded.
    expect(cns(["secret", "get", "home:OTHER"]).stdout).toBe("$(id)");
  });

  test("--only that names no variable sets nothing", () => {
    const run = cns(["secret", "import", ".env", "--only", "GCP_*"]);
    expect([run.code, run.stderr.trim()]).toEqual([1, "--only GCP_* names no variable of .env. Nothing was set."]);
  });
});

describe("cns secret list --older-than", () => {
  test("only the secrets whose current version was set longer ago, in the table and in --json", async () => {
    await inConfig(async () => {
      const identity = await setup();
      const state = readMesh("home")!;
      const setAt = new Date(Date.now() - 100 * 86_400_000).toISOString();
      keepSecret(sealSecret(identity, { mesh: "home", admin: state.admin, name: "OLD_KEY", version: 1, setAt }, Buffer.from("old-fake")));
    });
    const json = cns(["secret", "list", "--older-than", "90d", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout).map((row: { name: string }) => row.name)).toEqual(["OLD_KEY"]);
    const table = cns(["secret", "list", "--older-than", "90d"]);
    expect(table.stdout.split("\n").filter(Boolean).map((line) => line.split(/\s+/)[1])).toEqual(["NAME", "OLD_KEY"]);
    const none = cns(["secret", "list", "--older-than", "200d"]);
    expect([none.code, none.stdout, none.stderr.trim()]).toEqual([0, "", "No secret here was set more than 200d ago."]);
    expect(cns(["secret", "list", "--older-than", "3 months"]).stderr).toContain("--older-than takes a time ago: a number and s, m, h or d, such as 90d or 12h.");
  });

  test("a duration is so long before now", () => {
    expect(olderThan("90d", 1e12)).toBe(1e12 - 90 * 86_400_000);
    expect(olderThan(" 12h ", 1e12)).toBe(1e12 - 12 * 3_600_000);
    expect(olderThan("0s", 1e12)).toBe(1e12);
  });
});

describe("several meshes", () => {
  test("import asks which mesh, as set does", () => {
    expect(cns(["mesh", "create", "work"]).code).toBe(0);
    const run = cns(["secret", "import", ".env", "--only", "AWS_REGION"]);
    expect([run.code, run.stderr.trim()]).toEqual([1, "This device is in the meshes home and work. Say which gets .env: cns secret import .env --mesh home, or cns secret import .env --mesh work."]);
    const named = cns(["secret", "import", ".env", "--only", "AWS_REGION", "--mesh", "work"]);
    expect(named.code).toBe(0);
    expect(cns(["secret", "get", "work:AWS_REGION"]).stdout).toBe("eu-west-1");
  });
});
