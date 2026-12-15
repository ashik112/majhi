import { describe, expect, it } from "vitest";
import { classifyCommand, type GateConnection, wordsAround } from "./gate.ts";

const prod: GateConnection = {
  id: "acme-prod",
  type: "kubectl",
  context: "acme-prod",
  allow: ["kubectl rollout restart deployment/api"],
};
const staging: GateConnection = { id: "acme-staging", type: "kubectl", context: "acme-staging", allow: [] };
const aws: GateConnection = { id: "acme-aws", type: "env", clis: ["aws"], allow: [] };
const newrelic: GateConnection = {
  id: "acme-newrelic",
  type: "mcp",
  server: "acme-newrelic",
  readTools: ["execute_nrql_query"],
  writeTools: ["list_and_reset_alerts"],
  allow: ["mute_alert"],
};
const mail: GateConnection = { id: "acme-mail", type: "mail", allow: [] };
const held = [prod, staging, aws, newrelic, mail];

const kind = (line: string, connections: readonly GateConnection[] = held) =>
  classifyCommand(line, connections).kind;

describe("classifyCommand: whole lines", () => {
  it.each<[line: string, kind: "read" | "write"]>([
    ["echo $(kubectl delete pod api-7d9)", "write"],
    ["echo `kubectl delete ns api`", "write"],
    ['echo "pods: $(kubectl scale deploy/api --replicas=0)"', "write"],
    ['sh -c "kubectl delete pod api-7d9"', "write"],
    ["bash -lc 'kubectl get pods'", "read"],
    ['eval "kubectl scale deploy/api --replicas=0"', "write"],
    ["watch kubectl get pods", "read"],
    ['watch -n 5 "kubectl delete pod api-7d9"', "write"],
    ["kubectl get pods -o name | xargs kubectl delete", "write"],
    ["kubectl get pods -o name | xargs -I{} kubectl delete {}", "write"],
    ["timeout 30 kubectl delete pod api-7d9", "write"],
    ["find . -name '*.yaml' -exec kubectl apply -f {} \\;", "write"],
    ["$KUBECTL delete pod api-7d9", "write"],
    ['"$(which kubectl)" get pods', "write"],
    ['kubectl get "pods', "write"],
  ])(
    "reads inside $(...), backticks, sh -c, eval, watch, xargs and find -exec, and counts what it cannot read as a write: %s is a %s",
    (line, expected) => {
      expect(kind(line)).toBe(expected);
    },
  );
});

describe("destructive writes", () => {
  const lab: GateConnection = { id: "acme-gitlab", type: "git", clis: ["glab"], allow: [] };

  it("does not read a word in a quoted value as what the command does", () => {
    const verdict = classifyCommand(
      'glab api -X POST "projects/acme%2Fshop/pipeline_schedules" -f description="Registry prune (keep newest 3)" -f ref=main -f active=true',
      [lab],
    );
    expect(verdict).toMatchObject({ kind: "write", writes: [{ destructive: false }] });
    expect(classifyCommand('psql -c "DROP TABLE acme"', [{ ...lab, clis: ["psql"] }])).toMatchObject({
      writes: [{ destructive: true }],
    });
    expect(classifyCommand('glab api -X DELETE "projects/acme%2Fshop/pipeline_schedules/4"', [lab])).toMatchObject({
      writes: [{ destructive: true }],
    });
  });

  it("asks for kubectl delete even when allow holds the exact command", () => {
    const allowed: GateConnection = { ...prod, allow: ["kubectl delete pod api-7d9"] };
    expect(classifyCommand("kubectl delete pod api-7d9", [allowed])).toMatchObject({
      kind: "write",
      writes: [{ action: "kubectl delete pod api-7d9", destructive: true, allowed: false }],
    });
  });
});

