#!/usr/bin/env bun
// A named session's holder (holder.ts) loads only what it runs, not the whole CLI: one runs per session.
if (process.argv[2] === "daemon" && process.argv[3] === "hold") {
  const { hold } = await import("./holder.js");
  await hold();
} else {
  const [{ UsageError }, { runCli }, { errorMessage }, { explainDenial }, { paint }, { format }] = await Promise.all([
    import("./cli-kit.js"), import("./cli-program.js"), import("./errors.js"), import("./peers.js"), import("./color.js"), import("node:util"),
  ]);
  // Bun prints all of console.error in red on a terminal, notes and progress too, and even with
  // FORCE_COLOR=0 or TERM=dumb: cns colors only what it means to, as color.ts decides.
  console.error = (...args: unknown[]) => { process.stderr.write(`${format(...args)}\n`); };
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      // The parsing error and the help after it are already printed.
      process.exitCode = error.exitCode;
    } else {
      // In red, but for any lines after the first, which say what to do.
      const [first, ...rest] = explainDenial(errorMessage(error)).split("\n");
      console.error([paint(process.stderr).red(first!), ...rest].join("\n"));
      // Peer-mode commands set 3 for an unpaired or changed device; a refused operation is 4.
      process.exitCode = /^Permission denied/.test(errorMessage(error)) ? 4 : process.exitCode || 1;
    }
  }
}

export {};
