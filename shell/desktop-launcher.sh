#!/bin/sh
set -eu

superlean_dir=__SUPERLEAN_DIR__
if ! command -v node >/dev/null 2>&1; then
  echo 'Superlean: install Node.js 22+ with npm and try again.' >&2
  exit 127
fi
. "$superlean_dir/defaults.sh"
. "$superlean_dir/env.sh"

superlean_login=false
if [ "${1-}" = login ]; then
  superlean_login=true
  shift
fi
if [ "$superlean_login" = true ] || [ ! -f "$superlean_dir/claude.env.sh" ]; then
  node "$superlean_dir/lib/service-login.js" "$superlean_dir"
fi
. "$superlean_dir/claude.env.sh"

# Desktop uses its own saved sign-in, rather than the CLI's credential store.
exec node "$superlean_dir/lib/launch-cloud.js" desktop "$@"
