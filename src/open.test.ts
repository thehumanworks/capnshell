import assert from "node:assert/strict";
import { chmod, chown, lutimes, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createCli } from "./cli-program.js";
import { remoteSide } from "./commands/copy.js";
import { copyName, FOLDER_PREFIX, KEEP_MS, OPENS, openCopy, opener, openWithDefaultApp, sweep, type Here } from "./commands/open.js";
import type { RemoteFiles } from "./console.js";
import { makeDirectory, readDirectory, readFileChunk, statPath, writeFileAt, writeWholeFile } from "./files.js";
import { powershell } from "./platform.js";

const posix = process.platform !== "win32";
let dir: string;
const previous = process.env.CNS_CONFIG_DIR;
before(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-open-test-")));
  // A refusal's hint looks the device up in the records here: none, in a directory of the test's own.
  process.env.CNS_CONFIG_DIR = path.join(dir, "config");
});
after(async () => {
  if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous;
  await rm(dir, { recursive: true, force: true });
});

let count = 0;
/** A home on "studio", whose files this process reads as the device's file calls would; and an empty root for copies. */
async function setup(overrides: Partial<Record<keyof RemoteFiles, unknown>> = {}) {
  const home = path.join(dir, `home-${++count}`);
  const root = path.join(dir, `tmp-${count}`);
  await mkdir(home);
  await mkdir(root);
  const files = { stat: statPath, readdir: readDirectory, mkdir: makeDirectory, readFile: readFileChunk, writeFile: writeWholeFile, writeFileAt, ...overrides } as unknown as RemoteFiles;
  const opened: string[] = [];
  const studio = remoteSide("studio", files, { platform: "linux", cwd: home });
  const open = (value: string) => openCopy(studio, value, { root, open: async (file) => { opened.push(file); } });
  return { home, root, opened, open };
}

test("a copy's name keeps letters, digits, spaces and . _ - ( ), and nothing a path, shell or terminal would read", () => {
  for (const [name, expected] of [
    ["report.pdf", "report.pdf"], ["报告 (1).pdf", "报告 (1).pdf"], ["Re\u0301sume\u0301.pdf", "Résumé.pdf"],
    ["a&calc.exe", "a_calc.exe"], ['"', "_"], ["%PATH%.pdf", "_PATH_.pdf"], ["^.pdf", "_.pdf"], ["$(reboot).pdf", "_(reboot).pdf"],
    ["`id`.txt", "_id_.txt"], ["a'b;c|d<e>f*g?h:i!j.pdf", "a_b_c_d_e_f_g_h_i_j.pdf"], ["a\\..\\..\\x.pdf", "a_.._.._x.pdf"],
    ["../x.pdf", "_x.pdf"], ["a\nb\u0007.pdf", "a_b_.pdf"], ["report\u202Efdp.exe", "report_fdp.exe"], ["zero\u200Bwidth.png", "zero_width.png"],
    ["x.pdf. . ", "x.pdf"], [" .hidden.txt", "hidden.txt"], ["CON.pdf", "_CON.pdf"], ["lpt1", "_lpt1"], ["console.pdf", "console.pdf"],
    ["", "file"], ["...", "file"],
    // Modifier letters that Windows' best-fit code pages read as quotes (WorstFit), and device names with superscript digits.
    ["aʺ&calcʺ.pdf", "a__calc_.pdf"], ["itʹs.pdf", "it_s.pdf"], ["COM¹.pdf", "_COM¹.pdf"], ["lpt³", "_lpt³"], ["com¹0.pdf", "com¹0.pdf"],
  ]) assert.equal(copyName(name!), expected, JSON.stringify(name));
});

