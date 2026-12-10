import path from "node:path";
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import type { RpcStub } from "capnweb";
import { z } from "zod";
import { DEFAULT_UNTIL_MS, describeExit, formatSessions } from "../session-text.js";
import { copy, duration, PARALLEL_FILES, remoteSide, size, type Side } from "../commands/copy.js";
import { AT_ONCE, atOnce, failure, MAX_REASON_CHARS } from "../at-once.js";
import { shellWord } from "../paste.js";
import { concealResult, variablePatterns } from "../concealed-output.js";
import { errorMessage, sentence, shorten, strictlyPrintable } from "../errors.js";
import { ALL_MATCHES, DEVICE_MATCHES, FIND_TIMEOUT_MS, foundNotes, namePattern, newestFirst, searchOn, tooComplex, type Failed, type Link as SearchLink, type Narrowing, type Searched } from "../find.js";
import { CNS_VERSION, describeVersion, reportedVersion, versionOrder } from "../version.js";
import { explainDenial, type Grant } from "../peers.js";
import { formatEverywhere, LIST_TIMEOUT_MS, listEverywhere, pickDevice, type DeviceSessions } from "../fleet-sessions.js";
import { MAX_KEYS } from "../keys.js";
import { commandSchema, MAX_ENV_VARIABLES } from "../platform.js";
import { byNewest, mainFile, type SkillFile } from "../skills.js";
import {
  listedName, MAX_DIRECTORY_ENTRIES, MAX_FILE_CHUNK_BYTES, MAX_GLOB_RESULTS, MAX_NAME_LENGTH, MAX_SCREEN_HISTORY, MAX_TIMEOUT_MS, MAX_WRITE_BYTES, sessionNameSchema,
  type PtyExit, type PtyScreen, type PtySessionInfo, type RunResult, type ShellApi, type ShellInfo,
} from "../shell.js";
import { plain, type RemoteNamedPty } from "../terminal.js";
import type { PeerSummary, RemoteFiles } from "../console.js";
import type { Link, McpTarget, PeerFiles, Reachable } from "./target.js";

/** Agents rarely mean to wait forever, and some clients give up silently. */
export const DEFAULT_RUN_TIMEOUT_MS = 120_000;
/** Each of stdout, stderr and a screen is shortened to this many characters in a result. */
export const MAX_RESULT_CHARS = 30_000;
const PROGRESS_MS = 10_000;

const instructions = `cns runs commands and terminal programs on other machines ("peers") as the user running cns there.
- list_peers shows each peer's operating system and shell. Commands use that shell's syntax: Bash on Linux and macOS, Windows PowerShell on Windows.
- run_command starts a fresh non-interactive shell for every call and returns when the command finishes. cd and variables do not persist; pass cwd instead. Stdin is closed. To run the same command on several peers, such as to check each one, pass peers, their names or "all", in one call rather than one call for each.
- For interactive programs, REPLs, TUIs, servers and watchers, use a named session: start_session, then send_keys and read_screen, then kill_session. Sessions keep running between calls until killed, and other clients of the same peer can see them. A session whose program has ended keeps its final screen for an hour, then the peer removes it.
- To see what runs where, call list_sessions without peer: it lists every peer's sessions at once, each with its peer. send_keys and read_screen find the peer that runs a session by its name; pass peer when the result says several might, and read their note, which names each peer that did not answer.
- To wait for a program, pass until to read_screen or send_keys rather than sleeping.
- For files on a peer, use read_file, write_file, list_directory and glob rather than cat, echo or ls through run_command. Paths are in the peer's own syntax; relative ones start from the default working directory.
- To find a file by name when you do not know which peer or folder holds it, use find_files: it searches every peer at once and lists the matches newest first.
- To move a file or directory from one peer to another, use copy_files, not read_file and write_file: the bytes go from peer to peer, and only counts, sizes and hashes come back.
- Peers keep agent skills in ~/.agents/skills: list_skills shows each one's name and description, read_skill reads its SKILL.md and then the files it points to, and search_skills finds text in them. When a task matches a skill's description, read that skill first and follow it.
- For mesh secrets, such as API keys and tokens, list_secrets shows the names a peer holds. Pass names as secrets to run_command or start_session: the peer sets them as the program's environment variables, and their values never appear in results unless the program prints them. A value run_command's program prints comes back as <concealed by cns> from a peer on a current cns; a session's screen shows it as it is. Do not print them.
- Name a peer by the name list_peers gives it. A paired device keeps its name, but its ID (such as p4) changes whenever it reconnects, so pass an ID only for a peer that has no name. When several peers are connected, pass peer to choose one.`;

const peer = z.string().min(1).max(64).optional()
  .describe("The peer's name from list_peers, such as studio. Pass its ID only when it has no name: a paired device's ID changes whenever it reconnects. May be omitted when only one peer is connected.");
const name = sessionNameSchema.describe("Session name: 1-64 letters, digits, '.', '_' or '-'.");
const cwd = z.string().min(1).max(4096).optional()
  .describe("Absolute working directory on the peer, in its own path syntax. Defaults to the peer user's home directory.");
const until = z.string().min(1).max(4096).optional()
  .describe("Wait until the visible screen contains this text, the program ends or waitMs passes, then return the screen.");
const waitMs = z.int().min(0).max(MAX_TIMEOUT_MS).optional()
  .describe(`With until, how long to wait in milliseconds. Default ${DEFAULT_UNTIL_MS}; 0 waits until the text appears or the program ends.`);
const dimension = z.int().min(1).max(1000);
const secrets = z.array(z.string().regex(/^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}:)?[A-Za-z_][A-Za-z0-9_]{0,127}$/, "A secret is NAME, or MESH:NAME when two meshes hold the name."))
  .min(1).max(MAX_ENV_VARIABLES).optional()
  .describe("Mesh secrets the peer holds, such as API keys, to set as the program's environment variables: each NAME, or MESH:NAME, from list_secrets. " +
    "The peer opens its own copies, so values never pass through this server or show in results unless the program prints them; " +
    "in run_command's output the peer then puts <concealed by cns> in their place.");

const exitSchema = z.object({
  exitCode: z.int().nullable(),
  signal: z.string().nullable(),
  timedOut: z.boolean(),
  elapsedMs: z.number(),
  error: z.string().nullable().describe("Why cns ended the program, when it did not exit by itself."),
});
const screenSchema = z.object({
  text: z.string().describe("The rendered rows joined with newlines, without trailing spaces or blank rows at the bottom."),
  cols: z.int(),
  rows: z.int(),
  cursor: z.object({ x: z.int(), y: z.int() }).describe("Zero-based cursor column and row on the visible screen."),
  alternateScreen: z.boolean().describe("True while a full-screen program uses the alternate screen."),
  title: z.string(),
});
const sessionSchema = z.object({
  name: z.string(),
  command: z.string().nullable().describe("Null for a login shell."),
  cwd: z.string(),
  pid: z.int(),
  cols: z.int(),
  rows: z.int(),
  title: z.string(),
  startedAt: z.string(),
  running: z.boolean(),
  exit: exitSchema.nullable(),
  viewers: z.int().describe("Terminals attached with cns shell --attach."),
});
const viewSchema = {
  running: z.boolean(),
  exit: exitSchema.nullable(),
  matched: z.boolean().optional().describe("With until: whether the text appeared."),
  screen: screenSchema,
};

const peerSchema = z.object({
  id: z.string().describe("The peer's ID for now: it changes whenever the peer reconnects. Pass name as `peer` instead when there is one."),
  name: z.string().optional().describe("For a device paired with this one: its saved name, which stays the same across reconnects. Pass it as `peer`."),
  fingerprint: z.string().optional().describe("For a paired device: its identity's fingerprint."),
  hostname: z.string(),
  platform: z.string().describe("Node.js platform name, such as linux, darwin or win32."),
  os: z.string().describe("linux, mac, windows or wsl."),
  shell: z.string().describe("Bash or PowerShell: the syntax run_command and sessions use."),
  home: z.string().describe("The default working directory."),
  pid: z.int().describe("Process ID of cns on the peer."),
  version: z.string().optional().describe("The cns version the peer runs; absent for a release too old to report it."),
});
const runInput = z.strictObject({
  command: commandSchema.describe("One command string in the peer shell's syntax, up to 8192 characters."),
  peer,
  peers: z.union([z.array(z.string().min(1).max(64)).min(1).max(100), z.literal("all")]).optional()
    .describe("Run the command on several peers at once, in place of peer: their names from list_peers, or \"all\" for every peer this server may reach, answering or not. " +
      "results then holds each peer's exit code and output, and notes names each peer it did not run on, with why and what to run."),
  cwd,
  timeoutMs: z.int().min(0).max(MAX_TIMEOUT_MS).optional()
    .describe(`Kill the command's process tree after this many milliseconds. Default ${DEFAULT_RUN_TIMEOUT_MS}; 0 means no deadline.`),
  secrets,
});
const ranOutput = z.object({
  peer: z.string(),
  exitCode: z.int().nullable(),
  signal: z.string().nullable().describe("The signal that ended the command, if any."),
  timedOut: z.boolean(),
  elapsedMs: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean().describe("True when some output is missing: beyond the peer's 1 MiB limit, or shortened in this result."),
});
/** One peer's result as it always was; with peers, one for each peer the command ran on. */
const runOutput = ranOutput.partial().extend({
  results: z.array(ranOutput).optional().describe("With peers: the result on each peer the command ran on, by its name, in the order asked."),
  notes: z.array(z.string()).optional().describe("With peers: a line for each peer the command did not run on, with why and what to run."),
});
const startInput = z.strictObject({
  name,
  command: commandSchema.optional().describe("One command string in the peer shell's syntax. Omit for a login shell."),
  peer,
  cwd,
  cols: dimension.optional().describe("Terminal width. Default 80."),
  rows: dimension.optional().describe("Terminal height. Default 24."),
  term: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/).optional().describe("TERM for the program. Default xterm-256color."),
  timeoutMs: z.int().min(0).max(MAX_TIMEOUT_MS).optional().describe("End the program after this many milliseconds. Default: no limit."),
  secrets,
  until,
  waitMs,
});
const pickedPeer = "Without peer, when several are connected: the peer whose session by this name was used.";
const pickedNote = "Without peer, when several are connected: which peer was used, and each peer that may have a session by this name too, as it did not answer or does not let this server list its sessions: the name was not checked there.";
/** peer for send_keys and read_screen, which find the session's peer when it is left out. */
const sessionPeerArgument = z.string().min(1).max(64).optional()
  .describe("The peer's name from list_peers. May be omitted: when several are connected, the one peer that runs a session by this name is used, and the result names it.");
const keysInput = z.strictObject({
  name,
  keys: z.array(z.string().max(65_536)).min(1).max(MAX_KEYS).describe("Key names and text, sent in order."),
  literal: z.boolean().optional().describe("Type every item as text, without key names."),
  peer: sessionPeerArgument,
  until,
  waitMs,
});
const keysOutput = z.object({
  sent: z.int().describe("How many items were sent."),
  running: viewSchema.running.optional(),
  exit: viewSchema.exit.optional(),
  matched: viewSchema.matched,
  screen: screenSchema.optional(),
  peer: z.string().optional().describe(pickedPeer),
  note: z.string().optional().describe(pickedNote),
});
const screenInput = z.strictObject({
  name,
  peer: sessionPeerArgument,
  until,
  waitMs,
  history: z.int().min(0).max(MAX_SCREEN_HISTORY).optional().describe("Also return up to this many scrollback lines above the screen."),
});
const destructive = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const observing = { readOnlyHint: true, openWorldHint: false };

type Exit = z.infer<typeof exitSchema>;
type Screen = z.infer<typeof screenSchema>;
interface View { running: boolean; exit: Exit | null; matched?: boolean; screen: Screen }

const toExit = ({ exitCode, signal, timedOut, elapsedMs, error }: PtyExit): Exit => ({ exitCode, signal, timedOut, elapsedMs, error });
const toSession = (info: PtySessionInfo): z.infer<typeof sessionSchema> => ({
  name: info.name, command: info.command, cwd: info.cwd, pid: info.pid, cols: info.cols, rows: info.rows, title: info.title,
  startedAt: info.startedAt, running: info.running, exit: info.exit && toExit(info.exit), viewers: info.viewers,
});

// Never cut between the two halves of a surrogate pair.
const isLowSurrogate = (text: string, index: number) => /[\uDC00-\uDFFF]/.test(text[index] ?? "");

/**
 * Keep the start and the end of long text, where commands report what they did and how it ended.
 * `length` is the whole text's, when `text` is what keep() kept of it.
 */
export function clip(text: string, limit = MAX_RESULT_CHARS, length = text.length): { text: string; clipped: boolean } {
  if (length <= limit) return { text, clipped: false };
  let head = Math.floor(limit / 5);
  let tail = text.length - (limit - head);
  if (isLowSurrogate(text, head)) head--;
  if (isLowSurrogate(text, tail)) tail++;
  return { text: `${text.slice(0, head)}\n[... ${tail - head + length - text.length} characters omitted ...]\n${text.slice(tail)}`, clipped: true };
}

