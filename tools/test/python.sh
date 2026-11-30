#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
# shellcheck disable=SC1091
. "$ROOT/tools/hep-env.sh" --inherit

# 测试依赖留在隔离环境，解释器生效仍由统一环境入口负责。
test_python="$ROOT/.local/pytest/bin/python"
test_base="$HEP_PYTHON"
if [[ -x "$test_python" ]]; then hep_env_use_python "$test_python"; fi
if [[ ! -x "$test_python" ]] || ! "$test_python" -c 'import sys, site, pip; assert sys.prefix != sys.base_prefix; assert not site.ENABLE_USER_SITE' >/dev/null 2>&1; then
  if ! "$test_base" -c 'import ensurepip, venv' >/dev/null 2>&1; then
    test_base="${HEP_LFX_PYTHON:-}"
    if [[ ! -x "$test_base" ]] || ! (unset PYTHONHOME PYTHONPATH; "$test_base" -c 'import ensurepip, venv' >/dev/null 2>&1); then
      test_base=$(hep_bootstrap_runtime python) || exit 2
    fi
  fi
  (unset PYTHONHOME PYTHONPATH; "$test_base" -m venv --clear "$ROOT/.local/pytest")
fi
hep_env_use_python "$test_python"
"$HEP_PYTHON" -m pip install --disable-pip-version-check -r "$ROOT/tools/test/requirements.txt"
if [[ "${1:-}" == "--run" ]]; then
  shift
  [[ $# -gt 0 ]] || { echo "用法：tools/test/python.sh --run <测试命令> [参数…]" >&2; exit 2; }
  exec "$@"
fi

DEFAULT_LFX_PYTHON="$ROOT/.local/pytest-lfx/bin/python"
LFX_PYTHON="$DEFAULT_LFX_PYTHON"
if [[ "${1:-}" == "--lfx-python" ]]; then
  [[ $# -ge 2 ]] || { echo "用法：tools/test/python.sh [--lfx-python <已安装 LFX 和 pytest 的 Python>] [pytest 参数…]" >&2; exit 2; }
  LFX_PYTHON="$2"
  shift 2
fi
if [[ ! -x "$LFX_PYTHON" && "$LFX_PYTHON" == "$DEFAULT_LFX_PYTHON" ]]; then
  case "$("$HEP_NODE" -p 'process.arch')" in
    x64) runtime_arch=amd64 ;;
    arm64) runtime_arch=arm64 ;;
    *) echo "pytest: 当前架构没有已声明的 LFX Runtime" >&2; exit 2 ;;
  esac
  runtime_python="${HEP_LFX_PYTHON:-$ROOT/harness-engineering-platform/.local/deploy-platform-assets/$runtime_arch/python/bin/python3}"
  if [[ ! -x "$runtime_python" ]]; then
    echo "pytest: 缺少 LFX Runtime：$runtime_python；请先运行 tools/hep-lab platform deploy lfx-prepare，或用 --lfx-python 指定已安装锁定 LFX 和 pytest 的 Python。" >&2
    exit 2
  fi
  "$runtime_python" -m venv --system-site-packages "$(dirname -- "$LFX_PYTHON")/.."
  "$LFX_PYTHON" -m pip install -r "$ROOT/tools/test/requirements.txt"
fi
if [[ ! -x "$LFX_PYTHON" ]]; then
  echo "pytest: LFX 测试解释器不可执行：$LFX_PYTHON" >&2
  exit 2
fi
LFX_PYTHON="$(CDPATH= cd -- "$(dirname -- "$LFX_PYTHON")" && pwd -P)/$(basename -- "$LFX_PYTHON")"

# 各仓单独收集，避免同名 Skill 测试模块互相覆盖。
"$ROOT/harness-engineering-platform/platform/test.sh" test-python "$@"
cd "$ROOT/platform-manager-dsh-home"
"$HEP_PYTHON" -m pytest -q tests "$@"
"$HEP_PYTHON" -m pytest -q .agents/skills/kev-training/scripts/tests "$@"
"$HEP_PYTHON" -m pytest -q .agents/skills/reviewing-agent-skills/tests "$@"
cd "$ROOT/manager-workspace/harness-engineering-platform-data"
"$HEP_PYTHON" -m pytest -q mcp/tests "$@"
cd "$ROOT/manager-workspace/business-agents"
"$HEP_PYTHON" -m pytest -q tools agents/security-operations-expert/tests "$@"
cd "$ROOT/harness-engineering-platform/platform/mcp/lfx"
"$LFX_PYTHON" -m pytest -q test_runtime.py \
  "$ROOT/manager-workspace/harness-engineering-platform-data/mcp/compositions/asset-discovery/tests/test_lfx.py" "$@"
