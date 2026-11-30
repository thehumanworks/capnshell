import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execa } from "execa";
import { helpText } from "./cli-kit.js";
import { createCli } from "./cli-program.js";
import { colorful, columns, paint, plain, type Style } from "./color.js";
import { cliEnvironment, cliInvocation } from "./test-support.js";

const ESC = "\x1b[";
const strip = (text: string) => text.replace(/\x1b\[\d+m/g, "");

test("color is on for a terminal only, NO_COLOR and TERM=dumb turn it off, and FORCE_COLOR decides over both", () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };
  assert.equal(colorful(tty, {}), true);
  assert.equal(colorful(pipe, {}), false);
  assert.equal(colorful({}, {}), false);
  assert.equal(colorful(tty, { NO_COLOR: "1" }), false);
  // https://no-color.org: an empty NO_COLOR is as if it were not set.
  assert.equal(colorful(tty, { NO_COLOR: "" }), true);
  assert.equal(colorful(tty, { TERM: "dumb" }), false);
  for (const on of ["1", "true", "3", ""]) {
    assert.equal(colorful(pipe, { FORCE_COLOR: on }), true, on);
    assert.equal(colorful(pipe, { FORCE_COLOR: on, NO_COLOR: "1", TERM: "dumb" }), true, on);
  }
  for (const off of ["0", "false"]) assert.equal(colorful(tty, { FORCE_COLOR: off }), false, off);
});

test("paint wraps text in a style only where color is on, and columns still line up", () => {
  const on = paint({ isTTY: true }, {});
  assert.equal(on.red("no"), "\x1b[31mno\x1b[39m");
  assert.equal(on.bold(""), "");
  assert.equal(paint({ isTTY: false }, {}).red("no"), "no");
  assert.equal(plain.green("yes"), "yes");
  const rows = [["NAME", "STATUS", "FINGERPRINT"], ["studio", "online", "abcd"], ["lf", "offline", "ef01"]];
  const tone = (cell: string, column: number): Style | undefined => column === 1 ? (cell === "online" ? "green" : "dim") : undefined;
  const colored = columns(rows, on, tone);
  assert.equal(columns(rows), "NAME    STATUS   FINGERPRINT\nstudio  online   abcd\nlf      offline  ef01");
  assert.equal(strip(colored), columns(rows));
  assert.ok(colored.startsWith(`${ESC}1mNAME  `), colored);
  assert.ok(colored.includes(`${ESC}32monline `), colored);
});

test("help in color reads the same once the color is taken out", () => {
  const root = createCli();
  for (const at of [["cns"], ["cns", "peer"], ["cns", "run"]]) {
    const colored = helpText(root, at, 80, paint({ isTTY: true }, {}));
    assert.ok(colored.startsWith(`${ESC}1mUsage:`), colored);
    assert.equal(strip(colored), helpText(root, at, 80));
  }
});

test("cns prints color only when asked to in a pipe, and never in the usage spec or JSON", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cns-color-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cns = (args: string[], env: NodeJS.ProcessEnv) => {
    const invocation = cliInvocation(args);
    return execa(invocation.file, invocation.args, { cwd: home, reject: false, env: cliEnvironment({ HOME: home, USERPROFILE: home, ...env }) });
  };
  const force = { FORCE_COLOR: "1" };
  // Piped, as scripts and agents read it.
  const piped = await cns(["--help"], { NO_COLOR: undefined });
  assert.doesNotMatch(piped.stdout, /\x1b/);
  const help = await cns(["--help"], force);
  assert.match(help.stdout, /\x1b\[1mUsage:/);
  assert.equal(strip(help.stdout), piped.stdout);
  // A device with an older cns is recognised by this text, color or not (wake.ts, remove-everywhere.ts).
  const unknown = await cns(["wake-up"], force);
  assert.match(unknown.stderr, /^\x1b\[31merror:\x1b\[39m unknown command 'wake-up'/);
  for (const args of [["--usage-spec"], ["peers", "--json"], ["--version"]]) {
    const result = await cns(args, force);
    assert.doesNotMatch(result.stdout + result.stderr, /\x1b/, args.join(" "));
  }
});
