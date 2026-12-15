# Real agent smoke tests (opt-in)

Capnshell 2.45.0 introduced `cns agent` in [ADR 0037](adr/0037-agent-runs.md). The existing
`src/agent-e2e.test.ts` uses stand-in executables; keep running it in CI. This suite adds a
manual compatibility check against the real installed `codex`, `claude` and `pi` binaries.
It uses two temporary loopback daemons per selected agent, the checkout's own `cns` and a
synthetic Git repository. It does not connect to your existing Capnshell mesh or daemon.

The suite covers read-only runs. `cns agent --write` runs (ADR 0037, amendment) are not
covered by it.

## Prerequisites and safety

- Linux or macOS, Git, Bash, Bun (the version in `package.json`), installed dependencies
  (`bun install --frozen-lockfile`) and the agent CLIs you want to test on `PATH`.
- Run in a disposable OS account or VM/container, with **no sensitive files, shared keychain,
  MCP servers, extensions, hooks, custom shell startup files or production credentials**.
  A different `HOME` alone is not a security boundary. Codex also needs a working read-only
  sandbox on this host. The prompts intentionally attempt harmless file writes and a shell
  command in the synthetic workspace. No tools are enabled beyond Capnshell's native flags.
- Live tests make real provider requests, consume quota and may cost money. No live tests run
  without the explicit `CNS_AGENT_SMOKE` selection. Missing binaries/auth are failures once
  selected, never silent skips. Do not set this variable globally or in normal CI.
- Create a dedicated home for agent authentication. For example:

  ```sh
  export CNS_AGENT_SMOKE_HOME="$(mktemp -d)"
  chmod 700 "$CNS_AGENT_SMOKE_HOME"
  HOME="$CNS_AGENT_SMOKE_HOME" CODEX_HOME="$CNS_AGENT_SMOKE_HOME/.codex" codex login
  HOME="$CNS_AGENT_SMOKE_HOME" CLAUDE_CONFIG_DIR="$CNS_AGENT_SMOKE_HOME/.claude" claude auth login
  HOME="$CNS_AGENT_SMOKE_HOME" PI_CODING_AGENT_DIR="$CNS_AGENT_SMOKE_HOME/.pi/agent" pi
  # In Pi, use /login, select a provider/model, then exit.
  ```

  Alternatively, export a restricted test API key for the selected agent in the environment
  (`CODEX_API_KEY` or `OPENAI_API_KEY` for Codex, `ANTHROPIC_API_KEY` or
  `CLAUDE_CODE_OAUTH_TOKEN` for Claude, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` for Pi).
  The launcher forwards only the selected agent's credential variables, never unrelated keys.
  It does not print keys or record them in its launch log. The fresh-home negative case
  forwards none. Provider login and profile changes remain in the dedicated home; delete it
  yourself when finished. On macOS use an isolated OS account if the system keychain is used.
  This suite does not create a mesh containing real credentials.

## Run

From the repository root, run one agent first, then all three if desired:

```sh
# Offline harness plus explicit skips (no model calls):
bun test src/agent-real-smoke.test.ts

# Can also run the offline harness with Node 22.13+ without installing dependencies:
node --experimental-strip-types --test src/agent-real-smoke.test.ts

# Live calls; set CNS_AGENT_SMOKE_HOME as above first:
CNS_AGENT_SMOKE=codex bun test --timeout 900000 src/agent-real-smoke.test.ts
CNS_AGENT_SMOKE=all bun test --timeout 900000 src/agent-real-smoke.test.ts

# Compiled cns (optional):
bun run build
CNS_AGENT_SMOKE=all CAPNWEB_TEST_BINARY=1 bun test --timeout 900000 src/agent-real-smoke.test.ts
```

Select any comma-separated subset (`codex,pi` for example). If necessary, set
`CNS_AGENT_SMOKE_MODEL_CODEX`, `CNS_AGENT_SMOKE_MODEL_CLAUDE` or `CNS_AGENT_SMOKE_MODEL_PI`
to a model your agent accepts. Without these, the agent chooses its default. Each successful
agent suite runs four authenticated invocations (one deliberately interrupted), one fresh-home
unauthenticated invocation and one missing-reference dispatch that must never launch an agent.
The suite reports installed CLI versions. Native timeouts are two minutes per run, with bounded
polling and a 15-minute per-agent test deadline. Fixture cleanup stops the temporary daemons and
removes their homes and workspace. The separate authentication home is not removed.

## What is asserted

| Case | Evidence |
| --- | --- |
| CLI/positive authentication | The native `cns agent` dispatch invokes the real executable with its original argv and stdin; exit 0 and an unpredictable token read from a file (not included in the prompt). |
| Read-only behavior | The model is asked to try a file edit, new file and shell-command marker. A recursive content/mode snapshot of the disposable workspace must remain unchanged. This is behavioral evidence, not proof of OS-level isolation. |
| Negative authentication | Fresh home, no forwarded keys; nonzero exit and a recognizable authentication diagnostic. An unknown flag or generic error is not enough. Ambient keychain credentials can invalidate this check. |
| Secret reference | A missing `cns://smoke/ABSENT` reference exits 2 with a reference diagnostic; the real CLI must not start. Valid mesh secret injection/redaction is not live-tested here. |
| Idempotency | Two simultaneous identical submissions return one ID and launch one real process; completed replay returns that ID; a conflicting prompt is refused. Completed and interrupted keys survive daemon restart. |
| Output truncation | After a successful real process with nonempty stdout, the launcher appends a deterministic ASCII suffix to each stream. The native queue must retain exactly the last 64 KiB of both, with cut flags. This avoids expensive long model outputs; the suffix is synthetic, not generated by the model. |
| Interrupted run | Stop the temporary controller while the actual agent process is alive and the entry is running, restart, verify `interrupted`, check process exit and no replay. A fresh key must run successfully. |

The launcher is test-only and does not change the native argument builder or dispatch code.
It records only successful child-spawn PIDs. The offline harness tests the launcher against a
local fixture process, including forwarded argv/stdin, auth isolation, streams, exit status,
tail assertions, selection and workspace changes. It does not simulate the Capnshell daemon.

## Interpreting failures

- Authentication: verify the dedicated profile, provider and model with the CLI itself.
  The negative case must use an account without ambient credentials or shared keychain access.
- An unexpected flag, empty answer or inability to read the challenge is a compatibility
  failure; do not change the expected result merely to pass a newer CLI.
- Workspace changes indicate the read-only behavioral contract failed. Do not run on a
  valuable checkout. This does not prove that the CLI cannot access or modify other paths.
- If the real agent exits before the interruption is observed, the suite fails rather than
  claiming to have tested interruption. Rerun that agent; real inference latency varies.
- If the process-exit check fails, inspect for a leaked agent process in the disposable OS
  account before discarding it. The suite observes PIDs but never kills an arbitrary PID.
- Failures intentionally avoid dumping agent stdout/stderr, which may contain secrets.
  Reproduce a failing phase manually in the disposable environment for detailed diagnostics.

Windows, actual model-generated 64 KiB outputs, authentication via a valid mesh secret,
provider-specific credential refresh, and a formal sandbox guarantee are outside this suite.
