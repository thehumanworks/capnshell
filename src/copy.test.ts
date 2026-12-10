import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { appendFile, chmod, chown, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { AuthError } from "./auth.js";
import { shorten, strictlyPrintable } from "./errors.js";
import { clock, copiesLine, copyFailure, deviceCopyLine, kept, lasting, Meter, meterFor, REDRAW_MS, size, type DeviceCopy } from "./commands/copy-cli.js";
import { continuesCopies, copy, localSide, partName, relinkingSide, type CopyProgress, type Linked, type RelinkOptions, type Side } from "./commands/copy.js";
import type { RemoteFiles } from "./console.js";
import {
  hashFile, makeDirectory, MAX_NAME_LENGTH, openRegular, readDirectory, readFileChunk, renameFile, replaceFile, retriesRenames, statPath, writeFileAt, type RenameOptions, type WriteAtOptions,
} from "./files.js";
import { FEATURES } from "./shell.js";
import { chooseFile } from "./commands/find.js";
import { pasteWord } from "./paste.js";

const posix = process.platform !== "win32";
const MiB = 1024 * 1024;
let dir: string;
const previous = process.env.CNS_CONFIG_DIR;
before(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-copy-test-")));
  // A refusal's hint looks the device up in the records here: none, in a directory of the test's own.
  process.env.CNS_CONFIG_DIR = path.join(dir, "config");
});
after(async () => {
  if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous;
  await rm(dir, { recursive: true, force: true });
});

let count = 0;
const folder = async () => {
  const made = path.join(dir, `case-${++count}`);
  await mkdir(made);
  return made;
};

type Call = { link: number; call: string; file: string; offset?: number; truncate?: boolean; part?: boolean };

/**
 * "studio", whose file calls this process answers from `home`, over links that `drop` ends at a
 * chosen read or write, as a dropped link fails the call in flight. `refusals` connects that fail
 * before one succeeds again; `onConnect` runs before each reconnect. With `continues`, it is a
 * release that hashes and renames files (FEATURES); without, an older one. `dropAfter` drops the
 * link once a call of that name is done, before its answer arrives.
 */
function studio(home: string, options: { dropAt?: number[]; refusals?: number; onConnect?: () => Promise<void>; readdir?: (directory: string) => unknown; continues?: boolean; dropAfter?: string } = {}) {
  const calls: Call[] = [];
  const said: string[] = [];
  const drops = new Set(options.dropAt ?? []);
  let data = 0;
  let links = 0;
  let refusals = options.refusals ?? 0;
  let dropAfter = options.dropAfter;
  const connect = async (): Promise<Linked> => {
    if (links) await options.onConnect?.();
    if (links && refusals-- > 0) throw new Error("Cannot connect to studio: connection refused");
    const link = ++links;
    let open = true;
    const guard = async <T>(call: string, file: string, run: () => Promise<T>, extra: Partial<Call> = {}): Promise<T> => {
      if (!open) throw new Error("The connection closed.");
      if ((call === "readFile" || call === "writeFileAt") && drops.has(data++)) {
        open = false;
        throw new Error("The connection closed.");
      }
      calls.push({ link, call, file, ...extra });
      const result = await run();
      if (call === dropAfter) {
        dropAfter = undefined;
        open = false;
        throw new Error("The connection closed.");
      }
      return result;
    };
    const files = {
      stat: (file: string) => guard("stat", file, () => statPath(file)),
      readdir: (directory: string) => guard("readdir", directory, async () => options.readdir?.(directory) ?? readDirectory(directory)),
      mkdir: (directory: string) => guard("mkdir", directory, () => makeDirectory(directory)),
      readFile: (file: string, read: { offset: number }) => guard("readFile", file, () => readFileChunk(file, read), { offset: read.offset }),
      writeFileAt: (file: string, bytes: Uint8Array, write: WriteAtOptions) => guard("writeFileAt", file, () => writeFileAt(file, bytes, write), { offset: write.offset, truncate: write.truncate, ...write.part && { part: true } }),
      hashFile: (file: string, length?: number) => guard("hashFile", file, () => hashFile(file, length)),
      renameFile: (from: string, to: string, rename?: RenameOptions) => guard("renameFile", to, () => renameFile(from, to, rename)),
    } as unknown as RemoteFiles;
    const features = options.continues ? { features: [...FEATURES] } : {};
    return { files, info: { platform: process.platform, cwd: home, ...features }, lost: () => !open, close: () => { open = false; } };
  };
  const relink: RelinkOptions = { retryMs: 60_000, say: (message) => said.push(message), final: (error) => error instanceof AuthError, hint: "Run it again.", sleep: async () => {} };
  return { calls, said, connect, relink, links: () => links };
}

/** What a copy reported, added up. */
function recorder() {
  const seen = { total: undefined as number | undefined, moved: 0, kept: [] as number[] };
  const progress: CopyProgress = { total: (bytes) => { seen.total = bytes; }, moved: (bytes) => { seen.moved += bytes; }, kept: (bytes) => { if (bytes) seen.kept.push(bytes); } };
  return { seen, progress };
}

test("the progress line shows what is in place, the rate and the time left, at most every 250 ms", () => {
  let now = 1000;
  const written: string[] = [];
  const meter = new Meter((text) => written.push(text), () => now);
  meter.total(100 * MiB);
  meter.moved(10 * MiB);
  // Nothing within the first REDRAW_MS, so a quick copy shows nothing at all.
  assert.deepEqual(written, []);
  now += REDRAW_MS;
  meter.moved(10 * MiB);
  assert.deepEqual(written, ["\rcns: 20.0 MiB of 100.0 MiB  20%\x1b[K"]);
  now += 100;
  meter.moved(MiB);
  assert.equal(written.length, 1, "redrawn at most every REDRAW_MS");
  now += 900;
  meter.moved(9 * MiB);
  // 30 MiB in 1.25 s is 24 MiB/s, and 70 MiB are left.
  assert.equal(written.at(-1), "\rcns: 30.0 MiB of 100.0 MiB  30%  24.0 MiB/s  0:03 left\x1b[K");
  // A part kept from an earlier copy counts as in place, not as crossing now.
  now += 250;
  meter.kept(50 * MiB);
  assert.equal(written.at(-1), "\rcns: 80.0 MiB of 100.0 MiB  80%  20.0 MiB/s  0:01 left\x1b[K");
  meter.note("cns: the link to studio was lost");
  assert.equal(written.at(-2), "\r\x1b[Kcns: the link to studio was lost\n");
  assert.match(written.at(-1)!, /^\rcns: 80\.0 MiB of 100\.0 MiB/);
  now += 1000;
  meter.end();
  assert.equal(written.at(-1), "\r\x1b[Kcns: copied 80.0 MiB in 0:03\n");
  assert.equal(size(512), "512 B");
  assert.equal(size(1536), "1.5 KiB");
  assert.equal(clock(3_725_000), "1:02:05");
});

test("the progress line is drawn only on a terminal", () => {
  const written: string[] = [];
  assert.equal(meterFor({ isTTY: false, write: (text: string) => written.push(text) }), undefined);
  assert.equal(meterFor({ write: (text: string) => written.push(text) }), undefined);
  assert.ok(meterFor({ isTTY: true, write: (text: string) => written.push(text) }) instanceof Meter);
  // A directory's copy has no total, so it shows what is in place and the rate.
  let now = 0;
  const meter = new Meter((text) => written.push(text), () => now);
  now = 2000;
  meter.moved(4 * MiB);
  assert.equal(written.at(-1), "\rcns: 4.0 MiB  2.0 MiB/s\x1b[K");
});

test("an upload whose link drops continues from the last write the device confirmed", async () => {
  const here = await folder();
  const home = await folder();
  const source = path.join(here, "big.bin");
  const bytes = randomBytes(10 * MiB + 5);
  await writeFile(source, bytes);
  // Writes are 4 MiB: the second fails as its link drops, and the first try to reconnect is refused.
  const device = studio(home, { dropAt: [1], refusals: 1 });
  const to = await relinkingSide("studio", device.connect, device.relink);
  const { seen, progress } = recorder();
  try { await copy(localSide(), source, to, "big.bin", { progress }); } finally { to.close(); }
  assert.deepEqual(await readFile(path.join(home, "big.bin")), bytes);
  const writes = device.calls.filter((call) => call.call === "writeFileAt").map(({ link, offset, truncate }) => ({ link, offset, truncate }));
  assert.deepEqual(writes, [
    { link: 1, offset: 0, truncate: true },
    { link: 2, offset: 4 * MiB, truncate: undefined },
    { link: 2, offset: 8 * MiB, truncate: undefined },
  ]);
  assert.equal(device.links(), 2);
  assert.deepEqual(device.said, ["the link to studio was lost; trying to reach it again for up to 1 minute (Ctrl-C stops)", "reconnected to studio; continuing"]);
  assert.equal(seen.total, bytes.length);
  assert.equal(seen.moved, bytes.length);
});

test("a download whose link drops continues from the last read written here, and leaves no partial file", async () => {
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(6 * MiB + 3);
  await writeFile(path.join(home, "big.bin"), bytes);
  // Reads are 1 MiB, and the next is asked for while the last is written: the fourth fails.
  const device = studio(home, { dropAt: [3] });
  const from = await relinkingSide("studio", device.connect, device.relink);
  try { await copy(from, "big.bin", localSide(), `${here}${path.sep}`); } finally { from.close(); }
  assert.deepEqual(await readFile(path.join(here, "big.bin")), bytes);
  assert.deepEqual(await readdir(here), ["big.bin"]);
  const reads = device.calls.filter((call) => call.call === "readFile");
  assert.deepEqual(reads.filter((call) => call.link === 1).map((call) => call.offset), [0, MiB, 2 * MiB]);
  assert.equal(reads.find((call) => call.link === 2)?.offset, 3 * MiB);
});

