import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { AuthError } from "./auth.js";
import { everywhereExitCode, formatEverywhere, listEverywhere, notesEverywhere, pickDevice, type DeviceSessions, type FleetDevice } from "./fleet-sessions.js";
import type { PtySessionInfo } from "./shell.js";
import { withDevice } from "./commands/sessions-everywhere.js";
import { pasteWord } from "./paste.js";

const LISTING = ["sessions:list"] as const;
const device = (name: string, outgoing: FleetDevice["outgoing"] = LISTING): FleetDevice => ({ name, outgoing });
const session = (name: string, more: Partial<PtySessionInfo> = {}): PtySessionInfo => ({
  name, command: null, cwd: "/home/tomas", pid: 100, cols: 80, rows: 24, title: "", startedAt: "2026-11-11T00:00:00.000Z",
  running: true, exit: null, viewers: 0, outputBytes: 0, owner: null, ...more,
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("devices that may not be listed are reported without being asked", async () => {
  const asked: string[] = [];
  const results = await listEverywhere([device("lf"), device("gateway", []), device("nas", ["shell", "sessions:create", "sessions:view"])], async (target) => {
    asked.push(target.name);
    return { sessions: [], via: "direct" };
  });
  assert.deepEqual(asked, ["lf"]);
  assert.deepEqual(results.map((result) => [result.device, result.state]), [["lf", "listed"], ["gateway", "not-granted"], ["nas", "not-granted"]]);
  const skipped = results[1] as Extract<DeviceSessions, { state: "not-granted" }>;
  assert.match(skipped.reason, /does not let this device list its sessions \(sessions:list\); cns doctor gateway/);
});

test("every device is asked at once and reported in the order given, however it answers", async () => {
  const started: string[] = [];
  const results = await listEverywhere([device("slow"), device("denied"), device("gone"), device("stranger"), device("asleep"), device("quick")], async (target) => {
    started.push(target.name);
    if (target.name === "slow") { await pause(80); return { sessions: [session("shell-1")], via: "relay" }; }
    if (target.name === "denied") throw new Error("Permission denied: sessions:list not granted to laptop.");
    if (target.name === "gone") throw new Error("connect ECONNREFUSED 127.0.0.1:47381");
    if (target.name === "stranger") throw new AuthError("not-paired", "This device is not paired here.");
    if (target.name === "asleep") throw new AuthError("closed", "The other side closed the connection: The device did not answer through the relay.");
    return { sessions: [session("build")], via: "direct" };
  });
  assert.equal(started.length, 6, "a slow device does not hold back the others");
  // A relay that closed the connection to a device that did not answer refused nothing.
  assert.deepEqual(results.map((result) => [result.device, result.state]), [
    ["slow", "listed"], ["denied", "refused"], ["gone", "unreachable"], ["stranger", "refused"], ["asleep", "unreachable"], ["quick", "listed"],
  ]);
  assert.deepEqual(results[0], { device: "slow", state: "listed", sessions: [session("shell-1")], via: "relay" });
  // A refusal says what to run on the device that refused.
  assert.match((results[1] as { reason: string }).reason, /To allow it, run on denied: cns peer grant laptop sessions:list$/);
  assert.match((results[2] as { reason: string }).reason, /ECONNREFUSED/);
  assert.equal(everywhereExitCode(results), 1);
  assert.equal(everywhereExitCode(results.filter((result) => result.state === "listed")), 0);
  assert.equal(everywhereExitCode(results.filter((result) => result.state !== "refused")), 1, "an unreachable device fails the listing");
  assert.equal(everywhereExitCode(results.filter((result) => result.state !== "unreachable")), 1, "a refusal fails the listing");
});

test("a device that does not answer in time is unreachable, and the answer does not wait for it", async () => {
  let signalled: AbortSignal | undefined;
  const started = Date.now();
  const results = await listEverywhere([device("asleep"), device("awake")], async (target, signal) => {
    if (target.name === "awake") return { sessions: [], via: "direct" };
    signalled = signal;
    return await new Promise(() => {});
  }, { timeoutMs: 100 });
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(results[0], { device: "asleep", state: "unreachable", reason: "no answer within 100 ms" });
  assert.equal(signalled?.aborted, true, "the slow ask is told to stop, so it can close its connection");
  assert.equal(results[1]!.state, "listed");
});

test("stopping the listing rejects at once", async () => {
  const stop = new AbortController();
  const stopped = listEverywhere([device("a")], async () => await new Promise(() => {}), { signal: stop.signal });
  stop.abort(new Error("Interrupted"));
  await assert.rejects(stopped, /Interrupted/);
});

test("the table names each session's device and prefers the title a program set", () => {
  const results: DeviceSessions[] = [
    { device: "lf", state: "listed", via: "direct", sessions: [session("shell-1"), session("build", { command: "make test", running: false, exit: { exitCode: 2, signal: null, signalNumber: null, timedOut: false, elapsedMs: 1, error: null } })] },
    { device: "beelink", state: "not-granted", reason: "beelink does not let this device list its sessions" },
    { device: "thestudio", state: "listed", via: "relay", sessions: [session("main", { title: "Claude Code\u001b]0;evil\u0007", viewers: 1, cols: 293, rows: 48 })] },
  ];
  assert.equal(formatEverywhere(results), [
    "DEVICE     NAME     STATUS    SIZE    ATTACHED  TITLE OR COMMAND",
    "lf         shell-1  running   80x24   0         (login shell)",
    "lf         build    exited 2  80x24   0         make test",
    "thestudio  main     running   293x48  1         Claude Code?]0;evil?",
  ].join("\n"));
  assert.deepEqual(notesEverywhere(results), ["beelink: not listed: beelink does not let this device list its sessions"]);
  assert.equal(everywhereExitCode(results), 0, "a device that was never asked is not a failure");
});

test("with nothing to show, the notes say why", () => {
  assert.equal(formatEverywhere([]), "");
  assert.deepEqual(notesEverywhere([]), ["No paired devices. Run cns pair to pair with another device."]);
  const empty: DeviceSessions[] = [
    { device: "lf", state: "listed", via: "direct", sessions: [] },
    { device: "thestudio", state: "listed", via: "relay", sessions: [] },
    { device: "nas", state: "unreachable", reason: "no answer within 10 seconds" },
  ];
  assert.equal(formatEverywhere(empty), "");
  assert.deepEqual(notesEverywhere(empty), ["nas: unreachable: no answer within 10 seconds", "No named sessions on lf, thestudio."]);
});

test("a session named without its device is on the one device that runs it, and two or none are errors that say what to run", () => {
  const again = (device: string) => `cns screen ${device} claude`;
  const ended = { exitCode: 0, signal: null, signalNumber: null, timedOut: false, elapsedMs: 1, error: null };
  const listed = (name: string, ...sessions: PtySessionInfo[]): DeviceSessions => ({ device: name, state: "listed", via: "direct", sessions });
  const nas: DeviceSessions = { device: "nas", state: "unreachable", reason: "no answer within 10 seconds" };
  const phone: DeviceSessions = { device: "phone", state: "not-granted", reason: "phone does not let this device list its sessions (sessions:list); cns doctor phone checks what it grants now" };
  const studio = listed("studio", session("shell-1"), session("claude"));

  // One device runs it: that one, and nothing to say.
  assert.deepEqual(pickDevice([listed("lf", session("build")), studio, phone], "claude", again), { device: "studio" });
  // A device that was asked and did not answer may run one too, so the choice is said.
  assert.deepEqual(pickDevice([studio, nas, phone], "claude", again), { device: "studio", note: "Using claude on studio; nas could not be listed (cns sessions says why)." });

  // Two run it: never one of them, but the command for each.
  assert.throws(() => pickDevice([studio, listed("lf", session("claude")), nas], "claude", again),
    { message: "2 devices have a session named claude. Name the one you mean:\n  cns screen studio claude\n  cns screen lf claude" });

  // One that has ended counts only when none runs, and the choice is said either way.
  const finished = listed("lf", session("claude", { running: false, exit: { ...ended, exitCode: 2 } }));
  assert.deepEqual(pickDevice([finished, studio], "claude", again), { device: "studio", note: "Using claude on studio; the one on lf has ended." });
  assert.deepEqual(pickDevice([finished, listed("studio")], "claude", again), { device: "lf", note: "Using claude on lf, which has ended (exited 2): no device runs one by that name." });
  assert.throws(() => pickDevice([finished, listed("studio", session("claude", { running: false, exit: ended }))], "claude", again), /^Error: 2 devices have a session named claude\./);

  // None: the devices that could not be listed, with what to run.
  assert.throws(() => pickDevice([listed("lf", session("build")), nas, phone], "claude", again), { message: [
    "No paired device has a session named claude. cns sessions lists every device's sessions.",
    "nas: unreachable: no answer within 10 seconds. Run cns doctor nas to see why.",
    "phone: not listed: phone does not let this device list its sessions (sessions:list); cns doctor phone checks what it grants now",
  ].join("\n") });
  // A device's name is not a session's.
  assert.throws(() => pickDevice([studio], "studio", again), { message: "No paired device has a session named studio. cns sessions lists every device's sessions.\nstudio is a paired device: cns sessions studio lists its sessions." });
  assert.throws(() => pickDevice([], "claude", again), { message: "No paired devices. Run cns pair to pair with another device." });

  // A device not asked that lets this one do what the command does may have one too: a command
  // that writes lists each device, and another uses the one listed and says so.
  const keys = (device: string) => `cns keys ${device} claude C-c`;
  assert.throws(() => pickDevice([studio, phone], "claude", keys, { hidden: ["phone"], writes: true }), { message: [
    "studio has a session named claude; phone may have one too, as it does not let this device list its sessions. Name the one you mean:",
    "  cns keys studio claude C-c", "  cns keys phone claude C-c",
  ].join("\n") });
  assert.deepEqual(pickDevice([studio, phone], "claude", again, { hidden: ["phone"] }),
    { device: "studio", note: "Using claude on studio; phone may have one too, as it does not let this device list its sessions." });
  assert.throws(() => pickDevice([studio, listed("lf", session("claude")), phone], "claude", again, { hidden: ["phone"] }), { message: [
    "2 devices have a session named claude; phone may have one too, as it does not let this device list its sessions. Name the one you mean:",
    "  cns screen studio claude", "  cns screen lf claude", "  cns screen phone claude",
  ].join("\n") });
});

test("the command listed for each device is the one typed, with the device", () => {
  const as = (role: "shell" | "screen" | "keys" | "kill", argv: string[], shell: "bash" | "pwsh" = "bash") => withDevice({ role, name: "claude", argv }, "studio", shell);
  assert.equal(as("screen", ["screen", "claude", "--until", "two words", "-H", "5"]), "cns screen studio claude --until 'two words' -H 5");
  assert.equal(as("screen", ["-f", "screen", "screen", "-s", "claude"]), "cns -f screen screen studio -s claude");
  assert.equal(as("shell", ["shell", "--attach", "claude", "--kitty-keys", "--key", "C-b"]), "cns shell studio --attach claude --kitty-keys --key C-b");
  assert.equal(as("kill", ["kill", "claude"]), "cns kill studio claude");
  // keys: DEVICE NAME takes the place of --to NAME in each of its forms, before what it types; after --, every word is typed.
  assert.equal(as("keys", ["keys", "make test", "--to", "claude", "Enter"]), "cns keys studio claude 'make test' Enter");
  assert.equal(as("keys", ["keys", "-t", "claude", "-l", "--", "--to", ""]), "cns keys studio claude -l -- --to ''");
  assert.equal(as("keys", ["keys", "-t=claude", "~/bin/tool", "Enter"]), "cns keys studio claude '~/bin/tool' Enter");
  assert.equal(as("keys", ["keys", "--to=claude", "a\nb", "-l", "--", "-t=x"]), "cns keys studio claude $'a\\nb' -l -- -t=x");
  assert.equal(as("keys", ["keys", "--to=claude", "it's"], "pwsh"), "cns keys studio claude 'it''s'");
  // -t last of several short options takes the next word as --to does: both go, and the other options stay.
  for (const shell of ["bash", "pwsh"] as const) {
    assert.equal(as("keys", ["keys", "-lt", "claude", "C-c"], shell), "cns keys studio claude -l C-c", shell);
    assert.equal(as("keys", ["keys", "-lt=claude", "C-c"], shell), "cns keys studio claude -l C-c", shell);
    assert.equal(as("keys", ["keys", "-lt", "claude", "--", "-lt", "x y"], shell), `cns keys studio claude -l ${shell === "bash" ? "--" : "'--'"} -lt 'x y'`, shell);
  }
  // The token file's value, after -f alone or last of several short options, is never the command's name.
  assert.equal(as("screen", ["-hf", "screen", "screen", "claude"]), "cns -hf screen screen studio claude");
});

test("a word to paste reads back as typed: a leading ~ is quoted, and control characters are escaped", () => {
  const words = ["plain-word_1.txt", "", "~/bin/tool", "~", "two words", "it's", "a\nb", "tab\there", "\r\u001b[1m\u007f\u0085", "back\\slash'\n", "$HOME `x` \"q\" !h *", "café\n", "--"];
  assert.deepEqual(words.map((word) => pasteWord(word, "bash")), [
    "plain-word_1.txt", "''", "'~/bin/tool'", "'~'", "'two words'", "'it'\\''s'", "$'a\\nb'", "$'tab\\there'", "$'\\r\\x1b[1m\\x7f\\xc2\\x85'", "$'back\\\\slash\\'\\n'",
    "'$HOME `x` \"q\" !h *'", "$'café\\n'", "--",
  ]);
  assert.deepEqual(words.map((word) => pasteWord(word, "pwsh")), [
    "plain-word_1.txt", "''", "'~/bin/tool'", "'~'", "'two words'", "'it''s'", "\"a`nb\"", "\"tab`there\"", "\"`r$([char]0x1b)[1m$([char]0x7f)$([char]0x85)\"", "\"back\\slash'`n\"",
    "'$HOME `x` \"q\" !h *'", "\"café`n\"", "'--'",
  ]);
  assert.equal(pasteWord("$x`\"“\n", "pwsh"), "\"`$x```\"`“`n\"");
  // bash reads each word back as it was.
  const bash = spawnSync("bash", ["--noprofile", "--norc", "-c", `printf '%s\\0' ${words.map((word) => pasteWord(word, "bash")).join(" ")}`], { encoding: "utf8", env: { HOME: "/home/someone", PATH: process.env.PATH } });
  assert.deepEqual(bash.stdout.split("\0").slice(0, -1), words);
  // Format characters and line separators show as escapes too, so a right-to-left override cannot turn the text around; one above U+FFFF whole.
  const format = ["a‮b.pdf", "x y", "tag\u{e0041}"];
  assert.deepEqual(format.map((word) => pasteWord(word, "bash")), ["$'a\\xe2\\x80\\xaeb.pdf'", "$'x\\xe2\\x80\\xa8y'", "$'tag\\xf3\\xa0\\x81\\x81'"]);
  assert.deepEqual(format.map((word) => pasteWord(word, "pwsh")), ["\"a$([char]0x202e)b.pdf\"", "\"x$([char]0x2028)y\"", "\"tag$([char]::ConvertFromUtf32(0xe0041))\""]);
  const again = spawnSync("bash", ["--noprofile", "--norc", "-c", `printf '%s\\0' ${format.map((word) => pasteWord(word, "bash")).join(" ")}`], { encoding: "utf8" });
  assert.deepEqual(again.stdout.split("\0").slice(0, -1), format);
});
