// Check the formal rules in specs/: each Quint model typechecks, its scenarios pass, and a
// model checker (TLC) visits every state the model can reach without finding a rule broken.
//
//   bun run verify:specs            # every spec in specs/specs.json
//   bun run verify:specs conceal    # the named ones
//   bun run verify:specs --traces   # write specs/traces/ again, after a model changed
//
// It needs quint, at the version specs/specs.json names, and Java: `mise install` brings both,
// and so does `nix develop`. QUINT names another quint to run.
//
// The traces are runs of each model, chosen by a fixed seed. The tests in src/ named
// *.spec.test.ts replay them against the code, so they are committed: the tests then need
// neither quint nor Java.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const QUINT = process.env.QUINT ?? "quint";

interface Spec {
  /** specs/NAME.qnt, whose module is NAME. */
  name: string;
  /** What it models, in a line. */
  title: string;
  /** The invariants the checker must find unbroken. */
  rules: string[];
  /** The runs written to specs/traces/NAME/. */
  traces: { seed: string; count: number; maxSteps: number };
}

interface Manifest {
  quint: string;
  specs: Spec[];
}

export const manifest = async (): Promise<Manifest> => JSON.parse(await readFile(path.join(ROOT, "specs/specs.json"), "utf8")) as Manifest;

function quint(args: string[]): { ok: boolean; output: string } {
  const ran = spawnSync(QUINT, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (ran.error) throw new Error(`quint did not run (${ran.error.message}). Run \`mise install\`, or use the flake's shell: nix develop`);
  return { ok: ran.status === 0, output: `${ran.stdout}${ran.stderr}` };
}

/** The last lines of a tool's output that say something. */
const tail = (output: string, lines: number): string =>
  output
    .split("\n")
    .filter((line) => line.trim() && !line.includes("makeExtensionsImmutable"))
    .slice(-lines)
    .join("\n");

/** The names of the `val`s a model declares at its top level. */
const declared = (source: string): Set<string> => new Set([...source.matchAll(/^ {2}val (\w+)/gm)].map((match) => match[1]!));

/**
 * Run the model checker. quint compiles a model through a server it starts on one fixed port,
 * so a second quint on the same machine at the same moment fails to start: that run says
 * nothing about the model, and is made again.
 */
async function check(file: string, rules: string[]): Promise<{ ok: boolean; output: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const checked = quint(["verify", file, "--backend", "tlc", "--invariants", ...rules]);
    const verdict = checked.output.includes("No violation found") || checked.output.includes("[violation]");
    if (verdict || attempt === 5 || !checked.output.includes("Address already in use")) return checked;
    await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
  }
}

async function verify(spec: Spec): Promise<string | undefined> {
  const file = `specs/${spec.name}.qnt`;
  const vals = declared(await readFile(path.join(ROOT, file), "utf8"));
  const missing = spec.rules.filter((rule) => !vals.has(rule));
  if (missing.length) return `${file} declares no rule named ${missing.join(", ")}`;
  const typed = quint(["typecheck", file]);
  if (!typed.ok) return `typecheck failed\n${tail(typed.output, 12)}`;
  const tested = quint(["test", file]);
  if (!tested.ok) return `a scenario failed\n${tail(tested.output, 20)}`;
  const scenarios = /(\d+) passing/.exec(tested.output)?.[1] ?? "0";
  if (scenarios === "0") return "it has no scenario (run ...Test)";
  const checked = await check(file, spec.rules);
  if (!checked.ok || !checked.output.includes("No violation found")) return `the checker found a rule broken, or did not finish\n${tail(checked.output, 40)}`;
  // The checker's last count: every state is visited once nothing is left on its queue.
  const states = /(\d+) distinct states found, 0 states left on queue/.exec(checked.output)?.[1];
  if (states === undefined) return `the checker did not visit every state\n${tail(checked.output, 20)}`;
  console.log(`ok  ${spec.name.padEnd(11)} ${String(spec.rules.length).padStart(2)} rules  ${scenarios.padStart(2)} scenarios  ${states.padStart(8)} states`);
  return undefined;
}

