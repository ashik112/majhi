import { describe, expect, it } from "vitest";
import { hostShell, resolveCommand, shellCommand, shimTarget, spawnEnv } from "./command.ts";

const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\acme-acp\\dist\\index.js" %*
`;

describe("Windows command shims", () => {
  it("finds the JS entry of an npm shim, beside the shim", () => {
    expect(shimTarget("C:\\Users\\owner\\npm\\acme-acp.cmd", NPM_SHIM)).toEqual({
      path: "C:\\Users\\owner\\npm\\node_modules\\acme-acp\\dist\\index.js",
      node: true,
    });
  });

  it("finds the entry of a pnpm shim that climbs out of .bin", () => {
    const shim =
      '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\acme\\bin\\acme.mjs" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\acme\\bin\\acme.mjs" %*\r\n)\r\n';
    expect(shimTarget("D:\\w\\node_modules\\.bin\\acme.cmd", shim)).toEqual({
      path: "D:\\w\\node_modules\\acme\\bin\\acme.mjs",
      node: true,
    });
  });

  it("runs a shim's .exe directly", () => {
    const shim = '@"%~dp0\\..\\acme\\bin\\acme.exe" %*\r\n';
    expect(shimTarget("D:\\w\\.bin\\acme.cmd", shim)).toEqual({
      path: "D:\\w\\acme\\bin\\acme.exe",
      node: false,
    });
  });

  it("does not guess at a script it cannot read", () => {
    expect(shimTarget("D:\\w\\acme.cmd", "@echo off\r\ncall other.bat %*\r\n")).toBeUndefined();
  });

  it("leaves commands alone off Windows", () => {
    expect(resolveCommand("acme-acp", ["--x"], { PATH: "/usr/bin" }, "linux")).toEqual({
      command: "acme-acp",
      args: ["--x"],
    });
  });
});

describe("a run's environment on Windows", () => {
  const source = {
    SystemRoot: "C:\\Windows",
    PATHEXT: ".EXE;.CMD",
    USERPROFILE: "C:\\Users\\owner",
    SECRET: "x",
  };

  it("adds only the system variables, and the run's home as its profile", () => {
    const env = spawnEnv({ PATH: "C:\\bin", HOME: "C:\\majhi\\accounts\\a" }, "win32", source);
    expect(env).toEqual({
      PATH: "C:\\bin",
      HOME: "C:\\majhi\\accounts\\a",
      SYSTEMROOT: "C:\\Windows",
      PATHEXT: ".EXE;.CMD",
      USERPROFILE: "C:\\majhi\\accounts\\a",
    });
  });

  it("never passes the owner's profile when the run has no home", () => {
    expect(spawnEnv({ PATH: "C:\\bin" }, "win32", source).USERPROFILE).toBeUndefined();
  });

  it("keeps the environment as given elsewhere", () => {
    expect(spawnEnv({ PATH: "/usr/bin", HOME: "/tmp" }, "linux", source)).toEqual({
      PATH: "/usr/bin",
      HOME: "/tmp",
    });
  });
});

describe("the host shell on Windows", () => {
  const source = { PATH: "D:\\Program Files\\Git\\cmd;C:\\Windows", SystemRoot: "C:\\Windows" };

  it("is Git Bash when git is on PATH", () => {
    const files = new Set(["D:\\Program Files\\Git\\cmd\\git.exe", "D:\\Program Files\\Git\\bin\\bash.exe"]);
    expect(hostShell("win32", source, (p) => files.has(p))).toEqual({
      command: "D:\\Program Files\\Git\\bin\\bash.exe",
      posix: true,
    });
    expect(shellCommand("/bin/sh", ["-c", "echo hi"], "win32", source, (p) => files.has(p))).toEqual({
      command: "D:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", "echo hi"],
    });
  });

  it("is PowerShell without git", () => {
    expect(shellCommand("/bin/sh", ["-c", "echo hi"], "win32", source, () => false)).toEqual({
      command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", "echo hi"],
    });
  });
});
