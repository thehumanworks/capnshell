import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AuditEntry } from "./audit.js";
import {
  autoFile, autoJson, AutoUpgrader, describeAuto, HERE, isDue, localDevice, readAuto, RESTART_MS, setAuto, THIS_DEVICE, updateAuto,
  type AutoParts, type AutoSettings,
} from "./auto-upgrade.js";
import { autoSummary, commandLine, MISE_TOOL, type Device } from "./commands/upgrade.js";
import { formatAudit } from "./commands/audit-cli.js";
import { settingFiles } from "./peer-files.js";
import { findMise } from "./runtime.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const installs = "/home/a/.local/share/mise/installs/github-thehumanworks-capnshell";
const old = `${installs}/2.19.0/cns`;
const fresh = `${installs}/2.20.0/cns`;
const state = "/home/a/cns-state/daemon.json";
const mise = "/home/a/.local/bin/mise";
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
  const opened: string[] = [];
  const device = (at: string): Device => {
    opened.push(at);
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
  const timers: Array<{ run: () => void; ms: number }> = [];
  let now = at ?? local(2026, 11, 30, 12);
  let asked = 0;
  const checker = new AutoUpgrader({ state, say: (line) => said.push(line), audit: (entry) => audited.push(entry) }, {
    now: () => now, random: () => 0.5, version: "2.19.0", executable: old, platform: "linux",
    ...feed ? {} : { latest: async () => { asked++; return release; } },
    findMise: () => mise,
    setTimer: (run, ms) => { timers.push({ run, ms }); return ms; }, clearTimer: () => {},
    ...parts,
  });
  return { checker, said, audited, timers, asked: () => asked, set: (time: number) => { now = time; } };
}

/** The setting as it would be once turned on at `on`. */
function enabled(on: number, more: Partial<AutoSettings> = {}): AutoSettings {
  return { enabled: true, changedAt: on, ...more };
}

/** The first time the check is due, looking minute by minute from `from`. */
function firstDue(settings: AutoSettings, from: number, within = 3 * DAY): number | undefined {
  for (let time = from; time < from + within; time += MINUTE) if (isDue(settings, time)) return time;
  return undefined;
}

/** When a device awake from `from` checks, looked at minute by minute for `days`, each check kept as the last. */
function checksFrom(settings: AutoSettings, from: number, days: number): number[] {
  const checks: number[] = [];
  for (let time = from; time < from + days * DAY; time += MINUTE) {
    if (isDue(settings, time)) { checks.push(time); settings = { ...settings, last: { at: time, outcome: "current", from: "2.19.0" } }; }
  }
  return checks;
}
const hourOf = (time: number) => new Date(time).getHours();

