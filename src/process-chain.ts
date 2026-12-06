import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

/*
 * Which processes asked for a secret's value: this process, the one that started it, and so on
 * up, by name and pid, for the audit log's secret.read entries (secret-reads.ts). It is found
 * without running the user's shell: on Linux from /proc, elsewhere from one run of /bin/ps, which
 * may take at most PS_TIMEOUT_MS. Windows tells cns its parent's pid and no name.
 *
 * What it can tell: names the system gives, which any program chooses for itself (a script named
 * "zsh" is "zsh" here), and pids, which the system reuses once a process is gone. A process that
 * started cns and exited is not in it: cns's parent is then whatever adopted it, such as launchd.
 */

export interface Caller { pid: number; name: string }

/** Processes the chain holds at most, this one first. */
export const MAX_CALLERS = 16;
/** Characters of a name kept. */
const MAX_NAME = 64;
/** What the chain says where the system gives no name. */
export const UNKNOWN = "unknown";
/** How long ps may take. */
const PS_TIMEOUT_MS = 2000;

const named = (name: string) => (name.trim() ? name.trim().slice(0, MAX_NAME) : UNKNOWN);

/** The name and parent in /proc/PID/stat: "PID (NAME) STATE PPID ...", where NAME may hold spaces and parentheses. */
export function parseProcStat(text: string): { name: string; ppid: number } | undefined {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  const ppid = Number(text.slice(close + 1).trim().split(/\s+/)[1]);
  return Number.isInteger(ppid) ? { name: named(text.slice(open + 1, close)), ppid } : undefined;
}

/** `ps -A -o pid=,ppid=,comm=`'s lines, by pid. A command's name is its file's, without its folder. */
export function parsePs(text: string): Map<number, { name: string; ppid: number }> {
  const table = new Map<number, { name: string; ppid: number }>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), name: named(path.posix.basename(match[3]!.trim())) });
  }
  return table;
}

/**
 * The chain from `pid` up, as `look` describes each process: at most MAX_CALLERS, ending below
 * pid 1 (init, launchd), or at a process `look` knows nothing of, which is then named "unknown".
 */
export function chainFrom(pid: number, look: (pid: number) => { name: string; ppid: number } | undefined): Caller[] {
  const chain: Caller[] = [];
  const seen = new Set<number>();
  for (let at = pid; at > 0 && chain.length < MAX_CALLERS && !seen.has(at);) {
    seen.add(at);
    const found = look(at);
    chain.push({ pid: at, name: found?.name ?? UNKNOWN });
    if (!found || at === 1) break;
    at = found.ppid;
  }
  return chain;
}

/** This process and the ones that started it, on `platform`. */
export function callerChain(platform: string = process.platform, pid = process.pid, ppid = process.ppid): Caller[] {
  if (platform === "linux") {
    return chainFrom(pid, (at) => {
      try { return parseProcStat(readFileSync(`/proc/${at}/stat`, "utf8")); } catch { return undefined; }
    });
  }
  if (platform === "win32") {
    const own = path.win32.basename(process.execPath).replace(/\.exe$/i, "");
    return [{ pid, name: named(own) }, ...ppid > 0 ? [{ pid: ppid, name: UNKNOWN }] : []];
  }
  const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const table = ps.status === 0 && typeof ps.stdout === "string" ? parsePs(ps.stdout) : new Map<number, { name: string; ppid: number }>();
  // Without ps, the parent is still known by its pid.
  return chainFrom(pid, (at) => table.get(at) ?? (at === pid && !table.size ? { name: UNKNOWN, ppid } : undefined));
}

let mine: Caller[] | undefined;
/** callerChain for this process, found once: its parents do not change while it runs, unless one exits. */
export function ownCallers(): Caller[] {
  mine ??= callerChain();
  return mine;
}
