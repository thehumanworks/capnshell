// Build the TypeScript client in sdk/typescript as an npm package: its modules compiled to
// JavaScript that Node.js and Bun load, their type declarations, a manifest and sdk/README.md.
//
//   bun scripts/build-sdk-package.ts [OUT_DIR]     (default dist/sdk-package)
//   cd dist/sdk-package && npm publish
//
// It compiles sdk/ as committed and needs no usage CLI; `bun run build:sdk` is what writes sdk/.
// The package has the version of the cns whose commands it was generated from.
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT } from "./build-sdk.js";

export const PACKAGE_NAME = "@nothumanwork/cns-sdk";
/** The oldest Node.js release line still maintained when this was written; the client uses nothing newer. */
const NODE = ">=20";
const ROOT = fileURLToPath(new URL("../", import.meta.url));

export async function buildSdkPackage(out = path.join(ROOT, "dist/sdk-package")): Promise<string> {
  const root = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")) as { version: string };
  await rm(out, { force: true, recursive: true });
  await mkdir(out, { recursive: true });
  // As Node.js reads a package: ES modules that name each other's files. Not with this
  // repository's tsconfig.json, which emits nothing and resolves modules as a bundler does.
  const compiled = spawnSync(process.execPath, [
    path.join(ROOT, "node_modules/typescript/bin/tsc"),
    "--ignoreConfig", "--target", "ES2022", "--module", "NodeNext", "--lib", "ES2022", "--types", "node", "--strict", "--verbatimModuleSyntax",
    "--declaration", "--rootDir", path.join(ROOT, CLIENT), "--outDir", out, path.join(ROOT, CLIENT, "index.ts"),
  ], { cwd: ROOT, encoding: "utf8" });
  if (compiled.error) throw compiled.error;
  if (compiled.status !== 0) throw new Error(`tsc could not compile ${CLIENT}:\n${compiled.stdout}${compiled.stderr}`);
  await copyFile(path.join(ROOT, "sdk/README.md"), path.join(out, "README.md"));

  const manifest = {
    name: PACKAGE_NAME,
    version: root.version,
    description: "A typed client for cns (Cap’n Shell): run commands, terminals and file copies on your paired devices from Node.js or Bun.",
    keywords: ["cns", "capnshell", "remote", "shell", "sdk"],
    repository: { type: "git", url: "git+https://github.com/thehumanworks/capnshell.git", directory: "sdk" },
    type: "module",
    exports: { ".": { types: "./index.d.ts", default: "./index.js" }, "./package.json": "./package.json" },
    main: "./index.js",
    types: "./index.d.ts",
    files: (await readdir(out)).sort(),
    sideEffects: false,
    engines: { node: NODE },
    // A scoped package is private to its owner unless published as public.
    publishConfig: { access: "public" },
  };
  await writeFile(path.join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return out;
}

if (import.meta.main) console.log(await buildSdkPackage(process.argv[2] ? path.resolve(process.argv[2]) : undefined));
