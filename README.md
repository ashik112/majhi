<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/majhi-mark-saffron.svg">
  <img src="docs/assets/majhi-mark-ink.svg" alt="majhi logo" width="80">
</picture>

# majhi

Run Claude Code and Codex agents for several clients from one desktop app,<br>with each client's code, accounts and git logins kept apart.

[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue.svg)](LICENSE)
![Status](https://img.shields.io/badge/status-early%20access-f08c00)

</div>

## What it does

- **Workspaces.** One per client. Each has its own AI accounts, agents, repos, git identity and sign-ins. An agent in one workspace never sees another's.
- **Tasks.** Describe the work in a sentence. A lead plans it, builders write it in their own branch, a reviewer checks it. You get one card to merge, push or open a pull request.
- **The captain.** Your own agent, in **HQ**, above all workspaces. Ask it anything, or ask it to make a task in the right workspace. It starts work when you say so.
- **Shipping.** GitHub, GitLab and Bitbucket. Nothing is pushed or merged without your click, unless you allow it for that workspace.
- **Usage.** Tokens, cost and each account's limits, per workspace.

## Install

### Windows

1. Install [Git for Windows](https://git-scm.com/download/win).
2. Install [Claude Code](https://docs.claude.com/en/docs/claude-code/setup), [Codex](https://developers.openai.com/codex/cli), or both.
3. Download `majhi-setup-<version>-x64.exe` from the [latest release](https://github.com/ashik112/majhi-releases/releases/latest) and run it.

No admin rights, WSL or Docker needed. Sign-ins to GitHub and GitLab use `gh` and `glab` if you have them; Bitbucket signs in through Git Credential Manager, which comes with Git for Windows. majhi keeps these sign-ins separate from your terminal's.

### macOS and Linux

New releases are Windows only for now. The line below installs the last macOS and Linux release (v0.73.1).

Install Docker (OrbStack or Docker Desktop on macOS, Docker Engine on Linux), then run:

```sh
curl -fsSL https://raw.githubusercontent.com/ashik112/majhi-releases/main/install.sh | MAJHI_VERSION=v0.73.1 sh
```

It checks what is missing, installs majhi into `~/.majhi/app` and opens http://127.0.0.1:7070. Linux also needs systemd and your user in the `docker` group.

### After installing

The setup walks you through your projects folder, an AI account, your workspaces and their git sign-ins. Updates are one click inside majhi.

Export the secrets key from the Health page and keep the file somewhere other than this computer.

## Development

```sh
pnpm install
pnpm dev        # server and web app
make ci         # what CI runs
```

[SPEC.md](SPEC.md) is the design, [DESIGN.md](DESIGN.md) the visual system, and [docs/PROGRESS.md](docs/PROGRESS.md) and [docs/DECISIONS.md](docs/DECISIONS.md) what is built and why.

Releases: push to the `release` branch (`git push origin main:release`). A push with a `feat`, `fix` or `perf` commit since the last release builds the Docker images and the Windows installer and publishes them to [majhi-releases](https://github.com/ashik112/majhi-releases/releases).

## License

[PolyForm Noncommercial 1.0.0](LICENSE). For a commercial license, contact [@ashik112](https://github.com/ashik112).
