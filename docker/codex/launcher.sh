#!/bin/sh
# Codex for a native run (no runner container), named in CODEX_PATH so codex-acp starts Codex through it.
# In a runner, /etc/codex/requirements.toml installs majhi's PreToolUse hook. On the owner's own computer Codex
# takes managed hooks only from /etc/codex or device management, so majhi passes its hook, the features it
# needs and the hook's trust as `-c` overrides instead: that layer outranks the agent's own config.toml, and
# no file the agent can write holds it. The server builds the overrides and checks with Codex that the hook
# loads trusted before a session starts (packages/acp/src/runner/codex-gate.ts).
#
#   MAJHI_CODEX_NODE  Node, absolute.
#   MAJHI_CODEX_JS    @openai/codex's bin/codex.js, absolute.
#   MAJHI_CODEX_ARGS  The overrides, one argument per line.
#
# Without the overrides the app server does not start: Codex would run in full access with nothing to ask.
set -f
if [ "${1-}" = app-server ]; then
  shift
  if [ -z "${MAJHI_CODEX_ARGS-}" ]; then
    echo "majhi: no hook settings for Codex, so it was not started." >&2
    exit 1
  fi
  IFS='
'
  # Split on newlines only, with globbing off: each line is one argument.
  # shellcheck disable=SC2086
  exec "$MAJHI_CODEX_NODE" "$MAJHI_CODEX_JS" app-server $MAJHI_CODEX_ARGS "$@"
fi
exec "$MAJHI_CODEX_NODE" "$MAJHI_CODEX_JS" "$@"
