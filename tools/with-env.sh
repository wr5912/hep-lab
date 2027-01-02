#!/usr/bin/env bash
set -euo pipefail

tools_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
. "$tools_dir/hep-env.sh" --inherit

if [ "$#" -eq 0 ]; then
  echo "用法：tools/with-env.sh <命令> [参数…]" >&2
  exit 2
fi
case "$1" in
  node) set -- "$HEP_NODE" "${@:2}" ;;
  python|python3) set -- "$HEP_PYTHON" "${@:2}" ;;
  pnpm) [ -n "${HEP_PNPM:-}" ] || { echo "hep-lab: 未找到已生效的 pnpm" >&2; exit 2; }; set -- "$HEP_PNPM" "${@:2}" ;;
  dsh) [ -n "${HEP_DSH:-}" ] || { echo "hep-lab: 未找到已生效的 DSH" >&2; exit 2; }; set -- "$HEP_DSH" "${@:2}" ;;
esac
if declare -F hep_command_storage >/dev/null; then
  hep_owner="$(git rev-parse --show-toplevel 2>/dev/null || printf '%s\n' "$HEP_LAB_ROOT")"
  hep_command_storage "$hep_owner"
fi
exec "$@"
