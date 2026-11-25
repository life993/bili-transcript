#!/usr/bin/env bash
# 编译 whisper.cpp 命令行工具（macOS 默认开启 Apple Silicon Metal GPU 加速 + 内嵌着色器）。
# 只依赖 Xcode Command Line Tools（make + clang），不需要 cmake / 完整 Xcode。
#
# 用法：bash scripts/build-whisper.sh [--force] [--cpu-only]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/build/whisper.cpp-src"
OUT="$ROOT/resources/whisper"
# v1.7.2 是最后一个自带完整 Makefile 的版本，支持 GGML_METAL_EMBED_LIBRARY 单文件内嵌 Metal 着色器。
VERSION="v1.7.2"
JOBS="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"

FORCE=0
CPU_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --cpu-only) CPU_ONLY=1 ;;
  esac
done

if [[ -x "$OUT/whisper-cli" && "$FORCE" != "1" ]]; then
  echo "whisper-cli 已存在：$OUT/whisper-cli（加 --force 可重新编译）"
  exit 0
fi

mkdir -p "$ROOT/build" "$OUT"

if [[ ! -f "$SRC/Makefile" ]]; then
  echo "克隆 whisper.cpp $VERSION ..."
  git clone --depth 1 --branch "$VERSION" https://github.com/ggml-org/whisper.cpp.git "$SRC"
fi

# 清理上一次不同后端的中间对象，避免 CPU / Metal 对象混用
make -C "$SRC" clean >/dev/null 2>&1 || true

# 统一锁定最低部署目标为 macOS 13.0，确保在 M1+ / macOS 13 及以上任意 Mac 上均可运行
export MACOSX_DEPLOYMENT_TARGET="13.0"

if [[ "$CPU_ONLY" == "1" ]]; then
  echo "编译纯 CPU 版（$JOBS 线程，最低支持 macOS ${MACOSX_DEPLOYMENT_TARGET}）..."
  make -C "$SRC" -j"$JOBS" GGML_NO_METAL=1 main
else
  # GGML_METAL_EMBED_LIBRARY=1：把 ggml-metal.metal 源码直接内嵌到单文件中，
  # 运行时由 macOS 系统自带 Metal 框架即时编译，无需用户安装 Xcode 或携带外部 .metallib。
  echo "编译 Metal GPU 加速版（$JOBS 线程，最低支持 macOS ${MACOSX_DEPLOYMENT_TARGET}）..."
  make -C "$SRC" -j"$JOBS" GGML_METAL=1 GGML_METAL_EMBED_LIBRARY=1 main
fi

cp "$SRC/main" "$OUT/whisper-cli"
chmod +x "$OUT/whisper-cli"

if [[ "$(uname -s)" == "Darwin" ]]; then
  if [[ "$CPU_ONLY" != "1" ]]; then
    if otool -L "$OUT/whisper-cli" | grep -q "Metal.framework"; then
      echo "✔ 已确认链接 Metal.framework（GPU 加速生效）"
    else
      echo "⚠ 未检测到 Metal.framework 链接" >&2
      exit 1
    fi
  fi
  MINOS="$(otool -l "$OUT/whisper-cli" | awk '/LC_BUILD_VERSION/{f=1} f && /minos/{print $2; exit}')"
  echo "✔ 二进制最低兼容版本：macOS ${MINOS:-unknown}"
fi

echo "完成：$OUT/whisper-cli"
