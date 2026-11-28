#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
VPX="$ROOT/node_modules/.bin/vpx"
if [ ! -x "$VPX" ]; then
  echo "missing_vpx: 请先在 $ROOT 运行 pnpm install --frozen-lockfile --ignore-scripts" >&2
  exit 2
fi
exec "$VPX" "$ROOT/packages/cli/src/index.ts" install-global "$@"