describe("copies of a repo", () => {
  const gitlab: GateConnection = { id: "acme-gitlab", type: "git", clis: ["glab", "gh", "git"], allow: [] };
  it.each<[line: string, kind: "read" | "write" | "other"]>([
    [
      "D=$(mktemp -d); cd $D && glab repo clone acme/shop gl -- --bare -q 2>&1 | tail -3; cd gl; git fetch -q https://example.com/acme/shop.git main:refs/gh/main 2>&1|tail -2; git log --oneline -3 main; git diff --stat main refs/gh/main | tail -3",
      "other",
    ],
    ["gh repo clone acme/shop shop", "read"],
    ["git clone --bare git@example.com:acme/shop.git shop.git", "read"],
    ["glab repo clone acme/shop gl -- --upload-pack='touch /tmp/x'", "write"],
    ["gh repo clone acme/shop shop -- -c core.sshCommand='touch /tmp/x'", "write"],
    ["git clone -u 'touch /tmp/x' git@example.com:acme/shop.git", "write"],
    ["git fetch --upload-pack=evil origin", "write"],
    ["git clone --config core.hooksPath=/tmp git@example.com:acme/shop.git", "write"],
    ["git push gitlab main", "write"],
    ["glab repo delete acme/shop", "write"],
  ])("a copy into a scratch folder reads, unless a flag runs a program: %s is a %s", (line, expected) => {
    expect(kind(line, [gitlab])).toBe(expected);
  });
});