test("auto-upgrade is off by default: nothing is saved, nothing is due, and a check asks nothing", async (t) => {
  await configured(t);
  assert.equal(readAuto(), undefined);
  assert.equal(isDue(undefined, Date.now()), false);
  assert.deepEqual(autoJson(), { enabled: false, changedAt: null, last: null, heldBack: null, upgrading: null });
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

test("cns upgrade --auto on and off are kept in a private file", async (t) => {
  await configured(t);
  const on = setAuto(true, 1000);
  assert.equal(on.changed, true);
  assert.deepEqual(on.settings, { enabled: true, changedAt: 1000 });
  if (process.platform !== "win32") assert.equal((await stat(autoFile())).mode & 0o777, 0o600);
  assert.equal(setAuto(true, 2000).changed, false, "already on");
  const off = setAuto(false, 3000);
  assert.deepEqual(off.settings, { enabled: false, changedAt: 3000 });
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
  if (process.platform !== "win32") {
    // A link to the setting is not followed, and says what to do.
    await rename(autoFile(), `${autoFile()}-elsewhere`);
    await symlink(`${autoFile()}-elsewhere`, autoFile());
    assert.throws(() => readAuto(), /auto-upgrade is a symbolic link, and cns keeps this setting only in a file of its own\. Delete the link, then run cns upgrade --auto on, or off\.$/);
  }
});

test("the check is due once a night in the window, or once a day has passed since the last, as after a night asleep", () => {
  const on = local(2026, 11, 29, 14);
  // Turned on in the afternoon: the first check is that night, from 03:00, and not a minute before.
  assert.equal(firstDue(enabled(on), on), local(2026, 11, 30, 3, 0));
  // Once it has checked in the window, not again that night; the next is the next night's.
  const checked = enabled(on, { last: { at: local(2026, 11, 30, 4, 30), outcome: "current", from: "2.19.0" } });
  assert.equal(firstDue(checked, local(2026, 11, 30, 4, 31)), local(2026, 12, 1, 3, 0));
  // Asleep through the window: due once a day has passed since the last check, and not before.
  const asleep = enabled(on, { last: { at: local(2026, 11, 30, 10), outcome: "current", from: "2.19.0" } });
  assert.equal(isDue(asleep, local(2026, 12, 1, 9, 59)), false);
  assert.equal(isDue(asleep, local(2026, 12, 1, 10)), true);
  // Turned on inside the window: that night is passed by, unless a day passes first.
  assert.equal(firstDue(enabled(local(2026, 12, 1, 3, 30)), local(2026, 12, 1, 3, 30)), local(2026, 12, 2, 3, 0));
  // Off: never due.
  assert.equal(firstDue({ ...checked, enabled: false }, on), undefined);
});

test("a device that wakes in the evening checks then, and comes back to the window the next night", () => {
  for (const hour of [10, 17, 19, 23]) {
    const wake = local(2026, 12, 1, hour);
    // A day and more asleep: due the minute it wakes, then each night in the window, once.
    const checks = checksFrom(enabled(wake - 10 * DAY, { last: { at: wake - 2 * DAY, outcome: "current", from: "2.19.0" } }), wake, 14);
    assert.equal(checks[0], wake);
    assert.deepEqual(checks.slice(1).map(hourOf), Array(checks.length - 1).fill(3), `woke at ${hour}:00: ${checks.map((time) => new Date(time).toString()).join(", ")}`);
    assert.equal(checks.length, 15, `woke at ${hour}:00: one check that evening, then one a night`);
  }
});

test("a clock that was once ahead does not stop the checks until its time comes", async (t) => {
  const now = local(2026, 12, 1, 14);
  // A check, or the switch, kept at a time a year to come: due now, and then as usual.
  assert.equal(isDue(enabled(now - DAY, { last: { at: now + 365 * DAY, outcome: "current", from: "2.19.0" } }), now), true);
  assert.equal(isDue(enabled(now + 365 * DAY), now), true);
  // A restart handed off at a time to come is over: it says so and the checks go on.
  await configured(t);
  updateAuto(() => enabled(now - DAY, { pending: { id: "0123456789abcdef", at: now + 365 * DAY, from: "2.19.0", to: "2.20.0", path: fresh } }));
  const { checker, asked } = upgrader({ at: now, release: "2.19.0" });
  await checker.check();
  assert.equal(readAuto()?.pending, undefined);
  assert.equal(asked(), 1);
  assert.equal(readAuto()?.last?.outcome, "current");
});

test("the daemon looks at the clock a few minutes after it starts, then hourly, and checks once", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = local(2026, 11, 30, 3, 30);
  const { checker, timers, asked, set, audited } = upgrader({ at: on, release: "2.19.0" });
  checker.start();
  assert.deepEqual(timers.map((timer) => timer.ms), [MINUTE + 0.5 * 9 * MINUTE]);
  // Not due in the afternoon; the next look is an hour on.
  timers[0]!.run();
  for (let tick = 0; tick < 20 && timers.length < 2; tick++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked(), 0);
  assert.deepEqual(timers.map((timer) => timer.ms), [MINUTE + 0.5 * 9 * MINUTE, HOUR]);
  // Due in the night's window: two looks at once make one check.
  set(night);
  await Promise.all([checker.check(), checker.check()]);
  assert.equal(asked(), 1);
  assert.equal(readAuto()?.last?.outcome, "current");
  set(night + HOUR);
  await checker.check();
  assert.equal(asked(), 1, "once a night");
  assert.deepEqual(audited.map((entry) => [entry.peer, entry.action, entry.outcome, entry.target]), [[THIS_DEVICE, "upgrade", "current", "cns 2.19.0"]]);
  checker.stop();
});

test("a newer release is installed with mise as cns upgrade does it, and the daemon restarts through the restart worker; the daemon that comes up says it upgraded", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = local(2026, 11, 30, 3, 30);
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
  assert.deepEqual(here.opened, [state]);
  const pending = readAuto()?.pending;
  assert.deepEqual({ ...pending, id: undefined }, { id: undefined, at: night, from: "2.19.0", to: "2.20.0", path: fresh });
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
  assert.deepEqual(back.audited, [{
    start: new Date(night).toISOString(), end: new Date(night + MINUTE).toISOString(), id: pending!.id, peer: THIS_DEVICE, fingerprint: null, action: "upgrade", target: "cns 2.19.0 to 2.20.0", outcome: "upgraded",
  }]);
  assert.equal(formatAudit([back.audited[0]!]).split("\n")[1], `${new Date(night).toISOString().slice(0, 19).replace("T", " ")}  this device  upgrade  upgraded  cns 2.19.0 to 2.20.0`);
  const lines = describeAuto(settings, { running: true, upgradesItself: true, executable: fresh, version: "2.20.0" }, { hostname: "studio" });
  assert.match(lines.join("\n"), /^Last check: {3}\d{4}-\d\d-\d\d 0[34]:\d\d, upgraded from cns 2\.19\.0 to 2\.20\.0\.$/m);
  assert.deepEqual(lines, [
    "Auto-upgrade is on for this device (studio): its daemon upgrades cns itself, with the steps cns upgrade takes.",
    "Checks:       once a day between 03:00 and 05:00 here, or within an hour of waking once a day has passed since the last.",
    "Last check:   2026-11-30 03:30, upgraded from cns 2.19.0 to 2.20.0.",
  ]);
  assert.equal(autoSummary(autoJson()), `Auto-upgrade: on, last check on ${new Date(night).toISOString().slice(0, 10)}: upgraded to 2.20.0.`);
  back.checker.stop();
});

