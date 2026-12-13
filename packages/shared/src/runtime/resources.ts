import { z } from "zod";

/**
 * What a task's work uses of the computer right now, for the Resources card. Read on demand, never stored.
 * CPU is a share of the whole machine (100 is every core busy), like the OS task manager.
 */

export const TaskResourceRowSchema = z.object({
  /** An agent's CLI and everything it started, a background process and its children, or a container. */
  kind: z.enum(["agent", "process", "container"]),
  /** The agent's name, the process id (`p1`) or the container's name. */
  id: z.string(),
  /** What the owner reads: `@captain`, the process's name, the container's name. */
  label: z.string(),
  cpuPct: z.number().min(0),
  memBytes: z.number().int().min(0),
  /** How many OS processes the row adds up, for an agent or a process. */
  processes: z.number().int().min(0).optional(),
});
export type TaskResourceRow = z.infer<typeof TaskResourceRowSchema>;

export const TaskResourcesSchema = z.object({
  at: z.string(),
  rows: z.array(TaskResourceRowSchema),
  total: z.object({ cpuPct: z.number().min(0), memBytes: z.number().int().min(0) }),
  /** The machine's memory, to read memory against. */
  machineMemBytes: z.number().int().min(0),
  /** False when CPU is not known yet: the first reading has nothing to compare with. */
  cpuKnown: z.boolean(),
  /** Set when a part could not be read, like Docker being down. */
  note: z.string().optional(),
});
export type TaskResources = z.infer<typeof TaskResourcesSchema>;
