import assert from "node:assert/strict";
import test from "node:test";
import { AuthError } from "../auth.js";
import { failure, fleetExitCode, PrefixedLines, summaryLine, type Outcome } from "./multi-run.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => Buffer.from(data).toString("latin1");

test("each line of a device's output starts with its name, and its last line is printed without a newline of its own", () => {
  const lines = new PrefixedLines("studio");
  assert.equal(text(lines.push("stdout", bytes("one\ntwo\nthr"))), "studio: one\nstudio: two\n");
  // A line split across chunks is printed once it is whole; the other stream keeps its own.
  assert.equal(text(lines.push("stderr", bytes("err"))), "");
  assert.equal(text(lines.push("stdout", bytes("ee\r\n\n"))), "studio: three\r\nstudio: \n");
  assert.equal(text(lines.push("stdout", bytes("last"))), "");
  assert.equal(text(lines.end("stdout")), "studio: last\n");
  assert.equal(text(lines.end("stderr")), "studio: err\n");
  assert.equal(lines.end("stdout").length, 0, "nothing is left");
});

test("the command's bytes stay as they are, and only the name is made printable", () => {
  const lines = new PrefixedLines("evil‮\u001b[2J");
  const raw = Uint8Array.from([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0xff, 0x00, 0x0a]);
  const out = lines.push("stdout", raw);
  assert.deepEqual([...out], [...bytes("evil??[2J: "), ...raw]);
});

test("a line that grows long without a newline is printed in parts, so it cannot fill memory", () => {
  const lines = new PrefixedLines("nas");
  const chunk = new Uint8Array(40 * 1024).fill(0x61);
  assert.equal(lines.push("stdout", chunk).length, 0);
  const out = lines.push("stdout", chunk);
  assert.equal(out.length, "nas: ".length + 80 * 1024 + 1);
  assert.equal(text(out).slice(0, 6), "nas: a");
  assert.equal(out.at(-1), 0x0a);
  assert.equal(lines.end("stdout").length, 0);
});

test("the summary says how the command ended on each device, and the status is 0 only when it exited 0 on all of them", () => {
  const exited = (device: string, exitCode: number | null, more: Partial<Extract<Outcome, { state: "exited" }>["exit"]> = {}): Outcome =>
    ({ device, state: "exited", exit: { exitCode, signal: null, signalNumber: null, timedOut: false, ...more } });
  const outcomes: Outcome[] = [
    exited("studio", 0), exited("nas", 3), exited("pi", null, { timedOut: true }), exited("mac", null, { signal: "SIGKILL", signalNumber: 9 }),
    { device: "phone", state: "refused", reason: "Permission denied: shell not granted to laptop. To allow it, run on phone: cns peer grant laptop shell" },
    { device: "gone", state: "unreachable", reason: "Cannot connect to ws://127.0.0.1:1." },
    { device: "wsl", state: "failed", reason: "The local daemon's link to wsl ended.\u001b]0;x\u0007" },
  ];
  assert.deepEqual(outcomes.map(summaryLine), [
    "cns: studio: exited 0",
    "cns: nas: exited 3",
    "cns: pi: timed out",
    "cns: mac: killed by SIGKILL",
    "cns: phone: refused: Permission denied: shell not granted to laptop. To allow it, run on phone: cns peer grant laptop shell",
    "cns: gone: unreachable: Cannot connect to ws://127.0.0.1:1. Run cns doctor gone to see why.",
    "cns: wsl: failed: The local daemon's link to wsl ended.?]0;x?",
  ]);
  assert.equal(fleetExitCode(outcomes), 1);
  assert.equal(fleetExitCode([exited("studio", 0), exited("nas", 0)]), 0);
  for (const one of outcomes.slice(1)) assert.equal(fleetExitCode([exited("studio", 0), one]), 1, summaryLine(one));
});

test("only a device that turned this one away, or a missing grant, refused; a connection that closed or stalled is unreachable", () => {
  const closed = new AuthError("closed", "The other side closed the connection: The device did not answer through the relay.");
  assert.equal(summaryLine(failure("sleepy", closed, "unreachable")),
    "cns: sleepy: unreachable: The other side closed the connection: The device did not answer through the relay. Run cns doctor sleepy to see why.");
  for (const code of ["closed", "protocol", "refused"] as const) {
    assert.equal(failure("sleepy", new AuthError(code, "No."), "unreachable").state, "unreachable", code);
    assert.equal(failure("sleepy", new AuthError(code, "No."), "failed").state, "failed", code);
  }
  for (const code of ["not-paired", "identity-changed", "invalid-proof"] as const) {
    assert.equal(failure("studio", new AuthError(code, "No."), "unreachable").state, "refused", code);
  }
  assert.deepEqual(failure("phone", new Error("Permission denied: shell not granted to laptop."), "failed"),
    { device: "phone", state: "refused", reason: "Permission denied: shell not granted to laptop. To allow it, run on phone: cns peer grant laptop shell" });
});
