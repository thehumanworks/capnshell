import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";

/*
 * What each Worker imports, followed from its entry through relative imports, dynamic ones with a
 * literal path included, as wrangler's bundler follows them. A Worker cannot load Bun's own modules,
 * so none may be reached: in 2.40.0 to 2.42.0 the gateway reached src/no-core.ts (bun:ffi) through
 * the CLI's commands, and would not build. The Tests workflow's dry run of both Workers is the full
 * check; this one fails in the suite, before a pull request.
 */
const ROOT = path.join(import.meta.dir, "..");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Each module reachable from `entry` that imports a bun: module, with the chain that reaches it. */
async function bunImports(entry: string): Promise<string[]> {
  const from = new Map<string, string | undefined>([[path.join(ROOT, entry), undefined]]);
  const found: string[] = [];
  for (const file of from.keys()) {
    for (const { path: spec } of transpiler.scanImports(await Bun.file(file).text())) {
      if (spec === "bun" || spec.startsWith("bun:")) {
        const chain = [spec];
        for (let at: string | undefined = file; at; at = from.get(at)) chain.unshift(path.relative(ROOT, at).replaceAll("\\", "/"));
        found.push(chain.join(" -> "));
      }
      if (!spec.startsWith(".")) continue;
      const resolved = [spec.replace(/\.js$/, ".ts"), spec].map((candidate) => path.resolve(path.dirname(file), candidate)).find((candidate) => /\.[cm]?[jt]s$/.test(candidate) && existsSync(candidate));
      if (resolved && !from.has(resolved)) from.set(resolved, file);
    }
  }
  return found;
}

test("neither Worker reaches a module that imports bun:*, which wrangler cannot bundle", async () => {
  for (const entry of ["gateway/worker.ts", "relay/worker.ts"]) assert.deepEqual(await bunImports(entry), [], entry);
});

test("the check finds the chain to a bun: import, as from the CLI's entry", async () => {
  const found = await bunImports("src/commands/secret-cli.ts");
  assert.ok(found.includes("src/commands/secret-cli.ts -> src/no-core.ts -> bun:ffi"), found.join("\n"));
});
