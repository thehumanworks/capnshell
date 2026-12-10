import path from "node:path";
import { z } from "zod";
import { checkPrivateDirectory, configDirectory, makePrivateDirectory } from "./config.js";
import { errorMessage, printable } from "./errors.js";
import { peerNamePattern, readPrivateFile, writeAtomically } from "./peer-files.js";
import { publicKeySchema } from "./peers.js";
import { sessionNameSchema } from "./pty.js";

/*
 * Saved jobs, for cns task (docs/adr/0036-saved-jobs.md): the jobs a person starts again and
 * again, each a command in a folder on one paired device. They are kept in one private file in
 * this device's configuration folder, written whole or not at all, and read with a strict schema.
 * A job starts as the named session of its own name, under the device's sessions grants: the file
 * holds names, a key, a folder and a command as typed, and nothing that reaches another device
 * but through cns shell's own calls. cns writes no secret's value here, and a person should not either.
 */

/** cns task's subcommands: no job takes one of their names, so cns task NAME always means the job. */
export const TASK_SUBCOMMANDS = ["add", "rm", "list", "help"] as const;
/** Jobs one device saves at most. */
export const MAX_JOBS = 100;
/** The longest command a job keeps, as cns run and cns shell take one. */
export const MAX_COMMAND = 8192;
/** The largest file read: MAX_JOBS jobs of the longest command fit in it. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const jobSchema = z.strictObject({
  /** The job's name, which is also the name of the session it runs as. */
  name: sessionNameSchema.refine((name) => !(TASK_SUBCOMMANDS as readonly string[]).includes(name), "A job cannot be named as a cns task subcommand."),
  /** The device's name here when the job was saved. */
  device: z.string().regex(peerNamePattern),
  /** The device's key then: the job starts only on the device paired here under it. */
  publicKey: publicKeySchema,
  /** The folder on the device, as typed; the device checks it as the job starts. */
  cwd: z.string().min(1).max(4096).optional(),
  /** The command, in the device's shell syntax, as typed. */
  command: z.string().max(MAX_COMMAND).refine((command) => command.trim() !== "", "A job needs a command."),
  savedAt: z.int(),
});
export type SavedJob = z.infer<typeof jobSchema>;
const fileSchema = z.strictObject({
  version: z.literal(1),
  jobs: z.array(jobSchema).max(MAX_JOBS).refine((jobs) => new Set(jobs.map((job) => job.name)).size === jobs.length, "Two jobs have the same name."),
});

/**
 * The file that holds the saved jobs: daemon-tasks.json in this device's configuration folder
 * (configDirectory: ~/.cns, or CNS_CONFIG_DIR), where its peers and queued commands are; with
 * --state FILE, beside FILE, as FILE without .json plus -tasks.json, as kept forwards are.
 */
export function savedJobsFile(state?: string): string {
  if (state === undefined) return path.join(configDirectory(), "daemon-tasks.json");
  const file = path.resolve(state);
  return path.join(path.dirname(file), `${path.basename(file, ".json")}-tasks.json`);
}

/**
 * Every saved job, in the order saved; [] when none is. The file must be a private regular file
 * (readPrivateFile: its mode on POSIX) in a private folder (checkPrivateDirectory: owner and mode
 * on POSIX, the ACL on Windows, where a file's own mode says nothing), or nothing is read from it.
 * A file that is damaged is an error that names it and says what to do.
 */
export function readJobs(file: string): SavedJob[] {
  const refused = (error: unknown) => new Error(`Cannot read the saved jobs from ${file}: ${printable(errorMessage(error))}. Fix that file, or move it away and save the jobs again with cns task add.`, { cause: error });
  let text: string | undefined;
  try { text = readPrivateFile(file, "The saved jobs' file", MAX_FILE_BYTES); }
  catch (error) { throw refused(error); }
  if (text === undefined) return [];
  // Before anything in it is used: its error says how to make the folder private.
  checkPrivateDirectory(path.dirname(file));
  try { return fileSchema.parse(JSON.parse(text)).jobs; }
  catch (error) { throw refused(error); }
}

