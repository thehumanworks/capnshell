import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCli } from "./cli-program.js";
import { complete, completeCommand, localLookups, LOOKUP_MS, MAX_CANDIDATES, MAX_NAME, quote, SHELLS, unquote, type Borrowed, type Lookups } from "./completion.js";
import { makePrivateDirectory } from "./config.js";
import type { FileKind } from "./files.js";
import { fingerprint, generateIdentity } from "./identity.js";
import { PERMISSIONS, revokeDevice, savePairedPeer, type Grant } from "./peers.js";
import { cliEnvironment, cliInvocation } from "./test-support.js";

/** A device as completion sees it through the local daemon's link: its files by absolute directory, and its sessions. */
interface FakeDevice {
  outgoing?: readonly Grant[];
  platform?: string;
  cwd?: string;
  directories?: Record<string, Array<{ name: string; kind: FileKind }>>;
  sessions?: string[];
  /** No daemon link to it: borrow finds none. */
  unlinked?: boolean;
  /** The call that never answers. */
  hangs?: "borrow" | "readdir" | "sessions";
}

function lookups(devices: Record<string, FakeDevice>) {
  const borrowed: string[] = [];
  const closed: string[] = [];
  const never = new Promise<never>(() => {});
  const fake: Lookups = {
    devices: () => Object.entries(devices).map(([name, device]) => ({ name, outgoing: device.outgoing ?? PERMISSIONS })),
    async borrow(name) {
      borrowed.push(name);
      const device = devices[name];
      if (!device || device.unlinked) return undefined;
      if (device.hangs === "borrow") return never;
      const remote: Borrowed = {
        info: async () => ({ platform: (device.platform ?? "linux") as NodeJS.Platform, cwd: device.cwd ?? "/home/me" }),
        readdir: async (directory) => {
          if (device.hangs === "readdir") return never;
          // As a file system does, with or without a trailing separator.
          const entries = device.directories?.[directory] ?? device.directories?.[directory.replace(/[\\/]+$/, "")];
          if (!entries) throw new Error(`ENOENT: no such file or directory, scandir '${directory}'`);
          return entries;
        },
        sessions: async () => device.hangs === "sessions" ? never : (device.sessions ?? []).map((session) => ({ name: session })),
        close: () => { closed.push(name); },
      };
      return remote;
    },
  };
  return { fake, borrowed, closed };
}

const program = createCli();
const studio: FakeDevice = {
  cwd: "/home/me",
  sessions: ["build", "work"],
  directories: {
    "/home/me": [{ name: "notes.txt", kind: "file" }, { name: "My Docs", kind: "directory" }, { name: ".config", kind: "directory" }, { name: "src", kind: "symlink" }],
    "/home/me/My Docs": [{ name: "report.txt", kind: "file" }],
    "/srv": [{ name: "app", kind: "directory" }, { name: "apt.log", kind: "file" }],
  },
};
const at = (words: string[], devices: Record<string, FakeDevice> = { studio, stash: { outgoing: ["shell"] }, nas: {} }) => {
  const { fake } = lookups(devices);
  return complete(program, words, fake);
};

test("commands and options come from the program, without hidden ones", async () => {
  const top = await at([""]);
  for (const name of ["run", "shell", "cp", "sessions", "peer", "completion", "help"]) assert.ok(top.includes(name), name);
  assert.ok(!top.includes("__complete"));
  assert.deepEqual(await at(["s"]), ["screen", "secret", "serve", "sessions", "shell", "skills", "status", "stop"]);
  assert.deepEqual(await at(["peer", "re"]), ["remove", "revoke"]);
  assert.deepEqual(await at(["cp", "-"]), ["--all", "--find", "--help", "--newest", "--no-target-directory", "--no-wake", "--recursive"]);
  assert.deepEqual(await at(["forward", "-"]), ["--device", "--help", "--json", "--keep", "--list", "--local", "--no-wake", "--state", "--stop"]);
  for (const command of ["run", "shell"]) assert.ok((await at([command, "--no"])).includes("--no-wake"), command);
  assert.deepEqual(await at(["sessions", "-"]), ["--device", "--help", "--json", "--lines", "--peek", "--watch"]);
  assert.deepEqual(await at(["-"]), ["--help", "--token-file", "--usage-spec", "--version"]);
  // The daemon's own options are hidden.
  assert.deepEqual(await at(["daemon", "--"]), ["--help"]);
  assert.deepEqual(await at(["completion", ""]), [...SHELLS].sort());
});