test("a restart that brings back the old cns, or none at all, is recorded as failed with what to run", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  const night = local(2026, 11, 30, 3, 30);
  updateAuto(() => enabled(on, { pending: { id: "0123456789abcdef", at: night, from: "2.19.0", to: "2.20.0", path: fresh } }));
  const same = upgrader({ at: night + MINUTE });
  same.checker.start();
  assert.equal(readAuto()?.last?.outcome, "failed");
  assert.equal(readAuto()?.last?.reason, `mise installed cns 2.20.0 (${fresh}), but the daemon came back on cns 2.19.0`);
  assert.equal(readAuto()?.last?.next, `Run ${fresh} status, which says how to restart the daemon on it.`);
  assert.equal(same.audited[0]?.error, `mise installed cns 2.20.0 (${fresh}), but the daemon came back on cns 2.19.0`);
  assert.equal(readAuto()?.heldBack, "2.20.0");
  same.checker.stop();
  // Back on a newer cns than the release, installed by hand meanwhile: upgraded, to that one.
  updateAuto((current) => current && { ...current, last: undefined, heldBack: undefined, pending: { id: "0123456789abcdef", at: night, from: "2.19.0", to: "2.20.0", path: fresh } });
  upgrader({ at: night + MINUTE, version: "2.21.0" }).checker.start();
  assert.deepEqual([readAuto()?.last?.outcome, readAuto()?.last?.to, readAuto()?.heldBack], ["upgraded", "2.21.0", undefined]);
  // The daemon that handed off the restart is still the one that runs, ten minutes on.
  updateAuto((current) => current && { ...current, last: undefined, heldBack: undefined, pending: { id: "0123456789abcdef", at: night, from: "2.19.0", to: "2.20.0", path: fresh } });
  const stuck = upgrader({ at: night + RESTART_MS - MINUTE });
  await stuck.checker.check();
  assert.ok(readAuto()?.pending, "still within its time");
  stuck.set(night + RESTART_MS);
  await stuck.checker.check();
  assert.equal(readAuto()?.pending, undefined);
  assert.match(readAuto()!.last!.next!, /restart\.log says what happened\. Run .*2\.20\.0\/cns daemon restart to restart it on the new cns\.$/);
  assert.equal(stuck.asked(), 0, "and no new check that day");
  assert.equal(readAuto()?.heldBack, "2.20.0");
});

