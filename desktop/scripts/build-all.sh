#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
GENESIS_DIR="$(cd "$DESKTOP_DIR/.." && pwd)"

echo "=========================================="
echo " [Genesis Desktop] 开始全量打包流水线"
echo "=========================================="

echo ">> 步骤 1/4: 构建前端 Next.js 静态产物..."
cd "$GENESIS_DIR/web"
pnpm install
DESKTOP_BUILD=true pnpm build

echo ">> 步骤 2/4: 编译 Python 后端独立二进制..."
cd "$DESKTOP_DIR"
bash scripts/build-engine.sh

echo ">> 步骤 3/4: 编译 Electron 主进程 TypeScript..."
cd "$DESKTOP_DIR"
pnpm install
pnpm run build:main

echo ">> 步骤 4/4: 打包桌面应用安装包 (electron-builder)..."
pnpm run dist

echo "=========================================="
echo " ✅ 全量打包顺利完成！安装包位于: $DESKTOP_DIR/release"
echo "=========================================="
