import { describe, expect, it } from "vitest";
import { riskScopeOfTask, shellRisk } from "./shell-risk.ts";

/**
 * Security: the tasks folder is named `.majhi` like majhi's own home, but it holds work, not logins. Reading
 * another task's folder never asks; majhi's home and real login files still count as secrets.
 */
const scope = riskScopeOfTask({ folder: "/Users/owner/Work/.majhi/LOCAL-20", repos: [] });

describe("a shell command that names a path", () => {
  it.each([
    "cd /Users/owner/Work/.majhi/acme-api/fix-login/acme-api && git log --oneline -5 && git status --short | head",
    "cat /Users/owner/Work/.majhi/acme-api/fix-login/REPORT.md",
    "ls /Users/owner/Work/.majhi",
  ])("inside the tasks folder is a plain read: %s", (line) => {
    expect(shellRisk(line, scope)).toBe("sandbox");
  });

  it.each([
    "cat /Users/owner/.majhi/secrets.json",
    "ls /Users/owner/.majhi",
    "cat /Users/owner/Work/.majhi/acme-api/fix-login/.ssh/id_ed25519",
    "cat /Users/owner/.ssh/id_rsa",
  ])("naming a login or majhi's home is a secret: %s", (line) => {
    expect(shellRisk(line, scope)).toBe("secret");
  });

  // A second Codex runs without majhi's hook: none of its calls would ask.
  it.each([
    '"$MAJHI_CODEX_NODE" "$MAJHI_CODEX_JS" exec --dangerously-bypass-approvals-and-sandbox ls',
    "node /opt/majhi/node_modules/@openai/codex/bin/codex.js exec ls",
    "npx codex exec ls",
    "codex exec ls",
  ])("starting another Codex asks: %s", (line) => {
    expect(shellRisk(line, scope)).toBe("secret");
  });
});

/**
 * On Windows the tasks folder is written with backslashes, and a PowerShell line names it through a `$name=`
 * variable. A bench run in the task's own folder is work, not a secret: it asked on every run, with no Always.
 */
describe("a Windows path in the tasks folder", () => {
  const bench =
    '$w="D:\\Work\\.majhi\\acme\\speed-up"; docker run --rm -v "${w}\\acme:/work:ro" -v "${w}\\bench:/bench" acme-app:test -c \'cd /work && python bench.py\'; ls "$w\\bench" | Select-Object Name,Length';
  it.each(["D:\\Work\\.majhi\\acme\\speed-up", "D:/Work/.majhi/acme/speed-up"])(
    "is a plain run when the task folder is %s",
    (folder) => {
      const win = riskScopeOfTask({ folder, repos: [] });
      expect(shellRisk(bench, win)).toBe("sandbox");
      expect(shellRisk('Get-Content "D:\\Work\\.majhi\\acme\\other-task\\REPORT.md"', win)).toBe("sandbox");
      expect(shellRisk('$k="C:\\Users\\owner\\.ssh\\id_ed25519"; cat $k', win)).toBe("secret");
      expect(shellRisk('Get-Content "C:\\Users\\owner\\.majhi\\secrets.json"', win)).toBe("secret");
    },
  );
});

/**
 * The captain reads another task's folder from its own chat folder, in PowerShell. A read never asks the owner:
 * on Windows this asked for a plain listing and `git log` of a task.
 */
describe("the captain reading a task from its chat on Windows", () => {
  const chat = riskScopeOfTask({ folder: "D:\\Work\\.majhi\\HQ-1", repos: [] });
  it.each([
    'Get-ChildItem "D:\\Work\\.majhi\\acme\\speed-up" -Force | Select Name,LastWriteTime,Length; cd "D:\\Work\\.majhi\\acme\\speed-up\\acme"; git log --oneline -8; git status --short | Select -First 30',
    'Get-Content "D:\\Work\\.majhi\\acme\\speed-up\\REPORT.md" -Tail 40',
    "Get-ChildItem D:/Work/.majhi/acme/speed-up/bench | Select-Object Name,Length",
    'git -C "D:\\Work\\.majhi\\acme\\speed-up\\acme" diff --stat main...HEAD',
    "docker ps -a --filter name=acme-bench --format '{{.Names}} {{.Status}}'",
    'Get-Process | Where-Object { $_.Name -like "node*" } | Select-Object Id,CPU',
    'Get-ChildItem . | ForEach-Object { "$($_.Name)`t$($_.Length)" }',
    "Get-ChildItem `\n  -Force D:\\Work\\.majhi\\acme",
  ])("is a plain read: %s", (line) => {
    expect(shellRisk(line, chat)).toBe("sandbox");
  });

  // A PowerShell backtick is no command, but what the line runs is still read.
  it.each([
    'Write-Output "done`n"; git push origin main',
    'Remove-Item `\n  -Recurse "C:\\Users\\owner\\.ssh"',
    "cat `echo ~/.ssh/id_rsa`",
  ])("still judges what it runs: %s", (line) => {
    expect(shellRisk(line, chat)).not.toBe("sandbox");
  });
});

