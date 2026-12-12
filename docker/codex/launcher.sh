#!/bin/sh
# Codex for an agent session outside a runner container, named in CODEX_PATH so codex-acp starts Codex through it.
# In a runner, /etc/codex/requirements.toml installs majhi's PreToolUse hook. On the owner's own computer Codex
# takes managed hooks only from /etc/codex or device management, so majhi passes its hook, the features it
# needs and the hook's trust as `-c` overrides instead: that layer outranks the agent's own config.toml, and
# no file the agent can write holds it. The server builds the overrides and checks with Codex that the hook
# loads trusted before a session starts (packages/acp/src/runner/codex-gate.ts).
#
#   MAJHI_CODEX_CMD   The installed Codex, one argument per line: its executable alone, or Node and
#                     @openai/codex's bin/codex.js. All absolute.
#   MAJHI_CODEX_ARGS  The overrides, one argument per line.
#
# A session's Codex only ever runs as the app server (codex-acp 2.0.0). Anything else is refused: `codex exec`
# or a new subcommand would run in full access with nothing to ask. Without the overrides nothing starts at all.
set -f
if [ -z "${MAJHI_CODEX_ARGS-}" ]; then
  echo "majhi: no hook settings for Codex, so it was not started." >&2
  exit 1
fi
if [ -z "${MAJHI_CODEX_CMD-}" ]; then
  echo "majhi: no Codex to start." >&2
  exit 1
fi
found=
for a in "$@"; do [ "$a" = app-server ] && found=1; done
if [ -z "$found" ]; then
  echo "majhi: Codex runs here only as codex-acp's app server, not as: $*" >&2
  exit 1
fi
# Rebuild the arguments with the overrides right after the first `app-server`, which takes `-c` itself.
n=$#
added=
i=0
while [ "$i" -lt "$n" ]; do
  a=$1
  shift
  set -- "$@" "$a"
  if [ "$a" = app-server ] && [ -z "$added" ]; then
    added=1
    # Split on newlines only, with globbing off: each line is one argument.
    old_ifs=$IFS
    IFS='
'
    # shellcheck disable=SC2086
    set -- "$@" $MAJHI_CODEX_ARGS
    IFS=$old_ifs
  fi
  i=$((i + 1))
done
# Codex itself goes in front, split the same way.
old_ifs=$IFS
IFS='
'
# shellcheck disable=SC2086
set -- $MAJHI_CODEX_CMD "$@"
IFS=$old_ifs
exec "$@"
