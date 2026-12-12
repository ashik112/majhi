import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir, writeKeyFile } from "../../testing/fixtures.ts";
import { generateKey, SecretStore } from "./store.ts";

describe("SecretStore", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let store: SecretStore;
  let keyFile: string;

  beforeEach(async () => {
    ({ dir, cleanup } = await tempDir());
    keyFile = join(dir, "config", "secrets.key");
    await writeKeyFile(keyFile, await generateKey());
    await mkdir(join(dir, "home"));
    store = new SecretStore(join(dir, "home"), keyFile);
  });
  afterEach(() => cleanup());

  it("round trips values and keeps them out of the file", async () => {
    await store.set("claude-a", "sk-test-fake-0000");
    await store.set("codex-b", "sk-test-fake-1111");

    expect(await store.get("claude-a")).toBe("sk-test-fake-0000");
    expect(await store.get("codex-b")).toBe("sk-test-fake-1111");
    expect(await store.get("missing")).toBeUndefined();

    const raw = await readFile(store.file);
    expect(raw.includes("sk-test-fake")).toBe(false);
    expect(raw.includes("claude-a")).toBe(false);
  });

  it("makes a key only when there is neither a key nor secrets.age", async () => {
    // A key that works stays.
    const before = await readFile(keyFile, "utf8");
    expect(await store.makeKeyIfMissing()).toBe(false);
    expect(await readFile(keyFile, "utf8")).toBe(before);

    // secrets.age without its key: a new key could never open it, so none is made.
    await store.set("claude-a", "sk-test-fake-0000");
    await rm(keyFile);
    expect(await store.makeKeyIfMissing()).toBe(false);
    expect(await store.keyState()).toBe("lost");

    // Nothing at all: a new key, readable by the owner only, that the store then uses.
    await rm(store.file);
    expect(await store.makeKeyIfMissing()).toBe(true);
    // Windows has no file modes: there the folder's access list (the owner's profile) keeps it private.
    if (process.platform !== "win32") expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
    await store.set("codex-b", "sk-test-fake-1111");
    expect(await store.get("codex-b")).toBe("sk-test-fake-1111");
  });
});
