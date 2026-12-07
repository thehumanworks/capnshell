import { createHash } from "node:crypto";
import { closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, rmSync, writeSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { makePrivateFileOnWindows } from "./config.js";
import { mayTake, refusal, type InjectPhase, type InjectStep, type Stamp } from "./inject.js";
import { injectNotes, renameRetrying, syncDirectory, writeAtomically } from "./peer-files.js";

/**
 * The file system's part of `cns secret inject -o FILE`: a run of specs/inject.qnt, one method
 * per action of the model, each taking the step the model's guard allows (inject.ts). The
 * command calls them in order; src/inject.spec.test.ts calls them as the model's runs do, with a
 * user writing the target in between and the process ending at any step.
 *
 * The note of what inject wrote at a target is kept in the configuration directory's inject/,
 * one private file per target, named by a hash of its path (notedPath).
 */

const stampOf = (stats: BigIntStats): Stamp => ({ size: String(stats.size), mtimeNs: String(stats.mtimeNs), ino: String(stats.ino), dev: String(stats.dev) });

/** The target's stamp now, without following a link; undefined when nothing is there. */
export function stampAt(target: string): Stamp | undefined {
  try { return stampOf(lstatSync(target, { bigint: true })); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/**
 * The temporary file of a run for `target`: in its folder, so the rename stays on one file
 * system, and always the same name, so that a run finds and removes what one that ended early left.
 */
export const temporaryFile = (target: string) => path.join(path.dirname(target), `.${path.basename(target)}.cns-inject.tmp`);

/**
 * The target's path as the note keeps it: its folder's real path and its name, so that a
 * relative path, a link to the folder or macOS's /var and /private/var name one note.
 */
function notedPath(target: string): string {
  const absolute = path.resolve(target);
  try { return path.join(realpathSync(path.dirname(absolute)), path.basename(absolute)); }
  catch { return absolute; }
}
const noteName = (target: string) => createHash("sha256").update(notedPath(target)).digest("hex");
const stampSchema = z.object({ size: z.string(), mtimeNs: z.string(), ino: z.string(), dev: z.string() });
const noteSchema = z.object({ path: z.string(), stamp: stampSchema });

/**
 * What inject noted for `target`: the stamp of the file it last renamed there; undefined when it
 * noted nothing. A note that cannot be read counts as none, so an unforced run refuses.
 */
export function readNote(target: string): Stamp | undefined {
  const text = injectNotes.read(noteName(target));
  if (text === undefined) return undefined;
  try {
    const note = noteSchema.parse(JSON.parse(text));
    return note.path === notedPath(target) ? note.stamp : undefined;
  } catch { return undefined; }
}

/** Why a run refused to replace the target: inject did not write it, it changed since, or it is a folder. */
export type Refusal = "foreign" | "changed" | "folder";

/** Why a run may not replace what is at `target` now, or undefined when it may: nothing is there, the note matches it, or `force`. */
export function refusalAt(target: string, force: boolean): Refusal | undefined {
  let stats: BigIntStats;
  try { stats = lstatSync(target, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (stats.isDirectory()) return "folder";
  return refusal(stampOf(stats), readNote(target), force);
}

/** One run of inject for `target`, from the moment it starts resolving. */
export class InjectRun {
  #phase: InjectPhase = "resolving";
  #content: Uint8Array | undefined;
  #fd: number | undefined;
  #wrote: Stamp | undefined;
  #refused: Refusal | undefined;
  readonly temporary: string;

  constructor(readonly target: string, readonly force: boolean) { this.temporary = temporaryFile(target); }

  get phase(): InjectPhase { return this.#phase; }
  /** The stamp of the file this run renamed into place. */
  get wrote(): Stamp | undefined { return this.#wrote; }
  /** Why renameOver refused, when it did. */
  get refused(): Refusal | undefined { return this.#refused; }

  #take(step: InjectStep): void {
    if (!mayTake(this.#phase, step)) throw new Error(`inject: ${step} in phase ${this.#phase}`);
  }

  /** resolve: `content` is the filled template, or undefined when a reference did not resolve. Then the run fails and writes nothing. */
  resolve(content: Uint8Array | undefined): void {
    this.#take("resolve");
    this.#content = content;
    this.#phase = content === undefined ? "failed" : "resolved";
  }

  /**
   * writeTemp: remove a leftover temporary file, and create this run's, private from the start:
   * mode 0600, set exactly whatever the umask, or on Windows an ACL for this user alone, while
   * it is still empty. O_EXCL creates a new file and follows no link left at the name.
   */
  writeTemp(): void {
    this.#take("writeTemp");
    rmSync(this.temporary, { force: true });
    const fd = openSync(this.temporary, "wx", 0o600);
    try {
      if (process.platform === "win32") makePrivateFileOnWindows(this.temporary);
      else fchmodSync(fd, 0o600);
    } catch (error) {
      closeSync(fd);
      rmSync(this.temporary, { force: true });
      throw error;
    }
    this.#fd = fd;
    this.#phase = "writing";
  }

  /** finishTemp: write the whole content and flush it, so the rename can only move a complete file. */
  finishTemp(): void {
    this.#take("finishTemp");
    const fd = this.#fd!;
    const content = this.#content!;
    for (let at = 0; at < content.length;) at += writeSync(fd, content, at);
    fsyncSync(fd);
    content.fill(0);
    this.#content = undefined;
    this.#phase = "written";
  }

  /**
   * renameOver: take the temporary file's stamp, which the rename keeps, then check the note
   * against the target and rename the temporary file over it; or refuse and remove the
   * temporary file. In the model the check and the rename are one step; here a write to the
   * target between the two is replaced, the limit the model states.
   */
  renameOver(): void {
    this.#take("renameOver");
    const stamp = stampOf(fstatSync(this.#fd!, { bigint: true }));
    closeSync(this.#fd!);
    this.#fd = undefined;
    try {
      const why = refusalAt(this.target, this.force);
      if (why) {
        rmSync(this.temporary, { force: true });
        this.#refused = why;
        this.#phase = "refused";
        return;
      }
      renameRetrying(this.temporary, this.target);
    } catch (error) {
      rmSync(this.temporary, { force: true });
      this.#phase = "failed";
      throw error;
    }
    syncDirectory(path.dirname(this.target));
    this.#wrote = stamp;
    this.#phase = "renamed";
  }

  /** note: keep the stamp of the file this run renamed into place. */
  note(): void {
    this.#take("note");
    injectNotes.prepare();
    writeAtomically(injectNotes.file(noteName(this.target)), `${JSON.stringify({ path: notedPath(this.target), stamp: this.#wrote })}\n`);
    this.#phase = "idle";
  }

  /** finish: a run that failed or refused ends. */
  finish(): void {
    this.#take("finish");
    this.#phase = "idle";
  }

  /** What the process's end does to a run at any step: its open file closes, and every file stays as it is. */
  close(): void {
    if (this.#fd !== undefined) { try { closeSync(this.#fd); } catch { /* Closed already. */ } }
    this.#fd = undefined;
    this.#content?.fill(0);
    this.#content = undefined;
  }
}
