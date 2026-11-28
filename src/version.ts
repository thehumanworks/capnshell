import manifest from "../package.json" with { type: "json" };
import type { ServiceKind } from "./service.js";

/** This cns's version, from package.json. */
export const CNS_VERSION: string = manifest.version;

/** What a version another device or process reports must look like to be shown: 1.4.0, or 1.4.0-rc.1. */
const VERSION_PATTERN = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z.+-]{1,40})?$/;

/** A version another device or process reported, if it is one. Anything else is dropped rather than shown. */
export function reportedVersion(value: unknown): string | undefined {
  return typeof value === "string" && VERSION_PATTERN.test(value) ? value : undefined;
}

/**
 * Order two versions by major, minor and patch: negative when `a` is older than `b`. A prerelease,
 * such as 2.9.0-rc.1, comes before its release; two prereleases of one release, and build
 * metadata such as +abc, are not told apart.
 */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.split(/[-+]/, 1)[0]!.split(".").map(Number);
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return difference;
  }
  const prerelease = (version: string) => /^[^+]*-/.test(version) ? 1 : 0;
  return prerelease(b) - prerelease(a);
}

/**
 * How another cns compares with this one: `same`, `older`, `newer`, or `unknown` for a cns too old
 * to report its version, which is older than any that does.
 */
export type VersionOrder = "same" | "older" | "newer" | "unknown";

export function versionOrder(other: string | undefined, own = CNS_VERSION): VersionOrder {
  if (other === undefined) return "unknown";
  const order = compareVersions(other, own);
  return order < 0 ? "older" : order > 0 ? "newer" : "same";
}

/** A version for people: `cns 1.4.0`, or what is known about one that was not reported. */
export function describeVersion(version: string | undefined): string {
  return version === undefined ? "a cns too old to report its version" : `cns ${version}`;
}

/** What the running daemon says about itself, for comparing it with this cns. */
export interface DaemonBuild {
  /** Absent for a daemon too old to report it. */
  version?: string;
  /** The executable it runs, or the script for one run from source. */
  executable?: string;
}

/** How to get the daemon onto this cns's version, from restartAdvice. */
export interface DriftFacts {
  daemon: DaemonBuild;
  /** This cns: its version and executable. */
  self: { version: string; executable: string };
  /** What to run so the daemon runs this cns; see restartAdvice. */
  advice: string;
  /** For a newer daemon: the command that shows which cns a shell runs. */
  which: string;
}

/**
 * A warning when the running daemon is not this cns's version, saying what that means and what to
 * run; undefined when it is the same version. A daemon keeps the executable it started with, so an
 * upgrade only reaches paired devices and commands that go through the daemon once it restarts.
 */
export function daemonDrift(facts: DriftFacts): string | undefined {
  const version = reportedVersion(facts.daemon.version);
  const order = versionOrder(version, facts.self.version);
  if (order === "same") return undefined;
  const running = `${describeVersion(version)}${facts.daemon.executable ? ` (${facts.daemon.executable})` : ""}`;
  if (order === "newer") {
    return `The daemon runs ${running}, newer than this cns ${facts.self.version} (${facts.self.executable}). ` +
      `An older cns may come first on PATH: ${facts.which} shows which one a shell runs.`;
  }
  return `The daemon runs ${running}, but this cns is ${facts.self.version} (${facts.self.executable}), ` +
    `so paired devices and commands that use the daemon get the older one. ${facts.advice}`;
}

/** What is known about how the daemon is run, for restartAdvice. */
export interface RestartFacts {
  /** The daemon runs under a service manager (`cns daemon --service`); undefined for a daemon too old to say. */
  service?: boolean;
  /** The service `cns up --install` or Home Manager installed for this daemon's state file, if there is one. */
  installed?: {
    kind: ServiceKind;
    /** Its file is a link into the Nix store: Home Manager owns it, so cns must not rewrite it. */
    managedByNix: boolean;
    /** It runs this cns's executable. */
    runsThis: boolean;
    /** systemd drop-ins whose ExecStart runs another cns, whatever the unit file says; see serviceOverrides. */
    overrides?: string[];
    /** systemd has not loaded its files as they are now, so a restart runs what it loaded before; see serviceOverrides. */
    reload?: boolean;
  };
  /** The daemon's named sessions outlive a restart (DaemonStatus.keepsSessions). */
  keepsSessions?: boolean;
  /** The daemon keeps them itself, since its holders' socket paths would be too long (socketsTooLong). */
  longSocketPaths?: boolean;
  platform: NodeJS.Platform;
}

/** Restarting a daemon from before holders (held-sessions.ts) ends the named sessions it holds, which nothing brings back. */
const SESSIONS_END = "Restarting ends the named sessions it holds.";

/**
 * Why a daemon that says its named sessions do not outlive it ends them, and what would keep them;
 * undefined for one that keeps them, one too old to say, and on Windows, where nothing does.
 */
