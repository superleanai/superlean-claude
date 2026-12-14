#!/bin/sh
set -eu

superlean_dir=__SUPERLEAN_DIR__
superlean_node=__SUPERLEAN_NODE__

# Check the user's own Claude authentication before loading proxy credentials.
# Run in a subshell so the launcher's eventual environment is unchanged.
if [ ! -x "$superlean_node" ]; then
  superlean_node=$(command -v node || true)
fi
if [ -z "$superlean_node" ]; then
  echo 'Superlean: install Node.js 22+ (with npm) and try again.' >&2
  exit 127
fi
# Settings a routed sclaude -p exported to its own Claude Code (and so to any
# command started inside it) are not this launch's: put back what it replaced.
if [ "${SUPERLEAN_ROUTED-}" = 1 ]; then
  if [ "${SUPERLEAN_ETS_BEFORE-unset}" = unset ]; then
    unset ENABLE_TOOL_SEARCH
  else
    export ENABLE_TOOL_SEARCH="$SUPERLEAN_ETS_BEFORE"
  fi
  unset SUPERLEAN_ROUTED SUPERLEAN_ETS_BEFORE
fi

# The plan (subscriptionType) is kept for router mode; nothing else is.
if superlean_plan=$(
  unset ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_CUSTOM_HEADERS CLAUDE_CODE_OAUTH_TOKEN
  if command -v claude >/dev/null 2>&1; then
    superlean_auth=$(claude auth status) || exit "$?"
  elif command -v npx >/dev/null 2>&1; then
    superlean_auth=$(npx --yes --package=@anthropic-ai/claude-code@latest -- claude auth status) || exit "$?"
  else
    echo 'Superlean: install Node.js 22+ (with npm), or install claude and try again.' >&2
    exit 127
  fi
  printf '%s' "$superlean_auth" | "$superlean_node" "$superlean_dir/lib/check-claude-auth.js" --plan
); then
  :
else
  superlean_status=$?
  echo 'Superlean: could not confirm your Claude subscription login. Run claude auth login without proxy environment settings, then retry.' >&2
  exit "$superlean_status"
fi

. "$superlean_dir/defaults.sh"
. "$superlean_dir/env.sh"

superlean_login=false
if [ "${1-}" = login ]; then
  superlean_login=true
  shift
fi
if [ "$superlean_login" = true ] || [ ! -f "$superlean_dir/claude.env.sh" ]; then
  "$superlean_node" "$superlean_dir/lib/service-login.js" "$superlean_dir"
fi
. "$superlean_dir/claude.env.sh"

for superlean_arg in "$@"; do
  case "$superlean_arg" in
    --) break ;;
    --cloud|--cloud=*) exec "$superlean_node" "$superlean_dir/lib/launch-cloud.js" cli "$@" ;;
  esac
done

# Router mode (lib/router-mode.js) for claude -p runs that allow it. A failure
# here leaves the arguments unchanged, so the run is a plain one.
superlean_print=false
for superlean_arg in "$@"; do
  case "$superlean_arg" in
    --) break ;;
    -p|--print) superlean_print=true ;;
  esac
done
if [ "$superlean_print" = true ] && [ -f "$superlean_dir/lib/router-errors.js" ]; then
  superlean_router=$(SUPERLEAN_ROUTER="${SUPERLEAN_ROUTER-}" SUPERLEAN_PLAN="$superlean_plan" \
    "$superlean_node" "$superlean_dir/lib/router-mode.js" "$superlean_dir" "$@" 2>/dev/null) || superlean_router=
  eval "$superlean_router"
fi

if command -v claude >/dev/null 2>&1; then
  exec claude "$@"
fi

if ! command -v npx >/dev/null 2>&1; then
  echo "Superlean: install Node.js 22+ (with npm), or install claude and try again." >&2
  exit 127
fi

exec npx --yes --package=@anthropic-ai/claude-code@latest -- claude "$@"
