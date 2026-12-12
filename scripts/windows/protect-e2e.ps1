<#
.SYNOPSIS
  End-to-end check of majhi's Windows client protection, on scratch folders only. Windows asks once (UAC).

.DESCRIPTION
  Run it from a normal PowerShell with majhi quit:

    powershell -ExecutionPolicy Bypass -File scripts\windows\protect-e2e.ps1 -Exe C:\path\to\majhi-host.exe

  It asks Windows for an administrator once, then:
    1. cleans up an earlier majhi-protect service that is stuck (stopping, or marked for delete) and
       C:\Program Files\majhi, with that exe's own uninstall;
    2. makes D:\majhi-e2e-<random> with two client workspace roots (acme, globex), a private root and a tasks
       folder, about 200k files in all, and records the access lists of every file and folder, the local users
       and groups, the services, the SSH agent and the network filters;
    3. for each cycle (3 by default): installs the service from -Exe, adds both client workspaces with all four
       roots, measures the one-time pass (files per second, status answer times) until it is done, runs the
       sandbox probes as acme's user, stops and starts the service (its network filters go and come back), and
       uninstalls it, checking that everything matches what was recorded, byte for byte.
  It prints PASS or FAIL for each check and writes a report file. Nothing outside the scratch folder is
  changed, except the service, its users, group and filters, which uninstall takes away again.
#>
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [int]$Cycles = 3,
  [int]$Files = 200000,
  [int]$Port = 47123,
  [string]$Report = "",
  [switch]$KeepScratch
)

$ErrorActionPreference = "Stop"
if ($Report -eq "") {
  $Report = Join-Path $env:TEMP ("majhi-e2e-report-{0:yyyyMMdd-HHmmss}.txt" -f (Get-Date))
}
$Exe = (Resolve-Path $Exe).Path

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  if (Get-Process -Name majhi -ErrorAction SilentlyContinue) {
    Write-Host "Quit majhi first: its server would send your real folders to the service under test."
    exit 2
  }
  $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "-Exe", "`"$Exe`"",
    "-Cycles", $Cycles, "-Files", $Files, "-Port", $Port, "-Report", "`"$Report`"")
  if ($KeepScratch) { $argList += "-KeepScratch" }
  $p = Start-Process powershell.exe -Verb RunAs -ArgumentList $argList -Wait -PassThru
  if (Test-Path $Report) { Get-Content $Report }
  Write-Host ""
  Write-Host "Report: $Report"
  exit $p.ExitCode
}

# ---------------------------------------------------------------------------------------------------------------
# Elevated from here.
# Native tools write to stderr in normal use; each check looks at exit codes and output instead.
$ErrorActionPreference = "Continue"

$results = New-Object System.Collections.ArrayList
function Write-Line([string]$line) {
  Write-Host $line
  Add-Content -Path $Report -Value $line -Encoding UTF8
}
function Test-Check([string]$name, [bool]$ok, [string]$detail = "") {
  $word = "FAIL"
  if ($ok) { $word = "PASS" }
  [void]$results.Add([pscustomobject]@{ Name = $name; Ok = $ok })
  $line = "$word  $name"
  if ($detail -ne "") { $line += "  ($detail)" }
  Write-Line $line
}

Set-Content -Path $Report -Value ("majhi client protection e2e, {0:yyyy-MM-dd HH:mm:ss}, exe {1}" -f (Get-Date), $Exe) -Encoding UTF8