test("a release the daemon did not come back on is held back: a newer one is tried, or it again after cns upgrade --auto on", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on, { heldBack: "2.20.0", last: { at: local(2026, 11, 30, 3, 30), outcome: "failed", from: "2.19.0", to: "2.20.0", reason: "the daemon came back on cns 2.19.0" } }));
  // The next night 2.20.0 is still the latest: nothing runs, and status says why.
  const here = fakeDevice();
  const next = upgrader({ at: local(2026, 12, 1, 3, 30), device: here.device });
  await next.checker.check();
  assert.deepEqual(here.commands, []);
  assert.equal(readAuto()?.last?.outcome, "skipped");
  assert.equal(readAuto()?.last?.reason, "cns 2.20.0 is held back, as the daemon did not come back on it after a check restarted it");
  assert.equal(next.audited[0]?.outcome, "skipped");
  assert.equal(readAuto()?.heldBack, "2.20.0");
  assert.match(describeAuto(readAuto(), { running: true, upgradesItself: true }).join("\n"), /^Held back: {4}cns 2\.20\.0, as the daemon did not come back on it after a restart\. A newer release is tried; cns upgrade --auto on tries it again\.$/m);
  // A newer release is tried; its mise step fails here, which holds nothing back.
  const newer = fakeDevice({ answers: { "mise use -g": { code: 1, stderr: "mise ERROR stop here" } } });
  await upgrader({ at: local(2026, 12, 2, 3, 30), device: newer.device, release: "2.21.0" }).checker.check();
  assert.ok(newer.commands.includes(`mise use -g '${MISE_TOOL}@2.21.0'`), newer.commands.join("\n"));
  assert.equal(readAuto()?.heldBack, "2.20.0");
  // cns upgrade --auto on, while on, lets the next check try 2.20.0 again.
  const again = setAuto(true, local(2026, 12, 2, 12));
  assert.deepEqual([again.changed, again.retry, again.settings?.heldBack, again.settings?.changedAt], [false, "2.20.0", undefined, on]);
  const retried = fakeDevice();
  await upgrader({ at: local(2026, 12, 3, 3, 30), device: retried.device }).checker.check();
  assert.match(retried.commands.at(-1)!, /daemon restart/);
  // The daemon comes up on it: nothing is held back.
  updateAuto((current) => current && { ...current, heldBack: "2.20.0" });
  upgrader({ at: local(2026, 12, 3, 3, 31), version: "2.20.0", executable: fresh }).checker.start();
  assert.deepEqual([readAuto()?.last?.outcome, readAuto()?.heldBack], ["upgraded", undefined]);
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
  const night = local(2026, 11, 30, 3, 30);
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
  assert.equal(firstDue(readAuto()!, night + MINUTE), local(2026, 12, 1, 3, 0));
  assert.match(describeAuto(readAuto(), { running: true, upgradesItself: true }).join("\n"), /, skipped: restarting the daemon would end its named sessions build, agent-1\. It tries again the next day\./);
  // A great many sessions: the reason is cut short, and the check is kept.
  await rm(autoFile());
  updateAuto(() => enabled(on));
  const crowded = fakeDevice({ sessions: Array.from({ length: 100 }, (_, index) => `agent-working-on-a-long-branch-name-${String(index).padStart(3, "0")}`) });
  await upgrader({ at: night, device: crowded.device }).checker.check();
  assert.equal(readAuto()?.last?.outcome, "skipped");
  assert.equal(readAuto()!.last!.reason!.length, 1000);
  assert.ok(readAuto()!.last!.reason!.endsWith("\u2026"));
  // Sessions that outlive the restart go on running through it.
  await rm(autoFile());
  updateAuto(() => enabled(on));
  const kept = fakeDevice({ sessions: ["build"], keepsSessions: true });
  await upgrader({ at: night, device: kept.device }).checker.check();
  assert.match(kept.commands.at(-1)!, /daemon restart/);
  assert.equal(readAuto()?.pending?.to, "2.20.0");
});

