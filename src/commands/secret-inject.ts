import path from "node:path";
import { readSmallFile } from "../env-file.js";
import { errorMessage } from "../errors.js";
import { fill, parseTemplate, secretsOf, type Template } from "../inject.js";
import { InjectRun, refusalAt, type Refusal } from "../inject-file.js";
import { referenceText, UnresolvedReference } from "../refs.js";
import { openFound, setup } from "./secret-cli.js";
import { secretsLocked, UNLOCK_HINT } from "./secret-open.js";
import { locateAll, type LockCheck } from "./secret-refs.js";

/**
 * `cns secret inject -i TEMPLATE [-o FILE] [--force]`: each `{{ cns://MESH/NAME }}` in the
 * template becomes the secret's value, to stdout or into FILE, by the rules of inject.ts
 * (specs/inject.qnt). Every reference resolves before anything is written.
 */

export interface InjectOptions { input?: string; output?: string; force?: boolean }

/** Stop with exit status 2: a reference did not resolve, and nothing was written; `then` says what to do. */
function unresolved(message: string, then?: string): never {
  process.exitCode = 2;
  throw new UnresolvedReference(`${message.replace(/\.$/, "")}. Nothing was written.${then ? ` ${then}.` : ""}`);
}

/** What to say when a run may not replace `output`. */
function refused(why: Refusal, options: InjectOptions): Error {
  const again = `cns secret inject -i ${options.input} -o ${options.output} --force`;
  if (why === "folder") return new Error(`${options.output} is a folder. Name the file to write in it: cns secret inject -i ${options.input} -o ${path.join(options.output!, "FILE")}.`);
  if (why === "foreign") return new Error(`${options.output} is there already, and cns secret inject did not write it. Nothing was written. To replace it: ${again}.`);
  return new Error(`${options.output} changed since cns secret inject wrote it. Nothing was written. To replace it all the same: ${again}.`);
}

/** The values of the template's secrets, read with purpose `inject`, all or none. */
async function valuesOf(template: Template, locked: LockCheck | undefined): Promise<Map<string, Uint8Array>> {
  const secrets = secretsOf(template);
  const values = new Map<string, Uint8Array>();
  if (!secrets.length) return values;
  const identity = await setup();
  const found = locateAll(identity, secrets.map((ref) => ({ ref, from: "the template" })), "Nothing was written.");
  const isLocked = locked ?? (() => secretsLocked(identity));
  try {
    for (const ref of secrets) {
      if (await isLocked()) unresolved(`${referenceText(ref)} does not resolve: secrets are locked on this device`, UNLOCK_HINT);
      try { values.set(referenceText(ref), await openFound(identity, found.get(referenceText(ref))!, { purpose: "inject" })); }
      catch (error) { unresolved(`${referenceText(ref)} does not resolve: ${errorMessage(error)}`); }
    }
    // As a command's start does (refs.ts): a lock that landed while they were read stops the run.
    if (await isLocked()) unresolved("Secrets were locked on this device while the template's were read", UNLOCK_HINT);
  } catch (error) {
    for (const value of values.values()) value.fill(0);
    throw error;
  }
  return values;
}

/** `cns secret inject`. `locked` says whether secrets are locked on this device: by default its real state (secretsLocked). */
export async function injectSecrets(options: InjectOptions, locked?: LockCheck): Promise<void> {
  const { input, output } = options;
  if (input === undefined) throw new Error("inject needs a template: cns secret inject -i TEMPLATE, and -o FILE to write the result to a file.");
  if (output !== undefined && path.resolve(output) === path.resolve(input)) throw new Error("The result would replace the template. Write it to another file: -o FILE.");
  let template: Template;
  try { template = parseTemplate(readSmallFile(input, "a template"), input); }
  catch (error) { if (error instanceof UnresolvedReference) unresolved(error.message); throw error; }
  const force = options.force === true;
  // A target the rename would refuse as it is now is refused before any value is read. The rename checks again.
  if (output !== undefined) {
    const why = refusalAt(output, force);
    if (why) throw refused(why, options);
  }
  const values = await valuesOf(template, locked);
  const content = fill(template, values);
  for (const value of values.values()) value.fill(0);
  if (output === undefined) {
    process.stdout.write(content);
    content.fill(0);
    return;
  }
  // The steps of the model, in order (inject-file.ts).
  const run = new InjectRun(output, force);
  try {
    run.resolve(content);
    run.writeTemp();
    run.finishTemp();
    run.renameOver();
    if (run.phase === "refused") { run.finish(); throw refused(run.refused!, options); }
    run.note();
  } finally { run.close(); content.fill(0); }
  const count = secretsOf(template).length;
  const privacy = process.platform === "win32" ? "readable by your user alone" : "mode 0600";
  console.log(`Wrote ${output} (${count} ${count === 1 ? "secret" : "secrets"}, ${privacy}).`);
}
