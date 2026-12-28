#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# shellcheck disable=SC1091
. "$ROOT/tools/hep-env.sh" --inherit
if declare -F hep_command_storage >/dev/null; then
  hep_command_storage "$ROOT"
else
  mkdir -p "$ROOT/.tmp/work"
  export TMPDIR="$ROOT/.tmp/work"
fi

# 测试依赖留在隔离环境，解释器生效仍由统一环境入口负责。
test_python="$ROOT/.hep/toolchain/venvs/pytest/bin/python"
test_base="$HEP_PYTHON"
export PYTHONDONTWRITEBYTECODE=1
if [[ -x "$test_python" ]]; then hep_env_use_python "$test_python"; fi
if [[ ! -x "$test_python" ]] || ! "$test_python" -c 'import sys, site, pip; assert sys.prefix != sys.base_prefix; assert not site.ENABLE_USER_SITE' >/dev/null 2>&1; then
  if ! "$test_base" -c 'import ensurepip, venv' >/dev/null 2>&1; then
    test_base="${HEP_LFX_PYTHON:-}"
    if [[ ! -x "$test_base" ]] || ! (unset PYTHONHOME PYTHONPATH; "$test_base" -c 'import ensurepip, venv' >/dev/null 2>&1); then
      test_base=$(hep_bootstrap_runtime python) || exit 2
    fi
  fi
  (unset PYTHONHOME PYTHONPATH; "$test_base" -m venv --clear "$ROOT/.hep/toolchain/venvs/pytest")
fi
hep_env_use_python "$test_python"
"$HEP_PYTHON" -m pip install --disable-pip-version-check -r "$ROOT/tests/requirements.txt"
if [[ "${1:-}" == "--run" ]]; then
  shift
  [[ $# -gt 0 ]] || { echo "用法：tests/python.sh --run <测试命令> [参数…]" >&2; exit 2; }
  exec "$@"
fi

lfx_python=
if [[ "${1:-}" == "--lfx-python" ]]; then
  [[ $# -ge 2 && -x "$2" ]] || { echo "用法：tests/python.sh [--lfx-python <已安装锁定 LFX 的 Python>] [pytest 参数…]" >&2; exit 2; }
  lfx_python="$(CDPATH= cd -- "$(dirname -- "$2")" && pwd -P)/$(basename -- "$2")"
  shift 2
fi

for path in "$ROOT/.tmp" "$ROOT/.tmp/cache" "$ROOT/.tmp/cache/pytest" "$ROOT/.tmp/cache/pytest"/{default,business}; do
  [[ ! -L "$path" ]] || { echo "pytest 缓存目录不能是链接：$path" >&2; exit 1; }
done

# 各仓单独收集，避免同名 Skill 测试模块互相覆盖。
cd "$ROOT"
cache="$ROOT/.tmp/cache/pytest/default"
"$HEP_PYTHON" -m pytest -q -o "cache_dir=$cache" tests "$@"
cd "$ROOT/manager-workspace/business-agents"
cache="$ROOT/.tmp/cache/pytest/business"
"$HEP_PYTHON" -m pytest -q -o "cache_dir=$cache" tools agents/security-operations-expert/tests "$@"

# 常规 LFX 原生测试由 Node 套件执行，显式指定解释器时也可随本入口执行。
if [[ -n "$lfx_python" ]]; then
  HEP_LFX_PYTHON="$lfx_python" "$ROOT/harness-engineering-platform/scripts/test/run" test-lfx-native
fi
