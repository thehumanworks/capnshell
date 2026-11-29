import { z } from "zod";
import { authExitCode } from "../auth.js";
import { errorMessage, printable, strictlyPrintable } from "../errors.js";
import { explainDenial, getPeer, reachablePeers, resolvePeer, type PeerEntry } from "../peers.js";
import { latestRelease } from "../releases.js";
import type { RunResult } from "../shell.js";
import { plain } from "../terminal.js";
import { CNS_VERSION, compareVersions, describeVersion, reportedVersion } from "../version.js";
import { connectDevice, type DeviceConnection } from "./connect-device.js";

/**
 * `cns upgrade`: upgrade cns on paired devices from here, each through the shell grant it gives
 * this device, with the commands cns run would run there: mise installs the release, then the
 * new cns restarts the daemon through the restart worker, as `cns daemon restart` does, so that
 * no device is left without a daemon. Nix and unknown installs are left alone, with what to run,
 * and so is a daemon whose named sessions the restart would end, unless --end-sessions: one whose
 * sessions run in holders of their own (held-sessions.ts) keeps them, so it is upgraded.
 */

/** The mise tool that installs cns from its GitHub releases. */
export const MISE_TOOL = "github:thehumanworks/capnshell";

/** How cns came to a device, as the path of the executable its daemon runs tells it alone. */
export type InstallPath = "mise" | "nix" | "unknown";

export function installPath(executable: string | undefined): InstallPath {
  if (executable === undefined) return "unknown";
  if (executable.startsWith("/nix/store/")) return "nix";
  // mise keeps each version of MISE_TOOL in installs/github-thehumanworks-capnshell/VERSION, wherever its data directory is.
  return /[\\/]installs[\\/]github-thehumanworks-capnshell[\\/]/i.test(executable) ? "mise" : "unknown";
}

/**
 * A tool's name as mise's config gives it, which goes on the device's command line: a letter or a
 * digit, then letters, digits and the separators mise allows (- _ . : /). Never a space, a quote,
 * an @, or a leading dash that mise would read as an option.
 */
export function toolName(value: string): string | undefined {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value) ? value : undefined;
}

/**
 * What `mise ls --installed --json` prints, as far as the upgrade reads it: each tool's installed
 * versions, by the name mise's config gives the tool, each with the config that asks for it, if any.
 */
const listingSchema = z.record(z.string(), z.array(z.object({ install_path: z.string(), source: z.unknown().optional() })));
type Listing = z.infer<typeof listingSchema>;

/** What `mise tool NAME --json` says the tool's backend is: github:OWNER/REPO, through any tool alias. */
const toolSchema = z.object({ backend: z.string().max(1000) });

const parsed = <T>(schema: z.ZodType<T>, text: string): T | undefined => { try { return schema.parse(JSON.parse(text)); } catch { return undefined; } };

/** Where mise keeps the versions of the tool it names `name`: installs/ and the name in kebab case, for a name with no capitals. */
function toolDirectory(name: string): string | undefined {
  return /^[a-z0-9._:/-]+$/.test(name) ? name.split(/[^a-z0-9]+/).filter(Boolean).join("-") : undefined;
}

/**
 * The names of the tools in `listing` that installed the cns at `executable` on a `platform`
 * device: the tool whose installation holds it, else one whose directory under installs/ does, as
 * a version link there does (mise's identity layout, on Windows) or a version mise has since
 * removed. Windows paths are compared with either slash and in any case.
 */
export function miseToolsHolding(listing: Listing, executable: string, platform: NodeJS.Platform): string[] {
  const windows = platform === "win32";
  const key = (file: string) => {
    const forward = windows ? file.replace(/^\\\\\?\\/, "").replaceAll("\\", "/") : file;
    return (windows ? forward.toLowerCase() : forward).replace(/\/+$/, "");
  };
  const file = key(executable);
  // A path from the root, at least two directories down: never one that holds everything.
  const holds = (directory: string) => /^(\/|[a-z]:\/)[^/]+\/[^/]/i.test(`${key(directory)}/`) && file.startsWith(`${key(directory)}/`);
  const inside = Object.entries(listing).filter(([, versions]) => versions.some((version) => holds(version.install_path))).map(([name]) => name);
  if (inside.length) return inside;
  return [...new Set([...Object.keys(listing), MISE_TOOL])].filter((name) => {
    const directory = toolDirectory(name);
    return directory !== undefined && file.includes(`/installs/${directory}/`);
  });
}

