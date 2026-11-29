import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { AuditLog } from "./audit.js";
import { daemonStatePath } from "./commands/daemon.js";
import { AUTO_OUTCOMES, installPath, MISE_TOOL, nixSteps, prepareUpgrade, reportLine, restartOn, type Device, type Outcome, type Place } from "./commands/upgrade.js";
import { errorMessage, strictlyPrintable } from "./errors.js";
import { settingFiles } from "./peer-files.js";
import { latestRelease } from "./releases.js";
import { selfInvocation, selfPath } from "./runtime.js";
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
/** The quiet window, local time: from 03:00, two hours. */
export const WINDOW_START_HOUR = 3;
export const WINDOW_MINUTES = 120;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A check in the window comes at least this long after the last one, so that a night has one at most. */
const MIN_GAP = 12 * HOUR;
/** How long the restart has to bring up a daemon on the new cns before the old one, still running, says it did not. */
export const RESTART_MS = 10 * MINUTE;
/** How the audit log names this device, which acts on its own: no paired device's name has a space. */
export const THIS_DEVICE = "this device";

export type AutoOutcome = (typeof AUTO_OUTCOMES)[number];
const version = z.string().refine((value) => reportedVersion(value) !== undefined, "not a version");
const note = z.string().max(4000);
const settingsSchema = z.object({
  enabled: z.boolean(),
  /** When it was turned on or off, in milliseconds since the epoch. */
  changedAt: z.number(),
  /** Picks each day's minute in the window, so that a fleet's devices do not ask GitHub at once. */
  seed: z.string().regex(/^[0-9a-f]{32}$/),
  /** The last check: when it began, how it ended, the cns it ran and the release it found, and what to run next. */
  last: z.object({ at: z.number(), outcome: z.enum(AUTO_OUTCOMES), from: version, to: version.optional(), reason: note.optional(), next: note.optional() }).optional(),
  /** The last time a check upgraded cns: when the daemon came back on the release. */
  lastUpgrade: z.object({ at: z.number(), from: version, to: version }).optional(),
  /** A check whose release mise installed, handed to the restart: the daemon that comes up next says how it went. */
  pending: z.object({ id: z.string().regex(/^[0-9a-f]{16}$/), at: z.number(), pid: z.int(), from: version, to: version, path: z.string().max(4096) }).optional(),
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

/** Turn it on or off for this device. Returns the setting and whether that changed it; off with nothing saved stays without a file. */
export function setAuto(enabled: boolean, now = Date.now()): { settings: AutoSettings | undefined; changed: boolean } {
  let changed = false;
  const settings = updateAuto((current) => {
    if ((current?.enabled ?? false) === enabled) return undefined;
    changed = true;
    return { ...current, enabled, changedAt: now, seed: current?.seed ?? randomBytes(16).toString("hex") };
  });
  return { settings, changed };
}

// The schedule. Times are local, as a person reads "between 03:00 and 05:00 here".
const pad = (value: number) => String(value).padStart(2, "0");
/** Local midnight, `days` after the day of `time`. */
function localDay(time: number, days = 0): Date {
  const date = new Date(time);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}
const at = (day: Date, minutes: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), WINDOW_START_HOUR, minutes).getTime();
/** A time as a person reads it here: 2026-11-30 03:41. */
export function localTime(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
/** The window's hours, as a person reads them. */
export const WINDOW = `${pad(WINDOW_START_HOUR)}:00 and ${pad(WINDOW_START_HOUR + Math.floor(WINDOW_MINUTES / 60))}:${pad(WINDOW_MINUTES % 60)}`;

/** The minute of `day`'s window at which a device with `seed` checks: another one each day, and on each device. */
export function slotOn(day: Date, seed: string): number {
  const minute = createHash("sha256").update(`${seed}:${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`).digest().readUInt32BE(0) % WINDOW_MINUTES;
  return at(day, minute);
}

/** The end of the window that `time` falls in; undefined outside one. */
function windowAround(time: number): number | undefined {
  const day = localDay(time);
  return time >= at(day, 0) && time < at(day, WINDOW_MINUTES) ? at(day, WINDOW_MINUTES) : undefined;
}

/**
 * When the next check is due, by the setting alone; undefined while it is off. It is the day's
 * minute in the window (slotOn), from the first window after it was turned on, at least MIN_GAP
 * after the last check, while that window lasts; or, for a device that was asleep then, once a day
 * has passed since the last check (or since it was turned on), but never inside a window, where
 * the day's minute is the time. A time already past means due now.
 */
export function nextAttempt(settings: AutoSettings | undefined, now: number): number | undefined {
  if (!settings?.enabled) return undefined;
  const last = settings.last?.at;
  let slot = Infinity;
  for (let days = 0; days <= 2 && slot === Infinity; days++) {
    const day = localDay(now, days);
    const minute = slotOn(day, settings.seed);
    if (at(day, WINDOW_MINUTES) > now && minute >= settings.changedAt && (last === undefined || minute - last >= MIN_GAP)) slot = minute;
  }
  const late = Math.max((last ?? settings.changedAt) + DAY, now);
  return Math.min(slot, windowAround(late) ?? late);
}

// Finding mise. A service's daemon has the service's PATH, which may not hold it.
/** Where mise is, and how cns found it there. */
export interface FoundMise { path: string; via: "PATH" | "login shell" | "usual place" }

/** What findMise looks at, which tests replace. */
export interface MiseSearch {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  user: string;
  /** The user's login shell, such as /bin/zsh. */
  shell: string | undefined;
  /** The file `name` is on `PATH`, as a shell finds it, with Windows's extensions. */
  which(name: string, PATH: string): string | undefined;
  /** It is a file this user can run. */
  runs(file: string): boolean;
  /** What `shell -l -c 'command -v mise'` prints, within ten seconds. */
  login(shell: string): Promise<string>;
}

/** The PATH variable's name in `env`: Path on Windows, as Windows keeps it. */
const pathKey = (env: NodeJS.ProcessEnv) => Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";

async function loginShellSays(shell: string): Promise<string> {
  return await new Promise((resolve) => {
    let output = "";
    // stdin closed: a profile that asks for something gets nothing, and ten seconds at most.
    const child = spawn(shell, ["-l", "-c", "command -v mise"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    const timer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); } }, 10_000);
    child.stdout!.on("data", (data: Buffer) => { if (output.length < 65536) output += data.toString("utf8"); });
    child.once("error", () => { clearTimeout(timer); resolve(""); });
    child.once("close", () => { clearTimeout(timer); resolve(output); });
  });
}

