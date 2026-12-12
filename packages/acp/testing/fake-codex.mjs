// A stand-in for `@openai/codex`'s bin/codex.js, for tests and e2e: `node fake-codex.mjs app-server -c ... -c ...`
// answers `initialize`, `hooks/list` and `config/read` as Codex 0.158 does for majhi's hook passed as `-c` overrides. The hook's
// hash is its own `hooks=` override's, so a wrong or missing `hooks.state` leaves it untrusted, as in Codex.
// Plain JavaScript: started by Node with no loader.
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

const KEY = "/<session-flags>/config.toml:pre_tool_use:0:0";
const [command, ...rest] = process.argv.slice(2);
if (command !== "app-server") {
  process.stderr.write(`fake codex: only app-server, not ${command}\n`);
  process.exit(2);
}
const overrides = [];
for (let i = 0; i < rest.length; i++) if (rest[i] === "-c") overrides.push(rest[++i] ?? "");
const hooks = overrides.find((o) => o.startsWith("hooks={"));
const state = overrides.find((o) => o.startsWith("hooks.state="));
const hash = hooks === undefined ? "" : `sha256:${createHash("sha256").update(hooks).digest("hex")}`;
const trusted = state !== undefined && state.includes(`trusted_hash="${hash}"`);
const enabled = state === undefined || state.includes("enabled=true");
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

for await (const line of createInterface({ input: process.stdin })) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }
  if (message.method === "initialize") send({ id: message.id, result: { userAgent: "fake-codex" } });
  else if (message.method === "hooks/list") {
    const listed =
      hooks === undefined
        ? []
        : [
            {
              key: KEY,
              source: "sessionFlags",
              enabled,
              trustStatus: state === undefined ? "untrusted" : trusted ? "trusted" : "modified",
              currentHash: hash,
            },
          ];
    send({ id: message.id, result: { data: [{ cwd: message.params?.cwds?.[0] ?? "", hooks: listed }] } });
  } else if (message.method === "config/read") {
    // Off unless the overrides turn them as majhi needs, as the agent's own config.toml would have them.
    const features = {
      hooks: overrides.includes("features.hooks=true"),
      unified_exec: !overrides.includes("features.unified_exec=false"),
    };
    send({ id: message.id, result: { config: { features } } });
  } else if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "fake" } });
}