test("cns upgrade --auto off while mise works: the daemon is not restarted", async (t) => {
  await configured(t);
  updateAuto(() => enabled(local(2026, 11, 29, 14)));
  const here = fakeDevice();
  const turningOff = (at: string): Device => {
    const device = here.device(at);
    return { ...device, run: async (command, ms) => { if (command.startsWith("mise use -g")) setAuto(false); return await device.run(command, ms); } };
  };
  const { checker, audited } = upgrader({ at: local(2026, 11, 30, 3, 30), device: turningOff });
  await checker.check();
  assert.ok(here.commands.every((command) => !/daemon restart|up --install/.test(command)), here.commands.join("\n"));
  const settings = readAuto()!;
  assert.deepEqual([settings.enabled, settings.pending, settings.last?.outcome], [false, undefined, "skipped"]);
  assert.equal(settings.last?.reason, `cns upgrade --auto off came while mise installed cns 2.20.0 (${fresh})`);
  assert.equal(settings.last?.next, `The daemon still runs cns 2.19.0: ${fresh} daemon restart moves it onto 2.20.0.`);
  assert.deepEqual(audited.map((entry) => entry.phase ?? entry.outcome), ["skipped"]);
});

test("a failed mise step is recorded with what to run here, and nothing restarts", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = local(2026, 11, 30, 3, 30);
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
  const night = local(2026, 11, 30, 3, 30);
  let looked = false;
  const nix = "/nix/store/abc-capnweb-shell-2.19.0/bin/cns";
  const { checker, audited } = upgrader({ at: night, executable: nix, findMise: () => { looked = true; return mise; } });
  await checker.check();
  assert.equal(looked, false);
  const last = readAuto()!.last!;
  assert.equal(last.outcome, "left alone");
  assert.equal(last.reason, "Nix manages cns here");
  assert.match(last.next!, /^In its flake directory, run nix flake update capnshell/);
  assert.equal(audited[0]?.outcome, "left alone");
  const lines = describeAuto(readAuto(), { running: true, upgradesItself: true, executable: nix, missesMise: true }, { hostname: "nixbox", platform: "linux" });
  assert.doesNotMatch(lines.join("\n"), /No mise/);
  assert.match(lines[2]!, /^Nix manages cns here, so each check leaves it alone\. In its flake directory, run nix flake update capnshell .*sudo nixos-rebuild switch --flake \./);
  assert.match(autoSummary(autoJson())!, /^Auto-upgrade: on, last check on \d{4}-\d\d-\d\d: left alone\.$/);
});

test("a setting that can be read but not saved: one check, then none from this daemon for 20 hours, where the file says one is due each hour", async (t) => {
  await configured(t);
  updateAuto(() => enabled(local(2026, 11, 29, 14)));
  const { rewrite, create } = settingFiles;
  t.after(() => Object.assign(settingFiles, { rewrite, create }));
  const refuse = () => { throw new Error("EROFS: read-only file system"); };
  Object.assign(settingFiles, { rewrite: refuse, create: refuse });
  const night = local(2026, 11, 30, 3, 30);
  const { checker, said, asked, set } = upgrader({ at: night, release: "2.19.0" });
  await checker.check();
  assert.equal(asked(), 1);
  assert.match(said.at(-2)!, /^Auto-upgrade: cannot save how the check went \(EROFS: read-only file system\); this daemon checks again in 20 hours\.$/);
  for (const hours of [1, 12, 19.9]) {
    set(night + hours * HOUR);
    assert.ok(isDue(readAuto()!, night + hours * HOUR));
    await checker.check();
  }
  assert.equal(asked(), 1);
  set(night + 20 * HOUR);
  await checker.check();
  assert.equal(asked(), 2);
});

