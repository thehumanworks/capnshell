import { arch } from "node:os";
import { dlopen, FFIType, ptr } from "bun:ffi";

/*
 * No core dumps where secret values are in memory: this process's core size limit at 0, which
 * every process it starts from then on inherits, as `cns secret run`'s command, or the daemon's
 * commands for paired devices. Bun has no setrlimit, so it is the C library's, through bun:ffi,
 * which works the same in a compiled cns. Only the soft limit is lowered: the hard one stays, so a
 * command that wants a core (`ulimit -c unlimited`, for a crash it debugs) may still ask for one,
 * and then has its own values in it. Windows writes no core files of this kind, and has no such
 * limit: there this does nothing.
 *
 * What this does not cover: a Linux system that pipes cores to a handler (core_pattern starting
 * with |) gives the handler the limit to honour, as systemd-coredump does, rather than honouring it
 * itself; a debugger the user runs reads a process's memory regardless; and a command can raise
 * its own limit again.
 */

/** RLIMIT_CORE, on Linux and on macOS. */
const RLIMIT_CORE = 4;

/** Where the C library is: macOS has one, Linux glibc or musl. */
function libraries(): string[] {
  if (process.platform === "darwin") return ["/usr/lib/libSystem.B.dylib"];
  const musl = arch() === "x64" ? "x86_64" : arch() === "arm64" ? "aarch64" : arch();
  return ["libc.so.6", `ld-musl-${musl}.so.1`, `/lib/ld-musl-${musl}.so.1`];
}

type Limits = (resource: number, limits: ReturnType<typeof ptr>) => number;

function withLibc<T>(work: (get: Limits, set: Limits) => T): T {
  let failure: unknown;
  for (const file of libraries()) {
    let libc;
    try {
      libc = dlopen(file, {
        getrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
        setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      });
    } catch (error) { failure = error; continue; }
    try { return work(libc.symbols.getrlimit as Limits, libc.symbols.setrlimit as Limits); }
    finally { libc.close(); }
  }
  throw failure instanceof Error ? failure : new Error("no C library found");
}

/** This process's soft and hard core size limits, in bytes; undefined on Windows. RLIM_INFINITY is 2^64 - 1, or 2^63 - 1 on macOS. */
export function coreLimit(): { soft: bigint; hard: bigint } | undefined {
  if (process.platform === "win32") return undefined;
  return withLibc((get) => {
    const limits = new BigUint64Array(2);
    if (get(RLIMIT_CORE, ptr(limits)) !== 0) throw new Error("getrlimit failed");
    return { soft: limits[0]!, hard: limits[1]! };
  });
}

/** Set this process's soft core size limit to `soft` bytes, at most its hard limit, or throw. */
export function setSoftCoreLimit(soft: bigint): void {
  withLibc((get, set) => {
    const limits = new BigUint64Array(2);
    if (get(RLIMIT_CORE, ptr(limits)) !== 0) throw new Error("getrlimit failed");
    if (limits[0] === soft) return;
    limits[0] = soft;
    if (set(RLIMIT_CORE, ptr(limits)) !== 0) throw new Error("setrlimit failed");
  });
}

let reported = false;
/**
 * Set this process's soft core size limit to 0. True when it is 0 now; false on Windows, or when
 * the system refused, which is said once on standard error: what cns reads then goes ahead.
 */
export function noCoreDumps({ report = (message: string) => console.error(message) }: { report?: (message: string) => void } = {}): boolean {
  if (process.platform === "win32") return false;
  try {
    setSoftCoreLimit(0n);
    return true;
  } catch (error) {
    if (!reported) report(`cns could not turn off core dumps (${error instanceof Error ? error.message : String(error)}): a crash here could leave secret values in a core file.`);
    reported = true;
    return false;
  }
}