test("paired devices complete wherever a command names one", async () => {
  for (const words of [["run", ""], ["shell", ""], ["sessions", ""], ["kill", ""], ["doctor", ""], ["upgrade", ""], ["wake", ""], ["mcp", ""], ["ui", ""], ["peer", "remove", ""], ["peer", "grant", ""], ["run", "--device", ""], ["wake", "studio", "--via", ""], ["audit", "--peer", ""], ["mesh", "join", "--via", ""], ["forward", ""], ["forward", "-D", ""], ["forward", "--stop", ""], ["forward", "--keep", ""], ["proxy", ""], ["proxy", "-D", ""]]) {
    assert.deepEqual(await at(words), ["nas", "stash", "studio"], words.join(" "));
  }
  assert.deepEqual(await at(["run", "st"]), ["stash", "studio"]);
  assert.deepEqual(await at(["run", "-D", "st"]), ["stash", "studio"]);
  // Only the first operand is a device; after --, the command is the remote shell's.
  assert.deepEqual(await at(["run", "studio", ""]), []);
  assert.deepEqual(await at(["run", "studio", "--", ""]), []);
  assert.deepEqual(await at(["forward", "studio", ""]), []);
  assert.deepEqual(await at(["forward", "-D", "studio", ""]), []);
  assert.deepEqual(await at(["proxy", "studio", ""]), []);
  assert.deepEqual(await at(["pair", ""]), []);
  // cns find PATTERN DEVICE...: every operand after the pattern.
  assert.deepEqual(await at(["find", ""]), []);
  for (const words of [["find", "report", ""], ["find", "report", "nas", ""], ["find", "-D", ""]]) assert.deepEqual(await at(words), ["nas", "stash", "studio"], words.join(" "));
  // Grant words, port:N among them, are not completed, for a device or a mesh.
  for (const words of [["peer", "grant", "studio", ""], ["peer", "grant", "studio", "po"], ["mesh", "join", "--allow", ""], ["mesh", "join", "--allow", "po"]]) assert.deepEqual(await at(words), [], words.join(" "));
  // A mesh's members, and the devices at a gateway, are not the devices paired here.
  for (const words of [["mesh", "add", "home", ""], ["gateway", "remove", "--device", ""], ["secret", "get", "x", "-D", ""]]) assert.deepEqual(await at(words), [], words.join(" "));
});

test("a device's named sessions complete through its link, when it lets this device list them", async () => {
  assert.deepEqual(await at(["screen", "studio", ""]), ["build", "work"]);
  assert.deepEqual(await at(["keys", "studio", "w"]), ["work"]);
  assert.deepEqual(await at(["keys", "-D", "studio", ""]), ["build", "work"]);
  assert.deepEqual(await at(["kill", "--device", "studio", "--session", ""]), ["build", "work"]);
  assert.deepEqual(await at(["shell", "studio", "--attach", "b"]), ["build"]);
  assert.deepEqual(await at(["ui", "studio/"]), ["studio/build", "studio/work"]);
  assert.deepEqual(await at(["ui", "-D", "studio", "-s", ""]), ["build", "work"]);
  // The keys after the session are not looked up.
  assert.deepEqual(await at(["keys", "studio", "build", ""]), []);
  // Without a device, the session's device is found from its name: every device's sessions are offered,
  // and cns screen's argument is a device or a session.
  const both = { studio, nas: { sessions: ["claude"] }, stash: { outgoing: ["shell"] as Grant[], sessions: ["secret"] } };
  assert.deepEqual(await at(["screen", ""], both), ["claude", "build", "nas", "stash", "studio", "work"].sort());
  assert.deepEqual(await at(["screen", "c"], both), ["claude"]);
  assert.deepEqual(await at(["screen", "claude", ""], both), []);
  assert.deepEqual(await at(["shell", "--attach", ""], both), ["build", "claude", "work"]);
  assert.deepEqual(await at(["keys", "--to", ""], both), ["build", "claude", "work"]);
  // After --to, every argument is typed: nothing is offered.
  assert.deepEqual(await at(["keys", "--to", "build", ""], both), []);
  assert.deepEqual(await at(["keys", "--to", "build", "Enter", ""], both), []);
  assert.deepEqual(await at(["screen", "-s", ""], both), ["build", "claude", "work"]);
  assert.deepEqual(await at(["kill", ""], both), ["nas", "stash", "studio"]);
  // The link is closed once the lookup is done, for sessions and for paths.
  const done = lookups({ studio });
  await complete(program, ["screen", "studio", ""], done.fake);
  await complete(program, ["cp", "studio:"], done.fake);
  assert.deepEqual(done.closed, ["studio", "studio"]);
  // stash grants no sessions:list, so it is not asked; an unknown device neither.
  const { fake, borrowed } = lookups({ studio, stash: { outgoing: ["shell"], sessions: ["secret"] } });
  assert.deepEqual(await complete(program, ["screen", "stash", ""], fake), []);
  assert.deepEqual(await complete(program, ["screen", "laptop", ""], fake), []);
  assert.deepEqual(borrowed, []);
  // Names cns would refuse are dropped, whatever the device sends.
  assert.deepEqual(await at(["screen", "studio", ""], { studio: { sessions: ["ok", "$(reboot)", "a b", "-x", "x".repeat(65)] } }), ["ok"]);
});

