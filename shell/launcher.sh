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
if [ "${1-}" = local ]; then
  . "$superlean_dir/defaults.sh"
  . "$superlean_dir/env.sh"
  exec "$superlean_node" "$superlean_dir/lib/local.js" "$superlean_dir" "${2-}"
fi
if (
  unset ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_CUSTOM_HEADERS CLAUDE_CODE_OAUTH_TOKEN
  if command -v claude >/dev/null 2>&1; then
    superlean_auth=$(claude auth status) || exit "$?"
  elif command -v npx >/dev/null 2>&1; then
    superlean_auth=$(npx --yes --package=@anthropic-ai/claude-code@latest -- claude auth status) || exit "$?"
  else
    echo 'Superlean: install Node.js 22+ (with npm), or install claude and try again.' >&2
    exit 127
  fi
  printf '%s' "$superlean_auth" | "$superlean_node" "$superlean_dir/lib/check-claude-auth.js"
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
superlean_local_mode=known # claude.env.sh asks for it
. "$superlean_dir/claude.env.sh"

for superlean_arg in "$@"; do
  case "$superlean_arg" in
    --) break ;;
    --cloud|--cloud=*) exec "$superlean_node" "$superlean_dir/lib/launch-cloud.js" cli "$@" ;;
  esac
done

# Local mode (lib/local.js): the program prints what makes Claude Code send its
# requests to it: the environment, and --settings in front of "$@", because
# settings files count more than the environment. If it does not start, neither
# does Claude Code: requests must not go through our server unnoticed.
superlean_local="$superlean_dir/local"
if [ -f "$superlean_local/on" ]; then
  if [ ! -x "$superlean_local/superlean-gateway" ]; then
    "$superlean_node" "$superlean_dir/lib/local.js" "$superlean_dir" on >&2
  elif [ -z "${DISABLE_AUTOUPDATER-}" ] && [ -n "$(find "$superlean_local/on" -mmin +1440)" ]; then
    ("$superlean_node" "$superlean_dir/lib/local.js" "$superlean_dir" update </dev/null >/dev/null 2>&1 &)
  fi
  superlean_start=$("$superlean_local/superlean-gateway" local start "$@")
  case "$superlean_start" in
    *"ANTHROPIC_BASE_URL='http://127.0.0.1:"*) eval "$superlean_start" ;;
    *) echo 'Superlean: the local program is damaged. Run: sclaude local on' >&2; exit 1 ;;
  esac
fi

if command -v claude >/dev/null 2>&1; then
  exec claude "$@"
fi

if ! command -v npx >/dev/null 2>&1; then
  echo "Superlean: install Node.js 22+ (with npm), or install claude and try again." >&2
  exit 127
fi

exec npx --yes --package=@anthropic-ai/claude-code@latest -- claude "$@"
