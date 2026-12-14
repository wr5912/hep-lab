#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
# shellcheck disable=SC1091
. "$ROOT/tools/hep-env.sh" --inherit

# 测试依赖留在隔离环境，解释器生效仍由统一环境入口负责。
test_venv="$ROOT/.hep/toolchain/venvs/pytest"
test_python="$test_venv/bin/python"
test_base="$HEP_PYTHON"
export PYTHONDONTWRITEBYTECODE=1
for path in "$ROOT/.hep" "$ROOT/.hep/toolchain" "$ROOT/.hep/toolchain/venvs" "$test_venv"; do
  [[ ! -L "$path" ]] || { echo "测试工具链目录不能是链接：$path" >&2; exit 1; }
done
if [[ -x "$test_python" ]]; then hep_env_use_python "$test_python"; fi
if [[ ! -x "$test_python" ]] || ! "$test_python" -c 'import sys, site, pip; assert sys.prefix != sys.base_prefix; assert not site.ENABLE_USER_SITE' >/dev/null 2>&1; then
  if ! "$test_base" -c 'import ensurepip, venv' >/dev/null 2>&1; then
    test_base="${HEP_LFX_PYTHON:-}"
    if [[ ! -x "$test_base" ]] || ! (unset PYTHONHOME PYTHONPATH; "$test_base" -c 'import ensurepip, venv' >/dev/null 2>&1); then
      test_base=$(hep_bootstrap_runtime python) || exit 2
    fi
  fi
  (unset PYTHONHOME PYTHONPATH; "$test_base" -m venv --clear "$test_venv")
fi
hep_env_use_python "$test_python"
"$HEP_PYTHON" -m pip install --disable-pip-version-check -r "$ROOT/tools/test/requirements.txt"
if [[ "${1:-}" == "--run" ]]; then
  shift
  [[ $# -gt 0 ]] || { echo "用法：tools/test/python.sh --run <测试命令> [参数…]" >&2; exit 2; }
  exec "$@"
fi

# 各仓单独收集，避免同名 Skill 测试模块互相覆盖。
for path in "$ROOT/.tmp" "$ROOT/.tmp/cache" "$ROOT/.tmp/cache/pytest" "$ROOT/.tmp/cache/pytest"/{home,business}; do
  [[ ! -L "$path" ]] || { echo "pytest 缓存目录不能是链接：$path" >&2; exit 1; }
done
cd "$ROOT/platform-manager-dsh-home"
"$HEP_PYTHON" -m pytest -q -o "cache_dir=$ROOT/.tmp/cache/pytest/home" skills/kev-training/scripts/tests "$@"
cd "$ROOT/manager-workspace/business-agents"
"$HEP_PYTHON" -m pytest -q -o "cache_dir=$ROOT/.tmp/cache/pytest/business" agents/security-operations-expert/tests "$@"
