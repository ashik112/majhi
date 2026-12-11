# Brief: majhi without Docker (native runtime)

Owner asked, 2026-12-11. Plan only: nothing here is built yet. One branch per phase, as SPEC.md section 7 says.

## Why

Today majhi needs Docker everywhere, and WSL2 plus Docker Desktop on Windows. On the owner's Windows PC that meant a 56 GB disk image, slow installs and a slow terminal. A first installer for that route (`install.ps1`, branch `feat/windows-installer`) is parked because the route itself is the problem.

What Docker gives majhi today is isolation: each agent run sees only its task folder, its own sign-in home and a fenced network. Anthropic's `@anthropic-ai/sandbox-runtime` (`srt`, the library under Claude Code's own sandbox) gives the same thing to a plain process, with the OS's own sandbox:

| OS | Backend | Setup |
|---|---|---|
| macOS | Seatbelt (`sandbox-exec`) | none |
| Linux and WSL2 | bubblewrap, plus seccomp for Unix sockets | `bubblewrap`, `socat`, `ripgrep` packages; on Ubuntu 24.04 and later, user namespaces allowed for bubblewrap |
| Windows | Microsoft MXC (`windows.backend: 'mxc'`) | none |

The goal: majhi installs and runs as a normal app on all three, with no Docker, no WSL and no disk image. Each agent run is a native process inside `srt`, with a policy built from the same rules the runner container uses today. Docker stays optional, only for the features that are about containers (previews, compose, builders).

## What was tested (2026-12-11)

Throwaway tests, removed afterwards. Two "clients", Acme and Globex, each in its own sandbox at the same time, each allowed to write only its own folder and denied the other's.

| | Windows, srt-win backend | Windows, MXC backend | Linux (WSL2, bubblewrap) |
|---|---|---|---|
| Own folder read and write | ✓ | ✓ | ✓ |
| Other client's folder read or write | ✗ breaks: one shared `srt-sandbox` user, so each client's deny rule locked the other out of its own folder | ✓ refused | ✓ refused (writes go to a throwaway layer, never the real folder) |
| Writes elsewhere | refused | refused | refused |
| `~/.ssh` when denied | refused | refused | refused |
| Allowed domain only, direct connections blocked | ✓ | ✓ | ✓ |
| `claude --version`, and a separate `CLAUDE_CONFIG_DIR` per client | ✓ | ✓ | not run |

Not tested: a signed-in agent doing real work with tools, Codex, macOS. Phase 0 covers these.

Decisions from the tests:
- **Windows uses MXC, not srt-win.** srt-win has one sandbox user per machine, so it cannot keep two clients apart at the same time. MXC also needs no admin step.
- **Reads are allowed unless denied** on all three backends. majhi must deny explicitly: every other org's workspace roots, `~/.ssh`, `~/.majhi` (except the run's own pieces), credential folders (`~/.claude`, `~/.codex`, gh, glab, cloud CLIs) and the owner's keychain files.
- **The sandbox must be able to read the agent CLI and Node.** majhi installs its own copies in a folder it controls and allows that.

## Read first

- `packages/acp/src/spawn.ts` (`SpawnRequest`, `RunMount`, `Spawner`, `localSpawner`): the seam. A new spawner goes here.
- `packages/acp/src/runner/docker.ts` (`runMounts`, `dockerRunArgs`, `dockerSpawner`, `dockerTty`): the rules to carry over.
- `packages/acp/src/env.ts`, `agent-home.ts`, `tools/claude.ts`, `tools/codex.ts`.
- `apps/server/src/runs/launch.ts`, `tasks/read-mounts.ts`, `runs/attribution.ts`, `rooms/access.ts`.
- `apps/server/src/env.ts` (`MAJHI_RUNNER` already has `local`; e2e uses it).
- `apps/host/internal/update`, `internal/service`, `scripts/up.sh`, `install.sh`.
- SPEC.md 4.2, 4.3, 4.5, 5.15, 6 and phase 2c; DECISIONS rows on runner isolation, netguard, agent homes, Codex full access, the Go helper.
- The `srt` README, Windows and MXC sections.

## Inventory: what changes

**Agent runs (the core).**
- `dockerRunArgs` mount rules become an `srt` policy, one per run:
  - `allowWrite`: the run's cwd, its own `agent-homes/<org>/<account>`, its scratch folder.
  - Read-only mounts (`git-hooks`, `run/connections/<run>`, `cache/<org>`, `tools/<org>`, `envs/<org>/<project>/<key>`, readable projects from `read-mounts.ts`): allowed to read, denied to write.
  - Everything in the deny list above, plus every workspace root and project the run may not read.
- `--network` and `majhi-netguard` become `srt`'s domain allow-list per run. The run must still reach majhi's MCP endpoint on loopback.
- `--env NAME` by name stays as it is: `buildEnv` already builds the env from scratch.
- Memory, CPU and process limits have no `srt` equivalent. See risks.
- `dockerTty` (logins, task terminals) needs a pty inside the sandbox.
- Same spawner for everything that uses it today: processes (`processes/manager.ts`), hand-off checks, task terminals, logins, the skills CLI, the reader (`reader/run.ts`, no network), PDF export, Serena.

