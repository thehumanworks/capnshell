# The cns gateway (Cloudflare Worker)

The gateway lets an agent in a remote environment, such as Claude on the web, Claude
Desktop or Claude Code, use your paired devices through MCP, without exposing any device to
the internet or a VPN. You add it to Claude as a custom connector; it reaches devices
through the relay built into cns, the same way your other devices do.
[ADR 0002](../docs/adr/0002-gateway.md) records the design.

```
Claude ──HTTPS + OAuth──▶ gateway (Worker + Durable Object) ──encrypted cns link via relay──▶ device
```

## What keeps devices safe

- **The gateway is a paired device.** It has its own Ed25519 identity, kept in its Durable
  Object, and each device pairs with it as with any other device (`cns pair`), granting it
  only what you choose. The device enforces those grants, so a compromised gateway can do
  no more than they allow. `cns peer revoke gateway` or `cns peer remove gateway` on the
  device ends it at once.
- **Links stay end to end.** The gateway opens a cns link to the device for each tool call.
  The relay still sees only ciphertext, and the device authenticates the gateway's key.
  The gateway never offers devices anything: a device that links to it gets no shell.
- **Connectors need your approval.** Claude signs in with OAuth 2.1 (dynamic registration
  or a client metadata document, PKCE). The sign-in page shows a code and waits; nothing is
  granted until you run `cns gateway approve CODE` on one of your devices, which shows the
  app, where its access goes, and the devices and tools it will get. That request is signed
  by your device's key, which the gateway accepts only when it is listed in `OWNER_KEYS`.
- **Each approval is scoped.** It covers all devices paired with the gateway, including ones
  you pair later, or only the ones you name with `--devices` (by key, so a re-paired device
  under the same name is not included). It also names the tools (`--tools read` for tools
  that change nothing).
  Access tokens last an hour, refresh tokens 30 days. `cns gateway revoke ID` stops a
  connector's tokens and in-flight sessions immediately.
- **Every call is logged.** `cns gateway log` shows when, which connector, which device,
  which tool and the command or path. File contents and keystrokes are not recorded, only
  their size.
- Browsers can't call `/mcp` (any `Origin` header is refused), and the consent page runs
  under a strict Content-Security-Policy with no framing.

## Deploy

From this directory, in your Cloudflare account (the zone for the hostname must be there):

1. Create the KV namespace for OAuth state, and put the id it prints in `wrangler.toml`
   (the one there is for gateway.cns.nothuman.work; replace it for your own deployment):

   ```sh
   npx wrangler@4.151.3 kv namespace create OAUTH_KV
   ```

2. Change `routes` and `GATEWAY_ORIGIN` in `wrangler.toml` if you use another hostname.

3. Set the owner keys, the public keys of the devices that may administer the gateway
   (`cns identity` on each prints it; separate several with commas):

   ```sh
   npx wrangler@4.151.3 secret put OWNER_KEYS
   ```

4. Deploy:

   ```sh
   npx wrangler@4.151.3 deploy
   ```

5. On an owner device, check it: `cns gateway status` prints the gateway's fingerprint and
   the cns version it was deployed from (`curl https://gateway.cns.nothuman.work/`, or
   `Invoke-RestMethod https://gateway.cns.nothuman.work/` in Windows PowerShell 5.1, prints
   the version too). Set `CNS_GATEWAY=https://your-host` first if you changed the hostname.

Deploy again after upgrading cns. A connector can only be approved for tools the gateway
has, so a gateway left on an older cns cannot grant the tools a release adds. `cns gateway
status` and `cns gateway approve` say when the gateway runs another cns than the one you run,
and which tools it lacks; `approve` then grants the tools the gateway has. Before 2.3.1, an
approval at a gateway older than cns failed with `Unknown tool list_skills`. Redeploying
leaves connectors as they were, each with the tools it was approved for: to get a tool a
release adds, such as `copy_files` in 2.26.0, remove the connector and add it again. On a device that
uses the gateway (`CNS_GATEWAY` set, or paired with it under the name `gateway`), `cns doctor` warns when the gateway is
older than the `MIN_GATEWAY` in `src/worker-versions.ts`, the oldest this cns works with, which
a release raises when it changes gateway code that cns relies on.

## Use

Pair a device with the gateway. On the device:

```sh
cns pair
```

It shows a code, such as `42-orbit-canyon-velvet`, and waits. On an owner device:

```sh
cns gateway pair 42-orbit-canyon-velvet
```

The owner device swaps the code for the device's invite through the relay and sends it to the
gateway. `cns pair --long` prints a `cns1:` invite instead, which `cns gateway pair` also takes.

