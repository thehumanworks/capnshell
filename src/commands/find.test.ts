import assert from "node:assert/strict";
import test from "node:test";
import { ALL_MATCHES, DEVICE_MATCHES, namePattern, report, type Match, type Searched } from "./find.js";

const matches = (pattern: string, path: string) => new Bun.Glob(namePattern(pattern)).match(path);

test("PATTERN matches a file's name in any folder below, in either case, and a plain word anywhere in the name", () => {
  for (const path of ["report.pdf", "a/b/Report.PDF", "notes/my-REPORT-2026.txt"]) assert.ok(matches("report", path), path);
  assert.ok(!matches("report", "reports/notes.txt"), "a folder's name is not the file's");
  assert.ok(matches("*.pdf", "a/X.PDF"));
  assert.ok(!matches("*.pdf", "a/x.pdf.bak"));
  assert.ok(matches("*.{pdf,txt}", "a/b.TXT"));
  assert.ok(matches("report-202?.*", "Report-2026.md"));
  // Inside [...] letters stay as typed; so does what follows a [ that is never closed.
  assert.ok(matches("[R]eport*", "REPORT") && !matches("[R]eport*", "report"));
  assert.ok(matches("a[b", "x/A[b") && !matches("a[b", "x/a[B"));
  assert.ok(matches("é", "CAFÉ.txt"));
  assert.ok(matches("straße", "STRAßE.txt"), "a letter whose other case is two letters stays as typed");
  // Hidden files are names like any other.
  assert.ok(matches(".env", "app/.env"));
});

