/**
 * The rules by which a read of a secret's value on this device is on record before the value is
 * released (specs/audit.qnt; docs/adr/0029-local-secret-reads-and-the-files-grant.md). One read
 * goes through these phases, and src/secret-reads.ts, which writes the entries, follows them:
 *
 *   new       nothing written yet
 *   begun     its "started" entry is in the audit log: the value may now be opened
 *   failed    the "started" entry could not be written: nothing is released, ever
 *   released  the value was opened and handed over
 *   noted     a released read's "released" entry is written too
 *   refused   the value did not open (two members set the name, or it does not decrypt): nothing
 *             released; a "refused" entry if the log takes it
 *
 * The steps are the model's actions: begin, release, refuse and note. They are pure: each takes
 * the phase and what happened (whether an entry was written, whether the value opened) and
 * gives the next phase, or throws when the step is not one the phase allows.
 */

export type ReadPhase = "new" | "begun" | "released" | "noted" | "refused" | "failed";

/** What an entry says of the read: the "started" line, then its outcome. */
export type ReadOutcome = "started" | "released" | "refused";

const wrong = (step: string, phase: ReadPhase) => new Error(`A read that is ${phase} cannot be ${step}; this is a bug in cns.`);

/** begin: the "started" entry was `written`, or the read fails for good. */
export function begin(phase: ReadPhase, written: boolean): ReadPhase {
  if (phase !== "new") throw wrong("begun", phase);
  return written ? "begun" : "failed";
}

/** Whether the value may be opened: only for a begun read, whose "started" entry is written. */
export const mayOpen = (phase: ReadPhase) => phase === "begun";

/** release: a begun read's value opened and is handed over. */
export function release(phase: ReadPhase): ReadPhase {
  if (!mayOpen(phase)) throw wrong("released", phase);
  return "released";
}

/** refuse: a begun read's value did not open. Its "refused" entry is written if the log takes it, and changes nothing here. */
export function refuse(phase: ReadPhase): ReadPhase {
  if (phase !== "begun") throw wrong("refused", phase);
  return "refused";
}

/** note: a released read's "released" entry was `written`; if not, it stays released, with "started" alone on record. */
export function note(phase: ReadPhase, written: boolean): ReadPhase {
  if (phase !== "released") throw wrong("noted", phase);
  return written ? "noted" : "released";
}
