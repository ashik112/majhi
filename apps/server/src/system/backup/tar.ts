import { spawn } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { errorCode } from "../../platform/errors.ts";

/** Level 3 keeps a database-sized backup quick; SQLite pages compress about as well at 3 as at 9. */
const GZIP_LEVEL = 3;

/** macOS `tar` would add `._` files for extended attributes; this keeps the archive to the files themselves. */
const TAR_ENV = { ...process.env, COPYFILE_DISABLE: "1" };

/**
 * Windows: its own bsdtar. Git for Windows puts GNU tar first on PATH, which reads `C:\...` as a remote host
 * (`host:path`) and fails on every folder.
 */
const TAR =
  process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

/**
 * A folder as a gzip-compressed tar stream. The stream ends only after `tar` exited cleanly and
 * errors when it did not, so a half archive is never mistaken for a whole one.
 */
export function packDir(dir: string): Readable {
  const tar = spawn(TAR, ["-cf", "-", "-C", dir, "."], { env: TAR_ENV, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  tar.stderr.on("data", (c: Buffer) => {
    if (stderr.length < 2000) stderr += c.toString();
  });
  const exited = new Promise<void>((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`tar could not pack the backup (${code}): ${stderr.trim()}`)),
    );
  });
  exited.catch(() => undefined);
  const gzip = tar.stdout.pipe(createGzip({ level: GZIP_LEVEL }));
  let done = false;
  return Readable.from(
    (async function* () {
      try {
        for await (const chunk of gzip) yield chunk as Buffer;
        await exited;
        done = true;
      } finally {
        // A reader that gave up (a full disk) leaves tar running and holding the folder (Windows: EBUSY on removal).
        if (!done && tar.exitCode === null) {
          tar.kill();
          await exited.catch(() => undefined);
        }
      }
    })(),
  );
}

/** What writing to a tar that already exited reports, by platform and timing. */
const TAR_CLOSED = new Set(["EPIPE", "ENOTCONN", "ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_DESTROYED"]);

/**
 * Unpacks a gzip-compressed tar stream into an existing, empty folder. Entries that climb out of the
 * folder (`..`, absolute paths) are refused by `tar` itself; the caller checks the result against the
 * manifest, so nothing outside the list survives.
 */
export async function unpackTo(source: Readable, dir: string): Promise<void> {
  const tar = spawn(TAR, ["-xf", "-", "-C", dir, "--no-same-owner"], {
    env: TAR_ENV,
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  tar.stderr.on("data", (c: Buffer) => {
    if (stderr.length < 2000) stderr += c.toString();
  });
  const exited = new Promise<void>((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`tar could not unpack the backup: ${stderr.trim()}`)),
    );
  });
  // tar may stop reading (and close its stdin) on a bad entry; its exit code then says why.
  tar.stdin.on("error", () => undefined);
  try {
    await pipeline(source, createGunzip(), tar.stdin);
  } catch (err) {
    // tar stops reading at the end-of-archive marker and exits; the padding still being written then
    // meets a closed pipe. That is a whole archive when tar says it exited cleanly, and tar's own error
    // (from `exited`) when it did not.
    if (TAR_CLOSED.has(errorCode(err) ?? "")) {
      await exited;
      return;
    }
    tar.kill();
    await exited.catch(() => undefined);
    throw err;
  }
  await exited;
}
