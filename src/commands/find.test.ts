import assert from "node:assert/strict";
import test from "node:test";
import type { RpcStub } from "capnweb";
import { AuthError } from "../auth.js";
import { errorMessage } from "../errors.js";
import { MAX_TIMEOUT_MS, type ShellApi } from "../shell.js";
import { ALL_MATCHES, DEVICE_MATCHES, FIND_OPTIONS, leftOut, nameMatcher, namePattern, searchFailure, searchOn, type Link, type Match, type Searched } from "../find.js";
import { chooseFile, chosenNumber, find, report, withFile } from "./find.js";

/** Whether the device's glob matches `path`, below the folder searched, and the name in it matches too, as cns find checks it. */
const matches = (pattern: string, path: string) => {
  const { glob, named } = namePattern(pattern);
  return new Bun.Glob(glob).match(path) && named(path.split("/").at(-1)!);
};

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
  // A [...] can match the separator in the device's glob; the name must match on its own too.
  for (const pattern of ["Doc[!x]*", "Doc[%-0]*"]) {
    assert.ok(new Bun.Glob(namePattern(pattern).glob).match("Doc/report.pdf"), "the device's glob alone lets it through");
    assert.ok(!matches(pattern, "Doc/report.pdf"), pattern);
    assert.ok(matches(pattern, "a/Docs.txt") || pattern === "Doc[%-0]*", pattern);
  }
});

test("a name is checked as the device's glob matches it, without Bun, as the gateway's Worker has none", () => {
  // Patterns and names of the characters that mean something in a glob, in every mix, at random from a fixed seed.
  let seed = 7;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const pick = (chars: string) => Array.from(chars)[Math.floor(random() * Array.from(chars).length)]!;
  // On Windows the glob takes \ as a separator, as no name there holds one, rather than as an escape: it is no reference
  // there for a pattern or name that holds one. PATTERN never holds one on any device, as namePattern refuses it.
  const fair = (text: string) => process.platform !== "win32" || !text.includes("\\");
  let positive = 0;
  const globs = new Set<string>();
  for (let round = 0; round < 5000; round++) {
    const glob = Array.from({ length: 1 + Math.floor(random() * 10) }, () => pick("ab*?[]{},!^-\\é😀.")).join("");
    const device = new Bun.Glob(`**/${glob}`);
    const matches = nameMatcher(glob);
    for (let each = 0; each < 10; each++) {
      // Half the names from the pattern itself, so that many match.
      const name = random() < 0.5 ? Array.from({ length: 1 + Math.floor(random() * 5) }, () => pick("ab[]{},!^-\\é😀.*?")).join("")
        : Array.from(glob).map((char) => char === "*" ? pick("ab.") : char).join("");
      if (!fair(glob) || !fair(name)) continue;
      globs.add(glob);
      if (device.match(name)) positive++;
      assert.equal(matches(name), device.match(name), `${JSON.stringify(glob)} ${JSON.stringify(name)}`);
    }
  }
  assert.ok(globs.size > (process.platform === "win32" ? 2500 : 4000) && positive > 8000, `${globs.size} patterns, ${positive} matched`);
  // A class inside {...} holds its , and }; a [ with no ] after it, even past the }, is itself.
  const braced = ["{[}]}", "{a,[{]}", "*{.md,[}]}", "{a,[b}]", "{a,[b}", "{a,[,]b}", "{[]}]}", "{[]}", "{[!}]}", "{a,b[}x]}"];
  for (const glob of [...braced, "a{b,{c,d}}", "x{a,b", "[!]]", "[c-a]", "a\\*b", "!*.pdf", "[%-0]"].filter(fair)) {
    for (const name of ["}", "{", "a", "x}", "x.md", "{a,b", "{a,}", "[b", ",b", "a,]b", "]", "b}", "ad", "x{a,b", "b", "a*b", "!a.pdf", "."]) {
      assert.equal(nameMatcher(glob)(name), new Bun.Glob(`**/${glob}`).match(name), `${glob} ${name}`);
    }
  }
  assert.ok(nameMatcher("{[}]}")("}") && nameMatcher("*{.md,[}]}")("x}") && nameMatcher("{a,[{]}")("{"));
});

