/**
 * A slow read (one that runs git or asks a host) kept for a while, so a list built on every click does not wait on
 * it. The first call waits for the read. Later calls answer from the last look at once; a look older than `keepMs`
 * is read again behind it, and `changed` runs when the new look differs, so screens read again. `drop` forgets the
 * look: the next call waits for a fresh read (after the owner acted on what it shows).
 */
export interface KeptLook<T> {
  (): Promise<T>;
  drop(): void;
}

export function keptLook<T>(read: () => Promise<T>, keepMs: number, changed: () => void, now = Date.now): KeptLook<T> {
  let look: { at: number; value: T; text: string } | undefined;
  let renewing: Promise<T> | undefined;
  let generation = 0;

  const renew = (): Promise<T> => {
    if (renewing !== undefined) return renewing;
    const mine = generation;
    const run = read().then(
      (value) => {
        const text = JSON.stringify(value);
        const was = look?.text;
        // A drop while this read ran: what it read may be from before the owner acted, so it is not kept.
        if (mine === generation) {
          look = { at: now(), value, text };
          if (was !== undefined && was !== text) changed();
        }
        return value;
      },
      (error: unknown) => {
        // A failed read keeps the last look and waits out the keep time before trying again.
        if (look !== undefined) look = { ...look, at: now() };
        throw error;
      },
    );
    renewing = run.finally(() => {
      if (renewing === guarded) renewing = undefined;
    });
    const guarded = renewing;
    return renewing;
  };

  const get = (async () => {
    if (look === undefined) return renew();
    if (now() - look.at > keepMs) renew().catch(() => undefined);
    return look.value;
  }) as KeptLook<T>;
  get.drop = () => {
    generation += 1;
    look = undefined;
    renewing = undefined;
  };
  return get;
}
