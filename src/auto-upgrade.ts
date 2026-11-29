import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { AuditLog } from "./audit.js";
import { daemonStatePath } from "./commands/daemon.js";
import { AUTO_OUTCOMES, installPath, MISE_TOOL, nixSteps, prepareUpgrade, reportLine, restartOn, type Device, type Outcome, type Place } from "./commands/upgrade.js";
import { errorMessage, strictlyPrintable } from "./errors.js";
import { settingFiles } from "./peer-files.js";
import { latestRelease } from "./releases.js";
import { findMise, selfInvocation, selfPath } from "./runtime.js";
import { ShellApi } from "./shell.js";
import { CNS_VERSION, compareVersions, describeVersion, reportedVersion } from "./version.js";

/*
 * cns upgrade --auto: a device's daemon upgrades cns itself once a day, with the steps cns upgrade
 * takes for a paired device (prepareUpgrade and restartOn in commands/upgrade.ts), run here in the
 * shell its paired devices' commands get (docs/adr/0016-auto-upgrade.md). It is off until the
 * owner turns it on for the device; the setting, and how the last check went, are kept in the
 * private file auto-upgrade in the configuration directory.
 */

const SETTING = "auto-upgrade";
/** The quiet window, local time: the hours from 03:00 to 05:00. */
const WINDOW_START_HOUR = 3;
const WINDOW_END_HOUR = 5;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long the restart has to bring up a daemon on the new cns before the old one, still running, says it did not. */
export const RESTART_MS = 10 * MINUTE;
/** After a check's end could not be saved, the file still says one is due: this daemon waits this long before the next. */
const UNSAVED_WAIT = 20 * HOUR;
/** How the audit log names this device, which acts on its own: no paired device's name has a space. */
export const THIS_DEVICE = "this device";

export type AutoOutcome = (typeof AUTO_OUTCOMES)[number];
const version = z.string().refine((value) => reportedVersion(value) !== undefined, "not a version");
/** The most of a reason or a next step a check keeps, so that a long one, such as many sessions' names, never stops it saving. */
const NOTE_MAX = 1000;
const note = z.string().max(NOTE_MAX);
const clip = (text: string | undefined) => text !== undefined && text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX - 1)}…` : text;
const settingsSchema = z.object({
  enabled: z.boolean(),
  /** When it was turned on or off, in milliseconds since the epoch. */
  changedAt: z.number(),
  /** The last check: when it began, how it ended, the cns it ran and the release it found, and what to run next. */
  last: z.object({ at: z.number(), outcome: z.enum(AUTO_OUTCOMES), from: version, to: version.optional(), reason: note.optional(), next: note.optional() }).optional(),
  /**
   * A release the daemon did not come back on after a check restarted it: checks leave it alone,
   * as each try would end open shells again, until a newer one, or cns upgrade --auto on.
   */
  heldBack: version.optional(),
  /** A check whose release mise installed, handed to the restart: the daemon that comes up next says how it went. */
  pending: z.object({ id: z.string().regex(/^[0-9a-f]{16}$/), at: z.number(), from: version, to: version, path: z.string().max(4096) }).optional(),
});
export type AutoSettings = z.infer<typeof settingsSchema>;
/** How one check ended, as `last` keeps it. */
export type AutoRecord = Omit<NonNullable<AutoSettings["last"]>, "at">;

/** The file that holds the setting. */
export const autoFile = (): string => settingFiles.file(SETTING);

/** The setting and how the last check went; undefined when it was never turned on, which is off. Throws, with what to run, when the file is not cns's to read. */
export function readAuto(): AutoSettings | undefined {
  let text: string | undefined;
  try { text = settingFiles.read(SETTING); }
  catch (error) {
    // A link is not followed to a file someone else may control.
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${autoFile()} is a symbolic link, and cns keeps this setting only in a file of its own. Delete the link, then run cns upgrade --auto on, or off.`, { cause: error });
    const fix = process.platform === "win32" ? "" : ` To make it private, run: chmod 600 '${autoFile().replaceAll("'", "'\\''")}'`;
    throw new Error(`${errorMessage(error).replace(/\.?$/, ".")}${/private file/.test(errorMessage(error)) ? fix : ""}`, { cause: error });
  }
  if (text === undefined) return undefined;
  try { return settingsSchema.parse(JSON.parse(text)); }
  catch (error) { throw new Error(`cns cannot read ${autoFile()} (${errorMessage(error)}). To start over, delete it and run cns upgrade --auto on, or off.`, { cause: error }); }
}

