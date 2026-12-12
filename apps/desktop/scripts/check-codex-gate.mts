// Run by stage.mjs: checks that a Codex loads majhi's hook trusted, with hooks on and unified_exec off, exactly as
// the server will before a Codex session (packages/acp/src/runner/codex-gate.ts). Exits 1 with the reason if not.
//   node --experimental-strip-types check-codex-gate.mts <node> <codex.js> <folder with launcher.sh and hook.mjs>
import { join } from "node:path";
import { prepareCodexGate } from "../../../packages/acp/src/runner/codex-gate.ts";

const [node, codexJs, gate] = process.argv.slice(2);
if (node === undefined || codexJs === undefined || gate === undefined) {
  console.error("check-codex-gate: <node> <codex.js> <gate folder>");
  process.exit(2);
}
try {
  await prepareCodexGate({
    command: [node, codexJs],
    node,
    launcher: join(gate, "launcher.sh"),
    hookScript: join(gate, "hook.mjs"),
  });
  console.log("check-codex-gate: Codex loads majhi's hook trusted.");
} catch (err) {
  console.error(`check-codex-gate: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
