#!/bin/sh
set -eu

superlean_dir=__SUPERLEAN_DIR__
superlean_node=__SUPERLEAN_NODE__
if [ ! -x "$superlean_node" ]; then
  superlean_node=$(command -v node || true)
fi
if [ -z "$superlean_node" ]; then
  echo 'Superlean: install Node.js 22+ with npm and try again.' >&2
  exit 127
fi
. "$superlean_dir/defaults.sh"
. "$superlean_dir/env.sh"

# Local cleanup must also work when Superlean is signed out.
case "${1-}" in
  --remove-ca|--forget-environment)
    exec "$superlean_node" "$superlean_dir/lib/launch-cloud.js" desktop "$@"
    ;;
esac

superlean_login=false
if [ "${1-}" = login ]; then
  superlean_login=true
  shift
fi
if [ "$superlean_login" = true ] || [ ! -f "$superlean_dir/claude.env.sh" ]; then
  "$superlean_node" "$superlean_dir/lib/service-login.js" "$superlean_dir"
fi
superlean_local_mode=known # claude.env.sh asks for it; Desktop goes through our server
. "$superlean_dir/claude.env.sh"

# Desktop uses its own saved sign-in, rather than the CLI's credential store.
exec "$superlean_node" "$superlean_dir/lib/launch-cloud.js" desktop "$@"