type Shell = "Bash" | "PowerShell";

/** One word for the device's shell, in single quotes, inside which Bash and PowerShell read nothing. */
export function shellWord(word: string, shell: Shell): string {
  if (/[\u0000-\u001f\u007f-\u009f]/.test(word)) throw new Error(`${printable(word)} holds control characters, which cannot go on a command line.`);
  // PowerShell also ends a string at the typographic single quotes; doubling escapes each.
  return shell === "Bash" ? `'${word.replaceAll("'", "'\\''")}'` : `'${word.replace(/['‘-‛]/g, "$&$&")}'`;
}

/**
 * The command line that runs `program` on the device and exits with its status. PowerShell would
 * exit 1 for any failure, and 0 for a program it did not find, which this makes 127 as in Bash.
 */
export function commandLine(shell: Shell, program: string, args: string[]): string {
  const line = [program, ...args].join(" ");
  return shell === "Bash" ? line : `& ${line}; if ($null -eq $LASTEXITCODE) { exit 127 }; exit $LASTEXITCODE`;
}

/** What `cns status --json` says, as far as the upgrade reads it. */
const statusSchema = z.object({
  version: z.unknown().transform((value) => reportedVersion(value)),
  daemon: z.object({
    executable: z.string().max(4096).nullish(),
    // Absent from a cns too old to report them, whose daemon cannot say which named sessions a restart would end.
    sessions: z.array(z.string().max(200)).max(1000).nullish(),
    // Its named sessions outlive a restart; absent from a cns from before they did.
    keepsSessions: z.boolean().nullish(),
  }).nullish(),
  // Absent from a cns too old to report it, which cannot say whether its service runs another one.
  service: z.object({ managedByNix: z.boolean(), runsThis: z.boolean() }).nullish(),
  // Whether its daemon upgrades itself, and when it last did (auto-upgrade.ts); absent from a cns from before it could.
  autoUpgrade: z.unknown().optional().transform((value) => autoSummary(value)),
});

export function statusFacts(text: string): z.infer<typeof statusSchema> | undefined {
  try { return statusSchema.parse(JSON.parse(text)); } catch { return undefined; }
}

/** How a daily check ended, as `cns status --json` names it under autoUpgrade (auto-upgrade.ts). */
export const AUTO_OUTCOMES = ["upgraded", "current", "skipped", "left alone", "failed"] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}T/).transform((value) => value.slice(0, 10));
/** What the dry run reads of autoUpgrade in another device's `cns status --json`: the rest is for people there. */
const autoSchema = z.object({
  enabled: z.boolean(),
  last: z.object({ at: day, outcome: z.enum(AUTO_OUTCOMES) }).nullish().catch(undefined),
  lastUpgrade: z.object({ at: day, to: z.unknown().transform((value) => reportedVersion(value)) }).nullish().catch(undefined),
});

/**
 * One sentence on whether a device's daemon upgrades itself and when it last did, from autoUpgrade
 * in its `cns status --json`; undefined from a cns too old to say. Only dates, versions and words
 * from a fixed list are taken from the device.
 */
export function autoSummary(value: unknown): string | undefined {
  const parsed = autoSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { enabled, last, lastUpgrade } = parsed.data;
  if (!enabled) return "Auto-upgrade: off.";
  const upgraded = lastUpgrade ? `last upgraded itself on ${lastUpgrade.at}${lastUpgrade.to ? `, to ${lastUpgrade.to}` : ""}` : "has not upgraded itself yet";
  const checked = last && last.outcome !== "upgraded" && last.outcome !== "current" ? `; its last check, on ${last.at}, ${last.outcome === "failed" ? "failed" : `was ${last.outcome === "skipped" ? "skipped" : "left alone"}`}` : "";
  return `Auto-upgrade: on, ${upgraded}${checked}.`;
}

/**
 * Where the steps run, for what a report says and what it says to run next: a paired device,
 * through the shell grant it gives this one, or this device, whose daemon upgrades itself
 * (auto-upgrade.ts) with the same steps.
 */
