# ADR 0026: The rules cns must keep, written in Quint and checked

- Status: accepted
- Date: 2026-12-06

## Context

cns already writes its state machines down and tests them as tables
([docs/state-machines.md](../state-machines.md)). A table says what each state does with each
event. It does not say what must hold across all of them: that a secret is never shown, that a
one-time code is used once, that a thief with a device's key file is sent nothing it can open.
Those rules were prose in ADRs and tests of the cases someone thought of.

The work on protecting secrets (ADRs 0027 to 0034) adds features whose worth is such a rule, and
whose failures need several steps in an order nobody tries by hand: a crash between two writes,
a pid reused between two reads, a reply cut in two.

## Decision

- **One Quint model per feature, in `specs/`.** [Quint](https://quint-lang.org) describes a
  state machine and the rules it must keep, as invariants. A model is small on purpose: two
  secrets, a clock of a few ticks. `specs/README.md` has the conventions.
- **A model checker visits every state.** `bun run verify:specs` runs `quint typecheck`,
  `quint test` (the scenarios each model carries) and `quint verify --backend tlc` for each model
  listed in `specs/specs.json`. TLC explores every state the model can reach, so a pass is not a
  sample.
- **Each rule is shown to be able to fail.** For every guard a rule depends on, the guard was
  removed and the checker found the breach; the model's header lists those checks. A rule no
  change can break checks nothing.
- **A counterexample changes the design.** No rule is weakened to make a check pass. What a
  feature cannot stop is written in its model as a limit, with a scenario that shows it.
- **Tests replay the models' runs against the code.** `bun run verify:specs --traces` writes
  runs of each model to `specs/traces/`, chosen by a fixed seed for what they exercise. A test
  named `src/NAME.spec.test.ts` applies each step to the code and compares the code's state with
  the model's. The traces are committed, so the tests need neither quint nor Java.
- **One pinned quint.** `mise.toml`, the flake's shell (`pkgs.quint`) and CI install the version
  `specs/specs.json` names, and the runner refuses another. The checker needs Java: mise brings a
  JDK, nixpkgs' quint brings its own.

## What this does and does not give

- A design error that needs a few steps is found before code is written. Writing these models
  found, among others: a one-time code that delivered twice when an acknowledgement was lost; a
  note of "this file is ours" taken after the rename, which let a person's edit be overwritten;
  a broker that any local process could use through its loopback port.
- A model is not the code. The replay tests and the ordinary tests hold the code to the model;
  that is checking, not proof.
- The models are bounded. An error that needs more devices, secrets or steps than a model has is
  not ruled out.
- Ciphers are taken as sound: a sealed copy opens with its key and with nothing else.

## Alternatives considered

- **Property tests only.** They sample; the rules here are about orders of events that sampling
  finds late or never, and a property test has no place to write down what is left out.
- **TLA+ directly.** Quint compiles to it and is checked by the same tools, with types and a
  syntax closer to the TypeScript the code is written in.
- **Apalache's bounded check instead of TLC.** It bounds the number of steps; with models this
  small TLC finishes, and a full visit says more.
