import { describe, expect, it } from "vitest";
import { keptLook } from "./kept-look.ts";

describe("a kept look", () => {
  it("answers from the last look, renews it behind, tells when it changed, and a drop waits for a fresh read", async () => {
    let clock = 0;
    let value = "acme-ready";
    let reads = 0;
    let changes = 0;
    let gate: (() => void) | undefined;
    const look = keptLook(
      async () => {
        reads += 1;
        if (gate !== undefined) await new Promise<void>((r) => (gate = r));
        return value;
      },
      1000,
      () => (changes += 1),
      () => clock,
    );

    expect(await look()).toBe("acme-ready");
    expect(reads).toBe(1);
    // Inside the keep time: no read.
    clock = 500;
    expect(await look()).toBe("acme-ready");
    expect(reads).toBe(1);

    // Old: the last look answers at once, the new one is read behind it and tells the screens.
    clock = 2000;
    value = "globex-ready";
    expect(await look()).toBe("acme-ready");
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(await look()).toBe("globex-ready");
    expect(changes).toBe(1);

    // The owner acted: a read that started before the drop is not kept, and the next call waits for a fresh one.
    clock = 4000;
    gate = () => undefined;
    void look();
    const open = gate;
    look.drop();
    value = "northwind-ready";
    gate = undefined;
    open?.();
    expect(await look()).toBe("northwind-ready");
  });
});
