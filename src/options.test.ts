import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { mock } from "bun:test";
import * as config from "./config.js";
import { generateIdentity } from "./identity.js";
import { isLoopback, splitRemote, type DaemonConfig, type PeerConfig } from "./options.js";
import { parseMcpOptions, parseOptions as parsePeerOptions } from "./peer-commands.js";
import { expandGrants, savePairedPeer } from "./peers.js";

const posix = process.platform !== "win32";
// These tests are about parsing, not about trusting the filesystem, and `nix build` runs
// them in a sandbox whose / is owned by an unmapped user, which checkAncestors rightly
// refuses. Keep the private-directory check on the test's own directory and leave the
// ancestor walk to the tests of config and peers, which run outside the sandbox.
// Bun's module mocks outlive the file, so the real module is put back once these tests end.
const real = { ...config };
const { checkPrivateDirectory, configDirectory } = real;
mock.module("./config.js", () => ({
  ...real,
  checkAncestors: () => {},
  checkConfigDirectory: () => { const directory = configDirectory(); checkPrivateDirectory(directory); return directory; },
}));
const studio = generateIdentity();
const pi = generateIdentity();
const gateway = generateIdentity();
let dir: string;
const previous = process.env.CNS_CONFIG_DIR;
before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "cns-options-"));
  process.env.CNS_CONFIG_DIR = dir;
  if (posix) savePairedPeer("studio", { publicKey: studio.publicKey, addresses: ["ws://192.168.1.10:47381"], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: expandGrants(["all"]) } });
  // The cns gateway, as a mesh saves it: it dials devices and is never dialed.
  if (posix) savePairedPeer("gateway", { publicKey: gateway.publicKey, addresses: [], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: [] }, mesh: "home", gateway: true });
  if (posix) savePairedPeer("pi", { publicKey: pi.publicKey, addresses: ["ws://192.168.1.20:47381"], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: [] } });
});
after(() => {
  mock.module("./config.js", () => real);
  if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

// Exercise the commands' real environment handling without inheriting user defaults
// or leaking an individual test's environment to other tests.
function withEnvironment<T>(env: NodeJS.ProcessEnv, parse: () => T): T {
  const names = ["CNS_BIND", "CNS_PORT", "CNS_CWD", "CNS_KEY", "CNS_KITTY_KEYS", "CNS_MCP_ENV"];
  const saved = names.map((name) => process.env[name]);
  try {
    for (const name of names) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    return parse();
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

const parseOptions = (argv: string[], env: NodeJS.ProcessEnv = {}) => withEnvironment(env, () => parsePeerOptions(argv)) as PeerConfig;
const parseDaemon = (argv: string[]) => withEnvironment({}, () => parsePeerOptions(["daemon", ...argv])) as DaemonConfig;
const parseMcp = (argv: string[], env: NodeJS.ProcessEnv = {}) => withEnvironment(env, () => parseMcpOptions(argv));
const expected = { name: "studio", publicKey: studio.publicKey, outgoing: expandGrants(["all"]), addresses: ["ws://192.168.1.10:47381"] };

test("every command names a paired device, which it must reach as that device", { skip: !posix }, () => {
  for (const args of [
    ["run", "studio", "--", "pwd"], ["shell", "studio"], ["sessions", "studio"], ["keys", "studio", "build", "Enter"],
    ["screen", "studio", "build"], ["kill", "studio", "build"], ["cp", "a", "studio:/b"], ["open", "studio:report.pdf"],
  ]) assert.deepEqual(parseOptions(args).expect, expected, args.join(" "));
  for (const args of [
    ["run", "missing", "--", "pwd"], ["shell", "ws://localhost:47381"], ["shell"], ["run", "--", "pwd"],
    ["keys", "build", "Enter"], ["cp", "a", ":/b"], ["cp", "a", "missing:/b"],
    ["open", "missing:report.pdf"], ["open", ":report.pdf"], ["open"],
  ]) assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
  assert.throws(() => parseOptions(["run", "missing", "--", "pwd"]), /No paired device is saved as missing/);
  assert.throws(() => parseOptions(["run", "--", "pwd"]), /requires a paired device's name/);
  assert.throws(() => parseOptions(["shell", "--", "htop"]), /requires a paired device's name/);
});

test("the removed unauthenticated commands and options are gone", { skip: !posix }, () => {
  for (const argv of [
    ["listen"], ["connect", "ws://localhost:47381"], ["run", "studio", "--one-way", "--", "pwd"],
    ["run", "--peer", "studio", "--", "pwd"], ["run", "studio", "--bind", "::1", "--", "pwd"], ["run", "studio", "--port", "1", "--", "pwd"],
    ["shell", "studio", "--no-repl"],
  ]) assert.throws(() => parseOptions(argv), `Expected rejection: ${argv.join(" ")}`);
});

test("the internal daemon command takes its listener and state from cns up", () => {
  const config = parseDaemon(["--bind", "0.0.0.0", "--port", "47382", "--state", "/tmp/d.json"]);
  assert.deepEqual(config, { role: "daemon", bind: "0.0.0.0", port: 47382, url: "ws://0.0.0.0:47382", remote: true, service: false, state: "/tmp/d.json" });
  assert.equal(parseDaemon(["--bind", "::1", "--port", "47381", "--state", "/tmp/d.json", "--service"]).service, true);
  assert.equal(parseDaemon(["--bind", "::1", "--port", "47381", "--state", "/tmp/d.json"]).url, "ws://[::1]:47381");
  assert.equal(parseDaemon(["--bind", "::1", "--port", "47381", "--state", "/tmp/d.json"]).remote, false);
  for (const argv of [
    [], ["--bind", "::1", "--port", "47381"], ["--bind", "example.test", "--port", "1", "--state", "s"],
    ["--bind", "::1", "--port", "0", "--state", "s"], ["--bind", "::1", "--port", "65536", "--state", "s"],
    ["--bind", "::1", "--bind", "::1", "--port", "1", "--state", "s"], ["--bind", "::1", "--port", "1", "--state", "s", "--allow-remote"],
  ]) assert.throws(() => parseDaemon(argv), `Expected rejection: daemon ${argv.join(" ")}`);
});

test("mcp uses the daemon's linked devices, or one named paired device", { skip: !posix }, () => {
  assert.deepEqual(parseMcp([]), { state: undefined, cwd: undefined, http: undefined });
  assert.equal(parseMcp([], { CNS_CWD: "/srv" }).cwd, "/srv");
  assert.deepEqual(parseMcp(["--state", "/tmp/d.json"]), { state: "/tmp/d.json", cwd: undefined, http: undefined });
  assert.deepEqual(parseMcp(["studio"]).expect, { name: "studio", publicKey: studio.publicKey, addresses: expected.addresses });
  assert.deepEqual(parseMcp(["-D", "studio", "-w", "/srv"]).expect, { name: "studio", publicKey: studio.publicKey, addresses: expected.addresses });
  assert.deepEqual(parseMcp(["-S", "/tmp/d.json"]).state, "/tmp/d.json");
  assert.deepEqual(parseMcp(["--env", "GITHUB_TOKEN, NPM_TOKEN,GITHUB_TOKEN"]).env, ["GITHUB_TOKEN", "NPM_TOKEN"]);
  assert.deepEqual(parseMcp([], { CNS_MCP_ENV: "A_KEY" }).env, ["A_KEY"]);
  assert.throws(() => parseMcp(["--env", "GITHUB_TOKEN,1BAD"]), /--env takes variable names separated by commas, such as GITHUB_TOKEN,NPM_TOKEN; 1BAD is not one\./);
  assert.deepEqual(parseMcp(["-p", "47382", "-b", "0.0.0.0", "-R"]).http, { bind: "0.0.0.0", port: 47382, remote: true });
  assert.throws(() => parseMcp(["studio", "--device", "studio"]), /Name the device once/);
});

test("mcp serves HTTP on loopback unless remote access is explicit", () => {
  assert.deepEqual(parseMcp(["--http", "47382"]).http, { bind: "127.0.0.1", port: 47382, remote: false });
  assert.deepEqual(parseMcp(["--http", "47382", "--http-bind", "::1"]).http, { bind: "::1", port: 47382, remote: false });
  assert.throws(() => parseMcp(["--http", "47382", "--http-bind", "0.0.0.0"]), /--allow-remote/);
  assert.deepEqual(parseMcp(["--http", "47382", "--http-bind", "0.0.0.0", "--allow-remote"]).http, { bind: "0.0.0.0", port: 47382, remote: true });
});

test("mcp rejects conflicting, removed or incomplete options", { skip: !posix }, () => {
  for (const argv of [
    ["studio", "--state", "/tmp/d.json"], ["--daemon"], ["--bind", "::1"], ["--port", "1"], ["ws://example.test"], ["missing"],
    ["--http-bind", "::1"], ["--allow-remote"], ["--http", "0"], ["--http", "http"],
    ["--http", "1", "--http", "2"], ["--http", "1", "--http-bind", "localhost"],
  ]) assert.throws(() => parseMcp(argv), `Expected rejection: ${argv.join(" ")}`);
});

test("loopback addresses are told from others", () => {
  assert.ok(isLoopback("127.0.0.2"));
  assert.ok(isLoopback("::1"));
  assert.ok(!isLoopback("127.0.0.1.example.test"));
  assert.ok(!isLoopback("192.168.1.50"));
});

test("an option that is given or not never takes the next word, and an option's value is one word", { skip: !posix }, () => {
  // Effect's own booleans read on, yes, 1 and the like after them as their value.
  assert.deepEqual(parseOptions(["keys", "studio", "build", "-l", "1", "yes"]).keys, ["1", "yes"]);
  assert.equal(parseOptions(["keys", "studio", "build", "-l", "1"]).literal, true);
  assert.equal(parseOptions(["run", "-n", "studio", "--", "on"]).stdin, false);
  assert.equal(parseOptions(["run", "studio", "--timeout=5", "--", "pwd"]).timeoutMs, 5);
  // The word after an option that takes a value is its value, also when it starts with a dash.
  assert.equal(parseOptions(["screen", "studio", "build", "--until", "-x"]).until, "-x");
  assert.equal(parseOptions(["screen", "studio", "build", "-u", "--help"]).until, "--help");
  assert.equal(parseOptions(["shell", "studio", "-c", "-v; ls"]).command, "-v; ls");
  assert.equal(parseOptions(["shell", "--name", "run", "studio"]).name, "run");
  // Not the delimiter, and not after it: there, nothing is an option or its value.
  assert.throws(() => parseOptions(["screen", "studio", "build", "--until", "--"]), /option '-u, --until <text>' argument missing/);
  assert.equal(parseOptions(["run", "studio", "--", "grep", "--cwd", "-r"]).command, "grep --cwd -r");
  // Each option once: a second --timeout is not taken over the first.
  assert.throws(() => parseOptions(["run", "studio", "-t", "1", "--timeout", "2", "--", "pwd"]), /option '--timeout' is given more than once/);
  assert.throws(() => parseOptions(["run", "studio", "--no-secret", "--", "pwd"]), /unknown option '--no-secret'/);
});

test("rejects unknown commands", () => {
  for (const argv of [[], ["bogus"]]) assert.throws(() => parseOptions(argv), `Expected rejection: ${argv.join(" ")}`);
});

test("run preserves the single shell string, working directory and timeout", { skip: !posix }, () => {
  const command = "printf '%s\\n' \"a b\" && printf '$HOME'";
  const config = parseOptions(["run", "studio", "--cwd", "/tmp", "--timeout", "5000", "--", command]);
  assert.equal(config.role, "run");
  assert.equal(config.command, command);
  assert.equal(config.cwd, "/tmp");
  assert.equal(config.timeoutMs, 5000);
  assert.equal(parseOptions(["run", "studio", "--timeout", "0", "--", "echo ok"]).timeoutMs, 0);
  assert.equal(parseOptions(["run", "studio", "--timeout", "2147483647", "--", "echo ok"]).timeoutMs, 2147483647);
  assert.equal(parseOptions(["run", "studio", "--", "echo ok"], { CNS_CWD: "C:\\My Project" }).cwd, "C:\\My Project");
  assert.equal(parseOptions(["run", "studio", "--cwd", "/tmp", "--", "echo ok"], { CNS_CWD: "/srv" }).cwd, "/tmp");
  assert.throws(() => parseOptions(["run", "studio", "--", "echo ok"], { CNS_CWD: "" }));
});

test("run takes everything after the first -- as the command, joining words with spaces as ssh does", { skip: !posix }, () => {
  assert.equal(parseOptions(["run", "studio", "--", "ls", "-la", "/tmp"]).command, "ls -la /tmp");
  assert.equal(parseOptions(["run", "studio", "--", "git", "status"]).command, "git status");
  // Options and a second -- after the first belong to the command.
  assert.equal(parseOptions(["run", "studio", "--", "grep", "--cwd", "--", "-n", "x"]).command, "grep --cwd -- -n x");
  assert.equal(parseOptions(["run", "studio", "--cwd", "/srv", "--", "make", "test"]).cwd, "/srv");
  assert.equal(parseOptions(["run", "studio", "--", "printf '%s' \"a b\""]).command, "printf '%s' \"a b\"");
});

test("run requires an explicit delimiter and a nonempty command", { skip: !posix }, () => {
  for (const args of [
    ["run"], ["run", "studio"], ["run", "studio", "--"], ["run", "studio", "echo ok"], ["run", "studio", "echo", "--", "ok"], ["run", "--", "studio"],
    ["run", "studio", "--", ""], ["run", "studio", "--", " "], ["run", "studio", "--", " ", " "], ["run", "studio", "--", "x".repeat(4096), "y".repeat(4096)],
    ["run", "studio", "--cwd", "/tmp", "--cwd", "/srv", "--", "echo ok"],
    ["run", "studio", "--timeout", "-1", "--", "echo ok"],
    ["run", "studio", "--timeout", "2147483648", "--", "echo ok"],
    ["run", "studio", "--timeout", "1.5", "--", "echo ok"],
  ]) assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
});

test("run takes several devices, DEVICE,DEVICE or --all, each of which must be paired", { skip: !posix }, () => {
  const names = (config: PeerConfig) => config.fleet?.map((device) => device.name);
  const several = parseOptions(["run", "studio,pi", "--cwd", "/srv", "--", "uptime"]);
  assert.deepEqual([names(several), several.expect, several.command, several.cwd], [["studio", "pi"], expected, "uptime", "/srv"]);
  assert.deepEqual(several.fleet![1], { name: "pi", publicKey: pi.publicKey, outgoing: [], addresses: ["ws://192.168.1.20:47381"] });
  assert.deepEqual(names(parseOptions(["run", "-D", "pi,studio,pi", "--", "uptime"])), ["pi", "studio"]);
  // A device saved under two names, as Studio finds studio's record where a filesystem ignores case, runs once.
  copyFileSync(path.join(dir, "peers", "studio"), path.join(dir, "peers", "Studio"));
  try { assert.deepEqual(names(parseOptions(["run", "studio,pi,Studio", "--", "uptime"])), ["studio", "pi"]); }
  finally { rmSync(path.join(dir, "peers", "Studio")); }
  // Every paired device but the gateway.
  assert.deepEqual(names(parseOptions(["run", "--all", "--", "uptime"])), ["pi", "studio"]);
  assert.deepEqual(names(parseOptions(["run", "-a", "-n", "--", "uptime"])), ["pi", "studio"]);
  assert.deepEqual(parseOptions(["run", "studio,pi", "--secret", "KEY", "--", "uptime"]).secrets, ["KEY"]);
  assert.equal(parseOptions(["run", "studio", "--", "uptime"]).fleet, undefined, "one device runs as before");
  // A misspelt name runs nothing anywhere.
  assert.throws(() => parseOptions(["run", "studio,missing", "--", "uptime"]), /No paired device is saved as missing/);
  assert.throws(() => parseOptions(["run", "studio,", "--", "uptime"]), /commas alone: cns run studio,nas -- command/);
  assert.throws(() => parseOptions(["run", "--all", "studio", "--", "uptime"]), /Name the devices or give --all, not both/);
  assert.throws(() => parseOptions(["run", "--all", "-D", "studio", "--", "uptime"]), /not both/);
  assert.throws(() => parseOptions(["run", "--all", "--secret", "KEY", "--", "uptime"]), /name them, as in cns run studio,nas --secret NAME -- command, rather than --all/);
  // --when-online and --at queue it once for each, as one job; what a queued command refuses, they refuse too.
  const queued = parseOptions(["run", "studio,pi", "-n", "--when-online", "--", "uptime"]);
  assert.deepEqual([names(queued), queued.queue], [["studio", "pi"], {}]);
  const at = parseOptions(["run", "--all", "-n", "--at", "2099-01-01T00:00", "--", "uptime"]);
  assert.deepEqual([names(at), typeof at.queue?.at], [["pi", "studio"], "number"]);
  for (const devices of [["studio,pi"], ["--all"]]) {
    assert.throws(() => parseOptions(["run", ...devices, "-n", "--when-online", "--secret", "KEY", "--", "uptime"]), /^Error: --secret does not go with --when-online or --at: a queued command is kept on this device's disk.* Run it with --secret once the devices are online \(cns peers shows them\)\.$/);
    assert.throws(() => parseOptions(["run", ...devices, "-n", "--at", "18:30", "--env", "A=b", "--", "uptime"]), /^Error: --env does not go with --when-online or --at/);
    assert.throws(() => parseOptions(["run", ...devices, "-n", "--when-online", "--env-file", ".env.tpl", "--", "uptime"]), /^Error: --env-file does not go with --when-online or --at/);
    assert.throws(() => parseOptions(["run", ...devices, "-n", "--when-online", "--broker", "a=https://example.com,bearer=cns://home/K", "--", "uptime"]), /^Error: --broker runs one command on one device/);
  }
  for (const args of [["run", "--all"], ["run", "--all", "--", " "], ["run", "--all", "--all", "--", "uptime"], ["shell", "--all"], ["shell", "studio,pi"]]) {
    assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
  }
});

test("shell --key names the key that detaches, CNS_KEY does when it is not given, and none leaves every key to the session", { skip: !posix }, () => {
  assert.equal(parseOptions(["shell", "studio"]).detachKey, undefined, "Ctrl-] unless something says otherwise");
  assert.deepEqual(parseOptions(["shell", "studio", "--key", "C-b"]).detachKey, { byte: 0x02, label: "Ctrl-B" });
  assert.deepEqual(parseOptions(["shell", "studio", "--attach", "build"], { CNS_KEY: "c-a" }).detachKey, { byte: 0x01, label: "Ctrl-A" });
  assert.deepEqual(parseOptions(["shell", "studio", "--key", "C-b"], { CNS_KEY: "C-a" }).detachKey, { byte: 0x02, label: "Ctrl-B" });
  assert.equal(parseOptions(["shell", "studio", "--key", "none"]).detachKey, null);
  assert.equal(parseOptions(["shell", "studio"], { CNS_KEY: "None" }).detachKey, null);
  assert.throws(() => parseOptions(["shell", "studio", "--key", "C-c"]), /--key cannot be Ctrl-C: the session needs it/);
  assert.throws(() => parseOptions(["shell", "studio", "--key", "F5"]), /--key takes a control key such as C-\] or C-b/);
  // The key belongs to terminals: other commands neither take it nor read CNS_KEY.
  assert.equal(parseOptions(["run", "studio", "--", "pwd"], { CNS_KEY: "bogus" }).detachKey, undefined);
  assert.throws(() => parseOptions(["run", "studio", "--key", "C-b", "--", "pwd"]));
});

test("shell --kitty-keys is off unless asked for, on the command line or with CNS_KITTY_KEYS", { skip: !posix }, () => {
  assert.equal(parseOptions(["shell", "studio"]).kittyKeys, undefined);
  assert.equal(parseOptions(["shell", "studio", "--kitty-keys"]).kittyKeys, true);
  assert.equal(parseOptions(["shell", "studio", "--attach", "build", "--kitty-keys"]).kittyKeys, true);
  for (const on of ["1", "true", "YES", " on "]) assert.equal(parseOptions(["shell", "studio"], { CNS_KITTY_KEYS: on }).kittyKeys, true, on);
  for (const off of ["", "0", "false", "no", "off", "2"]) assert.equal(parseOptions(["shell", "studio"], { CNS_KITTY_KEYS: off }).kittyKeys, undefined, off);
  // It belongs to terminals: other commands neither take it nor read the variable.
  assert.equal(parseOptions(["run", "studio", "--", "pwd"], { CNS_KITTY_KEYS: "1" }).kittyKeys, undefined);
  assert.throws(() => parseOptions(["run", "studio", "--kitty-keys", "--", "pwd"]));
});

test("shell opens a login shell or one quoted command with optional terminal settings", { skip: !posix }, () => {
  const shell = parseOptions(["shell", "studio"]);
  assert.equal(shell.role, "shell");
  assert.equal(shell.command, undefined);
  const command = "claude --resume 'a b'";
  const config = parseOptions(["shell", "studio", "--cwd", "/srv", "--timeout", "1000",
    "--cols", "120", "--rows", "40", "--term", "screen-256color", "--", command]);
  assert.equal(config.command, command);
  assert.deepEqual([config.cwd, config.timeoutMs, config.cols, config.rows, config.term], ["/srv", 1000, 120, 40, "screen-256color"]);
  assert.equal(parseOptions(["shell", "studio", "--", "htop"]).command, "htop");
  assert.equal(parseOptions(["shell", "studio", "--", "vim", "notes.md"]).command, "vim notes.md");
  assert.equal(parseOptions(["shell", "studio", "--", "htop"]).screen, undefined);
  assert.deepEqual(parseOptions(["shell", "studio", "--screen", "--", "htop"]).screen, { history: 0 });
  assert.deepEqual(parseOptions(["shell", "studio", "--screen", "--history", "1000"]).screen, { history: 1000 });
  for (const args of [
    ["shell", "studio", "htop"], ["shell", "studio", "--"], ["shell", "studio", "--", " "], ["shell", "studio", "vim", "--", "x"], ["shell", "studio", "--cols", "0"], ["shell", "studio", "--rows", "1001"], ["shell", "studio", "--cols", "8x"],
    ["shell", "studio", "--term", "xterm 256"], ["shell", "studio", "--timeout", "-1"],
    ["shell", "studio", "--history", "5"], ["shell", "studio", "--screen", "--history", "1001"], ["shell", "studio", "--screen", "--history", "x"],
    ["run", "studio", "--screen", "--", "echo ok"],
  ]) assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
});

test("named session commands take the device, a session name and their own options", { skip: !posix }, () => {
  const started = parseOptions(["shell", "studio", "--name", "build", "--timeout", "5000", "--", "make watch"]);
  assert.deepEqual([started.name, started.attach, started.command, started.timeoutMs], ["build", false, "make watch", 5000]);
  const attached = parseOptions(["shell", "studio", "--attach", "build"]);
  assert.deepEqual([attached.name, attached.attach], ["build", true]);
  // An environment cwd default is not an explicit change to the session.
  assert.equal(parseOptions(["shell", "studio", "--attach", "build"], { CNS_CWD: "/srv" }).attach, true);

  const keys = parseOptions(["keys", "studio", "build", "make test", "Enter"]);
  assert.deepEqual([keys.role, keys.name, keys.keys, keys.literal], ["keys", "build", ["make test", "Enter"], undefined]);
  const literal = parseOptions(["keys", "studio", "build", "--literal", "--", "-n", "Enter"]);
  assert.deepEqual([literal.name, literal.keys, literal.literal], ["build", ["-n", "Enter"], true]);

  const screen = parseOptions(["screen", "studio", "build", "--history", "20", "--until", "PASS", "--timeout", "0"]);
  assert.deepEqual([screen.name, screen.screen, screen.until, screen.timeoutMs], ["build", { history: 20 }, "PASS", 0]);
  assert.deepEqual(parseOptions(["screen", "studio", "build"]).screen, { history: 0 });
  assert.equal(parseOptions(["sessions", "studio", "--json"]).json, true);
  // Without a device, sessions lists every paired device's.
  assert.deepEqual(parseOptions(["sessions"]) as unknown, { role: "sessions", everywhere: true, json: false });
  assert.deepEqual(parseOptions(["sessions", "--json"]) as unknown, { role: "sessions", everywhere: true, json: true });
  assert.throws(() => parseOptions(["sessions", "--literal"]));
  assert.equal(parseOptions(["kill", "studio", "build"]).name, "build");

  for (const args of [
    ["shell", "studio", "--name", "a", "--attach", "a"], ["shell", "studio", "--attach", "a", "--", "ls"], ["shell", "studio", "--attach", "a", "--cwd", "/srv"],
    ["shell", "studio", "--attach", "a", "--timeout", "5"], ["shell", "studio", "--attach", "a", "--term", "vt100"], ["shell", "studio", "--name", "a", "--screen"],
    ["shell", "studio", "--name", "bad name"], ["shell", "studio", "--attach", ".hidden"], ["shell", "studio", "--name", "x".repeat(65)],
    ["keys", "studio"], ["keys", "studio", "build"], ["keys", "studio", "bad:name", "Enter"],
    ["keys", "studio", "build", ...Array.from({ length: 1001 }, () => "x")],
    ["screen", "studio", "a", "b"], ["screen", "studio", "a", "--timeout", "5"], ["screen", "studio", "a", "--until", ""],
    ["screen", "studio", "a", "--history", "1001"],
    ["kill", "studio", "a", "b"], ["sessions", "studio", "a"], ["sessions", "studio", "--literal"],
  ]) assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
});

test("a session named without its device is left for the device that runs it, and keys takes it with --to", { skip: !posix }, () => {
  // One argument for screen and kill is the session's name; two are the device and the name, as before.
  for (const [args, role] of [
    [["shell", "--attach", "build"], "shell"], [["screen", "build"], "screen"], [["screen", "-s", "build"], "screen"], [["kill", "build"], "kill"],
    [["kill", "--session", "build"], "kill"], [["keys", "--to", "build", "Enter"], "keys"], [["keys", "-t", "build", "-l", "--", "-n"], "keys"],
    [["keys", "--to=build", "Enter"], "keys"], [["keys", "-t=build", "Enter"], "keys"],
  ] as const) {
    const config = parseOptions([...args]);
    assert.deepEqual([config.role, config.expect, config.name, (config as unknown as { argv: string[] }).argv], [role, undefined, "build", args], args.join(" "));
  }
  assert.deepEqual(parseOptions(["keys", "--to", "build", "make test", "Enter"]).keys, ["make test", "Enter"]);
  // A name that is also a device's is a session's name when it stands alone.
  assert.deepEqual([parseOptions(["screen", "studio"]).expect, parseOptions(["screen", "studio"]).name], [undefined, "studio"]);
  const screen = parseOptions(["screen", "build", "--history", "20", "--until", "PASS"]);
  assert.deepEqual([screen.screen, screen.until], [{ history: 20 }, "PASS"]);
  assert.equal(parseOptions(["shell", "--attach", "build", "--kitty-keys"]).kittyKeys, true);
  // The forms with a device are as they were: keys's first argument is always its device.
  assert.deepEqual(parseOptions(["keys", "studio", "-s", "build", "Enter"]).expect, expected);
  assert.deepEqual(parseOptions(["screen", "studio", "build"]).expect, expected);
  assert.deepEqual(parseOptions(["shell", "studio", "--attach", "build"]).expect, expected);

  // Options are read before any device is asked.
  assert.throws(() => parseOptions(["screen", "build", "--timeout", "5"]), /--timeout requires --until/);
  assert.throws(() => parseOptions(["shell", "--attach", "build", "--cwd", "/srv"]), /--attach cannot change --cwd/);
  assert.throws(() => parseOptions(["shell", "--attach", "build", "--", "ls"]), /--attach joins a running session; it does not take a command/);
  assert.throws(() => parseOptions(["keys", "--to", "bad name", "Enter"]), /Session names have/);
  assert.throws(() => parseOptions(["keys", "--to", "build"]), /^Error: keys requires at least one key or text: cns keys --to NAME KEYS\.\.\.$/);
  assert.throws(() => parseOptions(["keys", "build", "Enter"]), /after the session name: cns keys DEVICE NAME KEYS\.\.\., or cns keys --to NAME KEYS\.\.\. to find the device\.$/);
  for (const args of [["keys", "-D", "studio", "--to", "build", "Enter"], ["keys", "--to", "build", "-s", "build", "Enter"]]) {
    assert.throws(() => parseOptions(args), /--to finds the device that runs the session, so it goes without --device and --session\. With the device: cns keys DEVICE NAME KEYS\.\.\.$/);
  }
  // --to types every argument: a device's name first is refused rather than typed into the session wherever it runs.
  assert.throws(() => parseOptions(["keys", "studio", "--to", "build", "C-c"]), /^Error: --to types every argument, and studio is a paired device's name\. Give the device first instead: cns keys studio build KEYS\.\.\.$/);
  assert.deepEqual(parseOptions(["keys", "--to", "build", "C-c", "studio"]).keys, ["C-c", "studio"]);
  assert.throws(() => parseOptions(["screen", "-s", "build", "studio", "x"]), /screen takes one session name/);
  assert.throws(() => parseOptions(["shell", "--name", "build"]), /shell requires a paired device's name/);
  assert.throws(() => parseOptions(["screen"]), /^Error: screen requires a session's name: cns screen NAME, on the device that runs it, or cns screen DEVICE NAME\.$/);
});

test("--device and --session stand in for the DEVICE and NAME arguments, once each", { skip: !posix }, () => {
  for (const args of [
    ["run", "--device", "studio", "--", "pwd"], ["run", "-D", "studio", "-n", "--", "pwd"], ["shell", "-D", "studio"], ["sessions", "-D", "studio"],
    ["keys", "-D", "studio", "-s", "build", "Enter"], ["screen", "--device", "studio", "build"], ["kill", "studio", "--session", "build"],
  ]) assert.deepEqual(parseOptions(args).expect, expected, args.join(" "));
  const keys = parseOptions(["keys", "-D", "studio", "-s", "build", "make test", "Enter"]);
  assert.deepEqual([keys.name, keys.keys], ["build", ["make test", "Enter"]]);
  assert.deepEqual(parseOptions(["keys", "--device", "studio", "build", "-l", "--", "-n"]).keys, ["-n"]);
  assert.deepEqual(parseOptions(["keys", "studio", "-s", "build", "C-c"]).keys, ["C-c"]);
  const screen = parseOptions(["screen", "-D", "studio", "-s", "build", "-H", "20", "-u", "PASS", "-t", "0"]);
  assert.deepEqual([screen.name, screen.screen, screen.until, screen.timeoutMs], ["build", { history: 20 }, "PASS", 0]);
  assert.equal(parseOptions(["kill", "-D", "studio", "-s", "build"]).name, "build");
  assert.equal(parseOptions(["sessions", "-D", "studio", "-j"]).json, true);
  const run = parseOptions(["run", "-D", "studio", "-w", "/srv", "-t", "5000", "-e", "API_KEY", "--", "make"]);
  assert.deepEqual([run.cwd, run.timeoutMs, run.secrets, run.command], ["/srv", 5000, ["API_KEY"], "make"]);
  const shell = parseOptions(["shell", "-D", "studio", "-x", "100", "-y", "30", "-T", "vt100", "-p", "-H", "5", "--", "htop"]);
  assert.deepEqual([shell.cols, shell.rows, shell.term, shell.screen], [100, 30, "vt100", { history: 5 }]);
  assert.deepEqual([parseOptions(["shell", "-D", "studio", "-N", "build"]).name, parseOptions(["shell", "-D", "studio", "-a", "build"]).attach], ["build", true]);

  assert.throws(() => parseOptions(["run", "studio", "-D", "studio", "--", "pwd"]), /With --device, give no DEVICE argument/);
  assert.throws(() => parseOptions(["sessions", "studio", "-D", "studio"]), /Name the device once/);
  assert.throws(() => parseOptions(["screen", "-D", "studio"]), /screen requires a session's name: cns screen DEVICE NAME, or --session NAME/);
  assert.throws(() => parseOptions(["screen", "-D", "studio", "-s", "a", "b"]), /screen takes one session name: with --device or --session/);
  assert.throws(() => parseOptions(["keys", "-D", "studio", "-s", "a"]), /keys requires at least one key/);
  assert.throws(() => parseOptions(["shell", "-D", "--", "ls"]), /--device needs a paired device's name/);
  assert.throws(() => parseOptions(["screen", "studio", "-s", "--"]), /--session needs a session's name/);
  for (const args of [["run", "-D", "missing", "--", "pwd"], ["kill", "-D", "studio", "-s", "bad name"], ["keys", "-D", "studio", "-D", "studio", "-s", "a", "Enter"]]) {
    assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
  }
});

test("shell -d names the session it types into, and what it was given that only a new session can take", { skip: !posix }, () => {
  const first = parseOptions(["shell", "studio", "-d", "--session", "work", "--cwd", "/srv", "--cols", "100", "--", "make", "watch"]);
  assert.deepEqual([first.role, first.detached, first.name, first.attach, first.command, first.startOnly], ["shell", true, "work", false, "make watch", ["cwd", "cols"]]);
  const next = parseOptions(["shell", "studio", "--detached", "--session", "work", "--command", "echo 'a  b'"]);
  assert.deepEqual([next.detached, next.name, next.command, next.startOnly], [true, "work", "echo 'a  b'", []]);
  // An environment default is not something this command asked the session for.
  assert.deepEqual(parseOptions(["shell", "studio", "-d", "--session", "work"], { CNS_CWD: "/srv" }).startOnly, []);
  const unnamed = parseOptions(["shell", "studio", "-d"]);
  assert.deepEqual([unnamed.detached, unnamed.name, unnamed.command], [true, undefined, undefined]);
  assert.equal(parseOptions(["shell", "studio", "--command", "htop"]).command, "htop");
  assert.equal(parseOptions(["shell", "studio"]).detached, undefined);
  // --screen with -d waits for the command to end and prints what it showed.
  for (const args of [
    ["shell", "studio", "-d", "--session", "work", "--screen", "--", "make"],
    ["shell", "-d", "--session", "work", "--screen", "--device", "studio", "--", "make"],
    ["shell", "-d", "-s", "work", "-p", "-D", "studio", "-c", "make"],
  ]) {
    const screened = parseOptions(args);
    assert.deepEqual([screened.detached, screened.name, screened.screen, screened.command, screened.expect], [true, "work", { history: 0 }, "make", expected], args.join(" "));
  }
  assert.throws(() => parseOptions(["shell", "studio", "-d", "--screen"]), /-d --screen prints what a command shows/);
  assert.throws(() => parseOptions(["shell", "-d", "--session", "work", "--screen", "--", "make"]), /shell requires a paired device's name: cns shell DEVICE -- command, or --device DEVICE/);
  for (const args of [
    ["shell", "studio", "--session", "work", "--", "ls"], ["shell", "studio", "-d", "--name", "work"], ["shell", "studio", "-d", "--attach", "work"],
    ["shell", "studio", "-d", "--screen"], ["shell", "studio", "-d", "--screen", "--history", "5", "--", "ls"], ["shell", "-d", "--screen", "--", "ls"],
    ["shell", "studio", "-d", "--key", "ctrl-]"], ["shell", "studio", "-d", "--kitty-keys"],
    ["shell", "studio", "-d", "--session", "bad name"], ["shell", "studio", "-d", "--session", "a", "--session", "b"],
    ["shell", "studio", "-d", "--command", "ls", "--", "ls"], ["shell", "studio", "-d", "--command", " "], ["run", "studio", "-d", "--", "ls"],
    ["run", "studio", "--command", "ls", "--", "ls"],
  ]) assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
});

test("--secret names secrets, repeated or separated by commas, for a program that is being started", { skip: !posix }, () => {
  assert.deepEqual(parseOptions(["run", "studio", "--secret", "API_KEY", "--secret", "home:TOKEN,OTHER", "--", "env"]).secrets, ["API_KEY", "home:TOKEN,OTHER"]);
  assert.deepEqual(parseOptions(["shell", "studio", "--secret", "API_KEY"]).secrets, ["API_KEY"]);
  assert.deepEqual(parseOptions(["shell", "studio", "--name", "app", "--secret", "API_KEY", "--", "serve"]).secrets, ["API_KEY"]);
  assert.deepEqual(parseOptions(["shell", "studio", "-d", "--session", "app", "--secret", "API_KEY"]).startOnly, ["secret"]);
  assert.equal(parseOptions(["run", "studio", "--", "env"]).secrets, undefined);
  assert.equal(parseOptions(["run", "studio", "--", "env"]).env, undefined);
  for (const args of [["shell", "studio", "--attach", "app", "--secret", "API_KEY"], ["keys", "studio", "app", "--secret", "API_KEY", "Enter"], ["run", "studio", "--secret"], ["run", "studio", "--secret", "--", "env"]]) {
    assert.throws(() => parseOptions(args), `Expected rejection: ${args.join(" ")}`);
  }
});

test("--env and --env-file bind variables for a program that is being started, in the order given", { skip: !posix }, () => {
  assert.deepEqual(parseOptions(["run", "studio", "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "-E", "A=1,2", "--env-file", ".env.tpl", "--", "env"]).bindings,
    { env: ["GH_TOKEN=cns://home/GITHUB_PAT", "A=1,2"], envFile: [".env.tpl"] });
  assert.deepEqual(parseOptions(["shell", "studio", "-F", ".env.tpl"]).bindings, { envFile: [".env.tpl"] });
  assert.deepEqual(parseOptions(["shell", "studio", "-d", "--session", "app", "--env-file", ".env.tpl", "--env", "A=1"]).startOnly, ["env", "env-file"]);
  assert.equal(parseOptions(["run", "studio", "--", "env"]).bindings, undefined);
  assert.throws(() => parseOptions(["shell", "studio", "--attach", "app", "--env-file", ".env.tpl"]), { message: "--attach cannot change --env-file; it was set when the session started." });
  assert.deepEqual(parseOptions(["run", "studio,pi", "--env", "A=1", "--", "env"]).bindings, { env: ["A=1"] });
  assert.throws(() => parseOptions(["run", "--all", "--env", "A=1", "--", "env"]),
    { message: "--env gives its values to each device: name them, as in cns run studio,nas --env VAR=cns://MESH/NAME -- command, rather than --all." });
});

test("run forwards stdin unless --no-stdin says otherwise", { skip: !posix }, () => {
  assert.equal(parseOptions(["run", "studio", "--", "cat"]).stdin, true);
  assert.equal(parseOptions(["run", "studio", "--no-stdin", "--", "cat"]).stdin, false);
  assert.equal(parseOptions(["run", "studio", "-n", "--", "cat"]).stdin, false);
  assert.equal(parseOptions(["shell", "studio"]).stdin, undefined);
});

test("run, shell and cp wake a device that does not answer unless --no-wake says otherwise; other commands never do", { skip: !posix }, () => {
  for (const argv of [["run", "studio", "--", "uptime"], ["shell", "studio"], ["cp", "a", "studio:/b"]]) {
    assert.equal(parseOptions(argv).wake, true, argv.join(" "));
    for (const flag of ["--no-wake", "-z"]) {
      const off = argv[0] === "cp" ? [...argv.slice(0, 1), flag, ...argv.slice(1)] : [...argv.slice(0, 2), flag, ...argv.slice(2)];
      assert.equal(parseOptions(off).wake, undefined, off.join(" "));
    }
  }
  for (const argv of [["screen", "studio", "build"], ["keys", "studio", "build", "Enter"], ["kill", "studio", "build"], ["open", "studio:report.pdf"], ["sessions", "studio"]]) {
    assert.equal(parseOptions(argv).wake, undefined, argv.join(" "));
  }
});

test("--secret does not go with --when-online or --at, on every platform, before the device is looked up", () => {
  // nas is not paired here: the refusal comes first, as no secret's value may reach the queue's disk.
  for (const queue of [["--when-online"], ["--at", "18:30"], ["--when-online", "--at", "2099-01-01T00:00"]]) {
    assert.throws(() => parseOptions(["run", "nas", "-n", ...queue, "--secret", "API_KEY", "--", "deploy"]), {
      message: "--secret does not go with --when-online or --at: a queued command is kept on this device's disk until it runs, and cns never writes a secret's value there. Run it with --secret once nas is online (cns peers shows it).",
    }, queue.join(" "));
    assert.throws(() => parseOptions(["run", "nas", "-n", ...queue, "--env", "GH_TOKEN=cns://home/GITHUB_PAT", "--", "deploy"]), /^Error: --env does not go with --when-online or --at/, queue.join(" "));
    assert.throws(() => parseOptions(["run", "nas", "-n", ...queue, "--env-file", ".env.tpl", "--", "deploy"]), /^Error: --env-file does not go with --when-online or --at/, queue.join(" "));
  }
});

test("cp takes a local path and a DEVICE:PATH, or two DEVICE:PATHs, scp style", { skip: !posix }, () => {
  const upload = parseOptions(["cp", "./a.txt", "studio:/tmp/"]);
  assert.deepEqual(upload.copy, { source: { path: "./a.txt" }, destination: { device: "studio", path: "/tmp/" }, recursive: false });
  assert.equal(upload.expect.name, "studio");
  assert.equal(upload.copyTo, undefined);
  assert.deepEqual(parseOptions(["cp", "studio:notes.txt", "."]).copy, { source: { device: "studio", path: "notes.txt" }, destination: { path: "." }, recursive: false });
  assert.deepEqual(parseOptions(["cp", "report.pdf", "studio:"]).copy?.destination, { device: "studio", path: "" });
  assert.equal(parseOptions(["cp", "-r", "site", "studio:/srv/"]).copy?.recursive, true);
  assert.equal(parseOptions(["cp", "studio:site", "out", "--recursive"]).copy?.recursive, true);
  // -T, as in GNU cp: the destination is the copy itself.
  assert.deepEqual(parseOptions(["cp", "-r", "-T", "site", "studio:/srv/www"]).copy,
    { source: { path: "site" }, destination: { device: "studio", path: "/srv/www" }, recursive: true, noTargetDirectory: true });
  assert.equal(parseOptions(["cp", "studio:a", "b", "--no-target-directory"]).copy?.noTargetDirectory, true);
  // Within one device, one connection serves both ends.
  const within = parseOptions(["cp", "studio:a", "studio:b"]);
  assert.deepEqual(within.copy, { source: { device: "studio", path: "a" }, destination: { device: "studio", path: "b" }, recursive: false });
  assert.equal(within.copyTo, undefined);
  for (const argv of [["cp", "a", "b"], ["cp", "a"], ["cp", "", "studio:b"], ["cp", "studio:b", ""], ["cp", "missing:/x", "."], ["cp", "studio:x", "missing:/y"], ["cp", ":x", "."], ["cp", "ws://box:47381/x", "."], ["cp", "-r", "-r", "a", "studio:"]]) {
    assert.throws(() => parseOptions(argv), argv.join(" "));
  }
});

test("cp copies to several devices, DEVICE,DEVICE:PATH or --all with :PATH, from this device only", { skip: !posix }, () => {
  const names = (config: PeerConfig) => config.fleet?.map((device) => device.name);
  const several = parseOptions(["cp", "-r", "./site", "studio,pi:/srv/"]);
  assert.deepEqual([names(several), several.expect, several.copyTo], [["studio", "pi"], expected, undefined]);
  assert.deepEqual(several.copy, { source: { path: "./site" }, destination: { path: "/srv/" }, recursive: true });
  // Every paired device but the gateway, with the path on each after the colon.
  for (const all of ["--all", "-a"]) {
    const config = parseOptions(["cp", all, "-T", "./dots", ":~/.config"]);
    assert.deepEqual([names(config), config.copy?.destination, config.copy?.noTargetDirectory], [["pi", "studio"], { path: "~/.config" }, true]);
  }
  assert.deepEqual(parseOptions(["cp", "a", "studio,pi:"]).copy?.destination, { path: "" });
  assert.equal(parseOptions(["cp", "a", "studio:"]).fleet, undefined, "one device copies as before");
  assert.throws(() => parseOptions(["cp", "a", "studio,missing:x"]), /No paired device is saved as missing/);
  assert.throws(() => parseOptions(["cp", "a", "studio,:x"]), /commas alone: cns cp \.\/setup\.sh studio,nas:bin\//);
  assert.throws(() => parseOptions(["cp", "--all", "a", "studio:x"]), /^Error: With --all, write the destination as :PATH, the path on each device, as in cns cp --all \.\/setup\.sh :bin\/\.$/);
  assert.throws(() => parseOptions(["cp", "--all", "a", "x"]), /write the destination as :PATH/);
  assert.throws(() => parseOptions(["cp", "studio,pi:x", "."]), /^Error: cp copies from one device: cns cp DEVICE:PATH DESTINATION, once for each device\.$/);
  assert.throws(() => parseOptions(["cp", "a", ":bin/"]), { message: "Name the paired device before the colon: DEVICE:bin/; or give --all to copy to every paired device." });
  // A source on a paired device: the two cns cp that copy it through here, each ready to paste.
  const viaHere = (argv: string[]) => { try { parseOptions(argv); } catch (error) { return (error as Error).message; } };
  const refused = "cp copies to several devices only from this device. Copy the source here first, then from here:\n";
  assert.equal(viaHere(["cp", "-r", "studio:My Docs", "pi,studio:~/backup/"]), `${refused}  cns cp -r 'studio:My Docs' .\n  cns cp -r './My Docs' 'pi,studio:~/backup/'`);
  assert.equal(viaHere(["cp", "-T", "--all", "studio:x", ":y z"]), `${refused}  cns cp studio:x .\n  cns cp -T --all ./x ':y z'`);
  assert.equal(viaHere(["cp", "-r", "studio:", "pi,studio:"]), `${refused}  cns cp -r -T studio: ./studio\n  cns cp -r ./studio pi,studio:`);
  // A path that does not end in a folder's own name is copied here under the device's name, never one that may be another folder here.
  assert.equal(viaHere(["cp", "-r", "studio:foo/..", "pi,studio:"]), `${refused}  cns cp -r -T studio:foo/.. ./studio\n  cns cp -r ./studio pi,studio:`);
  assert.equal(viaHere(["cp", "-r", "pc:C:\\", "pi,studio:"]), `${refused}  cns cp -r -T 'pc:C:\\' ./pc\n  cns cp -r ./pc pi,studio:`);
  assert.equal(viaHere(["cp", "-r", "studio:~/", "pi,studio:"]), `${refused}  cns cp -r -T 'studio:~/' ./studio\n  cns cp -r ./studio pi,studio:`);
  assert.equal(viaHere(["cp", "pc:C:\\Users\\me\\a.txt", "pi,studio:"]), `${refused}  cns cp 'pc:C:\\Users\\me\\a.txt' .\n  cns cp ./a.txt pi,studio:`);
});

test("cp between two paired devices connects to the source and names the destination", { skip: !posix }, () => {
  const other = generateIdentity();
  savePairedPeer("nas", { publicKey: other.publicKey, addresses: ["ws://192.168.1.11:47381"], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: expandGrants(["files"]) } });
  const config = parseOptions(["cp", "-r", "studio:~/photos", "nas:backup/"]);
  assert.equal(config.expect.name, "studio");
  assert.deepEqual([config.copyTo?.name, config.copyTo?.publicKey], ["nas", other.publicKey]);
  assert.deepEqual(config.copy, { source: { device: "studio", path: "~/photos" }, destination: { device: "nas", path: "backup/" }, recursive: true });
});

test("open takes one DEVICE:PATH, and says how to write one for a path here", { skip: !posix }, () => {
  const config = parseOptions(["open", "studio:~/My Docs/report.pdf"]);
  assert.deepEqual([config.role, config.open, config.expect.name], ["open", "~/My Docs/report.pdf", "studio"]);
  assert.equal(parseOptions(["open", "studio:"]).open, "");
  assert.throws(() => parseOptions(["open", "./report.pdf"]), /^Error: open opens a file on a paired device: cns open DEVICE:PATH, such as cns open studio:~\/report\.pdf\.$/);
  for (const argv of [["open", "studio:a.pdf", "studio:b.pdf"], ["open", "-D", "studio", "a.pdf"], ["open", "-r", "studio:a.pdf"]]) assert.throws(() => parseOptions(argv), argv.join(" "));
  // cns run's several devices are not cns open's: a comma list and --all are refused, not read as one device.
  assert.throws(() => parseOptions(["open", "studio,nas:report.pdf"]), /^Error: open opens one file from one device: cns open DEVICE:PATH, once for each device\.$/);
  assert.throws(() => parseOptions(["open", "--all", "studio:report.pdf"]), /unknown option '--all'/);
  assert.throws(() => parseOptions(["open", "-a", "studio:report.pdf"]), /unknown option '-a'/);
});

test("cp --find and open --find take part of a file's name, and cp --find copies to this device only", { skip: !posix }, () => {
  // The device is found later, by the search: the name and the command as typed go with the rest.
  const copy = parseOptions(["cp", "--find", "-r", "Report 2026", "./in"]);
  assert.deepEqual([copy.role, copy.expect, copy.find, copy.copy], ["cp", undefined, { pattern: "Report 2026", newest: false }, { source: { path: "" }, destination: { path: "./in" }, recursive: true }]);
  assert.deepEqual("argv" in copy && copy.argv, ["cp", "--find", "-r", "Report 2026", "./in"]);
  assert.equal(parseOptions(["cp", "-F", "-N", "report", "."]).find?.newest, true);
  assert.equal("wake" in copy && copy.wake, true);
  const open = parseOptions(["open", "--newest", "--find", "studio:x"]);
  assert.deepEqual([open.role, open.expect, open.find, open.open], ["open", undefined, { pattern: "studio:x", newest: true }, undefined]);
  // Without --find, DEVICE:PATH as before; --newest alone is refused.
  assert.equal(parseOptions(["open", "studio:report.pdf"]).find, undefined);
  assert.throws(() => parseOptions(["open", "--newest", "studio:report.pdf"]), { message: "--newest goes with --find: cns open --find NAME --newest." });
  assert.throws(() => parseOptions(["cp", "-N", "studio:a", "."]), { message: "--newest goes with --find: cns cp --find NAME --newest DEST." });
  // A destination on a paired device, on several or on every one is refused, with the commands that copy the file there.
  const only = "cp --find copies the file it finds to this device only, so the destination is a path here.";
  assert.throws(() => parseOptions(["cp", "--find", "my report", "studio:~/in"]), { message: `${only} To copy it to studio, find it with cns find 'my report', then copy it there: cns cp DEVICE:PATH 'studio:~/in'` });
  // Each word pastes as typed: a leading ~ stays, and a control character is an escape.
  assert.throws(() => parseOptions(["cp", "--find", "~x\n", "studio:d"]), { message: `${only} To copy it to studio, find it with cns find $'~x\\n', then copy it there: cns cp DEVICE:PATH studio:d` });
  assert.throws(() => parseOptions(["cp", "--find", "report", "studio,pi:in/"]), { message: `${only} To copy it to several devices, copy it here first, then from here:\n  cns cp --find report .\n  cns cp ./NAME studio,pi:in/` });
  assert.throws(() => parseOptions(["cp", "--find", "--all", "report", ":in/"]), { message: `${only} To copy it to several devices, copy it here first, then from here:\n  cns cp --find report .\n  cns cp --all ./NAME :in/` });
  assert.throws(() => parseOptions(["cp", "--find", "--all", "report", "./in"]), { message: `${only} To copy it to several devices, copy it here first, then from here:\n  cns cp --find report .\n  cns cp --all ./NAME :PATH` });
  assert.throws(() => parseOptions(["cp", "--find", "report", ":in/"]), /^Error: cp --find copies the file it finds to this device only/);
  assert.throws(() => parseOptions(["cp", "--find", "report", ""]), { message: "cp --find needs a destination here: cns cp --find NAME ., or a path on this device." });
});

test("DEVICE:PATH is told from local paths", () => {
  assert.deepEqual(splitRemote("studio:/srv/app"), { target: "studio", path: "/srv/app" });
  assert.throws(() => splitRemote(":~/x"), /Name the paired device/);
  assert.equal(splitRemote("./a:b"), undefined);
  assert.equal(splitRemote("dir/a:b"), undefined);
  assert.equal(splitRemote("C:\\Users\\me", "win32"), undefined);
  assert.deepEqual(splitRemote("C:/Users", "linux"), { target: "C", path: "/Users" });
  // Several devices are never a drive letter, nor is a path after them local.
  assert.deepEqual(splitRemote("studio,nas:C:\\bin\\", "win32"), { target: "studio,nas", path: "C:\\bin\\" });
  assert.deepEqual(splitRemote("c,d:x", "win32"), { target: "c,d", path: "x" });
  assert.equal(splitRemote(".\\a,b:c", "win32"), undefined);
});
