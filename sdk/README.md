# Cap’n Shell client for TypeScript

A typed client for [Cap’n Shell](https://github.com/thehumanworks/capnshell) (`cns`), which runs commands, terminals and file copies on your paired devices. The client is generated from cns's own commands. Each command is an object named by its path, with an `exec` method that takes the command's operands and then its options, runs the `cns` executable and resolves to its output and exit status.

```sh
npm install @nothumanwork/cns-sdk
```

```ts
import { Cns } from "@nothumanwork/cns-sdk";

const cns = new Cns(); // or new Cns("/path/to/cns")
const status = await cns.run.exec({ device: "studio", command: ["git", "status", "--short"] }, { cwd: "/srv/app" });
if (!status.ok) throw new Error(status.stderr);
console.log(status.stdout);

const peers = JSON.parse((await cns.peer.list.exec({ json: true })).stdout);
await cns.shell.exec({ device: "studio", command: ["make", "watch"] }, { name: "build" });
```

## What it needs

- **cns.** The package does not contain it. Install `cns` where the client runs, as [Install](https://github.com/thehumanworks/capnshell#install) says, and pair the devices with it. The client runs `cns` on `PATH` unless given a path.
- **The same version of cns.** The package has the version of the cns whose commands it was generated from. An older cns refuses a command or an option it does not have yet; that is a failed result, not an exception.
- **Node.js 20 or later, or Bun.** The package is an ES module and depends on nothing else.
- **For its types,** TypeScript with the types of Node.js (`@types/node`) or Bun.

## Calling a command

- **Operands and options.** `exec` takes the operands as its first argument and the options as its second; a command without operands takes only the options. `cns <command> --help` describes each, and so do the types.
- **The remote command.** The words of `command` for `run`, `shell` and `secret run` go after `--` as they are, so the remote shell reads them, and the client writes the `--`. Options are passed before the operands.
- **Results.** A command that ran resolves to `{ stdout, stderr, exitCode, ok }`, also when it failed. Only a `cns` that cannot be started throws, a `CliError`.
- **No input.** The command's stdin is closed. A command that would ask takes its answer as an option, such as `yes: true` for `cns pair`.
- **Every command.** `tokenFile` is an option of every command, as `--token-file` is of cns.

## In the repository

`sdk/` is generated; do not edit `cns.usage.kdl` or `typescript/`. `cns.usage.kdl` is what `cns --usage-spec` prints, without the version, and `typescript/` is the client that `usage generate sdk` writes from it.

```sh
nix develop -c bun run build:sdk    # write sdk/ again, after changing a command, an option or an operand
bun run build:sdk-package           # dist/sdk-package: the client compiled, with this README
cd dist/sdk-package && npm publish
```

A test fails while `sdk/` is out of date, and another builds the package and runs it on Node.js. The flake's `usage` is nixpkgs' with the fixes in `nix/usage-sdk.patch`, without which the client does not compile.
