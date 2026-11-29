import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AuditEntry } from "./audit.js";
import {
  autoFile, autoJson, AutoUpgrader, describeAuto, findMise, HERE, localDevice, nextAttempt, readAuto, RESTART_MS, setAuto, slotOn, THIS_DEVICE, updateAuto, usualMisePlaces,
  type AutoParts, type AutoSettings, type FoundMise, type MiseSearch,
} from "./auto-upgrade.js";
import { autoSummary, commandLine, MISE_TOOL, type Device } from "./commands/upgrade.js";
import { formatAudit } from "./commands/audit-cli.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const installs = "/home/a/.local/share/mise/installs/github-thehumanworks-capnshell";
const old = `${installs}/2.19.0/cns`;
const fresh = `${installs}/2.20.0/cns`;
const state = "/home/a/cns-state/daemon.json";
const mise: FoundMise = { path: "/home/a/.local/bin/mise", via: "usual place" };
/** Local times, as the window is local. */
const local = (year: number, month: number, day: number, hour = 0, minute = 0) => new Date(year, month - 1, day, hour, minute).getTime();

/** A private configuration directory of its own, as CNS_CONFIG_DIR, for the test. */
async function configured(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-auto-upgrade-")));
  const saved = process.env.CNS_CONFIG_DIR;
  process.env.CNS_CONFIG_DIR = dir;
  t.after(async () => {
    if (saved === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = saved;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

type Answer = { code: number; stdout?: string; stderr?: string };

/**
 * This device as the daily check reaches it, with a stand-in for mise: a daemon on cns 2.19.0
 * that mise installed from MISE_TOOL, with no named sessions, unless told otherwise.
 */
function fakeDevice({ sessions = [] as string[], keepsSessions = false, answers = {} as Record<string, Answer> } = {}) {
  const commands: string[] = [];
  const asked = { type: "mise.toml", path: "/home/a/.config/mise/config.toml" };
  const listing = { [MISE_TOOL]: [{ version: "2.19.0", install_path: `${installs}/2.19.0`, source: asked }] };
  const status = (version: string) => ({ code: 0, stdout: JSON.stringify({ version, daemon: { version: "2.19.0", executable: old, sessions, keepsSessions }, service: null }) });
  const answer = (command: string): Answer => {
    for (const [part, result] of Object.entries(answers)) if (command.includes(part)) return result;
    if (command.startsWith(`'${old}' status --json`)) return status("2.19.0");
    if (command.startsWith("mise --version")) return { code: 0, stdout: "2026.11.14 linux-x64 (2026-11-24)" };
    if (command.startsWith("mise ls --installed --json")) return { code: 0, stdout: JSON.stringify(listing) };
    if (command.startsWith(`mise tool '${MISE_TOOL}' --json`)) return { code: 0, stdout: JSON.stringify({ backend: MISE_TOOL }) };
    if (command.startsWith("mise use -g")) return { code: 0, stderr: "mise github:thehumanworks/capnshell@2.20.0 ✓ installed" };
    if (command.startsWith("mise which cns --tool")) return { code: 0, stdout: `${fresh}\n` };
    if (command.startsWith(`'${fresh}' status --json`)) return status("2.20.0");
    if (command.startsWith(`'${fresh}' daemon restart`) || command.startsWith(`'${fresh}' up --install`)) return { code: 0, stdout: "Restarting the daemon in a moment." };
    return { code: 127, stderr: "bash: command not found" };
  };
  const opened: Array<{ mise: FoundMise; state: string }> = [];
  const device = (found: FoundMise, at: string): Device => {
    opened.push({ mise: found, state: at });
    return {
      platform: "linux", shell: "Bash", version: "2.19.0", cns: [old], daemonArgs: ["--state", at],
      run: async (command) => { commands.push(command); return { stdout: "", stderr: "", ...answer(command) }; },
      close() {},
    };
  };
  return { commands, device, opened };
}

/** A daemon's daily check with a clock, a release feed (with `feed`, the one CNS_RELEASES names) and mise of the test's own. */
function upgrader({ at, feed, release = "2.20.0", ...parts }: Partial<AutoParts> & { at?: number; feed?: true; release?: string } = {}) {
  const said: string[] = [];
  const audited: AuditEntry[] = [];
  const timers: number[] = [];
  let now = at ?? local(2026, 11, 30, 12);
  let asked = 0;
  const checker = new AutoUpgrader({ state, say: (line) => said.push(line), audit: (entry) => audited.push(entry) }, {
    now: () => now, random: () => 0.5, version: "2.19.0", executable: old, pid: 4242, platform: "linux",
    ...feed ? {} : { latest: async () => { asked++; return release; } },
    findMise: async () => mise,
    setTimer: (_run, ms) => { timers.push(ms); return ms; }, clearTimer: () => {},
    ...parts,
  });
  return { checker, said, audited, timers, asked: () => asked, set: (time: number) => { now = time; } };
}

/** The setting as it would be once turned on at `on`, with a seed of the test's. */
function enabled(on: number, more: Partial<AutoSettings> = {}): AutoSettings {
  return { enabled: true, changedAt: on, seed: "0123456789abcdef0123456789abcdef", ...more };
}

/** The first time the check is due at `on`'s setting, looking minute by minute from `from`. */
function firstDue(settings: AutoSettings, from: number, within = 3 * DAY): number | undefined {
  for (let time = from; time < from + within; time += MINUTE) {
    const next = nextAttempt(settings, time);
    if (next !== undefined && next <= time) return time;
  }
  return undefined;
}

test("auto-upgrade is off by default: nothing is saved, nothing is due, and a check asks nothing", async (t) => {
  await configured(t);
  assert.equal(readAuto(), undefined);
  assert.equal(nextAttempt(undefined, Date.now()), undefined);
  assert.deepEqual(autoJson(), { enabled: false, changedAt: null, next: null, last: null, lastUpgrade: null, upgrading: null });
  const { checker, asked, audited } = upgrader();
  await checker.check();
  assert.equal(asked(), 0);
  assert.deepEqual(audited, []);
  assert.match(describeAuto(undefined, { running: true, upgradesItself: true }, { hostname: "studio" })[0]!, /^Auto-upgrade is off for this device \(studio\)\. cns upgrade --auto on turns it on/);
  // Turning off what was never on saves nothing.
  assert.deepEqual(setAuto(false), { settings: undefined, changed: false });
  assert.equal(readAuto(), undefined);
  assert.equal(autoSummary(autoJson()), "Auto-upgrade: off.");
});

test("cns upgrade --auto on and off are kept in a private file, with the seed that picks each day's minute", async (t) => {
  await configured(t);
  const on = setAuto(true, 1000);
  assert.equal(on.changed, true);
  assert.equal(on.settings?.enabled, true);
  assert.match(on.settings!.seed, /^[0-9a-f]{32}$/);
  if (process.platform !== "win32") assert.equal((await stat(autoFile())).mode & 0o777, 0o600);
  assert.equal(setAuto(true, 2000).changed, false, "already on");
  const off = setAuto(false, 3000);
  assert.deepEqual(off.settings, { enabled: false, changedAt: 3000, seed: on.settings!.seed });
  // What a check kept stays across the switch.
  updateAuto((current) => current && { ...current, last: { at: 2500, outcome: "current", from: "2.19.0", to: "2.19.0" } });
  assert.equal(setAuto(true, 4000).settings?.last?.outcome, "current");
  if (process.platform !== "win32") {
    await chmod(autoFile(), 0o644);
    assert.throws(() => readAuto(), /must be a private file owned by your user: .*auto-upgrade\. To make it private, run: chmod 600 /);
    await chmod(autoFile(), 0o600);
  }
  await writeFile(autoFile(), "{ not json", { mode: 0o600 });
  assert.throws(() => readAuto(), /cns cannot read .*auto-upgrade .*To start over, delete it and run cns upgrade --auto on, or off\./);
});

test("each day's check comes at a minute in the quiet window, another one each day and on each device", () => {
  const seed = "0123456789abcdef0123456789abcdef";
  const minutes = new Set<number>();
  for (let day = 1; day <= 30; day++) {
    const slot = slotOn(new Date(2026, 10, day), seed);
    const at = new Date(slot);
    assert.equal(at.getDate(), day);
    assert.ok(at.getHours() >= 3 && at.getHours() < 5, at.toString());
    minutes.add(at.getHours() * 60 + at.getMinutes());
  }
  assert.ok(minutes.size > 15, `${minutes.size} distinct minutes in 30 days`);
  const others = Array.from({ length: 20 }, (_, index) => slotOn(new Date(2026, 10, 30), index.toString(16).padStart(32, "0")));
  assert.ok(new Set(others).size > 10, "devices spread out");
});

test("the check is due once a day: at the day's minute in the window, or for a device asleep then, at its next hourly check once a day has passed", () => {
  const on = local(2026, 11, 29, 14);
  const settings = enabled(on);
  // Turned on in the afternoon: the first check is that night's minute, and not a minute before.
  const night = slotOn(new Date(2026, 10, 30), settings.seed);
  assert.equal(nextAttempt(settings, on), night);
  assert.equal(firstDue(settings, on), night);
  // Once it has checked, the next is the next night's, not 24 hours after.
  const checked = enabled(on, { last: { at: night, outcome: "current", from: "2.19.0", to: "2.19.0" } });
  const next = slotOn(new Date(2026, 11, 1), settings.seed);
  assert.equal(firstDue(checked, night + MINUTE), next);
  // Asleep through the window: due once 24 hours have passed since the last check, outside the window.
  const asleep = local(2026, 12, 1, 8);
  assert.equal(nextAttempt(checked, asleep), asleep, "a day and more since the last check: due now");
  const afternoon = enabled(on, { last: { at: local(2026, 11, 30, 10), outcome: "current", from: "2.19.0" } });
  assert.equal(nextAttempt(afternoon, local(2026, 12, 1, 9)), local(2026, 12, 1, 10), "the night's window is over: a day after the last check");
  assert.equal(nextAttempt(afternoon, local(2026, 12, 1, 6)), local(2026, 12, 1, 10), "23 hours after: not yet");
  // A day overdue but awake in the window: the day's minute, not at once.
  const overdue = enabled(on, { last: { at: local(2026, 11, 29, 10), outcome: "failed", from: "2.19.0" } });
  const inside = local(2026, 12, 1, 3, 0);
  const minute = slotOn(new Date(2026, 11, 1), settings.seed);
  assert.equal(nextAttempt(overdue, inside), minute);
  // Turned on inside the window, after its minute: that night is passed by, unless a day passes first.
  const late = enabled(minute + MINUTE);
  assert.ok(nextAttempt(late, minute + MINUTE)! > local(2026, 12, 1, 5));
  // Off: never due.
  assert.equal(nextAttempt({ ...settings, enabled: false }, night), undefined);
});

test("the daemon looks at the clock a few minutes after it starts, then at the next check or within the hour, and checks once", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  const { checker, timers, asked, set, audited } = upgrader({ at: on, release: "2.19.0" });
  checker.start();
  assert.deepEqual(timers, [MINUTE + 0.5 * 9 * MINUTE]);
  // Not due in the afternoon.
  await checker.check();
  assert.equal(asked(), 0);
  // Due at the night's minute: two looks at once make one check.
  set(night);
  await Promise.all([checker.check(), checker.check()]);
  assert.equal(asked(), 1);
  assert.equal(readAuto()?.last?.outcome, "current");
  set(night + 5 * MINUTE);
  await checker.check();
  assert.equal(asked(), 1, "once a day");
  assert.deepEqual(audited.map((entry) => [entry.peer, entry.action, entry.outcome, entry.target]), [[THIS_DEVICE, "upgrade", "current", "cns 2.19.0"]]);
  checker.stop();
});

test("a newer release is installed with mise as cns upgrade does it, and the daemon restarts through the restart worker; the daemon that comes up says it upgraded", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  const here = fakeDevice();
  const { checker, audited, said } = upgrader({ at: night, device: here.device });
  await checker.check();
  // The steps cns upgrade takes on a paired device, with the daemon's own cns and its state file.
  const quoted = `'--state' '${state}'`;
  assert.deepEqual(here.commands, [
    `'${old}' status --json ${quoted}`,
    "mise --version",
    "mise ls --installed --json",
    `mise tool '${MISE_TOOL}' --json`,
    `mise use -g '${MISE_TOOL}@2.20.0'`,
    `mise which cns --tool '${MISE_TOOL}@2.20.0'`,
    `'${fresh}' status --json ${quoted}`,
    `'${fresh}' daemon restart ${quoted}`,
  ]);
  assert.deepEqual(here.opened, [{ mise, state }]);
  const pending = readAuto()?.pending;
  assert.deepEqual({ ...pending, id: undefined }, { id: undefined, at: night, pid: 4242, from: "2.19.0", to: "2.20.0", path: fresh });
  assert.equal(readAuto()?.last, undefined, "the new daemon says how it went");
  assert.deepEqual(audited, [{ start: new Date(night).toISOString(), phase: "start", id: pending!.id, peer: THIS_DEVICE, fingerprint: null, action: "upgrade", target: "cns 2.19.0 to 2.20.0" }]);
  assert.ok(said.some((line) => line.includes("restarting the daemon on it through the restart worker")));
  // While the restart runs, nothing else starts.
  await checker.check();
  assert.equal(here.commands.length, 8);

  // The daemon on cns 2.20.0 comes up.
  const back = upgrader({ at: night + MINUTE, version: "2.20.0", executable: fresh });
  back.checker.start();
  const settings = readAuto()!;
  assert.equal(settings.pending, undefined);
  assert.deepEqual(settings.last, { at: night, outcome: "upgraded", from: "2.19.0", to: "2.20.0" });
  assert.deepEqual(settings.lastUpgrade, { at: night + MINUTE, from: "2.19.0", to: "2.20.0" });
  assert.deepEqual(back.audited, [{
    start: new Date(night).toISOString(), end: new Date(night + MINUTE).toISOString(), id: pending!.id, peer: THIS_DEVICE, fingerprint: null, action: "upgrade", target: "cns 2.19.0 to 2.20.0", outcome: "upgraded",
  }]);
  assert.equal(formatAudit([back.audited[0]!]).split("\n")[1], `${new Date(night).toISOString().slice(0, 19).replace("T", " ")}  this device  upgrade  upgraded  cns 2.19.0 to 2.20.0`);
  const lines = describeAuto(settings, { running: true, upgradesItself: true, executable: fresh, version: "2.20.0" }, { now: night + HOUR, hostname: "studio" });
  assert.match(lines.join("\n"), /^Last check: {3}\d{4}-\d\d-\d\d 0[34]:\d\d, upgraded from cns 2\.19\.0 to 2\.20\.0\.$/m);
  assert.match(lines.join("\n"), /^Last upgrade: \d{4}-\d\d-\d\d 0[34]:\d\d, from cns 2\.19\.0 to 2\.20\.0\.$/m);
  assert.equal(autoSummary(autoJson(night + HOUR)), `Auto-upgrade: on, last upgraded itself on ${new Date(night + MINUTE).toISOString().slice(0, 10)}, to 2.20.0.`);
  back.checker.stop();
});

test("a restart that brings back the old cns, or none at all, is recorded as failed with what to run", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  updateAuto(() => enabled(on, { pending: { id: "0123456789abcdef", at: night, pid: 4242, from: "2.19.0", to: "2.20.0", path: fresh } }));
  const same = upgrader({ at: night + MINUTE });
  same.checker.start();
  assert.equal(readAuto()?.last?.outcome, "failed");
  assert.equal(readAuto()?.last?.reason, `mise installed cns 2.20.0 (${fresh}), but the daemon came back on cns 2.19.0`);
  assert.equal(readAuto()?.last?.next, `Run ${fresh} status, which says how to restart the daemon on it.`);
  assert.equal(same.audited[0]?.error, `mise installed cns 2.20.0 (${fresh}), but the daemon came back on cns 2.19.0`);
  same.checker.stop();
  // The daemon that handed off the restart is still the one that runs, ten minutes on.
  updateAuto((current) => current && { ...current, last: undefined, pending: { id: "0123456789abcdef", at: night, pid: 4242, from: "2.19.0", to: "2.20.0", path: fresh } });
  const stuck = upgrader({ at: night + RESTART_MS - MINUTE });
  await stuck.checker.check();
  assert.ok(readAuto()?.pending, "still within its time");
  stuck.set(night + RESTART_MS);
  await stuck.checker.check();
  assert.equal(readAuto()?.pending, undefined);
  assert.match(readAuto()!.last!.next!, /restart\.log says what happened\. Run .*2\.20\.0\/cns daemon restart to restart it on the new cns\.$/);
  assert.equal(stuck.asked(), 0, "and no new check that day");
});

test("already current: the release is asked for and nothing else runs", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const here = fakeDevice();
  const { checker, set, audited } = upgrader({ at: on, release: "2.19.0", device: here.device });
  set(firstDue(enabled(on), on)!);
  await checker.check();
  assert.deepEqual(here.commands, []);
  assert.deepEqual(readAuto()?.last && { ...readAuto()!.last, at: 0 }, { at: 0, outcome: "current", from: "2.19.0", to: "2.19.0" });
  assert.equal(audited[0]?.outcome, "current");
  assert.match(describeAuto(readAuto(), { running: true, upgradesItself: true }).join("\n"), /, already current: cns 2\.19\.0 is the latest release\.$/m);
});