/** As much of the start and end of `text` as clip() keeps of it within any limit up to MAX_RESULT_CHARS, and its whole length. */
function keep(text: string): { text: string; length: number } {
  // A character more at each end, for clip()'s test for half a surrogate pair.
  const head = Math.floor(MAX_RESULT_CHARS / 5) + 1;
  const tail = MAX_RESULT_CHARS - head + 2;
  // Joined into a copy of their own: slices, and a + of them, would point into the whole text and keep it all held.
  return { text: text.length <= head + tail ? text : [text.slice(0, head), text.slice(-tail)].join(""), length: text.length };
}

function toScreen(screen: PtyScreen): Screen {
  const { text } = clip(screen.text.replace(/\n+$/, ""));
  return { text, cols: screen.cols, rows: screen.rows, cursor: { x: screen.cursor.x, y: screen.cursor.y }, alternateScreen: screen.alternateScreen, title: screen.title };
}

/** Capture a session's screen, or first wait for some text to appear on it. */
async function look(session: RemoteNamedPty, options: { until?: string; waitMs?: number; history?: number }): Promise<View> {
  const history = options.history ?? 0;
  if (options.until === undefined) {
    const [screen, info] = await Promise.all([plain(session.capture({ history })), plain(session.info())]);
    return { running: info.running, exit: info.exit && toExit(info.exit), screen: toScreen(screen) };
  }
  const waited = await plain(session.wait({ text: options.until, timeoutMs: options.waitMs ?? DEFAULT_UNTIL_MS, history }));
  const exit = waited.running ? null : (await plain(session.info())).exit;
  return { running: waited.running, exit: exit && toExit(exit), matched: waited.matched, screen: toScreen(waited.screen) };
}

function describeView(sessionName: string, view: View, options: { until?: string; waitMs?: number }): string {
  const state = view.running ? "running" : view.exit ? describeExit(view.exit) : "ended";
  const quoted = JSON.stringify(options.until);
  let status = `${sessionName}: ${state}`;
  if (view.matched) status = `${sessionName}: showing ${quoted}; ${state}`;
  else if (view.matched === false) {
    status = view.running
      ? `${sessionName}: timed out after ${options.waitMs ?? DEFAULT_UNTIL_MS} ms waiting for ${quoted}; still running`
      : `${sessionName}: ${state} before showing ${quoted}`;
  }
  const title = view.screen.title ? ` · title ${JSON.stringify(view.screen.title)}` : "";
  return `[${status} · ${view.screen.cols}x${view.screen.rows}${title}]\n${view.screen.text}`;
}

/** Report elapsed time while a call runs, when the client asked for progress; a function says what is done by then. */
function reportProgress(ctx: ServerContext, activity: string | ((seconds: number) => string)): () => void {
  const token = ctx.mcpReq._meta?.progressToken;
  if (token === undefined) return () => {};
  const started = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - started) / 1000);
    ctx.mcpReq.notify({
      method: "notifications/progress",
      params: { progressToken: token, progress: seconds, message: typeof activity === "string" ? `${activity} for ${seconds} s` : activity(seconds) },
    }).catch(() => { /* The request has ended. */ });
  }, PROGRESS_MS);
  return () => clearInterval(timer);
}

/**
 * The most of a failed call's message the agent reads. A device's own error passes here whole when
 * nothing nearer cut it, and a device may send megabytes of one. This server's own messages, with
 * the calls and commands to run next or a device per line, are far shorter, so none is cut.
 */
const MAX_ERROR_CHARS = 8192;
/** An error whose message this server has kept within bounds itself, with any device's part cut: invoke shows it whole. */
class Bounded extends Error {}

/**
 * Run one tool call on its own connection. Cancelling the call closes the
 * connection, which ends the remote work it started. Failures become error
 * results the agent can read, as the MCP spec asks for tool execution errors.
 */
async function invoke(target: McpTarget, ctx: ServerContext, activity: string | ((seconds: number) => string) | undefined,
  work: (link: Link) => Promise<{ text: string; structured: Record<string, unknown> }>): Promise<CallToolResult> {
  const signal = ctx.mcpReq.signal;
  let link: Link | undefined;
  const cancel = () => link?.close();
  signal.addEventListener("abort", cancel, { once: true });
  const stopProgress = activity === undefined ? () => {} : reportProgress(ctx, activity);
  try {
    link = await target.open(signal);
    // An abort while the connection opened found no link to close.
    signal.throwIfAborted();
    const { text, structured } = await work(link);
    return { content: [{ type: "text", text }], structuredContent: structured };
  } catch (error) {
    // The SDK sends nothing for a cancelled request.
    if (signal.aborted) throw error;
    // Cut before the hint is worked out, so an over-long message gets none.
    const said = error instanceof Bounded ? error.message : shorten(errorMessage(error), MAX_ERROR_CHARS);
    const message = link?.lost ? `Lost the connection to ${target.label}: ${said}` : explainDenial(said, target.device);
    return { content: [{ type: "text", text: message }], isError: true };
  } finally {
    stopProgress();
    signal.removeEventListener("abort", cancel);
    link?.close();
  }
}

/** Use a named session's handle for the length of one call. */
async function withSession<T>(link: Link, peerId: string, sessionName: string, use: (session: RemoteNamedPty) => Promise<T>): Promise<T> {
  const session = await link.controller.ptySession(peerId, sessionName);
  try { return await use(session); }
  finally { session[Symbol.dispose](); }
}

/**
 * What run_command says of a command that ran on `peer`: how it ended, and each of its streams within `limit` characters.
 * `lengths` are its streams' whole lengths, when `result` holds what keep() kept of them.
 */
function ran(peer: string, result: RunResult, timeoutMs: number, limit = MAX_RESULT_CHARS,
  lengths = { stdout: result.stdout.length, stderr: result.stderr.length }): { text: string; structured: z.infer<typeof ranOutput>; clipped: boolean } {
  const stdout = clip(result.stdout, limit, lengths.stdout);
  const stderr = clip(result.stderr, limit, lengths.stderr);
  const status = result.timedOut ? `Timed out after ${timeoutMs} ms; its processes were killed`
    : result.exitCode !== null ? `Exit code ${result.exitCode}` : `Killed by ${result.signal ?? "a signal"}`;
  const lines = [`${status} (${result.elapsedMs} ms).`];
  if (stdout.text) lines.push("--- stdout ---", stdout.text);
  if (stderr.text) lines.push("--- stderr ---", stderr.text);
  if (!stdout.text && !stderr.text) lines.push("(no output)");
  if (result.truncated) lines.push("[The peer discarded output beyond 1 MiB.]");
  return {
    text: lines.join("\n"),
    structured: {
      peer, exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, elapsedMs: result.elapsedMs,
      stdout: stdout.text, stderr: stderr.text, truncated: result.truncated || stdout.clipped || stderr.clipped,
    },
    clipped: stdout.clipped || stderr.clipped,
  };
}

/** The output a run_command result with peers holds from all those it ran on: no more than one peer's can. */
export const MAX_PEERS_OUTPUT_CHARS = 2 * MAX_RESULT_CHARS;
/** How long a peer has to answer before its command is sent, so one that does not holds up none of the others. */
const REACH_MS = 10_000;
/** How long past its timeoutMs a peer has to say how its command ended, as its link can stop answering. */
const RUN_GRACE_MS = 5_000;

/** Lines read_file returns when the call does not say. */
export const DEFAULT_READ_LINES = 2000;
/** Entries list_directory and paths glob return when the call does not say. */
export const DEFAULT_LIST_LIMIT = 1000;
/** The furthest into a file read_file reads to reach the lines asked for. */
export const MAX_SCAN_BYTES = 64 * 1024 * 1024;
/** A NUL byte in this much of a file's start marks it as binary. */
const BINARY_SNIFF_BYTES = 8192;

const filePath = z.string().min(1).max(32768)
  .describe("Path on the peer, in its own syntax. Relative paths and ~ start from the default working directory and the peer user's home.");
const directoryPath = filePath.optional()
  .describe("Directory on the peer, in its own syntax. Defaults to the default working directory, else the peer user's home.");
const listLimit = z.int().min(1).max(MAX_GLOB_RESULTS).optional();
const kindSchema = z.enum(["file", "directory", "symlink", "other"]);
const readInput = z.strictObject({
  path: filePath,
  peer,
  offset: z.int().min(1).max(Number.MAX_SAFE_INTEGER).optional().describe("First line to return, counting from 1. Default 1."),
  limit: z.int().min(1).max(1_000_000).optional().describe(`How many lines to return at most. Default ${DEFAULT_READ_LINES}.`),
});
const readOutput = z.object({
  peer: z.string(),
  path: z.string().describe("The absolute path read."),
  content: z.string().describe("The lines returned, exactly as in the file, joined with newlines."),
  startLine: z.int(),
  endLine: z.int().describe("The last line returned; startLine - 1 when none were."),
  totalLines: z.int().nullable().describe("Lines in the file, when the read reached its end."),
  size: z.int().describe("The file's size in bytes."),
  truncated: z.boolean().describe("True when the file goes on beyond endLine."),
  nextOffset: z.int().nullable().describe("The offset that continues the read, when truncated."),
});
const writeInput = z.strictObject({
  path: filePath,
  content: z.string().max(MAX_WRITE_BYTES).describe(`The whole new content, written as UTF-8, up to ${MAX_WRITE_BYTES / 1024 / 1024} MiB.`),
  peer,
});
const listInput = z.strictObject({
  path: directoryPath,
  peer,
  limit: listLimit.describe(`How many entries to return at most. Default ${DEFAULT_LIST_LIMIT}.`),
});
const globInput = z.strictObject({
  pattern: z.string().min(1).max(1024).describe("Glob pattern matched against paths relative to path, such as **/*.ts or src/*.{js,json}."),
  path: directoryPath,
  ignore: z.array(z.string().min(1).max(1024)).max(64).optional()
    .describe("Glob patterns of paths to leave out, relative to path. One ending in /**, such as **/node_modules/**, also skips searching that directory."),
  peer,
  limit: listLimit.describe(`How many paths to return at most. Default ${DEFAULT_LIST_LIMIT}.`),
});

/** The peer's path rules: Windows peers use backslashes and drive letters. */
const pathsOf = (info: ShellInfo) => info.platform === "win32" ? path.win32 : path.posix;

interface FileCall {
  peerId: string;
  /** What to call the peer in results: its name, else its ID. */
  label: string;
  /** The peer's handshake: its platform, home, version and the calls it answers. */
  info: ShellInfo;
  files: PeerFiles;
  paths: typeof path.posix;
  resolve(file: string | undefined): string;
}

/** The peer a file call uses, with its files and paths resolved against its working directory and home. */
async function fileCall(link: Link, target: McpTarget, requested: string | undefined): Promise<FileCall> {
  const peerId = await link.peer(requested);
  const summary = (await link.controller.peers()).find((candidate) => candidate.id === peerId);
  if (!summary) throw new Error(`Peer ${peerId} is no longer connected.`);
  return await callOn(link, target, summary);
}

/** A file call on the peer `summary` describes. */
async function callOn(link: Link, target: McpTarget, summary: PeerSummary): Promise<FileCall> {
  const peerId = summary.id;
  const { info } = summary;
  const paths = pathsOf(info);
  const base = target.cwd ?? info.cwd;
  const resolve = (file: string | undefined) => {
    if (file === undefined) return base;
    if (file === "~") return info.cwd;
    if (file.startsWith("~/") || (paths === path.win32 && file.startsWith("~\\"))) return paths.join(info.cwd, file.slice(2));
    return paths.resolve(base, file);
  };
  return { peerId, label: summary.peer?.name ?? peerId, info, files: await link.controller.files(peerId), paths, resolve };
}

const isMissing = (error: unknown) => /^ENOENT\b/.test(errorMessage(error)) || (error instanceof Error && "code" in error && error.code === "ENOENT");

interface ReadResult {
  content: string;
  endLine: number;
  totalLines: number | null;
  size: number;
  /** The first line not returned whole, when there is one. */
  nextOffset: number | null;
}

/** The start of a line too long for a result, cut between characters. */
function cutLine(text: string): string {
  let end = MAX_RESULT_CHARS - 64;
  if (isLowSurrogate(text, end)) end--;
  return `${text.slice(0, end)}[... line shortened ...]`;
}

/**
 * Lines `offset` to `offset + limit - 1` of a text file, read in chunks from its
 * start. A result ends early, on a line boundary, rather than exceed
 * MAX_RESULT_CHARS; a single longer line comes back shortened.
 */
