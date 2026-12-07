import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Whether the process at the other end of a connection to the broker's loopback listener is in
 * the run's process tree (docs/adr/0032-brokering-a-key-to-another-device.md, design rule 1 of
 * specs/broker.qnt). Any local process can connect to a loopback port, so the listener asks the
 * system which processes hold the connection's client end and lets it in only when one of them
 * is the run's command or descends from it. Where the system cannot say, the answer is no.
 *
 *   Linux    /proc/net/tcp gives the socket's inode for the connection's two ports, and
 *            /proc/PID/fd of each process in the tree, found from /proc/PID/stat, its holder.
 *   macOS    ps -A lists every process and its parent; lsof -p, for the processes in the tree,
 *            lists their TCP sockets on the connection's client port.
 *   other    no answer, so no connection is let in; the broker does not start there at all
 *            (broker-sandbox.ts).
 *
 * Both read the system's tables as this user: a process of another user, whose sockets this
 * user cannot read, counts as outside the run.
 */

/** How long ps or lsof may take before the connection is refused. */
const TOOL_MS = 5000;

/** The processes of the tree rooted at `root`, from [pid, parent] pairs: `root` and its descendants, or none when `root` is not in the table. */
export function processTree(table: Iterable<readonly [number, number]>, root: number): Set<number> {
  const children = new Map<number, number[]>();
  let found = false;
  for (const [pid, parent] of table) {
    if (pid === root) found = true;
    // A process is never its own child, which would loop.
    if (pid === parent) continue;
    children.set(parent, [...children.get(parent) ?? [], pid]);
  }
  const tree = new Set<number>();
  if (!found) return tree;
  const pending = [root];
  while (pending.length) {
    const pid = pending.pop()!;
    if (tree.has(pid)) continue;
    tree.add(pid);
    pending.push(...children.get(pid) ?? []);
  }
  return tree;
}

/** [pid, parent] pairs from `ps -A -o pid=,ppid=`. */
export function parsePs(text: string): [number, number][] {
  return text.split("\n").flatMap((line): [number, number][] => {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    return match ? [[Number(match[1]), Number(match[2])]] : [];
  });
}

/** The parent in the text of /proc/PID/stat: after the program's name, in parentheses, which may hold anything, come the state and the parent. */
export function statParent(text: string): number | undefined {
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const parent = Number(fields[1]);
  return Number.isInteger(parent) ? parent : undefined;
}

/** 127.0.0.1 and `port` as /proc/net/tcp writes an address: the address as this machine's 32-bit word, then the port, in hex. */
function procAddress(port: number, littleEndian: boolean): string {
  const word = Buffer.from([127, 0, 0, 1]);
  const address = (littleEndian ? word.readUInt32LE() : word.readUInt32BE()).toString(16).toUpperCase().padStart(8, "0");
  return `${address}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** The inode, in /proc/net/tcp's text, of the socket whose own end is 127.0.0.1:`client` and other end 127.0.0.1:`server`. */
export function tcpInode(table: string, client: number, server: number, littleEndian = os.endianness() === "LE"): string | undefined {
  const local = procAddress(client, littleEndian);
  const remote = procAddress(server, littleEndian);
  for (const line of table.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] === local && fields[2] === remote && fields[9] && fields[9] !== "0") return fields[9];
  }
  return undefined;
}

/** Whether `lsof -F n` output lists the connection's client end: 127.0.0.1:`client` to 127.0.0.1:`server`. */
export function lsofHolds(text: string, client: number, server: number): boolean {
  const name = `n127.0.0.1:${client}->127.0.0.1:${server}`;
  return text.split("\n").some((line) => line === name);
}

/** Run a system tool by its absolute path and resolve with its stdout; `quiet` exit statuses count as success. */
function tool(file: string, args: string[], quiet: number[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: TOOL_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" } }, (error, stdout) => {
      const status = (error as { code?: unknown } | null)?.code;
      if (error && !(typeof status === "number" && quiet.includes(status))) reject(error);
      else resolve(stdout);
    });
  });
}

async function macOS(root: number, client: number, server: number): Promise<string | undefined> {
  let tree: Set<number>;
  try { tree = processTree(parsePs(await tool("/bin/ps", ["-A", "-o", "pid=,ppid="])), root); }
  catch { return "ps could not list the processes"; }
  if (!tree.size) return "the run's command has ended";
  // -a: sockets of these processes on that port only; -w: no warnings; status 1: none found.
  let listed: string;
  try { listed = await tool("/usr/sbin/lsof", ["-nP", "-w", "-a", "-p", [...tree].join(","), `-iTCP@127.0.0.1:${client}`, "-Fn"], [1]); }
  catch { return "lsof could not list the run's sockets"; }
  return lsofHolds(listed, client, server) ? undefined : "no process of the run holds it";
}

/** [pid, parent] for every process in /proc that this user may read. */
async function procTable(proc: string): Promise<[number, number][]> {
  const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name));
  const rows = await Promise.all(pids.map(async (pid): Promise<[number, number][]> => {
    try {
      const parent = statParent(await readFile(path.join(proc, pid, "stat"), "utf8"));
      return parent === undefined ? [] : [[Number(pid), parent]];
    } catch { return []; }
  }));
  return rows.flat();
}

async function linux(root: number, client: number, server: number, proc: string): Promise<string | undefined> {
  let inode: string | undefined;
  try { inode = tcpInode(await readFile(path.join(proc, "net", "tcp"), "utf8"), client, server); }
  catch { return "/proc/net/tcp could not be read"; }
  if (!inode) return "the system lists no such connection";
  const tree = processTree(await procTable(proc), root);
  if (!tree.size) return "the run's command has ended";
  const socket = `socket:[${inode}]`;
  for (const pid of tree) {
    let descriptors: string[];
    try { descriptors = await readdir(path.join(proc, String(pid), "fd")); } catch { continue; }
    for (const descriptor of descriptors) {
      try { if (await readlink(path.join(proc, String(pid), "fd", descriptor)) === socket) return undefined; } catch { /* Closed meanwhile. */ }
    }
  }
  return "no process of the run holds it";
}

/**
 * Why the process that connected from 127.0.0.1:`client` to the listener on 127.0.0.1:`server`
 * is not in the tree of `root`, the run's command, or undefined when it is. `proc` is where
 * Linux's /proc is, for tests.
 */
export async function senderOutsideRun(root: number, { client, server }: { client: number; server: number }, { platform = process.platform, proc = "/proc" }: { platform?: NodeJS.Platform; proc?: string } = {}): Promise<string | undefined> {
  if (platform === "darwin") return await macOS(root, client, server);
  if (platform === "linux") return await linux(root, client, server, proc);
  return `cns cannot tell on ${platform} which process connected`;
}