test("a name the device chose takes no longer to check than its length times the pattern's", () => {
  // Patterns that take a regular expression that backtracks seconds or forever on names that do not match, and a pattern of every alternative.
  const many = "{a,aa}".repeat(170);
  const cases: Array<[string, string]> = [
    ["*a*a*b", "a".repeat(2000)], ["*a*a*a*a*b", "a".repeat(255)], ["*a*a*a*a*a*a*a*a*b", "a".repeat(1024)],
    [many, "a".repeat(340)], [many, "a".repeat(341)], [many, "a".repeat(1024)], [`${"*?".repeat(340)}b`, "a".repeat(1024)],
  ];
  const started = performance.now();
  for (const [glob, name] of cases) assert.equal(nameMatcher(glob)(name), new Bun.Glob(`**/${glob}`).match(name), glob.slice(0, 20));
  // A device's thousand names, each as long as one is let through, for an everyday pattern and the longest pattern of one character.
  for (const [pattern, name] of [["report*2026*.pdf", `report${"2026".repeat(62)}.`], [`${"1".repeat(254)}2`, "1".repeat(255)]]) {
    const { named } = namePattern(pattern!);
    for (let each = 0; each < 1000; each++) assert.equal(named(name!), false);
    assert.equal(named.spent, false);
  }
  assert.ok(performance.now() - started < 5000, `${Math.round(performance.now() - started)} ms`);
  assert.throws(() => namePattern("1".repeat(256)), /PATTERN is too long/);
});

test("an accented letter matches whether the name holds it as one character or as a letter and its accent, as a Mac may", () => {
  const composed = "caf\u00e9.txt";
  const decomposed = "cafe\u0301.txt";
  for (const pattern of ["caf\u00e9", "cafe\u0301", "CAF\u00c9", "*\u00e9.txt"]) {
    for (const name of [composed, decomposed, decomposed.toUpperCase()]) assert.ok(matches(pattern, `docs/${name}`), `${JSON.stringify(pattern)} ${JSON.stringify(name)}`);
  }
  assert.ok(!matches("caf\u00e9", "docs/cafe.txt"), "a letter without its accent is another letter");
});

test("a home's app data is left out where it is the folder searched: Library on a Mac, AppData on Windows", () => {
  const skipped = ["**/.*/**", "**/node_modules/**"];
  assert.deepEqual(leftOut({ platform: "darwin", cwd: "/Users/me" }, "/Users/me"), [...skipped, "Library/**"]);
  assert.deepEqual(leftOut({ platform: "win32", cwd: "C:\\Users\\me" }, "C:\\Users\\me"), [...skipped, "AppData/**"]);
  assert.deepEqual(leftOut({ platform: "linux", cwd: "/home/me" }, "/home/me"), skipped);
  // --in names another folder: its own Library is searched, and --in Library searches a Mac's.
  assert.deepEqual(leftOut({ platform: "darwin", cwd: "/Users/me" }, "/Users/me/Library"), skipped);
  assert.deepEqual(leftOut({ platform: "darwin", cwd: "/Users/me" }, "/Users/me/Projects"), skipped);
});

const studio = { name: "studio", publicKey: "key", outgoing: [], addresses: [] };
const never = new Promise<never>(() => {});
/** A device's link as cns find uses it, whose glob and stat answer as given, recording what it was asked and whether it was closed. */
function fakeLink({ platform = "darwin", glob, stat }: { platform?: string; glob: (pattern: string, folder: string) => Promise<string[]>; stat?: (file: string) => Promise<object> }) {
  const asked = { closed: false, folder: "", ignore: [] as string[], limit: 0 };
  const remote = {
    info: async () => ({ platform, name: "studio", shell: "Bash", hostname: "studio", cwd: "/Users/me", pid: 1 }),
    glob: (pattern: string, folder: string, options: { ignore: string[]; limit: number }) => {
      Object.assign(asked, { folder, ignore: options.ignore, limit: options.limit });
      return glob(pattern, folder);
    },
    stat: stat ?? (async () => ({ kind: "file", symlink: false, size: 1, mtimeMs: 0, mode: 0o644 })),
    [Symbol.dispose]() {},
  };
  const link: Link = { remote: remote as unknown as RpcStub<ShellApi>, close: () => { asked.closed = true; } };
  return { open: async () => link, asked };
}