function saveAuto(settings: AutoSettings): void {
  const content = `${JSON.stringify(settingsSchema.parse(settings))}\n`;
  if (settingFiles.exists(SETTING)) { settingFiles.rewrite(SETTING, content); return; }
  try { settingFiles.create(SETTING, content); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    settingFiles.rewrite(SETTING, content);
  }
}

/** Change the setting as it is on disk now, whole or not at all: `change` returns undefined to leave it. */
export function updateAuto(change: (current: AutoSettings | undefined) => AutoSettings | undefined): AutoSettings | undefined {
  const current = readAuto();
  const next = change(current);
  if (next) saveAuto(next);
  return next ?? current;
}

/**
 * Turn it on or off for this device. Returns the setting, whether that changed it, and the release
 * held back that turning it on lets the next check try again (retry); off with nothing saved stays
 * without a file.
 */
export function setAuto(enabled: boolean, now = Date.now()): { settings: AutoSettings | undefined; changed: boolean; retry?: string } {
  let changed = false;
  let retry: string | undefined;
  const settings = updateAuto((current) => {
    changed = (current?.enabled ?? false) !== enabled;
    retry = enabled ? current?.heldBack : undefined;
    if (!changed && !retry) return undefined;
    return { ...current, enabled, changedAt: changed ? now : current!.changedAt, ...retry ? { heldBack: undefined } : {} };
  });
  return { settings, changed, ...retry ? { retry } : {} };
}

