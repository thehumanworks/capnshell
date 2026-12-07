import { peerNamePattern } from "./peer-files.js";

/**
 * The rules by which `--env VAR=VALUE` and `--env-file FILE` give a command its variables: the
 * model specs/refs.qnt, as pure steps. A binding names a variable and gives it a literal or a
 * reference to a mesh secret, `cns://MESH/NAME`. Every reference resolves, in the order of the
 * bindings, before the command starts; one that does not fails the run, and what resolved
 * before it is dropped. The command then gets exactly the bindings' variables, a later binding
 * of a variable winning over an earlier one, and no other secret. The start checks again that
 * secrets are not locked, since a lock can land after the last reference resolved.
 *
 * The steps are the model's actions: begin, resolveOne and start. Reading a secret and asking
 * whether secrets are locked are the caller's (commands/secret-refs.ts); here they are
 * functions, so that src/refs.spec.test.ts replays the model's runs against these steps.
 */

/** A mesh secret as a reference names it. */
export interface SecretAddress { mesh: string; name: string }

/** A variable's name, as a command's environment takes it; a secret's name is one too (secrets.ts). */
export const variableName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** What starts a value that is a reference rather than a literal. */
export const REFERENCE = "cns://";

/** The reference to `ref`, as it is written. */
export const referenceText = (ref: SecretAddress) => `${REFERENCE}${ref.mesh}/${ref.name}`;

/** Whether `value` is meant as a reference: it starts with cns://, so a mistyped one is never taken as a literal. */
export const isReference = (value: string) => value.startsWith(REFERENCE);

/** A reference that does not resolve, or is not one: the run stops before anything starts or is written, with exit status 2. */
export class UnresolvedReference extends Error {
  override name = "UnresolvedReference";
}

/** Read `cns://MESH/NAME`. Throws UnresolvedReference, naming the text, when it is not one. */
export function parseReference(text: string): SecretAddress {
  const match = /^cns:\/\/([^/]*)\/(.*)$/.exec(text);
  if (!match || !peerNamePattern.test(match[1]!) || !variableName.test(match[2]!)) {
    throw new UnresolvedReference(`${text} is not a reference to a mesh secret: write cns://MESH/NAME, such as cns://home/GITHUB_PAT.`);
  }
  return { mesh: match[1]!, name: match[2]! };
}

/** One variable a command is to get: a literal value, or a reference to a mesh secret. `from` says where it was given, for messages. */
export type Binding = { variable: string; from: string } & ({ literal: string; ref?: undefined } | { ref: SecretAddress; literal?: undefined });

/** The binding `value` gives `variable`: a reference when it starts with cns://, else the literal. */
export function binding(variable: string, value: string, from: string): Binding {
  if (!variableName.test(variable)) throw new Error(`${from}: ${variable} is not a variable's name: letters, digits and underscores, up to 128, not starting with a digit.`);
  if (!isReference(value)) return { variable, from, literal: value };
  try { return { variable, from, ref: parseReference(value) }; }
  catch (error) { throw new UnresolvedReference(`${from}: ${(error as Error).message}`); }
}

/** `--env VAR=VALUE`, as typed. */
export function parseEnvOption(text: string): Binding {
  const equals = text.indexOf("=");
  if (equals <= 0) throw new Error(`--env takes VAR=VALUE, such as --env GH_TOKEN=cns://home/GITHUB_PAT or --env LOG_LEVEL=debug.`);
  const variable = text.slice(0, equals);
  return binding(variable, text.slice(equals + 1), `--env ${variable}`);
}

/** A run's phase: "idle", "resolving", "started" or "failed", as in the model. */
export type RefsPhase = "idle" | "resolving" | "started" | "failed";

/** A run of a request: the model's phase, cursor, resolved and env. */
export interface RefsRun {
  readonly phase: RefsPhase;
  /** The next binding to resolve. */
  readonly cursor: number;
  /** The value each binding resolved to, in order. */
  readonly resolved: readonly string[];
  /** The variables the command gets, once it started. */
  readonly env: Readonly<Record<string, string>>;
  /** Why the run failed, naming the reference: never a value. */
  readonly failure?: string;
}

