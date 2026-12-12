# majhi

Run Claude Code and Codex agents for several clients from one desktop app, with each client's code, accounts and git logins kept apart.

## Windows

1. Install [Git for Windows](https://git-scm.com/download/win).
2. Install [Claude Code](https://docs.claude.com/en/docs/claude-code/setup), [Codex](https://developers.openai.com/codex/cli), or both.
3. Download `majhi-setup-<version>-x64.exe` from the [latest release](https://github.com/ashik112/majhi-releases/releases/latest) and run it.

No admin rights, WSL or Docker needed.

## macOS and Linux

New releases are Windows only for now. The line below installs the last macOS and Linux release (v0.73.1).

Install Docker, then run:

```sh
curl -fsSL https://raw.githubusercontent.com/ashik112/majhi-releases/main/install.sh | MAJHI_VERSION=v0.73.1 sh
```

It installs majhi into `~/.majhi/app` and opens it. Updates are one click inside majhi.

## Release files

- `majhi-setup-<version>-x64.exe` and its `.sha256`: the Windows app.
- `majhi-runtime.tar.gz`, its `.sha256` and `release.json`: what `install.sh` downloads on macOS and Linux.

Commercial use needs a separate license. See [LICENSE](LICENSE).