// The schedule. Times are local, as a person reads "between 03:00 and 05:00 here".
const pad = (value: number) => String(value).padStart(2, "0");
/** A time as a person reads it here: 2026-11-30 03:41. */
export function localTime(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
/** The window's hours, as a person reads them. */
export const WINDOW = `${pad(WINDOW_START_HOUR)}:00 and ${pad(WINDOW_END_HOUR)}:00`;

/**
 * Whether a check is due, by the setting alone: while it is on, in the window when none ran since
 * that night's 03:00, or once a day has passed since the last check (or since it was turned on),
 * as for a device asleep through the window. The daemon looks hourly, from a few minutes after it
 * starts, which spreads devices across the window.
 */
export function isDue(settings: AutoSettings | undefined, now: number): boolean {
  if (!settings?.enabled) return false;
  const last = settings.last?.at ?? settings.changedAt;
  // A clock that was once ahead left a time to come: due now, rather than once that time has passed.
  if (last > now) return true;
  const date = new Date(now);
  const tonight = new Date(date.getFullYear(), date.getMonth(), date.getDate(), WINDOW_START_HOUR).getTime();
  const inWindow = date.getHours() >= WINDOW_START_HOUR && date.getHours() < WINDOW_END_HOUR;
  return (inWindow && last < tonight) || now - last >= DAY;
}

/**
 * How mise gets onto the daemon's PATH: launchd and systemd services keep the PATH cns up --install
 * ran with, while the scheduled task on Windows passes none, so the daemon has the account's own.
 */
export function misePathStep(platform: NodeJS.Platform): string {
  return platform === "win32"
    ? "add mise's folder to your user PATH, then run cns daemon restart"
    : "run cns up --install from a shell where mise works, so that the daemon's service gets that shell's PATH";
}

/**
 * This device, for the steps cns upgrade takes: its commands run in the shell its paired devices'
 * commands get (ShellApi), with the daemon's environment; its daemon's own cns runs them, with the
 * daemon's state file when that is not the default one.
 */
export function localDevice(state: string): Device {
  const shell = new ShellApi();
  const { file, args } = selfInvocation([]);
  return {
    platform: process.platform, shell: process.platform === "win32" ? "PowerShell" : "Bash", version: CNS_VERSION,
    cns: [file, ...args],
    daemonArgs: path.resolve(state) === daemonStatePath() ? [] : ["--state", path.resolve(state)],
    async run(command, timeoutMs) {
      const result = await shell.run(command, { timeoutMs });
      return { code: result.timedOut ? null : result.exitCode, stdout: result.stdout, stderr: result.stderr };
    },
    close: () => shell[Symbol.dispose](),
  };
}

/** This device, for what the steps say to run next. */
export const HERE: Place = {
  there: "here", There: "Here", daemon: "the daemon", cns: "the daemon's cns",
  restart: "then restart the daemon (cns status says how)",
  again: "the next daily check upgrades it",
  sessions: () => "It tries again the next day. To upgrade now, which ends them, run cns upgrade DEVICE --end-sessions on another paired device, with this device's name there.",
};

/** How a check that the steps stopped ended. */
function recordOf(outcome: Outcome, from: string, to: string): AutoRecord {
  switch (outcome.result) {
    case "current": return { outcome: "current", from, to };
    case "manual": return { outcome: outcome.sessions ? "skipped" : "left alone", from, to, reason: outcome.reason, next: outcome.next };
    case "failed": return { outcome: "failed", from, to, reason: outcome.reason, next: outcome.next };
    default: return { outcome: "failed", from, to, reason: reportLine(outcome), next: "It tries again the next day." };
  }
}

/** What the daemon needs to run the checks. */
export interface AutoHost {
  /** The daemon's state file. */
  state: string;
  /** A line in the daemon's log. */
  say(message: string): void;
  audit: AuditLog;
}

/** What a check uses, which tests replace: the clock, the release feed, mise and the device. */
export interface AutoParts {
  now(): number;
  random(): number;
  latest(): Promise<string>;
  findMise(): string | undefined;
  device(state: string): Device;
  /** The cns this daemon runs, and its executable. */
  version: string;
  executable: string;
  platform: NodeJS.Platform;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

const iso = (time: number) => new Date(time).toISOString();

/**
 * The daemon's daily check: start() when the daemon is up, stop() when it stops. It reads the
 * setting at each hourly look at the clock, so cns upgrade --auto on or off takes effect within
 * the hour without a restart. One check at a time.
 */
export class AutoUpgrader {
  #host: AutoHost;
  #parts: AutoParts;
  #timer: unknown;
  #busy: Promise<void> | undefined;
  #stopped = false;
  #unreadable: string | undefined;
  /** When saving how a check went last failed, in this daemon. */
  #unsavedAt: number | undefined;

  constructor(host: AutoHost, parts: Partial<AutoParts> = {}) {
    this.#host = host;
    this.#parts = {
      now: Date.now, random: Math.random, latest: () => latestRelease(), findMise, device: localDevice,
      version: CNS_VERSION, executable: selfPath(), platform: process.platform,
      setTimer: (run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return timer; },
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      ...parts,
    };
  }

  /** Say how the upgrade before this daemon went, then look at the clock in a few minutes, spread so that daemons started together do not ask at once. */
  start(): void {
    this.#settle();
    this.#arm(MINUTE + this.#parts.random() * 9 * MINUTE);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) this.#parts.clearTimer(this.#timer);
    this.#timer = undefined;
  }

  /** The setting, or undefined, saying once in the daemon's log why it cannot be read. */
  #read(): AutoSettings | undefined {
    try {
      const settings = readAuto();
      this.#unreadable = undefined;
      return settings;
    } catch (error) {
      const message = errorMessage(error);
      if (this.#unreadable !== message) this.#host.say(`Auto-upgrade: off, as its setting cannot be read: ${message}`);
      this.#unreadable = message;
      return undefined;
    }
  }

  #arm(ms: number): void {
    if (this.#stopped) return;
    this.#timer = this.#parts.setTimer(() => {
      // A timer counts only while the device is awake: looking hourly finds a day passed soon after it wakes.
      void this.check().catch((error: unknown) => this.#host.say(`Auto-upgrade: ${errorMessage(error)}`)).finally(() => this.#arm(HOUR));
    }, ms);
  }

  /** Look at the clock: run the check when one is due and none is under way; resolves when it ends. */
  async check(): Promise<void> {
    if (this.#busy) return await this.#busy;
    const now = this.#parts.now();
    if (this.#stopped || this.#waits(now)) return;
    let settings = this.#read();
    // A restart that never came: this daemon, or one before it, is still the one that runs. One
    // that began at a time to come, by a clock since set back, is over too.
    if (settings?.pending && (now >= settings.pending.at + RESTART_MS || settings.pending.at > now)) {
      const { pending } = settings;
      const log = path.join(path.dirname(path.resolve(this.#host.state)), "restart.log");
      this.#finish(pending.at, {
        outcome: "failed", from: pending.from, to: pending.to,
        reason: `mise installed cns ${pending.to} (${pending.path}), but the daemon did not restart on it within ${RESTART_MS / MINUTE} minutes`,
        next: `${log} says what happened. Run ${pending.path} daemon restart to restart it on the new cns.`,
      }, pending.id, pending.to);
      settings = this.#read();
    }
    // A restart under way has its time before another check starts.
    if (!settings || this.#waits(now) || !isDue(settings, now) || (settings.pending && now < settings.pending.at + RESTART_MS)) return;
    this.#busy = this.#attempt(now, settings).finally(() => { this.#busy = undefined; });
    await this.#busy;
  }

  /**
   * A setting that can be read but not saved would have each hourly look ask GitHub and run mise
   * again: after a failed save, this daemon makes no check for UNSAVED_WAIT, whatever the file says.
   * Keyed on the failed save, not on every check, so that a catch-up in the evening still leaves
   * the next night's check to run.
   */
  #waits(now: number): boolean {
    return this.#unsavedAt !== undefined && now >= this.#unsavedAt && now - this.#unsavedAt < UNSAVED_WAIT;
  }

  /** Once the daemon is up: the restart a check handed off has brought up this daemon, on the release or not. */
  #settle(): void {
    const pending = this.#read()?.pending;
    if (!pending) return;
    const { version } = this.#parts;
    // On the release, or on a newer one installed by hand meanwhile.
    if (compareVersions(version, pending.to) >= 0) { this.#finish(pending.at, { outcome: "upgraded", from: pending.from, to: version }, pending.id); return; }
    this.#finish(pending.at, {
      outcome: "failed", from: pending.from, to: pending.to,
      reason: `mise installed cns ${pending.to} (${pending.path}), but the daemon came back on ${describeVersion(version)}`,
      next: `Run ${pending.path} status, which says how to restart the daemon on it.`,
    }, pending.id, pending.to);
  }

  /** One check: learn the latest release and, when it is newer, upgrade to it with the steps cns upgrade takes. */
  async #attempt(started: number, settings: AutoSettings): Promise<void> {
    const { version: from, executable } = this.#parts;
    let target: string;
    try { target = await this.#parts.latest(); }
    catch (error) {
      this.#finish(started, { outcome: "failed", from, reason: `cannot learn the latest cns release (${errorMessage(error)})`, next: "It asks again the next day; this device must reach api.github.com for it. cns upgrade --auto status shows how that went." });
      return;
    }
    if (compareVersions(from, target) >= 0) { this.#finish(started, { outcome: "current", from, to: target }); return; }
    const held = settings.heldBack;
    if (held && compareVersions(target, held) <= 0) {
      this.#finish(started, { outcome: "skipped", from, to: target, reason: `cns ${held} is held back, as the daemon did not come back on it after a check restarted it` });
      return;
    }
    // The daemon knows what it runs: Nix's is never handed to mise.
    if (installPath(executable) === "nix") {
      this.#finish(started, { outcome: "left alone", from, to: target, reason: "Nix manages cns here", next: nixSteps(this.#parts.platform) });
      return;
    }
    const mise = this.#parts.findMise();
    if (!mise) {
      this.#finish(started, {
        outcome: "failed", from, to: target, reason: "mise not found on the daemon's PATH",
        next: `If mise installed cns here, ${misePathStep(this.#parts.platform)}; or upgrade by hand: mise use -g ${MISE_TOOL}@${target}, then cns daemon restart. If cns came another way, upgrade it that way, or run cns upgrade --auto off.`,
      });
      return;
    }
    this.#host.say(`Auto-upgrade: cns ${target} is out; upgrading cns ${from} to it with mise (${mise}).`);
    // Its daemon's version is this one's: the daemon runs this check.
    const device: Device = { ...this.#parts.device(this.#host.state), version: from };
    try {
      const ready = await prepareUpgrade(THIS_DEVICE, device, target, {}, HERE);
      if (ready.result !== "ready") { this.#finish(started, recordOf(ready, from, target)); return; }
      // Kept before the restart, which ends this daemon: the daemon that comes up next says how it went.
      const id = randomBytes(8).toString("hex");
      let on = false;
      try {
        updateAuto((current) => {
          on = current?.enabled === true;
          return on ? { ...current!, pending: { id, at: started, from, to: ready.to, path: ready.path } } : undefined;
        });
      } catch (error) {
        this.#finish(started, { outcome: "failed", from, to: ready.to, reason: `mise installed cns ${ready.to} (${ready.path}), but cns cannot save that it restarts on it (${errorMessage(error)})`, next: `Run ${ready.path} daemon restart.` });
        return;
      }
      // Turned off while mise worked: no restart, which the owner no longer asked for.
      if (!on) {
        this.#finish(started, { outcome: "skipped", from, to: ready.to, reason: `cns upgrade --auto off came while mise installed cns ${ready.to} (${ready.path})`, next: `The daemon still runs cns ${from}: ${ready.path} daemon restart moves it onto ${ready.to}.` });
        return;
      }
      this.#host.audit({ start: iso(started), phase: "start", id, peer: THIS_DEVICE, fingerprint: null, action: "upgrade", target: `cns ${from} to ${ready.to}` });
      this.#host.say(`Auto-upgrade: mise installed cns ${ready.to} (${ready.path}); restarting the daemon on it through the restart worker.`);
      const failed = await restartOn(device, ready, HERE);
      if (failed) this.#finish(started, recordOf(failed, from, ready.to), id);
    } catch (error) {
      this.#finish(started, { outcome: "failed", from, to: target, reason: errorMessage(error).replace(/\.$/, ""), next: "It tries again the next day; cns upgrade --auto status shows how that went." });
    } finally { device.close(); }
  }

  /**
   * Keep how a check ended, in the setting, the audit log and the daemon's log; a check handed to
   * the restart (`id`) ends that, and `held` is a release the daemon did not come back on.
   */
  #finish(started: number, whole: AutoRecord, id?: string, held?: string): void {
    const record = { ...whole, reason: clip(whole.reason), next: clip(whole.next) };
    const last = { at: started, ...record };
    try {
      updateAuto((current) => current && {
        ...current, last, pending: undefined,
        ...held ? { heldBack: held } : record.outcome === "upgraded" ? { heldBack: undefined } : {},
      });
      this.#unsavedAt = undefined;
    } catch (error) {
      this.#unsavedAt = this.#parts.now();
      this.#host.say(`Auto-upgrade: cannot save how the check went (${errorMessage(error)}); this daemon checks again in ${UNSAVED_WAIT / HOUR} hours.`);
    }
    const moved = record.to !== undefined && record.outcome !== "current";
    this.#host.audit({
      start: iso(started), end: iso(this.#parts.now()), ...id ? { id } : {}, peer: THIS_DEVICE, fingerprint: null, action: "upgrade",
      target: moved ? `cns ${record.from} to ${record.to}` : `cns ${record.from}`, outcome: record.outcome,
      ...record.reason === undefined ? {} : record.outcome === "failed" ? { error: record.reason } : { reason: record.reason },
    });
    this.#host.say(`Auto-upgrade: ${describeRecord(record)}`);
  }
}