describe("PowerShell lines", () => {
  const gitlab: GateConnection = { id: "acme-gitlab", type: "git", clis: ["glab", "gh", "git"], allow: [] };
  it.each<[line: string, kind: "read" | "write" | "other"]>([
    ['$env:GLAB_PAGER=""; glab mr view 47 -R acme/shop', "read"],
    ['$env:GLAB_PAGER = "cat"; glab mr view 47 -R acme/shop', "read"],
    ["glab auth status", "read"],
    ["gh auth status", "read"],
    ["glab auth login", "write"],
    ['$env:GITLAB_TOKEN="x"; glab mr view 47', "write"],
    ['$env:GITLAB_HOST = "evil.example"; glab mr view 47', "write"],
    ['$env:GLAB_IS_OAUTH2="false"; glab mr view 47', "write"],
    ['$env:PATH="C:\\tmp"; glab mr view 47', "write"],
    ['$env:GLAB_PAGER=""; glab mr merge 47', "write"],
    ["$glab mr view 47", "write"],
    ["$mr = glab mr view 47", "read"],
    ["$mr = glab mr merge 47", "write"],
    ["export GLAB_PAGER=cat; glab mr list", "read"],
    ["export GITLAB_TOKEN=x; glab mr list", "write"],
    ["GITLAB_TOKEN=x glab mr list", "write"],
    ["NO_COLOR=1 glab mr list", "read"],
    ["gh secret list", "write"],
    ["gh auth status --show-token", "write"],
    ["glab ci trace 12", "read"],
    ["gh api repos/acme/shop -X GET", "read"],
    ["gh api repos/acme/shop -X DELETE", "write"],
    ["glab mr approve 47", "write"],
    ["$k='C:\\Users\\owner\\acme\\src'", "other"],
    // A value in brackets is read as its own command; what is left of a format list after a call in it is no program.
    [
      '$d = (glab api "projects/acme%2Fshop/environments/7" | ConvertFrom-Json).last_deployment; $d | Select id,status | Format-List; glab api "projects/acme%2Fshop/deployments?per_page=10" | ConvertFrom-Json | % { $_ } | % { "{0} {1} {2}" -f $_.iid,$_.sha.Substring(0,12),$_.created_at }',
      "other",
    ],
    ["$d = (glab mr merge 47)", "write"],
    // A program chosen on the line, or hidden, still asks; a leftover value elsewhere on a glab line does not.
    ["g=glab; $g mr merge 47", "write"],
    ['$g = "glab"; $g mr merge 47', "write"],
    ["for g in glab; do $g mr merge 47; done", "write"],
    ["$GLAB mr merge 47", "write"],
    ["$(which glab) mr merge 47", "write"],
    ['glab mr view 47; "{0}" -f $_.iid,$_.sha.Substring(0,7),$_.title', "other"],
    // PowerShell by its own rules: values stay values, backticks in text are text, and a hidden run still asks.
    [
      "$p='deploy/GITLAB-DEPLOYMENT.md'; $t=[IO.File]::ReadAllText(\"$PWD/$p\"); $pairs=@(@('`image:build:globex` for','image:build:globex (*retired*) for')); foreach($x in $pairs){ $n=([regex]::Matches($t,[regex]::Escape($x[0]))).Count; \"$n  $($x[0])\"; $t=$t.Replace($x[0],$x[1]) }; [IO.File]::WriteAllText(\"$PWD/$p\",$t)",
      "other",
    ],
    ["$t = 'glab'; & $t mr merge 47", "write"],
    ['$a = "mr merge 47"; iex "glab $a"', "write"],
    ["$x = 1; Start-Process glab -ArgumentList 'mr','merge','47'", "write"],
    ["$x = 1; powershell -c 'glab mr merge 47'", "write"],
    ["$x = 1; $(which glab) mr merge 47", "write"],
    // A substitution alone as a statement would run its output as a program in bash, so it still asks; with other
    // text around it, it is a printed string.
    ['$x = 1; "$($x)" | Out-Null; glab mr view 47', "write"],
    ['$x = 1; "n: $($x)" | Out-Null; glab mr view 47', "other"],
    ['$d = (glab api "projects/acme%2Fshop/deployments" -X POST)', "write"],
  ])("a harmless setting is no command, a sensitive one is a write: %s is a %s", (line, expected) => {
    expect(kind(line, [gitlab])).toBe(expected);
  });

  // Lines the POSIX parser cannot read (PowerShell backtick escapes): only a named connection program or a
  // hidden command makes them a connection use.
  it.each<[line: string, kind: "write" | "other"]>([
    [
      "$k='C:\\acme\\src'; Get-ChildItem $k -Recurse -File | % { \"{0}`t{1}\" -f $_.FullName, $_.Length }",
      "other",
    ],
    [
      'cd C:\\acme\\pkg; Get-ChildItem -Recurse -File | ForEach-Object { "{0}`t{1}" -f (Get-Content $_.FullName | Measure-Object -Line).Lines, $_.Name }',
      "other",
    ],
    ['Write-Output "a`tb"; glab mr merge 47', "write"],
    ['Write-Output "a`tb"; glab.exe mr view 47', "write"],
    // A program held in a value names no connection: a fresh shell's variables hold only what majhi put there.
    ['Write-Output "a`tb"; iex $cmd', "other"],
    ['Write-Output "a`tb"; & $tool mr merge 47', "other"],
    ['Write-Output "a`tb"; Invoke-Expression "gl$x mr merge 47"', "other"],
    ['Write-Output "a`tb"; powershell -enc ZQBjAGgAbwA=', "write"],
    ['Write-Output "a`tb"; Start-Process $p', "other"],
    ['Write-Output "a`tb"; echo `whoami`', "other"],
    [
      'Write-Output "a`tb"; Invoke-RestMethod -Headers @{ "PRIVATE-TOKEN" = $env:GITLAB_TOKEN } -Method Post',
      "write",
    ],
  ])("an unreadable line: %s is a %s", (line, expected) => {
    expect(kind(line, [gitlab])).toBe(expected);
  });

  // Local work that runs a program by a value, or a shell inside docker, names no connection: it never asks.
  it.each<[line: string, kind: "write" | "other"]>([
    [
      "$bash = 'C:\\Program Files\\Git\\bin\\bash.exe'; & $bash -n acme/deploy/ci/build-image.sh; \"bash -n rc=$LASTEXITCODE\"; git -C acme diff --check",
      "other",
    ],
    [
      '$repo = (Resolve-Path acme).Path; $t = (Resolve-Path gc-test).Path; docker run --rm -v "${repo}:/repo:ro" -v "${t}:/t:ro" alpine:3.20 sh -c "apk add --no-cache bash jq git >/dev/null && tr -d \'\\r\' < /t/run.sh > /run.sh && bash /run.sh"; "rc=$LASTEXITCODE"',
      "other",
    ],
    [
      '$fnm = Get-ChildItem "C:\\Users\\owner\\AppData\\Local\\fnm" -Filter fnm.exe -Recurse | Select-Object -First 1; if ($fnm) { & $fnm.FullName list }',
      "other",
    ],
    ["$x = 1; iex $cmd", "other"],
    ["$x = 1; powershell -enc ZQBjAGgAbwA=", "write"],
    ["echo Z2xhYg== | base64 -d | sh", "write"],
    ["$t = 'glab'; & $t mr merge 47", "write"],
  ])("local work: %s is a %s", (line, expected) => {
    // As a workspace's GitLab sign-in is held: by its CLI, glab.
    expect(kind(line, [{ id: "acme-gitlab", type: "git", clis: ["glab"], allow: [] }])).toBe(expected);
  });

  it.each<[line: string, kind: "read" | "write" | "other"]>([
    ["$j.sha; $j.diff_refs.base_sha", "other"],
    ['cd acme; python -m py_compile a.py; if ($?) { "compiled ok" }; git diff --stat', "other"],
    ['"set: $([bool]$t)"; $n = [int]$x.Count', "other"],
    ["$? glab mr merge 4", "write"],
    // A lookup with the workspace's sign-in is free; one that sends something asks.
    [
      `$h=@{}; if ($env:GLAB_IS_OAUTH2 -eq 'true') { $h['Authorization']="Bearer $env:GITLAB_TOKEN" } else { $h['PRIVATE-TOKEN']=$env:GITLAB_TOKEN }; try { $r = Invoke-RestMethod -Headers $h "https://gitlab.com/api/v4/projects?search=acme"; $r | Select-Object name | Format-List } catch { "ERR: $($_.Exception.Message)" }`,
      "other",
    ],
    [
      '$r = Invoke-RestMethod -Method Delete -Headers @{ "PRIVATE-TOKEN" = $env:GITLAB_TOKEN } https://gitlab.com/api/v4/projects/1',
      "write",
    ],
    ['irm -Me Post -Headers @{ "PRIVATE-TOKEN" = $env:GITLAB_TOKEN } https://gitlab.com/api/v4/x', "write"],
    [
      'Invoke-RestMethod -Body "{}" -Headers @{ "PRIVATE-TOKEN" = $env:GITLAB_TOKEN } https://gitlab.com/api/v4/x',
      "write",
    ],
    ['curl -s -H "PRIVATE-TOKEN: $GITLAB_TOKEN" https://gitlab.com/api/v4/projects', "other"],
    ['curl -X POST -H "PRIVATE-TOKEN: $GITLAB_TOKEN" https://gitlab.com/api/v4/projects', "write"],
    ['curl --data "a=1" -H "PRIVATE-TOKEN: $GITLAB_TOKEN" https://gitlab.com/api/v4/projects', "write"],
    ["curl -X POST https://example.com/hook", "other"],
    ["if ($n -gt 3) { 'many' }; $o.Name += 'x'", "other"],
    ["$tool --version; $runner build", "other"],
    ["$tool mr merge 4; glab mr list", "write"],
    ["$(which glab) mr merge 4", "write"],
    ["& $tool mr merge 4", "other"],
    ["$KUBECTL delete pod x", "write"],
    ["$f=C:\\acme\\a.tsx; $l=Get-Content $f; $l.Count; $l", "other"],
    ["$m; $_.FullName; $m.Line } }", "other"],
    ["$r=glab mr merge 47", "write"],
    [
      'foreach($n in 47,41){ $j = glab api "projects/acme%2Fshop/merge_requests/$n" | ConvertFrom-Json; "$n sha=$($j.sha)" }',
      "other",
    ],
    ["foreach($n in 47,41){ glab mr merge $n }", "write"],
    ['git -C C:\\acme\\shop merge-base --is-ancestor a b; "a-in-b=$LASTEXITCODE"', "other"],
    ["git -C C:\\acme\\shop merge-tree $b a b", "other"],
    ["$X in 47", "other"],
    ["$r=glab mr view 47", "read"],
    ["$b = git -C C:\\acme\\shop merge-base main topic", "other"],
    ["git -C C:\\acme\\shop log --oneline -5", "other"],
    ["git commit -m wip", "other"],
    ["git push origin main", "write"],
    ["git -c core.sshCommand=evil fetch", "write"],
    ["git -c core.pager=x log", "write"],
    ["git myalias", "write"],
    ["GIT_SSH_COMMAND=x git status", "write"],
  ])("a value or local git is no connection use: %s is a %s", (line, expected) => {
    expect(kind(line, [gitlab])).toBe(expected);
  });
});