export async function readLines(files: Pick<PeerFiles, "readFile">, file: string, offset: number, limit: number): Promise<ReadResult> {
  const decoder = new TextDecoder("utf-8");
  const last = offset + limit - 1;
  const lines: string[] = [];
  let seen = 0; // Complete lines so far.
  let chars = 0;
  let partial = "";
  let position = 0;
  let size = 0;
  /** Take line `seen + 1`; returns the next offset once the result is full. */
  const take = (text: string): number | undefined => {
    const number = ++seen;
    if (number < offset) return undefined;
    if (number > last) return number;
    const added = text.length + (lines.length ? 1 : 0);
    if (chars + added <= MAX_RESULT_CHARS) {
      lines.push(text);
      chars += added;
      return undefined;
    }
    if (lines.length) return number;
    lines.push(cutLine(text));
    return number + 1;
  };
  const result = (nextOffset: number | null, totalLines: number | null): ReadResult =>
    ({ content: lines.join("\n"), endLine: offset + lines.length - 1, totalLines, size, nextOffset });
  for (;;) {
    if (position >= MAX_SCAN_BYTES) {
      throw new Error(`Line ${offset} is beyond the first ${MAX_SCAN_BYTES / 1024 / 1024} MiB of ${file}; use run_command with tail, sed or Get-Content to reach it.`);
    }
    const chunk = await plain(files.readFile(file, { offset: position, length: MAX_FILE_CHUNK_BYTES }));
    const data = new Uint8Array(chunk.data);
    if (position === 0 && data.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      throw new Error(`${file} is a binary file (${chunk.size} bytes); read_file reads text. Use run_command, for example with base64 or xxd, to see its bytes.`);
    }
    size = chunk.size;
    position += data.byteLength;
    const eof = chunk.eof || data.byteLength === 0;
    const parts = (partial + decoder.decode(data, { stream: !eof })).split("\n");
    partial = parts.pop()!;
    for (const part of parts) {
      const next = take(part);
      if (next !== undefined) return result(next, null);
    }
    if (eof) {
      if (partial !== "") {
        const next = take(partial);
        if (next !== undefined) return result(next > seen ? null : next, next > seen ? seen : null);
      }
      return result(null, seen);
    }
    // A line too long to return whole need not be read to its end.
    if (seen + 1 >= offset && seen + 1 <= last && partial.length > MAX_RESULT_CHARS) {
      const next = take(partial);
      if (next !== undefined) return result(next, null);
    }
  }
}

/** The releases that first offer skills to paired devices, and secrets to the programs they start. */
const SKILLS_RELEASE = "2.2.0";
const SECRETS_RELEASE = "2.3.0";

/**
 * Say which cns to update when a call fails because the peer, or the local daemon between,
 * runs one from before `release`: it lacks the call, or refuses the secrets option, before
 * doing anything.
 */
async function older(error: unknown, link: Link, peerId: string, what: string, release: string): Promise<unknown> {
  const message = errorMessage(error);
  const missing = /^'\w+' is not a function\.$/.test(message);
  if (!missing && !(/unrecognized.key/i.test(message) && /\b(secrets|env)\b/.test(message))) return error;
  const summary = (await link.controller.peers().catch(() => [])).find((candidate) => candidate.id === peerId);
  const label = summary?.peer?.name ?? peerId;
  const version = reportedVersion(summary?.info.version);
  // A peer new enough that lacks the call was reached through a daemon that is not.
  if (missing && ["same", "newer"].includes(versionOrder(version, release))) {
    return new Error("The local daemon runs an older cns than this one, which does not pass this call on. Restart it: cns daemon restart.", { cause: error });
  }
  return new Error(`${label} runs ${describeVersion(version)}, from before ${what}, so nothing was done there. Update cns on ${label} to ${release} or later.`, { cause: error });
}

/** How long each peer gets to list its skills, so one offline peer does not hold up the others. */
const SKILLS_ANSWER_MS = 10_000;
/** Matches search_skills returns when the call does not say. */
const DEFAULT_MATCHES = 100;
/** Skill files larger than this are not searched; skills are text. */
const MAX_SEARCH_BYTES = 1024 * 1024;

/** One peer's copy of a skill. */
interface SkillCopy { call: FileCall; name: string; description: string; modifiedMs: number }
/** A peer whose skills were not listed, and why. */
interface Unlisted { peer: string; reason: string }

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** `promise`, or an error, saying `why`, once `ms` pass. */
function within<T>(ms: number, promise: Promise<T>, why = `no answer within ${ms / 1000} seconds`): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(why)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * The skills of the peer `requested`, or of every connected peer, asked at once. A named
 * peer's failure fails the call; with every peer, one that fails is reported in `unlisted`.
 */
async function gatherSkills(link: Link, target: McpTarget, requested: string | undefined): Promise<{ copies: SkillCopy[]; unlisted: Unlisted[] }> {
  const summaries = await link.controller.peers();
  const ids = requested === undefined ? summaries.map((summary) => summary.id) : [await link.peer(requested)];
  const answers = await Promise.all(ids.map(async (id): Promise<SkillCopy[] | Unlisted> => {
    const summary = summaries.find((candidate) => candidate.id === id);
    const label = summary?.peer?.name ?? id;
    try {
      if (!summary) throw new Error(`Peer ${id} is no longer connected.`);
      const call = await callOn(link, target, summary);
      try {
        const skills = await within(SKILLS_ANSWER_MS, plain(call.files.skills()));
        return skills.map((skill) => ({ call, name: skill.name, description: skill.description, modifiedMs: skill.modifiedMs }));
      } catch (error) { throw await older(error, link, id, "skills", SKILLS_RELEASE); }
    } catch (error) {
      if (requested !== undefined) throw error;
      return { peer: label, reason: explainDenial(shorten(errorMessage(error), MAX_REASON_CHARS), target.device ?? summary?.peer?.name) };
    }
  }));
  return {
    copies: answers.flatMap((answer) => Array.isArray(answer) ? answer : []),
    unlisted: answers.filter((answer): answer is Unlisted => !Array.isArray(answer)),
  };
}

/** The copies of each skill, newest first, as cns skills list orders them. */
const newestSkills = (copies: readonly SkillCopy[]) => byNewest(copies.map((copy) => ({ ...copy, device: copy.call.label })));

/** Why a skill was not found, with the skills that were and the peers that were not asked. */
function noSkill(name: string, requested: string | undefined, copies: readonly SkillCopy[], unlisted: readonly Unlisted[]): Error {
  const names = [...new Set(copies.map((copy) => copy.name))];
  const where = requested === undefined ? "on the peers that answered" : `on ${requested}`;
  const known = names.length ? ` Skills there: ${names.join(", ")}.` : "";
  const missed = unlisted.length ? ` Not listed: ${unlisted.map((entry) => `${entry.peer} (${entry.reason})`).join("; ")}.` : "";
  return new Error(`No skill ${name} ${where}.${known}${missed}`);
}

/** The lines of a skill's file that match `expression`; none for a binary or very large file. */
async function searchSkillFile(copy: SkillCopy, file: SkillFile, expression: RegExp) {
  if (file.size > MAX_SEARCH_BYTES) return [];
  const parts: Uint8Array[] = [];
  for (let offset = 0; ;) {
    const chunk = await plain(copy.call.files.readSkillFile(copy.name, file.path, { offset }));
    const data = new Uint8Array(chunk.data);
    parts.push(data);
    offset += data.byteLength;
    if (chunk.eof || !data.byteLength || offset > MAX_SEARCH_BYTES) break;
  }
  const bytes = Buffer.concat(parts);
  if (bytes.includes(0)) return [];
  return bytes.toString("utf8").split(/\r?\n/).flatMap((text, index) => expression.test(text)
    ? [{ peer: copy.call.label, skill: copy.name, file: file.path, line: index + 1, text: text.length > 500 ? `${text.slice(0, 500)}...` : text }]
    : []);
}

/** How long copy_files runs when the call does not say. */
export const DEFAULT_COPY_TIMEOUT_MS = 5 * 60 * 1000;
/** The longest copy_files runs: a longer copy belongs to cns cp, which also waits for a dropped link. */
export const MAX_COPY_TIMEOUT_MS = 60 * 60 * 1000;
/** Files a copy_files result lists with their hashes; it counts the rest. */
export const MAX_HASHED_FILES = 100;
/** Skipped entries, and notes on how files were copied, that a copy_files result lists. */
const MAX_COPY_NOTES = 20;

/** What copy_files may copy where this server runs, such as in the gateway (gateway/object.ts). */
export interface CopyLimits {
  /** The most bytes of files one call copies: a file that would take a copy past it is not started, and one that grows past it is stopped. */
  maxBytes?: number;
  /** Files of a directory copied at once. */
  parallelFiles?: number;
  /** Copies that run at once, counted across every server given this same object, as one gateway's connectors are: past it a call is refused. */
  maxCopies?: number;
  /** Why there is a limit, as a clause for the description and errors: "as the gateway runs in ...". */
  reason?: string;
}

/** Copies running, by the CopyLimits they run under, for CopyLimits.maxCopies. */
const runningCopies = new WeakMap<CopyLimits, number>();

/** Hold one of `limits`' copies until the returned function is called, or say what to do when none is free. */
function claimCopy(limits: CopyLimits | undefined): () => void {
  if (limits?.maxCopies === undefined) return () => {};
  const running = runningCopies.get(limits) ?? 0;
  if (running >= limits.maxCopies) {
    throw new Error(`copy_files runs at most ${limits.maxCopies} ${limits.maxCopies === 1 ? "copy" : "copies"} at once here${limits.reason ? `, ${limits.reason}` : ""}, and ${running} ${running === 1 ? "is" : "are"} running. ` +
      "Wait for one to finish and call copy_files again, or run cns cp, which has no such limit, in a shell on a device paired with both peers.");
  }
  runningCopies.set(limits, running + 1);
  let held = true;
  return () => {
    if (held) runningCopies.set(limits, runningCopies.get(limits)! - 1);
    held = false;
  };
}

const copyInput = z.strictObject({
  source: filePath.describe("The file or directory to copy, on sourcePeer, in its own syntax. Relative paths and ~ start from the default working directory and the peer user's home."),
  sourcePeer: z.string().min(1).max(64).describe("The peer that holds the source: its name from list_peers, such as studio."),
  destination: filePath.describe("Where on destinationPeer to copy it, in its own syntax. A directory there, or a path ending with / (or \\ on Windows), receives the source under its own name, unless noTargetDirectory; otherwise the copy takes this name."),
  destinationPeer: z.string().min(1).max(64).describe("The peer to copy it to: its name from list_peers. It may be sourcePeer, to copy within one peer."),
  recursive: z.boolean().optional().describe("Copy a directory and everything in it, as cns cp -r does; a directory is refused without it."),
  overwrite: z.boolean().optional().describe("Copy even where the copy exists already, to replace it or to finish a copy that stopped: a file there is replaced, and a directory is merged into the one there, its files of the same name replaced and its others kept. " +
    "Without it, nothing is copied when the copy's path exists."),
  noTargetDirectory: z.boolean().optional().describe("Copy to destination itself, never into it under the source's name, as cns cp -T does: with recursive and overwrite, a directory there receives the source directory's entries."),
  timeoutMs: z.int().min(1000).max(MAX_COPY_TIMEOUT_MS).optional()
    .describe(`Stop the copy after this many milliseconds. Default ${DEFAULT_COPY_TIMEOUT_MS}. A file cut short is kept as a partial copy, which the call its error names, or cns cp, continues.`),
});
const copyOutput = z.object({
  source: z.object({ peer: z.string(), path: z.string() }),
  destination: z.object({ peer: z.string(), path: z.string().describe("The file, or the directory, that the source was copied to.") }),
  files: z.int().describe(`Files copied; those beyond the ${MAX_HASHED_FILES} in hashed are not hashed.`),
  bytes: z.int().describe("Their total size in bytes."),
  hashed: z.array(z.object({
    path: z.string().describe("The copy on the destination peer."),
    bytes: z.int(),
    sha256: z.string().nullable().describe("The copy's SHA-256, as the destination peer worked it out after the copy; null when it could not."),
    sourceSha256: z.string().nullable().describe("The source's SHA-256, as the source peer worked it out; null when it could not."),
    note: z.string().optional().describe("Why a hash is missing, such as: hash not available: studio runs an older cns."),
  })).describe(`The files copied, at most ${MAX_HASHED_FILES}, by path. Equal sha256 and sourceSha256 show the bytes are the same on both peers.`),
  skipped: z.array(z.object({ path: z.string(), reason: z.string() }))
    .describe(`What was not copied, at most ${MAX_COPY_NOTES}: links, as the source, in a directory, or at the destination as a file or a directory there, and special files.`),
  notes: z.array(z.string()).describe("How some files were copied, such as written in place where no partial copy could be made."),
  elapsedMs: z.number(),
});

