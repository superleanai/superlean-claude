#!/bin/sh
set -eu

superlean_dir=__SUPERLEAN_DIR__
superlean_node=__SUPERLEAN_NODE__

# sclaude api-key on|off chooses between the Claude plan and the user's own
# Anthropic API key. The choice is an empty file. The key itself stays where
# Claude Code finds it.
if [ "${1-}" = api-key ]; then
  case "$#${2-}" in
    1) ;;
    2on) : > "$superlean_dir/use-api-key" ;;
    2off) rm -f "$superlean_dir/use-api-key" ;;
    *) echo 'Usage: sclaude api-key [on|off]' >&2; exit 2 ;;
  esac
fi
superlean_sign_in=plan
if [ -f "$superlean_dir/use-api-key" ]; then
  superlean_sign_in=api-key
  for superlean_arg in "$@"; do
    case "$superlean_arg" in
      --) break ;;
      --cloud|--cloud=*) superlean_sign_in=plan ;; # all that cloud sessions take
    esac
  done
fi

# Check the user's own Claude authentication before loading proxy credentials.
# Run in a subshell so the launcher's eventual environment is unchanged.
if [ "$superlean_sign_in" = api-key ]; then # the key may be in env.sh
  . "$superlean_dir/defaults.sh"
  . "$superlean_dir/env.sh"
fi
if [ ! -x "$superlean_node" ]; then
  superlean_node=$(command -v node || true)
fi
if [ -z "$superlean_node" ]; then
  echo 'Superlean: install Node.js 22+ (with npm) and try again.' >&2
  exit 127
fi
if (
  if [ "$superlean_sign_in" = api-key ]; then
    # In Claude Code's settings a token of the plan (claude setup-token) looks
    # like a Console sign-in, so it is left out.
    set -- --settings '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":""}}' auth status
  else
    unset ANTHROPIC_API_KEY
    set -- auth status
  fi
  unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_CUSTOM_HEADERS CLAUDE_CODE_OAUTH_TOKEN
  if command -v claude >/dev/null 2>&1; then
    superlean_auth=$(claude "$@") || exit "$?"
  elif command -v npx >/dev/null 2>&1; then
    superlean_auth=$(npx --yes --package=@anthropic-ai/claude-code@latest -- claude "$@") || exit "$?"
  else
    echo 'Superlean: install Node.js 22+ (with npm), or install claude and try again.' >&2
    exit 127
  fi
  printf '%s' "$superlean_auth" | "$superlean_node" "$superlean_dir/lib/check-claude-auth.js" "$superlean_sign_in"
); then
  :
else
  superlean_status=$?
  if [ "$superlean_sign_in" = api-key ]; then
    echo 'Superlean: sclaude is set to use your Anthropic API key, but Claude Code has none. Set ANTHROPIC_API_KEY or run claude auth login --console, then retry. To use your Claude plan instead: sclaude api-key off' >&2
  else
    echo 'Superlean: could not confirm your Claude subscription login. Run claude auth login without proxy environment settings, then retry. To use an Anthropic API key instead: sclaude api-key on' >&2
  fi
  exit "$superlean_status"
fi

if [ "$superlean_sign_in" = plan ]; then
  . "$superlean_dir/defaults.sh"
  . "$superlean_dir/env.sh"
fi
superlean_key=${ANTHROPIC_API_KEY-}

if [ "${1-}" = api-key ]; then
  if [ "$superlean_sign_in" = plan ]; then
    echo 'Superlean: sclaude uses your Claude plan. To use an Anthropic API key instead: sclaude api-key on'
  else
    echo 'Superlean: sclaude uses your Anthropic API key, and Anthropic bills you for what you use. Cloud sessions still need a Claude plan. To use the plan again: sclaude api-key off'
    if [ -n "$superlean_key" ]; then
      echo 'Claude Code asks once whether to use the key: choose Yes. Otherwise it stays with your Claude plan.'
    fi
  fi
  if [ "$#" = 2 ]; then
    echo 'For background sessions the change counts after this command, which ends the open ones: claude daemon stop --any'
  fi
  exit
fi

superlean_login=false
if [ "${1-}" = login ]; then
  superlean_login=true
  shift
fi
if [ "$superlean_login" = true ] || [ ! -f "$superlean_dir/claude.env.sh" ]; then
  "$superlean_node" "$superlean_dir/lib/service-login.js" "$superlean_dir"
fi
. "$superlean_dir/claude.env.sh"
if [ "$superlean_sign_in" = api-key ]; then
  # claude.env.sh empties the key, so that Claude Code uses the plan. The server
  # takes a key only from a sclaude where it is turned on.
  unset ANTHROPIC_API_KEY
  if [ -n "$superlean_key" ]; then
    export ANTHROPIC_API_KEY="$superlean_key"
  fi
  export ANTHROPIC_CUSTOM_HEADERS="$ANTHROPIC_CUSTOM_HEADERS
X-SuperleanAI-Sign-In: api-key"
fi

for superlean_arg in "$@"; do
  case "$superlean_arg" in
    --) break ;;
    --cloud|--cloud=*) exec "$superlean_node" "$superlean_dir/lib/launch-cloud.js" cli "$@" ;;
  esac
done

if command -v claude >/dev/null 2>&1; then
  exec claude "$@"
fi

if ! command -v npx >/dev/null 2>&1; then
  echo "Superlean: install Node.js 22+ (with npm), or install claude and try again." >&2
  exit 127
fi

exec npx --yes --package=@anthropic-ai/claude-code@latest -- claude "$@"
