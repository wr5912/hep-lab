#!/usr/bin/env bash
# 首次准备运行环境使用的发行包；Node 优先国内镜像，失败时回退官方同版本。
# 每个来源使用同一固定摘要，不参与工作区仓库版本校验。
HEP_BOOTSTRAP_NODE_VERSION='24.22.3'
HEP_BOOTSTRAP_NODE_X64_URL='https://npmmirror.com/mirrors/node/v24.22.3/node-v24.22.3-linux-x64.tar.gz'
HEP_BOOTSTRAP_NODE_X64_FALLBACK_URL='https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz'
HEP_BOOTSTRAP_NODE_X64_SHA256='061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2'
HEP_BOOTSTRAP_NODE_ARM64_URL='https://npmmirror.com/mirrors/node/v24.22.3/node-v24.22.3-linux-arm64.tar.gz'
HEP_BOOTSTRAP_NODE_ARM64_FALLBACK_URL='https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-arm64.tar.gz'
HEP_BOOTSTRAP_NODE_ARM64_SHA256='261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8'
HEP_BOOTSTRAP_PYTHON_VERSION='3.12.11'
HEP_BOOTSTRAP_PYTHON_X64_URL='https://github.com/astral-sh/python-build-standalone/releases/download/20250612/cpython-3.12.11%2B20250612-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz'
HEP_BOOTSTRAP_PYTHON_X64_SHA256='15a3c9964e485f04d3c92739aca190616e09b2c4fac29b263432f6f29f00c6cf'
HEP_BOOTSTRAP_PYTHON_ARM64_URL='https://github.com/astral-sh/python-build-standalone/releases/download/20250612/cpython-3.12.11%2B20250612-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz'
HEP_BOOTSTRAP_PYTHON_ARM64_SHA256='df383a0992be93314880232c2ecbe9764ee65caee5f72a13ef672684fc7b8063'
