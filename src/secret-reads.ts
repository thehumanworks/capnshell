import { randomUUID } from "node:crypto";
import { appendAudit, auditPath, clip, type AuditEntry } from "./audit.js";
import { errorMessage } from "./errors.js";
import { ownCallers, type Caller } from "./process-chain.js";
import { begin, mayOpen, note, refuse, release, type ReadOutcome, type ReadPhase } from "./secret-read-rules.js";

/*
 * Each read of a secret's value on this device, on record in the audit log before the value is
 * released (specs/audit.qnt, secret-read-rules.ts; docs/adr/0029-local-secret-reads-and-the-files-grant.md).
 * A read writes its "started" entry with the writer that throws (appendAudit), and opens the value
 * only once that entry is written: no entry, no value. Then it adds its outcome, released or
 * refused, if the log takes it; when it does not, "started" alone stands, which reads as "may have
 * been released". The entries name the secret, its mesh, what it was read for and the processes
 * that asked; never the value.
 */

/** What a value is read for: get, run, remote-run (cns run --secret), tool, inject, send or broker (secret-cli.ts's ReadPurpose). */
export interface ReadRequest { purpose: string; mesh: string; name: string }

export interface ReadRecorder {
  /** Append one entry, or throw. */
  append(entry: AuditEntry): void;
  /** Where the entries go, for the message when one cannot be written. */
  file: string;
  /** The processes that asked, this one first. */
  callers(): Caller[];
  now(): Date;
  id(): string;
}

/** The audit log of this device, as configDirectory() places it. */
export function auditRecorder(file = auditPath()): ReadRecorder {
  return { append: (entry) => appendAudit(entry, { file }), file, callers: ownCallers, now: () => new Date(), id: randomUUID };
}

/** A read the audit log could not take, so its value was not opened. */
export class ReadNotRecorded extends Error {}

/** Characters kept of why a read was refused. */
const MAX_WHY = 512;

/** One read of one secret's value, through the phases of secret-read-rules.ts. */
export class SecretRead {
  phase: ReadPhase = "new";
  readonly #request: ReadRequest;
  readonly #recorder: ReadRecorder;
  readonly #id: string;
  #started: AuditEntry | undefined;

  constructor(request: ReadRequest, recorder: ReadRecorder = auditRecorder()) {
    this.#request = request;
    this.#recorder = recorder;
    this.#id = recorder.id();
  }

  get id(): string { return this.#id; }

  /** The entry for `outcome`: the "started" one, or one that ends the read and shares its start, id and callers. */
  #entry(outcome: ReadOutcome, why?: string): AuditEntry {
    if (outcome === "started") {
      const { purpose, mesh, name } = this.#request;
      return { start: this.#recorder.now().toISOString(), phase: "start", id: this.#id, peer: "this device", fingerprint: null, action: "secret.read", target: name, mesh, purpose, callers: this.#recorder.callers() };
    }
    const { phase: _started, ...started } = this.#started!;
    return { ...started, end: this.#recorder.now().toISOString(), outcome, ...why === undefined ? {} : { error: clip(why, MAX_WHY) } };
  }

  #write(entry: AuditEntry): boolean {
    try { this.#recorder.append(entry); return true; } catch { return false; }
  }

  /** begin: write the "started" entry, or fail for good with a message that names the log. */
  begin(): void {
    const entry = this.#entry("started");
    let failure: unknown;
    try { this.#recorder.append(entry); } catch (error) { failure = error; }
    this.phase = begin(this.phase, failure === undefined);
    if (failure === undefined) { this.#started = entry; return; }
    const { mesh, name } = this.#request;
    throw new ReadNotRecorded(`Cannot record this read of ${mesh}:${name} in the audit log (${this.#recorder.file}): ${errorMessage(failure).replace(/[.\s]*$/, "")}. The value was not read: cns reads a secret here only once the read is on record.`);
  }

  /** Whether the value may be opened now. */
  get mayOpen(): boolean { return mayOpen(this.phase); }

  /** release: the value opened and goes to the one that asked. */
  release(): void { this.phase = release(this.phase); }

  /** refuse: the value did not open, for `why`; the "refused" entry if the log takes it. */
  refuse(why: string): void {
    this.phase = refuse(this.phase);
    this.#write(this.#entry("refused", why));
  }

  /** note: a released read's "released" entry, if the log takes it. */
  note(): void { this.phase = note(this.phase, this.#write(this.#entry("released"))); }
}

/**
 * The value `open` gives, read as `request` says, once the read is on record: it throws
 * ReadNotRecorded, and never calls `open`, when the "started" entry cannot be written.
 */
export function recordedRead<T>(request: ReadRequest, open: () => T, recorder: ReadRecorder = auditRecorder()): T {
  const read = new SecretRead(request, recorder);
  read.begin();
  let value: T;
  try { value = open(); }
  catch (error) {
    read.refuse(errorMessage(error));
    throw error;
  }
  read.release();
  read.note();
  return value;
}

/**
 * As recordedRead, for an `open` that waits, as on a protected device, where the daemon opens the
 * value: the same steps in the same order. The "started" entry is written before `open` is
 * called, so before the daemon is asked; a refusal, as while secrets are locked, ends the read
 * "refused" with the daemon's reason.
 */
export async function recordedReadAsync<T>(request: ReadRequest, open: () => Promise<T>, recorder: ReadRecorder = auditRecorder()): Promise<T> {
  const read = new SecretRead(request, recorder);
  read.begin();
  let value: T;
  try { value = await open(); }
  catch (error) {
    read.refuse(errorMessage(error));
    throw error;
  }
  read.release();
  read.note();
  return value;
}
