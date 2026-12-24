#!/usr/bin/env bash

# hep-lab 控制入口与平台安装入口共用的运行时环境合同。
# 调用方应先 source 本文件，再执行 Node、Python 或 pnpm 命令。
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo '请使用 source ./tools/hep-env.sh [--proxy <http://代理地址:端口>]，使设置对当前 shell 生效' >&2
  exit 2
fi
hep_env_tool_scope=
if [ "${1:-}" = --node-only ]; then
  hep_env_tool_scope=--node-only
  shift
fi
hep_env_absolute() {
  case "$1" in
    ''|/*) printf '%s\n' "$1" ;;
    '~') printf '%s\n' "$HOME" ;;
    '~/'*) printf '%s/%s\n' "$HOME" "${1#??}" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

# 首次下载发生在 Node 与程序仓就绪前；这里只用 Bash 应用同一代理选择。
hep_env_prepare_download() {
  local selected=${HEP_DOWNLOAD_PROXY:-} bypass='' item
  local -a bypass_items
  case "$#:${1:-}" in
    0:) selected= ;;
    1:--inherit) ;;
    1:--help|1:-h)
      echo '用法：source tools/hep-env.sh [--proxy <http://代理地址:端口>]' >&2
      return 0 ;;
    1:http://*|1:https://*) selected=$1 ;;
    2:--proxy) selected=$2 ;;
    *) echo 'hep-env: 用法：source tools/hep-env.sh [--proxy <http://代理地址:端口>]' >&2; return 2 ;;
  esac
  case "$selected" in
    '') if [ "${1:-}" = --proxy ]; then echo 'hep-env: --proxy 需要代理地址' >&2; return 2; fi ;;
    http://?*|https://?*) ;;
    *) echo 'hep-env: 代理地址必须是完整的 HTTP/HTTPS 代理 URL' >&2; return 2 ;;
  esac
  export HEP_DOWNLOAD_PROXY=$selected
  unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY NODE_USE_ENV_PROXY
  if [ -n "$selected" ]; then
    export http_proxy="$selected" https_proxy="$selected" HTTP_PROXY="$selected" HTTPS_PROXY="$selected"
    export all_proxy="$selected" ALL_PROXY="$selected" NODE_USE_ENV_PROXY=1
    IFS=, read -r -a bypass_items <<< "${NO_PROXY:-},${no_proxy:-},localhost,127.0.0.1,::1"
    for item in "${bypass_items[@]}"; do
      [ -n "$item" ] || continue
      case ",$bypass," in *",$item,"*) ;; *) bypass="${bypass:+$bypass,}$item" ;; esac
    done
    NO_PROXY=$bypass
    export NO_PROXY no_proxy="$NO_PROXY"
  fi
}
hep_env_prepare_download "$@" || return 2

hep_env_use_python() {
  local selected_python tool_path
  selected_python=$(hep_env_absolute "$1")
  if [ ! -f "$selected_python" ] || [ ! -x "$selected_python" ]; then
    echo "hep-lab: Python 文件不可执行：$selected_python" >&2
    return 2
  fi
  if [ -f "$(dirname -- "$selected_python")/../pyvenv.cfg" ]; then
    unset PYTHONHOME PYTHONPATH
  fi
  case "$selected_python" in
    "$HEP_LAB_ROOT"/.hep/toolchain/python/*) unset PYTHONHOME PYTHONPATH ;;
  esac
  if ! "$selected_python" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
    echo "hep-lab: HEP_PYTHON 必须是 Python 3.10 或更新版本：$selected_python" >&2
    return 2
  fi
  export HEP_PYTHON="$selected_python" HARNESS_PYTHON="$selected_python"
  tool_path="${HEP_NODE:+$(dirname -- "$HEP_NODE"):}${HEP_PNPM:+$(dirname -- "$HEP_PNPM"):}"
  export PATH="$tool_path$(dirname -- "$selected_python"):$PATH"
}
HEP_LAB_ROOT=${HEP_LAB_ROOT:-$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)}
HEP_LAB_ROOT=$(hep_env_absolute "$HEP_LAB_ROOT")
export HEP_LAB_ROOT

# 源码工作区的程序根和数据根随工具链一起生效。安装包通过程序仓 .hep/toolchain/installed/bin/hep-env.sh 定位。
if [ -z "${HARNESS_PROGRAM_ROOT:-}" ]; then HARNESS_PROGRAM_ROOT="$HEP_LAB_ROOT/harness-engineering-platform"; fi
if [ -z "${HARNESS_ASSET_ROOT:-}" ] && [ ! -f "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/tool-env.sh" ] && [ -d "$HEP_LAB_ROOT/manager-workspace/harness-engineering-platform-data" ]; then
  if [ -f "$HEP_LAB_ROOT/.hep/sources.json" ] && grep -Eq '"directory_layout_version"[[:space:]]*:[[:space:]]*3([[:space:],}]|$)' "$HEP_LAB_ROOT/.hep/sources.json"; then
    echo "hep-lab: 分离布局缺少程序仓环境入口，请先恢复程序仓和独立数据根" >&2
    return 2
  fi
  HARNESS_ASSET_ROOT="$HEP_LAB_ROOT/manager-workspace/harness-engineering-platform-data"
fi
if [ -z "${HARNESS_MANAGER_DSH_HOME:-}" ] && [ -d "$HEP_LAB_ROOT/platform-manager-dsh-home" ]; then
  HARNESS_MANAGER_DSH_HOME="$HEP_LAB_ROOT/platform-manager-dsh-home"
fi
HARNESS_PROGRAM_ROOT=$(hep_env_absolute "$HARNESS_PROGRAM_ROOT")
HARNESS_ASSET_ROOT=$(hep_env_absolute "${HARNESS_ASSET_ROOT:-}")
HARNESS_MANAGER_DSH_HOME=$(hep_env_absolute "${HARNESS_MANAGER_DSH_HOME:-}")
export HARNESS_PROGRAM_ROOT HARNESS_ASSET_ROOT HARNESS_MANAGER_DSH_HOME HEP_PROGRAM_ROOT="$HARNESS_PROGRAM_ROOT" HEP_ASSET_ROOT="${HARNESS_ASSET_ROOT:-}"

. "$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/bootstrap-runtime.sh"
if [ -f "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/tool-env.sh" ] && [ -f "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/runtime-env.sh" ]; then
  # 程序仓就绪后，共用与平台和业务相同的解释器、DSH 及下载源选择。
  . "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/tool-env.sh" "${hep_env_tool_scope:-all}" || return 2
  unset hep_env_tool_scope
  hep_env_proxy "$@" || return 2
  return 0
fi

# 工作区首次初始化前仅准备控制仓所需的解释器。
if [ -f "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/interpreters.sh" ]; then
  . "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/interpreters.sh"
fi

if [ -z "${HEP_NODE:-}" ] && [ -n "${HARNESS_NODE:-}" ]; then HEP_NODE=$HARNESS_NODE; fi
if [ -n "${HEP_NODE:-}" ]; then
  [ -f "$HEP_NODE" ] && [ -x "$HEP_NODE" ] || { echo "hep-lab: HEP_NODE 指向的文件不可执行：$HEP_NODE" >&2; return 2 2>/dev/null || exit 2; }
else
  if command -v hep_find_interpreter >/dev/null 2>&1; then
    HEP_NODE=$(hep_find_interpreter node || true)
  else
    HEP_NODE=$(command -v node || true)
  fi
  if ! hep_runtime_node_compatible "$HEP_NODE"; then
    HEP_NODE=$(hep_bootstrap_runtime node) || { return 2 2>/dev/null || exit 2; }
  fi
fi
if [ -z "${HEP_NODE:-}" ] || [ ! -x "$HEP_NODE" ]; then
  echo "hep-lab: 找不到可执行 Node.js；请设置 HEP_NODE 指向 Node ^24.22.3 或 >=26.13.1" >&2
  return 2 2>/dev/null || exit 2
fi
HEP_NODE=$(hep_env_absolute "$HEP_NODE")
if ! hep_runtime_node_compatible "$HEP_NODE"; then
  echo "hep-lab: HEP_NODE 必须是 Node.js ^24.22.3 或 >=26.13.1：$HEP_NODE" >&2
  return 2 2>/dev/null || exit 2
fi
if [ -n "${HEP_DOWNLOAD_PROXY:-}" ]; then
  "$HEP_NODE" -e 'try { const u=new URL(process.env.HEP_DOWNLOAD_PROXY); if (!["http:","https:"].includes(u.protocol)||!u.hostname) throw Error(); } catch { console.error("hep-env: 代理地址必须是完整的 HTTP/HTTPS 代理 URL"); process.exit(2); }' || return 2
fi

if [ -z "$hep_env_tool_scope" ]; then
  if [ -n "${HARNESS_PYTHON:-}" ] && [ -z "${HEP_PYTHON:-}" ]; then HEP_PYTHON=$HARNESS_PYTHON; fi
  if [ -n "${HEP_PYTHON:-}" ]; then
    [ -f "$HEP_PYTHON" ] && [ -x "$HEP_PYTHON" ] || { echo "hep-lab: HEP_PYTHON 指向的文件不可执行：$HEP_PYTHON" >&2; return 2 2>/dev/null || exit 2; }
  else
    if command -v hep_find_interpreter >/dev/null 2>&1; then
      HEP_PYTHON=$(hep_find_interpreter python3 || true)
    else
    case "$(uname -m)" in aarch64|arm64) hep_python_arch=arm64 ;; *) hep_python_arch=amd64 ;; esac
    for hep_python_command in \
      "$HARNESS_PROGRAM_ROOT/runtime/python/bin/python3" \
      "$HARNESS_PROGRAM_ROOT/.hep/state/lfx-runtime/$hep_python_arch/python/bin/python3" \
      "$HARNESS_PROGRAM_ROOT/.hep/state/deploy-platform-assets/$hep_python_arch/python/bin/python3" \
      python3 python3.14 python3.13 python3.12 python3.11 python3.10; do
      case "$hep_python_command" in /*) hep_python_candidate=$hep_python_command ;; *) hep_python_candidate=$(command -v "$hep_python_command" || true) ;; esac
      if hep_runtime_python_compatible "$hep_python_candidate"; then
        # 基础解释器的跨目录别名会让 venv 记录错误的 home；原生 venv 保留自身路径。
        HEP_PYTHON=$(unset PYTHONHOME PYTHONPATH; "$hep_python_candidate" -c 'import os, sys; print(sys.executable if sys.prefix != sys.base_prefix else os.path.realpath(sys.executable))')
        break
      fi
    done
    unset hep_python_command hep_python_candidate hep_python_arch
    fi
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
fi

if [ -n "${HEP_PNPM:-}" ] && [ "$HEP_PNPM" -ef "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin/pnpm" ]; then
  unset HEP_PNPM
fi
if [ -n "${HEP_PNPM:-}" ]; then
  [ -f "$HEP_PNPM" ] && [ -x "$HEP_PNPM" ] || { echo "hep-lab: HEP_PNPM 指向的文件不可执行：$HEP_PNPM" >&2; return 2 2>/dev/null || exit 2; }
else
  HEP_PNPM="$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/pnpm/bin/pnpm"
  if { [ ! -x "$HEP_PNPM" ] || [ "$HEP_PNPM" -ef "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin/pnpm" ]; } && [ -f "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/build/build-env.mts" ]; then
    HEP_PNPM=$(HEP_NODE="$HEP_NODE" PATH="$(dirname -- "$HEP_NODE"):$PATH" "$HEP_NODE" --input-type=module -e '
      const { pathToFileURL } = await import("node:url")
      const { preparedPnpm, preparedNativePnpm } = await import(pathToFileURL(process.argv[1]))
      process.stdout.write(preparedPnpm?.(process.argv[2]) ?? preparedNativePnpm?.(process.argv[2]) ?? "")
    ' "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/build/build-env.mts" "$HARNESS_PROGRAM_ROOT")
  fi
  if [ ! -x "$HEP_PNPM" ]; then HEP_PNPM=$(command -v pnpm || true); fi
  if [ -n "$HEP_PNPM" ] && [ "$HEP_PNPM" -ef "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/bin/pnpm" ]; then HEP_PNPM=; fi
fi
HEP_PNPM=$(hep_env_absolute "${HEP_PNPM:-}")

export HEP_NODE HARNESS_NODE="$HEP_NODE"
if [ -z "$hep_env_tool_scope" ]; then export HEP_PYTHON HARNESS_PYTHON="$HEP_PYTHON"; fi
if [ -n "${HEP_PNPM:-}" ] && [ -x "$HEP_PNPM" ]; then export HEP_PNPM; fi
hash -r 2>/dev/null || true
export HEP_ENV_ACTIVE=1 HEP_ENV_VERSION=1
hep_env_python_path=
if [ -z "$hep_env_tool_scope" ] && [ -n "${HEP_PYTHON:-}" ]; then hep_env_python_path=":$(dirname "$HEP_PYTHON")"; fi
export PATH="$(dirname "$HEP_NODE")$hep_env_python_path${HEP_PNPM:+:$(dirname "$HEP_PNPM")}:$PATH"
if [ -f "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/runtime-env.sh" ]; then
  . "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/runtime-env.sh" "$hep_env_tool_scope" || return 2
  hep_env_proxy "$@" || return 2
elif [ "${1:-}" != --inherit ]; then
  if [ -n "${HEP_DOWNLOAD_PROXY:-}" ]; then
    "$HEP_NODE" -e 'const url=new URL(process.env.HEP_DOWNLOAD_PROXY); console.error(`[hep-env] 下载代理：已开启（${url.protocol}//${url.host}）；HTTP/HTTPS 共用，平台与智能体运行直连`);'
  else
    echo '[hep-env] 下载代理：已关闭；平台与智能体运行直连' >&2
  fi
fi
unset hep_env_tool_scope hep_env_python_path