test("a directory whose link drops partway continues file by file, each from its own last confirmed part", async () => {
  const here = await folder();
  const home = await folder();
  const tree = path.join(home, "tree");
  await mkdir(path.join(tree, "sub"), { recursive: true });
  const written: Record<string, Buffer> = {};
  for (const name of ["a.bin", "b.bin", "c.bin", path.join("sub", "d.bin"), path.join("sub", "e.bin")]) {
    written[name] = randomBytes(2 * MiB + name.length);
    await writeFile(path.join(tree, name), written[name]!);
  }
  // Files are copied a few at a time, so the drop catches several in flight.
  const device = studio(home, { dropAt: [6] });
  const from = await relinkingSide("studio", device.connect, device.relink);
  try { assert.equal(await copy(from, "tree", localSide(), path.join(here, "copy"), { recursive: true }), 0); } finally { from.close(); }
  for (const [name, bytes] of Object.entries(written)) assert.deepEqual(await readFile(path.join(here, "copy", name)), bytes, name);
  assert.deepEqual((await readdir(path.join(here, "copy"), { recursive: true })).filter((name) => name.endsWith(".cns-part")), []);
  assert.equal(device.links(), 2);
  // A file read at 2 MiB before the drop had its first MiB written here, so it continues from there.
  const reads = device.calls.filter((call) => call.call === "readFile");
  const resumed = Object.keys(written).map((name) => path.join(tree, name)).map((file) => ({
    file,
    written: reads.some((call) => call.link === 1 && call.file === file && call.offset! >= 2 * MiB),
    from: reads.find((call) => call.link === 2 && call.file === file)?.offset,
  }));
  for (const { file, written: before, from: offset } of resumed) if (before && offset !== undefined) assert.ok(offset >= MiB, `${file} continues from ${offset}`);
  assert.ok(resumed.some(({ from: offset }) => offset !== undefined && offset > 0), "some file continued partway");
});

test("a source that changed while the link was down is copied again from the start", async () => {
  const here = await folder();
  const home = await folder();
  const source = path.join(here, "big.bin");
  const bytes = randomBytes(9 * MiB);
  await writeFile(source, bytes);
  const device = studio(home, { dropAt: [1], onConnect: () => utimes(source, new Date(), new Date(Date.now() + 60_000)) });
  const to = await relinkingSide("studio", device.connect, device.relink);
  const { seen, progress } = recorder();
  try { await copy(localSide(), source, to, "big.bin", { progress }); } finally { to.close(); }
  assert.deepEqual(await readFile(path.join(home, "big.bin")), bytes);
  assert.deepEqual(device.calls.filter((call) => call.call === "writeFileAt" && call.link === 2)[0], { link: 2, call: "writeFileAt", file: path.join(home, "big.bin"), offset: 0, truncate: true });
  assert.deepEqual(seen.kept, [-4 * MiB]);
});

test("a destination that lost what it held while the link was down is written again from the start", async () => {
  const here = await folder();
  const home = await folder();
  const source = path.join(here, "big.bin");
  const bytes = randomBytes(9 * MiB);
  await writeFile(source, bytes);
  const copied = path.join(home, "big.bin");
  const device = studio(home, { dropAt: [1], onConnect: () => truncate(copied, MiB) });
  const to = await relinkingSide("studio", device.connect, device.relink);
  const { seen, progress } = recorder();
  try { await copy(localSide(), source, to, "big.bin", { progress }); } finally { to.close(); }
  assert.deepEqual(await readFile(copied), bytes);
  assert.deepEqual(device.calls.filter((call) => call.call === "writeFileAt" && call.link === 2)[0]?.offset, 0);
  assert.deepEqual(seen.kept, [-4 * MiB]);
});

test("a link that does not come back fails the copy with what to run, and one that no longer accepts this device at once", async () => {
  const here = await folder();
  const home = await folder();
  await writeFile(path.join(home, "big.bin"), randomBytes(3 * MiB));
  const device = studio(home, { dropAt: [1], refusals: Infinity });
  const from = await relinkingSide("studio", device.connect, { ...device.relink, retryMs: 50 });
  try {
    await assert.rejects(copy(from, "big.bin", localSide(), here),
      { message: "The link to studio did not come back within 1 second (Cannot connect to studio: connection refused). Run it again." });
  } finally { from.close(); }
  // What arrived stays under its hidden name, for the next copy to continue.
  assert.deepEqual(await readdir(here), [partName("big.bin")]);
  const refused = studio(home, { dropAt: [1], onConnect: async () => { throw new AuthError("not-paired", "Not paired with this device."); } });
  const again = await relinkingSide("studio", refused.connect, refused.relink);
  try { await assert.rejects(copy(again, "big.bin", localSide(), path.join(here, "other.bin")), AuthError); } finally { again.close(); }
});

test("the time to reach a device again runs from the drop until bytes cross again, and bounds each try", async () => {
  const here = await folder();
  const home = await folder();
  const source = path.join(here, "big.bin");
  await writeFile(source, randomBytes(12 * MiB + 5));
  let clock = 0;
  const timed = { now: () => clock, sleep: async (ms: number) => { clock += ms; } };
  // A link that comes back each time, only to drop before a byte crosses, gets no more than the minute.
  const flapping = studio(home, { dropAt: Array.from({ length: 20 }, (_, index) => index + 1), onConnect: async () => { clock += 10_000; } });
  const flapped = await relinkingSide("studio", flapping.connect, { ...flapping.relink, ...timed });
  try {
    await assert.rejects(copy(localSide(), source, flapped, "flapping.bin"),
      { message: "The link to studio did not come back within 1 minute (it dropped again each time before any bytes crossed). Run it again." });
  } finally { flapped.close(); }
  assert.equal(flapping.links(), 7);
  // Two outages of 45 seconds each, with bytes crossing between them: each gets its own minute.
  clock = 0;
  const schedule = [...Array<boolean>(7).fill(true), false, ...Array<boolean>(7).fill(true), false];
  const twice = studio(home, { dropAt: [1, 3], onConnect: async () => { if (schedule.shift()) throw new Error("Cannot connect to studio: connection refused"); } });
  const to = await relinkingSide("studio", twice.connect, { ...twice.relink, ...timed });
  try { await copy(localSide(), source, to, "twice.bin"); } finally { to.close(); }
  assert.deepEqual(await readFile(path.join(home, "twice.bin")), await readFile(source));
  assert.ok(clock > 90_000, `${clock} ms passed`);
  // A try that hangs, waiting on an answer that never comes, ends when the time does.
  const hung = studio(home, { dropAt: [1], onConnect: () => new Promise<void>(() => {}) });
  const waiting = await relinkingSide("studio", hung.connect, { ...hung.relink, retryMs: 300 });
  const started = Date.now();
  try {
    await assert.rejects(copy(localSide(), source, waiting, "hung.bin"), { message: "The link to studio did not come back within 1 second (studio did not answer). Run it again." });
  } finally { waiting.close(); }
  assert.ok(Date.now() - started < 5000);
});

test("only a device that refuses this one, or one removed here, ends the retrying: a closed connection is tried again", async () => {
  for (const code of ["closed", "protocol", "refused"] as const) assert.equal(lasting(new AuthError(code, "The connection closed.")), false, code);
  for (const code of ["not-paired", "identity-changed", "invalid-proof"] as const) assert.equal(lasting(new AuthError(code, "No.")), true, code);
  assert.equal(lasting(new Error("Permission denied: files is not granted.")), true);
  assert.equal(lasting(new Error("studio was removed from this device; pair it again.")), true);
  assert.equal(lasting(new Error("Cannot connect to studio: connection refused")), false);
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(3 * MiB);
  await writeFile(path.join(home, "big.bin"), bytes);
  // A relay holding a dead registration closes the handshake: twice, then the device is back.
  let closes = 2;
  const device = studio(home, { dropAt: [1], onConnect: async () => { if (closes-- > 0) throw new AuthError("closed", "The connection closed before the handshake finished."); } });
  const from = await relinkingSide("studio", device.connect, { ...device.relink, final: lasting });
  try { await copy(from, "big.bin", localSide(), here); } finally { from.close(); }
  assert.deepEqual(await readFile(path.join(here, "big.bin")), bytes);
  assert.equal(device.links(), 2);
});

test("an earlier copy's partial file is continued when it hashes as the source's start does, and replaced when it does not", async () => {
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(5 * MiB + 11);
  await writeFile(path.join(home, "big.bin"), bytes);
  const part = path.join(here, partName("big.bin"));
  const device = studio(home, { continues: true });
  const from = await relinkingSide("studio", device.connect, device.relink);
  try {
    // A partial file whose bytes are not the source's is not trusted, even at a size that fits.
    await writeFile(part, Buffer.alloc(2 * MiB, 7));
    const mismatched = recorder();
    await copy(from, "big.bin", localSide(), here, { progress: mismatched.progress });
    assert.deepEqual(await readFile(path.join(here, "big.bin")), bytes);
    assert.deepEqual(await readdir(here), ["big.bin"]);
    assert.deepEqual(mismatched.seen.kept, []);
    assert.equal(mismatched.seen.moved, bytes.length);
    // One longer than the source is not either.
    await writeFile(path.join(here, partName("long.bin")), Buffer.concat([bytes, Buffer.from("more")]));
    await copy(from, "big.bin", localSide(), path.join(here, "long.bin"));
    assert.deepEqual(await readFile(path.join(here, "long.bin")), bytes);
    // One that matches is kept, and only the rest crosses.
    await writeFile(path.join(here, partName("again.bin")), bytes.subarray(0, 3 * MiB));
    const matched = recorder();
    const before = device.calls.length;
    await copy(from, "big.bin", localSide(), path.join(here, "again.bin"), { progress: matched.progress });
    assert.deepEqual(await readFile(path.join(here, "again.bin")), bytes);
    assert.deepEqual(matched.seen.kept, [3 * MiB]);
    assert.equal(matched.seen.moved, bytes.length - 3 * MiB);
    assert.deepEqual((await readdir(here)).sort(), ["again.bin", "big.bin", "long.bin"]);
    // Each end was hashed where it is, the source on studio and the partial copy here, and nothing was read to hash it.
    const calls = device.calls.slice(before);
    assert.deepEqual(calls.filter((call) => call.call === "hashFile").map((call) => call.file), [path.join(home, "big.bin")]);
    assert.deepEqual(calls.filter((call) => call.call === "readFile").map((call) => call.offset), [3, 4, 5].map((part) => part * MiB));
  } finally { from.close(); }
});