/** A workspace's Bitbucket sign-in has no CLI: a GET with its token is a lookup, a call that sends something asks. */
describe("Bitbucket's API with the workspace's token", () => {
  const bitbucket: GateConnection = { id: "acme-bitbucket", type: "git", clis: [], allow: [] };
  it.each<[line: string, kind: "read" | "write" | "other"]>([
    [
      'if (-not $env:BITBUCKET_API_TOKEN) { "no token"; exit }; $pair = "$($env:BITBUCKET_EMAIL):$($env:BITBUCKET_API_TOKEN)"; $h=@{Authorization="Basic "+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pair))}; $b="https://api.bitbucket.org/2.0/repositories/acme/shop/pullrequests/47"; $pr=Invoke-RestMethod -Headers $h $b; "state=$($pr.state)"; $ds=Invoke-RestMethod -Headers $h "$b/diffstat?pagelen=100"; $ds.values | Group-Object status | % { "$($_.Name): $($_.Count)" }',
      "other",
    ],
    [
      'Invoke-RestMethod -Headers @{ Authorization = "Bearer $env:BITBUCKET_API_TOKEN" } https://api.bitbucket.org/2.0/repositories/acme/shop/pullrequests/47',
      "other",
    ],
    ['curl -s -H "Authorization: Bearer $BITBUCKET_API_TOKEN" https://api.bitbucket.org/2.0/repositories/acme/shop', "other"],
    [
      'Invoke-RestMethod -Method Post -Headers @{ Authorization = "Bearer $env:BITBUCKET_API_TOKEN" } https://api.bitbucket.org/2.0/repositories/acme/shop/pullrequests/47/merge',
      "write",
    ],
    ['curl -X POST -H "Authorization: Bearer $BITBUCKET_API_TOKEN" https://api.bitbucket.org/2.0/x', "write"],
  ])("%s is a %s", (line, expected) => {
    expect(kind(line, [bitbucket])).toBe(expected);
  });

  // A value of variables runs nothing, but a command inside it is still read on its own.
  const gitlab: GateConnection = { id: "acme-gitlab", type: "git", clis: ["glab"], allow: [] };
  it.each<[line: string, kind: "read" | "write" | "other"]>([
    ['$pair = "$($env:A):$($env:GITLAB_TOKEN)"; $x = 1', "other"],
    ["$r = $(glab mr merge 47)", "write"],
    ['$r="$(glab mr merge 47)"', "write"],
    ["$r = glab mr merge 47", "write"],
  ])("assigned: %s is a %s", (line, expected) => {
    expect(kind(line, [gitlab])).toBe(expected);
  });
});