export const miseSearch = (): MiseSearch => ({
  env: process.env, platform: process.platform, home: os.homedir(),
  user: (() => { try { return os.userInfo().username; } catch { return process.env.USER ?? ""; } })(),
  shell: (() => { try { return process.env.SHELL || os.userInfo().shell || undefined; } catch { return process.env.SHELL || undefined; } })(),
  which: (name, PATH) => Bun.which(name, { PATH }) ?? undefined,
  runs(file) {
    try {
      if (!statSync(file).isFile()) return false;
      if (process.platform !== "win32") accessSync(file, constants.X_OK);
      return true;
    } catch { return false; }
  },
  login: loginShellSays,
});

/** Where mise's installers and package managers put it, for a daemon whose PATH and login shell have none. */
export function usualMisePlaces({ env, platform, home, user }: Pick<MiseSearch, "env" | "platform" | "home" | "user">): string[] {
  const own = env.MISE_INSTALL_PATH && (platform === "win32" ? path.win32 : path.posix).isAbsolute(env.MISE_INSTALL_PATH) ? [env.MISE_INSTALL_PATH] : [];
  if (platform === "win32") {
    const join = path.win32.join;
    const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return [...own, join(local, "Microsoft", "WinGet", "Links", "mise.exe"), join(home, "scoop", "shims", "mise.exe"),
      join(env.ProgramData ?? "C:\\ProgramData", "chocolatey", "bin", "mise.exe"), join(home, ".cargo", "bin", "mise.exe"), join(local, "mise", "bin", "mise.exe")];
  }
  const join = path.posix.join;
  return [
    // mise's installer (curl https://mise.run | sh), Homebrew on Apple silicon and Intel, Linuxbrew, cargo, Nix profiles, distribution packages.
    ...own, join(home, ".local", "bin", "mise"), "/opt/homebrew/bin/mise", "/usr/local/bin/mise", "/home/linuxbrew/.linuxbrew/bin/mise", join(home, ".cargo", "bin", "mise"),
    join(home, ".nix-profile", "bin", "mise"), ...user ? [`/etc/profiles/per-user/${user}/bin/mise`] : [], "/run/current-system/sw/bin/mise", "/usr/bin/mise", "/snap/bin/mise",
  ];
}