test("cns cp completes DEVICE: and then the device's paths, one directory at a time", async () => {
  assert.deepEqual(await at(["cp", ""]), ["nas:", "stash:", "studio:"]);
  assert.deepEqual(await at(["cp", "./build.tar.gz", "stu"]), ["studio:"]);
  assert.deepEqual(await at(["cp", "-r", "st"]), ["stash:", "studio:"]);
  // A local path is left to the shell.
  assert.deepEqual(await at(["cp", "./st"]), []);
  assert.deepEqual(await at(["cp", "/tmp/x"]), []);
  // The home, with hidden entries once a dot is typed; a link is offered as a file, wherever it points.
  assert.deepEqual(await at(["cp", "studio:"]), ["studio:My Docs/", "studio:notes.txt", "studio:src"]);
  assert.deepEqual(await at(["cp", "studio:."]), ["studio:.config/"]);
  assert.deepEqual(await at(["cp", "studio:~/"]), ["studio:~/My Docs/", "studio:~/notes.txt", "studio:~/src"]);
  assert.deepEqual(await at(["cp", "studio:~"]), ["studio:~/"]);
  assert.deepEqual(await at(["cp", "studio:~/My"]), ["studio:~/My Docs/"]);
  assert.deepEqual(await at(["cp", "studio:My Docs/"]), ["studio:My Docs/report.txt"]);
  assert.deepEqual(await at(["cp", "notes.txt", "studio:/srv/ap"]), ["studio:/srv/app/", "studio:/srv/apt.log"]);
  assert.deepEqual(await at(["cp", "studio:/nowhere/"]), []);
  // With --find, the first is part of a file's name and the destination a path here: both are left to the shell, and so is open's.
  for (const words of [["cp", "--find", ""], ["cp", "-F", "report", "st"], ["cp", "-r", "--find", "report", ""], ["open", "--find", "st"], ["open", "-F", ""]]) {
    assert.deepEqual(await at(words), [], words.join(" "));
  }
  assert.deepEqual(await at(["open", "-N", "st"]), ["stash:", "studio:"], "--newest alone changes nothing");
});

test("cns cp completes several devices, studio,nas:, and then the first one's paths", async () => {
  assert.deepEqual(await at(["cp", "./setup.sh", "studio,"]), ["studio,nas:", "studio,stash:"]);
  assert.deepEqual(await at(["cp", "./setup.sh", "studio,n"]), ["studio,nas:"]);
  assert.deepEqual(await at(["cp", "./setup.sh", "nas,studio,"]), ["nas,studio,stash:"]);
  assert.deepEqual(await at(["cp", "./setup.sh", "studio,nas:~/My"]), ["studio,nas:~/My Docs/"]);
  assert.deepEqual(await at(["cp", "./setup.sh", "studio,nas:/srv/ap"]), ["studio,nas:/srv/app/", "studio,nas:/srv/apt.log"]);
  // A local path with a comma, or a name that is not a paired device, is left to the shell.
  assert.deepEqual(await at(["cp", "./a,"]), []);
  assert.deepEqual(await at(["cp", "notes,"]), []);
  // The source, and cns open, take one device.
  assert.deepEqual(await at(["cp", "studio,"]), []);
  assert.deepEqual(await at(["cp", "-r", "studio,nas:~/My"]), []);
  assert.deepEqual(await at(["open", "studio,"]), []);
  assert.deepEqual(await at(["open", "studio,nas:~/My"]), []);
});