**Isolation that relied on the container and needs a native answer.**
- **Runner source IP** (`isRunner`, `http/app.ts`, `sockets.ts`): runs are no longer on a separate network, so the server tells them apart by the per-run token that `rooms/access.ts` already issues, not by IP.
- **Git guard** (`guardMounts` made refs read-only except the task's branches; `.git` config and hooks read-only): becomes `denyWrite` on `.git/config`, `.git/hooks` and the refs, with the run's own branches allowed. The `reference-transaction` and `pre-push` hooks stay as the second line.
- **Codex** runs with full access because "the container is the sandbox". Under `srt` it stays that way (Codex's own sandbox inside `srt` would nest), with the PreToolUse hook installed from majhi's folder instead of `/etc/codex`.
- **Agents calling `docker`** (`docker-shim.mjs`): only when Docker is installed; the shim goes on the run's PATH from majhi's tools folder.

**The server.**
- Runs as a native Node process started at login by the host helper (LaunchAgent, systemd user unit, Windows Task Scheduler or a per-user service). No compose, no override, no remount: workspace roots are plain paths, `HOST_HOME` and the same-path rule go away, adding a root needs no restart.
- The secrets key comes from the OS keychain directly (the helper's keyring code), not a Docker secret file.
- Container checks (`/.dockerenv`, `NOT_IN_DOCKER`, `host.docker.internal`) become "is Docker available".

**The host helper.** Most of its jobs exist because the server is in a container (folders, remount, keyring, ssh agent forwarder, notifications, URLs, clipboard, editor, git with the owner's logins). With a native server they can move into the server or stay in the helper. This plan keeps the protocol and the helper as they are, drops `remount` and the forwarder, and folds the rest in later, one job at a time.

**Optional Docker features.** Previews, compose, builders, task networks, the browser and test-browser containers, Laya in Docker. With Docker installed they work as today. Without it they show one line in the UI saying what they need. The in-app browser moves to a Playwright Chromium in the sandbox, so it works without Docker.

**Install and updates.** No images. A release is one archive per OS and CPU: the server bundle, Node, the helper binary, the agent adapters, `srt`. Update unpacks the new version beside the old one, swaps, and keeps the old one for rollback, with the same journal (`journal.go`) and the database snapshot before the swap. Installers: a `.pkg` or Homebrew cask on macOS, `install.sh` with `.deb` and `.rpm` on Linux, an `.msi` or a short `install.ps1` on Windows.

## Phases

0. **Spikes, on all three OSes** (no product code):
   - A signed-in Claude Code and Codex task run inside `srt` with tools: edit files, run tests, git commit, an MCP call to majhi on loopback.
   - **Windows: Claude Code uses Git Bash for its shell tool, and MXC cannot run Git Bash.** Test Claude Code's PowerShell shell under MXC. If neither works, Windows needs another answer before phase 1.
   - The git `denyWrite` guard with packed refs.
   - macOS: the two-client test.
1. **Sandbox spawner.** `sandboxSpawner` in `packages/acp`, beside `dockerSpawner`, and `MAJHI_RUNNER=sandbox`. A `runPolicy()` that turns a `SpawnRequest` into an `srt` config, with the same refusals as `runMounts`. Used with the server already running natively in `local` mode. The Health "Agent runner" check runs the two-client test.
2. **Native server.** Started by the helper at login; keychain key; plain paths; folder picker and roots without restarts; Docker-only checks become optional.
3. **Docker-optional features.** Feature checks and UI lines; the sandboxed browser.
4. **Packaging, installers and updates** per OS, with rollback.
5. **Default to native.** Docker becomes an add-on. SPEC.md and DECISIONS updated where they say "dockerized".
6. Later, separate brief: drive any agent CLI in a terminal session, beside ACP.

## Tests (only these; each a row in `docs/briefs/test-guarantees.md`)

- `runPolicy`: write only the run's own folders; read-only mounts stay read-only; every other org's roots, `~/.ssh`, `~/.majhi` and credential folders are denied; a refused mount throws as `runMounts` does today. Ported from `runner/docker.test.ts`.
- The two-client test on macOS, Linux and Windows CI runners: each reads and writes only its own folder at the same time; other domains and direct connections are blocked.
- The git guard: a run cannot move, delete or commit on the owner's branches (port of `runs/attribution.test.ts` to the native guard).
- Runs reach only `/mcp`, by token (port of `http/app.test.ts`).
- `buildEnv` never copies `process.env` (stays).
- Update and rollback of the native archive (port of `update_test.go`, `journal_test.go`).
- New: `checkReadMount` in `tasks/read-mounts.ts` has no direct test today. Add one, since the policy depends on it.

## Risks

- **`srt` is a beta and the Windows backends are alpha or experimental.** majhi pins the version and runs the two-client check in Health, so a broken update shows up before a task runs.
- **No memory or CPU limits.** A runaway build can slow the machine. majhi watches process memory and stops a run over its limit (it already watches container memory in `machine/memwatch.ts`).
- **The network fence is not proof against hostile code.** The `srt` README says so. The same is true of today's netguard to a lesser degree. Fine for coding agents; recorded in SPEC 6.
- **Windows shell for agents** (phase 0).
- **Cross-platform paths** (Windows drive letters and case) in every place that compares paths: `read-mounts.ts`, the git guard, roots.
