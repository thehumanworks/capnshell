# Formal rules for cns, in Quint

Each file here is a [Quint](https://quint-lang.org) model of one part of cns and the rules
it must keep, written as invariants. A model checker (TLC) visits every state the model can
reach and fails if any of them breaks a rule. `bun run verify:specs` runs all of them.

A model is not the code. It says what must hold; the tests in `src/` named `*.spec.test.ts`
replay the model's own traces (`specs/traces/`) against the code, step by step, so that the
code is checked against the same rules.

## Running

```sh
mise install                 # quint and a JDK, at the versions mise.toml names
bun run verify:specs         # typecheck, scenario tests and an exhaustive check of every spec
bun run verify:specs conceal # one spec
```

With Nix, `nix develop` provides `quint` (which brings its own Java).

By hand, for one file:

```sh
quint typecheck specs/conceal.qnt
quint test specs/conceal.qnt
quint verify specs/conceal.qnt --backend tlc --invariants noLeak shownIsExact
```

## Conventions

- One module per file, named as the file. `init` and `step` are the state machine.
- The file opens with a comment that says what is modelled, what each rule means in a
  sentence, and what the model leaves out. A limit the feature has is written there too.
- Every rule is a `val` with a plain camelCase name, listed in `specs/specs.json` so the
  runner checks it. A rule is never weakened to make the checker pass: a counterexample
  means the design changes, or the limit is written down.
- State is finite and small, so the check is exhaustive: sets of two or three devices, keys
  as small integers, a clock of a few ticks.
- Ghost variables (history the real system does not keep) hold the truth a rule compares
  against, and are named `g...`.
- Each file has `run ...Test` scenarios: at least one where the feature works, and one for
  each attack the rules are there to stop.
- Every guard that a rule depends on was removed once to see the checker find the breach,
  then put back. The file's header lists those checks.