test("cns open copies the file into a new private folder, not executable, and opens that copy", { skip: !posix }, async () => {
  const { home, root, opened, open } = await setup();
  // Larger than one read from the device, and executable there.
  const data = Buffer.alloc(2.5 * 1024 * 1024 + 3, 7);
  await writeFile(path.join(home, "report.pdf"), data, { mode: 0o755 });
  const said: string[] = [];
  const log = console.log;
  console.log = (line: string) => { said.push(line); };
  let file: string;
  try { file = await open("~/report.pdf"); } finally { console.log = log; }
  const folder = path.dirname(file);
  assert.equal(path.dirname(folder), root);
  assert.ok(path.basename(folder).startsWith(FOLDER_PREFIX));
  assert.equal(path.basename(file), "report.pdf");
  assert.deepEqual(await readFile(file), data);
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(opened, [file]);
  assert.deepEqual(said, [`Copied studio:${home}/report.pdf to ${file}; the first cns open a day from now removes it.`]);
  // Each cns open has a folder of its own, so a copy an app still has open is never overwritten.
  console.log = () => {};
  try { assert.notEqual(path.dirname(await open("report.pdf")), folder); } finally { console.log = log; }
});

test("a hostile name on the device becomes a plain name inside the copy's folder", { skip: !posix }, async () => {
  const { home, opened, open } = await setup();
  await writeFile(path.join(home, 'a&calc "x" %PATH% ^$(id)\u202E.pdf'), "pdf");
  const log = console.log;
  console.log = () => {};
  let file: string;
  try { file = await open('a&calc "x" %PATH% ^$(id)\u202E.pdf'); } finally { console.log = log; }
  assert.equal(path.basename(file), "a_calc _x_ _PATH_ __(id)_.pdf");
  assert.deepEqual(opened, [file]);
  assert.equal(await readFile(file, "utf8"), "pdf");
});

test("cns open refuses types that may run as programs, before copying anything, and says to copy them instead", { skip: !posix }, async () => {
  const { home, root, opened, open } = await setup();
  for (const name of ["run.sh", "evil.exe", "setup.bat", "x.pdf.exe", "Thing.command", "app.desktop", "tool.jar", "page.html", "README", ".pdf"]) {
    await writeFile(path.join(home, name), "#!/bin/sh\n");
    await assert.rejects(open(name), (error: Error) => {
      assert.match(error.message, /^cns open opens PDFs, images, audio, video and plain text \(cns open --help lists them\), which apps show rather than run; /);
      assert.ok(error.message.endsWith(`To open it anyway, copy it here and open it yourself: cns cp studio:${path.join(home, name)} .`), error.message);
      return true;
    }, name);
  }
  // The cns cp to run is quoted for this device's shell, so it can be pasted.
  await mkdir(path.join(home, "My Docs"));
  await writeFile(path.join(home, "My Docs", "it's.sh"), "#!/bin/sh\n");
  await assert.rejects(open("My Docs/it's.sh"), (error: Error) => error.message.endsWith(`cns cp studio:${home}/My\\ Docs/it\\'s.sh .`));
  await assert.rejects(open("My Docs"), (error: Error) => error.message.endsWith(`To copy the directory here: cns cp -r studio:${home}/My\\ Docs .`));
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(opened, []);
  // The extension is told in any case.
  await writeFile(path.join(home, "SCAN.PDF"), "pdf");
  const log = console.log;
  console.log = () => {};
  try { await open("SCAN.PDF"); } finally { console.log = log; }
  assert.equal(opened.length, 1);
});

test("a missing file, a directory and a missing files grant each say what to run next", { skip: !posix }, async () => {
  const { home, root, open } = await setup();
  await assert.rejects(open("nothing.pdf"), new RegExp(`^Error: studio:${home}/nothing.pdf: No such file or directory\\. With cns completion loaded, Tab completes the paths there \\(see cns completion --help\\)\\.$`));
  await mkdir(path.join(home, "album.png"));
  await assert.rejects(open("album.png"), new RegExp(`^Error: studio:${home}/album.png is a directory; cns open opens one file\\. To copy the directory here: cns cp -r studio:${home}/album.png \\.$`));
  assert.deepEqual(await readdir(root), []);
  const denied = await setup({ stat: async () => { throw new Error("Permission denied: files not granted to laptop."); } });
  await assert.rejects(denied.open("report.pdf"), /^Error: Permission denied: files not granted to laptop\. To allow it, run on studio: cns peer grant laptop files$/);
  assert.deepEqual(await readdir(denied.root), []);
});