test("with saves working, a catch-up in the evening still leaves the next night's check to run", async (t) => {
  await configured(t);
  updateAuto(() => enabled(local(2026, 11, 28, 14)));
  const { checker, asked, set } = upgrader({ at: local(2026, 11, 29, 19), release: "2.19.0" });
  await checker.check();
  set(local(2026, 11, 30, 3, 30));
  await checker.check();
  assert.equal(asked(), 2);
  assert.equal(readAuto()!.last!.at, local(2026, 11, 30, 3, 30));
});

test("mise not on the daemon's PATH is recorded with what to run, never thrown", async (t) => {
  await configured(t);
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = local(2026, 11, 30, 3, 30);
  const { checker, audited } = upgrader({ at: night, findMise: () => undefined });
  await checker.check();
  const last = readAuto()!.last!;
  assert.equal(last.outcome, "failed");
  assert.equal(last.reason, "mise not found on the daemon's PATH");
  assert.match(last.next!, /^If mise installed cns here, run cns up --install from a shell where mise works, so that the daemon's service gets that shell's PATH; or upgrade by hand: mise use -g github:thehumanworks\/capnshell@2\.20\.0, then cns daemon restart\. .*cns upgrade --auto off\.$/);
  assert.equal(audited[0]?.outcome, "failed");
  // The scheduled task on Windows passes no environment, so cns up --install gives it no PATH.
  updateAuto((current) => ({ ...current!, last: undefined }));
  await upgrader({ at: night, findMise: () => undefined, platform: "win32" }).checker.check();
  assert.match(readAuto()!.last!.next!, /^If mise installed cns here, add mise's folder to your user PATH, then run cns daemon restart; or upgrade by hand: /);
  // --auto on and --auto status say so before any check, from what the daemon's status says.
  const warning = (platform: NodeJS.Platform, missesMise?: boolean) =>
    describeAuto(readAuto(), { running: true, upgradesItself: true, executable: old, ...missesMise === undefined ? {} : { missesMise } }, { platform }).filter((line) => line.startsWith("No mise"));
  assert.deepEqual(warning("linux", true), ["No mise on the daemon's PATH, so its checks cannot upgrade cns. If mise installed cns here, run cns up --install from a shell where mise works, so that the daemon's service gets that shell's PATH."]);
  assert.deepEqual(warning("win32", true), ["No mise on the daemon's PATH, so its checks cannot upgrade cns. If mise installed cns here, add mise's folder to your user PATH, then run cns daemon restart."]);
  assert.deepEqual([warning("linux", false), warning("linux")], [[], []]);
});

/** PATH, SHELL and HOME as the test sets them, put back after it. */
function environment(t: TestContext, values: Record<string, string>): void {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
}

test("mise is looked for on the daemon's PATH alone: no login shell is asked, so a profile that never lets go holds nothing up", { skip: process.platform === "win32", timeout: 10_000 }, async (t) => {
  await configured(t);
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-auto-mise-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "bin"));
  await mkdir(path.join(dir, "empty"));
  await mkdir(path.join(dir, "home", ".local", "bin"), { recursive: true });
  // A login shell whose profile starts a helper in a session of its own that keeps its output open, and a mise where mise's installer puts one.
  const shell = path.join(dir, "bin", "bash");
  await writeFile(shell, `#!/bin/sh\necho asked > '${dir}/asked'\nsetsid sleep 60 &\necho /usr/bin/true\n`, { mode: 0o755 });
  await writeFile(path.join(dir, "home", ".local", "bin", "mise"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  environment(t, { PATH: path.join(dir, "empty"), SHELL: shell, HOME: path.join(dir, "home") });
  assert.equal(findMise(), undefined);
  updateAuto(() => enabled(local(2026, 11, 29, 14)));
  const said: string[] = [];
  const checker = new AutoUpgrader({ state, say: (line) => said.push(line), audit: () => {} }, {
    now: () => local(2026, 11, 30, 3, 30), version: "2.19.0", executable: old, platform: "linux", latest: async () => "2.20.0",
    setTimer: () => 0, clearTimer: () => {},
  });
  const started = Date.now();
  await checker.check();
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  assert.equal(readAuto()?.last?.reason, "mise not found on the daemon's PATH");
  assert.equal(existsSync(path.join(dir, "asked")), false, "no login shell was asked");
  // On PATH, it is found there.
  await writeFile(path.join(dir, "bin", "mise"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.PATH = `${path.join(dir, "bin")}${path.delimiter}${path.join(dir, "empty")}`;
  assert.equal(findMise(), path.join(dir, "bin", "mise"));
});

test("the daemon's own steps run in the shell its paired devices' commands get, with the daemon's PATH", { skip: process.platform === "win32" }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cns-auto-mise-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "bin"));
  const stand = path.join(dir, "bin", "mise");
  await writeFile(stand, "#!/bin/sh\necho \"2026.11.14 stand-in $*\"\n", { mode: 0o755 });
  environment(t, { PATH: `${path.join(dir, "bin")}${path.delimiter}/usr/bin${path.delimiter}/bin` });
  const device = localDevice(path.join(dir, "daemon.json"));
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
  assert.deepEqual(localDevice(path.join(os.homedir(), ".cns", "daemon.json")).daemonArgs, []);
});

