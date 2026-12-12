<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/majhi-mark-saffron.svg">
  <img src="docs/assets/majhi-mark-ink.svg" alt="majhi logo: a human and an agent in the same boat" width="96">
</picture>

# majhi <sub><sup>মাঝি</sup></sub>

### You steer. The agents row.

**A desk for running crews of AI coding agents, one crew per client, from a single screen.**<br>
Say what you want in one sentence. A lead plans it, builders write it, a reviewer checks it,<br>and you get one card to ship. Every client's code, keys and accounts stay in their own boat.

[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue.svg)](LICENSE)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Codex-8a63d2)
![Runs on](https://img.shields.io/badge/runs-on%20your%20machine-2a64d8)
![Status](https://img.shields.io/badge/status-early%20access-f08c00)

<img src="docs/assets/screenshots/onboarding.png" alt="majhi's first-run journey: a rickshaw-art river at night, the captain steering a boat while robot agents row, each setup step a painted signboard" width="100%">

</div>

---

On the rivers of Bengal, the *majhi* stands at the back of the boat with the long oar. He does not row. He reads the water, picks the line, and keeps everyone pointed at the ghat.

That is the job majhi gives you. AI agents can write real code now, but running them for real work is chaos: a subscription per client, a different git login for each, keys everywhere, and the quiet fear that one client's code ends up in another's repo. majhi turns that into a calm desk. You decide where the boat goes. The crew does the rowing.

## Meet the crew

| | Who | What they do |
|:-:|---|---|
| 🧑‍✈️ | **The captain** | Your second in command. Lives in **HQ**, your own level above every client, and reaches every workspace from there. Sets up clients, accounts, agents and repos when you describe them, makes tasks in the right workspace, and answers the crew's questions. It makes a task when you ask and starts it when you say so. With autonomous mode on, runs the whole desk while you sleep. |
| 👑 | **The lead** | Reads your one sentence, writes the plan, splits the work and hands each piece to the right agent. |
| 🛠️ | **Builders** | Write the code in their own worktree and container, test it, and commit. |
| 🔍 | **The reviewer** | Reads every change before it reaches you, and sends it back when it is not good enough. |

Every agent gets its own emoji, model and account. Mix Claude Code and Codex in one team.

## What it does

### ⛵ Hand it off in one sentence
"Fix the export timeout in the API, from develop." That is a whole task. The lead plans, the crew builds and reviews, and you get a report and a branch. Not everything needs code: open a plain chat, or an investigation that ends in a written answer. Big work splits into subtasks that wait for each other, across as many repos as it needs.

### 🌙 Let it sail through the night
Flip on **autonomous mode** and the captain works your backlog like you would. It picks tasks by priority and due date, forms teams, starts work and ships it. It stays inside a daily budget, each client's cap and the account limits you set, and you choose how big a task it may take and which clients it may touch. Every decision lands in a log with its reason. In the morning there is a summary waiting.

### 🧳 Every client in its own boat
Each client is a sealed **workspace**: its own AI accounts, agents, repos, git identity, tokens, costs and memory. Agents run in containers and see only their own task. They never get your SSH keys, majhi's own secrets, or another client's anything. Pushes and merges happen only through majhi, after your click, unless you allow them for that client.

### 🚢 Ship from one card
Merge, squash or rebase into any branch. Push, or open pull and merge requests on GitHub, GitLab and Bitbucket. Several repos ship together or not at all, and linked requests merge in the right order. A conflict is one click to fix. Infra repos can be marked protected so nothing lands there by accident.

### 👀 Watch the water
See the plan, every step and every file change as it happens. Stop a turn, queue a message for later, open a terminal, or jump into any file in VS Code or Cursor. Comment on lines of a diff and send it all back as one review. Agents build and run your app in their own containers, so every task gets a **live preview**.

### 🔔 It only calls you when it matters
One bell collects everything that needs you: approvals, questions, decisions, blocked tasks, accounts that need a sign-in. Everything else is handled. You set what needs your click on one page, by kind of work, with presets from careful to hands-off.

### 🧠 It remembers your codebase
Lasting facts from each task are kept per repo and brought back in the next one, so agents stop relearning the same quirks. A housekeeper keeps that memory tidy.

### ⏰ It runs on a schedule
"Weekdays at 9:00" or "when a task reaches review": schedules and triggers start tasks or wake agents without you. After every merge into main, majhi runs the full end-to-end suite in the background and opens one task when something breaks.

### 🛟 It does not sink
Laptop asleep, Wi-Fi gone, usage limit hit, a model refusing a request? Agents pause, resume on their own and pick up where they stopped. A teammate that finishes quietly wakes the lead, so tasks never sit silent. Unshipped commits are counted before anything can close, and updates roll back by themselves if they break.

### 🔑 Bring your own logins
majhi finds the GitHub, GitLab and Bitbucket logins and SSH keys already on your computer and uses the right one for each client. Clone repos from your accounts, or start a brand new project, straight from the setup journey.

## Smart where it counts, cheap everywhere else

An agent desk makes hundreds of small calls a day. Is this task big or small? Which model fits? Which team should take it? Did the reviewer approve? Is this text in a repo trying to give the agent orders? Paying a frontier model for each of those adds up fast.

majhi supports **[Laya](https://github.com/NandhaKishorM/laya)** for small decisions, but leaves it off by default. Native Laya is disabled because of excessive memory use. Docker inference is available with an explicit `LAYA=docker` opt-in. When Laya is unavailable, decisions use their configured fallback chain, which always ends with plain rules.

And you always know the bill: tokens, cost and every account's usage window, per client, project and agent. Long sessions compact before they fill up, so costs do not creep.

## A look inside

<img src="docs/assets/screenshots/board.png" alt="The majhi board with tasks from four clients and every agent's status" width="100%">

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/task-room.png" alt="A task room with the plan, the conversation and the branch" width="100%"></td>
    <td width="50%"><img src="docs/assets/screenshots/health.png" alt="Usage and limits for every AI account" width="100%"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>Every task is a room.</b> Plan, crew, progress and branch, live.</sub></td>
    <td align="center"><sub><b>Limits per account.</b> See them before an agent hits them.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/orgs.png" alt="Clients as separate workspaces with their own accounts and settings" width="100%"></td>
    <td width="50%"><img src="docs/assets/screenshots/new-task.png" alt="Starting a new task" width="100%"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>One workspace per client.</b> Accounts, agents, repos and rules.</sub></td>
    <td align="center"><sub><b>One box to start work.</b> Pick the project and the crew.</sub></td>
  </tr>
</table>

## Get on board

majhi runs on macOS, Linux and Windows. On Windows it is a desktop app with its own installer (see [Windows](#windows)): no WSL and no Docker. On macOS and Linux, with Docker running (see below for your OS), one line installs it:

```sh
curl -fsSL https://raw.githubusercontent.com/ashik112/majhi-releases/main/install.sh | sh
```

It checks the computer first and stops with the step to take when something is missing. It downloads a runtime package into `~/.majhi/app`, verifies its SHA-256 checksum, and pulls that release's images (amd64 and arm64). It builds only the local user layer, starts majhi on http://127.0.0.1:7070 and opens it. After that, updates are one click in majhi, and running the line again is safe: it updates to the latest release too. `MAJHI_VERSION=v1.2.3` before `sh` installs that release instead. The package contains setup scripts, Compose configuration and version metadata. It contains no app source checkout or Git history. If `~/.majhi/app` already holds a source checkout, the installer leaves it intact and installs into `~/.majhi/app-runtime`, carrying over its `.env` settings.

**From source**, for working on majhi: `git clone https://github.com/ashik112/majhi.git && cd majhi && make up` builds every image from the checkout. It runs the same steps as the installer (`scripts/up.sh`), and updates rebuild what is on disk. Every merge to main with a `feat`, `fix` or `perf` commit becomes a release on its own (`.github/workflows/release.yml`). The source workflow pushes only the runtime package, checksum, metadata and distribution files to the public `majhi-releases` repository using its own deploy key. The public workflow publishes assets before marking the release latest. Source version tags stay in the source repository. `MAJHI_DOWNLOAD_URL` and `MAJHI_LATEST_URL` let the installer use a separate release host.

### macOS

You need:

- OrbStack or Docker Desktop
- git and make, for the from-source path

Then run the install line above.

At login, the host helper (the LaunchAgent `dev.majhi.host`) opens OrbStack or Docker Desktop when it is not running, then starts majhi. The helper does not start native Laya, including models installed by an earlier version.

### Linux

You need:

- [Docker Engine](https://docs.docker.com/engine/install/) running as root, with the Compose plugin. Docker Desktop for Linux and rootless Docker are not supported yet.
- Your user in the `docker` group: `sudo usermod -aG docker $USER`, then log out and back in
- git and make, for the from-source path
- systemd, which most distros run
- `secret-tool` (`libsecret-tools` on Debian and Ubuntu, `libsecret` on Fedora and Arch) and a keyring such as GNOME Keyring, which keeps a copy of majhi's secrets key. Without one, export the key on majhi's Health page and keep the file safe.
- `notify-send` (`libnotify-bin` on Debian and Ubuntu) for notifications

Then run the install line above.

At login, systemd starts two user units: the host helper (`majhi-host.service`), which starts majhi, and majhi's SSH agent (`majhi-ssh-agent.service`), used when your session has none. Docker Engine starts at boot once you run `sudo systemctl enable --now docker`.

With an NVIDIA GPU and the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), `make up LAYA=docker` gives Laya the GPU. Its image is then a few GB bigger. `LAYA_GPU=off` (`curl ... | LAYA=docker LAYA_GPU=off sh`, or `make up LAYA=docker LAYA_GPU=off`) keeps it on the CPU, and `.env.example` says what an older GPU needs.

### Windows

Download `majhi-setup-<version>-x64.exe` from the [Windows releases](https://github.com/ashik112/majhi-releases/releases) and run it. It installs for your user only, so it needs no admin rights. majhi runs natively: no WSL, no Docker.

You need:

- [Git for Windows](https://git-scm.com/download/win)
- [Claude Code](https://docs.claude.com/en/docs/claude-code/setup) or [Codex](https://developers.openai.com/codex/cli), installed the official way. majhi links to both pages from the setup journey and does not bundle them.
- Optionally the GitHub (`gh`), GitLab (`glab`) or Bitbucket CLI. majhi keeps its own sign-in per workspace through them, apart from your terminal's.

Agents run as your user, in their own task folders. Git over SSH uses Windows OpenSSH and your key files. majhi keeps a copy of its secrets key in Windows Credential Manager. Export the key on majhi's Health page as well, and keep the file off this computer. Uninstall from Windows Settings removes majhi's own entries and leaves your data in `%USERPROFILE%\.majhi`.

The river journey walks you through your project folder, your first AI account, your clients, their git logins, your repos and the captain. After that, updates are one click.

## How it works

```mermaid
flowchart LR
  you((You)) --> captain[🧑‍✈️ Captain]
  captain --> acme & globex
  subgraph acme [Workspace: Acme]
    a1[Lead] --> a2[Builders] --> a3[Reviewer]
  end
  subgraph globex [Workspace: Globex]
    g1[Lead] --> g2[Builder]
  end
  a3 -->|Ship| arepo[(Acme repos)]
  g2 -->|Ship| grepo[(Globex repos)]
```

Everything runs on your machine. Each workspace is sealed off: its agents run in their own containers with only their own task, account and credentials. Agents are Claude Code and Codex, signed in with the accounts you connect.

<details>
<summary><b>For developers</b></summary>

majhi is TypeScript end to end: a Hono server, SQLite and a React app in one Docker compose file, plus a small helper on your computer for logins, folders and updates. Agents speak the [Agent Client Protocol](https://agentclientprotocol.com).

```sh
pnpm install
pnpm dev          # server and web app
pnpm e2e:smoke    # quick end-to-end check
make ci           # everything CI runs
```

- [`SPEC.md`](SPEC.md): design and plan
- [`DESIGN.md`](DESIGN.md): visual system
- [`docs/PROGRESS.md`](docs/PROGRESS.md) and [`docs/DECISIONS.md`](docs/DECISIONS.md): what is built and why
- [`AGENTS.md`](AGENTS.md): how agents work on this repo

Much of majhi was planned, built, reviewed and merged by agent crews running inside majhi.

</details>

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Commercial licenses: [@ashik112](https://github.com/ashik112).
