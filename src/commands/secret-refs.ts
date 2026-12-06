import { readEnvFile } from "../env-file.js";
import { errorMessage } from "../errors.js";
import type { Identity } from "../identity.js";
import { inMesh, readMesh } from "../mesh.js";
import { binding, neverLocked, parseEnvOption, referenceText, resolveAll, secretVariables, UnresolvedReference, type Binding, type Locked, type SecretAddress } from "../refs.js";
import { asVariable, readable, setup, type Found, type ReadPurpose } from "./secret-cli.js";

/**
 * `--env VAR=VALUE` and `--env-file FILE` on cns secret run, cns run and cns shell: the bindings
 * read from the command line and the files, and their references resolved here before anything
 * starts, by the rules of refs.ts (specs/refs.qnt).
 */

export interface BindingOptions { env?: string[]; envFile?: string[] }

/** A sentence without its full stop, to go inside another. */
const clause = (text: string) => text.replace(/\.$/, "");

/** Stop with exit status 2: a reference did not resolve. */
function unresolved(error: Error, after: string): never {
  process.exitCode = 2;
  throw new UnresolvedReference(`${clause(error.message)}. ${after}`);
}

/** The bindings in order: each --env-file's variables, file after file, then each --env. A later binding of a variable wins. */
export function bindingsOf(options: BindingOptions): Binding[] {
  const fromFiles = (options.envFile ?? []).flatMap((file) => readEnvFile(file).map((entry) => binding(entry.name, entry.value, `${file}, line ${entry.line}`)));
  return [...fromFiles, ...(options.env ?? []).map(parseEnvOption)];
}

/** The secret `ref` names, as this device reads it, or why it does not resolve. Opens no value. */
export function locate(identity: Identity, ref: SecretAddress): Found | string {
  const state = readMesh(ref.mesh);
  if (!state) return `this device has no mesh named ${ref.mesh}. cns mesh list shows its meshes`;
  if (!inMesh(state, identity.publicKey)) return `this device is no longer listed in the mesh ${ref.mesh}`;
  return readable(identity.publicKey, [state]).find((secret) => secret.name === ref.name)
    ?? `this device holds no secret ${ref.name} in ${ref.mesh}. cns secret list ${ref.mesh} shows the ones here`;
}

/**
 * Every reference of `request` located, without opening a value, so that one that does not
 * resolve stops the run before any value is read. Exit status 2 when one does not.
 */
export function locateAll(identity: Identity, refs: readonly { ref: SecretAddress; from: string }[], after: string): Map<string, Found> {
  const found = new Map<string, Found>();
  for (const { ref, from } of refs) {
    const where = locate(identity, ref);
    if (typeof where === "string") unresolved(new Error(`${referenceText(ref)} (${from}) does not resolve: ${where}`), after);
    found.set(referenceText(ref), where);
  }
  return found;
}

/**
 * The variables --env and --env-file give a command: each reference resolved here, before
 * anything starts, or the run stops with exit status 2 and the reference named. `purpose` is
 * what the values are read for: `run` here, `remote-run` for a command on another device.
 * `locked` says whether secrets are locked on this device; nothing locks them yet.
 */
export async function boundEnv(options: BindingOptions, purpose: ReadPurpose, locked: Locked = neverLocked): Promise<Record<string, string>> {
  return (await bound(options, purpose, locked)).env;
}

/** As boundEnv, and `secret`: the variables of `env` whose value is a secret's, not a literal (refs.ts secretVariables). */
export async function bound(options: BindingOptions, purpose: ReadPurpose, locked: Locked = neverLocked): Promise<{ env: Record<string, string>; secret: string[] }> {
  let request: Binding[];
  try { request = bindingsOf(options); }
  catch (error) { if (error instanceof UnresolvedReference) unresolved(error, "Nothing was started."); throw error; }
  const refs = request.flatMap((each) => each.ref === undefined ? [] : [{ ref: each.ref, from: each.from }]);
  // Literals alone need no identity, and read nothing.
  const identity = refs.length ? await setup() : undefined;
  const found = identity ? locateAll(identity, refs, "Nothing was started.") : new Map<string, Found>();
  const run = resolveAll(request, (ref) => {
    try { return { value: asVariable(identity!, found.get(referenceText(ref))!, purpose) }; }
    catch (error) { return { reason: clause(errorMessage(error)) }; }
  }, locked);
  if (run.phase !== "started") unresolved(new Error(run.failure), "Nothing was started.");
  return { env: run.env, secret: secretVariables(request) };
}
