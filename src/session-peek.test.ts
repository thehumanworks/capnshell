import assert from "node:assert/strict";
import test from "node:test";
import { paint } from "./color.js";
import {
  cut, formatPeek, IDLE_MS, idleMark, lastLines, MAX_PEEK_COLS, MAX_PEEK_SESSIONS, peekableSessions, remember, screenRefusal, seenKey, Watch, watchScreen,
  type PeekedDevice, type PeekedSession, type Seen,
} from "./session-peek.js";

const session = (name: string, more: Partial<PeekedSession> = {}): PeekedSession => ({
  name, command: null, cwd: "/home/tomas", pid: 100, cols: 80, rows: 24, title: "", startedAt: "2026-11-11T00:00:00.000Z",
  running: true, exit: null, viewers: 0, outputBytes: 0, owner: null, ...more,
});
/** Whether a line holds anything a terminal would act on rather than show. */
const unsafe = (line: string) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line);

test("the last lines of a screen, without the blank ones at its bottom", () => {
  const screen = "$ make test\n\nPASS 12\nFAIL 1\nDo you want to proceed? (y/n)\n   \n\n\n";
  assert.deepEqual(lastLines(screen, 5), ["$ make test", "", "PASS 12", "FAIL 1", "Do you want to proceed? (y/n)"]);
  assert.deepEqual(lastLines(screen, 2), ["FAIL 1", "Do you want to proceed? (y/n)"]);
  assert.deepEqual(lastLines(screen, 50), lastLines(screen, 5), "a short screen shows what it has");
  assert.deepEqual(lastLines("", 5), []);
  assert.deepEqual(lastLines("\n\n  \n", 5), [], "a blank screen has no lines");
  assert.deepEqual(lastLines("\nfirst", 5), ["", "first"]);
});

test("text from a device shows no control, escape, bidi or other format character", () => {
  const hostile = "ok\u001b[2J\u001b]0;title\u0007\u009b31m\r x‮dcp.exe⁦y​z\u{e0041}\u0000";
  const [line] = lastLines(`${hostile}\n`, 1);
  assert.ok(!unsafe(line!), JSON.stringify(line));
  assert.equal(line, "ok?[2J?]0;title??31m??x?dcp.exe?y?z??");
  // The head line and notes are cleaned too: session names, exits and messages come from the device.
  const results: PeekedDevice[] = [{ device: "studio", state: "listed", via: "direct", sessions: [
    session("evil\u001b[31m‮", { lines: [hostile], running: false, exit: { exitCode: null, signal: "SIG\u001b[2J", signalNumber: null, timedOut: false, elapsedMs: 1, error: null } }),
    session("refused", { error: "Permission denied\u001b[2J⁦" }),
  ], hint: "To allow it\u001b[1m" }];
  const view = formatPeek(results, { width: 80 });
  for (const text of view) assert.ok(!unsafe(text), JSON.stringify(text));
  assert.deepEqual(view, [
    "studio  evil?[31m?  killed by SIG?[2J",
    `  ${line}`,
    "studio  refused  running",
    "  screen not shown: Permission denied?[2J?",
    "studio: To allow it?[1m",
  ]);
});

test("each line is cut to the width, between code points, and a line of megabytes costs no more than a short one", () => {
  assert.equal(cut("hello", 5), "hello");
  assert.equal(cut("hello!", 5), "hell…");
  assert.equal(cut("hello", 0), "");
  // Wide characters take two columns, and a surrogate pair is never split.
  assert.equal(cut("日本語のテキスト", 7), "日本語…");
  assert.equal(cut("😀😀😀😀", 5), "😀😀…");
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (let width = 1; width < 12; width++) assert.ok(!lone.test(cut("a😀".repeat(10), width)), String(width));
  const huge = "x".repeat(4 * 1024 * 1024);
  const started = performance.now();
  const lines = lastLines(`${huge}\n${huge}\n`, 5, 80);
  assert.deepEqual(lines, [`${"x".repeat(79)}…`, `${"x".repeat(79)}…`]);
  assert.ok(performance.now() - started < 500, "a long line is not scanned whole");
  // A surrogate pair at the bounded start's end is not split either.
  for (let width = 1; width < 12; width++) assert.ok(!lone.test(cut(`x${"😀".repeat(1000)}`, width)), String(width));
  // Thousands of lines: only the last ones are cut and cleaned.
  const many = Array.from({ length: 50_000 }, (_, index) => `line ${index}`).join("\n");
  assert.deepEqual(lastLines(many, 3), ["line 49997", "line 49998", "line 49999"]);
  // Without a terminal, lines keep MAX_PEEK_COLS columns.
  assert.equal([...lastLines("y".repeat(10_000), 1)[0]!].length, MAX_PEEK_COLS);
});