test("a device that is reached but does not answer in time is given up on, with what to run, and its link is closed", async () => {
  const { open, asked } = fakeLink({ glob: () => never });
  const started = Date.now();
  const result = await searchOn(studio, open, namePattern("report"), "~", 300);
  assert.ok(Date.now() - started < 2000, `within the limit: ${Date.now() - started} ms`);
  assert.deepEqual(result, { device: "studio", state: "failed", reason: "no answer within 300 ms. Search one folder with --in PATH, or wait longer with --timeout 30000." });
  assert.equal(asked.closed, true, "closing the link ends the walk on the device");
  // One that is not reached in time is unreachable.
  const unreached = await searchOn(studio, () => never, namePattern("report"), "~", 1000);
  assert.deepEqual(unreached, { device: "studio", state: "unreachable", reason: "no answer within 1 second" });
});

test("a device's matches leave out links, and names a [...] let through, without counting them, and its home's Library", async () => {
  const links = Array.from({ length: 300 }, (_, index) => `/Users/me/link-${index}.txt`);
  const files = Array.from({ length: DEVICE_MATCHES + 5 }, (_, index) => `/Users/me/file-${index}.txt`);
  const { open, asked } = fakeLink({
    glob: async () => ["/Users/me/Doc/x.pdf", ...links, ...files],
    stat: async (file) => ({ kind: "file", symlink: file.includes("link-"), size: 1, mtimeMs: 0, mode: 0o644 }),
  });
  const result = await searchOn(studio, open, namePattern("[!x]*"), "~", 5000);
  assert.equal(result.state, "found");
  if (result.state !== "found") return;
  assert.deepEqual(result.matches.map((match) => match.path), files.slice(0, DEVICE_MATCHES));
  assert.equal(result.cut, true);
  assert.deepEqual([asked.folder, asked.ignore.at(-1), asked.closed], ["/Users/me", "Library/**", true]);
  // Fewer files than that, and nothing more found: not cut.
  const few = fakeLink({ glob: async () => files.slice(0, 3) });
  assert.deepEqual(await searchOn(studio, few.open, namePattern("file"), "Documents", 5000),
    { device: "studio", state: "found", matches: files.slice(0, 3).map((path) => ({ device: "studio", path, size: 1, mtimeMs: 0 })), cut: false });
  assert.deepEqual([few.asked.folder, few.asked.ignore.includes("Library/**")], ["/Users/me/Documents", false]);
  // A name longer than any file system keeps is left out before it is checked or asked about; so is a path over 4096 characters, which is counted.
  const stated: string[] = [];
  const longest = `/Users/me/file${"x".repeat(251)}`;
  const long = fakeLink({
    glob: async () => ["/Users/me/file-1.txt", longest, `${longest}x`, `/Users/me/${"d/".repeat(2048)}file-2.txt`, `/Users/me/${"d/".repeat(2049)}file-3.txt`],
    stat: async (file) => { stated.push(file); return { kind: "file", symlink: false, size: 1, mtimeMs: 0, mode: 0o644 }; },
  });
  const kept = await searchOn(studio, long.open, namePattern("file"), "~", 5000);
  assert.deepEqual(kept, { device: "studio", state: "found", matches: ["/Users/me/file-1.txt", longest].map((path) => ({ device: "studio", path, size: 1, mtimeMs: 0 })), cut: false, tooLong: 2 });
  assert.deepEqual(stated, ["/Users/me/file-1.txt", longest]);
  assert.match(report([kept], { pattern: "file" }).stderr, /^cns: studio: 2 paths longer than 4096 characters were skipped\.\n$/);
});

test("the names one search checks share a limit of steps: once they have taken it, no more are checked, and that is said", async () => {
  // The limit stops the costliest pattern, * in {...} on names that do not match, within a second.
  const braced = nameMatcher(`{${"*a".repeat(125)},x}`);
  const started = performance.now();
  let checked = 0;
  for (; !braced.spent; checked++) assert.equal(braced(`${"a".repeat(254)}b`), false);
  assert.ok(checked > 100 && performance.now() - started < 5000, `${checked} names in ${Math.round(performance.now() - started)} ms`);
  assert.equal(braced("x"), false, "a name that matches is not checked once the steps are spent");
  // Two devices searched with one pattern of few steps: what the first found before they ran out is listed, the second finds nothing, and one line says why.
  const pattern = namePattern("file", FIND_OPTIONS, 400);
  const files = Array.from({ length: 20 }, (_, index) => `/Users/me/file-${index}.txt`);
  const first = await searchOn(studio, fakeLink({ glob: async () => files }).open, pattern, "~", 5000);
  const second = await searchOn({ ...studio, name: "nas" }, fakeLink({ glob: async () => files }).open, pattern, "~", 5000);
  assert.ok(first.state === "found" && first.matches.length > 0 && first.matches.length < files.length, JSON.stringify(first));
  assert.deepEqual([second.state === "found" && second.matches, pattern.named.spent], [[], true]);
  assert.match(report([first, second], { pattern: "file", spent: pattern.named.spent }).stderr,
    /^cns: the pattern is too complex for this many names: use fewer \* inside \{\.\.\.\}, name the devices, or search one folder with --in PATH\.\n$/);
});

