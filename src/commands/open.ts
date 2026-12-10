import { spawn, spawnSync } from "node:child_process";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { quote } from "../completion.js";
import { strictlyPrintable } from "../errors.js";
import { WINDOWS_DEVICE } from "../files.js";
import { powershell } from "../platform.js";
import { programEnv } from "../program-env.js";
import { copy, localSide, type Side } from "./copy.js";

/**
 * cns open DEVICE:PATH: copy one file, with the files grant and the code cns cp uses, into a
 * new private folder in this device's temporary directory, and open it with the app this
 * device opens such files with.
 */

/**
 * The types cns open opens: documents and media whose apps show them. Any other file may run
 * as a program when opened, as a .exe, .bat or .lnk does on Windows, a .app, .command or .jar
 * on macOS, or a .desktop file on Linux, so cns open refuses it before copying anything.
 */
export const OPENS: ReadonlySet<string> = new Set([
  "pdf", "txt", "md", "log", "json",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif",
  "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus",
  "mp4", "m4v", "mov", "mkv", "webm", "avi",
]);
/** The start of each copy's folder's name, in the temporary directory. */
export const FOLDER_PREFIX = "cns-open-";
/** How long a copy is kept: the first cns open after that removes it. */
export const KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * The name to save a file from another device as: letters, marks, digits, spaces and . _ - ( )
 * only, so no separator, control or formatting character, and nothing a shell, cmd or
 * PowerShell reads, such as & % ^ " ' $ or `, reaches the opener in a name. Modifier letters
 * go too: Windows' best-fit code pages turn some into quotes, as U+02BA into ". Leading and
 * trailing dots and spaces go, as Windows drops the trailing ones, and a Windows device name
 * such as CON or COM¹ gets a _ before it.
 */
export function copyName(name: string): string {
  const safe = name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._()-]|\p{Lm}/gu, "_").replace(/^[. ]+|[. ]+$/g, "");
  return WINDOWS_DEVICE.test(safe) ? `_${safe}` : safe || "file";
}

/** Whether cns open opens a file of this name: one of the types OPENS lists, by the name its copy is saved under. */
export const opens = (name: string) => OPENS.has(path.extname(copyName(name)).slice(1).toLowerCase());

/** Remove the folders of copies in `root` at least KEEP_MS old that this user made; one an app holds open is left for next time. */
export async function sweep(root: string, now = Date.now()): Promise<void> {
  const uid = process.getuid?.();
  for (const name of await readdir(root).catch(() => [])) {
    if (!name.startsWith(FOLDER_PREFIX)) continue;
    const folder = path.join(root, name);
    try {
      const found = await lstat(folder);
      if (found.isDirectory() && (uid === undefined || found.uid === uid) && now - found.mtimeMs >= KEEP_MS) await rm(folder, { recursive: true, force: true });
    } catch { /* Removed meanwhile, or in use: the next cns open tries again. */ }
  }
}

export interface OpenOptions {
  /** Where the folders of copies go: this device's temporary directory. */
  root?: string;
  /** Opens the copy: the default app here. */
  open?: (file: string) => Promise<void>;
}

