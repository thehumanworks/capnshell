import { parseReference, referenceText, UnresolvedReference, type SecretAddress } from "./refs.js";

/**
 * The rules of `cns secret inject`: the model specs/inject.qnt, as pure decisions, and the
 * template's syntax. inject-file.ts does the file system's part and asks these.
 *
 * A run goes resolve -> write the temporary file -> finish it (complete and flushed) -> check
 * the note and rename -> note, and the process can end between any two steps. The rename
 * replaces an existing target only when the note of what inject wrote there matches the target
 * now, or with --force. The note holds the stamp of the temporary file taken just before the
 * rename, never a fresh look at the path after it: a user's edit that lands between the
 * rename and the note would otherwise be noted as inject's own, and replaced by the next run.
 */

/** The phase of a run, as the model names them. */
export type InjectPhase = "idle" | "resolving" | "resolved" | "writing" | "written" | "renamed" | "failed" | "refused";

/** The steps of a run, each the model's action of that name. */
export type InjectStep = "resolve" | "writeTemp" | "finishTemp" | "renameOver" | "note" | "finish";

/** The phase each step needs: the guards of the model's actions. */
const FROM: Record<InjectStep, readonly InjectPhase[]> = {
  resolve: ["resolving"],
  writeTemp: ["resolved"],
  finishTemp: ["writing"],
  renameOver: ["written"],
  note: ["renamed"],
  finish: ["failed", "refused"],
};

/** Whether a run in `phase` may take `step`. */
export const mayTake = (phase: InjectPhase, step: InjectStep) => FROM[step].includes(phase);

/**
 * What tells one version of a file from another: its size and modification time, which a rename
 * keeps, and its inode and device, which a rename keeps too while an editor that saves to a new
 * file changes them. Each a decimal string, from the file system's exact (bigint) numbers.
 * Not the change time: a rename sets it on some systems, so the temporary file's would not be
 * the target's.
 */
export interface Stamp { size: string; mtimeNs: string; ino: string; dev: string }

export const sameStamp = (a: Stamp | undefined, b: Stamp | undefined) =>
  a !== undefined && b !== undefined && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ino === b.ino && a.dev === b.dev;

/** Why a run may not replace the target, or undefined when it may: the model's mayReplace. */
export function refusal(target: Stamp | undefined, noted: Stamp | undefined, force: boolean): "foreign" | "changed" | undefined {
  if (target === undefined || force || sameStamp(noted, target)) return undefined;
  return noted === undefined ? "foreign" : "changed";
}

/** A template: the text between references, and each reference, in order. */
export interface Template {
  /** One more piece than references: the bytes before each reference and after the last. */
  pieces: Uint8Array[];
  refs: SecretAddress[];
}

/**
 * `{{ cns://MESH/NAME }}`, with spaces or tabs, or none, inside the braces. Matched on the bytes
 * read as Latin-1, one character per byte, so that what is not a reference is kept byte for byte.
 */
const REFERENCE = /\{\{[ \t]*(cns:\/\/[^\s{}]*)[ \t]*\}\}/g;

/** The pieces and references of a template. A `{{ cns://... }}` that is not a reference is an error naming its line. */
export function parseTemplate(bytes: Uint8Array, file: string): Template {
  const text = Buffer.from(bytes).toString("latin1");
  const pieces: Uint8Array[] = [];
  const refs: SecretAddress[] = [];
  let from = 0;
  for (const match of text.matchAll(REFERENCE)) {
    let ref: SecretAddress;
    try { ref = parseReference(match[1]!); }
    catch (error) {
      const line = text.slice(0, match.index).split("\n").length;
      throw new UnresolvedReference(`${file}, line ${line}: ${(error as Error).message}`);
    }
    pieces.push(bytes.subarray(from, match.index));
    refs.push(ref);
    from = match.index! + match[0].length;
  }
  pieces.push(bytes.subarray(from));
  return { pieces, refs };
}

/** The distinct secrets a template names, in the order they first appear. */
export function secretsOf(template: Template): SecretAddress[] {
  const seen = new Map<string, SecretAddress>();
  for (const ref of template.refs) if (!seen.has(referenceText(ref))) seen.set(referenceText(ref), ref);
  return [...seen.values()];
}

/** The template with each reference replaced by its value, as it is: no quoting is added. */
export function fill(template: Template, values: ReadonlyMap<string, Uint8Array>): Buffer {
  const parts: Uint8Array[] = [];
  template.pieces.forEach((piece, index) => {
    parts.push(piece);
    const ref = template.refs[index];
    if (ref === undefined) return;
    const value = values.get(referenceText(ref));
    if (value === undefined) throw new Error(`inject: no value for ${referenceText(ref)}`);
    parts.push(value);
  });
  return Buffer.concat(parts);
}