test("named sessions that a restart would end leave the daemon as it is, and it tries again the next day; ones that outlive it do not", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  const busy = fakeDevice({ sessions: ["build", "agent-1"] });
  const { checker, audited } = upgrader({ at: night, device: busy.device });
  await checker.check();
  assert.equal(busy.commands.length, 4, "only reads");
  assert.ok(busy.commands.every((command) => !/mise use|restart/.test(command)));
  const last = readAuto()!.last!;
  assert.equal(last.outcome, "skipped");
  assert.equal(last.reason, "restarting the daemon would end its named sessions build, agent-1");
  assert.equal(last.next, HERE.sessions(true));
  assert.equal(audited[0]?.outcome, "skipped");
  assert.equal(audited[0]?.reason, "restarting the daemon would end its named sessions build, agent-1");
  assert.match(formatAudit(audited).split("\n")[1]!, /this device {2}upgrade {2}skipped {2}cns 2\.19\.0 to 2\.20\.0: restarting the daemon would end its named sessions build, agent-1$/);
  // The next check is the next night's.
  const tomorrow = slotOn(new Date(2026, 11, 1), enabled(on).seed);
  assert.equal(nextAttempt(readAuto(), night + MINUTE), tomorrow);
  assert.match(describeAuto(readAuto(), { running: true, upgradesItself: true }).join("\n"), /, skipped: restarting the daemon would end its named sessions build, agent-1\. It tries again the next day\./);
  // Sessions that outlive the restart go on running through it.
  await rm(autoFile());
  updateAuto(() => enabled(on));
  const kept = fakeDevice({ sessions: ["build"], keepsSessions: true });
  await upgrader({ at: night, device: kept.device }).checker.check();
  assert.match(kept.commands.at(-1)!, /daemon restart/);
  assert.equal(readAuto()?.pending?.to, "2.20.0");
});