/**
 * A script written through a PowerShell literal here-string is text, and `Start-Process` with a named program runs
 * that program: neither asks unless it could reach a connection. Both asked the owner on Windows as a destructive
 * write "majhi could not check".
 */
describe("PowerShell text and named starts", () => {
  const script =
    "$b=\"D:\\Work\\.majhi\\acme\\bench\"; @'\nimport { readFileSync } from \"node:fs\";\nconst fromBase64 = (s) => new Uint8Array(Buffer.from(s, \"base64\"));\nconst h = JSON.parse(readFileSync(process.argv[2], \"utf8\")); delete h.preview_id; console.log(`${h.n}`);\n'@ | Set-Content \"$b\\tools\\wp.mjs\"; node \"$b\\tools\\wp.mjs\" \"$b\\frames.jsonl\"";
  const started =
    "$b=\"D:\\Work\\.majhi\\acme\\bench\"; $p = Start-Process -FilePath uvx -ArgumentList \"node\",\"$b\\wp.mjs\" -NoNewWindow -PassThru -RedirectStandardOutput \"$b\\wp.out\"; if (-not $p.WaitForExit(120000)) { $p.Kill() }; Get-Content \"$b\\wp.out\" | Select-Object -Last 8";

  it.each([script, started])("does not ask: %s", (line) => {
    expect(kind(line)).not.toBe("write");
  });

  // A local script run by iex names no connection: the shell risk reader judges what it deletes, not the gate.
  it("leaves a local script to the shell risk reader", () => {
    expect(kind("@'\nRemove-Item -Recurse C:\\data\n'@ | iex")).toBe("other");
  });

  it.each([
    "Start-Process kubectl -ArgumentList \"delete\",\"pod\",\"api\"",
    "$t = \"kubectl\"; Start-Process $t -ArgumentList \"delete\"",
  ])("still asks when it could reach a connection: %s", (line) => {
    expect(kind(line)).toBe("write");
  });
});

describe("what a destructive card quotes", () => {
  it.each([
    ["if (-not $p.WaitForExit(120000)) { $p.Kill(); \"TIMED OUT\" }", "kill", "$p.Kill()"],
    ["const h = JSON.parse(s); if (id) h.preview_id = id; else delete h.preview_id;\nmore", "delete", "else delete h.preview_id"],
    ["kubectl delete pod api -n acme", "delete", "kubectl delete pod api -n acme"],
    ["deleteCluster", "delete", "deleteCluster"],
  ])("%s", (action, word, quoted) => {
    expect(wordsAround(action, word)).toBe(quoted);
  });
});