/** Copy `value`, a file on the device `from` is, into a new private folder here and open it; returns the copy's path. */
export async function openCopy(from: Side, value: string, options: OpenOptions = {}): Promise<string> {
  const { root = os.tmpdir(), open = (file: string) => openWithDefaultApp(file) } = options;
  const source = from.resolve(value);
  const shown = strictlyPrintable(`${from.prefix}${source}`);
  // As a word for this device's shell, so the command can be pasted.
  const word = quote(process.platform === "win32" ? "pwsh" : "bash", shown);
  const found = await from.stat(source);
  if (!found) throw new Error(`${shown}: No such file or directory. With cns completion loaded, Tab completes the paths there (see cns completion --help).`);
  if (found.kind === "directory") throw new Error(`${shown} is a directory; cns open opens one file. To copy the directory here: cns cp -r ${word} .`);
  const name = copyName(from.paths.basename(source));
  if (!opens(name)) {
    throw new Error(`cns open opens PDFs, images, audio, video and plain text (cns open --help lists them), which apps show rather than run; ${shown} may run as a program. To open it anyway, copy it here and open it yourself: cns cp ${word} .`);
  }
  await sweep(root);
  // mkdtemp makes the folder 0700, under a name no one could have made first.
  const folder = await mkdtemp(path.join(root, FOLDER_PREFIX));
  const file = path.join(folder, name);
  try {
    const local = localSide();
    // Never executable, whatever the source's mode: a desktop that would run the file shows it instead.
    await copy(from, value, { ...local, openWrite: (target, _mode, options) => local.openWrite(target, 0o600, options) }, file);
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  console.log(`Copied ${shown} to ${file}; the first cns open a day from now removes it.`);
  await open(file);
  return file;
}

/** What opener() needs to know about this device. */
export interface Here {
  platform: NodeJS.Platform;
  /** Linux in WSL, whose files open with Windows apps. */
  wsl: boolean;
  /** The program's path on PATH, or undefined. */
  find(program: string): string | undefined;
  /** In WSL, the Windows path of a file here, as wslpath -w gives it; undefined when there is none. */
  windowsPath(file: string): string | undefined;
}

export const here = (): Here => ({
  platform: process.platform,
  wsl: process.platform === "linux" && !!process.env.WSL_DISTRO_NAME,
  find: (program) => Bun.which(program) ?? undefined,
  windowsPath(file) {
    const result = spawnSync("wslpath", ["-w", file], { encoding: "utf8" });
    return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : undefined;
  },
});

/** A program and its arguments, never a command line: no shell or cmd parses them. */
export interface Opener { command: string; args: string[]; env?: Record<string, string> }

/**
 * Windows PowerShell's Invoke-Item opens a file as Explorer does. The path reaches it in a
 * variable, so no parser reads it: cmd /c start would read & % ^ and " in it.
 */
const invokeItem = (program: string, file: string, env: Record<string, string> = {}): Opener => ({
  command: program, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Invoke-Item -LiteralPath $env:CNS_OPEN_FILE"], env: { CNS_OPEN_FILE: file, ...env },
});

/** How to open `file` with the default app here, or undefined when nothing here opens files. */
export function opener(file: string, at: Here): Opener | undefined {
  if (at.platform === "darwin") return { command: "/usr/bin/open", args: [file] };
  if (at.platform === "win32") return invokeItem(powershell(), file);
  if (at.wsl) {
    const wslview = at.find("wslview");
    if (wslview) return { command: wslview, args: [file] };
    // WSLENV passes the variable on to the Windows program.
    const windows = at.find("powershell.exe");
    const target = windows && at.windowsPath(file);
    return target ? invokeItem(windows, target, { WSLENV: [process.env.WSLENV, "CNS_OPEN_FILE"].filter(Boolean).join(":") }) : undefined;
  }
  const xdg = at.find("xdg-open");
  if (xdg) return { command: xdg, args: [file] };
  const gio = at.find("gio");
  return gio ? { command: gio, args: ["open", file] } : undefined;
}

/** Open `file` with the default app here; resolves once the opener has handed it over. */
export async function openWithDefaultApp(file: string, at: Here = here()): Promise<void> {
  const how = opener(file, at);
  if (!how) throw new Error(`Nothing here opens files: install ${at.wsl ? "wslu, for wslview" : "xdg-utils, for xdg-open"}, or open the copy yourself: ${file}`);
  const program = path.basename(how.command);
  const child = spawn(how.command, how.args, {
    // The app the opener starts would hold on to cns's output, and so keep a pipe from it open until the app closes.
    env: programEnv({ ...process.env, ...how.env }), stdio: "ignore", windowsHide: true,
    // xdg-open outside a desktop waits for the app. In a process group of its own, and not keeping
    // cns running, the app stays open when Ctrl-C ends cns.
    detached: at.platform !== "win32",
  });
  child.unref();
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) => reject(new Error(`${program} did not start (${error.message}); open the copy yourself: ${file}`))).once("exit", resolve);
  });
  if (status !== 0) throw new Error(`${program} could not open the copy (${status === null ? "stopped by a signal" : `exit status ${status}`}); open it yourself: ${file}`);
}
