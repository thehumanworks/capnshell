import assert from "node:assert/strict";
import test from "node:test";
import { paint } from "./color.js";
import {
  cut, formatPeek, IDLE_MS, idleMark, lastLines, MAX_PEEK_COLS, MAX_PEEK_SESSIONS, remember, seenKey, watchScreen,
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
  // A device too old to count its output: its screen tells.
  const old = { ...claude, outputBytes: undefined as unknown as number, lines: ["same"] };
  let screens = round(new Map(), started, old);
  screens = round(screens, started + IDLE_MS + 1, old);
  assert.equal(idleMark(screens.get(seenKey("studio", old)), old, started + IDLE_MS + 1, started), "no new output since this watch started, 1 minute ago");
  screens = round(screens, started + IDLE_MS + 2, { ...old, lines: ["changed"] });
  assert.equal(idleMark(screens.get(seenKey("studio", old)), old, started + IDLE_MS + 2, started), undefined);
});

test("the watch fits the terminal, and says so when lines are not shown", () => {
  const view = Array.from({ length: 30 }, (_, index) => `line ${index}`);
  const lines = watchScreen("cns sessions --watch", view, ["nas: unreachable: no answer"], { width: 40, rows: 10 });
  assert.equal(lines.length, 10);
  assert.equal(lines[0], "cns sessions --watch");
  assert.equal(lines.at(-1), "24 more lines not shown: make the windo…");
  assert.deepEqual(watchScreen("t", ["a"], [], { width: 40, rows: 10 }), ["t", "", "a"]);
});