test("a failed mise step is recorded with what to run here, and nothing restarts", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  const offline = fakeDevice({ answers: { "mise use -g": { code: 1, stderr: "mise ERROR failed to download\nmise ERROR HTTP status client error (404 Not Found)." } } });
  const { checker, audited } = upgrader({ at: night, device: offline.device });
  await checker.check();
  assert.equal(offline.commands.length, 5);
  const last = readAuto()!.last!;
  assert.equal(last.outcome, "failed");
  assert.equal(last.reason, `mise use -g ${MISE_TOOL}@2.20.0 failed (mise ERROR HTTP status client error (404 Not Found))`);
  assert.equal(last.next, `Here, run mise use -g ${MISE_TOOL}@2.20.0, then restart the daemon (cns status says how).`);
  assert.equal(readAuto()?.pending, undefined);
  assert.equal(audited[0]?.error, last.reason);
  // The restart refused: the same.
  await rm(autoFile());
  updateAuto(() => enabled(on));
  const refused = fakeDevice({ answers: { "daemon restart": { code: 1, stderr: "A service manager cns did not install runs this daemon, so cns cannot start it again." } } });
  const second = upgrader({ at: night, device: refused.device });
  await second.checker.check();
  assert.equal(readAuto()?.last?.outcome, "failed");
  assert.match(readAuto()!.last!.reason!, /^cns daemon restart failed \(A service manager cns did not install runs this daemon/);
  assert.equal(readAuto()?.pending, undefined);
  assert.deepEqual(second.audited.map((entry) => entry.phase ?? entry.outcome), ["start", "failed"]);
  assert.equal(second.audited[0]?.id, second.audited[1]?.id);
  // The release feed that does not answer.
  await rm(autoFile());
  updateAuto(() => enabled(on));
  const away = upgrader({ at: night, latest: async () => { throw new Error("cannot ask GitHub: Unable to connect"); } });
  await away.checker.check();
  assert.equal(readAuto()?.last?.reason, "cannot learn the latest cns release (cannot ask GitHub: Unable to connect)");
  assert.match(readAuto()!.last!.next!, /api\.github\.com/);
});