test("a copy to a device that hashes and renames files is made there under the hidden name, and the next cns cp continues it", async () => {
  const here = await folder();
  const home = await folder();
  const source = path.join(here, "big.bin");
  const bytes = randomBytes(10 * MiB + 5);
  await writeFile(source, bytes);
  const target = path.join(home, "big.bin");
  const part = path.join(home, partName("big.bin"));
  const writes = (calls: Call[]) => calls.filter((call) => call.call === "writeFileAt").map(({ file, offset, truncate, part }) => ({ file, offset, truncate, part }));
  // The link drops at the second write and does not come back: what arrived stays there under the hidden name.
  const first = studio(home, { continues: true, dropAt: [1], refusals: Infinity });
  const gone = await relinkingSide("studio", first.connect, { ...first.relink, retryMs: 50 });
  try { await assert.rejects(copy(localSide(), source, gone, "big.bin"), /did not come back/); } finally { gone.close(); }
  assert.deepEqual(writes(first.calls), [{ file: part, offset: 0, truncate: true, part: true }]);
  assert.deepEqual(await readdir(home), [partName("big.bin")]);
  // The next copy hashes the partial copy there and the source here, and sends only the rest.
  const second = studio(home, { continues: true });
  const back = await relinkingSide("studio", second.connect, second.relink);
  const { seen, progress } = recorder();
  try { await copy(localSide(), source, back, "big.bin", { progress }); } finally { back.close(); }
  assert.deepEqual(await readFile(target), bytes);
  assert.deepEqual(await readdir(home), ["big.bin"]);
  assert.deepEqual(seen.kept, [4 * MiB]);
  assert.deepEqual(second.calls.filter((call) => call.call === "hashFile").map((call) => call.file), [part]);
  assert.deepEqual(writes(second.calls), [{ file: part, offset: 4 * MiB, truncate: undefined, part: true }, { file: part, offset: 8 * MiB, truncate: undefined, part: true }]);
  assert.deepEqual(second.calls.filter((call) => call.call === "renameFile").map((call) => call.file), [target]);
  // One that holds other bytes is not trusted, and the copy starts over there.
  await writeFile(part, Buffer.alloc(4 * MiB, 7));
  const third = studio(home, { continues: true });
  const over = await relinkingSide("studio", third.connect, third.relink);
  try { await copy(localSide(), source, over, "big.bin"); } finally { over.close(); }
  assert.deepEqual(await readFile(target), bytes);
  assert.deepEqual(writes(third.calls)[0], { file: part, offset: 0, truncate: true, part: true });
  // Over a directory there is refused before anything is sent, and a link there is written through, in place.
  await mkdir(path.join(home, "into", "big.bin"), { recursive: true });
  await writeFile(path.join(home, "real.bin"), "old");
  await symlink("real.bin", path.join(home, "link.bin"));
  const fourth = studio(home, { continues: true });
  const there = await relinkingSide("studio", fourth.connect, fourth.relink);
  try {
    await assert.rejects(copy(localSide(), source, there, "into"), { message: `Cannot copy a file over the directory studio:${path.join(home, "into", "big.bin")}; move it away or name another destination.` });
    assert.deepEqual(writes(fourth.calls), []);
    if (posix) {
      await copy(localSide(), source, there, "link.bin");
      assert.deepEqual(await readFile(path.join(home, "real.bin")), bytes);
      assert.ok((await lstat(path.join(home, "link.bin"))).isSymbolicLink());
    }
  } finally { there.close(); }
});

test("a partial copy from a device that cannot hash files is copied again, without reading its source to check it", async () => {
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(5 * MiB + 11);
  await writeFile(path.join(home, "big.bin"), bytes);
  await writeFile(path.join(here, partName("big.bin")), bytes.subarray(0, 3 * MiB));
  const device = studio(home);
  const from = await relinkingSide("studio", device.connect, device.relink);
  const { seen, progress } = recorder();
  try { await copy(from, "big.bin", localSide(), here, { progress }); } finally { from.close(); }
  assert.deepEqual(await readFile(path.join(here, "big.bin")), bytes);
  assert.deepEqual(await readdir(here), ["big.bin"]);
  // Each part of the source crossed once, from the start.
  assert.deepEqual(device.calls.filter((call) => call.call === "readFile").map((call) => call.offset), [0, 1, 2, 3, 4, 5].map((part) => part * MiB));
  assert.deepEqual([seen.kept, seen.moved], [[], bytes.length]);
});

test("a copy here replaces the destination whole, keeping its permission bits, and writes a link's file in place", { skip: !posix }, async () => {
  const here = await folder();
  const home = await folder();
  await writeFile(path.join(home, "run.sh"), "new\n", { mode: 0o755 });
  const device = studio(home);
  const from = await relinkingSide("studio", device.connect, device.relink);
  try {
    await writeFile(path.join(here, "kept.sh"), "old\n", { mode: 0o600 });
    await copy(from, "run.sh", localSide(), path.join(here, "kept.sh"));
    assert.equal(await readFile(path.join(here, "kept.sh"), "utf8"), "new\n");
    assert.equal((await stat(path.join(here, "kept.sh"))).mode & 0o777, 0o600);
    await copy(from, "run.sh", localSide(), path.join(here, "fresh.sh"));
    assert.equal((await stat(path.join(here, "fresh.sh"))).mode & 0o111, 0o111);
    await writeFile(path.join(here, "real.sh"), "old\n");
    await symlink("real.sh", path.join(here, "link.sh"));
    await copy(from, "run.sh", localSide(), path.join(here, "link.sh"));
    assert.equal(await readFile(path.join(here, "real.sh"), "utf8"), "new\n");
    assert.deepEqual((await readdir(here)).sort(), ["fresh.sh", "kept.sh", "link.sh", "real.sh"]);
  } finally { from.close(); }
});

test("a copy here over a file this user may not write is refused before anything is copied, as writing it in place was", { skip: !posix }, async () => {
  const here = await folder();
  const there = await folder();
  await writeFile(path.join(there, "x.bin"), "new");
  const target = path.join(here, "x.bin");
  await writeFile(target, "kept");
  await chmod(target, 0o444);
  // Root may write any file, so as root this runs as nobody, whose the folder and the file are.
  const root = process.geteuid?.() === 0;
  if (root) {
    await chmod(dir, 0o755);
    await chown(here, 65534, 65534);
    await chown(target, 65534, 65534);
    process.setegid!(65534);
    process.seteuid!(65534);
  }
  try {
    await assert.rejects(copy(localSide(), path.join(there, "x.bin"), localSide(), here), { message: `EACCES: permission denied, open '${target}'` });
  } finally {
    if (root) {
      process.seteuid!(0);
      process.setegid!(0);
    }
  }
  assert.deepEqual(await readdir(here), ["x.bin"]);
  assert.equal(await readFile(target, "utf8"), "kept");
});

test("a pipe is written in place, never replaced, and a directory is refused before anything is copied", { skip: !posix }, async () => {
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(5 * MiB + 1);
  await writeFile(path.join(home, "big.bin"), bytes);
  const device = studio(home);
  const from = await relinkingSide("studio", device.connect, device.relink);
  const fifo = path.join(here, "pipe");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const reader = spawn("cat", [fifo], { stdio: ["ignore", "pipe", "ignore"] });
  const received: Buffer[] = [];
  reader.stdout.on("data", (chunk: Buffer) => received.push(chunk));
  const ended = new Promise((resolve) => reader.on("close", resolve));
  try {
    await copy(from, "big.bin", localSide(), fifo);
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 5000))]);
    assert.ok((await lstat(fifo)).isFIFO(), "still a pipe");
    assert.deepEqual(Buffer.concat(received), bytes);
    // A device node is not a regular file either, but no test renames over one should this break.
    await mkdir(path.join(here, "into", "big.bin"), { recursive: true });
    const reads = device.calls.filter((call) => call.call === "readFile").length;
    await assert.rejects(copy(from, "big.bin", localSide(), path.join(here, "into")), { message: `Cannot copy a file over the directory ${path.join(here, "into", "big.bin")}; move it away or name another destination.` });
    assert.equal(device.calls.filter((call) => call.call === "readFile").length, reads, "refused before any of it was read");
    assert.deepEqual(await readdir(path.join(here, "into")), ["big.bin"]);
  } finally {
    reader.kill();
    from.close();
  }
  assert.deepEqual((await readdir(here)).sort(), ["into", "pipe"]);
});

test("a tree that holds a partial copy beside its file copies the file, and not the partial copy over this one's", async () => {
  const here = await folder();
  const home = await folder();
  const tree = path.join(home, "tree");
  await mkdir(tree);
  const bytes = randomBytes(3 * MiB);
  // What a cns cp that gave up leaves: the file, and part of a newer one under the hidden name.
  await writeFile(path.join(tree, "x"), bytes);
  await writeFile(path.join(tree, partName("x")), randomBytes(MiB));
  const device = studio(home);
  const from = await relinkingSide("studio", device.connect, device.relink);
  const skipped: string[] = [];
  try {
    assert.equal(await copy(from, "tree", localSide(), path.join(here, "copy"), { recursive: true, skipped: (entry, reason) => skipped.push(`${entry}: ${reason}`) }), 1);
  } finally { from.close(); }
  assert.deepEqual(await readFile(path.join(here, "copy", "x")), bytes);
  assert.deepEqual(await readdir(path.join(here, "copy")), ["x"]);
  assert.deepEqual(skipped, [`studio:${path.join(tree, partName("x"))}: a partial copy that an earlier cns cp left`]);
});

/** This device's files, with `during` run as the second part of each file is read. */
function reading(during: (file: string) => Promise<void>): Side {
  const local = localSide();
  return {
    ...local,
    async openRead(file) {
      const reader = await local.openRead(file);
      return { read: async (offset) => { if (offset) await during(file); return await reader.read(offset); }, close: () => reader.close() };
    },
  };
}