/** How a check ended, in a sentence or two, as cns upgrade --auto status and the daemon's log say it. */
export function describeRecord(record: AutoRecord): string {
  const more = `${record.reason ? `: ${record.reason}.` : "."}${record.next ? ` ${record.next}` : ""}`;
  switch (record.outcome) {
    case "upgraded": return `upgraded from cns ${record.from} to ${record.to}.`;
    case "current": return `already current: cns ${record.from}${record.to && record.to !== record.from ? `, and the latest release is ${record.to}` : " is the latest release"}.`;
    case "skipped": return `skipped${more}`;
    case "left alone": return `left alone${more}`;
    case "failed": return `failed${more}`;
  }
}

/** Auto-upgrade as cns status --json gives it, for this device and for cns upgrade --all --dry-run on others. */
export function autoJson(): Record<string, unknown> {
  let settings: AutoSettings | undefined;
  try { settings = readAuto(); } catch (error) { return { enabled: false, error: errorMessage(error) }; }
  const { last, heldBack, pending } = settings ?? {};
  return {
    enabled: settings?.enabled === true,
    changedAt: settings ? iso(settings.changedAt) : null,
    last: last ? { at: iso(last.at), outcome: last.outcome, from: last.from, to: last.to ?? null, reason: last.reason ?? null, next: last.next ?? null } : null,
    heldBack: heldBack ?? null,
    upgrading: pending ? { since: iso(pending.at), to: pending.to } : null,
  };
}

