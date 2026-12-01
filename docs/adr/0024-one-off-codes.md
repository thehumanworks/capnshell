# ADR 0024: One command from a device that is not paired, by a code that works once

- Status: accepted
- Date: 2026-12-01

## Context

Every way into a device was pairing: both people confirm fingerprints, and the pairing and its
grants stay until someone removes them. For one command on a machine you will not use again, such
as a friend's laptop, a fresh VM or a colleague's server, that leaves a lasting record and a
standing grant behind, and removing them afterwards is a step people forget. Tools such as tailcat
show the shape people expect: one side prints a token and waits, the other side uses it once.

The goal was the same for cns: `cns serve` shows a code, `cns run CODE -- COMMAND` runs one
command with it, and nothing stays behind.

## Decision

- **Commands.** `cns serve` on the device that runs the command shows a short code, such as
  `42-orbit-canyon-velvet`, and waits. `cns run 42-orbit-canyon-velvet -- uname -a` on the other
  device runs the command there, with output, piped input and the exit status as `cns run DEVICE`
  gives them. `cns serve` shows the other device's fingerprint, the name it gives itself and the
  command, and asks `Run it?`; `--yes` runs it without asking. It then prints how the command
  ended and exits. `cns serve --long` prints the whole ticket (`cnsrun1:...`) instead, for use
  without the relay and from scripts, and `cns serve` prints it when the relay gives no code.
- **The ticket.** A code stands for a ticket of the pairing invite's shape (`pairing.ts`,
  `createTicket`) under its own prefix, `cnsrun1:`: the serving device's key, its addresses (direct
  ones, then its relay address), a 128-bit secret, an expiry and its suggested name. The serving
  device's daemon makes it and keeps it in a `OneOffBook` (`src/one-off.ts`), separate from its
  invites, so a ticket never pairs and an invite never runs a command.
- **The short code.** The ticket travels from `cns serve` to `cns run` through a relay room with
  the CPace exchange of pairing codes (ADR 0004), under the protocol name `cns-run-code-1` and a
  hello marked `use: "run"`. A code typed into the wrong command (`cns pair`, `cns mesh join
  --code`) says which command it is for and costs no try; a pairing or bot code typed into
  `cns run` does the same. The relay is unchanged.
- **The connection.** `cns run` dials the ticket's addresses, direct ones first and the relay last
  (`connectFirst`), pins the ticket's key and proves its secret in the existing handshake, in the
  field a pairing invite uses (`auth.ts`). The daemon looks the id up in its one-off codes first,
  and offers that connection a `OneOffApi` instead of a shell or a pairing proposal. Its one call,
  `run(request, sink, input)`, takes the command, an optional working directory and timeout, and
  the name the device gives itself; the request is a strict schema, so no variables or secrets
  travel. The dialing device offers a `RefusingShell` in return, as for pairing.
- **The state machine.** A code is `open`, then `asked` once a device sent its command, then
  `running` once `cns serve` allowed it. The first device to ask takes it, and its secret stops
  proving connections. It ends: unused after its expiry (5 minutes by default, `--expires` up to
  60); when nobody decides within 10 minutes; when the device leaves; when `cns serve` stops,
  as its control connection closes; when the daemon stops; when declined; when the command ends.
  A code that ends while its command runs ends the command. A connection that sends no command
  within 60 seconds is closed; one whose command ended is closed 2 seconds later.
- **The command** runs as the daemon's user, in a shell of its own (Bash, or PowerShell on
  Windows) from that user's home folder unless `--cwd` says otherwise, through the same exec path
  as a paired device's `cns run`. It is wrapped in a `GrantedShell` holding only `shell`, so the
  audit log records it as a paired device's command is recorded, under the peer `one-off NAME`
  (a space no device name holds) with the device's fingerprint.
- **Telling a code from a device.** `cns run X` takes X as a code only when no paired device is
  saved as X and X is shaped as a code: a number and three of cns's code words, or a whole
  `cnsrun1:` ticket, whose colon no device name holds. `--secret`, `--when-online` and `--at`
  need a paired device, and `CNS_CWD`, set for paired devices, does not apply to a code.
- **Exit statuses.** `cns run CODE` exits with the command's status; 3 when the code was wrong,
  used, expired, or its `cns serve` stopped; 4 when the command was declined; 1 when the relay or
  the serving device cannot be reached. `cns serve` exits 0 once the command ran, whatever its
  status, and 3 when the code ended unused or the command was declined.
- **Not included.** No MCP tool: an agent holding codes would be a new way in, which deserves its
  own decision. No interactive terminal (`cns shell CODE`), and no way for `cns serve` to fix the
  command in advance; both can come later on the same ticket.

## Threat model

What a code protects is one command, run as the serving user, with that user's full access.

| Attacker | What it can do |
| --- | --- |
| Watches the network, or runs the relay honestly but reads everything | Sees the room number, CPace messages and the sealed ticket, then an encrypted link. Learns neither the words nor the command or its output. No offline guessing. |
| Runs or impersonates the relay, or joins rooms | One guess per exchange, 3 per code (3 in 2^33). Cannot pretend to be the serving device: the ticket pins its key, so `cns run` refuses any other identity and sends nothing. Can deny service by burning tries or dropping traffic. |
| Sees the code while it is valid | Can send a command, once. `cns serve` shows its fingerprint and the command and asks first; with `--yes`, it runs. The real device then finds the code used. |
| Holds an old or used code | Nothing: the secret stops working once a device asked, the room closes once the ticket is delivered, and the ticket expires. |
| The dialing device itself | Runs what the serving person allowed, nothing more: it holds no grant and can call nothing but `run`, once. The serving device gets nothing on it. |

The name a dialing device gives itself is its own claim and is shown as such; its fingerprint
is what identifies it. Two choices weigh convenience against safety. First, `cns serve` asks by
default, unlike tailcat, because here the other side picks the command; a leaked code then runs
nothing without the person at `cns serve` reading it. Second, `cns serve` uses the daemon, which
it starts if needed as `cns pair` does: the daemon's listener and relay registration give the
direct and relayed paths paired devices use, rather than a second, separately tested listener.

## Alternatives considered

- **Run everything through the relay room.** CPace already gives both sides a key, so the command
  and its output could travel through the room. Rejected: rooms are sized for a short exchange
  (one guest for 15 seconds, 64 KiB messages), so long commands and large output would need relay
  changes and a redeploy, and nothing would go direct when the devices can reach each other.
- **A listener of its own in `cns serve`, with a fresh key.** It would not need the daemon, but it
  would duplicate the daemon's listener, relay registration and NAT handling.
- **Pair, run, unpair.** Lasting state for a moment, two confirmations, and a grant that outlives
  a crash between the steps.
- **No confirmation.** Simpler and closer to tailcat, but a leaked code would run whatever the
  holder sends. `--yes` keeps that for scripts.

## Compatibility and rollout

- Nothing changes on the relay or the gateway; no redeploy is needed.
- Both devices need this release or later: an older cns has no `cns serve`, and its `cns run`
  takes a code for a device's name and says no paired device is saved under it. An older
  `cns pair` given a one-off code stops before it costs a try.
- Paired devices, identities, invites and the handshake are unchanged.