test("a cns that Nix manages is left alone, without asking for mise, and status says so", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  let looked = false;
  const nix = "/nix/store/abc-capnweb-shell-2.19.0/bin/cns";
  const { checker, audited } = upgrader({ at: night, executable: nix, findMise: async () => { looked = true; return mise; } });
  await checker.check();
  assert.equal(looked, false);
  const last = readAuto()!.last!;
  assert.equal(last.outcome, "left alone");
  assert.equal(last.reason, "Nix manages cns here");
  assert.match(last.next!, /^In its flake directory, run nix flake update capnshell/);
  assert.equal(audited[0]?.outcome, "left alone");
  const lines = describeAuto(readAuto(), { running: true, upgradesItself: true, executable: nix }, { hostname: "nixbox", platform: "linux" });
  assert.match(lines[1]!, /^Nix manages cns here, so each check leaves it alone\. In its flake directory, run nix flake update capnshell .*sudo nixos-rebuild switch --flake \./);
  assert.match(autoSummary(autoJson())!, /^Auto-upgrade: on, has not upgraded itself yet; its last check, on \d{4}-\d\d-\d\d, was left alone\.$/);
});

test("mise found nowhere is recorded with what to run, never thrown", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  const { checker, audited } = upgrader({ at: night, findMise: async () => undefined });
  await checker.check();
  const last = readAuto()!.last!;
  assert.equal(last.outcome, "failed");
  assert.match(last.reason!, /^mise not found: none is on the daemon's PATH or a login shell's/);
  assert.match(last.next!, /run cns up --install in a shell where mise runs, .*mise use -g github:thehumanworks\/capnshell@2\.20\.0, then cns daemon restart\. .*cns upgrade --auto off\.$/);
  assert.equal(audited[0]?.outcome, "failed");
  // A search that throws counts as none found.
  await rm(autoFile());
  updateAuto(() => enabled(on));
  await upgrader({ at: night, findMise: async () => { throw new Error("EACCES"); } }).checker.check();
  assert.match(readAuto()!.last!.reason!, /^mise not found/);
});