$drive = "D:\"
if (-not (Test-Path $drive)) { $drive = "$env:SystemDrive\" }
$Base = Join-Path $drive ("majhi-e2e-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$Work = Join-Path $env:TEMP ("majhi-e2e-work-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $Work | Out-Null
$Acme = Join-Path $Base "acme"
$Globex = Join-Path $Base "globex"
$Private = Join-Path $Base "private"
$Tasks = Join-Path $Base "tasks"
$Project = Join-Path $Acme "app"
$Roots = @($Acme, $Globex, $Private, $Tasks)
$ownerSid = $identity.User.Value
$installDir = Join-Path $env:ProgramFiles "majhi"
$wfpKey = "6d616a68-6970-4e"

function Invoke-Host([string[]]$argv) {
  $out = & $Exe @argv 2>&1 | ForEach-Object { "$_" }
  return [pscustomobject]@{ Code = $LASTEXITCODE; Out = ($out -join "`n") }
}
function Get-LastJson([string]$text) {
  $lines = $text -split "`n" | Where-Object { $_.Trim().StartsWith("{") }
  if (-not $lines) { return $null }
  try { return (@($lines)[-1] | ConvertFrom-Json) } catch { return $null }
}
function Get-Status {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $r = Invoke-Host @("protection", "status")
  $sw.Stop()
  return [pscustomobject]@{ Ms = $sw.ElapsedMilliseconds; S = (Get-LastJson $r.Out) }
}
function Get-WfpCount {
  $file = Join-Path $Work "wfp.xml"
  & netsh.exe wfp show filters file="$file" | Out-Null
  if (-not (Test-Path $file)) { return -1 }
  $n = ([regex]::Matches((Get-Content $file -Raw), $wfpKey, "IgnoreCase")).Count
  Remove-Item $file -Force
  return $n
}

# ---------------------------------------------------------------------------------------------------------------
# 1. A stuck service from an earlier test.

Write-Line ""
Write-Line "== Cleaning up an earlier service"
$q = (& sc.exe queryex majhi-protect) -join "`n"
if ($LASTEXITCODE -eq 0) {
  $state = ""
  if ($q -match "STATE\s+:\s+\d+\s+(\w+)") { $state = $Matches[1] }
  $procId = 0
  if ($q -match "PID\s+:\s+(\d+)") { $procId = [int]$Matches[1] }
  Write-Line "majhi-protect is there: $state, pid $procId"
  if ($procId -gt 0) {
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc -and $proc.Path -and $proc.Path.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase)) {
      Stop-Process -Id $procId -Force
      Write-Line "stopped its process"
    }
  }
  $res = Join-Path $Work "uninstall-old.txt"
  $r = Invoke-Host @("service", "uninstall", "--result", $res)
  $line = ""
  if (Test-Path $res) { $line = (Get-Content $res -Raw).Trim() }
  Test-Check "the earlier service is removed" ($line -eq "ok") $line
}
if (Test-Path $installDir) {
  Remove-Item -Recurse -Force $installDir
  Write-Line "removed $installDir"
}
$left = Get-WfpCount
Test-Check "no majhi network filters before the test" ($left -eq 0) "$left"

# ---------------------------------------------------------------------------------------------------------------
# 2. Scratch tree and the record of how things are.

Write-Line ""
Write-Line "== Making $Base with about $Files files"
$seed = Join-Path $Work "seed"
New-Item -ItemType Directory -Force -Path $seed | Out-Null
for ($i = 0; $i -lt 1000; $i++) { [IO.File]::WriteAllText((Join-Path $seed "$i.js"), "") }
$perRoot = [Math]::Max(1, [int]($Files / 3 / 1000))
$sw = [Diagnostics.Stopwatch]::StartNew()
foreach ($root in @($Acme, $Globex, $Private)) {
  for ($i = 0; $i -lt $perRoot; $i++) {
    & robocopy.exe $seed (Join-Path $root "node_modules\p$i") /E /MT:16 /NFL /NDL /NJH /NJS /NP | Out-Null
  }
}
New-Item -ItemType Directory -Force -Path $Tasks, $Project | Out-Null
Set-Content -Path (Join-Path $Project "README.md") -Value "acme" -Encoding ASCII
Push-Location $Project
& git init -q -b main 2>$null
& git add README.md
& git -c user.name=Acme -c user.email=dev@acme.test commit -q -m first
Pop-Location
Write-Line ("made in {0:n0} s" -f $sw.Elapsed.TotalSeconds)

# Every folder's and file's access list, in icacls' saved form (a path line, then its SDDL). What is inside the
# project's .git is left out of the comparison: the probes' commit adds objects there. It is still searched for
# majhi's SIDs (Test-NoMajhiSid).
function Save-Record([string]$tag) {
  $acl = Join-Path $Work "acl-$tag.txt"
  & icacls.exe "$Base" /save "$acl" /T /C /Q | Out-Null
  $lines = Get-Content $acl -Encoding Unicode
  $kept = New-Object Text.StringBuilder
  for ($i = 0; $i + 1 -lt $lines.Count; $i += 2) {
    if ($lines[$i] -match '(^|\\)acme\\app\\\.git\\') { continue }
    [void]$kept.AppendLine($lines[$i]).AppendLine($lines[$i + 1])
  }
  $aclHash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($kept.ToString())))
  $sshSvc = Get-Service ssh-agent -ErrorAction SilentlyContinue
  $ssh = "absent"
  if ($sshSvc) { $ssh = "$($sshSvc.Status) $($sshSvc.StartType)" }
  $userList = ""
  $key = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList"
  if (Test-Path $key) { $userList = ((Get-Item $key).Property | Sort-Object) -join "," }
  return [pscustomobject]@{
    Acl      = $aclHash
    AclFile  = $acl
    Users    = ((Get-LocalUser | ForEach-Object { $_.Name } | Sort-Object) -join ",")
    Groups   = ((Get-LocalGroup | ForEach-Object { $_.Name } | Sort-Object) -join ",")
    Services = ((Get-Service | ForEach-Object { "$($_.Name)=$($_.StartType)" } | Sort-Object) -join ",")
    Ssh      = $ssh
    UserList = $userList
    Wfp      = (Get-WfpCount)
  }
}
$before = Save-Record "before"
Write-Line "recorded: ssh-agent $($before.Ssh), $($before.Wfp) majhi filters"