/** Write every job, whole or not at all, into a private folder. */
function writeJobs(file: string, jobs: SavedJob[]): void {
  const directory = path.dirname(file);
  makePrivateDirectory(directory);
  checkPrivateDirectory(directory);
  writeAtomically(file, JSON.stringify(fileSchema.parse({ version: 1, jobs }), null, 2) + "\n");
}

/** Why `name` cannot be a job's name, with what to run instead; undefined when it can. */
export function jobNameProblem(name: string): string | undefined {
  if ((TASK_SUBCOMMANDS as readonly string[]).includes(name)) return `${name} is a cns task subcommand, so a job cannot have that name. Pick another: cns task add NAME DEVICE -- COMMAND.`;
  const parsed = sessionNameSchema.safeParse(name);
  if (!parsed.success) return `A job's name is the name of the session it runs as, and ${printable(name)} cannot be one. ${parsed.error.issues[0]!.message}`;
  return undefined;
}

/**
 * Save a new job for the device `paired` finds paired here (resolvePeer), with its key; a name
 * that cannot be a job's, or is saved already, is refused first, with what to run.
 */
export function addJob(file: string, job: Omit<SavedJob, "savedAt" | "publicKey">, paired: (device: string) => { name: string; publicKey: string }, now = Date.now()): SavedJob {
  const problem = jobNameProblem(job.name);
  if (problem) throw new Error(problem);
  if (!job.command.trim()) throw new Error(`A job needs a command: cns task add ${job.name} ${job.device} -- COMMAND.`);
  if (job.command.length > MAX_COMMAND) throw new Error(`A job's command holds at most ${MAX_COMMAND} characters.`);
  const jobs = readJobs(file);
  const saved = jobs.find((each) => each.name === job.name);
  if (saved) throw new Error(`A job named ${job.name} is saved already, for ${saved.device}. To change it: cns task rm ${job.name}, then cns task add again.`);
  if (jobs.length >= MAX_JOBS) throw new Error(`At most ${MAX_JOBS} jobs are saved. Remove one first: cns task lists them, cns task rm NAME removes one.`);
  const device = paired(job.device);
  const added: SavedJob = { name: job.name, device: device.name, publicKey: device.publicKey,...job.cwd === undefined ? {} : { cwd: job.cwd }, command: job.command, savedAt: now };
  writeJobs(file, [...jobs, added]);
  return added;
}

/** Remove a saved job and return it; an unknown name is refused, with what to run. */
export function removeJob(file: string, name: string): SavedJob {
  const jobs = readJobs(file);
  const job = jobs.find((each) => each.name === name);
  if (!job) throw new Error(`No job is saved as ${printable(name)}. cns task lists the saved jobs.`);
  writeJobs(file, jobs.filter((each) => each !== job));
  return job;
}

/** The saved job `name`, or an error that says how to list or save one. */
export function findJob(file: string, name: string): SavedJob {
  const job = readJobs(file).find((each) => each.name === name);
  if (!job) throw new Error(`No job is saved as ${printable(name)}. cns task lists the saved jobs; cns task add ${printable(name)} DEVICE -- COMMAND saves one.`);
  return job;
}

/** The command to save `job` again, for its device as it is paired now. */
const saveAgain = (job: SavedJob) => `cns task rm ${job.name}, then cns task add ${job.name} ${job.device}${job.cwd === undefined ? "" : " --cwd DIR"} -- COMMAND`;

/**
 * Why the job may not start on the device paired here as `paired` (getPeer of its device's name),
 * with what to run; undefined when that is the device the job was saved for, under the same key.
 */
export function pairingProblem(job: SavedJob, paired: { publicKey: string } | undefined): string | undefined {
  if (!paired) return `The job ${job.name} was saved for ${job.device}, which is no longer paired here. Pair with it again (cns pair), then save the job again: ${saveAgain(job)}.`;
  if (paired.publicKey !== job.publicKey) return `The job ${job.name} was saved for the device paired as ${job.device} then, and ${job.device} is now another device, with another key, so the job does not start there. If that is the device you mean, save the job again: ${saveAgain(job)}.`;
  return undefined;
}