export interface Place {
  /** "there", or "here". */
  there: string;
  There: string;
  /** Whose daemon: "its daemon", or "the daemon". */
  daemon: string;
  /** Whose cns the daemon runs: "its cns", or "the daemon's cns". */
  cns: string;
  /** How to restart the daemon there by hand, as the end of a sentence. */
  restart: string;
  /** What to do so that the upgrade runs again, once its config is fixed. */
  again: string;
  /** What a daemon whose restart would end named sessions needs: `named`, the sessions are known, else it is too old to say. */
  sessions(named: boolean): string;
}

const RESTART_THERE = "then restart its daemon on it (cns status there says how)";

/** A paired device, as cns upgrade NAME reaches it. */
export function pairedDevice(name: string): Place {
  return {
    there: "there", There: "There", daemon: "its daemon", cns: "its cns", restart: RESTART_THERE, again: `run cns upgrade ${name} again`,
    sessions: (named) => named ? `To end them and upgrade, run cns upgrade ${name} --end-sessions.` : `To end any and upgrade, run cns upgrade ${name} --end-sessions. Once is enough: the new cns names its sessions.`,
  };
}

/** The path `mise which` prints: absolute, on one line. */
function executablePath(text: string): string | undefined {
  const line = text.trim().split(/\r?\n/).pop()?.trim();
  return line && /^(\/|[A-Za-z]:[\\/])/.test(line) && !/[\u0000-\u001f\u007f-\u009f]/.test(line) ? line : undefined;
}

/**
 * A paired device as each step reaches it: over its shell grant, as cns run does; or this device,
 * for its daemon's daily check, in the shell its paired devices' commands get (auto-upgrade.ts).
 */
export interface Device {
  platform: NodeJS.Platform;
  shell: Shell;
  /** Its daemon's version, as the link's handshake reports it. */
  version?: string;
  /** The words that run the daemon's own cns, for this device; else the cns its daemon's PATH finds there. */
  cns?: string[];
  /** What tells cns status, cns daemon restart and cns up --install there which daemon: --state and its file, for one not at the default. */
  daemonArgs?: string[];
  run(command: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }>;
  close(): void;
}

export type Reach = (name: string) => Promise<Device>;

/** What became of one device, or for --dry-run, what would; with --dry-run, also whether it upgrades itself (autoSummary). */
export type Outcome = (
  | { device: string; result: "upgraded"; from?: string; to: string }
  | { device: string; result: "current"; version: string }
  /** Left for a person to act on: Nix, an install cns cannot tell, a refused grant, or named sessions (`sessions`). */
  | { device: string; result: "manual"; reason: string; next: string; sessions?: true }
  /** A step failed there. */
  | { device: string; result: "failed"; reason: string; next: string }
  | { device: string; result: "unreachable"; reason: string; later: string }
  | { device: string; result: "planned"; from?: string; to: string; steps: string[] }
  /** Not a device cns upgrades, such as the cns gateway. */
  | { device: string; result: "skipped"; reason: string }
) & { auto?: string };

/** The report's line for one device. */
export function reportLine(outcome: Outcome): string {
  const { device } = outcome;
  const line = (() => {
    switch (outcome.result) {
      case "upgraded": return `${device}: upgraded from ${outcome.from ?? describeVersion(undefined)} to ${outcome.to}`;
      case "current": return `${device}: already current (${outcome.version})`;
      case "manual": case "failed": return `${device}: needs a manual step: ${outcome.reason}. ${outcome.next}`;
      case "unreachable": return `${device}: unreachable (${outcome.reason}). Later, run ${outcome.later}`;
      case "planned": return `${device}: would upgrade from ${outcome.from ?? describeVersion(undefined)} to ${outcome.to}: ${outcome.steps.join(", then ")}`;
      case "skipped": return `${device}: not upgraded here: ${outcome.reason}`;
    }
  })();
  const auto = outcome.auto ? `${line.endsWith(".") ? "" : "."} ${outcome.auto}` : "";
  // Devices chose much of it: each character shows as itself.
  return strictlyPrintable(`${line}${auto}`);
}

/** As for cns peer remove --everywhere: 1 when a device did not answer or a step failed, else 4 when one is left for a person, else 0. */
export function upgradeExitCode(outcomes: readonly Outcome[]): number {
  if (outcomes.some((outcome) => outcome.result === "failed" || outcome.result === "unreachable")) return 1;
  return outcomes.some((outcome) => outcome.result === "manual") ? 4 : 0;
}