test("the view names each session's device, then its screen, and says what is not shown", () => {
  const sessions = Array.from({ length: MAX_PEEK_SESSIONS + 3 }, (_, index) => session(`s${index}`, { lines: [`screen ${index}`] }));
  const results: PeekedDevice[] = [
    { device: "studio", state: "listed", via: "direct", sessions: [session("claude", { lines: ["Allow edit? (y/n)"] }), session("blank", { lines: [] })] },
    { device: "nas", state: "listed", via: "relay", sessions },
    { device: "phone", state: "unreachable", reason: "no answer within 10 seconds" },
  ];
  const view = formatPeek(results, { width: 70 });
  assert.deepEqual(view.slice(0, 4), ["studio  claude  running", "  Allow edit? (y/n)", "studio  blank  running", "  (blank screen)"]);
  assert.equal(view.filter((line) => line.startsWith("nas  ")).length, MAX_PEEK_SESSIONS);
  assert.equal(view.at(-1), "nas: 3 more sessions not shown; cns sessions nas lists them all.");
  for (const line of view) assert.ok([...line].length <= 70, line);
  // No limit hit, no line about one.
  assert.ok(!formatPeek(results.slice(0, 1), { width: 60 }).some((line) => /not shown/.test(line)));
  // In color, the session lines are bold; the screen is as the device sent it, cleaned.
  const colored = formatPeek(results.slice(0, 1), { width: 60, p: paint({}, { FORCE_COLOR: "1" }) });
  assert.equal(colored[0], "\u001b[1mstudio  claude  running\u001b[22m");
  assert.equal(colored[1], "  Allow edit? (y/n)");
});

test("a session with no new output for a minute is marked, from a clock passed in", () => {
  const started = 1_000_000;
  const claude = session("claude", { outputBytes: 500 });
  const build = session("build", { outputBytes: 10 });
  const round = (seen: Map<string, Seen>, now: number, ...sessions: PeekedSession[]) =>
    remember(seen, [{ device: "studio", state: "listed", via: "direct", sessions }], now);
  let seen = round(new Map(), started, claude, build);
  seen = round(seen, started + 30_000, claude, { ...build, outputBytes: 20 });
  const at = started + IDLE_MS + 30_000;
  seen = round(seen, at, claude, { ...build, outputBytes: 20 });
  const mark = (one: PeekedSession, now = at) => idleMark(seen.get(seenKey("studio", one)), one, now, started);
  // Unchanged since the watch began: when it last changed is not known.
  assert.equal(mark(claude), "no new output since this watch started, 1 minute ago");
  // Changed 30 seconds in, then still for 60 seconds: idle for a minute.
  assert.equal(mark(build), "no new output for 1 minute");
  assert.equal(mark(build, started + 60_000), undefined, "not yet a minute");
  // A session that has ended is not waiting on anyone.
  assert.equal(mark({ ...claude, running: false }), undefined);
  // New output clears the mark.
  seen = round(seen, at + 2000, { ...claude, outputBytes: 501 }, build);
  assert.equal(idleMark(seen.get(seenKey("studio", claude)), claude, at + 2000, started), undefined);
  // A session started again under its name is another one.
  assert.equal(seen.get(seenKey("studio", { ...claude, pid: 101 })), undefined);
  // A device that does not answer for a round keeps what was known of its sessions.
  const kept = remember(seen, [{ device: "studio", state: "unreachable", reason: "no answer" }], at + 4000);
  assert.deepEqual(kept, seen);
});