/** What cns upgrade --auto status knows of the daemon here. */
export interface DaemonFacts {
  running: boolean;
  version?: string;
  executable?: string;
  /** It runs the daily check: absent from a daemon from before cns upgrade --auto. */
  upgradesItself?: boolean;
  /** It says mise is not on its PATH, so its checks cannot upgrade cns. */
  missesMise?: boolean;
}

/**
 * cns upgrade --auto status: whether it is on, then when the daemon checks, what keeps it from
 * acting here, and how its last check went. The first line is the one that says on or off.
 */
export function describeAuto(settings: AutoSettings | undefined, daemon: DaemonFacts, { hostname = os.hostname(), platform = process.platform } = {}): string[] {
  const here = `this device (${hostname})`;
  if (!settings?.enabled) return [`Auto-upgrade is off for ${here}. cns upgrade --auto on turns it on: its daemon then upgrades cns itself once a day, between ${WINDOW} here.`];
  const lines = [
    `Auto-upgrade is on for ${here}: its daemon upgrades cns itself, with the steps cns upgrade takes.`,
    `Checks:       once a day between ${WINDOW} here, or within an hour of waking once a day has passed since the last.`,
  ];
  const nix = installPath(daemon.executable ?? selfPath()) === "nix";
  if (nix) lines.push(`Nix manages cns here, so each check leaves it alone. ${nixSteps(platform)}`);
  if (!daemon.running) lines.push("No daemon runs here, so nothing checks: cns up starts it.");
  else if (!daemon.upgradesItself) lines.push(`The daemon runs ${describeVersion(daemon.version)}, which does not upgrade itself: cns daemon restart moves it onto this cns, ${CNS_VERSION}.`);
  else if (daemon.missesMise && !nix) lines.push(`No mise on the daemon's PATH, so its checks cannot upgrade cns. If mise installed cns here, ${misePathStep(platform)}.`);
  if (settings.heldBack) lines.push(`Held back:    cns ${settings.heldBack}, as the daemon did not come back on it after a restart. A newer release is tried; cns upgrade --auto on tries it again.`);
  if (settings.pending) lines.push(`Upgrading:    mise installed cns ${settings.pending.to} at ${localTime(settings.pending.at)}, and the daemon is restarting on it.`);
  lines.push(`Last check:   ${settings.last ? `${localTime(settings.last.at)}, ${describeRecord(settings.last)}` : "none yet."}`);
  // What a check kept can hold what mise printed: each character shows as itself.
  return lines.map(strictlyPrintable);
}