test("cns open completes one DEVICE:PATH, as cns cp does", async () => {
  assert.deepEqual(await at(["open", "st"]), ["stash:", "studio:"]);
  assert.deepEqual(await at(["open", "studio:My Docs/"]), ["studio:My Docs/report.txt"]);
  assert.deepEqual(await at(["open", "studio:notes.txt", ""]), []);
});

test("cns mount completes devices, alone or as DEVICE:PATH, one after another", async () => {
  assert.deepEqual(await at(["mount", "st"]), ["stash", "stash:", "studio", "studio:"]);
  assert.deepEqual(await at(["mount", "studio:My"]), ["studio:My Docs/"]);
  assert.deepEqual(await at(["mount", "studio:My Docs/", "n"]), ["nas", "nas:"]);
  assert.deepEqual(await at(["mount", "--all", "studio:~/My"]), ["studio:~/My Docs/"]);
});

test("paths on a Windows device keep the separator typed, and its drive letters", async () => {
  const windows: FakeDevice = {
    platform: "win32", cwd: "C:\\Users\\me",
    directories: { "C:\\Users\\me": [{ name: "Documents", kind: "directory" }], "C:\\": [{ name: "Users", kind: "directory" }, { name: "Windows", kind: "directory" }], "C:/": [{ name: "Users", kind: "directory" }] },
  };
  assert.deepEqual(await at(["cp", "pc:"], { pc: windows }), ["pc:Documents/"]);
  assert.deepEqual(await at(["cp", "pc:C:\\U"], { pc: windows }), ["pc:C:\\Users\\"]);
  assert.deepEqual(await at(["cp", "pc:C:/U"], { pc: windows }), ["pc:C:/Users/"]);
  assert.deepEqual(await at(["cp", "pc:~\\"], { pc: windows }), ["pc:~\\Documents\\"]);
});

test("a device without the files grant gets no path completion, and is not asked", async () => {
  const { fake, borrowed } = lookups({ stash: { outgoing: ["shell", "sessions:list"], directories: { "/home/me": [{ name: "x", kind: "file" }] } } });
  assert.deepEqual(await complete(program, ["cp", "stash:"], fake), []);
  assert.deepEqual(borrowed, []);
});

test("without a daemon link, a lookup offers nothing; one that does not answer is given up within the deadline", async () => {
  assert.deepEqual(await at(["screen", "studio", ""], { studio: { ...studio, unlinked: true } }), []);
  for (const hangs of ["borrow", "readdir", "sessions"] as const) {
    const { fake, closed } = lookups({ studio: { ...studio, hangs } });
    const started = performance.now();
    assert.deepEqual(await complete(program, hangs === "sessions" ? ["kill", "studio", ""] : ["cp", "studio:"], fake), [], hangs);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= LOOKUP_MS - 20 && elapsed < LOOKUP_MS + 250, `${hangs}: gave up after ${Math.round(elapsed)} ms`);
    // A link it got is closed, which ends the call still waiting on it.
    assert.deepEqual(closed, hangs === "borrow" ? [] : ["studio"], hangs);
  }
  const failing: Lookups = { devices: () => [{ name: "studio", outgoing: PERMISSIONS }], borrow: async () => { throw new Error("Permission denied: files not granted to laptop."); } };
  assert.deepEqual(await complete(program, ["cp", "studio:"], failing), []);
});

test("names from another device that a shell or terminal would misread are dropped, and the rest capped", async () => {
  const listing = (names: string[]) => lookups({ studio: { directories: { "/home/me": names.map((name) => ({ name, kind: "file" as const })) } } }).fake;
  const misread = ["tab\there", "new\nline", "bell\x07", "rtl\u202eevil", "zero\u200bwidth", "esc\x1b[31m", "lone\ud800", "\udfffhalf", "x".repeat(MAX_NAME + 1)];
  assert.deepEqual(await printed(["bash", "cp", "studio:"], listing(["ok", ...misread])), ["studio:ok"]);
  // A name as long as a file system allows is offered.
  const long = "y".repeat(MAX_NAME);
  assert.deepEqual(await printed(["bash", "cp", "studio:"], listing([long])), [`studio:${long}`]);
  const many = Array.from({ length: MAX_CANDIDATES + 50 }, (_, index) => `f${String(index).padStart(4, "0")}`);
  assert.deepEqual(await printed(["bash", "cp", "studio:"], listing(many)), many.slice(0, MAX_CANDIDATES).map((name) => `studio:${name}`));
});

