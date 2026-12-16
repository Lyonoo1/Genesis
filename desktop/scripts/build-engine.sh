#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
GENESIS_DIR="$(cd "$DESKTOP_DIR/.." && pwd)"

echo "=========================================="
echo " [Genesis Desktop] 编译 Python 后端独立二进制"
echo "=========================================="

# 1. 确保前端静态资源已导出
if [ ! -d "$GENESIS_DIR/web/out" ] || [ ! -f "$GENESIS_DIR/web/out/index.html" ]; then
    echo ">> 前端静态产物未找到，正在执行前端构建导出..."
    cd "$GENESIS_DIR/web"
    pnpm install
    DESKTOP_BUILD=true pnpm build
    cd "$DESKTOP_DIR"
fi

# 2. 准备 Python 依赖并编译
echo ">> 检查 Python 运行环境并编译..."
cd "$DESKTOP_DIR"
if command -v uv >/dev/null 2>&1; then
    echo ">> 使用 uv 环境运行 PyInstaller..."
    (cd "$GENESIS_DIR/api" && uv pip install pyinstaller)
    uv --project "$GENESIS_DIR/api" run pyinstaller --clean -y pyinstaller.spec
elif [ -f "$GENESIS_DIR/api/.venv/bin/pyinstaller" ]; then
    echo ">> 使用 Genesis/api 虚拟环境 PyInstaller (POSIX)..."
    "$GENESIS_DIR/api/.venv/bin/pyinstaller" --clean -y pyinstaller.spec
elif [ -f "$GENESIS_DIR/api/.venv/Scripts/pyinstaller.exe" ]; then
    echo ">> 使用 Genesis/api 虚拟环境 PyInstaller (Windows)..."
    "$GENESIS_DIR/api/.venv/Scripts/pyinstaller.exe" --clean -y pyinstaller.spec
elif command -v pyinstaller >/dev/null 2>&1; then
    echo ">> 使用系统 pyinstaller 打包..."
    pyinstaller --clean -y pyinstaller.spec
else
    echo ">> 安装并使用 pyinstaller 打包..."
    pip install pyinstaller
    pyinstaller --clean -y pyinstaller.spec
fi

# 3. 规整产物至 bin 目录供 Electron 打包
mkdir -p "$DESKTOP_DIR/bin"
if [ -f "$DESKTOP_DIR/dist/genesis-engine" ]; then
    cp -f "$DESKTOP_DIR/dist/genesis-engine" "$DESKTOP_DIR/bin/genesis-engine"
    chmod +x "$DESKTOP_DIR/bin/genesis-engine"
    if [[ "$OSTYPE" == "darwin"* ]]; then
        codesign --force -s - "$DESKTOP_DIR/bin/genesis-engine" >/dev/null 2>&1 || true
    fi
    echo ">> ✅ 成功生成 macOS/Linux 后端引擎: $DESKTOP_DIR/bin/genesis-engine"
elif [ -f "$DESKTOP_DIR/dist/genesis-engine.exe" ]; then
    cp -f "$DESKTOP_DIR/dist/genesis-engine.exe" "$DESKTOP_DIR/bin/genesis-engine.exe"
    echo ">> ✅ 成功生成 Windows 后端引擎: $DESKTOP_DIR/bin/genesis-engine.exe"
else
    echo ">> ❌ 未在 dist 目录下找到编译产物"
    exit 1
fi

echo "=========================================="
echo " 后端独立二进制编译完成"
echo "=========================================="