test("mise is found on the daemon's PATH, else as a login shell finds it, else where its installers put it", async () => {
  const search = (over: Partial<MiseSearch>): MiseSearch => ({
    env: { PATH: "/usr/bin:/bin" }, platform: "linux", home: "/home/a", user: "a", shell: "/bin/zsh",
    which: () => undefined, runs: () => false, login: async () => "", ...over,
  });
  assert.deepEqual(await findMise(search({ which: (name, PATH) => name === "mise" && PATH === "/usr/bin:/bin" ? "/usr/bin/mise" : undefined })), { path: "/usr/bin/mise", via: "PATH" });
  const shells: string[] = [];
  const login = async (shell: string) => { shells.push(shell); return "Welcome!\n/home/a/.local/share/mise/bin/mise\n"; };
  assert.deepEqual(await findMise(search({ login, runs: (file) => file === "/home/a/.local/share/mise/bin/mise" })), { path: "/home/a/.local/share/mise/bin/mise", via: "login shell" });
  assert.deepEqual(shells, ["/bin/zsh"]);
  // A shell cns does not know how to ask, a relative answer, or one that is not there: the usual places.
  for (const over of [{ shell: "/bin/tcsh", login }, { login: async () => "mise\n" }, { login: async () => "/nowhere/mise\n" }, { login: async () => { throw new Error("spawn failed"); } }]) {
    assert.deepEqual(await findMise(search({ ...over, runs: (file) => file === "/home/a/.local/bin/mise" })), { path: "/home/a/.local/bin/mise", via: "usual place" });
  }
  assert.equal(await findMise(search({})), undefined);
  assert.ok(usualMisePlaces({ env: {}, platform: "darwin", home: "/Users/a", user: "a" }).includes("/opt/homebrew/bin/mise"));
  assert.ok(usualMisePlaces({ env: {}, platform: "linux", home: "/home/a", user: "a" }).includes("/etc/profiles/per-user/a/bin/mise"));
  assert.equal(usualMisePlaces({ env: { MISE_INSTALL_PATH: "/opt/mise/bin/mise" }, platform: "linux", home: "/home/a", user: "a" })[0], "/opt/mise/bin/mise");
  // Windows: no login shell, and its package managers' places.
  const windows = usualMisePlaces({ env: { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, platform: "win32", home: "C:\\Users\\a", user: "a" });
  assert.ok(windows.includes("C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Links\\mise.exe"));
  assert.ok(windows.includes("C:\\Users\\a\\scoop\\shims\\mise.exe"));
  let asked = false;
  assert.deepEqual(await findMise(search({ platform: "win32", env: { Path: "C:\\Windows" }, home: "C:\\Users\\a", shell: undefined, login: async () => { asked = true; return ""; }, runs: (file) => file === "C:\\Users\\a\\scoop\\shims\\mise.exe" })), { path: "C:\\Users\\a\\scoop\\shims\\mise.exe", via: "usual place" });
  assert.equal(asked, false);
});

test("the daemon's own steps run in the shell its paired devices' commands get, with mise's directory on PATH", { skip: process.platform === "win32" }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-auto-mise-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "bin"));
  const stand = path.join(dir, "bin", "mise");
  await writeFile(stand, "#!/bin/sh\necho \"2026.11.14 stand-in $*\"\n", { mode: 0o755 });
  const device = localDevice({ path: stand, via: "usual place" }, path.join(dir, "daemon.json"), { PATH: "/usr/bin:/bin" });
  try {
    assert.deepEqual(device.daemonArgs, ["--state", path.join(dir, "daemon.json")]);
    assert.equal(device.version, (await import("./version.js")).CNS_VERSION);
    const ran = await device.run(commandLine("Bash", "mise", ["--version"]), 10_000);
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(ran.stdout.trim(), "2026.11.14 stand-in --version");
    // A step past its limit ends as one with no status, as on a paired device.
    const slow = await device.run("sleep 5", 200);
    assert.equal(slow.code, null);
  } finally { device.close(); }
  // At the default state file, no --state.
  assert.deepEqual(localDevice({ path: "/usr/bin/mise", via: "PATH" }, path.join(os.homedir(), ".cns", "daemon.json")).daemonArgs, []);
});