test("a copy that fails partway leaves no folder behind", { skip: !posix }, async () => {
  const { home, root, opened, open } = await setup({ readFile: async () => { throw new Error("EACCES: permission denied, open"); } });
  await writeFile(path.join(home, "report.pdf"), "pdf");
  await assert.rejects(open("report.pdf"), /EACCES/);
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(opened, []);
});

test("cns open removes this user's copies a day old, and nothing else", { skip: !posix }, async () => {
  const { home, root, open } = await setup();
  const old = (Date.now() - KEEP_MS - 60_000) / 1000;
  const folder = async (name: string, seconds?: number) => {
    await mkdir(path.join(root, name));
    await writeFile(path.join(root, name, "a.pdf"), "pdf");
    if (seconds !== undefined) await utimes(path.join(root, name), seconds, seconds);
  };
  await folder(`${FOLDER_PREFIX}old`, old);
  await folder(`${FOLDER_PREFIX}recent`);
  await folder("unrelated-old", old);
  // A link named like a copy's folder is not followed, and what it points to stays.
  await folder("elsewhere", old);
  await symlink(path.join(root, "elsewhere"), path.join(root, `${FOLDER_PREFIX}link`));
  await lutimes(path.join(root, `${FOLDER_PREFIX}link`), old, old);
  await writeFile(path.join(home, "report.pdf"), "pdf");
  const log = console.log;
  console.log = () => {};
  try { await open("report.pdf"); } finally { console.log = log; }
  const left = await readdir(root);
  assert.ok(!left.includes(`${FOLDER_PREFIX}old`));
  for (const name of [`${FOLDER_PREFIX}recent`, "unrelated-old", "elsewhere", `${FOLDER_PREFIX}link`]) assert.ok(left.includes(name), name);
  assert.equal(left.length, 5);
  assert.equal(await readFile(path.join(root, "elsewhere", "a.pdf"), "utf8"), "pdf");
  // A root that cannot be read is no reason to fail.
  await sweep(path.join(root, "missing"));
});

test("the sweep leaves another user's folder that looks like a copy's", { skip: process.getuid?.() !== 0 }, async () => {
  const root = path.join(dir, "shared-tmp");
  const theirs = path.join(root, `${FOLDER_PREFIX}theirs`);
  await mkdir(theirs, { recursive: true });
  await writeFile(path.join(theirs, "a.pdf"), "pdf");
  await chown(theirs, 65534, 65534);
  const old = (Date.now() - KEEP_MS - 60_000) / 1000;
  await utimes(theirs, old, old);
  await sweep(root);
  assert.equal(await readFile(path.join(theirs, "a.pdf"), "utf8"), "pdf");
});

/** A device whose PATH has only `programs`. */
const at = (platform: NodeJS.Platform, programs: string[] = [], wsl = false, windowsPath?: string): Here => ({
  platform, wsl,
  find: (program) => programs.includes(program) ? `/usr/bin/${program}` : undefined,
  windowsPath: () => windowsPath,
});