/** What cns __complete prints, line by line, and that it prints nothing on stderr. */
async function printed(args: string[], fake: Lookups): Promise<string[]> {
  const out: string[] = [];
  const write = process.stdout.write;
  const error = process.stderr.write;
  process.stdout.write = ((chunk: string) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => { throw new Error("completion wrote to stderr"); }) as typeof process.stderr.write;
  try { assert.equal(await completeCommand(program, args, fake), 0); }
  finally { process.stdout.write = write; process.stderr.write = error; }
  return out.join("").split("\n").filter(Boolean);
}

test("cns __complete quotes for the shell, takes the words as the shell gives them, and fails quietly", async () => {
  const devices = { studio: { directories: { "/home/me": [{ name: "My Docs", kind: "directory" as const }, { name: "it's $(id).txt", kind: "file" as const }] } } };
  const { fake } = lookups(devices);
  assert.deepEqual(await printed(["bash", "cp", "studio:"], fake), ["studio:My\\ Docs/", "studio:it\\'s\\ \\$\\(id\\).txt"]);
  assert.deepEqual(await printed(["bash", "cp", "studio:My\\ D"], fake), ["studio:My\\ Docs/"]);
  assert.deepEqual(await printed(["bash", "cp", "studio:\"My D\""], fake), ["studio:My\\ Docs/"]);
  // Inside a quote the word leaves open, bash would quote a candidate again: nothing is offered.
  for (const word of ["'studio:My D", "\"studio:My D", "studio:'it", "studio:My\\ D\""]) assert.deepEqual(await printed(["bash", "cp", word], fake), [], word);
  assert.deepEqual(await printed(["pwsh", "cp", "studio:"], fake), ["'studio:My Docs/'", "'studio:it''s $(id).txt'"]);
  assert.deepEqual(await printed(["pwsh", "cp", "'studio:My D'"], fake), ["'studio:My Docs/'"]);
  // The PowerShell script writes the word not yet typed as ''.
  assert.deepEqual(await printed(["pwsh", "cp", "''"], fake), ["studio:"]);
  assert.deepEqual(await printed(["zsh", "cp", "studio:"], fake), ["studio:My Docs/", "studio:it's $(id).txt"]);
  assert.deepEqual(await printed(["fish", "cp", "studio:it"], fake), ["studio:it's $(id).txt"]);
  assert.deepEqual(await printed(["bash"], fake), (await complete(program, [""], fake)));
  for (const args of [[], ["tcsh", ""], ["bash", "cp", ":x"], ["bash", "--", "-V"], ["bash", "ui", "/"]]) assert.deepEqual(await printed(args, fake), [], args.join(" "));
});

test("device names are the records here, without removed devices, and a bad record is skipped quietly", (t) => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cns-complete-peers-")));
  makePrivateDirectory(dir);
  const saved = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = dir;
  t.after(() => { if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved; rmSync(dir, { recursive: true, force: true }); });
  const add = (name: string) => {
    const { publicKey } = generateIdentity();
    savePairedPeer(name, { publicKey, addresses: [], pairedAt: new Date().toISOString(), grants: { incoming: [], outgoing: ["files"] } });
    return publicKey;
  };
  add("studio");
  // A record left behind after cns peer remove, as from a backup.
  revokeDevice(fingerprint(add("lost")));
  writeFileSync(path.join(dir, "peers", "junk"), "not a record", { mode: 0o600 });
  const error = process.stderr.write;
  process.stderr.write = (() => { throw new Error("completion wrote to stderr"); }) as typeof process.stderr.write;
  try { assert.deepEqual(localLookups().devices(), [{ name: "studio", outgoing: ["files"] }]); }
  finally { process.stderr.write = error; }
});

