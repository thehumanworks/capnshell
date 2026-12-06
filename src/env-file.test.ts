import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv, readEnvFile } from "./env-file.js";

const values = (text: string) => parseEnv(text, ".env").map(({ name, value }) => [name, value]);

describe("cns's reader of env files", () => {
  test("reads NAME=VALUE lines, comments, blank lines and export", () => {
    expect(parseEnv("# a comment\n\nA=1\n  export B = two\nexport\tC=3\r\n", ".env")).toEqual([
      { name: "A", value: "1", line: 3 }, { name: "B", value: "two", line: 4 }, { name: "C", value: "3", line: 5 },
    ]);
  });

  test("a bare value ends at a # that starts it or follows a space, and loses its spaces", () => {
    expect(values("A=x # note\nB=#all comment\nC=http://host/#frag\nD=\nE=   \nF=it's \"so\"")).toEqual([
      ["A", "x"], ["B", ""], ["C", "http://host/#frag"], ["D", ""], ["E", ""], ["F", "it's \"so\""],
    ]);
  });

  test("single quotes keep everything; double quotes read \\n, \\\" and \\\\ only", () => {
    expect(values(String.raw`A='a\nb "c" $x' # note
B="a\nb \"c\" \\ \t $x"
C='#not a comment'
D=""`)).toEqual([["A", String.raw`a\nb "c" $x`], ["B", "a\nb \"c\" \\ \\t $x"], ["C", "#not a comment"], ["D", ""]]);
  });

  test("a quoted value may span lines", () => {
    expect(parseEnv("KEY=\"-----BEGIN-----\nabc\n-----END-----\"\nNEXT='a\nb'\n", ".env")).toEqual([
      { name: "KEY", value: "-----BEGIN-----\nabc\n-----END-----", line: 1 }, { name: "NEXT", value: "a\nb", line: 4 },
    ]);
  });

  test("nothing is expanded or run: $(...), backticks and ${...} are text", () => {
    expect(values("A=$(id)\nB=`id`\nC=${HOME}\nD=\"$(id) ${HOME}\"\nE=$HOME")).toEqual([
      ["A", "$(id)"], ["B", "`id`"], ["C", "${HOME}"], ["D", "$(id) ${HOME}"], ["E", "$HOME"],
    ]);
  });

  test("names keep dots and dashes, for what uses them to check", () => {
    expect(values("my.name=1\nkebab-case=2\n1st=3")).toEqual([["my.name", "1"], ["kebab-case", "2"], ["1st", "3"]]);
  });

  test("a line it cannot read names the file and the line, never what the line holds", () => {
    const fails = (text: string, message: string) => {
      let thrown: Error | undefined;
      try { parseEnv(text, "app/.env"); } catch (error) { thrown = error as Error; }
      expect(thrown?.message).toBe(message);
      for (const secret of ["sk-live-1234", "hunter2"]) expect(thrown!.message.includes(secret)).toBe(false);
    };
    fails("A=1\nsk-live-1234\n", "app/.env, line 2: is not NAME=VALUE, a # comment or a blank line.");
    fails("A=\"hunter2\nB=2\n", "app/.env, line 1: opens a quoted value that is never closed.");
    fails("A='hunter2' sk-live-1234\n", "app/.env, line 1: has text after the closing quote. Put a # before a comment.");
    fails("A=1\nB=hunter2\0\n", "app/.env, line 2: holds a NUL byte, which no variable can hold.");
    fails("export sk-live-1234\n", "app/.env, line 1: is not NAME=VALUE, a # comment or a blank line.");
  });
});

describe("reading an env file from disk", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "cns-env-file-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a file that would run a command if it were expanded runs nothing", () => {
    const marker = path.join(dir, "ran");
    const file = path.join(dir, ".env.tpl");
    writeFileSync(file, [
      `A=$(touch ${marker})`, `B=\`touch ${marker}\``, `C="$(touch ${marker})"`, `D=\${HOME}`, `export E=$(touch ${marker})`, "",
    ].join("\n"));
    expect(readEnvFile(file).map(({ name, value }) => [name, value])).toEqual([
      ["A", `$(touch ${marker})`], ["B", `\`touch ${marker}\``], ["C", `$(touch ${marker})`], ["D", "${HOME}"], ["E", `$(touch ${marker})`],
    ]);
    expect(existsSync(marker)).toBe(false);
  });

  test("a missing file, a folder, text that is not UTF-8 and a file too large are refused", () => {
    expect(() => readEnvFile(path.join(dir, "none"))).toThrow(`${path.join(dir, "none")}: no such file.`);
    mkdirSync(path.join(dir, "folder"));
    expect(() => readEnvFile(path.join(dir, "folder"))).toThrow("is not a file.");
    writeFileSync(path.join(dir, "latin1"), Buffer.from([0x41, 0x3d, 0xe9, 0x0a]));
    expect(() => readEnvFile(path.join(dir, "latin1"))).toThrow("is not UTF-8 text.");
    writeFileSync(path.join(dir, "large"), `A=${"x".repeat(1024 * 1024)}\n`);
    expect(() => readEnvFile(path.join(dir, "large"))).toThrow("an env file holds at most 1048576");
  });

  test("a byte order mark is not part of the first name", () => {
    writeFileSync(path.join(dir, "bom"), "﻿A=1\n");
    expect(readEnvFile(path.join(dir, "bom"))).toEqual([{ name: "A", value: "1", line: 1 }]);
  });
});
