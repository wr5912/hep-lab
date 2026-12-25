#!/usr/bin/env bash
set -euo pipefail

version=2.108.0
case "$(uname -m)" in
  x86_64) arch=amd64; digest=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e ;;
  aarch64|arm64) arch=arm64; digest=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02 ;;
  *) echo '插件发布工具链仅支持 Linux amd64 和 arm64' >&2; exit 1 ;;
esac

directory=${1:-"$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.hep/toolchain/gh/$version"}
if [[ ! -x "$directory/gh" ]]; then
  mkdir -p -- "$directory"
  tmp=$(mktemp -d "$directory/.install.XXXXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  archive="gh_${version}_linux_$arch"
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 15 --max-time 180 \
    "https://github.com/cli/cli/releases/download/v$version/$archive.tar.gz" -o "$tmp/gh.tar.gz"
  printf '%s  %s\n' "$digest" "$tmp/gh.tar.gz" | sha256sum --check --status
  tar -xOzf "$tmp/gh.tar.gz" "$archive/bin/gh" > "$tmp/gh"
  chmod 0755 "$tmp/gh"
  mv -f -- "$tmp/gh" "$directory/gh"
fi
printf '%s\n' "$directory/gh"