/**
 * Find mise as cns upgrade does on a paired device, on the daemon's PATH; else as a login shell
 * would (bash, zsh, ksh, dash, sh or fish, as the user's shell), else where mise's installers and
 * package managers put it. Undefined when none is there, which the check records with what to run.
 */
export async function findMise(search: MiseSearch = miseSearch()): Promise<FoundMise | undefined> {
  const onPath = search.which("mise", search.env[pathKey(search.env)] ?? "");
  if (onPath) return { path: onPath, via: "PATH" };
  const absolute = (file: string) => (search.platform === "win32" ? path.win32 : path.posix).isAbsolute(file);
  const shell = search.shell;
  if (search.platform !== "win32" && shell && absolute(shell) && /^(ba|z|k|da|fi)?sh$|^fish$/.test(path.posix.basename(shell))) {
    const said = (await search.login(shell).catch(() => "")).trim().split(/\r?\n/).pop()?.trim();
    if (said && absolute(said) && !/[\u0000-\u001f\u007f-\u009f]/.test(said) && search.runs(said)) return { path: said, via: "login shell" };
  }
  const usual = usualMisePlaces(search).find((file) => search.runs(file));
  return usual ? { path: usual, via: "usual place" } : undefined;
}

/**
 * This device, for the steps cns upgrade takes: its commands run in the shell its paired devices'
 * commands get (ShellApi), with mise's directory first on PATH when the daemon's PATH lacks it, as
 * a login shell would have it, so that `mise` is the one found; its daemon's own cns runs them, with
 * the daemon's state file when that is not the default one.
 */