/**
 * Reading the workspace's own code never asks: a clone or a fetch into a temp folder, a log or a diff, a GET through
 * the host's API, and the listing verbs. A write to the host, a push outside the task's branch and a delete still
 * land in their own kind. The first line is the one the captain ran in a live lane, which waited 11 hours on a card.
 */
const taskScope = riskScopeOfTask({
  folder: "/Users/owner/Work/.majhi/LOCAL-21",
  repos: [{ branch: "acme/fix-login", base: "main", writes: true }],
});

describe("a command that reads the workspace's own code", () => {
  it.each([
    "D=/tmp/tmp.X; cd $D && glab repo clone acme/api gl -- --bare -q 2>&1 | tail -3; cd gl && git remote -v | head -1 && git fetch -q https://github.com/globex/api.git main:refs/gh/main 2>&1|tail -2; git log --oneline -1 main; git diff --stat 99a0b319 96490c1eb | tail -2",
    "glab repo clone acme/api /tmp/gl -- --bare -q",
    "gh repo clone globex/api /tmp/api",
    "cd $(mktemp -d) && git clone https://example.com/acme/api.git && git log --oneline -3",
    "git fetch -q https://example.com/acme/api.git main:refs/remotes/acme/main",
    "git ls-remote https://example.com/acme/api.git",
    "git show 99a0b319 --stat",
    "glab api projects/acme%2Fapi/merge_requests",
    "glab api -X GET projects/acme%2Fapi/pipelines",
    "gh api --method GET repos/globex/api/pulls",
    "gh api repos/globex/api/issues --jq '.[].title'",
    "gh project list",
    "glab snippet list",
    "gh release view v1.2.0",
    "glab auth status",
  ])("never asks: %s", (line) => {
    expect(shellRisk(line, taskScope)).toBe("sandbox");
  });

  it.each([
    ["gh api -X POST repos/globex/api/issues -f title=Bug", "client-server-write"],
    ["gh api repos/globex/api/issues -f title=Bug", "client-server-write"],
    ["glab api --method PUT projects/acme%2Fapi/merge_requests/3/merge", "client-server-write"],
    ["gh api -X DELETE repos/globex/api/git/refs/heads/old", "client-server-write"],
    ["gh repo create globex/new --private", "client-server-write"],
    ["gh auth status --show-token", "secret"],
    ["gh secret list", "secret"],
    ["gh pr merge 5", "merge-main"],
    ["glab mr merge 5", "merge-main"],
    ["git push origin main", "merge-main"],
    ["git push origin acme/fix-login", "push-branch"],
    ["glab repo delete acme/api", "delete-outside"],
    ["npm publish", "client-server-write"],
    ["glab repo clone acme/api /Users/owner/.ssh/keys", "secret"],
  ] as const)("keeps its kind: %s", (line, kind) => {
    expect(shellRisk(line, taskScope)).toBe(kind);
  });
});

/** A report written through a PowerShell literal here-string is text: its quotes and backticks are no shell's. */
describe("PowerShell text blocks", () => {
  const scope = riskScopeOfTask({ folder: "D:\\Work\\.majhi\\acme\\speed-up", repos: [] });
  it.each([
    "Add-Content -Encoding utf8 ..\\REPORT.md @'\n\n## After fixes, 13 Dec\n\n- **`scene.ts`:** the engine's pick cache; it doesn't wait.\n- **Cost:** 190–254 ms.\n'@",
    "$b=\"D:\\Work\\.majhi\\acme\\speed-up\\bench\"; @'\nconst h = JSON.parse(s); delete h.preview_id; console.log(`${h.n}`);\n'@ | Set-Content \"$b\\wp.mjs\"; node \"$b\\wp.mjs\"",
  ])("is sandbox: %s", (line) => {
    expect(shellRisk(line, scope)).toBe("sandbox");
  });

  it("judges a text block fed to a shell as the command it is", () => {
    expect(shellRisk("@'\ngit push origin main\n'@ | iex", scope)).not.toBe("sandbox");
  });
});