The device shows the gateway's fingerprint (compare it with `cns gateway status`) and asks
before saving. The gateway asks for `all` by default, and Enter (or `--yes`) grants it: that
includes `sessions`, so connectors may list, watch, type into and end every session there, not
only their own. `--grant shell,files,sessions:create` there grants what the gateway asked for
before `all` became the default; `--request` on `cns gateway pair` asks for less. The device's daemon (`cns up`) must be running for the gateway to reach it.

Add the connector in Claude: Settings, Connectors, Add custom connector, with the URL
`https://gateway.cns.nothuman.work/mcp`. For Claude Code:
`claude mcp add -t http cns https://gateway.cns.nothuman.work/mcp`. Claude opens the
gateway's sign-in page, which shows a code. On an owner device:

```sh
cns gateway approve ABCD-EFGH                      # all devices, now and later; all tools
cns gateway approve ABCD-EFGH --devices studio --tools read
```

The page then returns to Claude, and its tools reach the approved devices by name
(`list_peers` lists them). A connector approved for all devices reaches a device you pair
with the gateway later as soon as the pairing is done, with no reconnect, and `cns gateway
pair` names the connectors that reach it. Before 2.4.0 an approval kept only the devices
paired at the time, so remove and add again a connector approved before you redeployed
from 2.4.0. A device paired with one of yours is not reached until it is paired with the
gateway itself, or is in a mesh with the gateway in it.

### Meshes

To let connectors reach every member of a mesh, now and later, add the gateway to the mesh
on the device that runs it, which must be paired with the gateway:

```sh
hub $ cns mesh add home gateway --gateway       # gateway: hub's name for the gateway
```

Members then let the gateway use what they allow members, within its limit, which is what
hub lets the gateway use unless you pass `--limit`. Members never dial the gateway, and they
share no mesh secrets with it. The gateway picks up the list, and the members added later,
the next time a connector lists devices (`list_peers`). `cns gateway status` shows the meshes
it is in. Only connectors approved for all devices reach mesh members.

Upgrade every member to 2.6.0 or newer first. A member on an older cns cannot read a list
that names the gateway, and leaves the mesh: after upgrading it, run `cns mesh join` there
again. `cns mesh remove home gateway` takes the gateway out.
[ADR 0009](../docs/adr/0009-gateway-in-a-mesh.md) has the design. A connector keeps the tools it was approved for: when a cns release
adds tools, such as the skill tools and `list_secrets` in 2.3.0, or `copy_files` in 2.26.0,
remove the connector and add it again to approve them. `--tools read` includes the skill tools. Other commands:

| Command | Does |
| --- | --- |
| `cns gateway status` | Fingerprint, devices, approved connectors, approvals waiting |
| `cns gateway grants` | Approved connectors with their IDs |
| `cns gateway revoke ID` | Stop a connector now (an ID prefix of 4+ characters works) |
| `cns gateway deny CODE` | Decline a connector that is waiting |
| `cns gateway remove NAME` | Forget a device; run `cns peer remove gateway` there too |
| `cns gateway log [--limit N]` | The newest tool calls |

All take `--json`, and `--url` or `CNS_GATEWAY` to name another gateway.

For a lost or stolen device, `cns peer remove NAME --everywhere` on an owner, with `CNS_GATEWAY`
set to the gateway's address, forgets it here as `cns gateway remove` does, along with its
pairings and meshes elsewhere; without `CNS_GATEWAY` it asks no gateway, and says to run
`cns gateway status`, then `cns gateway remove NAME`. If the device was an
owner, it can still approve connectors until its key is out of `OWNER_KEYS`: put the list
without it with `npx wrangler@4.151.3 secret put OWNER_KEYS`, then list connectors with
`cns gateway grants` and stop any it approved with `cns gateway revoke ID`.

### Copying files between devices

`copy_files` copies a file or folder from one device the connector reaches to another, as
`cns cp` copies between two paired devices through the device it runs on: here each byte is
decrypted from one device's link and encrypted again for the other's in the gateway, and
never passes over a pairing of the two devices with each other. Both devices must grant the
gateway `files`. The result is the file count, total size and each file's SHA-256, which
each device works out itself.