test("each platform opens the file with its own default opener, given the path as one argument", () => {
  const file = "/tmp/cns-open-Ab12Cd/report (1).pdf";
  assert.deepEqual(opener(file, at("darwin")), { command: "/usr/bin/open", args: [file] });
  assert.deepEqual(opener(file, at("linux", ["xdg-open", "gio"])), { command: "/usr/bin/xdg-open", args: [file] });
  assert.deepEqual(opener(file, at("linux", ["gio"])), { command: "/usr/bin/gio", args: ["open", file] });
  assert.equal(opener(file, at("linux")), undefined);
  // In WSL, the Windows app opens it: through wslview, or else Windows PowerShell, given the Windows path.
  assert.deepEqual(opener(file, at("linux", ["wslview", "powershell.exe", "xdg-open"], true)), { command: "/usr/bin/wslview", args: [file] });
  const wsl = opener(file, at("linux", ["powershell.exe", "xdg-open"], true, "\\\\wsl.localhost\\Ubuntu\\tmp\\cns-open-Ab12Cd\\report (1).pdf"))!;
  assert.equal(wsl.command, "/usr/bin/powershell.exe");
  assert.equal(wsl.env?.CNS_OPEN_FILE, "\\\\wsl.localhost\\Ubuntu\\tmp\\cns-open-Ab12Cd\\report (1).pdf");
  assert.match(wsl.env?.WSLENV ?? "", /(^|:)CNS_OPEN_FILE$/);
  assert.equal(opener(file, at("linux", ["powershell.exe"], true)), undefined);
  assert.equal(opener(file, at("linux", ["xdg-open"], true)), undefined);
});

test("on Windows the path reaches Invoke-Item in a variable, so cmd and PowerShell never parse it", () => {
  for (const file of ["C:\\Users\\me\\AppData\\Local\\Temp\\cns-open-Ab12Cd\\a&calc.pdf", 'C:\\x\\"&calc&".pdf', "C:\\x\\%PATH%.pdf", "C:\\x\\^&^|.pdf", "C:\\x\\$(calc)'.pdf"]) {
    const windows = opener(file, at("win32"))!;
    assert.equal(windows.command, powershell());
    assert.deepEqual(windows.args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Invoke-Item -LiteralPath $env:CNS_OPEN_FILE"]);
    assert.deepEqual(windows.env, { CNS_OPEN_FILE: file });
  }
});

test("the opener runs as a program with the path as its one argument, and its failure names the copy", { skip: !posix }, async () => {
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  const record = path.join(dir, "opened.txt");
  const script = (status: number) => `#!/bin/sh\nprintf '%s\\n' "$#" "$1" > '${record}'\nexit ${status}\n`;
  const fake = (status: number) => async () => {
    await writeFile(path.join(bin, "xdg-open"), script(status));
    await chmod(path.join(bin, "xdg-open"), 0o755);
  };
  const linux: Here = { platform: "linux", wsl: false, find: (program) => program === "xdg-open" ? path.join(bin, program) : undefined, windowsPath: () => undefined };
  // Only a name cns made reaches the opener, but whatever it is, no shell reads it.
  const file = path.join(dir, `it's "a" $(touch pwned) & ^%PATH% \`id\`.pdf`);
  await fake(0)();
  await openWithDefaultApp(file, linux);
  assert.equal(await readFile(record, "utf8"), `1\n${file}\n`);
  await fake(4)();
  await assert.rejects(openWithDefaultApp(file, linux), (error: Error) => error.message === `xdg-open could not open the copy (exit status 4); open it yourself: ${file}`);
  await assert.rejects(openWithDefaultApp(file, { ...linux, find: () => undefined }), (error: Error) => error.message === `Nothing here opens files: install xdg-utils, for xdg-open, or open the copy yourself: ${file}`);
  await assert.rejects(openWithDefaultApp(file, { ...linux, wsl: true, find: () => undefined }), /^Error: Nothing here opens files: install wslu, for wslview, or open the copy yourself: /);
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes("pwned")), []);
});

test("cns open --help and the README list the types it opens", async () => {
  const command = createCli().commands.find((candidate) => candidate.name() === "open")!;
  let help = "";
  command.configureOutput({ writeOut: (text) => { help += text; } });
  command.outputHelp();
  const listed = (text: string) => [...text.matchAll(/(?<=[\s`])\.([a-z0-9]+)\b/g)].map((match) => match[1]);
  assert.deepEqual(listed(help), [...OPENS]);
  const readme = await readFile(path.join(import.meta.dir, "..", "README.md"), "utf8");
  assert.deepEqual(listed(/^- \*\*Types\.\*\* [^`]*(`[^`]*`)/m.exec(readme)?.[1] ?? ""), [...OPENS]);
});