export const IDLE: RefsRun = { phase: "idle", cursor: 0, resolved: [], env: {} };

/** A reference's value, or why it does not resolve (no value in it). */
export type Lookup = (ref: SecretAddress) => { value: string } | { reason: string };
/** Whether secrets are locked on this device now. */
export type Locked = () => boolean;
/** Never locked: the steps' default. The commands ask the device's real state instead (secretsLocked, commands/secret-open.ts). */
export const neverLocked: Locked = () => false;

const step = (run: RefsRun, phase: RefsPhase, action: string) => {
  if (run.phase !== phase) throw new Error(`refs: ${action} in phase ${run.phase}`);
};

/** begin: start resolving from the first binding. */
export function begin(run: RefsRun): RefsRun {
  step(run, "idle", "begin");
  return { ...run, phase: "resolving", cursor: 0, resolved: [] };
}

/**
 * resolveOne: the next binding. A literal is its value. A reference resolves only when secrets
 * are not locked, asked first so that nothing is read while they are, and when `lookup` reads
 * it. One that does not resolve fails the run, and the values resolved so far are dropped.
 */
export function resolveOne(run: RefsRun, request: readonly Binding[], lookup: Lookup, locked: Locked = neverLocked): RefsRun {
  step(run, "resolving", "resolveOne");
  const next = request[run.cursor];
  if (!next) throw new Error("refs: resolveOne after the last binding");
  if (next.ref === undefined) return { ...run, cursor: run.cursor + 1, resolved: [...run.resolved, next.literal] };
  const found = locked() ? { reason: "secrets are locked on this device" } : lookup(next.ref);
  if ("value" in found) return { ...run, cursor: run.cursor + 1, resolved: [...run.resolved, found.value] };
  return { ...run, phase: "failed", resolved: [], failure: `${referenceText(next.ref)} (${next.from}) does not resolve: ${found.reason}` };
}

/** Whether the request holds a reference. */
export const hasReference = (request: readonly Binding[]) => request.some((each) => each.ref !== undefined);

/** The environment from the bindings in order: a later binding of a variable replaces an earlier one. */
export function buildEnv(request: readonly Binding[], values: readonly string[]): Record<string, string> {
  const env = new Map<string, string>();
  request.forEach((each, index) => env.set(each.variable, values[index]!));
  // fromEntries makes each name a property of its own, __proto__ too.
  return Object.fromEntries(env);
}

/**
 * The variables whose value is a secret's: those whose last binding is a reference. A literal
 * that a later binding gives a variable replaces the reference before it, and the other way
 * round. What the command prints of these is concealed (ADR 0027); of the literals, nothing.
 */
export function secretVariables(request: readonly Binding[]): string[] {
  const last = new Map<string, boolean>();
  for (const each of request) last.set(each.variable, each.ref !== undefined);
  return [...last].filter(([, secret]) => secret).map(([variable]) => variable);
}

/** start: every binding resolved. The command starts, unless the request has a reference and secrets were locked meanwhile. */
export function start(run: RefsRun, request: readonly Binding[], locked: Locked = neverLocked): RefsRun {
  step(run, "resolving", "start");
  if (run.cursor !== request.length) throw new Error("refs: start before the last binding resolved");
  if (hasReference(request) && locked()) {
    return { ...run, phase: "failed", resolved: [], failure: "secrets were locked on this device before the command started" };
  }
  return { ...run, phase: "started", env: buildEnv(request, run.resolved) };
}

/** A whole run: begin, resolve each binding in order, then start. Ends "started" with the env, or "failed" with why. */
export function resolveAll(request: readonly Binding[], lookup: Lookup, locked: Locked = neverLocked): RefsRun {
  let run = begin(IDLE);
  while (run.phase === "resolving" && run.cursor < request.length) run = resolveOne(run, request, lookup, locked);
  return run.phase === "resolving" ? start(run, request, locked) : run;
}