test("two copies to one file at once are not supported: the one that finishes second fails, and says so", async () => {
  const here = await folder();
  const there = await folder();
  const bytes = randomBytes(2 * MiB);
  await writeFile(path.join(there, "big.bin"), bytes);
  // Another copy of the same file runs from start to end while this one is about to put its copy in place.
  const local = localSide();
  const racing: Side = {
    ...local,
    async openWrite(file, mode, options) {
      const writer = await local.openWrite(file, mode, options);
      const { finish } = writer;
      return finish ? { ...writer, finish: async (size: number) => { await copy(localSide(), path.join(there, "big.bin"), localSide(), here); await finish(size); } } : writer;
    },
  };
  const parts = new Set<string>();
  await assert.rejects(copy(localSide(), path.join(there, "big.bin"), racing, here, { parts }), {
    message: `The partial copy at ${path.join(here, partName("big.bin"))} went away while this copy wrote it, as when another cns cp to ${path.join(here, "big.bin")} put its copy in place first: run one cns cp to a file at a time.`,
  });
  assert.deepEqual([...parts], []);
  assert.deepEqual(await readFile(path.join(here, "big.bin")), bytes);
  assert.deepEqual(await readdir(here), ["big.bin"]);
});

test("a copy whose link drops once the device has put it in place, before it says so, is not copied again", async () => {
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(5 * MiB);
  await writeFile(path.join(here, "big.bin"), bytes);
  const device = studio(home, { continues: true, dropAfter: "renameFile" });
  const to = await relinkingSide("studio", device.connect, device.relink);
  const { seen, progress } = recorder();
  try {
    await copy(localSide(), path.join(here, "big.bin"), to, "", { progress });
  } finally { to.close(); }
  assert.deepEqual(await readFile(path.join(home, "big.bin")), bytes);
  assert.equal(seen.moved, bytes.length);
  assert.deepEqual(seen.kept, []);
  // Once back, the partial copy is gone and the file holds the source's bytes, hashed there: nothing is written again.
  assert.deepEqual(device.calls.slice(-5).map(({ link, call, file }) => `${link} ${call} ${path.basename(file)}`), [
    `1 writeFileAt ${partName("big.bin")}`,
    "1 renameFile big.bin",
    `2 stat ${partName("big.bin")}`,
    "2 stat big.bin",
    "2 hashFile big.bin",
  ]);
});

test("a partial copy that could not be hashed, as one that took too long, is copied again from the start, as said", async () => {
  const here = await folder();
  const there = await folder();
  const bytes = randomBytes(2 * MiB);
  await writeFile(path.join(there, "big.bin"), bytes);
  await writeFile(path.join(here, partName("big.bin")), bytes.subarray(0, MiB));
  const slow = `Hashing ${path.join(here, partName("big.bin"))} took longer than 10 minutes, so it was stopped.`;
  const tooSlow: Side = { ...localSide(), hash: () => Promise.reject(new Error(slow)) };
  const notes: string[] = [];
  const { seen, progress } = recorder();
  await copy(localSide(), path.join(there, "big.bin"), tooSlow, here, { note: (message) => { notes.push(message); }, progress });
  assert.deepEqual(await readFile(path.join(here, "big.bin")), bytes);
  assert.deepEqual(notes, [`${path.join(here, "big.bin")} is copied from the start, as its partial copy could not be checked against its source: ${slow}`]);
  assert.deepEqual(seen.kept, []);
  assert.equal(seen.moved, bytes.length);
});

test("a partial copy is put in place only when it is the file this copy wrote, at the size its source had", async () => {
  const here = await folder();
  const there = await folder();
  const source = path.join(there, "grows.log");
  const bytes = randomBytes(5 * MiB);
  await writeFile(source, bytes);
  // The source grows as it is copied: what arrived is not what was described, so it is not kept as the copy.
  const parts = new Set<string>();
  await assert.rejects(copy(reading((file) => appendFile(file, "more")), source, localSide(), here, { parts }),
    { message: `The copy to ${path.join(here, "grows.log")} came to ${bytes.length + 4} bytes, not the ${bytes.length} its source had: the source changed while it was copied, or something else wrote to ${path.join(here, partName("grows.log"))}.` });
  assert.deepEqual(await readdir(here), [partName("grows.log")]);
  // It stays, and cns cp says so, with what to run.
  assert.deepEqual([...parts], [path.join(here, partName("grows.log"))]);
  assert.equal(kept(parts, true), `the partial copy at ${path.join(here, partName("grows.log"))} is kept: run the same cns cp again to continue from it`);
  assert.equal(kept(new Set(["a", "b"]), true), "2 partial copies are kept beside their files: run the same cns cp again to continue from them");
  assert.equal(kept(parts, false), `the partial copy at ${path.join(here, partName("grows.log"))} is left: the same cns cp run again copies the file from the start over it`,
    "as from an older device, which cannot hash its source");
  assert.equal(kept(new Set(["a", "b"]), false), "2 partial copies are left beside their files: the same cns cp run again copies the files from the start over them");
  assert.equal(kept(new Set(), true), undefined);
  await copy(localSide(), source, localSide(), here, { parts });
  assert.deepEqual([...parts], [], "once in place, it is no longer kept");
  // Another file put under the partial copy's name as the copy is made, even one of the right size, is not put in place.
  const other = path.join(there, "other.bin");
  await writeFile(other, bytes);
  const part = path.join(here, partName("other.bin"));
  const swap = async () => { await writeFile(`${part}.new`, Buffer.alloc(bytes.length)); await rename(`${part}.new`, part); };
  if (posix) {
    await assert.rejects(copy(reading(swap), other, localSide(), here),
      { message: `${part} was replaced while the copy was written to it, so it was not put in place. Run the same cns cp again.` });
  } else {
    // Windows refuses to rename over a file that is open, so nothing is put under the name while cp holds its partial copy.
    await assert.rejects(copy(reading(swap), other, localSide(), here), { code: "EPERM" });
    assert.ok((await readdir(here)).includes(`${partName("other.bin")}.new`), "the swap was refused, not made");
  }
  assert.equal((await readdir(here)).includes("other.bin"), false);
  // An earlier partial copy that goes missing after it was checked is not made again from partway, with a hole.
  const gone = path.join(there, "gone.bin");
  await writeFile(gone, bytes);
  await writeFile(path.join(here, partName("gone.bin")), bytes.subarray(0, MiB));
  const local = localSide();
  const losing: Side = { ...local, hash: async (file, length) => { const found = await local.hash!(file, length); await rm(file); return found; } };
  await assert.rejects(copy(localSide(), gone, losing, here), { message: new RegExp(`^The partial copy at .*${partName("gone.bin").replaceAll(".", "\\.")} went away while this copy wrote it`) });
  assert.equal((await readdir(here)).some((name) => name.includes("gone.bin")), false);
});

test("a copy into a folder another user owns and this one may write never fills that user's partial copy", { skip: !posix || process.geteuid?.() !== 0 }, async () => {
  // As nobody, into root's folder that anyone may write, where root left a partial copy anyone may write.
  const there = await folder();
  const shared = await folder();
  await chmod(dir, 0o755);
  await chmod(shared, 0o777);
  const source = path.join(there, "secret.txt");
  await writeFile(source, "nobody's secret");
  await chmod(source, 0o600);
  await chown(source, 65534, 65534);
  const trap = path.join(shared, partName("secret.txt"));
  await writeFile(trap, "");
  await chmod(trap, 0o666);
  const notes: string[] = [];
  process.setegid!(65534);
  process.seteuid!(65534);
  try {
    await copy(localSide(), source, localSide(), shared, { note: (message) => { notes.push(message); } });
  } finally {
    process.seteuid!(0);
    process.setegid!(0);
  }
  assert.equal(await readFile(trap, "utf8"), "");
  assert.equal(await readFile(path.join(shared, "secret.txt"), "utf8"), "nobody's secret");
  assert.equal((await stat(path.join(shared, "secret.txt"))).uid, 65534);
  assert.deepEqual(notes, [`${path.join(shared, "secret.txt")} is written in place, so if this copy stops it starts over: ${trap} is not a file of this user's`]);
});