/** How long a step may take on the device, so that one device that never answers holds up --all for minutes, not more; mise downloads the release. */
const STEP_MS = 15_000;
const MISE_MS = 3 * 60_000;
/** How long a restarted daemon has to come back with the new cns. */
const BACK_MS = 60_000;

export interface UpgradeOptions {
  dryRun?: boolean;
  /** Restart a daemon even though that ends its named sessions. */
  endSessions?: boolean;
  backMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A failure of the step that `program` ran, for the report. */
export function why(result: { code: number | null; stdout: string; stderr: string }, program: string): string {
  if (result.code === 127) return /[\\/]/.test(program) ? `${printable(program)} is not there` : `${program} is not on its daemon's PATH`;
  const line = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/).pop()?.trim();
  return line ? printable(line).slice(0, 200).replace(/\.$/, "") : `exit ${result.code}`;
}

/** An error reaching the device or running a step: refused, so a person must act, or no answer, as a closed connection is. */
function fault(device: string, error: unknown): Outcome {
  const message = printable(errorMessage(error));
  if (authExitCode(error) !== 1) {
    return { device, result: "manual", reason: explainDenial(message, device).replace(/\.$/, ""), next: `Then run cns upgrade ${device} again.` };
  }
  return { device, result: "unreachable", reason: message.replace(/\.$/, ""), later: `cns upgrade ${device}` };
}

/** What to run on a device whose cns Nix manages. */
export function nixSteps(platform: NodeJS.Platform): string {
  const rebuild = platform === "darwin" ? "sudo darwin-rebuild switch --flake ." : "sudo nixos-rebuild switch --flake .";
  return "In its flake directory, run nix flake update capnshell (use your flake's name for this input if it differs, for example cns), " +
    `then ${rebuild} (home-manager switch --flake . for Home Manager); or, for a nix profile install: nix profile upgrade capnshell, then cns daemon restart.`;
}

type Run = (program: string, args: string[], timeoutMs?: number) => ReturnType<Device["run"]>;
/** A device left as it is, for a person to act on, or stopped by a step that failed. */
type Refusal = Omit<Extract<Outcome, { result: "manual" | "failed" }>, "device">;

/**
 * Ask mise on the device which of its tools installed the cns at `executable`, by the name that
 * mise's config gives it there, which may be a tool alias: the tool whose installation holds it,
 * if mise installs that tool from MISE_TOOL. Only reads.
 */
