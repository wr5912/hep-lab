#!/usr/bin/env bash
# 首次准备运行环境使用的发行包；Node 优先国内镜像，失败时回退官方同版本。
# 每个来源使用同一固定摘要，不参与工作区仓库版本校验。
HEP_BOOTSTRAP_NODE_VERSION='24.19.0'
HEP_BOOTSTRAP_NODE_X64_URL='https://npmmirror.com/mirrors/node/v24.19.0/node-v24.19.0-linux-x64.tar.gz'
HEP_BOOTSTRAP_NODE_X64_FALLBACK_URL='https://nodejs.org/dist/v24.19.0/node-v24.19.0-linux-x64.tar.gz'
HEP_BOOTSTRAP_NODE_X64_SHA256='f625d97cd707df4ff96254916fbc5ff014f09c09effe5a1e0ca8f6d41a8789d4'
HEP_BOOTSTRAP_NODE_ARM64_URL='https://npmmirror.com/mirrors/node/v24.19.0/node-v24.19.0-linux-arm64.tar.gz'
HEP_BOOTSTRAP_NODE_ARM64_FALLBACK_URL='https://nodejs.org/dist/v24.19.0/node-v24.19.0-linux-arm64.tar.gz'
HEP_BOOTSTRAP_NODE_ARM64_SHA256='d28c8a5bf0a808f0ed434a1dce8c54ae98f0371c0bd86ac58abc613f73e6643f'
HEP_BOOTSTRAP_PYTHON_VERSION='3.12.11'
HEP_BOOTSTRAP_PYTHON_X64_URL='https://github.com/astral-sh/python-build-standalone/releases/download/20250612/cpython-3.12.11%2B20250612-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz'
HEP_BOOTSTRAP_PYTHON_X64_SHA256='15a3c9964e485f04d3c92739aca190616e09b2c4fac29b263432f6f29f00c6cf'
HEP_BOOTSTRAP_PYTHON_ARM64_URL='https://github.com/astral-sh/python-build-standalone/releases/download/20250612/cpython-3.12.11%2B20250612-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz'
HEP_BOOTSTRAP_PYTHON_ARM64_SHA256='df383a0992be93314880232c2ecbe9764ee65caee5f72a13ef672684fc7b8063'