test("each way a search can fail says what to run next", async () => {
  const failed = async (error: Error) => {
    const { open } = fakeLink({ glob: async () => { throw error; } });
    return await searchOn(studio, open, namePattern("report"), "Documents", 5000);
  };
  const reason = async (error: Error) => {
    const result = await failed(error);
    assert.equal(result.state, "failed");
    return result.state === "failed" ? result.reason : "";
  };
  assert.equal(await reason(new Error("ENOENT: no such file or directory, scandir '/Users/me/Documents'")), "studio has no folder /Users/me/Documents. Give --in a folder it has.");
  assert.equal(await reason(new Error("ENOTDIR: not a directory, scandir '/Users/me/Documents'")), "studio has no folder /Users/me/Documents. Give --in a folder it has.");
  assert.equal(await reason(new Error("EACCES: permission denied, scandir '/Users/me/Documents'")), "studio does not let cns read the folder /Users/me/Documents. Give --in a folder it can read.");
  assert.equal(await reason(new Error("The search stopped after looking at 1000000 entries under /Users/me: search a smaller folder, or leave large ones out.")),
    "the search there looked at too many files and stopped. Search one folder with --in PATH.");
  assert.equal(await reason(new Error("'glob' is not a function")), "studio runs a cns too old to search. Run cns upgrade studio.");
  assert.equal(await reason(new Error("RPC session was shut down by disposing the main stub")), "RPC session was shut down by disposing the main stub. Run cns doctor studio to see why.");
  // A refusal, there or before anything was asked, says what to grant; one not reached says what it was.
  assert.deepEqual(await failed(new Error("Permission denied: files not granted to laptop.")), { device: "studio", state: "refused", reason: "Permission denied: files not granted to laptop. To allow it, run on studio: cns peer grant laptop files" });
  assert.deepEqual(searchFailure("studio", new AuthError("not-paired", "studio no longer accepts this device."), { linked: false, folder: "~" }),
    { device: "studio", state: "refused", reason: "studio no longer accepts this device." });
  assert.deepEqual(searchFailure("studio", new Error("Connection refused"), { linked: false, folder: "~" }), { device: "studio", state: "unreachable", reason: "Connection refused" });
  // --timeout 0 names the option.
  await assert.rejects(find("report", [], { timeout: "0" }), (error) => errorMessage(error) === `--timeout takes milliseconds, from 1 to ${MAX_TIMEOUT_MS}.`);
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
    "cns: studio: more files match there; these are the first 1 found. Give more of the name, or search one folder with --in PATH.",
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

// cp --find and open --find: which file they use, from what the search found.
const pdf = { path: "/home/me/a b.pdf", size: 2048, mtimeMs: at("2026-11-02T10:00Z") };
const txt = { path: "/srv/report.txt", size: 3, mtimeMs: at("2026-11-01T10:00Z") };
const old = { path: "/home/me/report.md", size: 1, mtimeMs: at("2025-01-01T10:00Z") };
const again = (match: Match) => withFile({ role: "cp", argv: ["cp", "--find", "report", "./in"] }, match, "bash");
const choose = (searched: Searched[], options: Partial<Parameters<typeof chooseFile>[1]> = {}) =>
  chooseFile(searched, { role: "cp", pattern: "report", terminal: false, again, shell: "bash", ...options });

test("cp --find and open --find use the one file found, and say which, and which devices were not fully searched", () => {
  assert.deepEqual(choose([found("studio", [pdf]), found("nas", [])]), { match: { device: "studio", ...pdf }, stderr: "cns: copying 'studio:/home/me/a b.pdf'\n", code: 0 });
  assert.equal(choose([found("studio", [txt])], { role: "open" }).stderr, "cns: opening studio:/srv/report.txt\n");
  // One device did not answer and one was cut short: the file found is still used, and each is named.
  // One that does not let this device use its files is not named once a file is found.
  const partly = choose([found("studio", [pdf]), { device: "gone", state: "unreachable", reason: "connection refused" }], { skipped: ["phone"] });
  assert.deepEqual(partly.match, { device: "studio", ...pdf });
  assert.equal(partly.stderr, [
    "cns: gone: unreachable: connection refused. Run cns doctor gone to see why.",
    "cns: gone was not fully searched, so another file named like this may be there.",
    "cns: copying 'studio:/home/me/a b.pdf'", "",
  ].join("\n"));
  assert.equal(choose([found("studio", [pdf])], { skipped: ["phone"] }).stderr, "cns: copying 'studio:/home/me/a b.pdf'\n");
  const cut = choose([found("studio", [pdf], true)]);
  assert.match(cut.stderr, /^cns: studio: more files match there; these are the first 1 found\. Give more of the name, or search one folder with cns find report --in PATH\.\ncns: studio was not fully searched, so another file named like this may be there\.\ncns: copying /);
});

test("several files are listed numbered: at a terminal the caller asks which, otherwise none is used and the command for each is listed", () => {
  const searched = [found("studio", [pdf, old]), found("nas", [txt])];
  const table = [
    "cns: 3 files are named like report:",
    "   MODIFIED (UTC)    SIZE  FILE",
    "1  2026-11-02 10:00  2.0K  studio:/home/me/a\\ b.pdf",
    "2  2026-11-01 10:00     3  nas:/srv/report.txt",
    "3  2025-01-01 10:00     1  studio:/home/me/report.md",
  ];
  const piped = choose(searched);
  assert.deepEqual([piped.match, piped.ask, piped.code], [undefined, undefined, 1]);
  assert.equal(piped.stderr, [...table, "cns: Nothing was copied. Run the one you mean:",
    "  cns cp 'studio:/home/me/a b.pdf' ./in", "  cns cp nas:/srv/report.txt ./in", "  cns cp studio:/home/me/report.md ./in", ""].join("\n"));
  const asking = choose(searched, { terminal: true });
  assert.deepEqual([asking.match, asking.ask?.map((match) => match.path), asking.stderr], [undefined, [pdf.path, txt.path, old.path], [...table, ""].join("\n")]);
  // The answer: a number from the list; anything else cancels.
  assert.deepEqual(["1", " 3\n", "2"].map((answer) => chosenNumber(answer, 3)), [0, 2, 1]);
  for (const answer of ["", "0", "4", "-1", "1.0", "one", "1 2", "99999999999999999999"]) assert.equal(chosenNumber(answer, 3), undefined, JSON.stringify(answer));
  // --newest takes the newest, at a terminal or not, and says so.
  for (const terminal of [false, true]) {
    assert.deepEqual(choose(searched, { newest: true, terminal }), { match: { device: "studio", ...pdf }, stderr: "cns: copying the newest of 3 files that match: 'studio:/home/me/a b.pdf'\n", code: 0 });
  }
  // Unless the two newest have the same time: then it lists them as without it.
  const tied = choose([found("studio", [pdf]), found("nas", [{ ...txt, mtimeMs: pdf.mtimeMs }])], { newest: true, role: "open", again: (match) => withFile({ role: "open", argv: ["open", "-F", "-N", "report"] }, match, "bash") });
  assert.deepEqual([tied.match, tied.code], [undefined, 1]);
  assert.match(tied.stderr, /^cns: 2 files are named like report; the two newest have the same time, so --newest does not choose:\n[^]+\ncns: Nothing was opened\. Run the one you mean:\n {2}cns open nas:\/srv\/report\.txt\n {2}cns open 'studio:\/home\/me\/a b\.pdf'\n$/);
});

test("when no file is found, each device that could not be searched is named with what to run", () => {
  const none = choose([found("studio", []), { device: "gone", state: "unreachable", reason: "no answer within 10 seconds" }, { device: "slow", state: "failed", reason: "no answer within 10 seconds. Search one folder with cns find report --in PATH, or wait longer with cns find report --timeout 30000." }]);
  assert.deepEqual([none.match, none.code], [undefined, 1]);
  assert.equal(none.stderr, [
    "cns: gone: unreachable: no answer within 10 seconds. Run cns doctor gone to see why.",
    "cns: slow: failed: no answer within 10 seconds. Search one folder with cns find report --in PATH, or wait longer with cns find report --timeout 30000.",
    "cns: no file named like report on studio.", "",
  ].join("\n"));
  // Nothing found: a device that does not let this one use its files is named too.
  assert.equal(choose([found("studio", [])], { skipped: ["phone"] }).stderr,
    "cns: phone: not searched: it does not let this device use its files; cns doctor phone checks what it grants now.\ncns: no file named like report on studio.\n");
  assert.equal(choose([{ device: "gone", state: "unreachable", reason: "connection refused" }]).stderr,
    "cns: gone: unreachable: connection refused. Run cns doctor gone to see why.\ncns: no file named like report was found: no device could be searched.\n");
});

test("the command listed for each file is the one typed, with DEVICE:PATH for the name, quoted to paste as it is", () => {
  const file = (path: string): Match => ({ device: "studio", path, size: 1, mtimeMs: 0 });
  assert.equal(withFile({ role: "cp", argv: ["cp", "--find", "-r", "my report", "~/in", "--no-wake"] }, file("/home/me/my report.pdf"), "bash"),
    "cns cp -r 'studio:/home/me/my report.pdf' '~/in' --no-wake");
  // -F and -N go also from among other short options; the token file's value is no name; after -- every word is an operand.
  assert.equal(withFile({ role: "cp", argv: ["-f", "cp", "cp", "-rFNz", "-f", "x.tok", "x", "--", "-out"] }, file("/a"), "bash"), "cns -f cp cp -rz -f x.tok studio:/a -- -out");
  // -f last of several short options takes the next word too.
  assert.equal(withFile({ role: "cp", argv: ["cp", "-rFf", "TOK", "report", "d"] }, file("/a"), "bash"), "cns cp -rf TOK studio:/a d");
  assert.equal(withFile({ role: "cp", argv: ["-zf", "cp", "cp", "-F", "report", "d"] }, file("/a"), "bash"), "cns -zf cp cp studio:/a d");
  assert.equal(withFile({ role: "open", argv: ["open", "--newest", "--find", "x"] }, file("/it's\n~x.pdf"), "bash"), "cns open $'studio:/it\\'s\\n~x.pdf'");
  assert.equal(withFile({ role: "open", argv: ["open", "-F", "x"] }, file("/a b\n.pdf"), "pwsh"), 'cns open "studio:/a b`n.pdf"');
  assert.equal(withFile({ role: "cp", argv: ["cp", "-F", "x", "C:\\Users\\me\\My Files"] }, { device: "pc", path: "C:\\Users\\me\\report.pdf", size: 1, mtimeMs: 0 }, "pwsh"),
    "cns cp 'pc:C:\\Users\\me\\report.pdf' 'C:\\Users\\me\\My Files'");
});

test("open --find leaves out the files cns open would refuse, and says so; with only those, it gives the cns cp --find to run", () => {
  const exe = { path: "/home/me/report.exe", size: 1, mtimeMs: at("2026-12-01T10:00Z") };
  const script = { path: "/home/me/report.sh", size: 1, mtimeMs: at("2026-12-01T09:00Z") };
  const open = (searched: Searched[]) => choose(searched, { role: "open" });
  // A report.exe beside a report.pdf: the PDF is the one file, opened, and the .exe is named.
  assert.deepEqual(open([found("studio", [exe, pdf])]), {
    match: { device: "studio", ...pdf }, code: 0,
    stderr: "cns: left out 1 file named like report that cns open does not open, as it may run as a program: report.exe.\ncns: opening 'studio:/home/me/a b.pdf'\n",
  });
  const many = Array.from({ length: 5 }, (_, index) => ({ path: `C:\\Users\\me\\report-${index}.bat`, size: 1, mtimeMs: at("2026-01-01T10:00Z") - index }));
  const none = open([found("pc", many), found("studio", [script])]);
  assert.deepEqual([none.match, none.code], [undefined, 1]);
  assert.equal(none.stderr, [
    "cns: left out 6 files named like report that cns open does not open, as they may run as a program: report.sh, report-0.bat, report-1.bat, and 3 more.",
    "cns: To copy one here and open it yourself: cns cp --find report .", "",
  ].join("\n"));
  // cp copies any type.
  assert.equal(choose([found("studio", [exe])]).match?.path, exe.path);
});