async function miseTool(target: string, platform: NodeJS.Platform, executable: string, run: Run, word: (value: string) => string, place: Place): Promise<{ tool: string } | Refusal> {
  const { there, There, daemon, restart } = place;
  const install = `${There}, install cns ${target}, ${restart}.`;
  const byHand = `${There}, run mise use -g ${MISE_TOOL}@${target}, or with the name mise's config gives that tool ${there} (its [tool_alias]), ${restart}.`;
  const version = await run("mise", ["--version"]);
  if (version.code !== 0) {
    // A daemon on a cns under mise's own directory for MISE_TOOL, with no mise to ask.
    if (installPath(executable) === "mise") return { result: "failed", reason: `mise --version failed (${why(version, "mise")})`, next: byHand };
    return { result: "manual", reason: `cns cannot tell how cns was installed ${there}: ${daemon} runs ${printable(executable)}, and mise --version failed ${there} (${why(version, "mise")})`, next: install };
  }
  // A mise too old to install cns from its releases has none that its listing holds.
  const listed = await run("mise", ["ls", "--installed", "--json"]);
  if (listed.code !== 0) return { result: "failed", reason: `mise ls --installed --json failed (${why(listed, "mise")})`, next: byHand };
  const listing = parsed(listingSchema, listed.stdout);
  if (!listing) return { result: "failed", reason: `cns cannot read what mise ls --installed --json printed ${there}`, next: byHand };
  const tools = miseToolsHolding(listing, executable, platform);
  if (!tools.length) return { result: "manual", reason: `cns cannot tell how cns was installed ${there}: ${daemon} runs ${printable(executable)}, which no tool that mise lists ${there} holds`, next: install };
  // Names the device chose, which no pattern has checked yet.
  const shown = (named: string) => printable(named).slice(0, 200);
  if (tools.length > 1) return { result: "manual", reason: `${daemon} runs ${printable(executable)}, which mise ${there} lists under several tools: ${tools.map(shown).join(", ")}`, next: byHand };
  const tool = toolName(tools[0]!);
  if (!tool) return { result: "failed", reason: `mise ${there} names the tool that installed cns ${shown(tools[0]!)}, which cns does not put on a command line`, next: byHand };
  // Through a tool alias, as mise reads its config there: [tool_alias], or [alias] before it.
  const backendOf = async (named: string): Promise<{ backend: string } | Refusal> => {
    const described = await run("mise", ["tool", word(named), "--json"], MISE_MS);
    if (described.code !== 0) return { result: "failed", reason: `mise tool ${named} --json failed (${why(described, "mise")})`, next: byHand };
    const backend = parsed(toolSchema, described.stdout)?.backend;
    return backend ? { backend } : { result: "failed", reason: `cns cannot read what mise tool ${named} --json printed ${there}`, next: byHand };
  };
  // Options that an alias gives, such as [bin=cns], do not change where cns comes from; api_url does: another server.
  const repository = (backend: string) => backend.replace(/\[[^\]]*\]$/, "");
  // GitHub does not tell owners or repositories apart by case.
  const ours = (backend: string) => (/\[[^\]]*api_url[^\]]*\]$/i.test(backend) ? backend : repository(backend)).toLowerCase() === MISE_TOOL;
  const holder = await backendOf(tool);
  if (!("backend" in holder)) return holder;
  // A cns from MISE_TOOL that no config there asks for, as after a move to a tool alias, or one
  // whose version mise no longer lists: mise use -g with it would add it again beside the one the
  // config names now, so that one is upgraded instead, when it is a cns from MISE_TOOL too.
  if (ours(holder.backend) && !listing[tool]?.some((version) => version.source !== undefined)) {
    const which = await run("mise", ["which", "cns"], MISE_MS);
    const current = which.code === 0 ? executablePath(which.stdout) : undefined;
    const others = current ? miseToolsHolding(listing, current, platform).filter((other) => other !== tool) : [];
    const other = others.length === 1 ? toolName(others[0]!) : undefined;
    if (other) {
      const configured = await backendOf(other);
      if (!("backend" in configured)) return configured;
      if (ours(configured.backend)) return { tool: other };
    }
  }
  if (ours(holder.backend)) return { tool };
  // Another tool, such as the node that runs the Pi package's cns.js: nothing to point anywhere.
  if (!/\/capnshell$/i.test(repository(holder.backend))) return { result: "manual", reason: `cns cannot tell how cns was installed ${there}: ${daemon} runs ${printable(executable)}, inside mise's tool ${tool}`, next: install };
  const reason = `the mise tool ${tool} that installed ${place.cns} comes from ${printable(holder.backend)}, not from ${MISE_TOOL}`;
  // A tool alias names it without a backend; ubi:thehumanworks/capnshell and the like are tools of their own.
  return tool.includes(":")
    ? { result: "manual", reason, next: `${There}, run mise use -g ${MISE_TOOL}@${target}, remove ${tool} from mise's config, ${restart}.` }
    : { result: "manual", reason, next: `${There}, point ${tool} at ${MISE_TOOL} in mise's config ([tool_alias]) and ${place.again}, or install cns ${target} yourself, ${restart}.` };
}

/** A device whose new cns mise has installed and that says it is the release: what is left is the restart, `restart` run by the cns at `path`. */
export interface Ready { device: string; result: "ready"; from?: string; to: string; path: string; tool: string; restart: string[] }

/** The device's command line for each step, and the words that run its daemon's cns and name its daemon (Device.cns, daemonArgs), quoted for its shell. */
function steps(device: Device): { run: Run; word: (value: string) => string; cns: string; daemonArgs: string[] } {
  const word = (value: string) => shellWord(value, device.shell);
  const run: Run = (program, args, timeoutMs = STEP_MS) => device.run(commandLine(device.shell, program, args), timeoutMs);
  return { run, word, cns: device.cns?.map(word).join(" ") ?? "cns", daemonArgs: (device.daemonArgs ?? []).map(word) };
}