test("the release feed is asked as cns upgrade asks it", async (t) => {
  await configured(t);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ tag_name: "v2.20.0" }) });
  const saved = process.env.CNS_RELEASES;
  process.env.CNS_RELEASES = `http://127.0.0.1:${server.port}/releases/latest`;
  t.after(() => { server.stop(true); if (saved === undefined) delete process.env.CNS_RELEASES; else process.env.CNS_RELEASES = saved; });
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = slotOn(new Date(2026, 10, 30), enabled(on).seed);
  const here = fakeDevice({ answers: { "mise use -g": { code: 1, stderr: "mise ERROR stop here" } } });
  const { checker } = upgrader({ at: night, device: here.device, feed: true });
  await checker.check();
  assert.equal(readAuto()?.last?.to, "2.20.0");
  assert.equal(here.commands[4], `mise use -g '${MISE_TOOL}@2.20.0'`);
});

test("cns status --json carries the setting, which the dry run on another device reads, taking only dates, versions and fixed words", () => {
  assert.equal(autoSummary(undefined), undefined);
  assert.equal(autoSummary({ enabled: false }), "Auto-upgrade: off.");
  assert.equal(autoSummary({ enabled: true, last: null, lastUpgrade: null }), "Auto-upgrade: on, has not upgraded itself yet.");
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-30T03:41:00.000Z", outcome: "skipped" }, lastUpgrade: { at: "2026-11-28T03:12:00.000Z", to: "2.19.0" } }),
    "Auto-upgrade: on, last upgraded itself on 2026-11-28, to 2.19.0; its last check, on 2026-11-30, was skipped.");
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-30T03:41:00.000Z", outcome: "failed" } }), "Auto-upgrade: on, has not upgraded itself yet; its last check, on 2026-11-30, failed.");
  // What a device makes up is dropped.
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-30T03:41:00.000Z", outcome: "\u001b[31mhacked" }, lastUpgrade: { at: "yesterday", to: "2.19.0" } }), "Auto-upgrade: on, has not upgraded itself yet.");
  assert.equal(autoSummary({ enabled: true, lastUpgrade: { at: "2026-11-28T03:12:00.000Z", to: "$(id)" } }), "Auto-upgrade: on, last upgraded itself on 2026-11-28.");
});
