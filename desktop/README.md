# Genesis Desktop (`desktop/`)

> Genesis 桌面端（Electron 33 + PyInstaller Sidecar），已合入 `Lyonoo1/Genesis` monorepo，共享同一套 `web/` 前端与 `api/` 后端。
>
> 新手使用说明见根目录 [README.md](../README.md)，整体架构见 [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)。

## 架构拓扑

```text
Genesis.app / Genesis.exe
├── Electron 主进程 (src/main.ts + src/backend.ts)
│   ├── 探测本地空闲端口 (127.0.0.1:<port>)
│   ├── 启动并看护后端 Sidecar (PyInstaller 二进制，开发模式自动降级到 api/.venv)
│   ├── 轮询 /api/health 直到就绪
│   └── 退出时通过 tree-kill 清理后端及终端子进程树
├── 原生渲染窗口 (Chromium BrowserWindow + src/preload.ts)
│   └── 加载同源 http://127.0.0.1:<port>/，提供原生文件夹选择等 IPC 桥接
└── Genesis Core 后端 (FastAPI)
    ├── 托管 Next.js 静态导出产物 (web/out)
    ├── 本地 SQLite 自动落在用户可写目录：
    │   • macOS: ~/Library/Application Support/Genesis
    │   • Windows: %APPDATA%\Genesis
    └── 提供 SSE 对话流、PTY 终端与本地工作区读写
```

## 目录结构

```text
desktop/
├── scripts/
│   ├── build-engine.sh         # 用 PyInstaller 将 ../api 打包为独立可执行文件
│   ├── build-all.sh            # 一键全量构建：web 静态导出 + engine + Electron 安装包
│   ├── test-engine-runtime.sh  # 引擎运行态冒烟检查
│   └── verify_engine.py        # 引擎健康检查脚本
├── src/
│   ├── main.ts                 # Electron 主进程、窗口生命周期、原生 IPC
│   ├── backend.ts              # Sidecar 进程管理、空闲端口探测、优雅清理
│   └── preload.ts              # 安全的 window.electronAPI 暴露
├── electron-builder.yml        # macOS DMG / Windows NSIS 打包规则
├── pyinstaller.spec            # FastAPI 后端二进制打包规范（hiddenimports / datas）
├── package.json
└── tsconfig.json
```

> 运行时产物目录 `bin/`、`dist/`、`build/`、`release/` 均已被 `.gitignore` 忽略，不提交进仓库。

## 本地开发

前置依赖：Python ≥ 3.12、[uv](https://docs.astral.sh/uv/)、Node.js ≥ 18.17、pnpm。

### 1. 安装依赖

```bash
# 在仓库根目录安装后端与前端依赖
make install

# 安装桌面端依赖
cd desktop && pnpm install
```

### 2. 开发模式运行

开发模式下若 `desktop/bin/genesis-engine` 不存在，Electron 会自动降级直接调用 `../api/.venv` 里的 Python 运行 FastAPI，无需每次等待 PyInstaller 编译：

```bash
cd desktop
pnpm start
```

> 首次启动前请先至少执行一次前端静态导出（`pnpm run build:web`），确保 `../web/out` 存在。

### 3. 本地全量打包

```bash
cd desktop

# 一键打包（web 静态导出 → PyInstaller 引擎 → Electron 主进程 → 安装包）
pnpm run build:all

# 或按阶段单独执行：
pnpm run build:web      # 导出 ../web/out（DESKTOP_BUILD=true pnpm build）
pnpm run build:engine   # 编译 ../api 为 bin/genesis-engine[.exe]
pnpm run build:main     # 编译 src/*.ts → dist/
pnpm run dist           # 打包当前平台安装包到 release/
```

## 首次打开未签名安装包

当前 CI 构建产物暂未做 Apple 公证或 Windows 代码签名：

- **macOS**：将 `Genesis.app` 拖入「应用程序」后，先执行一次：
  ```bash
  xattr -cr /Applications/Genesis.app
  ```
  再双击启动（否则会提示「已损坏，无法打开」）。
- **Windows**：SmartScreen 弹出提示时，点击「更多信息 → 仍要运行」。

## CI 自动发版

由仓库根目录 [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml) 驱动。推送 `desktop-v*` tag 即可自动在三个原生 runner 上并行构建并发布到 GitHub Releases：

```bash
git tag desktop-v1.0.0 && git push origin desktop-v1.0.0
```

| Runner | 平台 | 产物 |
| :-- | :-- | :-- |
| `macos-15` | macOS Apple Silicon (arm64) | `Genesis-x.y.z-mac-arm64.dmg` |
| `macos-15-intel` | macOS Intel (x64) | `Genesis-x.y.z-mac-x64.dmg` |
| `windows-latest` | Windows 10/11 x64 (beta) | `Genesis-Setup-x.y.z-win-x64.exe` |

也可在 GitHub Actions 页面通过 **Run workflow (`workflow_dispatch`)** 手动触发试构建（只上传 Actions Artifact，不创建 Release）。

## 维护注意事项

1. **后端新增依赖**：如果在 `api/` 引入了包含动态导入、C 扩展或数据文件的第三方库（如 `cffi`、`grpc`、`onnxruntime` 等），务必同步登记到 [`pyinstaller.spec`](./pyinstaller.spec) 的 `hiddenimports` 或 `datas`，避免打包后静默报 `ModuleNotFoundError`。
2. **双端构建校验**：任何前端或后端改动，提交前必须同时通过 `web/` 的普通构建和 `DESKTOP_BUILD=true pnpm build` 静态导出校验，详见 [../AGENTS.md](../AGENTS.md)。