/** What copy_files says of itself; `limits` adds the limits where this server has them. */
function copyDescription(limits: CopyLimits | undefined): string {
  const bounds = [
    ...limits?.maxBytes === undefined ? [] : [`one call copies at most ${size(limits.maxBytes)} of files`],
    ...limits?.maxCopies === undefined ? [] : [`at most ${limits.maxCopies} ${limits.maxCopies === 1 ? "copy runs" : "copies run"} at once`],
  ];
  const capped = !bounds.length ? "" :
    ` Here ${bounds.join(", and ")}${limits?.reason ? `, ${limits.reason}` : ""}: for more, run cns cp in a shell on a device paired with both peers.`;
  return "Copy a file, or with recursive a directory and everything in it, from one peer to another, as cns cp SOURCE_PEER:PATH DESTINATION_PEER:PATH does, " +
    "without the bytes passing through this conversation: they go from one peer to the other through this server, and the result gives only " +
    `the number of files, their total size and, for up to ${MAX_HASHED_FILES} files, the SHA-256 the destination works out after the copy beside the source's. ` +
    "Use it, not read_file and write_file, to move files; it copies binary files too. A destination that is a directory, or ends with /, " +
    "receives the source under its own name, unless noTargetDirectory. Where the copy's path exists, nothing is copied unless overwrite: " +
    "with it, a file there is replaced, and a directory is merged into the one there, its files of the same name replaced and its others kept. " +
    "Links are not followed: a source that is one, one in a directory, and a file or a directory at the destination that is one, as in a merge, " +
    "are skipped and listed, as special files are. " +
    "It needs the files grant on both peers. Each file is written beside its destination and renamed into place once whole. " +
    `The call stops after timeoutMs, ${duration(DEFAULT_COPY_TIMEOUT_MS)} by default; its error names the call that continues what it left. ` +
    `For a longer copy, run cns cp in a shell on a device paired with both peers, which follows links to files and continues from what a stopped copy left.${capped}`;
}

/** `value` as one word for a shell on the device the person runs cns cp on, which is likely of this one's kind. */
const word = (value: string) => shellWord(value, process.platform === "win32" ? "PowerShell" : "Bash");
const count = (files: number) => `${files} ${files === 1 ? "file" : "files"}`;

/** Why `name` cannot be one end of a copy, with what to run where the target knows it. */
const unreachable = (target: McpTarget, name: string, error: unknown) =>
  new Error(`Cannot reach ${name}: ${shorten(errorMessage(error), MAX_REASON_CHARS)}${target.unreachable ? ` ${target.unreachable(name)}` : ""}`, { cause: error });

/** The peers `names` name, as file calls: one for a peer named twice, so a copy within it is one side. */
async function copyEnds(link: Link, target: McpTarget, names: readonly string[]): Promise<FileCall[]> {
  const ids: string[] = [];
  for (const name of names) ids.push(await link.peer(name).catch((error: unknown) => { throw unreachable(target, name, error); }));
  const summaries = await link.controller.peers();
  const calls = new Map<string, FileCall>();
  for (const [index, id] of ids.entries()) {
    if (calls.has(id)) continue;
    const summary = summaries.find((candidate) => candidate.id === id);
    if (!summary) throw unreachable(target, names[index]!, new Error("it did not answer."));
    calls.set(id, await callOn(link, target, summary));
  }
  return ids.map((id) => calls.get(id)!);
}

/** A peer's files as the copy engine uses them (copy.ts), with paths resolved as the other file tools resolve them. */
const copySide = (call: FileCall): Side => ({ ...remoteSide(call.label, call.files as unknown as RemoteFiles, call.info), resolve: call.resolve });

/**
 * Where to copy `source` on `from` again so that it lands at `root` on `to`, where a copy put
 * it, and not under it now that `root` exists: a file to `root`, which it replaces; a directory
 * to the directory that holds `root`, when `root` has its name, else to `root` itself with
 * noTargetDirectory (cns cp -T), as also when the copy had it.
 */
function copyAgain(from: Side, source: string, to: Side, root: string, directory: boolean, noTargetDirectory: boolean) {
  if (!directory) return { destination: root, noTargetDirectory: false };
  if (noTargetDirectory || to.paths.basename(root) !== from.paths.basename(source)) return { destination: root, noTargetDirectory: true };
  const parent = to.paths.dirname(root);
  return { destination: /[\\/]$/.test(parent) ? parent : `${parent}${to.paths.sep}`, noTargetDirectory: false };
}

/** The most of a device's message a hash note keeps, as list_sessions keeps of a reason: each of MAX_HASHED_FILES files may carry one. */
const MAX_HASH_NOTE_CHARS = 300;

/** `file`'s SHA-256 as its peer works it out, never by reading it here; or why there is none. */
async function hashOn(call: FileCall, file: string): Promise<{ sha256: string | null; note?: string }> {
  if (!(Array.isArray(call.info.features) && call.info.features.includes("hashFile"))) {
    const version = reportedVersion(call.info.version);
    return { sha256: null, note: `hash not available: ${call.label} runs an older cns${version ? `, ${version}` : ""}` };
  }
  try {
    const { sha256 } = await plain(call.files.hashFile(file));
    // Only a SHA-256 in hex is shown as one: a device could send anything in its place.
    return typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) ? { sha256 } : { sha256: null, note: `hash not available: ${call.label} sent no SHA-256 in hex` };
  } catch (error) { return { sha256: null, note: `hash not available on ${call.label}: ${explainDenial(shorten(errorMessage(error), MAX_HASH_NOTE_CHARS), call.label)}` }; }
}

/**
 * The peers `names` names, else every one this server may reach, answering or not: those linked to
 * the local daemon and those paired here, or those a gateway connector was approved for. Each once,
 * as cns run takes a device named twice: `twice` names each that is a peer named before another way.
 * A peer named another way, such as by its ID or as p1, goes by the name this server knows it by.
 */
async function choosePeers(link: Link, target: McpTarget, names: readonly string[] | undefined, doing: string): Promise<{ peers: Reachable[]; twice: string[] }> {
  const known = link.devices ? await link.devices() : undefined;
  const listed: Reachable[] = names?.map((name) => known?.find((device) => device.name === name) ?? { name })
    ?? known ?? (await link.controller.peers()).map((summary) => ({ name: summary.peer?.name ?? summary.id }));
  // The known devices by the peer each gives, worked out once a name not among them needs it.
  let byPeer: Map<string, Reachable> | undefined;
  const knownAs = async (id: string) => {
    byPeer ??= new Map((await Promise.all((known ?? []).filter((device) => !device.away)
      .map(async (device) => [await link.peer(device.name).catch(() => undefined), device] as const)))
      .flatMap(([peer, device]) => peer === undefined ? [] : [[peer, device] as const]));
    return byPeer.get(id);
  };
  const first = new Map<string, string>();
  const peers: Reachable[] = [];
  const twice: string[] = [];
  for (const given of listed) {
    // By the peer a name gives, as a name and an ID give the same one; a name that gives none, by itself.
    const id = given.away ? undefined : await link.peer(given.name).catch(() => undefined);
    const key = id === undefined ? `name ${given.name}` : `peer ${id}`;
    const earlier = first.get(key);
    if (earlier === undefined) {
      first.set(key, given.name);
      peers.push(id === undefined || !known || known.includes(given) ? given : await knownAs(id) ?? given);
    } else if (earlier !== given.name) twice.push(`${given.name}: the same peer as ${earlier}, so asked once.`);
  }
  if (!peers.length) throw new Error(`${target.label} reaches no peers to ${doing}; list_peers shows the peers it reaches.`);
  return { peers, twice };
}

/** The note for a peer a call that asks several could not use: why, and what to run. */
const failedNote = (target: McpTarget, result: Failed) => result.state !== "unreachable" ? `${result.device}: ${result.state}: ${result.reason}`
  : `${result.device}: unreachable: ${sentence(result.reason)} ${target.unreachable?.(result.device) ?? `Run cns doctor ${result.device} to see why.`}`;

/**
 * Every named session on every peer this server may reach, each peer asked in parallel within
 * LIST_TIMEOUT_MS with the ptySessions call list_sessions makes, as cns sessions asks every device
 * (fleet-sessions.ts). A peer that, as saved here, does not let this device list its sessions is not asked.
 */
async function sessionsEverywhere(link: Link, target: McpTarget, signal: AbortSignal): Promise<{ peers: Reachable[]; results: DeviceSessions[] }> {
  const { peers } = await choosePeers(link, target, undefined, "list sessions on");
  const ask = async (device: Reachable) => {
    if (device.away) throw new Error(device.away);
    // A peer's answer is its own: one that is not a session list leaves that peer unlisted, never the others.
    const answer = listedSessions.safeParse(await link.controller.ptySessions(await link.peer(device.name)));
    if (!answer.success) throw new Error(NOT_A_LIST);
    return { sessions: answer.data as PtySessionInfo[] };
  };
  // AT_ONCE at a time, as find_files asks peers, each within its own time.
  const results = (await atOnce(peers, (peer) => listEverywhere([{ ...peer, outgoing: peer.grants as readonly Grant[] | undefined }], ask, { signal }), signal)).flat()
    // In this server's words, where cns sessions says "this device".
    .map((result) => result.state !== "not-granted" ? result
      : { ...result, reason: `${result.device} does not let this server list its sessions (sessions:list); cns doctor ${result.device} checks what it grants now` });
  return { peers, results };
}

/** A daemon holds 16 named sessions: a peer that reports many more did not give a session list. */
const MAX_LISTED_SESSIONS = 64;
const NOT_A_LIST = `its answer was not a list of at most ${MAX_LISTED_SESSIONS} sessions`;
/** Text a peer sent, cut to `max` characters. */
const cut = (max: number) => z.string().transform((value) => shorten(value, max));
/** The session list a peer's ptySessions answers with; what it leaves out of a newer cns's is filled in. */
const listedSessions = z.array(z.object({
  name: z.string().max(64), command: cut(1024).nullable(), cwd: cut(1024), pid: z.int(),
  cols: z.int().min(0).max(100_000), rows: z.int().min(0).max(100_000), title: cut(256), startedAt: z.string().max(64), running: z.boolean(),
  exit: z.object({
    exitCode: z.int().nullable(), signal: z.string().max(64).nullable(), signalNumber: z.int().nullable().catch(null),
    timedOut: z.boolean(), elapsedMs: z.number(), error: cut(1024).nullable(),
  }).nullable(),
  viewers: z.int().min(0), outputBytes: z.number().catch(0), owner: z.string().max(128).nullable().catch(null),
})).max(MAX_LISTED_SESSIONS);

/** The note for a peer whose sessions could not be listed: why, and what to run. */
const unlistedNote = (target: McpTarget, result: Exclude<DeviceSessions, { state: "listed" }>) => strictlyPrintable(
  result.state === "unreachable" && result.reason !== NOT_A_LIST ? failedNote(target, result)
    : `${result.device}: ${result.state === "not-granted" || result.reason === NOT_A_LIST ? "not listed" : result.state}: ${result.reason}`);

