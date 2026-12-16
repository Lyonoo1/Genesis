#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "=========================================="
echo " [Genesis Desktop] 验证独立二进制引擎运行能力"
echo "=========================================="

python3 "$SCRIPT_DIR/verify_engine.py"