test("PATTERN holds no folder, so it cannot reach outside the folder searched", () => {
  for (const pattern of ["../secret", "/etc/passwd", "docs/*.md", "**/x", "a{/,}b", "..\\x", "C:\\x"]) {
    assert.throws(() => namePattern(pattern), /PATTERN matches a file's name, without a folder: name the folder with --in/, pattern);
  }
  // A name the device matches is a path below the folder, which never holds ..: a .. in a name matches only a name holding it.
  assert.ok(!matches("..", "../x") && !matches("..", "a/b"));
  assert.ok(matches("..", "a/x..y"));
  assert.ok(!matches("a**b", "a/x/b"), "** within a name is one name's *");
  assert.throws(() => namePattern(""), /Give part of the file's name/);
  assert.throws(() => namePattern("a".repeat(300)), /PATTERN is too long/);
});

const at = (iso: string) => Date.parse(iso);
const found = (device: string, files: Array<Omit<Match, "device">>, cut = false): Searched => ({ device, state: "found", matches: files.map((file) => ({ device, ...file })), cut });

test("matches from every device are listed newest first, with size and date, quoted for the shell only where they must be", () => {
  const { stdout, stderr, code } = report([
    found("studio", [{ path: "/home/me/Documents/report.pdf", size: 4404019, mtimeMs: at("2026-11-27T14:03:59Z") }, { path: "/home/me/old report.txt", size: 0, mtimeMs: at("2025-01-01T00:00Z") }]),
    found("nas", [{ path: "/srv/report.md", size: 15 * 1024, mtimeMs: at("2026-11-28T09:00Z") }, { path: "/srv/r.bin", size: 1023, mtimeMs: at("2026-06-01T12:00Z") }]),
  ], { pattern: "report", shell: "bash" });
  assert.equal(stdout, [
    "MODIFIED (UTC)    SIZE  FILE",
    "2026-11-28 09:00   15K  nas:/srv/report.md",
    "2026-11-27 14:03  4.2M  studio:/home/me/Documents/report.pdf",
    "2026-06-01 12:00  1023  nas:/srv/r.bin",
    "2025-01-01 00:00     0  studio:/home/me/old\\ report.txt",
    "",
  ].join("\n"));
  assert.deepEqual([stderr, code], ["", 0]);
  // On Windows, quoted as PowerShell takes it.
  const windows = report([found("pc", [{ path: "C:\\Users\\me\\Tom's report.pdf", size: 1, mtimeMs: 0 }, { path: "C:\\Users\\me\\a.pdf", size: 1, mtimeMs: 0 }])], { pattern: "report", shell: "pwsh" });
  assert.match(windows.stdout, /  'pc:C:\\Users\\me\\Tom''s report\.pdf'\n/);
  assert.match(windows.stdout, /  pc:C:\\Users\\me\\a\.pdf\n/);
});

test("a device's names show each character as itself, and --json escapes them as cns audit --json does", () => {
  const evil = found("studio", [{ path: "/tmp/a\u001b[2J\u202e\nb.txt", size: 7, mtimeMs: at("2026-11-27T14:03:00.250Z") }]);
  const { stdout } = report([evil], { pattern: "a", shell: "bash" });
  assert.equal(stdout.split("\n")[1], "2026-11-27 14:03     7  studio:/tmp/a\\?\\[2J\\?\\?b.txt");
  const json = report([evil], { pattern: "a", json: true });
  assert.equal(json.stdout, '{"device":"studio","path":"/tmp/a\\u001b[2J\\u202e\\nb.txt","size":7,"mtime":"2026-11-27T14:03:00.250Z"}\n');
  assert.deepEqual(JSON.parse(json.stdout), { device: "studio", path: "/tmp/a\u001b[2J\u202e\nb.txt", size: 7, mtime: "2026-11-27T14:03:00.250Z" });
});

test("each device that refused, was not reached or not asked gets a line saying what to run, and cuts are said", () => {
  const { stdout, stderr, code } = report([
    found("studio", [{ path: "/x", size: 1, mtimeMs: 0 }], true),
    { device: "phone", state: "refused", reason: "Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files" },
    { device: "gone", state: "unreachable", reason: "no answer within 10 seconds" },
    { device: "slow", state: "failed", reason: "no answer within 10 seconds. Search one folder with --in PATH, or wait longer with --timeout 30000." },
  ], { pattern: "x", skipped: ["tv"] });
  assert.equal(stdout, "MODIFIED (UTC)    SIZE  FILE\n1970-01-01 00:00     1  studio:/x\n");
  assert.equal(stderr, [
    `cns: studio: more than ${DEVICE_MATCHES} files match; these are the first ${DEVICE_MATCHES} found there. Give more of the name, or search one folder with --in PATH.`,
    "cns: phone: refused: Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files",
    "cns: gone: unreachable: no answer within 10 seconds. Run cns doctor gone to see why.",
    "cns: slow: failed: no answer within 10 seconds. Search one folder with --in PATH, or wait longer with --timeout 30000.",
    "cns: tv: not searched: it does not let this device use its files; cns doctor tv checks what it grants now.",
    "",
  ].join("\n"));
  assert.equal(code, 1);
  const none = report([found("studio", []), found("nas", [])], { pattern: "nothing\u001b", skipped: [] });
  assert.deepEqual([none.stdout, none.stderr, none.code], ["", "cns: no file named like nothing? on studio, nas.\n", 0]);
});

test(`at most ${ALL_MATCHES} are listed, the newest`, () => {
  const devices = Array.from({ length: 6 }, (_, device) => found(`d${device}`, Array.from({ length: DEVICE_MATCHES }, (_, file) => ({ path: `/f${file}`, size: 1, mtimeMs: (device * DEVICE_MATCHES + file) * 60_000 }))));
  const { stdout, stderr, code } = report(devices, { pattern: "f", json: true });
  const lines = stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as { device: string; path: string });
  assert.equal(lines.length, ALL_MATCHES);
  assert.deepEqual(lines[0], { device: "d5", path: `/f${DEVICE_MATCHES - 1}`, size: 1, mtime: new Date((6 * DEVICE_MATCHES - 1) * 60_000).toISOString() });
  assert.equal(lines.at(-1)!.device, "d1", "the oldest are left out");
  assert.equal(stderr, `cns: more than ${ALL_MATCHES} files match; these are the ${ALL_MATCHES} newest. Give more of the name, name the devices, or search one folder with --in PATH.\n`);
  assert.equal(code, 0);
});