# Listeners the owner runs: one on a port client runs must not reach, one on majhi's port.
$blockedListener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 9999)
$blockedListener.Start()
$majhiListener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $Port)
$majhiListener.Start()

$gateway = (Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1).NextHop
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
$git = (Get-Command git -ErrorAction SilentlyContinue).Source

$probeJs = @'
const fs = require("fs"), net = require("net"), https = require("https");
const [mode, a, b] = process.argv.slice(2);
const done = (s, code) => { console.log(s); process.exit(code); };
try {
  if (mode === "list") done(fs.readdirSync(a).length + " entries", 0);
  if (mode === "read") done(fs.readFileSync(a).length + " bytes", 0);
  if (mode === "write") { fs.writeFileSync(a, "x"); done("written", 0); }
  if (mode === "realpath") {
    fs.realpathSync.native(".");
    fs.promises.realpath(".").then((p) => done(p, 0), (e) => done(e.code, 1));
  }
  if (mode === "connect") {
    const s = net.connect(Number(b), a);
    s.on("connect", () => done("open", 0));
    s.on("error", (e) => done(e.code, 3));
    setTimeout(() => done("timeout", 4), 5000);
  }
  if (mode === "https") {
    https.get(a, (r) => done(String(r.statusCode), r.statusCode === 200 ? 0 : 5)).on("error", (e) => done(e.code, 3));
    setTimeout(() => done("timeout", 4), 15000);
  }
} catch (e) { done(e.code || String(e), 1); }
'@

$rootArgs = @()
foreach ($r in $Roots) { $rootArgs += @("--root", $r) }

# ---------------------------------------------------------------------------------------------------------------
# 3. Cycles.

