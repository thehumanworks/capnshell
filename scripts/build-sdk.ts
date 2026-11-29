// Write sdk/: the cns command line as a usage spec, and the TypeScript client that
// `usage generate sdk` makes from it. Run it after changing a command, an option or an operand:
//
//   nix develop -c bun run build:sdk
//
// The flake's usage is nixpkgs' with the fixes nix/usage-sdk.patch describes; a usage without
// them writes a client that does not compile, which this refuses. src/sdk.test.ts fails while
// sdk/ is not what cns's commands now give.
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { usageSpec } from "../src/cli-kit.js";
import { createCli } from "../src/cli-program.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
/** Relative to the repository, as the generated files' headers name it. */
export const SPEC = "sdk/cns.usage.kdl";
export const CLIENT = "sdk/typescript";

/** The spec sdk/ is generated from: without cns's version, so that a release alone changes nothing in sdk/. */
export const sdkSpec = (): Promise<string> => usageSpec(createCli());

export async function buildSdk(): Promise<void> {
  if (process.platform === "win32") throw new Error("Build sdk/ on Linux or macOS: on Windows cns hides --end-sessions, so its spec differs.");
  await mkdir(path.join(ROOT, CLIENT), { recursive: true });
  await writeFile(path.join(ROOT, SPEC), await sdkSpec());
  const made = spawnSync("usage", ["generate", "sdk", "--language", "typescript", "--output", CLIENT, "--file", SPEC], { cwd: ROOT, stdio: "inherit" });
  if (made.error) throw new Error(`usage did not run (${made.error.message}). Run this in the flake's shell: nix develop -c bun run build:sdk`);
  if (made.status !== 0) throw new Error(`usage generate sdk exited ${made.status}.`);
  const classes = [...(await readFile(path.join(ROOT, CLIENT, "client.ts"), "utf8")).matchAll(/^export class (\w+)/gm)].map((match) => match[1]!);
  const twice = classes.filter((name, at) => classes.indexOf(name) !== at);
  if (twice.length) throw new Error(`This usage names two commands' classes ${twice[0]}: it lacks the fixes of nix/usage-sdk.patch. Run this in the flake's shell: nix develop -c bun run build:sdk`);
}

if (import.meta.main) await buildSdk();