test("a copy over a program that is running replaces it, as an installer does", { skip: process.platform !== "linux" }, async () => {
  const here = await folder();
  const there = await folder();
  const tool = path.join(here, "tool");
  await writeFile(tool, await readFile("/bin/sleep"));
  await chmod(tool, 0o755);
  await writeFile(path.join(there, "tool"), "#!/bin/sh\necho new\n");
  const running = spawn(tool, ["30"], { stdio: "ignore" });
  try {
    // Once it runs, it cannot be opened to write (ETXTBSY), though this user may write it.
    for (let tries = 0; ; tries++) {
      const busy = await open(tool, "r+").then(async (handle) => { await handle.close(); return false; }, (error: NodeJS.ErrnoException) => error.code === "ETXTBSY");
      if (busy) break;
      assert.ok(tries < 100, "the program did not start");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await copy(localSide(), path.join(there, "tool"), localSide(), here);
    assert.equal(await readFile(tool, "utf8"), "#!/bin/sh\necho new\n");
    assert.deepEqual(await readdir(here), ["tool"]);
  } finally {
    running.kill("SIGKILL");
    if (running.exitCode === null && running.signalCode === null) await new Promise((resolve) => running.once("exit", resolve));
  }
});

test("a file system that refuses to set permission bits, as FAT does, still gets its copies, here and on a device", async () => {
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(5 * MiB);
  await writeFile(path.join(here, "big.bin"), bytes);
  // Every file handle's fchmod is refused while this runs, as FAT and exFAT refuse it.
  const opened = await open(path.join(here, "big.bin"), "r");
  const prototype = Object.getPrototypeOf(opened) as { chmod(mode: number): Promise<void> };
  await opened.close();
  const chmod = prototype.chmod;
  const refusing = (code: string) => () => Promise.reject(Object.assign(new Error(`${code}: refused, fchmod`), { code }));
  const device = studio(home, { continues: true });
  const studioSide = await relinkingSide("studio", device.connect, device.relink);
  try {
    prototype.chmod = refusing("EPERM");
    await copy(localSide(), path.join(here, "big.bin"), localSide(), path.join(home, "here.bin"));
    prototype.chmod = refusing("ENOTSUP");
    await copy(localSide(), path.join(here, "big.bin"), studioSide, "there.bin");
    // Any other failure still stops the copy.
    prototype.chmod = refusing("EIO");
    await assert.rejects(copy(localSide(), path.join(here, "big.bin"), localSide(), path.join(home, "failed.bin")), { message: "EIO: refused, fchmod" });
  } finally {
    prototype.chmod = chmod;
    studioSide.close();
  }
  assert.deepEqual(await readFile(path.join(home, "here.bin")), bytes);
  assert.deepEqual(await readFile(path.join(home, "there.bin")), bytes);
  assert.equal((await readdir(home)).includes("failed.bin"), false);
});

test("a file in a folder where no partial copy can be made is written in place, here and on a device, as said", { skip: !posix }, async () => {
  const there = await folder();
  const source = path.join(there, "big.bin");
  const bytes = randomBytes(5 * MiB);
  await writeFile(source, bytes);
  // A folder this user may not write, holding a file it may: as root, this runs as nobody, whose the file is and the folder is not.
  const locked = await folder();
  const target = path.join(locked, "big.bin");
  await writeFile(target, "old");
  const root = process.geteuid?.() === 0;
  if (root) {
    await chmod(dir, 0o755);
    await chown(target, 65534, 65534);
  } else {
    await chmod(locked, 0o555);
  }
  const device = studio(locked, { continues: true });
  const studioSide = await relinkingSide("studio", device.connect, device.relink);
  const notes: string[] = [];
  const note = (message: string) => { notes.push(message); };
  if (root) {
    process.setegid!(65534);
    process.seteuid!(65534);
  }
  try {
    await copy(localSide(), source, localSide(), locked, { note });
    assert.deepEqual(await readFile(target), bytes);
    await writeFile(target, "old");
    await copy(localSide(), source, studioSide, "", { note });
    assert.deepEqual(await readFile(target), bytes);
  } finally {
    studioSide.close();
    if (root) {
      process.seteuid!(0);
      process.setegid!(0);
    } else {
      await chmod(locked, 0o755);
    }
  }
  assert.deepEqual(await readdir(locked), ["big.bin"]);
  const why = `no partial copy can be made beside it (EACCES: permission denied, open '${path.join(locked, partName("big.bin"))}')`;
  assert.deepEqual(notes, [
    `${target} is written in place, so if this copy stops it starts over: ${why}`,
    `studio:${target} is written in place, so if this copy stops it starts over: ${why}`,
  ]);
});

test("a source that cannot be read, as one a device refuses, leaves the destination as it was, without a partial copy", async () => {
  const there = await folder();
  const here = await folder();
  await writeFile(path.join(there, "big.bin"), "new");
  await writeFile(path.join(here, "big.bin"), "old");
  const refused = "EACCES: permission denied, open '/elsewhere/big.bin'";
  const unreadable: Side = { ...localSide(), openRead: async () => ({ read: () => Promise.reject(new Error(refused)), close: async () => {} }) };
  await assert.rejects(copy(unreadable, path.join(there, "big.bin"), localSide(), here), { message: refused });
  assert.deepEqual(await readdir(here), ["big.bin"]);
  assert.equal(await readFile(path.join(here, "big.bin"), "utf8"), "old");
});

test("a partial file that is a link, or not this user's, is never written through: its file is written in place, as said", { skip: !posix }, async () => {
  const here = await folder();
  const home = await folder();
  const bytes = randomBytes(MiB);
  await writeFile(path.join(home, "big.bin"), bytes);
  await writeFile(path.join(here, "victim"), "precious");
  const part = path.join(here, partName("big.bin"));
  await symlink("victim", part);
  const device = studio(home, { continues: true });
  const from = await relinkingSide("studio", device.connect, device.relink);
  const notes: string[] = [];
  const parts = new Set<string>();
  try {
    await copy(from, "big.bin", localSide(), here, { note: (message) => notes.push(message), parts });
  } finally { from.close(); }
  assert.deepEqual(await readFile(path.join(here, "big.bin")), bytes);
  assert.equal(await readFile(path.join(here, "victim"), "utf8"), "precious");
  assert.equal((await lstat(part)).isSymbolicLink(), true);
  assert.deepEqual(notes, [`${path.join(here, "big.bin")} is written in place, so if this copy stops it starts over: ${part} is not a file of this user's`]);
  assert.deepEqual([...parts], []);
  // On a device, another user's in a shared folder (as root, nobody's), even one that holds the source's start.
  if (process.geteuid?.() !== 0) return;
  await writeFile(path.join(here, "shared.bin"), bytes);
  const theirs = path.join(home, partName("shared.bin"));
  await writeFile(theirs, bytes.subarray(0, 1000));
  await chown(theirs, 65534, 65534);
  const to = studio(home, { continues: true });
  const into = await relinkingSide("studio", to.connect, to.relink);
  notes.length = 0;
  try {
    await copy(localSide(), path.join(here, "shared.bin"), into, "", { note: (message) => notes.push(message) });
  } finally { into.close(); }
  assert.deepEqual(await readFile(path.join(home, "shared.bin")), bytes);
  assert.equal((await readFile(theirs)).length, 1000);
  assert.deepEqual(notes, [`studio:${path.join(home, "shared.bin")} is written in place, so if this copy stops it starts over: studio:${theirs} is not a file of this user's`]);
  const writes = to.calls.filter((call) => call.call === "writeFileAt").map(({ file, offset, part: partial }) => ({ file: path.basename(file), offset, partial }));
  assert.deepEqual(writes, [{ file: partName("shared.bin"), offset: 1000, partial: true }, { file: "shared.bin", offset: 0, partial: undefined }]);
});

test("without O_NOFOLLOW, a link is seen before and after it is opened; on Windows and WSL, a rename refused as busy is tried again", { skip: !posix }, async () => {
  const here = await folder();
  await writeFile(path.join(here, "victim"), "precious");
  await symlink("victim", path.join(here, "link"));
  const refused = () => new Error("not opened");
  await assert.rejects(openRegular(path.join(here, "link"), constants.O_RDWR, { refused, noFollow: 0 }), /not opened/);
  await assert.rejects(openRegular(here, constants.O_RDONLY, { refused, noFollow: 0 }), /not opened/);
  // A pipe is refused, not waited on until something writes to it.
  assert.equal(spawnSync("mkfifo", [path.join(here, "pipe")]).status, 0);
  await assert.rejects(openRegular(path.join(here, "pipe"), constants.O_RDONLY, { refused }), /not opened/);
  await (await openRegular(path.join(here, "victim"), constants.O_RDWR, { refused, noFollow: 0, own: true })).close();
  // A link put there after it was looked at, when nothing was there yet, is seen once it is open.
  let looks = 0;
  const late = ((file: string) => ++looks === 1
    ? Promise.reject(Object.assign(new Error(`ENOENT: no such file or directory, lstat '${file}'`), { code: "ENOENT" }))
    : lstat(file)) as typeof lstat;
  await assert.rejects(openRegular(path.join(here, "link"), constants.O_RDWR, { refused, noFollow: 0, look: late }), /not opened/);
  assert.equal(looks, 2);
  assert.equal(await readFile(path.join(here, "victim"), "utf8"), "precious");
  assert.equal(retriesRenames("win32", "10.0.22631"), true);
  assert.equal(retriesRenames("linux", "5.15.167.4-microsoft-standard-WSL2"), true);
  assert.equal(retriesRenames("linux", "6.8.0-49-generic"), false);
  assert.equal(retriesRenames("darwin", "24.1.0"), false);
  let tries = 0;
  const busy = async () => { if (++tries < 3) throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" }); };
  await replaceFile("from", "to", { windows: true, move: busy });
  assert.equal(tries, 3);
  tries = 0;
  await assert.rejects(replaceFile("from", "to", { windows: false, move: busy }), /EBUSY/);
  assert.equal(tries, 1, "elsewhere a refused rename is not tried again");
  tries = 0;
  const denied = async () => { tries++; throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }); };
  await assert.rejects(replaceFile("from", "to", { windows: true, move: denied }), /EPERM/);
  assert.equal(tries, 6, "and on Windows given up after about a second and a half");
});

test("a copy to several devices says what each got, or why not, then how many have it and the cns cp for the others", () => {
  const outcomes: DeviceCopy[] = [
    { device: "studio", state: "copied", target: "/home/me/www/My Site", files: 12, bytes: 3 * 1024 * 1024, skipped: 0 },
    { device: "pc", state: "copied", target: "C:\\Users\\me\\www\u202e\u001b[2J", files: 1, bytes: 5, skipped: 2 },
    { device: "phone", state: "refused", reason: "Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files" },
    { device: "nas", state: "unreachable", reason: "Cannot connect to nas: timed out" },
  ];
  assert.deepEqual(outcomes.map(deviceCopyLine), [
    "cns: studio: copied 12 files, 3.0 MiB, to /home/me/www/My Site",
    // The device chose the path: each character shows as itself.
    "cns: pc: copied 1 file, 5 B, to C:\\Users\\me\\www??[2J; 2 skipped",
    "cns: phone: refused: Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files",
    "cns: nas: unreachable: Cannot connect to nas: timed out. Run cns doctor nas to see why.",
  ]);
  // The cns cp for the others, quoted for this device's shell: PowerShell would take a bare comma for a list.
  const request = { source: { path: "./My Site" }, destination: { path: "~/www/" }, recursive: true, noTargetDirectory: true };
  assert.equal(copiesLine(outcomes, request, "bash"), "cns: copied to 2 of 4 devices; to try phone, nas again: cns cp -r -T ./My\\ Site phone,nas:~/www/");
  assert.equal(copiesLine(outcomes, request, "pwsh"), "cns: copied to 2 of 4 devices; to try phone, nas again: cns cp -r -T './My Site' 'phone,nas:~/www/'");
  assert.equal(copiesLine(outcomes.slice(0, 2), { ...request, recursive: false }), "cns: copied to 2 of 2 devices");
  assert.equal(copiesLine(outcomes.slice(2, 3), { source: { path: "a" }, destination: { path: "" }, recursive: false }, "bash"), "cns: copied to 0 of 1 device; to try phone again: cns cp a phone:");
  // A device whose cns lacks a call cp makes, one that refuses, and one whose link ended.
  assert.deepEqual(copyFailure("pi", new TypeError("'writeFileAt' is not a function.")), { device: "pi", state: "failed", reason: "pi runs a cns too old to copy files to. Run cns upgrade pi." });
  assert.deepEqual(copyFailure("phone", new Error("Permission denied: files not granted to laptop.")),
    { device: "phone", state: "refused", reason: "Permission denied: files not granted to laptop. To allow it, run on phone: cns peer grant laptop files" });
  assert.equal(copyFailure("nas", new AuthError("closed", "The other side closed the connection.")).state, "failed");
});