/**
 * Every step of an upgrade of the cns that `device` runs to `target`, a releaseVersion, up to the
 * restart, which restartOn makes: cns upgrade DEVICE and the daemon's daily check (auto-upgrade.ts)
 * both run these. Reading what the device runs changes nothing there, so --dry-run does that much,
 * and ends with the plan. Only a cns that mise installed is upgraded, with the exact version, which
 * mise installs even while it holds back a new release as latest, and by the name mise's config
 * gives it, so that a tool alias moves to that version. `place` says where, for the report. Throws
 * when the device does not answer a step, or refuses it.
 */
export async function prepareUpgrade(name: string, device: Device, target: string, options: Pick<UpgradeOptions, "dryRun" | "endSessions">, place: Place): Promise<Outcome | Ready> {
  const from = device.version;
  const { there, There, restart: restartThere } = place;
  const { run, word, cns, daemonArgs } = steps(device);
  const status = async (program: string) => {
    const probed = await run(program, ["status", "--json", ...daemonArgs]);
    return { probed, facts: probed.code === 0 ? statusFacts(probed.stdout) : undefined };
  };
  // The daemon is what other devices use, whatever cns comes first on PATH there.
  if (from !== undefined && compareVersions(from, target) >= 0) {
    // A plan also says whether the device upgrades itself; a device too old to say, or that refuses, does not.
    const auto = options.dryRun ? await status(cns).then(({ facts }) => facts?.autoUpgrade, () => undefined) : undefined;
    return { device: name, result: "current", version: from, ...auto ? { auto } : {} };
  }
  const { probed, facts } = await status(cns);
  const auto = options.dryRun && facts?.autoUpgrade ? { auto: facts.autoUpgrade } : {};
  const executable = facts?.daemon?.executable ?? undefined;
  if (installPath(executable) === "nix") return { device: name, result: "manual", reason: `Nix manages cns ${there}`, next: nixSteps(device.platform), ...auto };
  if (!executable) {
    const runs = probed.code === 0 ? `cns status --json ${there} does not say what ${place.daemon} runs` : why(probed, device.cns?.[0] ?? "cns");
    return { device: name, result: "manual", reason: `cns cannot tell how cns was installed ${there}: ${runs}`, next: `${There}, install cns ${target}, ${restartThere}.` };
  }
  const found = await miseTool(target, device.platform, executable, run, word, place);
  if (!("tool" in found)) return { device: name, ...found, ...auto };
  // Restarting the daemon ends its named sessions, where an agent may be at work, unless they run in holders of their own.
  const keeps = facts?.daemon?.keepsSessions === true;
  const sessions = facts?.daemon?.sessions?.map(printable);
  if (!options.endSessions && !keeps && sessions?.length !== 0) return { ...sessionsLeft(name, sessions, from, place), ...auto };
  const ends = keeps ? ", which its named sessions outlive" : `, which ends ${!sessions ? "any named sessions it holds and " : sessions.length ? `its named sessions ${sessions.join(", ")} and ` : ""}any open shells`;
  const tool = `${found.tool}@${target}`;
  const fail = (reason: string): Outcome => ({ device: name, result: "failed", reason, next: `${There}, run mise use -g ${tool}, ${restartThere}.` });
  if (options.dryRun) {
    return {
      device: name, result: "planned", from, to: target,
      steps: [`mise use -g ${tool}, which pins that version in mise's global config ${there}`, `cns up --install from the new cns if a service runs the old one, else cns daemon restart${ends}`], ...auto,
    };
  }
  const installed = await run("mise", ["use", "-g", word(tool)], MISE_MS);
  if (installed.code !== 0) return fail(`mise use -g ${tool} failed (${why(installed, "mise")})`);
  const which = await run("mise", ["which", "cns", "--tool", word(tool)]);
  const path = which.code === 0 ? executablePath(which.stdout) : undefined;
  if (!path) return fail(`mise did not say where it installed cns ${target} (${why(which, "mise")})`);
  const { probed: ran, facts: fresh } = await status(word(path));
  if (!fresh?.version) return fail(`the cns mise installed, ${printable(path)}, does not run (${why(ran, path)})`);
  if (fresh.version !== target) {
    return { device: name, result: "failed", reason: `the cns mise gave for ${target}, ${printable(path)}, is cns ${fresh.version}`, next: `${There}, mise ls ${found.tool} lists what mise has; run mise install --force ${tool}, ${restartThere}.` };
  }
  // Sessions started while mise worked: this daemon names its sessions, as the first look showed.
  const current = fresh.daemon?.sessions?.map(printable);
  if (!options.endSessions && fresh.daemon?.keepsSessions !== true && current?.length) return sessionsLeft(name, current, from, place);
  // A service keeps the cns it names, so only cns up --install, from the new cns, moves it onto that one.
  const restart = fresh.service && !fresh.service.managedByNix && !fresh.service.runsThis ? ["up", "--install"] : ["daemon", "restart"];
  return { device: name, result: "ready", from, to: fresh.version, path, tool, restart };
}

