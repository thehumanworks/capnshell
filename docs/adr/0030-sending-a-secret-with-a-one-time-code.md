# ADR 0030: Handing one secret to a machine that is not paired, by a code that works once

- Status: accepted
- Date: 2026-12-06

## Context

A mesh secret reaches a machine in two ways today: the machine joins the mesh, as a member, a
bot or a sandbox (ADRs 0005, 0006, 0022, 0025), or a paired device runs a command there with
`cns run --secret` (ADR 0007). Both need a lasting link. For one secret given once to a machine
that will not stay, such as a colleague's laptop, a CI runner being set up or a fresh VM, people
paste the value into a chat or a ticket, where it stays.

`cns serve` (ADR 0024) already does the same for one command: a short code, a PAKE through the
relay, nothing saved. The goal here was the same shape for a value: `cns secret send NPM_TOKEN`
prints a code and waits, `cns secret receive CODE` on any machine with cns prints the value, and
the value is delivered at most once, whatever the network does.

The rules were written as a Quint model first, `specs/send.qnt` (ADR 0026), and checked by TLC.
The first design spent the code when the transfer completed and released it when the transfer
was interrupted. The checker found that this delivers twice: the sender cannot tell a transfer
whose last message was lost from one whose acknowledgement was lost.

## Decision

- **Commands.** `cns secret send [MESH:]NAME [--expires MINUTES]` reads the secret as `get` does
  (the one set for this device alone before the mesh's), through `openFound` with the purpose
  `send`, then shows a code such as `42-orbit-canyon-velvet` on stdout and waits. `cns secret
  receive CODE [-o FILE]` writes the value to stdout as it is, or to a new file only its user
  reads (0600; on Windows an ACL for the user, SYSTEM and Administrators, as cns's own folder
  has). An existing file is never replaced, and a name that is taken stops `receive` before the
  code is used. `receive` needs no identity, pairing or mesh, and saves nothing else.
- **The exchange.** The CPace exchange and relay rooms of pairing codes (ADR 0004,
  `src/pairing-code.ts`), under a use of its own: protocol name `cns-secret-code-1`, a hello
  marked `use: "secret"`. A code for another use never fetches a secret and the other way round:
  the channel identifier and the sealing key are bound to the protocol name, and each command
  reads the hello's use and leaves when it is not its own, saying which command the code is for.
  The relay is unchanged.
- **What crosses.** In answer to the right code, the sender seals one payload under the
  exchange's key, as an invite is sealed: a version byte, the name, and the value. It is built in
  a buffer and wiped, never held in a string. The receiver answers `{ t: "got" }` once it opened
  and read it, which only tells the sender's person that it arrived.
- **The rules,** in `src/send-offer.ts`, one function per action of the model, which
  `src/send-code.ts` calls as the room's messages, the expiry timer and signals arrive:
  - every failed try counts: a wrong code, a reply that cannot be read or holds no valid point,
    a receiver that leaves after the hello without replying, and one the relay ends for taking
    too long;
  - three failed tries end the offer; so do the expiry (10 minutes by default, at most 60, the
    life of a relay room), Ctrl-C (or SIGTERM, SIGHUP), and losing the relay connection;
  - the code is spent when the sealed value leaves the sender, not when the receiver has it;
  - an offer that ended answers nothing: the room closes, and a later receiver is told no device
    shows the code. The sender wipes the value as the offer ends;
  - nothing is saved on either side.
- **Counting cut-off exchanges.** Pairing, bot and one-off codes count only a clean wrong code;
  that is unchanged. In CPace's order the host's first message tells a guest nothing about the
  words, so a guest that leaves early learns nothing, and those hosts were left as they are. The
  secret's host counts every failed exchange, as the model's rule `everyFailureCounts` asks, so
  the count the sender shows is every try that reached it.
- **One step in cns.** The model lets a receiver hold the right code and lose its connection
  before the value is sent (`interrupt`): no strike, and the code works again. In cns the sender
  seals and sends the value in the same step that checks the proof, so that never happens: a
  receiver cut off before the value left had not yet proved the code, made a failed exchange that
  counts, and the code works for the next receiver while tries are left. The model's runs are
  replayed against `src/send-offer.ts` in `src/send.spec.test.ts`.
- **What the sender says.** When the value left, and whether the receiver said it arrived; each
  failed try and how many are left; and why the offer ended. Neither side prints the value, but
  `receive` to stdout. Exit statuses: `send` 0 once the value left, 3 when the offer ended
  unused, 128 + the signal when stopped (130 for Ctrl-C); `receive` 0 when the value arrived, 3
  when the code was wrong, used, expired or ended, 1 when the relay cannot be reached or another
  machine is exchanging the code right now.
- **Not included.** No MCP tool: an agent holding codes would be a new way for a value to leave,
  which deserves its own decision. No form without the relay (the value has nowhere to wait), no
  several secrets at once, and nothing for paired devices, which have `cns run --secret`.

## Threat model

What a code protects is one secret's value, once.

| Attacker | What it can do |
| --- | --- |
| Watches the network, or runs the relay honestly but reads everything | Sees the room number, the CPace messages and the sealed payload. Learns neither the words nor the value. No offline guessing. |
| Runs or impersonates the relay, or joins rooms | One guess per exchange, three per code (3 in 2^33). Can end an offer by spending its tries or dropping messages: rooms are numbered from 1, so a live code's room is easy to find. That stops the handover and discloses nothing. |
| Sees the code while it works | Takes the value, once, if it types the code first. The sender then says the value was handed over while the intended machine has nothing; the README says to change the secret then. |
| Holds an old code | Nothing: a spent, expired or stopped code reaches no room, and its value is wiped on the sender. |
| The receiving machine | Gets the value and the secret's name, nothing else: it learns no key, address or mesh of the sender. |

## Limits

- The code is spent as the value leaves. If that message is lost, the receiver has nothing and
  the sender runs `cns secret send` again: the safe direction, at the cost of a second code.
- Cut-off exchanges count, so anyone who can reach the relay can end an offer with three joins
  that leave mid-exchange, and a code typed into the wrong command (`cns pair`, `cns run`) costs
  one of the three tries.
- The sender does not learn who took the value: the receiver has no identity here. The
  acknowledgement says that some machine with the code read it.
- The value sits in the sender's memory until the offer ends, up to the expiry, and on the
  receiver wherever stdout or `-o` puts it.

## Alternatives considered

- **Pair, set the secret with `--device`, unpair.** Lasting state for a moment, two
  confirmations, a mesh to join, and a grant that outlives a crash between the steps.
- **A ticket and a direct link, as `cns serve`.** A secret is at most 16 KiB and fits in one room
  message, so a link would add a daemon on the sending side and dialing for nothing.
- **Spending the code when the receiver acknowledges.** The first design; it delivers twice when
  an acknowledgement is lost and the receiver tries again (found by the model checker).
- **Counting only wrong codes, as pairing codes do.** Not a guessing oracle in this CPace order,
  but the count the sender shows would then leave out tries that reached it, and the rule that
  every failure counts would hold only by an argument about the protocol's order.
