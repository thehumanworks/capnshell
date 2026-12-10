import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { makePrivateDirectory } from "./config.js";
import { generateIdentity } from "./identity.js";
import { addJob, findJob, jobNameProblem, pairingProblem, readJobs, removeJob, savedJobsFile, type SavedJob } from "./saved-jobs.js";

const posix = process.platform !== "win32";
const beelink = generateIdentity().publicKey;
const paired = (device: string) => {
  if (device !== "beelink") throw new Error(`No paired device is saved as ${device}. Pair with it first: cns pair. cns peers lists the paired devices.`);
  return { name: device, publicKey: beelink };
};

async function jobsFile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cns-saved-jobs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A folder cns makes private, its ACL too on Windows, as ~/.cns is.
  const home = path.join(dir, "cns");
  makePrivateDirectory(home);
  return savedJobsFile(path.join(home, "daemon.json"));
}

test("the jobs are kept in the configuration folder, as CNS_CONFIG_DIR says, or beside the state --state names", (t) => {
  assert.equal(savedJobsFile(path.join(os.tmpdir(), "x", "daemon.json")), path.join(os.tmpdir(), "x", "daemon-tasks.json"));
  assert.equal(savedJobsFile(path.join(os.tmpdir(), "other.json")), path.join(os.tmpdir(), "other-tasks.json"));
  const previous = process.env.CNS_CONFIG_DIR;
  t.after(() => { if (previous === undefined) delete process.env.CNS_CONFIG_DIR; else process.env.CNS_CONFIG_DIR = previous; });
  delete process.env.CNS_CONFIG_DIR;
  assert.equal(savedJobsFile(), path.join(os.homedir(), ".cns", "daemon-tasks.json"));
  process.env.CNS_CONFIG_DIR = path.join(os.tmpdir(), "elsewhere");
  assert.equal(savedJobsFile(), path.join(os.tmpdir(), "elsewhere", "daemon-tasks.json"));
});

// On Windows the folder's ACL is checked instead (checkPrivateDirectory), which this test cannot loosen.
test("a jobs file in a folder others may write to is not read, and the error says how to make it private", { skip: !posix }, async (t) => {
  const file = await jobsFile(t);
  addJob(file, { name: "watch", device: "beelink", command: "make" }, paired);
  const { chmod } = await import("node:fs/promises");
  await chmod(path.dirname(file), 0o777);
  assert.throws(() => readJobs(file), /^Error: Configuration directory must be private and owned by your user: .+\. To make it private, run: chmod 700 /);
  assert.throws(() => findJob(file, "watch"), /must be private/);
  await chmod(path.dirname(file), 0o700);
  assert.equal(findJob(file, "watch").command, "make");
});

test("a job is saved with its device's key in a private file, found by name, and removed", async (t) => {
  const file = await jobsFile(t);
  assert.deepEqual(readJobs(file), []);
  const saved = addJob(file, { name: "watch", device: "beelink", cwd: "/home/me/code/app", command: "bun run watch" }, paired, 1000);
  assert.deepEqual(saved, { name: "watch", device: "beelink", publicKey: beelink, cwd: "/home/me/code/app", command: "bun run watch", savedAt: 1000 });
  addJob(file, { name: "dev.server", device: "beelink", command: "npm run dev" }, paired, 2000);
  assert.deepEqual(readJobs(file).map((job) => job.name), ["watch", "dev.server"]);
  assert.equal(findJob(file, "dev.server").cwd, undefined);
  // Owner-only: mode 0600 here; on Windows the folder's private ACL, as the daemon's state has.
  if (posix) assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(file, "utf8")).version, 1);
  assert.deepEqual(removeJob(file, "watch"), saved);
  assert.deepEqual(readJobs(file).map((job) => job.name), ["dev.server"]);
  assert.throws(() => removeJob(file, "watch"), /^Error: No job is saved as watch\. cns task lists the saved jobs\.$/);
  assert.throws(() => findJob(file, "watch"), /cns task add watch DEVICE -- COMMAND saves one/);
});