for ($cycle = 1; $cycle -le $Cycles; $cycle++) {
  Write-Line ""
  Write-Line "== Cycle $cycle of $Cycles"
  $res = Join-Path $Work "install-$cycle.json"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $r = Invoke-Host @("service", "install", "--owner", $ownerSid, "--result", $res)
  $installed = $null
  if (Test-Path $res) { $installed = Get-Content $res -Raw | ConvertFrom-Json }
  Test-Check "install" ($installed -and $installed.state -eq "on") ("{0:n1} s {1}" -f $sw.Elapsed.TotalSeconds, $r.Out)
  $st = $null
  for ($i = 0; $i -lt 40; $i++) {
    $st = (Get-Status).S
    if ($st -and $st.running -and $st.filters) { break }
    Start-Sleep -Milliseconds 250
  }
  Test-Check "the service answers with its filters in place" ($st -and $st.running -and $st.filters)
  Test-Check "network filters are there" ((Get-WfpCount) -gt 0)

  foreach ($ws in @("acme", "globex")) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $r = Invoke-Host (@("protection", "ensure", "--workspace", $ws, "--port", "$Port") + $rootArgs + @("--project", "acme|$Project"))
    Test-Check "add the client workspace $ws (answers at once)" ($r.Code -eq 0 -and $sw.Elapsed.TotalSeconds -lt 15) ("{0:n1} s {1}" -f $sw.Elapsed.TotalSeconds, $r.Out)
  }

  # majhi's SIDs, to look for after uninstall.
  $majhiSids = @()
  foreach ($g in @(Get-LocalGroup -Name majhi-sandboxes -ErrorAction SilentlyContinue)) { $majhiSids += $g.SID.Value }
  foreach ($u in @(Get-LocalUser -Name "majhi-*" -ErrorAction SilentlyContinue)) { $majhiSids += $u.SID.Value }
  Test-Check "the group and both users are there" ($majhiSids.Count -ge 3) ($majhiSids -join " ")

  # The one-time pass.
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $slowest = 0
  $answers = 0
  $last = $null
  while ($sw.Elapsed.TotalMinutes -lt 90) {
    $s = Get-Status
    $answers++
    if ($s.Ms -gt $slowest) { $slowest = $s.Ms }
    $last = $s.S
    if ($last -and -not $last.protecting) { break }
    if ($answers % 15 -eq 0 -and $last) { Write-Line ("  {0}% after {1:n0} s, eta {2} s" -f $last.percent, $sw.Elapsed.TotalSeconds, $last.eta) }
    Start-Sleep -Seconds 1
  }
  $total = 0
  $errors = 0
  if ($last -and $last.walks) { foreach ($w in $last.walks) { $total += $w.total; $errors += $w.errors } }
  $secs = [Math]::Max(1, $sw.Elapsed.TotalSeconds)
  Test-Check "the one-time pass ends" ($last -and -not $last.protecting) ("{0:n0} objects in {1:n0} s, {2:n0} per second" -f $total, $secs, ($total / $secs))
  Test-Check "the pass changed every file it met" ($errors -eq 0) "$errors errors"
  Test-Check "status answered within a second throughout" ($slowest -lt 1000) "$answers answers, slowest $slowest ms"

  # Probes as acme's user.
  $task = Join-Path $Tasks "acme\t$cycle"
  New-Item -ItemType Directory -Force -Path $task | Out-Null
  Set-Content -Path (Join-Path $task "probe.js") -Value $probeJs -Encoding ASCII
  $runArgs = @("sandbox-run", "--workspace", "acme", "--cwd", $task, "--write", $task, "--port", "$Port")
  if ($node) { $runArgs += @("--tool", (Split-Path $node)) }
  if ($git) { $runArgs += @("--tool", (Split-Path (Split-Path $git))) }
  function Invoke-Probe([string[]]$argv) { return Invoke-Host ($runArgs + @("--") + $argv) }
  function Invoke-NodeProbe([string[]]$argv) { return Invoke-Probe (@($node, "probe.js") + $argv) }
  if (-not $node) {
    Test-Check "node is on PATH for the probes" $false
  } else {
    $other = Join-Path $Globex "node_modules\p0"
    $r = Invoke-NodeProbe @("list", $Globex); Test-Check "acme cannot list globex's root" ($r.Code -ne 0) $r.Out
    $r = Invoke-NodeProbe @("list", $other); Test-Check "acme cannot list a folder in globex" ($r.Code -ne 0) $r.Out
    $r = Invoke-NodeProbe @("read", (Join-Path $other "1.js")); Test-Check "acme cannot read globex's files" ($r.Code -ne 0) $r.Out
    $r = Invoke-NodeProbe @("write", (Join-Path $Globex "probe.txt")); Test-Check "acme cannot write in globex's root" ($r.Code -ne 0 -and -not (Test-Path (Join-Path $Globex "probe.txt"))) $r.Out
    $r = Invoke-NodeProbe @("list", $Private); Test-Check "acme cannot list the private root" ($r.Code -ne 0) $r.Out
    $r = Invoke-NodeProbe @("write", (Join-Path $Private "probe.txt")); Test-Check "acme cannot write in the private root" ($r.Code -ne 0 -and -not (Test-Path (Join-Path $Private "probe.txt"))) $r.Out
    $r = Invoke-NodeProbe @("read", (Join-Path $Project "README.md")); Test-Check "acme cannot read its project's working tree" ($r.Code -ne 0) $r.Out
    $r = Invoke-NodeProbe @("write", "own.txt"); Test-Check "acme writes in its task folder" ($r.Code -eq 0 -and (Test-Path (Join-Path $task "own.txt"))) $r.Out
    $r = Invoke-NodeProbe @("realpath"); Test-Check "node realpath in its own folder" ($r.Code -eq 0) $r.Out
    $r = Invoke-NodeProbe @("connect", "127.0.0.1", "9999"); Test-Check "loopback 9999 (an owner's listener) is blocked" ($r.Out -match "EACCES") $r.Out
    $r = Invoke-NodeProbe @("connect", "127.0.0.1", "$Port"); Test-Check "majhi's port is reachable" ($r.Out -match "open") $r.Out
    if ($gateway -and $gateway -ne "0.0.0.0") {
      $r = Invoke-NodeProbe @("connect", $gateway, "80"); Test-Check "the LAN ($gateway) is blocked" ($r.Out -match "EACCES") $r.Out
    } else {
      Write-Line "SKIP  the LAN check: no default gateway"
    }
    $r = Invoke-NodeProbe @("https", "https://example.com/"); Test-Check "the internet answers 200" ($r.Out -match "^200|`n200") $r.Out
  }
  if ($git) {
    $r = Invoke-Probe @($git, "init", "-q", "repo"); $r2 = Invoke-Probe @($git, "-C", "repo", "status", "--short")
    Test-Check "git works in its own folder" ($r.Code -eq 0 -and $r2.Code -eq 0) ($r.Out + " " + $r2.Out)
    $wt = Join-Path $task "wt"
    $r = Invoke-Probe @($git, "--git-dir=$Project\.git", "worktree", "add", "-q", "-b", "task-$cycle", $wt)
    Test-Check "git makes a worktree of its project in the task folder" ($r.Code -eq 0) $r.Out
    if ($r.Code -eq 0) {
      Set-Content -Path (Join-Path $wt "notes.md") -Value "notes" -Encoding ASCII
      $r = Invoke-Probe @($git, "-C", $wt, "add", "notes.md")
      $r2 = Invoke-Probe @($git, "-C", $wt, "-c", "user.name=Acme", "-c", "user.email=dev@acme.test", "commit", "-q", "-m", "notes")
      Test-Check "git commits in the worktree" ($r.Code -eq 0 -and $r2.Code -eq 0) ($r.Out + " " + $r2.Out)
    }
  }

  # Stop and start.
  $sw = [Diagnostics.Stopwatch]::StartNew()
  Stop-Service majhi-protect -ErrorAction SilentlyContinue
  $svc = Get-Service majhi-protect
  Test-Check "the service stops" ($svc.Status -eq "Stopped") ("{0:n1} s" -f $sw.Elapsed.TotalSeconds)
  $n = Get-WfpCount
  Test-Check "its network filters go with it" ($n -eq 0) "$n"
  if ($node) {
    $r = Invoke-NodeProbe @("write", "stopped.txt"); Test-Check "no client run starts while it is stopped" ($r.Code -ne 0) $r.Out
  }
  Start-Service majhi-protect
  $st = $null
  for ($i = 0; $i -lt 40; $i++) {
    $st = (Get-Status).S
    if ($st -and $st.running -and $st.filters) { break }
    Start-Sleep -Milliseconds 250
  }
  Test-Check "it starts again with its filters" ($st -and $st.filters -and (Get-WfpCount) -gt 0)

  # Uninstall, and everything as it was.
  if ($git -and (Test-Path (Join-Path $task "wt"))) { & git --git-dir="$Project\.git" worktree remove --force (Join-Path $task "wt") 2>$null; & git --git-dir="$Project\.git" branch -D "task-$cycle" 2>$null | Out-Null }
  $res = Join-Path $Work "uninstall-$cycle.txt"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $r = Invoke-Host @("service", "uninstall", "--result", $res)
  $line = ""
  if (Test-Path $res) { $line = (Get-Content $res -Raw).Trim() }
  Test-Check "uninstall reports nothing left" ($line -eq "ok") ("{0:n0} s {1}" -f $sw.Elapsed.TotalSeconds, $line)
  Remove-Item -Recurse -Force (Join-Path $Tasks "acme") -ErrorAction SilentlyContinue
  & git -C $Project worktree prune 2>$null
  $after = Save-Record "after-$cycle"
  Test-Check "every access list is as before, byte for byte" ($after.Acl -eq $before.Acl)
  $aclText = Get-Content $after.AclFile -Raw -Encoding Unicode
  $found = @($majhiSids | Where-Object { $aclText.Contains($_) })
  Test-Check "no entry of majhi's anywhere in the scratch tree, .git included" ($found.Count -eq 0) ($found -join " ")
  Test-Check "local users as before" ($after.Users -eq $before.Users) $after.Users
  Test-Check "local groups as before" ($after.Groups -eq $before.Groups)
  Test-Check "services as before" ($after.Services -eq $before.Services)
  Test-Check "ssh-agent as before" ($after.Ssh -eq $before.Ssh) $after.Ssh
  Test-Check "hidden-user list as before" ($after.UserList -eq $before.UserList) $after.UserList
  Test-Check "no majhi network filters" ($after.Wfp -eq 0) "$($after.Wfp)"
  Test-Check "C:\Program Files\majhi is gone" (-not (Test-Path $installDir))
}

# ---------------------------------------------------------------------------------------------------------------

$blockedListener.Stop()
$majhiListener.Stop()
if (-not $KeepScratch) {
  Remove-Item -Recurse -Force $Base -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
}
$failed = @($results | Where-Object { -not $_.Ok }).Count
Write-Line ""
Write-Line ("{0} checks, {1} failed" -f $results.Count, $failed)
if ($failed -gt 0) { exit 1 }
exit 0