/** What a run exercises: each action it takes, with each choice it makes, and each pair of actions one after the other. */
async function features(file: string): Promise<Set<string>> {
  const trace = JSON.parse(await readFile(file, "utf8")) as { states: Record<string, unknown>[] };
  const actions = trace.states.map((state) => String(state["mbt::actionTaken"]));
  const choices = trace.states.map((state, at) => `${actions[at]} ${JSON.stringify(state["mbt::nondetPicks"])}`);
  return new Set([...actions, ...choices, ...actions.slice(1).map((action, at) => `${actions[at]}>${action}`)]);
}

/**
 * Random runs mostly wander: of many, keep the few that between them exercise the most. Each
 * pick is the run that adds most to what the kept ones cover, so a rare step (a transfer that
 * completes, a reset) is kept when any run reached it. The seed fixes the candidates, and so
 * the choice.
 */
async function writeTraces(spec: Spec): Promise<string | undefined> {
  const directory = path.join(ROOT, "specs/traces", spec.name);
  const scratch = await mkdtemp(path.join(tmpdir(), "cns-traces-"));
  try {
    const candidates = spec.traces.count * 25;
    const ran = quint([
      "run",
      `specs/${spec.name}.qnt`,
      "--mbt",
      "--seed",
      spec.traces.seed,
      "--n-traces",
      String(candidates),
      "--max-samples",
      String(candidates),
      "--max-steps",
      String(spec.traces.maxSteps),
      "--invariants",
      ...spec.rules,
      "--out-itf",
      path.join(scratch, "{seq}.itf.json"),
    ]);
    if (!ran.ok) return `quint run failed\n${tail(ran.output, 20)}`;
    const files = (await readdir(scratch)).sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
    const runs = await Promise.all(files.map(async (file) => ({ file, has: await features(path.join(scratch, file)) })));
    const covered = new Set<string>();
    const kept: string[] = [];
    while (kept.length < spec.traces.count) {
      const gain = (run: { has: Set<string> }): number => [...run.has].filter((feature) => !covered.has(feature)).length;
      const best = runs.filter((run) => !kept.includes(run.file)).sort((a, b) => gain(b) - gain(a))[0];
      if (best === undefined || gain(best) === 0) break;
      kept.push(best.file);
      for (const feature of best.has) covered.add(feature);
    }
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    for (const [at, file] of kept.entries()) {
      // Without the time quint ran, so that writing the traces again changes nothing when the model has not changed.
      const trace = JSON.parse(await readFile(path.join(scratch, file), "utf8")) as { "#meta": Record<string, unknown> };
      trace["#meta"] = { format: trace["#meta"].format, source: trace["#meta"].source };
      await writeFile(path.join(directory, `${String(at).padStart(2, "0")}.itf.json`), `${JSON.stringify(trace)}\n`);
    }
    const actions = [...covered].filter((feature) => !feature.includes(">") && !feature.includes(" ")).length;
    console.log(`ok  ${spec.name.padEnd(11)} ${String(kept.length).padStart(2)} traces of ${files.length}, ${actions} actions`);
    return undefined;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main(args: string[]): Promise<number> {
  const traces = args.includes("--traces");
  const names = args.filter((arg) => !arg.startsWith("--"));
  const { quint: wanted, specs } = await manifest();
  const unknown = names.filter((name) => !specs.some((spec) => spec.name === name));
  if (unknown.length) throw new Error(`specs/specs.json has no spec named ${unknown.join(", ")}.`);
  const version = quint(["--version"]).output.trim();
  if (version !== wanted) throw new Error(`quint is ${version}; specs/specs.json names ${wanted}. Run \`mise install\`, or use the flake's shell: nix develop`);
  const listed = new Set(specs.map((spec) => `${spec.name}.qnt`));
  const unlisted = (await readdir(path.join(ROOT, "specs"))).filter((file) => file.endsWith(".qnt") && !listed.has(file));
  if (unlisted.length) throw new Error(`specs/specs.json does not list ${unlisted.join(", ")}, so nothing checks it.`);
  let failed = 0;
  for (const spec of specs.filter((spec) => !names.length || names.includes(spec.name))) {
    const problem = await (traces ? writeTraces(spec) : verify(spec));
    if (problem === undefined) continue;
    failed += 1;
    console.error(`FAILED  ${spec.name}: ${problem}`);
  }
  return failed ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
