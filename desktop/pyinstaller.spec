# -*- mode: python ; coding: utf-8 -*-
import os
import sys

block_cipher = None

# 路径计算
spec_dir = os.path.abspath(SPECPATH if "SPECPATH" in locals() else os.getcwd())
genesis_api_dir = os.path.abspath(os.path.join(spec_dir, "..", "api"))
genesis_web_out = os.path.abspath(os.path.join(spec_dir, "..", "web", "out"))
entry_script = os.path.join(genesis_api_dir, "main.py")

hidden_imports = [
    "uvicorn",
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.http.httptools_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.wsproto_impl",
    "uvicorn.protocols.websockets.websockets_impl",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "uvicorn.lifespan.off",
    "sse_starlette",
    "sse_starlette.sse",
    "sqlite3",
    "anyio",
    "anyio._backends._asyncio",
    "pydantic",
    "pydantic_settings",
    "platformdirs",
    "certifi",
    "tiktoken",
    "tiktoken_ext",
    "tiktoken_ext.openai_public",
    "cryptography",
    "cryptography.fernet",
    "cryptography.hazmat",
    "cryptography.hazmat.bindings._rust",
    "cffi",
    "_cffi_backend",
]

if sys.platform != "win32":
    hidden_imports.append("uvicorn.loops.uvloop")

from PyInstaller.utils.hooks import (
    collect_data_files,
    collect_dynamic_libs,
    collect_submodules,
)

datas = []
binaries = []

hidden_imports.extend(collect_submodules("tiktoken_ext"))
hidden_imports.extend(collect_submodules("cryptography"))
hidden_imports.extend(collect_submodules("platformdirs"))
datas.extend(collect_data_files("certifi"))
datas.extend(collect_data_files("tiktoken"))
datas.extend(collect_data_files("tiktoken_ext"))
binaries.extend(collect_dynamic_libs("cryptography"))

if sys.platform == "win32":
    hidden_imports.append("winpty")
    hidden_imports.extend(collect_submodules("winpty"))
    datas.extend(collect_data_files("winpty"))
    binaries.extend(collect_dynamic_libs("winpty"))

if not os.path.isdir(genesis_web_out) or not os.path.isfile(os.path.join(genesis_web_out, "index.html")):
    raise SystemExit(
        f"[pyinstaller.spec] 前端静态导出目录缺失或未构建: {genesis_web_out}。"
        "请先执行 DESKTOP_BUILD=true pnpm build。"
    )
datas.append((genesis_web_out, "web_dist"))

migrations_dir = os.path.join(genesis_api_dir, "migrations")
if not os.path.isdir(migrations_dir):
    raise SystemExit(f"[pyinstaller.spec] 数据库迁移目录缺失: {migrations_dir}")
datas.append((migrations_dir, "migrations"))

a = Analysis(
    [entry_script],
    pathex=[genesis_api_dir],
    binaries=binaries,
    datas=datas,
    hiddenimports=hidden_imports,
    hookspath=[],
    runtime_hooks=[],
    excludes=["pytest", "tests"],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe_name = "genesis-engine.exe" if sys.platform == "win32" else "genesis-engine"

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.zipfiles,
    a.datas,
    [],
    name=exe_name,
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    # macOS arm64 启用 UPX 会破坏 codesign / hardenedRuntime 签名，仅在非 macOS 启用
    upx=sys.platform != "darwin",
    console=False,
    disable_windowed_traceback=False,
)