/**
 * Restart the device's daemon from the new cns that prepareUpgrade readied, through the restart
 * worker, in a process of its own that outlives this command and the daemon: a failed Outcome when
 * the command says it did not start that, else undefined, and what answers next tells.
 */
export async function restartOn(device: Device, ready: Ready, place: Place): Promise<Outcome | undefined> {
  const { run, word, daemonArgs } = steps(device);
  let ran: Awaited<ReturnType<Device["run"]>> | undefined;
  try { ran = await run(word(ready.path), [...ready.restart, ...daemonArgs]); } catch { /* The link may drop as the daemon restarts; what answers next tells. */ }
  if (!ran || ran.code === 0) return undefined;
  return { device: ready.device, result: "failed", reason: `cns ${ready.restart.join(" ")} failed (${why(ran, ready.path)})`, next: `${place.There}, run mise use -g ${ready.tool}, ${place.restart}.` };
}

/**
 * Upgrade cns on one paired device to `target`, a releaseVersion, through prepareUpgrade and
 * restartOn, then wait for its daemon to answer with the new cns.
 */
export async function upgradeDevice(name: string, target: string, reach: Reach, options: UpgradeOptions = {}): Promise<Outcome> {
  let device: Device;
  try { device = await reach(name); } catch (error) { return fault(name, error); }
  try {
    const place = pairedDevice(name);
    const ready = await prepareUpgrade(name, device, target, options, place);
    if (ready.result !== "ready") return ready;
    const failed = await restartOn(device, ready, place);
    return failed ?? await settled(name, ready.from, { path: ready.path, version: ready.to }, reach, options);
  } catch (error) { return fault(name, error); }
  finally { device.close(); }
}

/** A device left alone because restarting its daemon would end named sessions, or might. */
function sessionsLeft(name: string, sessions: string[] | null | undefined, from: string | undefined, place: Place): Outcome {
  if (sessions) {
    return { device: name, result: "manual", reason: `restarting ${place.daemon} would end its named sessions ${sessions.join(", ")}`, next: place.sessions(true), sessions: true };
  }
  return {
    device: name, result: "manual",
    reason: `${place.daemon}, ${describeVersion(from)}, cannot say whether it holds named sessions, which restarting it would end`,
    next: place.sessions(false), sessions: true,
  };
}

/** Once the restart is under way: wait for a daemon to answer with the new cns. */
async function settled(name: string, from: string | undefined, restarted: { path: string; version: string }, reach: Reach, options: UpgradeOptions): Promise<Outcome> {
  const { backMs = BACK_MS, sleep = wait } = options;
  const deadline = Date.now() + backMs;
  let seen: { version?: string } | undefined;
  let reason = "";
  for (;;) {
    await sleep(1000);
    try {
      const device = await reach(name);
      device.close();
      if (device.version === restarted.version) return { device: name, result: "upgraded", from, to: restarted.version };
      seen = { version: device.version };
    } catch (error) { reason = printable(errorMessage(error)).replace(/\.$/, ""); }
    if (Date.now() >= deadline) break;
  }
  const since = `${Math.round(backMs / 1000)} seconds`;
  if (!seen) return { device: name, result: "unreachable", reason: `its daemon has not answered in the ${since} since it restarted${reason ? `: ${reason}` : ""}`, later: `cns up on ${name}, whose ~/.cns/restart.log says what happened` };
  return {
    device: name, result: "failed",
    reason: `mise installed cns ${restarted.version} (${printable(restarted.path)}), but its daemon still runs ${describeVersion(seen.version)} ${since} later`,
    next: `There, run ${printable(restarted.path)} status, which says how to restart the daemon on it.`,
  };
}

