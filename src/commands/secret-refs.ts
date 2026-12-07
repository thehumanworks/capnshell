import { readEnvFile } from "../env-file.js";
import { errorMessage } from "../errors.js";
import type { Identity } from "../identity.js";
import { inMesh, readMesh } from "../mesh.js";
import { SECRETS_KEY_VARIABLE } from "../program-env.js";
import { begin, binding, hasReference, IDLE, parseEnvOption, referenceText, resolveOne, secretVariables, start, UnresolvedReference, type Binding, type SecretAddress } from "../refs.js";
import { asVariable, readable, setup, type Found, type ReadPurpose } from "./secret-cli.js";
import { secretsLocked, UNLOCK_HINT } from "./secret-open.js";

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
  const request = [...fromFiles, ...(options.env ?? []).map(parseEnvOption)];
  // Dropped from every command's environment (program-env.ts): say so, rather than start a command without it.
  const key = request.find((each) => each.variable.toUpperCase() === SECRETS_KEY_VARIABLE);
  if (key) throw new Error(`${key.from}: no command cns starts gets ${SECRETS_KEY_VARIABLE}, which holds this device's secrets key, so it cannot be set for one.`);
  return request;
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

/** Whether secrets are locked on this device now, which may take asking the daemon. */
export type LockCheck = () => boolean | Promise<boolean>;

/**
 * The variables --env and --env-file give a command: each reference resolved here, before
 * anything starts, or the run stops with exit status 2 and the reference named. `purpose` is
 * what the values are read for: `run` here, `remote-run` for a command on another device.
 * `locked` says whether secrets are locked on this device: by default its real state
 * (secretsLocked), asked before each reference is read and again at the start.
 */
export async function boundEnv(options: BindingOptions, purpose: ReadPurpose, locked?: LockCheck): Promise<Record<string, string>> {
  return (await bound(options, purpose, locked)).env;
}

/** As boundEnv, and `secret`: the variables of `env` whose value is a secret's, not a literal (refs.ts secretVariables). */
export async function bound(options: BindingOptions, purpose: ReadPurpose, locked?: LockCheck): Promise<{ env: Record<string, string>; secret: string[] }> {
  let request: Binding[];
  try { request = bindingsOf(options); }
  catch (error) { if (error instanceof UnresolvedReference) unresolved(error, "Nothing was started."); throw error; }
  const refs = request.flatMap((each) => each.ref === undefined ? [] : [{ ref: each.ref, from: each.from }]);
  // Literals alone need no identity, and read nothing.
  const identity = refs.length ? await setup() : undefined;
  const found = identity ? locateAll(identity, refs, "Nothing was started.") : new Map<string, Found>();
  const isLocked = locked ?? (() => secretsLocked(identity!));
  // The steps of resolveAll (refs.ts), one at a time, as reading a value and asking whether
  // secrets are locked both wait: each step gets the answers it asks for, found beforehand.
  let wasLocked = false;
  let run = begin(IDLE);
  while (run.phase === "resolving" && run.cursor < request.length) {
    const next = request[run.cursor]!;
    const lockedNow = next.ref !== undefined && await isLocked();
    let read: { value: string } | { reason: string } = { reason: "" };
    if (next.ref !== undefined && !lockedNow) {
      try { read = { value: await asVariable(identity!, found.get(referenceText(next.ref))!, purpose) }; }
      catch (error) { read = { reason: clause(errorMessage(error)) }; }
    }
    wasLocked = lockedNow;
    run = resolveOne(run, request, () => read, () => lockedNow);
  }
  if (run.phase === "resolving") {
    const lockedAtStart = hasReference(request) && await isLocked();
    wasLocked = lockedAtStart;
    run = start(run, request, () => lockedAtStart);
  }
  if (run.phase !== "started") unresolved(new Error(run.failure), wasLocked ? `Nothing was started. ${UNLOCK_HINT}.` : "Nothing was started.");
  return { env: run.env, secret: secretVariables(request) };
}