test("only a device that lists both hashFile and renameFile has a copy continued there", () => {
  assert.equal(continuesCopies({ features: [...FEATURES] }), true);
  assert.equal(continuesCopies({ features: ["hashFile"] }), false);
  assert.equal(continuesCopies({ features: ["renameFile"] }), false);
  assert.equal(continuesCopies({ features: [] }), false);
  assert.equal(continuesCopies({}), false);
});

test("a directory listing's name that is not one entry's is skipped, so nothing is written outside the copy", async () => {
  const here = await folder();
  const home = await folder();
  await mkdir(path.join(home, "tree"));
  await writeFile(path.join(home, "tree", "ok.txt"), "ok");
  await writeFile(path.join(home, "escape"), "outside");
  const device = studio(home, {
    readdir: (directory) => directory.endsWith("tree") ? [{ name: "../escape", kind: "file" }, { name: "..", kind: "directory" }, { name: "ok.txt", kind: "file" }] : undefined,
  });
  const from = await relinkingSide("studio", device.connect, device.relink);
  const skipped: string[] = [];
  try {
    assert.equal(await copy(from, "tree", localSide(), path.join(here, "copy"), { recursive: true, skipped: (entry, reason) => skipped.push(`${entry}: ${reason}`) }), 2);
  } finally { from.close(); }
  assert.deepEqual(await readdir(here), ["copy"]);
  assert.deepEqual(await readdir(path.join(here, "copy")), ["ok.txt"]);
  assert.deepEqual(skipped, [`studio:${path.join(home, "tree")}${path.sep}..: not the name of one entry`, `studio:${path.join(home, "tree")}${path.sep}../escape: not the name of one entry`]);
});

test("a listed name no file system holds, too long or not text, is skipped, shown cut, and nothing is written for it", async () => {
  const here = await folder();
  const home = await folder();
  await mkdir(path.join(home, "tree"));
  await writeFile(path.join(home, "tree", "ok.txt"), "ok");
  const huge = Array.from({ length: 20 }, (_, i) => `${i}${"A".repeat(2_000_000)}`);
  const device = studio(home, {
    readdir: async (directory) => directory.endsWith("tree") ? [...[...huge, 42, null].map((name) => ({ name, kind: "file" })), ...await readDirectory(directory)] : undefined,
  });
  const from = await relinkingSide("studio", device.connect, device.relink);
  const skipped: Array<[string, string]> = [];
  try {
    assert.equal(await copy(from, "tree", localSide(), path.join(here, "copy"), { recursive: true, skipped: (entry, reason) => skipped.push([entry, reason]) }), 22);
  } finally { from.close(); }
  assert.deepEqual(await readdir(path.join(here, "copy")), ["ok.txt"]);
  // No call went to studio for any of them: the name was never used as a path.
  assert.ok(device.calls.every((call) => call.file.length < 1000), "a call named an over-long name");
  assert.equal(skipped.length, 22);
  for (const [entry, reason] of skipped) {
    assert.equal(reason, `a name no file system holds (longer than ${MAX_NAME_LENGTH} characters, or not text)`);
    assert.ok(entry.length <= `studio:${path.join(home, "tree")}${path.sep}`.length + MAX_NAME_LENGTH + 3, `${entry.length} characters`);
  }
  assert.equal(skipped.filter(([entry]) => /A\.\.\.$/.test(entry)).length, 20);
  // Shown in the device's own syntax: studio runs where this test does, so with \ on Windows.
  assert.deepEqual(skipped.filter(([entry]) => entry.startsWith(`studio:${path.join(home, "tree")}${path.sep}`)).length, 22);
  assert.deepEqual(skipped.filter(([entry]) => /[\\/](42|null)$/.test(entry)).length, 2);
});

test("a name at the limit, in UTF-16 units, is copied between Linux and Windows; one unit more is skipped", async () => {
  const bytes = new TextEncoder().encode("hi");
  // 1024 units: ASCII, and 512 emoji of two units each; then each one unit longer.
  const fits = ["B".repeat(MAX_NAME_LENGTH), "😀".repeat(MAX_NAME_LENGTH / 2)];
  const over = ["B".repeat(MAX_NAME_LENGTH + 1), `${"😀".repeat(MAX_NAME_LENGTH / 2)}x`];
  for (const [fromPaths, toPaths, source, target] of [[path.posix, path.win32, "/srv/tree", "C:\\in"], [path.win32, path.posix, "C:\\tree", "/in"]] as const) {
    const held = new Map<string, Uint8Array>();
    for (const name of [...fits, ...over]) held.set(fromPaths.join(source, name), bytes);
    const written = new Map<string, Uint8Array>();
    const skipped: string[] = [];
    const entries: string[] = [];
    const count = await copy(heldSide(fromPaths, held, new Set([source])), source, heldSide(toPaths, written, new Set([target])), target,
      { recursive: true, noTargetDirectory: true, skipped: (entry, reason) => { entries.push(entry); skipped.push(reason); } });
    assert.equal(count, 2);
    assert.deepEqual(skipped, Array(2).fill(`a name no file system holds (longer than ${MAX_NAME_LENGTH} characters, or not text)`));
    // Each is shown cut, with the source device's own separator.
    const prefix = fromPaths === path.win32 ? "pc:" : "nas:";
    assert.deepEqual(entries.sort(), over.map((name) => `${prefix}${source}${fromPaths.sep}${shorten(name, MAX_NAME_LENGTH)}`).sort());
    assert.deepEqual([...written.keys()].sort(), fits.map((name) => toPaths.join(target, name)).sort());
  }
});

test("names of 255 bytes of UTF-8, of three-byte characters and of emoji, are copied whole from a device", async () => {
  const here = await folder();
  const home = await folder();
  // 85 three-byte characters, 255 bytes; 63 emoji, 252 bytes and 126 UTF-16 units.
  const names = ["€".repeat(85), "😀".repeat(63)];
  await mkdir(path.join(home, "tree"));
  for (const name of names) await writeFile(path.join(home, "tree", name), name);
  const device = studio(home);
  const from = await relinkingSide("studio", device.connect, device.relink);
  try {
    assert.equal(await copy(from, "tree", localSide(), path.join(here, "copy"), { recursive: true }), 0);
  } finally { from.close(); }
  assert.deepEqual((await readdir(path.join(here, "copy"))).sort(), [...names].sort());
  for (const name of names) assert.equal(await readFile(path.join(here, "copy", name), "utf8"), name);
});