test("the release feed is asked as cns upgrade asks it", async (t) => {
  await configured(t);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ tag_name: "v2.20.0" }) });
  const saved = process.env.CNS_RELEASES;
  process.env.CNS_RELEASES = `http://127.0.0.1:${server.port}/releases/latest`;
  t.after(() => { server.stop(true); if (saved === undefined) delete process.env.CNS_RELEASES; else process.env.CNS_RELEASES = saved; });
  const on = local(2026, 11, 29, 14);
  updateAuto(() => enabled(on));
  const night = local(2026, 11, 30, 3, 30);
  const here = fakeDevice({ answers: { "mise use -g": { code: 1, stderr: "mise ERROR stop here" } } });
  const { checker } = upgrader({ at: night, device: here.device, feed: true });
  await checker.check();
  assert.equal(readAuto()?.last?.to, "2.20.0");
  assert.equal(here.commands[4], `mise use -g '${MISE_TOOL}@2.20.0'`);
});

test("cns status --json carries the setting, which the dry run on another device reads, taking only dates, versions and fixed words", () => {
  assert.equal(autoSummary(undefined), undefined);
  assert.equal(autoSummary({ enabled: false }), "Auto-upgrade: off.");
  assert.equal(autoSummary({ enabled: true, last: null }), "Auto-upgrade: on, no check yet.");
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-30T03:41:00.000Z", outcome: "skipped", to: "2.20.0" } }), "Auto-upgrade: on, last check on 2026-11-30: skipped.");
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-30T03:41:00.000Z", outcome: "upgraded", to: "2.20.0" } }), "Auto-upgrade: on, last check on 2026-11-30: upgraded to 2.20.0.");
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-30T03:41:00.000Z", outcome: "failed" } }), "Auto-upgrade: on, last check on 2026-11-30: failed.");
  // What a device makes up is dropped.
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-30T03:41:00.000Z", outcome: "\u001b[31mhacked" } }), "Auto-upgrade: on, no check yet.");
  assert.equal(autoSummary({ enabled: true, last: { at: "yesterday", outcome: "upgraded" } }), "Auto-upgrade: on, no check yet.");
  assert.equal(autoSummary({ enabled: true, last: { at: "2026-11-28T03:12:00.000Z", outcome: "upgraded", to: "$(id)" } }), "Auto-upgrade: on, last check on 2026-11-28: upgraded.");
});