test("a name saved already, one that cannot be a session's, a subcommand's, an unpaired device and no command are refused with what to run", async (t) => {
  const file = await jobsFile(t);
  addJob(file, { name: "watch", device: "beelink", command: "bun run watch" }, paired);
  assert.throws(() => addJob(file, { name: "watch", device: "beelink", command: "other" }, paired),
    /^Error: A job named watch is saved already, for beelink\. To change it: cns task rm watch, then cns task add again\.$/);
  for (const name of ["add", "rm", "list", "help"]) {
    assert.match(jobNameProblem(name)!, new RegExp(`^${name} is a cns task subcommand, so a job cannot have that name\\. Pick another: cns task add NAME DEVICE -- COMMAND\\.$`));
    assert.throws(() => addJob(file, { name, device: "beelink", command: "x" }, paired), /cns task subcommand/);
  }
  for (const name of ["a b", "-d", ".hidden", "x".repeat(65), "", "tab\there"]) {
    assert.throws(() => addJob(file, { name, device: "beelink", command: "x" }, paired), /^Error: A job's name is the name of the session it runs as, and .* cannot be one\. Session names have/);
  }
  assert.doesNotMatch(jobNameProblem("tab\there") ?? "", /\t/);
  assert.equal(jobNameProblem("watch-2.x_y"), undefined);
  assert.throws(() => addJob(file, { name: "build", device: "studio", command: "make" }, paired), /No paired device is saved as studio\. Pair with it first/);
  assert.throws(() => addJob(file, { name: "build", device: "beelink", command: "  " }, paired), /A job needs a command: cns task add build beelink -- COMMAND\./);
  assert.deepEqual(readJobs(file).map((job) => job.name), ["watch"]);
});

test("a damaged file, or one that is not private, is an error that names the file and says what to do, and nothing is written over it", async (t) => {
  const file = await jobsFile(t);
  const damaged = (content: string) => writeFile(file, content, { mode: 0o600 });
  const refused = new RegExp(`^Error: Cannot read the saved jobs from ${file.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}: .+\\. Fix that file, or move it away and save the jobs again with cns task add\\.$`);
  for (const content of [
    "{ not json",
    JSON.stringify({ version: 2, jobs: [] }),
    JSON.stringify({ version: 1, jobs: [{ name: "watch", device: "beelink", publicKey: beelink, command: "x", savedAt: 1, extra: true }] }),
    JSON.stringify({ version: 1, jobs: [{ name: "add", device: "beelink", publicKey: beelink, command: "x", savedAt: 1 }] }),
    JSON.stringify({ version: 1, jobs: [{ name: "w", device: "bee link", publicKey: beelink, command: "x", savedAt: 1 }] }),
    JSON.stringify({ version: 1, jobs: [{ name: "w", device: "beelink", publicKey: "short", command: "x", savedAt: 1 }] }),
    JSON.stringify({ version: 1, jobs: [{ name: "w", device: "beelink", publicKey: beelink, command: "", savedAt: 1 }] }),
    JSON.stringify({ version: 1, jobs: [1, 2].map(() => ({ name: "w", device: "beelink", publicKey: beelink, command: "x", savedAt: 1 })) }),
  ]) {
    await damaged(content);
    assert.throws(() => readJobs(file), refused, content);
    assert.throws(() => addJob(file, { name: "new", device: "beelink", command: "x" }, paired), refused);
    assert.equal(await readFile(file, "utf8"), content);
  }
  // A control character the file holds is not printed as itself.
  await damaged("{\u001b[31m");
  assert.throws(() => readJobs(file), (error: Error) => !error.message.includes("\u001b"));
  if (posix) {
    await damaged(JSON.stringify({ version: 1, jobs: [] }));
    const { chmod } = await import("node:fs/promises");
    await chmod(file, 0o644);
    assert.throws(() => readJobs(file), /must be a private file owned by your user/);
  }
});

test("a job starts only on the device paired under the key it was saved with", () => {
  const job: SavedJob = { name: "watch", device: "beelink", publicKey: beelink, command: "bun run watch", savedAt: 1 };
  assert.equal(pairingProblem(job, { publicKey: beelink }), undefined);
  assert.equal(pairingProblem(job, { publicKey: generateIdentity().publicKey }),
    "The job watch was saved for the device paired as beelink then, and beelink is now another device, with another key, so the job does not start there. If that is the device you mean, save the job again: cns task rm watch, then cns task add watch beelink -- COMMAND.");
  assert.equal(pairingProblem({ ...job, cwd: "/srv" }, undefined),
    "The job watch was saved for beelink, which is no longer paired here. Pair with it again (cns pair), then save the job again: cns task rm watch, then cns task add watch beelink --cwd DIR -- COMMAND.");
});