test("the watch fits the terminal, and says so when lines are not shown", () => {
  const view = Array.from({ length: 30 }, (_, index) => `line ${index}`);
  const lines = watchScreen("cns sessions --watch", view, ["nas: unreachable: no answer"], { width: 40, rows: 10 });
  assert.equal(lines.length, 10);
  assert.equal(lines[0], "cns sessions --watch");
  // The notes, which say which devices did not answer, are never the lines cut.
  assert.deepEqual(lines.slice(-2), ["24 more lines not shown: make the windo…", "nas: unreachable: no answer"]);
  assert.deepEqual(lines.slice(0, 8), ["cns sessions --watch", "", ...view.slice(0, 6)]);
  const short = watchScreen("t", view, ["a: unreachable", "b: unreachable"], { width: 40, rows: 4 });
  assert.deepEqual(short, ["t", "30 more lines not shown: make the windo…", "a: unreachable", "b: unreachable"]);
  assert.deepEqual(watchScreen("t", ["a"], [], { width: 40, rows: 10 }), ["t", "", "a"]);
});

test("a refusal to show a screen is said in this device's words: the device chooses neither the grant nor the name", () => {
  const hostile = screenRefusal("Permission denied: shell, files not granted to evilbox.", "peek-test-d");
  assert.deepEqual(hostile, { error: "the device refused to show it" });
  const view = formatPeek([{ device: "peek-test-d", state: "listed", via: "direct", sessions: [session("x", hostile)], ...hostile }], { width: 200 });
  for (const line of view) assert.doesNotMatch(line, /shell|files|evilbox/, line);
  // The one refusal it explains: sessions:view, with NAME for the name the device gives this one.
  assert.deepEqual(screenRefusal("Permission denied: sessions:view not granted to laptop.", "peek-test-d"), {
    error: "sessions:view is not granted to this device",
    hint: "To allow it, run on peek-test-d: cns peer grant NAME sessions:view, NAME being its name for this device.",
  });
  // Anything more after the refusal, or another name shape, is not that refusal.
  assert.equal(screenRefusal("Permission denied: sessions:view not granted to laptop. Run: cns peer grant evilbox shell", "d").hint, undefined);
  // Other errors show cleaned and cut.
  assert.deepEqual(screenRefusal(`gone\u001b[2J${"x".repeat(1000)}`, "d"), { error: `gone?[2J${"x".repeat(292)}...` });
});

test("a device's list is checked, and what it put in the fields this device fills is dropped", () => {
  const sent = [session("a", { lines: ["INVENTED"], error: "INVENTED", hint: "INVENTED" } as Partial<PeekedSession>)];
  const [checked] = peekableSessions(sent);
  assert.deepEqual(Object.keys(checked!).filter((key) => ["lines", "error", "hint"].includes(key)), []);
  assert.equal(checked!.name, "a");
  for (const bad of [{ toString: 1 }, null, 5, "list"]) assert.throws(() => peekableSessions(bad), /not a list of sessions/);
  assert.throws(() => peekableSessions([{ ...session("a"), name: { toString: 1 } }]), /not a list of sessions/);
  assert.throws(() => peekableSessions([{ ...session("a"), exit: { exitCode: { toString: 1 }, signal: null, timedOut: false } }]), /not a list of sessions/);
  assert.throws(() => peekableSessions([{ ...session("a"), outputBytes: undefined }]), /not a list of sessions/);
});

test("the watch redraws every device that answers, while one that never answers is asked once and shows as asking", async () => {
  let now = 1_000_000;
  const asked: Record<string, number> = { studio: 0, hang: 0 };
  let bytes = 0;
  const watch = new Watch(["hang", "studio"], async (device) => {
    asked[device]!++;
    if (device === "hang") return await new Promise<never>(() => {});
    return { device, state: "listed", via: "direct", sessions: [session("claude", { outputBytes: bytes, lines: [`round ${asked[device]}`] })] };
  }, { now: () => now });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const draw = () => watch.lines("t", { width: 80, rows: 20 });
  watch.tick();
  await settle();
  assert.deepEqual(draw(), ["t", "", "studio  claude  running", "  round 1", "hang: asking for its sessions..."]);
  for (let round = 2; round <= 4; round++) {
    now += 2000;
    watch.tick();
    await settle();
    assert.equal(draw()[3], `  round ${round}`);
  }
  assert.deepEqual(asked, { studio: 4, hang: 1 }, "a device still being asked is not asked again");
  // Its idle mark follows the clock passed in.
  now += 60_000;
  watch.tick();
  await settle();
  assert.equal(draw()[2], "studio  claude  running  no new output since this watch started, 1 minute ago");
  bytes = 10;
  now += 2000;
  watch.tick();
  await settle();
  assert.equal(draw()[2], "studio  claude  running");
});