/** A refusal of sessions:list alone, as a paired device words it (peers.ts allowHint matches it). */
const SESSIONS_LIST_DENIED = /^Permission denied: sessions:list not granted to [A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(?: |$)/;

/** Each line of `text`, which devices chose much of, with every character showing as itself. */
const printableLines = (text: string) => text.split("\n").map(strictlyPrintable).join("\n");

/**
 * The peer send_keys or read_screen uses: `peer`, else the only one connected, else the one device
 * that runs the session `name`, found as cns keys --to NAME and cns screen NAME find it (pickDevice).
 * send_keys writes, so it uses none while a device that may run one too hides its list; one that did not answer adds a note.
 */
async function sessionPeer(link: Link, target: McpTarget, tool: "send_keys" | "read_screen", args: { name: string; peer?: string }, signal: AbortSignal,
  picks: (device: string) => void): Promise<{ peerId: string; device?: string; note?: string }> {
  if (args.peer !== undefined) return { peerId: await link.peer(args.peer) };
  const only = await link.peer(undefined).catch(() => undefined);
  if (only !== undefined) return { peerId: only };
  const { peers, results } = await sessionsEverywhere(link, target, signal);
  const writes = tool === "send_keys";
  const needs = writes ? "sessions:control" : "sessions:view";
  // As onDeviceOfSession: one not asked that lets this device do what the call does; and one whose grants are not known here, as the gateway's, that refused to list.
  const hidden = results.flatMap((result) => {
    const grants = peers.find((peer) => peer.name === result.device)?.grants;
    return (result.state === "not-granted" && grants?.includes(needs)) || (result.state === "refused" && !grants) ? [result.device] : [];
  });
  let picked: { device: string; note?: string };
  try {
    picked = pickDevice(results, args.name, (device) => `${tool} with peer "${device}"`, { hidden, writes, words: {
      none: (name, listed) => `No peer has a session named ${name}; ${listed.length ? `asked ${listed.join(", ")}` : "none answered"}. list_sessions without peer lists every peer's sessions.`,
      listOne: (device) => `list_sessions with peer "${device}"`,
      listAll: "list_sessions",
      unreachable: (device) => target.unreachable?.(device) ?? `Run cns doctor ${device} to see why.`,
      noun: "peers",
      asker: "this server",
    } });
  } catch (error) {
    // A peer that refused to list, where its grants are not known, stops it no more once it lets this server list them. Said only for
    // a refusal of sessions:list itself, from a peer paired directly, and in this server's words alone: the device chose its refusal's text.
    const allow = results.flatMap((result) => result.state === "refused" && hidden.includes(result.device) && SESSIONS_LIST_DENIED.test(result.reason)
      && !peers.find((peer) => peer.name === result.device)?.mesh
      ? [`For ${tool} without peer, let ${result.device} list its sessions: run on ${result.device}: cns peer grant NAME sessions:list, NAME being its name for this server.`] : []);
    throw new Error([printableLines(errorMessage(error)), ...allow].join("\n"), { cause: error });
  }
  picks(picked.device);
  // A real note is one line: clean as one string, so a line break a device sent cannot start a line of its own.
  return { peerId: await link.peer(picked.device), device: picked.device, note: strictlyPrintable(picked.note ?? `Using ${args.name} on ${picked.device}.`) };
}

/** How find_files' messages name its arguments, where cns find's name its options. */
const FIND_ARGUMENTS: Narrowing = {
  pattern: "`pattern`", inFolder: "pass the folder as `folder`, as in { \"pattern\": \"report\", \"folder\": \"Documents\" }", folder: "`folder`", oneFolder: "`folder`",
  wait: (ms) => `\`timeoutMs: ${ms}\``, fewer: "name fewer `peers`",
};
/** The note for the peers find_files did not ask, as they do not let this device use their files, as saved here, with the grant to give. */
function notAsked(names: readonly string[]): string {
  const one = names.length === 1;
  return `${names.join(", ")}: not searched: as saved here, ${one ? "it does" : "they do"} not let this device use ${one ? "its" : "their"} files. ` +
    `To allow it, run on ${one ? names[0] : "each"}: cns peer grant NAME files, NAME being this device's name there; ` +
    `${one ? "if it has since" : "for one that has since"}, cns doctor ${one ? names[0] : "DEVICE"} saves what it grants now.`;
}
const findInput = z.strictObject({
  pattern: z.string().min(1).max(1024).describe("Part of the file's name, such as report, which matches every name that holds it, in either case; or a glob of the whole name, " +
    "such as *.pdf or report-202?.{md,txt}, whose letters match in either case but inside [...]. A name only: pass the folder as folder."),
  peers: z.array(z.string().min(1).max(64)).min(1).max(100).optional()
    .describe("The peers to search, by name from list_peers. Default: every peer this server may reach, answering or not, but those that, as saved here, do not let it use their files; " +
      "each peer not searched is named in notes, with why and what to run."),
  folder: z.string().min(1).max(32768).optional()
    .describe("The folder to search on each peer, in its own syntax, as cns find --in takes it: a relative path starts at the peer user's home, as ~/ does. Default: that home."),
  timeoutMs: z.int().min(1).max(MAX_TIMEOUT_MS).optional().describe(`How long each peer has to answer, in milliseconds. Default ${FIND_TIMEOUT_MS}.`),
});
const findOutput = z.object({
  matches: z.array(z.object({
    peer: z.string(),
    path: z.string().describe("The file's absolute path on the peer, for read_file, or as copy_files' source."),
    size: z.number().describe("Its size in bytes."),
    modified: z.string().describe("When it last changed, in ISO 8601 UTC."),
  })).describe(`Newest first: at most ${DEVICE_MATCHES} from a peer, and ${ALL_MATCHES} in all.`),
  searched: z.array(z.string()).describe("The peers that answered, whether or not they had a match."),
  notes: z.array(z.string()).describe(`A line for each peer that could not be searched, with why and what to run, and for each that had more matches than it gave; one more when over ${ALL_MATCHES} matched.`),
});

/** Every tool the server offers. */
export const TOOL_NAMES = [
  "list_peers", "run_command", "start_session", "send_keys", "read_screen", "list_sessions", "kill_session",
  "read_file", "write_file", "list_directory", "glob", "find_files", "copy_files", "list_skills", "read_skill", "search_skills", "list_secrets",
] as const;
export type ToolName = typeof TOOL_NAMES[number];

/** One finished tool call, for an audit log. */
export interface ToolCall {
  tool: ToolName;
  /** The arguments as the client sent them, after validation. */
  args: Record<string, unknown>;
  /** False for an error result, or a call that was cancelled or threw. */
  ok: boolean;
  elapsedMs: number;
  /** The peer send_keys or read_screen without peer found by the session's name, also when the call then failed there. */
  peer?: string;
}

export interface McpServerOptions {
  /** Offer only these tools; by default every tool. */
  tools?: readonly ToolName[];
  /** Called once each call ends. */
  onCall?: (call: ToolCall) => void;
  /** Variables of this process that run_command and start_session may set for their programs, by name (cns mcp --env). */
  env?: readonly string[];
  /** What copy_files may copy in one call, as the gateway limits it; no limit by default. */
  copy?: CopyLimits;
}

/** `names`' values in this process, for a program on a peer. */
function localEnv(names: readonly string[] | undefined): { env?: Record<string, string> } {
  if (!names?.length) return {};
  const unset = names.find((name) => process.env[name] === undefined);
  if (unset !== undefined) throw new Error(`${unset} is not set where cns mcp runs. Set it in the environment the MCP client starts cns mcp with.`);
  return { env: Object.fromEntries(names.map((name) => [name, process.env[name]!])) };
}

/** A fresh server for one MCP connection or HTTP request, with tools that reach `target`'s peers. */
export function createMcpServer(target: McpTarget, options: McpServerOptions = {}): McpServer {
  const { tools, onCall, env: names = [] } = options;
  // Only a server with variables to pass on offers env, listing their names.
  const env = names.length ? {
    env: z.array(z.enum(names as [string, ...string[]])).min(1).max(MAX_ENV_VARIABLES).optional()
      .describe(`Variables from where this MCP server runs to set for the program, by name: ${names.join(", ")}. ` +
        "The server sends their values over the encrypted link, so they never show in results unless the program prints them, " +
        "and in run_command's output it puts <concealed by cns> in their place."),
  } : {};
  const passed = names.length ? `\n- Variables from where this server runs can be set for programs by name: pass env, such as ["${names[0]}"], to run_command or start_session. They are ${names.join(", ")}. Do not print them.` : "";
  const mcp = new McpServer({ name: "cns", title: "Cap'n Shell", version: CNS_VERSION }, { instructions: instructions + passed });
  /** The peer each send_keys or read_screen call found by its session's name, for onCall. */
  const picks = new WeakMap<ServerContext, string>();
  const picker = (ctx: ServerContext) => (device: string) => { picks.set(ctx, device); };
  // Tools left out are never registered, so a client cannot list or call them.
  const server = {
    registerTool: ((name: ToolName, config: never, handler: (args: Record<string, unknown>, ctx: ServerContext) => Promise<CallToolResult>) => {
      if (tools && !tools.includes(name)) return undefined;
      if (!onCall) return mcp.registerTool(name, config, handler as never);
      return mcp.registerTool(name, config, (async (args: Record<string, unknown>, ctx: ServerContext) => {
        const started = Date.now();
        let ok = false;
        try {
          const result = await handler(args, ctx);
          ok = !result.isError;
          return result;
        } finally {
          // This server's own name for the peer it chose by a session's name, also when the call then failed there.
          const used = picks.get(ctx);
          try { onCall({ tool: name, args, ok, elapsedMs: Date.now() - started, ...used === undefined ? {} : { peer: used } }); } catch { /* An audit failure never fails the call. */ }
        }
      }) as never);
    }) as unknown as McpServer["registerTool"],
  };

  server.registerTool("list_peers", {
    title: "List peers",
    description: "List the peers this server reaches, with each one's name (for a paired device), ID, hostname, operating system, shell and home directory. " +
      "Other tools take the name as `peer`; a peer's ID changes whenever it reconnects, so use the ID only for a peer without a name.",
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ peers: z.array(peerSchema) }),
    annotations: observing,
  }, async (_args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const peers = (await link.controller.peers()).map(({ id, info, peer }) => ({
      id, hostname: info.hostname, platform: info.platform, os: info.name, shell: info.shell, home: info.cwd, pid: info.pid,
      ...peer ? { name: peer.name, fingerprint: peer.fingerprint } : {},
      // A device sends what it likes here; only a version is passed on.
      ...reportedVersion(info.version) ? { version: reportedVersion(info.version) } : {},
    }));
    const text = peers.length
      ? peers.map((p) => `${p.name ? `${p.name} (paired; ID ${p.id} until it reconnects)` : p.id}  ${p.hostname}  ${p.os}  ${p.shell}  home: ${p.home}  ${p.version ? `cns ${p.version}` : "older cns"}`).join("\n")
      : "No peers are connected.";
    return { text, structured: { peers } };
  }));

  server.registerTool("run_command", {
    title: "Run command",
    description: "Run one shell command on a peer and return its exit code, stdout and stderr when it finishes. " +
      "It runs in a fresh non-interactive shell, Bash or Windows PowerShell as list_peers shows, so use that shell's syntax. " +
      "Nothing persists between calls and stdin is closed. The peer keeps up to 1 MiB of output; long output is shortened " +
      "to its start and end here, so redirect to a file and read parts of it when you need all of it. " +
      "Pass secrets to give the command mesh secrets, such as API keys, as environment variables without their values passing through here. " +
      `Pass peers, names or "all", to run it on several peers at once, as cns run --all does: up to ${AT_ONCE} at a time, each within timeoutMs, ` +
      `and each peer's exit code and output come back in results, the peers it ran on sharing the ${MAX_PEERS_OUTPUT_CHARS} characters of output one result holds, ` +
      "with a note for each peer it did not run on, such as one offline, one whose command did not end soon after timeoutMs, or one without the shell grant, with what to run. " +
      "For interactive programs or programs that keep running, use start_session.",
    inputSchema: runInput.extend(env),
    outputSchema: runOutput,
    annotations: destructive,
  }, async (args, ctx) => {
    let done = 0;
    let total = 0;
    return invoke(target, ctx, args.peers === undefined ? "Running" : (seconds) => `Done on ${done} of ${total} peers after ${seconds} s`, async (link) => {
      const env = (args as { env?: string[] }).env;
      if (args.peers !== undefined && args.peer !== undefined) throw new Error("Pass peer for one peer, or peers for several, not both.");
      // As cns run --all refuses --secret: values from here go only to the peers named.
      if (args.peers === "all" && env) throw new Error("env gives its values to each peer: name the peers, as in peers: [\"studio\", \"nas\"], rather than \"all\".");
      const timeoutMs = args.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
      // Only a call that names secrets sends the option, so every other call still runs on a peer with an older cns.
      const options = { cwd: args.cwd ?? target.cwd, timeoutMs, ...args.secrets ? { secrets: args.secrets } : {}, ...localEnv(env) };
      // env's values are secrets from this process, so this server conceals them; the peer conceals only the secrets it opens itself (ADR 0027).
      const { patterns } = variablePatterns(options.env);
      const tooOld = (error: unknown, peerId: string) => older(error, link, peerId, "secrets for agents", SECRETS_RELEASE);
      if (args.peers === undefined) {
        const peerId = await link.peer(args.peer);
        return ran(peerId, concealResult(await link.controller.run(peerId, args.command, options).catch(async (error: unknown) => { throw await tooOld(error, peerId); }), patterns), timeoutMs);
      }
      const { peers, twice } = await choosePeers(link, target, args.peers === "all" ? undefined : args.peers, "run on");
      total = peers.length;
      // Each peer is reached, then runs it, within its own time, AT_ONCE at a time, so a slow one holds up none of the others.
      // Closing the call's link once all are done ends any command still running.
      const outcomes = await atOnce(peers, async ({ name, away }): Promise<{ name: string; result: RunResult; lengths: { stdout: number; stderr: number } } | Failed> => {
        try {
          if (away) return { device: name, state: "unreachable", reason: away };
          let peerId: string;
          // Reached first, as find_files reaches each peer, so that one that does not answer is told from a command that failed.
          try {
            peerId = await within(REACH_MS, (async () => {
              const id = await link.peer(name);
              await link.controller.info(id);
              return id;
            })());
          } catch (error) { return failure(name, error, "unreachable"); }
          // A peer it reached whose command has not ended soon after timeoutMs: it stopped answering, or a process the command left running keeps it waiting.
          const late = `the command did not end within ${timeoutMs + RUN_GRACE_MS} ms, its timeoutMs and ${RUN_GRACE_MS / 1000} seconds more. ` +
            `Either ${name} stopped answering, or a process the command started in the background kept its output open: ` +
            "then redirect that process's output to a file, or start it with start_session.";
          try {
            const answer = link.controller.run(peerId, args.command, options);
            // With timeoutMs 0 the call waits as long as the peer's link answers, which gives up on one that stops within 45 seconds.
            const result = concealResult(timeoutMs ? await within(timeoutMs + RUN_GRACE_MS, answer, late) : await answer, patterns);
            // Its output comes whole, up to the 1 MiB a peer keeps, and only what any share of the output may show is held,
            // so a call holds at most AT_ONCE peers' whole output at a time.
            const stdout = keep(result.stdout);
            const stderr = keep(result.stderr);
            return { name, result: { ...result, stdout: stdout.text, stderr: stderr.text }, lengths: { stdout: stdout.length, stderr: stderr.length } };
          } catch (error) {
            if (timeoutMs && errorMessage(error) === late) return { device: name, state: "failed", reason: late };
            const told = await tooOld(error, peerId);
            if (told !== error) return { device: name, state: "failed", reason: errorMessage(told) };
            const outcome = failure(name, error, "failed");
            if (outcome.state !== "failed") return outcome;
            const reason = /^RPC session was shut down/.test(outcome.reason) ? `lost the connection to ${name}` : outcome.reason;
            return { ...outcome, reason: `${sentence(reason)} ${target.unreachable?.(name) ?? `Run cns doctor ${name} to see why.`}` };
          }
        } finally { done++; }
      }, ctx.mcpReq.signal);
      // The peers it ran on share the output one peer's result can hold.
      const kept = outcomes.flatMap((outcome) => "result" in outcome ? [outcome] : []);
      const limit = Math.min(MAX_RESULT_CHARS, Math.floor(MAX_PEERS_OUTPUT_CHARS / (2 * Math.max(1, kept.length))));
      const results = kept.map(({ name, result, lengths }) => ran(name, result, timeoutMs, limit, lengths));
      // Devices chose much of each note: every character shows as itself.
      const notes = [...outcomes.flatMap((outcome) => "result" in outcome ? [] : [failedNote(target, outcome)]), ...twice].map(strictlyPrintable);
      if (limit < MAX_RESULT_CHARS && results.some((result) => result.clipped)) {
        notes.push(`each peer's stdout and stderr were shortened to ${limit} characters, as the ${results.length} peers it ran on share the ${MAX_PEERS_OUTPUT_CHARS} one result holds. ` +
          "Name fewer peers, or redirect the output to a file and read it with read_file.");
      }
      const names = results.map((result) => strictlyPrintable(result.structured.peer));
      const lines = [`[Ran on ${results.length} of ${peers.length} ${peers.length === 1 ? "peer" : "peers"}${names.length ? `: ${names.join(", ")}` : ""}]`];
      results.forEach((result, index) => {
        lines.push(`=== ${names[index]} ===`, result.text);
        if (result.structured.timedOut) lines.push("[To let it finish, pass a larger timeoutMs; for work that keeps running, use start_session.]");
      });
      for (const note of notes) lines.push(`[${note}]`);
      return { text: lines.join("\n"), structured: { results: results.map((result) => result.structured), notes } };
    });
  });

  server.registerTool("start_session", {
    title: "Start terminal session",
    description: "Start a program in a named terminal session (PTY) on a peer and leave it running between calls. " +
      "Use it for interactive programs, REPLs, TUIs, servers and watchers. Type into it with send_keys and read its rendered " +
      "screen with read_screen. It lasts until kill_session, or until cns stops on the peer. Without command it starts the " +
      "peer user's login shell. Pass until to wait for the program's first prompt.",
    inputSchema: startInput.extend(env),
    outputSchema: z.object({ session: sessionSchema, matched: viewSchema.matched, screen: screenSchema.optional() }),
    annotations: destructive,
  }, async (args, ctx) => invoke(target, ctx, args.until === undefined ? undefined : `Waiting for ${JSON.stringify(args.until)}`, async (link) => {
    const peerId = await link.peer(args.peer);
    const { command, cols, rows, term, timeoutMs } = args;
    let info = await link.controller.startPtySession(peerId, args.name, { command, cwd: args.cwd ?? target.cwd, cols, rows, term, timeoutMs, ...args.secrets ? { secrets: args.secrets } : {}, ...localEnv((args as { env?: string[] }).env) })
      .catch(async (error: unknown) => { throw await older(error, link, peerId, "secrets for agents", SECRETS_RELEASE); });
    const started = `Started session ${args.name} (pid ${info.pid}, ${info.cols}x${info.rows}).`;
    if (args.until === undefined) return { text: started, structured: { session: toSession(info) } };
    const view = await withSession(link, peerId, args.name, async (session) => {
      const seen = await look(session, args);
      if (!seen.running) info = await plain(session.info());
      return seen;
    });
    return {
      text: `${started}\n${describeView(args.name, view, args)}`,
      structured: { session: toSession(info), matched: view.matched, screen: view.screen },
    };
  }));

  server.registerTool("send_keys", {
    title: "Send keys",
    description: "Type into a named session. Each item is a tmux-style key name or literal text: Enter, Tab, BTab, Escape, " +
      "Space, BSpace, Up, Down, Left, Right, Home, End, PageUp, PageDown, Insert, Delete and F1-F12, with C-, M- and S- " +
      "prefixes such as C-c, M-x or C-Left. Items that are not key names are typed as they are, so [\"git status\", \"Enter\"] " +
      "runs a command in a shell. Pass until to wait for the result and return the screen; choose text that appears only " +
      "once the keys have taken effect. Without peer, when several are connected, the keys go to the one peer that runs a session by this name, which the result names; " +
      "it sends nothing, and says which peers to pass, when several do, or while one that may have one too does not let this server list its sessions. " +
      "note names each peer that did not answer, where the name was not checked.",
    inputSchema: keysInput,
    outputSchema: keysOutput,
    annotations: destructive,
  }, async (args, ctx) => invoke(target, ctx, args.until === undefined ? undefined : `Waiting for ${JSON.stringify(args.until)}`, async (link) => {
    const { peerId, device, note } = await sessionPeer(link, target, "send_keys", args, ctx.mcpReq.signal, picker(ctx));
    return await withSession(link, peerId, args.name, async (session) => {
      await session.keys(args.keys, { literal: args.literal });
      const sent = `${note ? `[${note}]\n` : ""}Sent ${args.keys.length} item${args.keys.length === 1 ? "" : "s"} to ${args.name}${device ? ` on ${device}` : ""}.`;
      const on = device ? { peer: device, note } : {};
      if (args.until === undefined) return { text: sent, structured: { sent: args.keys.length, ...on } };
      const view = await look(session, args);
      return { text: `${sent}\n${describeView(args.name, view, args)}`, structured: { sent: args.keys.length, ...view, ...on } };
    });
  }));

  server.registerTool("read_screen", {
    title: "Read screen",
    description: "Return a named session's rendered terminal screen, as tmux capture-pane prints it. Pass until to first wait " +
      "for some text to appear, checked after every chunk of output, instead of sleeping. Without peer, when several are connected, " +
      "it reads the one peer that runs a session by this name, which the result names; when several do, it reads none and says which peers to pass. " +
      "note names each peer that may have one too, as it did not answer or does not let this server list its sessions.",
    inputSchema: screenInput,
    outputSchema: z.object({ ...viewSchema, peer: z.string().optional().describe(pickedPeer), note: z.string().optional().describe(pickedNote) }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, args.until === undefined ? undefined : `Waiting for ${JSON.stringify(args.until)}`, async (link) => {
    const { peerId, device, note } = await sessionPeer(link, target, "read_screen", args, ctx.mcpReq.signal, picker(ctx));
    const view = await withSession(link, peerId, args.name, (session) => look(session, args));
    return { text: `${note ? `[${note}]\n` : ""}${describeView(args.name, view, args)}`, structured: { ...view, ...device ? { peer: device, note } : {} } };
  }));

  server.registerTool("list_sessions", {
    title: "List sessions",
    description: "List named sessions with their status, size, attached terminals and command: a peer's, or without peer, when several are connected, " +
      `every peer's at once, each session with its peer, asking up to ${AT_ONCE} at a time, each within ${LIST_TIMEOUT_MS / 1000} seconds; notes then name each peer not listed, with why and what to run.`,
    inputSchema: z.strictObject({ peer }),
    outputSchema: z.object({
      sessions: z.array(sessionSchema.extend({ peer: z.string().optional().describe("Without peer, when several are connected: the peer that runs it.") })),
      listed: z.array(z.string()).optional().describe("Without peer, when several are connected: the peers that answered, whether or not they have sessions."),
      notes: z.array(z.string()).optional().describe("Without peer, when several are connected: a line for each peer not listed, with why and what to run."),
    }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const only = args.peer === undefined ? await link.peer(undefined).catch(() => undefined) : await link.peer(args.peer);
    if (only !== undefined) {
      const sessions = await link.controller.ptySessions(only);
      return { text: sessions.length ? formatSessions(sessions) : "No named sessions.", structured: { sessions: sessions.map(toSession) } };
    }
    const { results } = await sessionsEverywhere(link, target, ctx.mcpReq.signal);
    const sessions = results.flatMap((result) => result.state === "listed" ? result.sessions.map((session) => ({ ...toSession(session), peer: result.device })) : []);
    const listed = results.flatMap((result) => result.state === "listed" ? [result.device] : []);
    const notes = results.flatMap((result) => result.state === "listed" ? [] : [unlistedNote(target, result)]);
    const table = formatEverywhere(results).replace(/^DEVICE/, "PEER  ");
    const none = `No named sessions on ${listed.length ? listed.join(", ") : "any peer: none answered"}.`;
    const text = [sessions.length ? printableLines(table) : none, ...notes.map((note) => `[${note}]`)].join("\n");
    return { text, structured: { sessions, listed, notes } };
  }));

  server.registerTool("kill_session", {
    title: "Kill session",
    description: "End a named session: hang up its program if it is still running, then remove the session and its screen.",
    inputSchema: z.strictObject({ name, peer }),
    outputSchema: z.object({ exit: exitSchema }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const peerId = await link.peer(args.peer);
    const exit = await withSession(link, peerId, args.name, (session) => plain(session.kill()));
    return { text: `Removed session ${args.name} (${describeExit(exit)}).`, structured: { exit: toExit(exit) } };
  }));

  server.registerTool("read_file", {
    title: "Read file",
    description: "Read a text file on a peer and return its lines exactly as they are, without line numbers. " +
      `Returns up to ${DEFAULT_READ_LINES} lines from offset by default and at most ${MAX_RESULT_CHARS} characters; ` +
      "when truncated, call again with nextOffset to continue. Binary files are refused.",
    inputSchema: readInput,
    outputSchema: readOutput,
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const call = await fileCall(link, target, args.peer);
    const file = call.resolve(args.path);
    const offset = args.offset ?? 1;
    const read = await readLines(call.files, file, offset, args.limit ?? DEFAULT_READ_LINES);
    const count = read.endLine - offset + 1;
    const of = read.totalLines === null ? "" : ` of ${read.totalLines}`;
    let header: string;
    if (read.totalLines === 0) header = `${file}: empty file`;
    else if (count === 0) header = `${file}: no lines from line ${offset}${of}`;
    else header = `${file}: lines ${offset}-${read.endLine}${of}`;
    const lines = [`[${header} · ${read.size} bytes]`];
    if (count > 0) lines.push(read.content);
    if (read.nextOffset !== null) lines.push(`[More lines follow; pass offset ${read.nextOffset} to continue.]`);
    return {
      text: lines.join("\n"),
      structured: {
        peer: call.peerId, path: file, content: read.content, startLine: offset, endLine: read.endLine, totalLines: read.totalLines,
        size: read.size, truncated: read.nextOffset !== null, nextOffset: read.nextOffset,
      },
    };
  }));

  server.registerTool("write_file", {
    title: "Write file",
    description: "Create or replace a file on a peer with the given text, written as UTF-8. Missing parent directories are created. " +
      "An existing file is overwritten in place, keeping its permissions; links are followed. " +
      `The content can be up to ${MAX_WRITE_BYTES / 1024 / 1024} MiB. To change part of a file, read it, edit the text and write it back.`,
    inputSchema: writeInput,
    outputSchema: z.object({ peer: z.string(), path: z.string(), bytes: z.int(), created: z.boolean().describe("True when the file did not exist before.") }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const call = await fileCall(link, target, args.peer);
    const file = call.resolve(args.path);
    const data = Buffer.from(args.content, "utf8");
    if (data.byteLength > MAX_WRITE_BYTES) {
      throw new Error(`The content is ${data.byteLength} bytes as UTF-8; write_file accepts at most ${MAX_WRITE_BYTES}.`);
    }
    let created = false;
    try {
      const existing = await plain(call.files.stat(file));
      if (existing.kind === "directory") throw new Error(`${file} is a directory.`);
    } catch (error) {
      if (!isMissing(error)) throw error;
      created = true;
      await call.files.mkdir(call.paths.dirname(file));
    }
    await call.files.writeFile(file, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return {
      text: `${created ? "Created" : "Wrote"} ${file} (${data.byteLength} bytes).`,
      structured: { peer: call.peerId, path: file, bytes: data.byteLength, created },
    };
  }));

  server.registerTool("list_directory", {
    title: "List directory",
    description: "List a directory on a peer: each entry's name and whether it is a file, directory, symbolic link or other. " +
      "Directories are shown with a trailing slash in the text. Hidden entries are included.",
    inputSchema: listInput,
    outputSchema: z.object({
      peer: z.string(),
      path: z.string(),
      entries: z.array(z.object({ name: z.string(), kind: kindSchema })),
      truncated: z.boolean().describe("True when the directory has more entries than were returned."),
    }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const call = await fileCall(link, target, args.peer);
    const directory = call.resolve(args.path);
    const limit = args.limit ?? DEFAULT_LIST_LIMIT;
    const listed = await plain(call.files.readdir(directory));
    // A name no file system holds is left out, and counted; each entry keeps only its name and kind.
    const all = listed.filter((entry) => listedName(entry.name)).map(({ name, kind }) => ({ name, kind }));
    const leftOut = listed.length - all.length;
    all.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const entries = all.slice(0, limit);
    const truncated = all.length > limit || listed.length >= MAX_DIRECTORY_ENTRIES || leftOut > 0;
    const listing = entries.map((entry) => entry.kind === "directory" ? `${entry.name}/` : entry.name).join("\n");
    const lines = [`[${directory}: ${entries.length} ${entries.length === 1 ? "entry" : "entries"}${truncated ? ", more not shown" : ""}` +
      `${leftOut ? `; ${call.label} listed ${leftOut} more with ${leftOut === 1 ? "a name" : "names"} longer than ${MAX_NAME_LENGTH} characters, which no file system holds, so ${leftOut === 1 ? "it was" : "they were"} left out` : ""}]`];
    if (listing) lines.push(clip(listing).text);
    return { text: lines.join("\n"), structured: { peer: call.peerId, path: directory, entries, truncated } };
  }));

  server.registerTool("glob", {
    title: "Find files",
    description: "Find files on a peer whose path relative to a directory matches a glob pattern, such as **/*.ts, and return " +
      "their absolute paths. * and ? stay within one path segment, ** crosses directories, {a,b} picks alternatives. " +
      "Hidden files are included and symbolic links are not followed. Pass ignore, such as **/node_modules/**, to skip " +
      "large directories.",
    inputSchema: globInput,
    outputSchema: z.object({
      peer: z.string(),
      path: z.string(),
      paths: z.array(z.string()),
      truncated: z.boolean().describe("True when more paths match than were returned."),
    }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, "Searching", async (link) => {
    const call = await fileCall(link, target, args.peer);
    const directory = call.resolve(args.path);
    const limit = args.limit ?? DEFAULT_LIST_LIMIT;
    // One more than the limit tells whether there are more.
    const found = await plain(call.files.glob(args.pattern, directory, { ignore: args.ignore ?? [], limit: Math.min(limit + 1, MAX_GLOB_RESULTS) }));
    const paths = found.slice(0, limit);
    const truncated = found.length > limit || found.length >= MAX_GLOB_RESULTS;
    const lines = [`[${paths.length} ${paths.length === 1 ? "match" : "matches"} for ${args.pattern} in ${directory}${truncated ? ", more not shown" : ""}]`];
    if (paths.length) lines.push(clip(paths.join("\n")).text);
    return { text: lines.join("\n"), structured: { peer: call.peerId, path: directory, paths, truncated } };
  }));

  server.registerTool("find_files", {
    title: "Find files by name on every peer",
    description: "Find files by name on every peer at once, or on the peers named, as cns find does, and list them newest first with each one's peer, path, size and when it last changed: " +
      "use it when a file is wanted but not where it is. pattern is part of the name, matched in either case, or a glob of the whole name. " +
      "Each peer searches its home, or folder, and every folder below but hidden ones, such as .git, and node_modules, and in a home a Mac's Library or Windows' AppData; " +
      `only files are listed, and links are not followed. At most ${DEVICE_MATCHES} files come from a peer and ${ALL_MATCHES} are listed in all. ` +
      `Each peer has timeoutMs, ${FIND_TIMEOUT_MS / 1000} seconds by default, to answer; notes name each peer that did not, or was cut short, with what to do. ` +
      "Pass a match's path, with its peer, to read_file or copy_files. It needs the files grant on each peer.",
    inputSchema: findInput,
    outputSchema: findOutput,
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, "Searching", async (link) => {
    const pattern = namePattern(args.pattern, FIND_ARGUMENTS);
    const { peers, twice } = await choosePeers(link, target, args.peers, "search");
    // Unless named, a peer that does not let this device use its files, as saved here, is not asked, as cns find does.
    const asked = args.peers ? peers : peers.filter((device) => !device.grants || device.grants.includes("files"));
    const skipped = peers.filter((device) => !asked.includes(device)).map((device) => device.name);
    // Each peer is reached, and its handshake read, within its own time, so a slow one holds up none of the others.
    const open = async ({ name: peerName }: { name: string }): Promise<SearchLink> => {
      const id = await link.peer(peerName);
      const files = await link.controller.files(id);
      const remote = { info: () => link.controller.info(id), glob: (...call: Parameters<PeerFiles["glob"]>) => files.glob(...call), stat: (file: string) => files.stat(file), [Symbol.dispose]() {} };
      // The call's connection closes once every peer is done, which ends a walk given up on.
      return { remote: remote as unknown as RpcStub<ShellApi>, close() {} };
    };
    const searched = await atOnce(asked, async (peer): Promise<Searched> => peer.away ? { device: peer.name, state: "unreachable", reason: peer.away }
      : await searchOn(peer, open, pattern, args.folder ?? "~", args.timeoutMs ?? FIND_TIMEOUT_MS, FIND_ARGUMENTS));
    const { matches, over } = newestFirst(searched, FIND_ARGUMENTS);
    // Devices chose much of each note and path: every character shows as itself.
    const notes = [...searched.flatMap((result) => result.state !== "found" ? [failedNote(target, result)] : foundNotes(result, FIND_ARGUMENTS)),
      ...skipped.length ? [notAsked(skipped)] : [], ...twice].map(strictlyPrintable);
    if (pattern.named.spent) notes.push(tooComplex(FIND_ARGUMENTS));
    if (over) notes.push(over);
    const answered = searched.flatMap((result) => result.state === "found" ? [result.device] : []);
    const like = strictlyPrintable(JSON.stringify(args.pattern));
    const lines = [!answered.length ? `[No peer could be searched for files named like ${like}]`
      : !matches.length ? `[No file named like ${like} on ${answered.join(", ")}]`
      : `[${count(matches.length)} named like ${like} on ${answered.join(", ")}, newest first]`];
    for (const match of matches) lines.push(`${utc(match.mtimeMs)}  ${size(match.size)}  ${strictlyPrintable(`${match.device}:${match.path}`)}`);
    for (const note of notes) lines.push(`[${note}]`);
    return {
      text: lines.join("\n"),
      structured: {
        matches: matches.map((match) => ({ peer: match.device, path: match.path, size: match.size, modified: new Date(match.mtimeMs).toISOString() })),
        searched: answered, notes,
      },
    };
  }));

  server.registerTool("copy_files", {
    title: "Copy files between peers",
    description: copyDescription(options.copy),
    inputSchema: copyInput,
    outputSchema: copyOutput,
    // Called again, a copy refuses what is in place unless overwrite, and copies it again with it.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (args, ctx) => {
    let moved = 0;
    return invoke(target, ctx, (seconds) => `Copied ${size(moved)} in ${seconds} s`, async (link) => {
      const release = claimCopy(options.copy);
      const started = Date.now();
      const timeoutMs = args.timeoutMs ?? DEFAULT_COPY_TIMEOUT_MS;
      let timedOut = false;
      // Closing the call's connections ends the copy where it is, as cancelling the call does.
      const timer = setTimeout(() => { timedOut = true; link.close(); }, timeoutMs);
      try {
        const [fromCall, toCall] = await copyEnds(link, target, [args.sourcePeer, args.destinationPeer]);
        const from = copySide(fromCall!);
        const to = fromCall === toCall ? from : copySide(toCall!);
        const source = from.resolve(args.source);
        const limit = options.copy?.maxBytes ?? Infinity;
        const within = `the ${size(limit)} copy_files copies in one call here${options.copy?.reason ? `, ${options.copy.reason}` : ""}`;
        const done: Array<{ source: string; target: string; bytes: number }> = [];
        const skipped: Array<{ path: string; reason: string }> = [];
        const notes: string[] = [];
        const parts = new Set<string>();
        /** Where the source goes, once copy has worked it out, and whether it is a directory. */
        let root: string | undefined;
        let directory = false;
        let admitted = 0;
        let crossed = 0;
        let refused: { source: string; bytes: number } | undefined;
        let overran = false;
        const total = () => done.reduce((sum, file) => sum + file.bytes, 0);
        const inPlace = () => done.length ? `${count(done.length)} (${size(total())}) ${done.length === 1 ? "is" : "are"} in place at ${toCall!.label}:${root}` : "No file was copied";
        const kept = () => !parts.size ? "" : parts.size === 1 ? `; the partial copy at ${[...parts][0]} is kept` : `; partial copies of ${parts.size} files are kept beside them`;
        /** The copy_files call, with `more`, and the cns cp, that copy the source to where this one went, and not into it. */
        const again = (...more: string[]) => {
          let next: { destination: string; noTargetDirectory: boolean };
          if (root === undefined) {
            // Nothing is in place: the same copy, its destination as typed, so a trailing separator still asks for a directory.
            const typed = to.resolve(args.destination);
            next = { destination: to.directoryIntent(args.destination) && !/[\\/]$/.test(typed) ? `${typed}${to.paths.sep}` : typed, noTargetDirectory: args.noTargetDirectory === true };
          } else {
            next = copyAgain(from, source, to, root, directory, args.noTargetDirectory === true);
          }
          const recursive = root === undefined ? args.recursive === true : directory;
          // Once something is in place, copying over it is what finishes the copy.
          const overwrite = root !== undefined || args.overwrite === true;
          const call = [`destination: ${JSON.stringify(next.destination)}`, ...recursive ? ["recursive: true"] : [], ...next.noTargetDirectory ? ["noTargetDirectory: true"] : [],
            ...overwrite ? ["overwrite: true"] : [], ...more];
          return {
            call: `call copy_files again with ${call.length > 1 ? `${call.slice(0, -1).join(", ")} and ${call.at(-1)}` : call[0]}`,
            shell: `run cns cp ${recursive ? "-r " : ""}${next.noTargetDirectory ? "-T " : ""}${word(`${fromCall!.label}:${source}`)} ${word(`${toCall!.label}:${next.destination}`)} in a shell on a device paired with both`,
          };
        };
        try {
          await copy(from, args.source, to, args.destination, {
            recursive: args.recursive ?? false, noTargetDirectory: args.noTargetDirectory ?? false, links: "skip", parts, parallel: options.copy?.parallelFiles,
            async into(path, described) {
              if (!args.overwrite && await to.stat(path)) {
                throw new Error(`${toCall!.label}:${path} exists, so nothing was copied. To ${described.kind === "directory" ? "copy into it, replacing its files of the same name and keeping its others" : "replace it"}, ` +
                  "or to finish a copy to it that stopped, call copy_files again with overwrite: true.");
              }
              root = path;
              directory = described.kind === "directory";
            },
            starting: (file, bytes) => {
              if (admitted + bytes > limit) {
                refused = { source: file, bytes };
                throw new Error(`${file} would take the copy past ${size(limit)}`);
              }
              admitted += bytes;
            },
            copied: (file, path, bytes) => { done.push({ source: file, target: path, bytes }); },
            progress: {
              total() {},
              moved: (bytes) => {
                moved += bytes;
                crossed += bytes;
                // A file that grew while it was copied: what crosses is held to the limit, not only what was found.
                if (crossed > limit) {
                  overran = true;
                  throw new Error(`more than ${size(limit)} crossed`);
                }
              },
              kept: (bytes) => { moved += bytes; },
            },
            // The source device chose each name, and a device's message may fill a note: each is cut, as a reason is.
            skipped: (entry, reason) => { skipped.push({ path: shorten(entry, MAX_REASON_CHARS), reason: shorten(reason, MAX_REASON_CHARS) }); },
            note: (message) => { notes.push(shorten(message, MAX_REASON_CHARS)); },
          });
        } catch (error) {
          if (timedOut) {
            const next = again("a larger timeoutMs");
            throw new Error(`The copy did not finish within ${duration(timeoutMs)}. ${inPlace()}${kept()}. To finish it, ${next.call}, or, for a copy that takes this long, ${next.shell}` +
              `${parts.size ? `; either continues from ${parts.size === 1 ? "the partial copy" : "the partial copies"}` : ""}.`, { cause: error });
          }
          if (overran) {
            throw new Error(`A file grew while it was copied, which took this copy past ${within}, so it was stopped. ${inPlace()}${kept()}. To copy it all, ${again().shell}.`, { cause: error });
          }
          if (refused) {
            throw new Error(`${fromCall!.label}:${refused.source} is ${size(refused.bytes)}, ${done.length ? "which would take this copy past" : "more than"} ${within}. ` +
              `${done.length ? `${inPlace()}; the rest was not copied` : "Nothing was copied"}. To copy it all, ${again().shell}.`, { cause: error });
          }
          const failure = target.olderDaemon?.(error) ?? error;
          if (!done.length && !parts.size) throw failure;
          const next = again();
          // The device's message within is cut to half of what the catch-all keeps; the rest, the agent's own paths and what to run next, is kept whole.
          throw new Bounded(`${shorten(errorMessage(failure), MAX_ERROR_CHARS / 2)} ${inPlace()}${kept()}. To copy the rest, ${next.call}, or ${next.shell}.`, { cause: failure });
        }
        done.sort((a, b) => a.target < b.target ? -1 : a.target > b.target ? 1 : 0);
        const listed = done.slice(0, MAX_HASHED_FILES);
        const hashed: z.infer<typeof copyOutput>["hashed"] = [];
        // Each peer hashes its own copy, so the bytes are compared without crossing again.
        for (let start = 0; start < listed.length; start += PARALLEL_FILES) {
          hashed.push(...await Promise.all(listed.slice(start, start + PARALLEL_FILES).map(async (file) => {
            const [held, original] = await Promise.all([hashOn(toCall!, file.target), hashOn(fromCall!, file.source)]);
            const note = held.note ?? original.note;
            return { path: file.target, bytes: file.bytes, sha256: held.sha256, sourceSha256: original.sha256, ...note ? { note } : {} };
          })));
        }
        if (timedOut) throw new Error(`${inPlace()}, but their hashes did not come within ${duration(timeoutMs)}. To copy and hash them again, ${again("a larger timeoutMs").call}.`);
        const differ = hashed.filter((file) => file.sha256 !== null && file.sourceSha256 !== null && file.sha256 !== file.sourceSha256);
        if (differ.length) {
          throw new Error(`${inPlace()}, but the SHA-256 of ${differ.length === 1 ? differ[0]!.path : `${differ.length} of them, such as ${differ[0]!.path},`} there differs from its source's on ${fromCall!.label}: ` +
            `the source changed while it was copied, or something else wrote to the copy. To copy it again, ${again().call}.`);
        }
        const unlisted = done.length - listed.length;
        const matched = hashed.filter((file) => file.sha256 !== null && file.sha256 === file.sourceSha256).length;
        const elapsedMs = Date.now() - started;
        const destination = root ?? to.resolve(args.destination);
        const lines = [`Copied ${count(done.length)} (${size(total())}) from ${fromCall!.label}:${source} to ${toCall!.label}:${destination} in ${(elapsedMs / 1000).toFixed(1)} s.`];
        if (hashed.length && matched === hashed.length) {
          lines[0] += unlisted
            ? ` The SHA-256 of each of the ${hashed.length} files listed matches on both peers; the other ${unlisted} were not hashed.`
            : ` The SHA-256 of ${hashed.length === 1 ? "the file" : "each file"} matches on both peers.`;
        } else if (hashed.length) {
          lines[0] += ` The SHA-256 of ${matched} of the ${hashed.length} files listed matches on both peers; the others could not be compared.`;
        }
        for (const file of hashed) lines.push(`${file.sha256 ?? "(no hash)"}  ${size(file.bytes)}  ${file.path}${file.note ? `  [${file.note}]` : ""}`);
        if (unlisted) lines.push(`[${count(unlisted)} more copied, not listed or hashed here]`);
        for (const entry of skipped.slice(0, MAX_COPY_NOTES)) lines.push(`[skipped ${entry.path}: ${entry.reason}]`);
        if (skipped.length > MAX_COPY_NOTES) lines.push(`[${skipped.length - MAX_COPY_NOTES} more entries skipped]`);
        for (const note of notes.slice(0, MAX_COPY_NOTES)) lines.push(`[${note}]`);
        return {
          text: clip(lines.join("\n")).text,
          structured: {
            source: { peer: fromCall!.label, path: source }, destination: { peer: toCall!.label, path: destination },
            files: done.length, bytes: total(), hashed, skipped: skipped.slice(0, MAX_COPY_NOTES), notes: notes.slice(0, MAX_COPY_NOTES), elapsedMs,
          },
        };
      } finally {
        clearTimeout(timer);
        release();
      }
    });
  });

  server.registerTool("list_skills", {
    title: "List skills",
    description: "List the agent skills on the peers: each skill in a peer's ~/.agents/skills with its name, description and when it last changed. " +
      "A skill is instructions, and often scripts and references, for one kind of task; when a task matches a description, read the skill with read_skill and follow it. " +
      "Without peer, every connected peer is asked and each skill is listed once, from the peer with its newest copy.",
    inputSchema: z.strictObject({ peer }),
    outputSchema: z.object({
      skills: z.array(z.object({
        name: z.string(),
        description: z.string(),
        peer: z.string().describe("The peer with the newest copy, which read_skill reads by default."),
        modified: z.string(),
        alsoOn: z.array(z.string()).describe("Other peers with a copy of the same name."),
      })),
      unlisted: z.array(z.object({ peer: z.string(), reason: z.string() })).describe("Peers whose skills could not be listed, and why."),
    }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const { copies, unlisted } = await gatherSkills(link, target, args.peer);
    const skills = [...newestSkills(copies)].map(([name, [newest, ...others]]) => ({
      name, description: newest!.description, peer: newest!.call.label, modified: new Date(newest!.modifiedMs).toISOString(), alsoOn: others.map((copy) => copy.call.label),
    }));
    const lines = skills.length
      ? skills.map((skill) => `${skill.name} (${skill.peer}${skill.alsoOn.length ? `; also on ${skill.alsoOn.join(", ")}` : ""}): ${skill.description || "no description"}`)
      : ["No skills on the peers that answered."];
    for (const entry of unlisted) lines.push(`[Not listed: ${entry.peer}: ${entry.reason}]`);
    return { text: clip(lines.join("\n")).text, structured: { skills, unlisted } };
  }));

  server.registerTool("read_skill", {
    title: "Read skill",
    description: "Read an agent skill from a peer: its SKILL.md by default, or another of its files, and the list of its files. " +
      `Returns up to ${DEFAULT_READ_LINES} lines from offset; when truncated, call again with nextOffset. ` +
      "SKILL.md says when and how to use the skill and names its other files; read those it points to with file. " +
      "Without peer, the newest copy on any connected peer is read.",
    inputSchema: z.strictObject({
      name: z.string().min(1).max(255).describe("The skill's name, as list_skills shows it."),
      file: z.string().min(1).max(4096).optional().describe("A file of the skill, relative to its directory with / between parts, such as references/api.md. Default SKILL.md."),
      peer,
      offset: readInput.shape.offset,
      limit: readInput.shape.limit,
    }),
    outputSchema: z.object({
      peer: z.string(),
      name: z.string(),
      file: z.string(),
      content: z.string(),
      startLine: z.int(),
      endLine: z.int(),
      totalLines: z.int().nullable(),
      size: z.int(),
      truncated: z.boolean(),
      nextOffset: z.int().nullable(),
      modified: z.string().describe("When the skill last changed: its newest file's time."),
      files: z.array(z.object({ path: z.string(), size: z.int() })).describe("Every file of the skill."),
    }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const { copies, unlisted } = await gatherSkills(link, target, args.peer);
    const copy = newestSkills(copies).get(args.name)?.[0];
    if (!copy) throw noSkill(args.name, args.peer, copies, unlisted);
    const { call, name } = copy;
    const files = await plain(call.files.skillFiles(name));
    const file = args.file?.replaceAll("\\", "/") ?? mainFile(files)?.path;
    if (file === undefined) throw new Error(`The skill ${name} on ${call.label} has no SKILL.md.`);
    const offset = args.offset ?? 1;
    const read = await readLines({ readFile: (file, options) => call.files.readSkillFile(name, file, options) } as Pick<PeerFiles, "readFile">, file, offset, args.limit ?? DEFAULT_READ_LINES);
    const of = read.totalLines === null ? "" : ` of ${read.totalLines}`;
    const count = read.endLine - offset + 1;
    const range = read.totalLines === 0 ? "empty file" : count === 0 ? `no lines from line ${offset}${of}` : `lines ${offset}-${read.endLine}${of}`;
    const lines = [`[${name}/${file} on ${call.label}: ${range} · ${read.size} bytes · skill modified ${utc(copy.modifiedMs)}]`];
    if (count > 0) lines.push(read.content);
    if (read.nextOffset !== null) lines.push(`[More lines follow; pass offset ${read.nextOffset} to continue.]`);
    const others = files.map((entry) => entry.path).filter((entry) => entry !== file);
    if (others.length) lines.push(`[Other files of ${name}: ${others.length > 50 ? `${others.slice(0, 50).join(", ")} and ${others.length - 50} more` : others.join(", ")}. Read one with read_skill and file.]`);
    return {
      text: lines.join("\n"),
      structured: {
        peer: call.label, name, file, content: read.content, startLine: offset, endLine: read.endLine, totalLines: read.totalLines, size: read.size,
        truncated: read.nextOffset !== null, nextOffset: read.nextOffset, modified: new Date(copy.modifiedMs).toISOString(),
        files: files.map((entry) => ({ path: entry.path, size: entry.size })),
      },
    };
  }));

  server.registerTool("search_skills", {
    title: "Search skills",
    description: "Find the lines of agent skills that match a regular expression, as skill/file:line: text. " +
      "It searches every text file of the newest copy of each skill on the connected peers, or of the skills named, " +
      "so it finds a skill for a task when list_skills' descriptions do not settle it.",
    inputSchema: z.strictObject({
      pattern: z.string().min(1).max(1024).describe("A JavaScript regular expression, such as deploy|release. Put \\ before ( [ { . * + ? to match them as they are."),
      skills: z.array(z.string().min(1).max(255)).min(1).max(100).optional().describe("Search only these skills, by name. Default: every skill."),
      ignoreCase: z.boolean().optional().describe("Match letters in either case."),
      peer,
      limit: z.int().min(1).max(1000).optional().describe(`How many matching lines to return at most. Default ${DEFAULT_MATCHES}.`),
    }),
    outputSchema: z.object({
      matches: z.array(z.object({ peer: z.string(), skill: z.string(), file: z.string(), line: z.int(), text: z.string() })),
      truncated: z.boolean().describe("True when more lines match than were returned."),
      unlisted: z.array(z.object({ peer: z.string(), reason: z.string() })).describe("Peers whose skills could not be searched, and why."),
    }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, "Searching", async (link) => {
    let expression: RegExp;
    try { expression = new RegExp(args.pattern, args.ignoreCase ? "i" : ""); }
    catch (error) { throw new Error(`${args.pattern} is not a regular expression (${errorMessage(error)}); put \\ before characters such as ( [ { . * + ? to match them as they are.`); }
    const { copies, unlisted } = await gatherSkills(link, target, args.peer);
    const newest = [...newestSkills(copies).values()].map((group) => group[0]!);
    const missing = args.skills?.find((name) => !newest.some((copy) => copy.name === name));
    if (missing !== undefined) throw noSkill(missing, args.peer, copies, unlisted);
    const chosen = args.skills ? newest.filter((copy) => args.skills!.includes(copy.name)) : newest;
    const limit = args.limit ?? DEFAULT_MATCHES;
    const all: Awaited<ReturnType<typeof searchSkillFile>> = [];
    // Skill by skill, until there is one match more than the limit.
    for (const copy of chosen) {
      const files = await plain(copy.call.files.skillFiles(copy.name));
      for (const lines of await Promise.all(files.map((file) => searchSkillFile(copy, file, expression)))) all.push(...lines);
      if (all.length > limit) break;
    }
    const matches = all.slice(0, limit);
    const truncated = all.length > limit;
    const several = new Set(matches.map((match) => match.peer)).size > 1;
    const lines = [`[${matches.length} matching ${matches.length === 1 ? "line" : "lines"} in ${chosen.length} ${chosen.length === 1 ? "skill" : "skills"}${truncated ? ", more not shown" : ""}]`];
    for (const match of matches) lines.push(`${several ? `${match.peer}:` : ""}${match.skill}/${match.file}:${match.line}: ${match.text}`);
    for (const entry of unlisted) lines.push(`[Not searched: ${entry.peer}: ${entry.reason}]`);
    return { text: clip(lines.join("\n")).text, structured: { matches, truncated, unlisted } };
  }));

  server.registerTool("list_secrets", {
    title: "List secrets",
    description: "List the mesh secrets a peer holds, such as API keys and tokens, by name: never their values. " +
      "Pass a name as secrets to run_command or start_session, and the peer sets it as an environment variable of that program. " +
      "Write MESH:NAME when two meshes hold the name. It needs the shell grant on the peer.",
    inputSchema: z.strictObject({ peer }),
    outputSchema: z.object({
      peer: z.string(),
      secrets: z.array(z.object({
        mesh: z.string(),
        name: z.string().describe("The secret's name, which is also the variable's."),
        readBy: z.string().describe("Who can read it: all members of the mesh, or this peer only."),
        setBy: z.array(z.string()).describe("The device that set it; two mean it cannot be used until one removes theirs."),
      })),
    }),
    annotations: observing,
  }, async (args, ctx) => invoke(target, ctx, undefined, async (link) => {
    const peerId = await link.peer(args.peer);
    const found = await link.controller.secrets(peerId).catch(async (error: unknown) => { throw await older(error, link, peerId, "secrets for agents", SECRETS_RELEASE); });
    const label = (await link.controller.peers()).find((candidate) => candidate.id === peerId)?.peer?.name ?? peerId;
    // The peer names itself "this device".
    const own = (who: string) => who === "this device" ? label : who;
    const secrets = found.map((secret) => ({
      mesh: secret.mesh, name: secret.name, readBy: secret.readBy === "this device" ? `${label} only` : secret.readBy, setBy: secret.setBy.map(own),
    }));
    const lines = secrets.length
      ? [`[${label} holds ${secrets.length} mesh ${secrets.length === 1 ? "secret" : "secrets"}; pass names as secrets to run_command or start_session]`,
        ...secrets.map((secret) => `${secret.mesh}:${secret.name}  read by ${secret.readBy}  set by ${secret.setBy.join(" and ")}`)]
      : [`${label} holds no mesh secrets. A member of a mesh sets one with cns secret set MESH NAME.`];
    return { text: lines.join("\n"), structured: { peer: label, secrets } };
  }));

  return mcp;
}