/** Reach a paired device as cns run does: through the local daemon's link to it, else by dialing it. */
type Connection = Pick<DeviceConnection, "remote" | "info" | "close">;
const dial = (name: string): Promise<Connection> => connectDevice(resolvePeer(name), AbortSignal.timeout(20_000));

/**
 * Reach a paired device over `connect`. The device ends each command at its limit; one that has
 * not answered `graceMs` later is given up on, so that it holds up nothing for longer.
 */
export async function reachDevice(name: string, connect: (name: string) => Promise<Connection> = dial, graceMs = 5000): Promise<Device> {
  const connection = await connect(name);
  const { info } = connection;
  return {
    platform: info.platform, shell: info.shell, ...info.version ? { version: info.version } : {},
    async run(command, timeoutMs) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${(timeoutMs + graceMs) / 1000} seconds`)), timeoutMs + graceMs); });
      try {
        const result = await Promise.race([plain(connection.remote.run(command, { timeoutMs }) as unknown as Promise<RunResult>), late]);
        return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      } finally { clearTimeout(timer); }
    },
    close: connection.close,
  };
}

/**
 * The saved devices cns upgrade asks, each named with the mesh it came from, if one; and lines for
 * the cns gateway, a Worker that is deployed again rather than upgraded and is never dialed.
 */
export function fleet(peers: readonly Pick<PeerEntry, "name" | "mesh" | "gateway">[]): { devices: string[]; named: string[]; skipped: Outcome[] } {
  const devices = peers.filter((peer) => !peer.gateway);
  return {
    devices: devices.map((peer) => peer.name),
    named: devices.map((peer) => peer.mesh ? `${peer.name} (from mesh ${peer.mesh})` : peer.name),
    skipped: peers.flatMap((peer) => peer.gateway ? [{ device: peer.name, result: "skipped", reason: "it is the cns gateway, a Worker to deploy again after upgrading cns (gateway/README.md)" } as const] : []),
  };
}

/** The saved record of the device a command names, refused as resolvePeer refuses it: not saved, or removed here. */
function namedPeer(name: string): PeerEntry {
  resolvePeer(name);
  return getPeer(name)!;
}

/**
 * `cns upgrade DEVICE` or `cns upgrade --all`: upgrade cns there to the latest release, and say what
 * became of each device. Returns the exit status, as upgradeExitCode gives it.
 */
export async function upgrade(name: string | undefined, options: { all?: boolean; dryRun?: boolean; endSessions?: boolean }, reach: Reach = reachDevice): Promise<number> {
  if ((name === undefined) === !options.all) throw new Error("Name one paired device, or --all for every one: cns upgrade DEVICE, or cns upgrade --all.");
  const peers = name === undefined ? reachablePeers() : [namedPeer(name)];
  if (!peers.length) { console.error("No paired devices. Run cns pair to pair with another device."); return 0; }
  const { devices, named, skipped } = fleet(peers);
  for (const outcome of skipped) console.log(reportLine(outcome));
  if (!devices.length) return 0;
  let target: string;
  // Always asked: what cns peers learned may be a day old.
  try { target = await latestRelease(); }
  catch (error) { throw new Error(`Cannot learn the latest cns release (${errorMessage(error)}). Try again once this device reaches GitHub.`, { cause: error }); }
  console.error(`${options.dryRun ? "Checking" : "Upgrading"} ${named.join(", ")} ${options.dryRun ? "against" : "to"} cns ${target}, the latest release.`);
  const outcomes = await Promise.all(devices.map(async (device) => {
    const outcome = await upgradeDevice(device, target, reach, { dryRun: options.dryRun, endSessions: options.endSessions });
    // As soon as it is known: a device that is slow to answer holds up only its own line.
    console.log(reportLine(outcome));
    return outcome;
  }));
  if (compareVersions(CNS_VERSION, target) < 0) console.error(`This device runs cns ${CNS_VERSION}: upgrade it here too, then restart its daemon (cns status says how).`);
  return upgradeExitCode(outcomes);
}
