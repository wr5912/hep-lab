#!/usr/bin/env bash

# hep-lab 控制入口与平台安装入口共用的运行时环境合同。
# 调用方应先 source 本文件，再执行 Node、Python 或 pnpm 命令。
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo '请使用 source ./tools/hep-env.sh [--proxy <http://代理地址:端口>]，使设置对当前 shell 生效' >&2
  exit 2
fi
hep_env_absolute() {
  case "$1" in
    ''|/*) printf '%s\n' "$1" ;;
    '~') printf '%s\n' "$HOME" ;;
    '~/'*) printf '%s/%s\n' "$HOME" "${1#??}" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}
hep_env_use_python() {
  local selected_python
  selected_python=$(hep_env_absolute "$1")
  if [ ! -f "$selected_python" ] || [ ! -x "$selected_python" ]; then
    echo "hep-lab: Python 文件不可执行：$selected_python" >&2
    return 2
  fi
  if [ -f "$(dirname -- "$selected_python")/../pyvenv.cfg" ]; then
    unset PYTHONHOME PYTHONPATH
  fi
  case "$selected_python" in
    "$HEP_LAB_ROOT"/.local/toolchain/python/*) unset PYTHONHOME PYTHONPATH ;;
  esac
  if ! "$selected_python" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
    echo "hep-lab: HEP_PYTHON 必须是 Python 3.10 或更新版本：$selected_python" >&2
    return 2
  fi
  export HEP_PYTHON="$selected_python" HARNESS_PYTHON="$selected_python"
  export PATH="$(dirname -- "$selected_python"):$PATH"
}
HEP_LAB_ROOT=${HEP_LAB_ROOT:-$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)}
HEP_LAB_ROOT=$(hep_env_absolute "$HEP_LAB_ROOT")
export HEP_LAB_ROOT

# 源码工作区的程序根和数据根随工具链一起生效；安装包由其 bin/hep-env.sh 提供固定定位。
if [ -z "${HARNESS_PROGRAM_ROOT:-}" ]; then HARNESS_PROGRAM_ROOT="$HEP_LAB_ROOT/harness-engineering-platform"; fi
if [ -z "${HARNESS_ASSET_ROOT:-}" ] && [ -d "$HEP_LAB_ROOT/manager-workspace/harness-engineering-platform-data" ]; then
  HARNESS_ASSET_ROOT="$HEP_LAB_ROOT/manager-workspace/harness-engineering-platform-data"
fi
if [ -z "${HARNESS_MANAGER_DSH_HOME:-}" ] && [ -d "$HEP_LAB_ROOT/platform-manager-dsh-home" ]; then
  HARNESS_MANAGER_DSH_HOME="$HEP_LAB_ROOT/platform-manager-dsh-home"
fi
HARNESS_PROGRAM_ROOT=$(hep_env_absolute "$HARNESS_PROGRAM_ROOT")
HARNESS_ASSET_ROOT=$(hep_env_absolute "${HARNESS_ASSET_ROOT:-}")
HARNESS_MANAGER_DSH_HOME=$(hep_env_absolute "${HARNESS_MANAGER_DSH_HOME:-}")
export HARNESS_PROGRAM_ROOT HARNESS_ASSET_ROOT HARNESS_MANAGER_DSH_HOME HEP_PROGRAM_ROOT="$HARNESS_PROGRAM_ROOT" HEP_ASSET_ROOT="${HARNESS_ASSET_ROOT:-}"

if [ -n "${HARNESS_PROGRAM_ROOT:-}" ] && [ -f "$HARNESS_PROGRAM_ROOT/bin/hep-env.sh" ]; then
  # 安装包生成的环境文件拥有目标机内的 Node/Python/PYTHONHOME 等路径。
  # HEP_ROOT 只作为平台脚本内部变量存在，避免污染控制仓路径语义。
  HEP_ROOT="$HARNESS_PROGRAM_ROOT"
  export HEP_ROOT
  . "$HARNESS_PROGRAM_ROOT/bin/hep-env.sh" --inherit
fi

. "$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/bootstrap-runtime.sh"

if [ -z "${HEP_NODE:-}" ] && [ -n "${HARNESS_NODE:-}" ]; then HEP_NODE=$HARNESS_NODE; fi
if [ -n "${HEP_NODE:-}" ]; then
  [ -f "$HEP_NODE" ] && [ -x "$HEP_NODE" ] || { echo "hep-lab: HEP_NODE 指向的文件不可执行：$HEP_NODE" >&2; return 2 2>/dev/null || exit 2; }
else
  HEP_NODE=$(command -v node || true)
  if ! hep_runtime_node_compatible "$HEP_NODE"; then
    HEP_NODE=$(hep_bootstrap_runtime node) || { return 2 2>/dev/null || exit 2; }
  fi
fi
if [ -z "${HEP_NODE:-}" ] || [ ! -x "$HEP_NODE" ]; then
  echo "hep-lab: 找不到可执行 Node.js；请设置 HEP_NODE 指向 Node 24.9 或更新版本" >&2
  return 2 2>/dev/null || exit 2
fi
HEP_NODE=$(hep_env_absolute "$HEP_NODE")
if ! hep_runtime_node_compatible "$HEP_NODE"; then
  echo "hep-lab: HEP_NODE 必须是 Node.js 24.9 或更新版本：$HEP_NODE" >&2
  return 2 2>/dev/null || exit 2
fi

if [ -n "${HARNESS_PYTHON:-}" ] && [ -z "${HEP_PYTHON:-}" ]; then HEP_PYTHON=$HARNESS_PYTHON; fi
if [ -n "${HEP_PYTHON:-}" ]; then
  [ -f "$HEP_PYTHON" ] && [ -x "$HEP_PYTHON" ] || { echo "hep-lab: HEP_PYTHON 指向的文件不可执行：$HEP_PYTHON" >&2; return 2 2>/dev/null || exit 2; }
else
  for hep_python_command in python3 python3.14 python3.13 python3.12 python3.11 python3.10; do
    hep_python_candidate=$(command -v "$hep_python_command" || true)
    if hep_runtime_python_compatible "$hep_python_candidate"; then
      # 基础解释器的跨目录别名会让 venv 记录错误的 home；原生 venv 保留自身路径。
      HEP_PYTHON=$(unset PYTHONHOME PYTHONPATH; "$hep_python_candidate" -c 'import os, sys; print(sys.executable if sys.prefix != sys.base_prefix else os.path.realpath(sys.executable))')
      break
    fi
  done
  unset hep_python_command hep_python_candidate
  if [ -z "${HEP_PYTHON:-}" ]; then
    HEP_PYTHON=$(hep_bootstrap_runtime python) || { return 2 2>/dev/null || exit 2; }
  fi
fi
if [ -z "${HEP_PYTHON:-}" ] || [ ! -x "$HEP_PYTHON" ]; then
  echo "hep-lab: 找不到可执行 Python；请设置 HEP_PYTHON/HARNESS_PYTHON 指向 Python 3.10 或更新版本" >&2
  return 2 2>/dev/null || exit 2
fi
if ! hep_env_use_python "$HEP_PYTHON"; then
  return 2 2>/dev/null || exit 2
fi

if [ -n "${HEP_PNPM:-}" ]; then
  [ -f "$HEP_PNPM" ] && [ -x "$HEP_PNPM" ] || { echo "hep-lab: HEP_PNPM 指向的文件不可执行：$HEP_PNPM" >&2; return 2 2>/dev/null || exit 2; }
else
  HEP_PNPM=$(command -v pnpm || true)
fi
HEP_PNPM=$(hep_env_absolute "${HEP_PNPM:-}")

export HEP_NODE HEP_PYTHON
export HARNESS_NODE="$HEP_NODE"
export HARNESS_PYTHON="$HEP_PYTHON"
if [ -n "${HEP_PNPM:-}" ] && [ -x "$HEP_PNPM" ]; then export HEP_PNPM; fi
export HEP_ENV_ACTIVE=1 HEP_ENV_VERSION=1
export PATH="$(dirname "$HEP_NODE"):$(dirname "$HEP_PYTHON")${HEP_PNPM:+:$(dirname "$HEP_PNPM")}:$PATH"
if [ -f "$HARNESS_PROGRAM_ROOT/platform/runtime-env.sh" ]; then
  . "$HARNESS_PROGRAM_ROOT/platform/runtime-env.sh" || return 2
  hep_env_proxy "$@" || return 2
fi