`wrangler.toml` sets no `[limits]`, so the Durable Object that runs every connector's tools
has Cloudflare's defaults: 30 s of CPU per request (`limits.cpu_ms` can raise it to 5
minutes), 128 MB of memory for the isolate, shared by all connectors, and no wall-clock
limit while the client stays connected. Passing a byte on costs CPU (about 40 ms per MiB in
Bun), so one call copies at most 128 MiB, two files at a time, and two copies run at once
for the whole gateway (`GATEWAY_COPY` in `object.ts`). The MCP handler builds a server for
each request, so the copies at once are counted on one object the Durable Object holds, for
all its connectors together. A larger file is refused before any of it is copied, a folder
stops at the file that would pass the limit, and a file that grows past it while it is
copied is stopped; each error names the `cns cp` to run in a shell on a device paired with
both devices instead. A third copy at once is refused, saying to wait or to run `cns cp`.
The tool's description states the limits too.

As anywhere, a copy whose path exists is refused unless `overwrite`, links are skipped and
listed, and a copy that stopped names the `copy_files` call that finishes it where it went.

A gateway deployed before `copy_files` lacks it, as `cns gateway status` says: redeploy it.
A connector keeps the tools it was approved for, so one added before 2.26.0 has no
`copy_files`: remove it and add it again to approve it. It writes files, so `--tools read`
leaves it out.

### Finding files by name

`find_files` searches every device the connector was approved for at once, or the ones a
call names, as `cns find` does: with the `files` grant's `glob` and `stat` calls, which
each device answers within its own timeout, and it lists the matches newest first. A
device that does not answer, refuses, or lacks `files` is named in the result with what to
run, and a device the connector was not approved for is never dialed. A call passes on at
most 1000 paths, and their sizes, from each device, so it needs no limit of its own here.
The gateway checks each name a device sent against the pattern once, character by
character, never trying one way and then another. It leaves out a name over 255
characters, and a path over 4096, which the result counts. A pattern is at most 255
characters, and one call's name checks, on all its devices together, take at most 2×10⁸
steps, about half a second of CPU: past that the call checks no more names, lists what it
found and says the pattern is too complex for this many names. The audit log names the
devices each call asked.
A gateway deployed before `find_files` lacks it, as `cns gateway status` says: redeploy it.
A connector keeps the tools it was approved for, so one added before 2.37.0 has no
`find_files`: remove it and add it again to approve it. It changes nothing, so
`--tools read` includes it.

### Running a command on several devices

`run_command` with `peers`, a list of device names or `"all"`, runs one command on several
devices at once, as `cns run --all` does: up to 8 at a time, each within the call's
`timeoutMs`. `"all"` is every device the connector was approved for, and a device it was
not approved for is never dialed, even when named. A device named twice, as by its name and
as `p1`, runs it once, and the result names each device as the connector knows it. Each
device runs the command with the `run` call it answers for one device, under the `shell`
grant it gives the gateway, and writes its own audit line. A device that is not reached
within 10 seconds, refuses, or lacks `shell` is named in the result with what to run, and
so is one whose command has not ended 5 seconds after its `timeoutMs`, so a stopped device
holds up none of the others. A process the command started in the background that keeps
its output open does that: redirect that process's output to a file, or start it with
`start_session`. Once the call returns, the gateway closes its connections, which ends a
command still running.
Each device keeps at most 1 MiB of output and sends it whole once the command ends; the
gateway keeps only the start and end it may show as it arrives, so one call holds at most 8
devices' whole output at a time, up to 8 MiB, as 8 calls for one device would. The result
holds 60,000 characters of output from the devices it ran on together, as one device's can,
and says when that shortened it.
The audit log names the devices each call asked.
A gateway deployed before 2.38.0 refuses `peers`, as `cns gateway status` hints when it
names the older cns the gateway runs: redeploy it. A connector added before 2.38.0 does not
see `peers`: remove it and add it again. `run_command` runs commands, so `--tools read`
leaves it out, with or without `peers`.

## Notes

- cns's encryption uses libsodium.js, which compiles WebAssembly at run time, and Workers
  forbid that. `nacl.ts` implements the same algorithms (crypto_kx and secretstream
  XChaCha20-Poly1305) with the audited `@noble` libraries; `nacl.test.ts` checks them
  against libsodium. `wrangler.toml` aliases `libsodium-wrappers-sumo` to `sodium.ts`.
- Devices running a cns release from before the gateway try to dial it every 30 seconds,
  since it has no address; it does no harm but costs relay requests. Newer releases don't
  dial a paired device that has no address and nothing granted to it.
- To develop locally: put `GATEWAY_ORIGIN=http://localhost:8787`, a local `RELAY` and
  `OWNER_KEYS` in `.dev.vars`, run `npx wrangler@4.151.3 dev --local-upstream localhost:8787`, and
  point cns at it with `CNS_GATEWAY=http://localhost:8787` and `CNS_RELAY`.