test("a source whose own name is .. or a path here is refused into a folder; a root or a path ending in . still fills the folder", { skip: !posix }, async () => {
  const here = await folder();
  const home = await folder();
  // Names a Linux device may hold that Windows reads as a path, or as a file's stream.
  const traversal = "report\\..\\..\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\report.bat";
  for (const name of [traversal, "report:evil"]) await writeFile(path.join(home, name), "echo hi");
  await mkdir(path.join(home, "tree"));
  const device = studio(home);
  const from = await relinkingSide("studio", device.connect, device.relink);
  // This device with Windows' path rules, as on Windows.
  const windows: Side = { ...localSide(), paths: path.win32 };
  const word = (text: string) => pasteWord(text, "bash");
  // Where a copy into `here` would go, found before anything is copied.
  const stop = new Error("stop");
  const targetOf = async (value: string, to: Side, into = here) => {
    let target = "";
    await assert.rejects(copy(from, value, to, into, { recursive: true, into: (at) => { target = at; throw stop; } }), stop, value);
    return target;
  };
  try {
    for (const name of [traversal, "report:evil"]) {
      const source = path.join(home, name);
      await assert.rejects(copy(from, source, windows, here), {
        message: `${name} is not one file's name here; give the copy a name: cns cp ${word(`studio:${source}`)} ${word(path.win32.join(here, "NEWNAME"))}`,
      }, name);
    }
    // .. names no file: -T copies what it holds into the folder, or the copy is given a name.
    await assert.rejects(copy(from, `${home}/tree/..`, localSide(), here, { recursive: true }), {
      message: `studio:${home}/tree/.. ends in .., which is no file's name. To copy what it holds into ${here}: cns cp -r -T ${word(`studio:${home}/tree/..`)} ${word(here)}; or give the copy a name: cns cp -r ${word(`studio:${home}/tree/..`)} ${word(path.join(here, "NEWNAME"))}`,
    });
    assert.deepEqual(await readdir(here), []);
    // The one file cns cp --find report finds is copied as cns cp DEVICE:PATH DEST would be: refused here too, and nothing written.
    const found = chooseFile([{ device: "studio", state: "found", matches: [{ device: "studio", path: path.join(home, traversal), size: 7, mtimeMs: 0 }], cut: false }],
      { role: "cp", pattern: "report", terminal: false, again: () => "", shell: "bash" });
    assert.ok(found.match);
    await assert.rejects(copy(from, found.match.path, windows, here), { message: /^report\\\.\.\\\.\.\\AppData.+ is not one file's name here; give the copy a name: / });
    assert.deepEqual(await readdir(here), []);
    // A root, and a path ending in ., fill the folder itself, as cp -r src/. dst/ does, under either side's rules.
    for (const [rules, join] of [[localSide(), path.posix.join], [windows, path.win32.join]] as const) {
      assert.equal(await targetOf("/", rules), join(here, ""));
      assert.equal(await targetOf(`${home}/tree/.`, rules), join(here, "."));
      assert.equal(await targetOf(`${home}/tree`, rules), join(here, "tree"));
    }
    // Relative paths start at the home and are made whole first: each takes the name it ends in.
    const parent = path.basename(path.dirname(home));
    for (const [value, name] of [["tree/.", "tree"], ["tree/", "tree"], [".", path.basename(home)], ["..", parent], ["~", path.basename(home)]]) {
      assert.equal(await targetOf(value!, localSide()), path.join(here, name!), value);
    }
    // With a name of its own, or -T, such a file is copied.
    await copy(from, path.join(home, traversal), localSide(), path.join(here, "report.bat"));
    await copy(from, path.join(home, "report:evil"), localSide(), path.join(here, "evil.txt"), { noTargetDirectory: true });
    assert.deepEqual((await readdir(here)).sort(), ["evil.txt", "report.bat"]);
  } finally { from.close(); }
});

/**
 * A device whose files are held in memory under `paths`' rules, as a Linux or a Windows device:
 * `files` maps each file's path to its bytes and `folders` holds each folder's path. It touches
 * no disk, so names that this device could not hold can be sent from it and written to it.
 */
function heldSide(paths: typeof path.posix, files: Map<string, Uint8Array>, folders: Set<string>): Side {
  return {
    prefix: paths === path.win32 ? "pc:" : "nas:",
    paths,
    writeLimit: MiB,
    resolve: (value) => value,
    directoryIntent: (value) => (paths === path.win32 ? /[\\/]$/ : /\/$/).test(value),
    stat: async (target) => folders.has(target) ? { kind: "directory", mode: 0o755, size: 0, mtimeMs: 0 }
      : files.has(target) ? { kind: "file", mode: 0o644, size: files.get(target)!.byteLength, mtimeMs: 0 } : undefined,
    list: async (directory) => [...folders, ...files.keys()].filter((each) => each !== directory && paths.dirname(each) === directory)
      .map((each) => ({ name: paths.basename(each), kind: folders.has(each) ? "directory" : "file" })),
    mkdir: async (directory) => { folders.add(directory); },
    openRead: async (file) => ({ read: async (offset) => ({ data: files.get(file)!.subarray(offset), eof: true }), close: async () => {} }),
    openWrite: async (file) => {
      files.set(file, new Uint8Array(0));
      return { write: async (data) => { files.set(file, new Uint8Array([...files.get(file)!, ...data])); }, close: async () => {} };
    },
  };
}

/** Names a Linux or macOS device may hold that Windows cannot store as given: device names, a trailing dot or space, characters it forbids. */
const UNSTORABLE = ["nul", "aux.txt", "NUL.tar.gz", "com1", "lpt\u00b9.log", "CONIN$", "clock$", "dot.", "space ", "q?", "a|b", "<a>", "\"q\"", "star*", "tab\t"];
const UNSTORABLE_WHY = "a device name such as nul or aux.txt, a name ending in a dot or a space, or one holding a control character or < > \" | ? *";

test("a name a Windows destination cannot store as given is refused before anything is written, and skipped in a directory", async () => {
  const bytes = new TextEncoder().encode("hi");
  const nas = new Map<string, Uint8Array>();
  for (const name of [...UNSTORABLE, "ok.txt"]) nas.set(`/srv/tree/${name}`, bytes);
  const from = heldSide(path.posix, nas, new Set(["/srv", "/srv/tree"]));
  const written = new Map<string, Uint8Array>();
  const pc = heldSide(path.win32, written, new Set(["C:\\in"]));
  const word = (text: string) => pasteWord(text, process.platform === "win32" ? "pwsh" : "bash");
  for (const name of UNSTORABLE) {
    await assert.rejects(copy(from, `/srv/tree/${name}`, pc, "C:\\in"), {
      message: `${strictlyPrintable(name)} is a name Windows cannot store as given on pc (${UNSTORABLE_WHY}); give the copy a name: cns cp ${word(`nas:/srv/tree/${name}`)} ${word("pc:C:\\in\\NEWNAME")}`,
    }, name);
  }
  // A directory of that name is refused too, with -r in the command to run instead.
  await assert.rejects(copy(heldSide(path.posix, new Map(), new Set(["/srv", "/srv/nul"])), "/srv/nul", pc, "C:\\in", { recursive: true }),
    { message: /^nul is a name Windows cannot store as given on pc .+; give the copy a name: cns cp -r / });
  // This device on Windows, as when copying from a device to here: the same refusal, saying here.
  const here: Side = { ...localSide(), paths: path.win32 };
  await assert.rejects(copy(from, "/srv/tree/aux.txt", here, await folder()), { message: /^aux\.txt is a name Windows cannot store as given here / });
  assert.equal(written.size, 0);
  // In a directory each is skipped, as a name that is not one entry's is, and the rest is copied.
  const skipped: string[] = [];
  assert.equal(await copy(from, "/srv/tree", pc, "C:\\in", { recursive: true, skipped: (entry, reason) => skipped.push(`${entry}: ${reason}`) }), UNSTORABLE.length);
  assert.deepEqual([...written.keys()], ["C:\\in\\tree\\ok.txt"]);
  assert.deepEqual(skipped, [...UNSTORABLE].sort().map((name) => `nas:/srv/tree/${name}: a name Windows cannot store as given (${UNSTORABLE_WHY})`));
  // Entries that are no name at all, or a path, are skipped as before: not the name of one entry.
  const odd = heldSide(path.posix, new Map([["/srv/odd/ok.txt", bytes]]), new Set(["/srv", "/srv/odd"]));
  const listing: Side = { ...odd, list: async (directory) => directory === "/srv/odd"
    ? [{ name: "..", kind: "directory" }, { name: ".", kind: "directory" }, { name: "", kind: "file" }, { name: "../escape", kind: "file" }, { name: "ok.txt", kind: "file" }]
    : odd.list(directory) };
  const oddWritten = new Map<string, Uint8Array>();
  const oddFolders = new Set(["C:\\in"]);
  const oddSkipped: string[] = [];
  assert.equal(await copy(listing, "/srv/odd", heldSide(path.win32, oddWritten, oddFolders), "C:\\in", { recursive: true, skipped: (entry, reason) => oddSkipped.push(`${entry}: ${reason}`) }), 4);
  assert.deepEqual(oddSkipped, ["", "..", ".", "../escape"].sort().map((name) => `nas:/srv/odd/${name}: not the name of one entry`));
  assert.deepEqual([...oddWritten.keys()], ["C:\\in\\odd\\ok.txt"]);
  assert.deepEqual([...oddFolders].sort(), ["C:\\in", "C:\\in\\odd"]);
  // With a name of its own, such a file is copied.
  await copy(from, "/srv/tree/nul", pc, "C:\\in\\null.bin");
  assert.deepEqual(written.get("C:\\in\\null.bin"), bytes);
});

test("a name typed for the copy itself that a Windows destination cannot store as given is refused before anything is written", async () => {
  const bytes = new TextEncoder().encode("hi");
  const nas = new Map([["/srv/a.txt", bytes], ["/srv/site/index.html", bytes]]);
  const from = heldSide(path.posix, nas, new Set(["/srv", "/srv/site"]));
  const written = new Map<string, Uint8Array>();
  const folders = new Set(["C:\\in"]);
  const pc = heldSide(path.win32, written, folders);
  const word = (text: string) => pasteWord(text, process.platform === "win32" ? "pwsh" : "bash");
  for (const name of ["nul", "aux.txt", "x."]) {
    await assert.rejects(copy(from, "/srv/a.txt", pc, `C:\\in\\${name}`), {
      message: `${name} is a name Windows cannot store as given on pc (${UNSTORABLE_WHY}); give the copy another name: cns cp ${word("nas:/srv/a.txt")} ${word("pc:C:\\in\\NEWNAME")}`,
    }, name);
    await assert.rejects(copy(from, "/srv/a.txt", pc, `C:\\in\\${name}`, { noTargetDirectory: true }),
      { message: `${name} is a name Windows cannot store as given on pc (${UNSTORABLE_WHY}); give the copy another name: cns cp -T ${word("nas:/srv/a.txt")} ${word("pc:C:\\in\\NEWNAME")}` }, name);
    await assert.rejects(copy(from, "/srv/site", pc, `C:\\in\\${name}`, { recursive: true, noTargetDirectory: true }),
      { message: new RegExp(`^${name.replace(".", "\\.")} is a name Windows cannot store as given on pc .+; give the copy another name: cns cp -r -T `) }, name);
  }
  assert.equal(written.size, 0);
  assert.deepEqual([...folders], ["C:\\in"]);
  // Ordinary typed names are written as before, with and without -T.
  await copy(from, "/srv/a.txt", pc, "C:\\in\\console.log");
  await copy(from, "/srv/a.txt", pc, "C:\\in\\aux notes.txt", { noTargetDirectory: true });
  await copy(from, "/srv/site", pc, "C:\\in\\www", { recursive: true, noTargetDirectory: true });
  assert.deepEqual([...written.keys()].sort(), ["C:\\in\\aux notes.txt", "C:\\in\\console.log", "C:\\in\\www\\index.html"]);
  // On Linux or macOS every one of those names is written as typed.
  const linux = new Map<string, Uint8Array>();
  const to = heldSide(path.posix, linux, new Set(["/in", "/T"]));
  for (const name of ["nul", "aux.txt", "x."]) {
    await copy(from, "/srv/a.txt", to, `/in/${name}`);
    await copy(from, "/srv/a.txt", to, `/T/${name}`, { noTargetDirectory: true });
  }
  assert.deepEqual([...linux.keys()].sort(), ["/T/aux.txt", "/T/nul", "/T/x.", "/in/aux.txt", "/in/nul", "/in/x."]);
});

test("names Windows stores are copied to it, and every name to Linux or macOS and from Windows as before", async () => {
  const bytes = new TextEncoder().encode("hi");
  const ordinary = ["report.pdf", "console.log", "com10", "conin", "aux notes.txt", "nul-file", ".hidden", "ünïcode", "a.b.c"];
  const nas = new Map<string, Uint8Array>();
  for (const name of [...ordinary, ...UNSTORABLE]) nas.set(`/srv/tree/${name}`, bytes);
  const from = heldSide(path.posix, nas, new Set(["/srv", "/srv/tree"]));
  // To Windows: the ordinary names, each on its own and in a directory.
  const pc = new Map<string, Uint8Array>();
  const to = heldSide(path.win32, pc, new Set(["C:\\in", "C:\\one"]));
  for (const name of ordinary) await copy(from, `/srv/tree/${name}`, to, "C:\\one");
  assert.deepEqual([...pc.keys()].sort(), ordinary.map((name) => `C:\\one\\${name}`).sort());
  assert.equal(await copy(from, "/srv/tree", to, "C:\\in", { recursive: true }), UNSTORABLE.length);
  assert.deepEqual([...pc.keys()].filter((each) => each.startsWith("C:\\in\\")).sort(), ordinary.map((name) => `C:\\in\\tree\\${name}`).sort());
  // To Linux or macOS: every name, as before.
  const linux = new Map<string, Uint8Array>();
  assert.equal(await copy(from, "/srv/tree", heldSide(path.posix, linux, new Set(["/in"])), "/in", { recursive: true }), 0);
  assert.equal(linux.size, ordinary.length + UNSTORABLE.length);
  // From Windows to Linux: the rule is the destination's, so a name is not refused for being one Windows could not store.
  const fromPc = heldSide(path.win32, new Map([["C:\\tree\\dot.", bytes], ["C:\\tree\\nul", bytes]]), new Set(["C:\\tree"]));
  const fromWindows = new Map<string, Uint8Array>();
  const into = heldSide(path.posix, fromWindows, new Set(["/in", "/one"]));
  assert.equal(await copy(fromPc, "C:\\tree", into, "/in", { recursive: true }), 0);
  await copy(fromPc, "C:\\tree\\nul", into, "/one");
  assert.deepEqual([...fromWindows.keys()].sort(), ["/in/tree/dot.", "/in/tree/nul", "/one/nul"]);
});

test("on Windows: what Windows does with such names, and cns cp refusing them", {
  skip: process.platform !== "win32" && "Windows only: it shows what Windows does with device names and names ending in a dot or a space",
  timeout: 60_000,
}, async () => {
  // What Windows does with each name, printed only: no call here may fail the test. Of device names
  // only nul is written, alone and as "nul .txt": aux, con, prn, com and lpt may wait on a device.
  const probed = ["nul", "nul .txt", "dot.", "space "];
  const tried = <T>(what: string, run: () => T): T | undefined => {
    try { return run(); } catch (error) {
      const failure = error as NodeJS.ErrnoException | undefined;
      console.log(`[windows-names] ${what} failed: ${failure?.code ?? "?"} ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  const probe = tried("making a temporary folder", () => mkdtempSync(path.join(os.tmpdir(), "cns-windows-names-")));
  if (probe !== undefined) {
    for (const name of probed) {
      if (tried(`writing ${JSON.stringify(name)}`, () => { writeFileSync(path.join(probe, name), "bytes"); return true; })) console.log(`[windows-names] wrote ${JSON.stringify(name)}`);
    }
    const held = tried("reading the folder", () => readdirSync(probe)) ?? [];
    for (const entry of held) {
      const found = tried(`stat of ${JSON.stringify(entry)}`, () => statSync(path.join(probe, entry)));
      console.log(`[windows-names] the folder holds ${JSON.stringify(entry)}${found ? ` (${found.size} bytes)` : ""}`);
    }
    console.log(`[windows-names] the folder holds ${held.length} entries after writing ${probed.length} names`);
    tried(`removing ${probe}`, () => rmSync(probe, { recursive: true, force: true }));
  }
  // cns cp from a Linux device to this device refuses each, on its own and in a directory, and writes nothing for it.
  const names = ["nul", "aux.txt", "dot.", "space "];
  const bytes = new TextEncoder().encode("bytes");
  const from = heldSide(path.posix, new Map(names.map((name) => [`/srv/tree/${name}`, bytes])), new Set(["/srv", "/srv/tree"]));
  const here = await folder();
  for (const name of names) await assert.rejects(copy(from, `/srv/tree/${name}`, localSide(), here), { message: /is a name Windows cannot store as given here/ }, name);
  assert.deepEqual(await readdir(here), []);
  assert.equal(await copy(from, "/srv/tree", localSide(), here, { recursive: true }), names.length);
  assert.deepEqual(await readdir(here), ["tree"]);
  assert.deepEqual(await readdir(path.join(here, "tree")), []);
});

test("with noTargetDirectory (cns cp -T) a directory fills one of another name, never nesting, and a file never replaces a directory", { skip: !posix }, async () => {
  const here = await folder();
  const side = localSide();
  await mkdir(path.join(here, "site", "sub"), { recursive: true });
  await writeFile(path.join(here, "site", "a"), "a");
  await writeFile(path.join(here, "site", "sub", "b"), "b");
  await mkdir(path.join(here, "www"));
  await writeFile(path.join(here, "www", "old"), "old");
  const T = { recursive: true, noTargetDirectory: true };
  // Twice, as a copy run again: the second fills the same directory.
  for (let run = 0; run < 2; run++) assert.equal(await copy(side, path.join(here, "site"), side, path.join(here, "www"), T), 0);
  assert.deepEqual((await readdir(path.join(here, "www"))).sort(), ["a", "old", "sub"]);
  assert.equal(await readFile(path.join(here, "www", "sub", "b"), "utf8"), "b");
  // A trailing / asks for a directory to copy into, which -T does not do either.
  assert.equal(await copy(side, path.join(here, "site"), side, `${path.join(here, "www")}/`, T), 0);
  assert.deepEqual((await readdir(path.join(here, "www"))).sort(), ["a", "old", "sub"]);
  await assert.rejects(copy(side, path.join(here, "site", "a"), side, path.join(here, "www", "sub"), T),
    { message: `Cannot copy a file over the directory ${path.join(here, "www", "sub")}; move it away or name another destination.` });
  await assert.rejects(copy(side, path.join(here, "site"), side, path.join(here, "www", "a"), T), { message: `${path.join(here, "www", "a")} exists and is not a directory.` });
  // Without it, the same copy goes under www by its own name.
  await copy(side, path.join(here, "site"), side, path.join(here, "www"), { recursive: true });
  assert.deepEqual((await readdir(path.join(here, "www"))).sort(), ["a", "old", "site", "sub"]);
});

test("a copy that skips links names each one, in a directory, as its source and as a destination file, and follows none", { skip: !posix }, async () => {
  const here = await folder();
  const side = localSide();
  await mkdir(path.join(here, "site"));
  await writeFile(path.join(here, "site", "a"), "a");
  await writeFile(path.join(here, "outside"), "outside");
  await symlink(path.join(here, "outside"), path.join(here, "site", "link"));
  const skipped: string[] = [];
  const skipping = { recursive: true, links: "skip" as const, skipped: (entry: string, reason: string) => { skipped.push(`${entry}: ${reason}`); } };
  assert.equal(await copy(side, path.join(here, "site"), side, path.join(here, "copy"), skipping), 1);
  assert.deepEqual(await readdir(path.join(here, "copy")), ["a"]);
  assert.equal(await copy(side, path.join(here, "site", "link"), side, path.join(here, "copy", "b"), skipping), 1);
  await symlink(path.join(here, "outside"), path.join(here, "copy", "c"));
  assert.equal(await copy(side, path.join(here, "site", "a"), side, path.join(here, "copy", "c"), skipping), 1);
  assert.equal(await readFile(path.join(here, "outside"), "utf8"), "outside");
  assert.deepEqual((await readdir(path.join(here, "copy"))).sort(), ["a", "c"]);
  assert.deepEqual(skipped, [
    `${path.join(here, "site", "link")}: a link, which this copy does not follow`,
    `${path.join(here, "site", "link")}: a link, which this copy does not follow`,
    `${path.join(here, "site", "a")}: ${path.join(here, "copy", "c")} is a link, which this copy does not write through`,
  ]);
  // By default, as cns cp copies, a link to a file is copied as the file.
  assert.equal(await copy(side, path.join(here, "site"), side, path.join(here, "followed"), { recursive: true }), 0);
  assert.equal(await readFile(path.join(here, "followed", "link"), "utf8"), "outside");
});

test("a copy that skips links writes through no directory at the destination that is one, its own or one it merges into", { skip: !posix }, async () => {
  const here = await folder();
  const side = localSide();
  const site = path.join(here, "site");
  await mkdir(path.join(site, "docs"), { recursive: true });
  await writeFile(path.join(site, "a"), "a");
  await writeFile(path.join(site, "docs", "d"), "d");
  const elsewhere = path.join(here, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(path.join(here, "www"));
  await symlink(elsewhere, path.join(here, "www", "docs"));
  await symlink(elsewhere, path.join(here, "linked"));
  const skipped: string[] = [];
  const skipping = { recursive: true, noTargetDirectory: true, links: "skip" as const, skipped: (entry: string, reason: string) => { skipped.push(`${entry}: ${reason}`); } };
  assert.equal(await copy(side, site, side, path.join(here, "www"), skipping), 1);
  assert.equal(await copy(side, site, side, path.join(here, "linked"), skipping), 1);
  assert.deepEqual(await readdir(elsewhere), []);
  assert.deepEqual((await readdir(path.join(here, "www"))).sort(), ["a", "docs"]);
  assert.deepEqual(skipped, [
    `${path.join(site, "docs")}: ${path.join(here, "www", "docs")} is a link, which this copy does not write through`,
    `${site}: ${path.join(here, "linked")} is a link, which this copy does not write through`,
  ]);
  // By default, as cns cp copies, a merge goes through it.
  assert.equal(await copy(side, site, side, path.join(here, "www"), { recursive: true, noTargetDirectory: true }), 0);
  assert.deepEqual(await readdir(elsewhere), ["d"]);
});
