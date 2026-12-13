import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import type { ContainerInfo, ProcessInfo } from "./match.ts";

const LIST_TIMEOUT_MS = 20_000;

function run(cmd: string, args: readonly string[], timeout = LIST_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args], { timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });
}

/** Every process of this computer, with its program and command line where the system says. */
export async function listProcesses(platform: NodeJS.Platform = process.platform): Promise<ProcessInfo[]> {
  if (platform === "win32") return windowsProcesses();
  if (platform === "linux") return linuxProcesses();
  return psProcesses();
}

async function windowsProcesses(): Promise<ProcessInfo[]> {
  const out = await run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress",
  ]);
  const parsed: unknown = JSON.parse(out.trim() === "" ? "[]" : out);
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as {
    ProcessId?: number;
    ParentProcessId?: number;
    Name?: string;
    ExecutablePath?: string | null;
    CommandLine?: string | null;
  }[];
  return rows.flatMap((r) =>
    typeof r.ProcessId === "number"
      ? [
          {
            pid: r.ProcessId,
            parent: r.ParentProcessId ?? 0,
            name: r.Name ?? "",
            exe: r.ExecutablePath ?? undefined,
            command: r.CommandLine ?? undefined,
          },
        ]
      : [],
  );
}

async function linuxProcesses(): Promise<ProcessInfo[]> {
  const out: ProcessInfo[] = [];
  for (const entry of await readdir("/proc").catch(() => [] as string[])) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
    if (stat === undefined) continue;
    // `pid (name) state ppid ...`: the name may hold spaces and parentheses, so read from the last ')'.
    const close = stat.lastIndexOf(")");
    const name = stat.slice(stat.indexOf("(") + 1, close);
    const parent = Number(stat.slice(close + 2).split(" ")[1] ?? 0);
    const command = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).replace(/\0/g, " ").trim();
    out.push({
      pid,
      parent,
      name,
      exe: await readlink(`/proc/${pid}/exe`).catch(() => undefined),
      cwd: await readlink(`/proc/${pid}/cwd`).catch(() => undefined),
      command: command === "" ? undefined : command,
    });
  }
  return out;
}

async function psProcesses(): Promise<ProcessInfo[]> {
  const out = await run("ps", ["-axo", "pid=,ppid=,args="]);
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m === null) return [];
    const command = (m[3] ?? "").trim();
    return [{ pid: Number(m[1]), parent: Number(m[2]), name: command.split(/\s+/)[0] ?? "", command }];
  });
}

/** Every container Docker knows, running or not. Empty when Docker is not there or not running. */
export async function listContainers(docker = "docker"): Promise<ContainerInfo[]> {
  const ids = (await run(docker, ["ps", "-aq", "--no-trunc"]).catch(() => ""))
    .split(/\s+/)
    .filter((s) => s !== "");
  if (ids.length === 0) return [];
  const raw = await run(docker, ["inspect", ...ids]).catch(() => "[]");
  const rows = JSON.parse(raw) as {
    Id?: string;
    Name?: string;
    State?: { Running?: boolean };
    Config?: { Labels?: Record<string, string> | null };
    Mounts?: { Type?: string; Source?: string }[] | null;
  }[];
  return rows.flatMap((r) => {
    if (typeof r.Id !== "string") return [];
    const labels = r.Config?.Labels ?? {};
    return [
      {
        id: r.Id,
        name: (r.Name ?? "").replace(/^\//, ""),
        running: r.State?.Running === true,
        composeDir: labels["com.docker.compose.project.working_dir"],
        mounts: (r.Mounts ?? []).flatMap((m) => (m.Type === "bind" && typeof m.Source === "string" ? [m.Source] : [])),
        majhis: labels["majhi.container"] !== undefined,
      },
    ];
  });
}

/** Ends these processes and everything they started. */
export async function killProcesses(pids: readonly number[], platform: NodeJS.Platform = process.platform) {
  for (const pid of pids) {
    if (platform === "win32") {
      await run("taskkill", ["/PID", String(pid), "/T", "/F"], 10_000).catch(() => undefined);
      continue;
    }
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  if (platform === "win32") return;
  await new Promise((r) => setTimeout(r, 3000));
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ended on SIGTERM.
    }
  }
}

/** Stops containers, or removes them (their volumes stay). */
export async function settleContainers(ids: readonly string[], remove: boolean, docker = "docker") {
  if (ids.length === 0) return;
  if (remove) await run(docker, ["rm", "-f", ...ids], 120_000).catch(() => undefined);
  else await run(docker, ["stop", "-t", "10", ...ids], 120_000).catch(() => undefined);
}
