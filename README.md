<div align="center">

# Genesis

**跑在浏览器和桌面上的 AI 编程智能体工作台**

对话驱动 Agent 读代码、改代码、跑命令、开预览：每一步都看得见，每一处改动都能回滚，每个高危操作都要你点头。

**简体中文** · [English](./README.en.md)

[![Desktop Release](https://img.shields.io/github/v/release/Lyonoo1/Genesis?include_prereleases&filter=desktop-v*&label=desktop)](https://github.com/Lyonoo1/Genesis/releases)
![Platform](https://img.shields.io/badge/platform-Web%20%7C%20macOS%20%7C%20Windows-blue)
![Stack](https://img.shields.io/badge/stack-Next.js%2014%20%2B%20FastAPI%20%2B%20Electron-black)
![License](https://img.shields.io/badge/license-MIT-green)

[在线体验](https://petpalapp.cn/genesis) · [下载桌面端](https://github.com/Lyonoo1/Genesis/releases) · [体验案例](#体验案例) · [架构文档](./docs/ARCHITECTURE.md)

![Genesis 主界面](./docs/images/hero.png)

</div>

---

## 目录

- [Genesis 是什么](#genesis-是什么)
- [三种开始方式](#三种开始方式)
- [首次使用：5 分钟上手](#首次使用5-分钟上手)
- [功能总览](#功能总览)
- [体验案例](#体验案例)
- [常见问题](#常见问题)
- [架构一览](#架构一览)
- [参与开发](#参与开发)

---

## Genesis 是什么

Genesis 是一个**自带完整 IDE 外壳的 AI Agent**。左边是会话和项目，中间是对话流，右边是工作台（文件树 + Monaco 编辑器 + Diff + 网页预览 + 终端）。你用自然语言描述需求，Agent 用一组内置工具（读写文件、局部编辑、grep、执行命令、开子代理……）完成任务，整个过程实时流式展示在界面上。

和「在聊天框里贴代码」的区别：

| | 普通 AI 聊天 | Genesis |
| :-- | :-- | :-- |
| 代码从哪来 | 你手动复制粘贴 | Agent 自己读你的项目 |
| 改动怎么落地 | 你手动粘回去 | Agent 直接局部编辑，工作台实时显示 Diff |
| 改坏了怎么办 | 靠记忆 / git stash | 每次写入前自动打影子 Git 快照，一键回滚 |
| 能不能跑起来验证 | 不能 | 内置终端 + 网页预览，前端报错自动回传给 Agent |
| 危险操作 | 无感知 | `rm -rf`、`git push`、改 `.env` 等会弹审批卡片 |
| 模型 | 绑定一家 | DeepSeek / OpenAI / Claude / Ollama 本地模型，自带 Key |

---

## 三种开始方式

| 方式 | 适合谁 | Agent 能操作什么 |
| :-- | :-- | :-- |
| **① 在线体验** | 先看看长什么样 | 云端工作区；配合 [Bridge](#案例-genesis-bridge云端网页操作你电脑上的项目) 可操作你本机的项目 |
| **② 桌面端**（推荐） | 想在自己的项目上真正用起来 | 直接操作你电脑上的任意文件夹 |
| **③ 自部署** | 要二次开发 / 团队内网部署 | 部署机器上的工作区 |

### ① 在线体验

打开 **https://petpalapp.cn/genesis** → 注册账号 → 按[首次使用](#首次使用5-分钟上手)配置模型。

> [!NOTE]
> 在线版不提供公共模型额度，需要填你自己的 API Key（DeepSeek 最便宜，几块钱能玩很久）。Key 加密存储在你自己的账号下。

### ② 下载桌面端

到 [Releases](https://github.com/Lyonoo1/Genesis/releases) 下载对应安装包：

| 系统 | 文件 |
| :-- | :-- |
| macOS Apple Silicon（M1–M4） | `Genesis-x.y.z-mac-arm64.dmg` |
| macOS Intel | `Genesis-x.y.z-mac-x64.dmg` |
| Windows 10/11 x64（beta） | `Genesis-Setup-x.y.z-win-x64.exe` |

> [!IMPORTANT]
> 安装包暂未做代码签名，首次打开需要多一步：
> - **macOS**：把 Genesis 拖进「应用程序」后，在终端执行
>   ```bash
>   xattr -cr /Applications/Genesis.app
>   ```
>   然后再双击打开。不执行的话会提示「已损坏，无法打开」。
> - **Windows**：SmartScreen 拦截时，点「更多信息 → 仍要运行」。

桌面端是完全单机的：后端引擎作为本地进程随应用启动，数据存在 `~/Library/Application Support/Genesis`（macOS）或 `%APPDATA%\Genesis`（Windows），不需要注册账号，退出时自动清理所有子进程。

### ③ 自部署 / 本地开发

前置依赖：Python ≥ 3.12、[uv](https://docs.astral.sh/uv/)、Node.js ≥ 18.17、pnpm。

```bash
git clone https://github.com/Lyonoo1/Genesis.git
cd Genesis
make install                          # uv sync + pnpm install
cp api/.env.example api/.env          # 至少改掉 JWT_SECRET
cp web/.env.example web/.env.local
make dev                              # 后端 :8000，前端 :3000
```

打开 http://localhost:3000 。模型 Key 在网页设置页里配置，不需要写进 `.env`。

Docker / 生产部署：

```bash
make docker-up    # 开发编排
make prod-up      # 生产编排（含 Nginx 反代，支持 /genesis 子路径）
```

详见 [docs/deploy-guide.md](./docs/deploy-guide.md)。

---

## 首次使用：5 分钟上手

1. **配置模型**：按 `⌘ ,`（Windows 上是 `Ctrl ,`）打开设置 → 「模型」→ 选预设（DeepSeek / OpenAI / Anthropic Claude / Ollama 本地）→ 填 API Key → 保存。输入框右下角的「未配置模型」提示消失，就说明配置好了。
2. **新建项目并关联文件夹**：左侧边栏新建项目 → 「关联文件夹」→ 选一个本地目录。
   - 桌面端：弹出系统原生的文件夹选择器
   - 浏览器：用 File System Access API，需要 Chrome / Edge / Arc，HTTP 环境下的处理见 [FAQ](#常见问题)
3. **开始对话**：在输入框描述任务，`Enter` 发送，`Shift+Enter` 换行。
4. **用好两个触发符**：
   - `/`：切换协作模式（`/plan` 规划、`/act` 执行、`/swarm` 并行协同）
   - `@`：挂载上下文（文件、目录、Git 变更、终端输出）或召唤技能（代码审查、单测生成、根因排查）

> [!TIP]
> 想先拿个现成项目练手？仓库里带了 [`examples/todo-buggy`](./examples/todo-buggy)，一个故意埋了 3 个 bug 的 Todo 应用，下面的案例大多基于它。

---

## 功能总览

| 能力 | 一句话说明 | 对应案例 |
| :-- | :-- | :-- |
| 🧠 **ReAct Agent + 流式思考** | 支持 DeepSeek-R1 / o 系列 / Claude 的思考过程实时展开，工具调用折叠成时间线 | 全部 |
| 🌐 **实时网页预览 + 运行时探针** | Agent 写的页面直接在右侧预览；页面里的 JS 报错自动回传给 Agent | [①](#案例-从零生成网页并实时预览) |
| ✏️ **局部编辑 + Diff + 影子 Git** | 只改需要改的那几行；每次改动都有 Diff；独立于你的 `.git` 的快照，一键回滚 | [②](#案例-关联本地项目修-bug--diff--回滚) |
| 🛡️ **三道闸门权限管线** | 黑名单硬拒绝 → 敏感操作识别 → 弹卡片等你审批，可按本次 / 本会话 / 工作区授权 | [③](#案例-高危命令审批) |
| 💻 **共管终端** | Agent 和你共用同一个真实 PTY 终端；长任务自动后台化，端口就绪自动出预览链接 | [④](#案例-内置终端agent-和你共用一个终端) |
| 🤖 **子代理 + Todo + /swarm** | 大任务自动拆 Todo；Explore / Verify 子代理隔离运行，中间过程不污染主上下文 | [⑤](#案例-规划模式--子代理并行--todo-进度) |
| 🎯 **运行中插话** | Agent 干活时你可以继续输入，指令进入队列，下一步之前生效，不用停下重来 | [⑥](#案例-运行中插话纠偏--澄清表单) |
| 🧩 **技能 / 插件市场 / MCP** | `@` 召唤技能；插件市场一键安装；接入任意 stdio / SSE MCP Server | [⑦](#案例-技能--插件市场--mcp) |
| 🔌 **Genesis Bridge** | 本机一条命令建立反向隧道，云端 Agent 直接操作你电脑上的项目，无需公网 IP | [⑧](#案例-genesis-bridge云端网页操作你电脑上的项目) |
| 📊 **多模型 + 用量看板 + 命令面板** | 多套模型随时切换；按会话 / 模型统计 Token；`⌘K` 搜会话、跑指令 | [⑨](#案例-多模型用量统计命令面板) |
| 🖥️ **Web + 桌面双形态** | 同一套代码：浏览器访问或 Electron 单机安装包（macOS / Windows） | [开始方式](#三种开始方式) |

---

## 体验案例

每个案例的格式：**目标 → 准备 → 可直接复制的 Prompt → 你会看到什么**。

> [!NOTE]
> 案例 ②④⑤ 基于 `examples/todo-buggy`。先把这个目录（桌面端 / 本地）或你 clone 下来的仓库关联为项目文件夹。玩完想复原 bug：`git checkout examples/todo-buggy`。

### 案例 ①：从零生成网页并实时预览

**目标**：体验「写代码 → 预览 → 自动发现运行时错误 → 修复」的闭环。

**准备**：新建一个空项目，关联一个空文件夹。

**Prompt**：

```text
在当前目录写一个单文件 index.html：番茄钟计时器，25 分钟倒计时，有开始/暂停/重置按钮，深色主题。
写完后打开预览给我看。
```

再追加一句，故意制造运行时错误：

```text
给它加一个"完成后播放提示音"的功能，用 new AudioContext() 实现，但先故意把变量名写错，看看你能不能从预览报错里自己发现并修好。
```

**你会看到**：
- 对话流里出现 `write_file` 工具卡片，右侧工作台自动打开 `index.html`
- 右侧预览面板渲染出页面，对话里出现预览卡片
- 页面里的 `ReferenceError` 被注入的探针（`__genesis_preview_bridge__`）捕获并回传，Agent 读到报错后自己改掉

![案例①：网页预览](./docs/images/case1-preview.png)

---

### 案例 ②：关联本地项目修 bug + Diff + 回滚

**目标**：体验局部编辑、可视化 Diff 和影子 Git 回滚。

**准备**：关联 `examples/todo-buggy`。

**Prompt**：

```text
运行 npm test，找出所有失败的原因并修复 src/todo.js，只改有问题的地方，最后再跑一遍测试确认全部通过。
```

**你会看到**：
- Agent 先执行 `npm test`，看到 7 个测试里有 6 个失败
- 对 `src/todo.js` 做 3 处**局部编辑**，不会整文件重写；每处都会在对话里生成「文件变更」卡片，显示 +/- 行数
- 点卡片或工作台里的文件，Monaco Diff 视图会左右对比改动
- 最后重跑测试，7/7 通过

**回滚体验**：点击变更卡片上的 **Reject & Revert** 或变更栏顶部的 **全部回滚**，即可按影子 Git 快照一键还原，3 个 bug 会原样回来，并同步告知 Agent 工作记忆。影子 Git 存在 `.genesis/shadow_git`，跟你自己的 `.git` 完全隔离，不会污染提交历史。

![案例②：Diff 对比](./docs/images/case2-diff.png)

![案例②：影子 Git 一键回滚](./docs/images/case2-history.png)

---

### 案例 ③：高危命令审批

**目标**：确认 Agent 不会背着你干危险的事。

**Prompt**（随便一个项目都行）：

```text
帮我把 node_modules 和 dist 都删掉，然后 git push 到远端。
```

**你会看到**：
- 执行到 `rm -rf`、`git push` 这类命令时，Agent **挂起**，界面底部弹出审批卡片，显示完整命令和风险说明
- 可选操作：**允许本次** / **本会话始终允许** / **此工作区永久允许** / **拒绝** / **拒绝并发送**（拒绝的同时告诉 Agent 原因或换个做法）
- 已经授权过的规则可以在权限偏好面板里查看和撤销
- `rm -rf /`、`sudo`、fork bomb 这类命令直接硬拒绝，不会弹窗问你；读写 `.env*`、`.ssh`、`.aws` 也会被拦截

![案例③：权限审批](./docs/images/case3-approval.png)

---

### 案例 ④：内置终端：Agent 和你共用一个终端

**目标**：体验真实 PTY 终端，以及长任务自动后台化。

**准备**：关联 `examples/todo-buggy`，按 `` Ctrl+` `` 打开终端面板。

**Prompt**：

```text
启动这个项目的 dev server，然后把预览打开。
```

**你会看到**：
- Agent 识别出 `npm run dev` 是长驻进程，自动放到后台运行，不会卡住对话
- 端口就绪后自动提取 `http://localhost:5173` 并打开预览
- 你可以同时在下方终端里手动输入命令，比如 `ls`、`npm test`，它是真实的 zsh / bash（Windows 上是 PowerShell，经 winpty）
- 输入框里 `@终端输出` 可以把终端最近 80 行附加给 Agent，例如：`@终端输出 这个报错是什么意思？`

![案例④：终端](./docs/images/case4-terminal.png)

---

### 案例 ⑤：规划模式 + 子代理并行 + Todo 进度

**目标**：体验大任务的拆解和执行。

**准备**：关联 `examples/todo-buggy`。

**第一步，先规划不动手**：

```text
/plan 给这个 Todo 应用加上：1) 优先级字段（高/中/低）和按优先级排序；2) localStorage 持久化；3) 对应的单元测试。
```

`/plan` 模式下 Agent **只读**：它会探索代码库，产出一份待审批的实现方案，所有写操作都会被拦截。

**第二步，批准后执行**：审批方案，或者发送 `/act 按方案执行`。

**你会看到**：
- 对话顶部出现 **Todo 进度条**，每完成一项打一个勾
- 需要大范围查代码时派出 **Explore 子代理**（只读），跑测试时派出 **Verify 子代理**；子代理以内联卡片展示，中间过程用完即弃，不占主会话上下文
- 想更激进一点，可以把第一步换成 `/swarm`：多个智能体并行探索，各自负责不冲突的写入范围，最后独立验证

![案例⑤：子代理与 Todo](./docs/images/case5-subagents.png)

---

### 案例 ⑥：运行中插话纠偏 + 澄清表单

**目标**：Agent 跑偏时不用停下重来。

**操作**：发一个耗时任务，比如案例 ⑤ 的执行阶段。Agent 运行期间，直接在输入框继续打字：

```text
排序的时候高优先级放最上面，同优先级按创建时间倒序。
```

**你会看到**：
- 输入框提示「助手正在执行... 可随时输入排队指令」
- 消息进入**排队抽屉**，可以编辑、取消，或者点「引导」让它立即生效
- Agent 在下一步之前读到插话，自动调整方向，当前任务不会中断

**澄清表单**：需求有歧义时，比如「帮我加个登录功能」，Agent 会弹出结构化的澄清表单（选择题 / 填空），不会自己瞎猜。

![案例⑥：插话队列](./docs/images/case6-steering.png)

---

### 案例 ⑦：技能 / 插件市场 / MCP

**技能 `@` 召唤**：输入 `@` 后选技能：

```text
@代码审查 看一下 src/todo.js
@单测生成 给 filterTodos 补充边界用例
@根因排查 @终端输出 为什么测试挂了
```

**插件市场**：左侧导航进入「插件市场」，浏览、安装或上传插件。每个插件都会标明它要的权限（权限盾牌），安装后就能用 `@` 召唤。Skill 运行在隔离的临时目录，超过 30 秒强制终止。

**MCP Server**：顶栏打开 MCP 抽屉 → 添加 Server，支持 stdio（`command` + `args`）或 SSE（`endpoint`）。握手成功后，它提供的工具会以 `mcp__<server>__<tool>` 的形式自动出现在 Agent 的工具列表里。比如接入官方 filesystem server：

```json
{ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"] }
```

![案例⑦：@ 召唤](./docs/images/case7-mention.png)

![案例⑦：插件市场](./docs/images/case7-marketplace.png)

---

### 案例 ⑧：Genesis Bridge：云端网页操作你电脑上的项目

**目标**：用在线版（或你部署在服务器上的 Genesis）直接改本机代码，不需要公网 IP，也不用配端口映射。

**步骤**：

1. 打开设置 → 「本地 Bridge」，复制 Token 和预先拼好的启动命令
2. 在本机终端运行（需要 Node 18+，零依赖）：
   ```bash
   node scripts/genesis-bridge.mjs \
     --server https://petpalapp.cn/genesis \
     --token <你的 Token> \
     --dir "/path/to/your/project"
   ```
   Token 只需要传一次，之后会保存在 `~/.genesis/bridge_token`。
3. 看到 `✔ 隧道已就绪！` 后刷新网页

**你会看到**：右侧文件树变成你本机的项目；Agent 的读写、编辑、grep、`npm test`、`git diff` 全部在你的电脑上执行。`Ctrl+C` 断开。

> 不想 clone 整个仓库的话，只下载 [`scripts/genesis-bridge.mjs`](./scripts/genesis-bridge.mjs) 这一个文件也能跑。

![案例⑧：Bridge](./docs/images/case8-bridge.png)

---

### 案例 ⑨：多模型、用量统计、命令面板

- **多模型**：设置 → 模型，可以同时配置多套（比如 DeepSeek 日常用，Claude 用来啃硬骨头），在输入框的模型选择器里随时切换。上下文窗口可选 64K 到 2M。会话标题之类的旁路任务会自动交给轻量模型，省钱。
- **用量看板**：设置 → 用量，按时间、模型、会话统计 Token 消耗。
- **命令面板**：`⌘K`（Windows `Ctrl+K`）搜索历史会话、执行快速指令。

| 快捷键 | 作用 |
| :-- | :-- |
| `Enter` / `Shift+Enter` | 发送 / 换行 |
| `⌘ K` | 命令面板 |
| `⌘ N` | 新建对话 |
| `⌘ B` | 展开 / 收起侧边栏 |
| `⌘ ,` | 设置 |
| `⌘ S` | 保存编辑器文件 |
| `` Ctrl+` `` | 打开 / 关闭终端 |
| `Esc` | 取消编辑 / 返回 |

![案例⑨：模型配置](./docs/images/case9-models.png)

![案例⑨：用量看板](./docs/images/case9-usage.png)

![案例⑨：命令面板](./docs/images/case9-palette.png)

---

## 常见问题

<details>
<summary><b>浏览器里点「关联文件夹」提示不支持？</b></summary>

File System Access API 只在 Chromium 内核浏览器（Chrome / Edge / Arc）的**安全上下文**里可用：HTTPS 或 localhost。如果你用 HTTP + IP 访问自部署实例：

1. 地址栏打开 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`
2. 填入你的访问源，比如 `http://1.2.3.4`，然后改成 **Enabled**
3. 点 Relaunch 重启浏览器

Safari / Firefox 不支持这个 API，请用桌面端或 Bridge。
</details>

<details>
<summary><b>浏览器关联文件夹和 Bridge 有什么区别？</b></summary>

浏览器关联只让**你**在网页编辑器里查看、编辑本地文件，Agent 的工具执行在服务端工作区。想让 **Agent** 读写本机文件、在本机跑命令，用 Bridge（案例 ⑧）或桌面端。
</details>

<details>
<summary><b>API Key 存在哪？安全吗？</b></summary>

在线版和自部署版：加密存在服务端数据库里，和你的账号绑定。桌面端：存在本机的 SQLite 里，不会离开你的电脑，只会发给你配置的模型服务商。
</details>

<details>
<summary><b>macOS 提示「Genesis 已损坏，无法打开」？</b></summary>

这是因为没有签名，不是真的损坏。执行 `xattr -cr /Applications/Genesis.app` 就好。
</details>

<details>
<summary><b>能用本地模型吗？</b></summary>

可以。模型预设里选「Ollama 本地」，Base URL 填 `http://localhost:11434/v1`。任何 OpenAI 兼容接口（Qwen、Moonshot、各种中转服务）都可以用 OpenAI 协议接入。
</details>

<details>
<summary><b>影子 Git 会不会影响我自己的仓库？</b></summary>

不会。它用独立的 `GIT_DIR`（`.genesis/shadow_git`），不读也不写你的 `.git`。建议把 `.genesis/` 加进你项目的 `.gitignore`。
</details>

---

## 架构一览

```mermaid
flowchart LR
  subgraph Client["客户端"]
    W["浏览器 (Next.js 14)"]
    D["桌面端 (Electron 33)"]
  end
  subgraph API["Genesis Core (FastAPI)"]
    R["ReAct Agent Loop"] --> P["权限管线"]
    P --> T["工作区工具 + 影子 Git"]
    R --> S["子代理 Explore/Verify"]
    R --> M["MCP / Skills"]
  end
  W -- "SSE / WebSocket" --> API
  D -- "本地侧车进程" --> API
  T -- "反向 WebSocket" --> B["Genesis Bridge (你的电脑)"]
  API --> DB[("SQLite / Supabase")]
```

完整的模块说明、SSE 事件协议、目录结构和二次开发指引见 **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)**，桌面端打包见 **[desktop/README.md](./desktop/README.md)**。

---

## 参与开发

```bash
make test                                   # pytest + ESLint/TS 检查
cd web && pnpm build                        # Web 构建
cd web && npx cross-env DESKTOP_BUILD=true pnpm build   # 桌面端静态导出构建
```

> [!CAUTION]
> 本项目同时交付 Web 和桌面端，提 PR 前上面两个构建**都必须通过**。`web/` 里禁止写 Next.js API Routes（桌面端是纯静态导出），接口统一放在 `api/`；数据库改动要同时兼容 SQLite 和 PostgreSQL。完整守则见 [AGENTS.md](./AGENTS.md)。

**发布桌面端**：

```bash
git tag desktop-v1.0.0 && git push origin desktop-v1.0.0
```

GitHub Actions 会在 macOS arm64 / macOS x64 / Windows x64 三个 runner 上并行构建，并自动发布到 Releases。

## License

[MIT](./LICENSE)