test("cns __complete only reads what is here: a mesh bot token in CNS_TOKEN is left alone", (t) => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cns-complete-token-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, "config");
  makePrivateDirectory(config);
  const { file, args } = cliInvocation(["__complete", "bash", "run", ""]);
  const run = spawnSync(file, args, { encoding: "utf8", env: cliEnvironment({ CNS_CONFIG_DIR: config, HOME: home, CNS_TOKEN: "garbage", CNS_RELAY: "off" }) });
  assert.deepEqual([run.status, run.stderr], [0, ""]);
  // Acting on a token writes the bot's identity, peers and meshes.
  assert.deepEqual(readdirSync(config), []);
});

test("quoting for bash and PowerShell reads back as the name it quotes", () => {
  const names = ["plain", "My Docs", "it's", "a\"b", "$HOME", "`id`", "$(id)", "a*b?[c]", "x;y&z|w", "<in>", "!bang", "{a,b}", "back\\slash", "C:\\Users\\", "日本語", "‘smart’", "#hash", "@at", "a,b", "x~y", "50%"];
  for (const name of names) {
    assert.equal(unquote("bash", quote("bash", name)), name, `bash ${name}`);
    assert.equal(unquote("pwsh", quote("pwsh", name)), name, `pwsh ${name}`);
  }
  // On stdin: an argument to bash on Windows goes through the command line's own quoting, which loses backslashes.
  const bash = spawnSync("bash", ["-s"], { input: `printf '%s\\n' ${names.map((name) => quote("bash", name)).join(" ")}\n`, encoding: "utf8" });
  if (!bash.error) assert.deepEqual(bash.stdout.split("\n").slice(0, -1), names);
  assert.equal(quote("bash", "studio:~/notes.txt"), "studio:~/notes.txt");
  assert.equal(quote("pwsh", "studio:~/notes.txt"), "studio:~/notes.txt");
  assert.equal(quote("pwsh", "--json"), "--json");
  assert.equal(unquote("bash", "\"a\\ b\\$c\""), "a\\ b$c");
  assert.equal(unquote("bash", "a\\"), "a\\");
  assert.equal(unquote("pwsh", "\"a`\"b\""), "a\"b");
  assert.equal(unquote("pwsh", "'it''s'"), "it's");
  assert.equal(unquote("zsh", "a\\ b"), "a\\ b");
});

test("cns task completes its subcommands and the saved jobs, rm a saved job, and add a device after the name", async () => {
  const { fake } = lookups({ studio, nas: {} });
  const asked: Array<string | undefined> = [];
  const withJobs: Lookups = { ...fake, jobs: (state) => { asked.push(state); return ["watch", "agent"]; } };
  const offered = (words: string[]) => complete(program, words, withJobs);
  assert.deepEqual(await offered(["task", ""]), ["add", "agent", "help", "list", "rm", "watch"]);
  assert.deepEqual(await offered(["task", "w"]), ["watch"]);
  assert.deepEqual(await offered(["task", "rm", ""]), ["agent", "watch"]);
  assert.deepEqual(await offered(["task", "add", ""]), []);
  assert.deepEqual(await offered(["task", "add", "build", ""]), ["nas", "studio"]);
  assert.deepEqual(await offered(["task", "add", "build", "studio", ""]), []);
  assert.deepEqual(await offered(["task", "add", "build", "studio", "--", ""]), []);
  // --state names the daemon's state, beside which the jobs are kept.
  await offered(["task", "--state", "/srv/other.json", ""]);
  assert.equal(asked.at(-1), "/srv/other.json");
  // Without jobs, only the subcommands; a command with subcommands and no operand offers only them.
  assert.deepEqual(await complete(program, ["task", ""], fake), ["add", "help", "list", "rm"]);
  assert.deepEqual(await offered(["queue", ""]), ["cancel", "help", "list"]);
});

test("the saved jobs complete from the file beside the daemon's state, and a damaged one offers none", (t) => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cns-complete-jobs-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, "daemon.json");
  writeFileSync(path.join(home, "daemon-tasks.json"), JSON.stringify({ version: 1, jobs: [{ name: "watch", device: "studio", publicKey: generateIdentity().publicKey, command: "make", savedAt: 1 }] }), { mode: 0o600 });
  assert.deepEqual(localLookups().jobs!(state), ["watch"]);
  writeFileSync(path.join(home, "daemon-tasks.json"), "{", { mode: 0o600 });
  assert.deepEqual(localLookups().jobs!(state), []);
});