export function localDevice(mise: FoundMise, state: string, env: NodeJS.ProcessEnv = process.env): Device {
  const key = pathKey(env);
  const extra = mise.via === "PATH" ? undefined : { [key]: [path.dirname(mise.path), env[key]].filter(Boolean).join(path.delimiter) };
  const shell = new ShellApi();
  const { file, args } = selfInvocation([]);
  return {
    platform: process.platform, shell: process.platform === "win32" ? "PowerShell" : "Bash", version: CNS_VERSION,
    cns: [file, ...args],
    daemonArgs: path.resolve(state) === daemonStatePath() ? [] : ["--state", path.resolve(state)],
    async run(command, timeoutMs) {
      const result = await shell.run(command, { timeoutMs, ...extra ? { env: extra } : {} });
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
    default: return { outcome: "failed", from, to, reason: reportLine(outcome), next: "cns upgrade --auto status shows the next check." };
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
  findMise(): Promise<FoundMise | undefined>;
  device(mise: FoundMise, state: string): Device;
  /** The cns this daemon runs, and its executable. */
  version: string;
  executable: string;
  pid: number;
  platform: NodeJS.Platform;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

const iso = (time: number) => new Date(time).toISOString();

/**
 * The daemon's daily check: start() when the daemon is up, stop() when it stops. It reads the
 * setting at each look at the clock, so cns upgrade --auto on or off takes effect within the hour
 * without a restart. One check at a time, and at most one per MIN_GAP in a daemon's life, even
 * when the setting cannot be saved.
 */
export class AutoUpgrader {
  #host: AutoHost;
  #parts: AutoParts;
  #timer: unknown;
  #busy: Promise<void> | undefined;
  #attemptedAt: number | undefined;
  #stopped = false;
  #unreadable: string | undefined;

  constructor(host: AutoHost, parts: Partial<AutoParts> = {}) {
    this.#host = host;
    this.#parts = {
      now: Date.now, random: Math.random, latest: () => latestRelease(), findMise: () => findMise(), device: localDevice,
      version: CNS_VERSION, executable: selfPath(), pid: process.pid, platform: process.platform,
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

  /** When to look next: the next check, not before a restart under way has had its time or MIN_GAP after this daemon's last check, and within the hour. */
  #due(settings: AutoSettings | undefined, now: number): number | undefined {
    let next = nextAttempt(settings, now);
    if (next === undefined) return undefined;
    if (settings?.pending) next = Math.max(next, settings.pending.at + RESTART_MS);
    if (this.#attemptedAt !== undefined) next = Math.max(next, this.#attemptedAt + MIN_GAP);
    return next;
  }

  #arm(ms: number): void {
    if (this.#stopped) return;
    this.#timer = this.#parts.setTimer(() => {
      void this.check().catch((error: unknown) => this.#host.say(`Auto-upgrade: ${errorMessage(error)}`)).finally(() => {
        const now = this.#parts.now();
        const next = this.#due(this.#read(), now);
        // A timer counts only while the device is awake: looking hourly finds a day passed soon after it wakes.
        this.#arm(next === undefined ? HOUR : Math.min(HOUR, Math.max(MINUTE, next - now)));
      });
    }, ms);
  }

  /** Look at the clock: run the check when one is due and none is under way; resolves when it ends. */
  async check(): Promise<void> {
    if (this.#busy) return await this.#busy;
    if (this.#stopped) return;
    const now = this.#parts.now();
    let settings = this.#read();
    // A restart that never came: this daemon, or one before it, is still the one that runs.
    if (settings?.pending && now >= settings.pending.at + RESTART_MS) {
      const { pending } = settings;
      const log = path.join(path.dirname(path.resolve(this.#host.state)), "restart.log");
      this.#finish(pending.at, {
        outcome: "failed", from: pending.from, to: pending.to,
        reason: `mise installed cns ${pending.to} (${pending.path}), but the daemon did not restart on it within ${RESTART_MS / MINUTE} minutes`,
        next: `${log} says what happened. Run ${pending.path} daemon restart to restart it on the new cns.`,
      }, pending.id);
      settings = this.#read();
    }
    const due = this.#due(settings, now);
    if (!settings || due === undefined || due > now) return;
    this.#busy = this.#attempt(now).finally(() => { this.#busy = undefined; });
    await this.#busy;
  }

  /** Once the daemon is up: the restart a check handed off has brought up this daemon, on the release or not. */
  #settle(): void {
    const pending = this.#read()?.pending;
    if (!pending) return;
    const { version } = this.#parts;
    if (version === pending.to) { this.#finish(pending.at, { outcome: "upgraded", from: pending.from, to: pending.to }, pending.id); return; }
    this.#finish(pending.at, {
      outcome: "failed", from: pending.from, to: pending.to,
      reason: `mise installed cns ${pending.to} (${pending.path}), but the daemon came back on ${describeVersion(version)}`,
      next: `Run ${pending.path} status, which says how to restart the daemon on it.`,
    }, pending.id);
  }

  /** One check: learn the latest release and, when it is newer, upgrade to it with the steps cns upgrade takes. */
  async #attempt(started: number): Promise<void> {
    this.#attemptedAt = started;
    const { version: from, executable } = this.#parts;
    let target: string;
    try { target = await this.#parts.latest(); }
    catch (error) {
      this.#finish(started, { outcome: "failed", from, reason: `cannot learn the latest cns release (${errorMessage(error)})`, next: "It asks again the next day; this device must reach api.github.com for it. cns upgrade --auto status shows how that went." });
      return;
    }
    if (compareVersions(from, target) >= 0) { this.#finish(started, { outcome: "current", from, to: target }); return; }
    // The daemon knows what it runs: Nix's is never handed to mise, and no shell is asked for mise.
    if (installPath(executable) === "nix") {
      this.#finish(started, { outcome: "left alone", from, to: target, reason: "Nix manages cns here", next: nixSteps(this.#parts.platform) });
      return;
    }
    const mise = await this.#parts.findMise().catch(() => undefined);
    if (!mise) {
      this.#finish(started, {
        outcome: "failed", from, to: target, reason: "mise not found: none is on the daemon's PATH or a login shell's, nor where mise's installers put it",
        next: `If mise installed cns here, run cns up --install in a shell where mise runs, which gives the daemon's service that shell's PATH, or upgrade by hand: mise use -g ${MISE_TOOL}@${target}, then cns daemon restart. If cns came another way, upgrade it that way, or run cns upgrade --auto off.`,
      });
      return;
    }
    this.#host.say(`Auto-upgrade: cns ${target} is out; upgrading cns ${from} to it with mise (${mise.path}, from the ${mise.via === "usual place" ? "place its installer uses" : mise.via}).`);
    // Its daemon's version is this one's: the daemon runs this check.
    const device: Device = { ...this.#parts.device(mise, this.#host.state), version: from };
    try {
      const ready = await prepareUpgrade(THIS_DEVICE, device, target, {}, HERE);
      if (ready.result !== "ready") { this.#finish(started, recordOf(ready, from, target)); return; }
      // Kept before the restart, which ends this daemon: the daemon that comes up next says how it went.
      const id = randomBytes(8).toString("hex");
      try { updateAuto((current) => current && { ...current, pending: { id, at: started, pid: this.#parts.pid, from, to: ready.to, path: ready.path } }); }
      catch (error) {
        this.#finish(started, { outcome: "failed", from, to: ready.to, reason: `mise installed cns ${ready.to} (${ready.path}), but cns cannot save that it restarts on it (${errorMessage(error)})`, next: `Run ${ready.path} daemon restart.` });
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

  /** Keep how a check ended, in the setting, the audit log and the daemon's log; a check handed to the restart (`id`) ends that. */
  #finish(started: number, record: AutoRecord, id?: string): void {
    const now = this.#parts.now();
    const last = { at: started, ...record };
    try {
      updateAuto((current) => current && {
        ...current, last, pending: undefined,
        ...record.outcome === "upgraded" && record.to ? { lastUpgrade: { at: now, from: record.from, to: record.to } } : {},
      });
    } catch (error) { this.#host.say(`Auto-upgrade: cannot save how the check went (${errorMessage(error)}).`); }
    const moved = record.to !== undefined && record.outcome !== "current";
    this.#host.audit({
      start: iso(started), end: iso(now), ...id ? { id } : {}, peer: THIS_DEVICE, fingerprint: null, action: "upgrade",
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
export function autoJson(now = Date.now()): Record<string, unknown> {
  let settings: AutoSettings | undefined;
  try { settings = readAuto(); } catch (error) { return { enabled: false, error: errorMessage(error) }; }
  const next = nextAttempt(settings, now);
  const { last, lastUpgrade, pending } = settings ?? {};
  return {
    enabled: settings?.enabled === true,
    changedAt: settings ? iso(settings.changedAt) : null,
    next: next === undefined ? null : iso(Math.max(next, now)),
    last: last ? { at: iso(last.at), outcome: last.outcome, from: last.from, to: last.to ?? null, reason: last.reason ?? null, next: last.next ?? null } : null,
    lastUpgrade: lastUpgrade ? { at: iso(lastUpgrade.at), from: lastUpgrade.from, to: lastUpgrade.to } : null,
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
}

/** cns upgrade --auto status: the setting, whether the daemon here acts on it, the next check and how the last ones went. */
export function describeAuto(settings: AutoSettings | undefined, daemon: DaemonFacts, { now = Date.now(), hostname = os.hostname(), platform = process.platform } = {}): string[] {
  const here = `this device (${hostname})`;
  if (!settings?.enabled) {
    const lines = [`Auto-upgrade is off for ${here}${settings ? ` since ${localTime(settings.changedAt)}` : ""}. cns upgrade --auto on turns it on: its daemon then upgrades cns itself once a day, between ${WINDOW} here.`];
    if (settings?.lastUpgrade) lines.push(`Last upgrade: ${localTime(settings.lastUpgrade.at)}, from cns ${settings.lastUpgrade.from} to ${settings.lastUpgrade.to}.`);
    return lines.map(strictlyPrintable);
  }
  const lines = [`Auto-upgrade is on for ${here} since ${localTime(settings.changedAt)}: its daemon upgrades cns itself once a day, with the steps cns upgrade takes.`];
  const executable = daemon.executable ?? selfPath();
  if (installPath(executable) === "nix") lines.push(`Nix manages cns here, so each check leaves it alone. ${nixSteps(platform)}`);
  if (!daemon.running) lines.push("No daemon runs here, so nothing checks: cns up starts it.");
  else if (!daemon.upgradesItself) lines.push(`The daemon runs ${describeVersion(daemon.version)}, which does not upgrade itself: cns daemon restart moves it onto this cns, ${CNS_VERSION}.`);
  if (settings.pending) lines.push(`Upgrading:    mise installed cns ${settings.pending.to} at ${localTime(settings.pending.at)}, and the daemon is restarting on it.`);
  const next = nextAttempt(settings, now);
  if (next !== undefined) {
    lines.push(`Next check:   ${next <= now ? "within the hour" : `around ${localTime(next)}`}. Each day's check comes at a minute picked between ${WINDOW} here; a device asleep then checks within an hour of waking, once a day has passed since its last check.`);
  }
  lines.push(`Last check:   ${settings.last ? `${localTime(settings.last.at)}, ${describeRecord(settings.last)}` : "none yet."}`);
  lines.push(`Last upgrade: ${settings.lastUpgrade ? `${localTime(settings.lastUpgrade.at)}, from cns ${settings.lastUpgrade.from} to ${settings.lastUpgrade.to}.` : "none yet."}`);
  lines.push("cns audit lists each check and how it went, as the action upgrade.");
  // What a check kept can hold what mise printed: each character shows as itself.
  return lines.map(strictlyPrintable);
}