export function sessionsHint(facts: Omit<RestartFacts, "installed"> & { installed?: Pick<NonNullable<RestartFacts["installed"]>, "kind" | "managedByNix"> }): string | undefined {
  if (facts.keepsSessions !== false || facts.platform === "win32") return undefined;
  if (facts.longSocketPaths) return "Their sockets' paths would be too long for them to outlive it: a shorter --state path keeps them running.";
  if (!facts.service) return undefined;
  // A unit without KillMode=process, as older releases of cns and its Nix modules wrote, stops every process the daemon started.
  const { installed } = facts;
  if (installed?.kind === "systemd" && !installed.managedByNix) return "Its systemd unit, from an older cns, stops them with the daemon: cns up --install writes it again, so that they keep running.";
  if (installed?.managedByNix) return "Its systemd unit, from an older Home Manager configuration, stops them with the daemon: switching to one with this cns (home-manager switch) keeps them running.";
  return "Its service stops them with the daemon: a unit with KillMode=process, as the NixOS module of this cns has, keeps them running.";
}

/** What to run so that the daemon runs this cns: restart it, reinstall its service, or update the configuration that owns it. */
export function restartAdvice(facts: RestartFacts): string {
  const { installed } = facts;
  const hint = sessionsHint(facts);
  const ends = facts.keepsSessions ? "" : ` ${SESSIONS_END}${hint ? ` ${hint}` : ""}`;
  const overrides = installed?.overrides ?? [];
  if (overrides.length) {
    // Checked first: neither a restart nor a new unit file gets past a drop-in that replaces the command.
    const [these, replace, its] = overrides.length === 1 ? ["The drop-in", "replaces", "it sets"] : ["The drop-ins", "replace", "they set"];
    return `${these} ${overrides.join(", ")} ${replace} the service's command with another cns, so every restart brings that one back. ` +
      `Run: rm ${overrides.map(shellQuote).join(" ")} && systemctl --user daemon-reload && cns daemon restart (if ${its} more than ExecStart, delete only the ExecStart lines instead of rm).${ends}`;
  }
  // A drop-in deleted, or a unit edited, since systemd loaded them: its restart runs the old command until it loads them again.
  if (installed?.reload) return `systemd has not loaded the service's files as they are now, so a restart runs the command it loaded before. Run: systemctl --user daemon-reload && cns daemon restart.${ends}`;
  if (installed?.managedByNix) {
    const check = installed.kind === "systemd" ? " If it still runs the old one afterwards, systemctl --user cat cns shows what overrides it." : "";
    return installed.runsThis
      ? `Home Manager's service already names this cns; restart it: cns daemon restart.${ends}${check}`
      : `Home Manager owns its service: switch to a configuration with this cns (home-manager switch), which restarts it.${ends}${check}`;
  }
  if (installed) {
    return installed.runsThis
      ? `Restart it: cns daemon restart.${ends}`
      : `Its service runs another executable: run cns up --install with this cns, which points the service here and restarts it.${ends}`;
  }
  if (facts.service) {
    const example = facts.platform === "linux" ? ", such as sudo systemctl restart cns for the NixOS module" : "";
    return `A service manager cns did not install runs it: update cns there and restart it${example}.${ends}`;
  }
  if (facts.service === undefined) return `Restart it: cns daemon restart, or restart the service that runs it.${ends}`;
  return `Restart it: cns daemon restart.${ends}`;
}

/** One word for a POSIX shell, single-quoted, so that pasting it runs nothing and expands nothing. */
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** What the running daemon says of itself, and what a daemon started here now would have, for restartFixes. */
export interface RestartSides {
  daemon: { version?: string; sessions?: string[]; key?: string; relay?: string };
  /** The identity file's key, the relay CNS_RELAY gives now and this cns's version. */
  here: { key?: string; relay?: string; version?: string };
}

/**
 * Whether cns doctor --fix may run cns daemon restart: the daemon runs an older cns, with the
 * identity and relay a daemon started here now would have, so that the restart changes only its
 * cns; the restart starts this one (detached, or through a service that runs this cns, with no
 * drop-in in the way and its files loaded as they are); and it ends no named session. Anything
 * else restartAdvice leaves to a person.
 */
export function restartFixes(facts: RestartFacts, { daemon, here }: RestartSides): boolean {
  if (versionOrder(daemon.version, here.version ?? CNS_VERSION) !== "older" || facts.service === undefined) return false;
  // A restart loads the identity file and this command's CNS_RELAY: never a new identity, another one or another relay.
  if (daemon.key === undefined || daemon.key !== here.key || daemon.relay !== here.relay) return false;
  if (!facts.keepsSessions && daemon.sessions?.length !== 0) return false;
  const { installed } = facts;
  return installed ? installed.runsThis && !installed.overrides?.length && !installed.reload : !facts.service;
}

/**
 * What cns peers says about the online devices that run an older cns than this one, or than the
 * latest release when that is known and newer, and the command that upgrades them.
 */
export function behindHint(online: readonly { name: string; version?: string }[], latest?: string, own = CNS_VERSION): string[] {
  const newest = latest !== undefined && compareVersions(latest, own) > 0 ? latest : own;
  const behind = online.filter((device) => ["older", "unknown"].includes(versionOrder(device.version, newest)));
  const lines: string[] = [];
  if (behind.length) {
    const than = newest === own ? `this device's ${own}` : `the latest release, ${newest}`;
    const upgrades = behind.length === 1 ? `${behind[0]!.name} upgrades it` : "--all upgrades them";
    lines.push(`Older cns than ${than}: ${behind.map((device) => `${device.name} (${device.version ?? "too old to report its version"})`).join(", ")}. cns upgrade ${upgrades}; add --dry-run to see how first.`);
  }
  if (newest !== own) lines.push(`This device runs cns ${own}, older than the latest release, ${newest}.`);
  return lines;
}
