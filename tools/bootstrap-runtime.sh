#!/usr/bin/env bash
# 只定义函数；由统一环境入口在没有兼容解释器时调用。
_HEP_BOOTSTRAP_TOOLS_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

hep_runtime_node_compatible() {
  local task_version task_major task_minor task_patch
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  task_version="$("$1" --version 2>/dev/null)" || return 1
  if [[ "$task_version" =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
    task_major=$((10#${BASH_REMATCH[1]})); task_minor=$((10#${BASH_REMATCH[2]})); task_patch=$((10#${BASH_REMATCH[3]}))
    (( task_major == 24 && (task_minor > 22 || task_minor == 22 && task_patch >= 3) ||
       task_major == 26 && (task_minor > 13 || task_minor == 13 && task_patch >= 1) || task_major > 26 ))
  else
    return 1
  fi
}

hep_runtime_python_compatible() {
  local task_version task_major task_minor
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  task_version="$(unset PYTHONHOME PYTHONPATH; "$1" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)" || return 1
  if [[ "$task_version" =~ ^([0-9]+)\.([0-9]+)$ ]]; then
    task_major="${BASH_REMATCH[1]}"; task_minor="${BASH_REMATCH[2]}"
    (( 10#$task_major > 3 || 10#$task_major == 3 && 10#$task_minor >= 10 ))
  else
    return 1
  fi
}

hep_bootstrap_runtime() (
  # 下载、解压及发布只写工作区私有缓存；不会修改调用者的环境或系统目录。
  umask 077
  local task_kind="${1:-}" task_root task_os task_machine task_arch task_prefix task_binary task_dir
  local task_version task_url task_fallback task_expected task_cache task_stamp task_work='' task_actual task_hash_tool task_tool task_old_python=''
  local task_downloaded task_verified=0 task_source=0
  local -a task_urls
  case "$task_kind" in
    node) task_prefix=NODE; task_binary=node ;;
    python) task_prefix=PYTHON; task_binary=python3 ;;
    *) printf 'hep-lab: bootstrap 仅支持 node 或 python\n' >&2; return 2 ;;
  esac
  task_root="${HEP_LAB_ROOT:-${_HEP_BOOTSTRAP_TOOLS_DIR%/tools}}"
  task_root="$(CDPATH= cd -- "$task_root" && pwd -P)" || return 1
  task_os="$(uname -s)"; task_machine="$(uname -m)"
  case "$task_os:$task_machine" in
    Linux:x86_64|Linux:amd64) task_arch=X64 ;;
    Linux:aarch64|Linux:arm64) task_arch=ARM64 ;;
    *) printf 'hep-lab: 当前环境 %s/%s 不支持自动准备解释器；请提供 Node ^24.22.3 或 >=26.13.1，以及 Python >=3.10\n' "$task_os" "$task_machine" >&2; return 1 ;;
  esac
  # 可选后备只来自当前声明文件，不继承此前 source 或调用环境的旧来源。
  unset "HEP_BOOTSTRAP_${task_prefix}_${task_arch}_FALLBACK_URL"
  . "$_HEP_BOOTSTRAP_TOOLS_DIR/bootstrap-versions.sh" || return 1
  task_tool="HEP_BOOTSTRAP_${task_prefix}_VERSION"; task_version="${!task_tool}"
  task_tool="HEP_BOOTSTRAP_${task_prefix}_${task_arch}_URL"; task_url="${!task_tool}"
  task_tool="HEP_BOOTSTRAP_${task_prefix}_${task_arch}_FALLBACK_URL"; task_fallback="${!task_tool:-}"
  task_tool="HEP_BOOTSTRAP_${task_prefix}_${task_arch}_SHA256"; task_expected="${!task_tool}"
  if [[ ! "$task_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ! "$task_expected" =~ ^[0-9a-f]{64}$ || -z "$task_url" ]]; then
    printf 'hep-lab: %s 官方发行包数据无效，请核对 tools/bootstrap-versions.sh\n' "$task_kind" >&2; return 1
  fi
  task_cache="$task_root/.hep/toolchain/$task_kind/$task_version/linux-${task_arch,,}"
  if [[ "${hep_migrate_layout:-}" = 1 && ! -e "$task_root/.hep/toolchain" && -d "$task_root/.hep/state/toolchain" ]]; then
    task_cache="$task_root/.hep/state/toolchain/$task_kind/$task_version/linux-${task_arch,,}"
  fi
  task_stamp=''
  if [ -f "$task_cache/.bootstrap-sha256" ]; then IFS= read -r task_stamp < "$task_cache/.bootstrap-sha256" || :; fi
  if [ "$task_stamp" = "$task_expected" ] && "hep_runtime_${task_kind}_compatible" "$task_cache/bin/$task_binary"; then
    printf 'hep-lab: 复用 %s %s 缓存：%s\n' "$task_kind" "$task_version" "$task_cache" >&2
    printf '%s\n' "$task_cache/bin/$task_binary"; return 0
  fi
  if [[ "$task_cache" == "$task_root/.hep/state/"* ]]; then
    echo 'hep-lab: 旧工具链不兼容，请使用兼容的 Node.js 运行迁移' >&2
    return 1
  fi
  if [ "${HEP_OFFLINE:-0}" = 1 ]; then
    printf 'hep-lab: 离线环境没有可用的 %s 缓存，请先在联网环境运行同一入口准备\n' "$task_kind" >&2; return 1
  fi
  for task_tool in mkdir mktemp tar gzip mv rm; do
    if ! command -v "$task_tool" >/dev/null 2>&1; then printf 'hep-lab: 自动准备 %s 缺少基础命令 %s\n' "$task_kind" "$task_tool" >&2; return 1; fi
  done
  if command -v sha256sum >/dev/null 2>&1; then task_hash_tool=sha256sum
  elif command -v shasum >/dev/null 2>&1; then task_hash_tool=shasum
  else printf 'hep-lab: 自动准备解释器需要 sha256sum 或 shasum\n' >&2; return 1
  fi
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    for task_tool in python3 python; do
      task_old_python="$(command -v "$task_tool" 2>/dev/null || :)"
      if [ -n "$task_old_python" ] && (unset PYTHONHOME PYTHONPATH; "$task_old_python" -c 'import sys, urllib.request; sys.exit(sys.version_info[0] != 3)' >/dev/null 2>&1); then break; fi
      task_old_python=''
    done
    if [ -z "$task_old_python" ]; then printf 'hep-lab: 下载解释器需要 curl、wget 或已有 Python 3 标准库\n' >&2; return 1; fi
  fi
  mkdir -p -- "$task_root/.hep/toolchain/$task_kind/$task_version" || return 1
  for task_dir in "$task_root/.tmp" "$task_root/.tmp/work"; do
    [ ! -L "$task_dir" ] && mkdir -p -m 700 -- "$task_dir" || return 1
  done
  task_work="$(mktemp -d "$task_root/.tmp/work/bootstrap-$task_kind.XXXXXX")" || return 1
  trap 'rm -rf -- "$task_work"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  task_urls=("$task_url")
  if [ -n "$task_fallback" ] && [ "$task_fallback" != "$task_url" ]; then task_urls+=("$task_fallback"); fi
  for task_url in "${task_urls[@]}"; do
    task_source=$((task_source + 1))
    printf 'hep-lab: 正在下载 %s %s 到工作区缓存（来源 %s/%s）\n' "$task_kind" "$task_version" "$task_source" "${#task_urls[@]}" >&2
    rm -f -- "$task_work/archive.tar.gz" || return 1
    task_downloaded=0
    if command -v curl >/dev/null 2>&1; then
      if curl --fail --location --progress-bar --show-error --retry 2 --connect-timeout 15 --max-time 900 --output "$task_work/archive.tar.gz" "$task_url"; then task_downloaded=1; fi
    elif command -v wget >/dev/null 2>&1; then
      if wget --progress=dot:giga --tries=3 --timeout=60 --output-document="$task_work/archive.tar.gz" "$task_url"; then task_downloaded=1; fi
    else
      if (unset PYTHONHOME PYTHONPATH; "$task_old_python" -c 'import sys, time, urllib.request
with urllib.request.urlopen(sys.argv[1], timeout=60) as response:
    with open(sys.argv[2], "wb") as destination:
        total = int(response.headers.get("Content-Length", "0"))
        size = 0
        last = 0
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk: break
            destination.write(chunk)
            size += len(chunk)
            now = time.monotonic()
            if now - last >= 1:
                print("hep-lab: 已下载 %d MiB%s" % (size // (1024 * 1024), " / %d MiB" % (total // (1024 * 1024)) if total else ""), file=sys.stderr, flush=True)
                last = now
        print("hep-lab: 下载完成，%d 字节" % size, file=sys.stderr, flush=True)' "$task_url" "$task_work/archive.tar.gz"); then task_downloaded=1; fi
    fi
    if [ "$task_downloaded" = 1 ]; then
      printf 'hep-lab: 正在校验 %s 下载摘要\n' "$task_kind" >&2
      if [ "$task_hash_tool" = sha256sum ]; then task_actual="$(sha256sum "$task_work/archive.tar.gz")" || return 1
      else task_actual="$(shasum -a 256 "$task_work/archive.tar.gz")" || return 1
      fi
      task_actual="${task_actual%% *}"
      if [ "$task_actual" = "$task_expected" ]; then task_verified=1; break; fi
      printf 'hep-lab: %s 发行包 SHA256 不匹配；未使用此下载内容\n' "$task_kind" >&2
    else
      printf 'hep-lab: 下载 %s 失败，请核对网络与发行包地址\n' "$task_kind" >&2
    fi
    if [ "$task_source" -lt "${#task_urls[@]}" ]; then printf 'hep-lab: 正在尝试 %s 后备来源\n' "$task_kind" >&2; fi
  done
  if [ "$task_verified" != 1 ]; then printf 'hep-lab: %s 所有声明来源均未通过下载与摘要校验；缓存未发布，可重新运行\n' "$task_kind" >&2; return 1; fi
  mkdir -- "$task_work/install" || return 1
  printf 'hep-lab: 正在解压并验证 %s %s\n' "$task_kind" "$task_version" >&2
  tar -xzf "$task_work/archive.tar.gz" --strip-components=1 -C "$task_work/install" || { printf 'hep-lab: %s 发行包解压失败；缓存未发布，可重新运行\n' "$task_kind" >&2; return 1; }
  if ! "hep_runtime_${task_kind}_compatible" "$task_work/install/bin/$task_binary"; then
    printf 'hep-lab: %s 发行包中的解释器不可运行或版本不兼容；缓存未发布\n' "$task_kind" >&2; return 1
  fi
  printf '%s\n' "$task_expected" > "$task_work/install/.bootstrap-sha256" || { printf 'hep-lab: 写入 %s 缓存凭据失败；缓存未发布\n' "$task_kind" >&2; return 1; }
  if [ -e "$task_cache" ] || [ -L "$task_cache" ]; then mv -T -- "$task_cache" "$task_work/previous" || return 1; fi
  if ! mv -T -- "$task_work/install" "$task_cache"; then
    if [ -e "$task_work/previous" ] && [ ! -e "$task_cache" ]; then mv -T -- "$task_work/previous" "$task_cache" || :; fi
    printf 'hep-lab: 发布 %s 缓存失败，可重新运行\n' "$task_kind" >&2; return 1
  fi
  printf 'hep-lab: %s %s 已准备完成\n' "$task_kind" "$task_version" >&2
  printf '%s\n' "$task_cache/bin/$task_binary"
)
