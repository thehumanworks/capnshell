import { fileURLToPath } from "node:url";

declare const CAPNWEB_COMPILED: boolean;
declare const CNS_BUNDLED: boolean;
export const IS_COMPILED = typeof CAPNWEB_COMPILED !== "undefined" && CAPNWEB_COMPILED;
/** Built into one script, as the Pi package's cns.js, rather than run from source. */
const IS_BUNDLED = typeof CNS_BUNDLED !== "undefined" && CNS_BUNDLED;

/** Re-enter this CLI, not Bun's interpreter, when running a compiled executable. */
export function selfInvocation(args: string[]): { file: string; args: string[] } {
  if (IS_COMPILED) return { file: process.execPath, args };
  const script = IS_BUNDLED ? fileURLToPath(import.meta.url) : fileURLToPath(new URL("cli.ts", import.meta.url));
  return { file: process.execPath, args: [script, ...args] };
}

/**
 * mise, as cns upgrade finds it on a paired device: on this process's PATH (the daemon's, for its
 * daily check). Undefined when it is not there.
 */
export const findMise = (): string | undefined => Bun.which("mise", { PATH: process.env.PATH ?? process.env.Path ?? "" }) ?? undefined;

/** The file this cns runs from: its executable, or its script when Bun runs it from source. */
export function selfPath(): string {
  const { file, args } = selfInvocation([]);
  return args[0] ?? file;
}
