# Genesis 旗舰级 Coding Agent 四阶段重构实施计划

> **文档状态**：已定稿（持久化执行宪法）  
> **创建日期**：2026-12-15  
> **对标标准**：Antigravity × Codex × Claude Code  
> **执行原则**：严格拆分为 4 个独立可编译、可测试、可验收的 Phase，每个 Phase 完成后必须跑通全部 4 道门禁并提交独立 git commit。

---

## 一、 全局硬性工程与设计红线（Global Constraints）

1. **双端兼容死命令（`AGENTS.md`）**
   - 严禁创建任何 Next.js `app/api/*` 服务端路由，所有新增能力（Git 工作树状态、Hunk 级安全逆向回滚、多源路径检索、子代理冒泡审批）100% 收敛至 FastAPI（`Genesis/api`）。
   - 所有数据库表结构变更必须同时兼容 **SQLite（桌面端与单机）+ PostgreSQL（Web 云端）**，严禁使用单方专有语法。
   - 每个 Phase 收尾必须连续跑通：`pnpm test`、`uv run pytest`、`pnpm build`、`npx cross-env DESKTOP_BUILD=true pnpm build`。
2. **反“廉价感”视觉铁律（Precision Graphite 双主题系统）**
   - **90% 纯正无色偏石墨灰 4 层微对比** + **唯一低饱和靛蓝强调色（`#5E6AD2`）** + **3 个低饱和语义状态色**（仅用于圆点与细描边，严禁大面积高饱和彩底、严禁渐变按钮、严禁重 `drop-shadow`、严禁 UI 内混入 Emoji）。
   - **双区异构密度排版**：
     - **IDE 工具区（左侧栏 / 顶栏 / 右侧 Workbench / 工具时间线）**：锁定 `11px` / `12px` / `13px` 紧凑高密度；
     - **自然语言对话阅读区**：锁定 `14.5px`（行高 `1.65`）舒适阅读态，内嵌代码与路径 `12.5px`；
     - 所有代码、文件路径、耗时、Token、行号、百分比强制使用 `JetBrains Mono` / `Geist Mono` + `font-variant-numeric: tabular-nums`。
   - **栅格与圆角收口**：间距严格对齐 `4px` 栅格（`4 / 8 / 12 / 16 / 24px`）；全站圆角收口为 3 档：`rounded-ctrl (4px)`、`rounded-card (8px)`、`rounded-modal (12px)`。

### Precision Graphite 语义 Token 标准定义表

| Semantic Token | Dark Mode (默认) | Light Mode (极简浅色) | 用途边界 |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#0D0D0F` | `#FAFAFA` | 主对话舞台与编辑器底层画布 |
| `--bg-panel` | `#121215` | `#F3F3F5` | 左右侧边栏、工作台模式轨、底部终端抽屉底色 |
| `--bg-surface` | `#17171B` | `#FFFFFF` | 同轴用户指令块、输入框主体、一级卡片容器 |
| `--bg-elevated` | `#1E1E24` | `#FFFFFF` | 悬浮菜单、`⌘K` 命令面板、审批条、激活态 Tab |
| `--bg-hover` | `rgba(255,255,255,0.045)` | `rgba(0,0,0,0.04)` | 列表项、按钮悬停微亮层 |
| `--bg-active` | `rgba(255,255,255,0.08)` | `rgba(0,0,0,0.07)` | 当前选中会话/文件节点底色 |
| `--border-hairline` | `rgba(255,255,255,0.065)` | `rgba(0,0,0,0.075)` | 全局 1px 极细分割线与容器描边 |
| `--border-strong` | `rgba(255,255,255,0.13)` | `rgba(0,0,0,0.14)` | 聚焦态输入框、浮层外框、强交互边界 |
| `--fg-primary` | `#ECECEF` | `#161618` | 正文、主标题、核心代码文本 |
| `--fg-secondary` | `#9898A0` | `#5A5A63` | 侧栏常规项、工具流摘要、次级说明 |
| `--fg-muted` | `#63636B` | `#8C8C96` | 时间戳、快捷键提示、禁用态、折叠引导线 |
| `--accent` | `#5E6AD2` | `#4F5BCE` | 全站唯一品牌主强调色（聚焦环、主动作按钮、活跃指示条） |
| `--status-success / warning / danger` | `#2EB67D` / `#E2A03F` / `#E5484D` | `#1E8E5A` / `#C47F17` / `#CF2F34` | Diff 增删、终端连接点、审批风险等级、运行/失败状态点 |

---

## 二、 全局目标架构与协同协议图

```mermaid
flowchart LR
  subgraph Shell["Precision Graphite 双密度工作台外壳"]
    LeftNav["左侧项目与会话树 (240px, 窄屏 <1180px 联动折叠)"]
    subgraph Center["中间同轴编排舞台 (min 400px)"]
      FocusBar["LiveFocusBar (一句话实时高阶意图状态)"]
      MsgStream["同轴无气泡消息流 + 1px 左轨折叠工具流 + 并行子代理组胶囊"]
      ApprovalBar["原生单色 IDEConfirmationCard (主代理 + 子代理冒泡审批)"]
      Composer["多源上下文输入框 (@file / @folder / @diff / @terminal / @swarm)"]
    end
    subgraph Workbench["右侧双层复合工作台 (按需滑出 48% / min 440px)"]
      Rail["顶层常驻模式轨: Review | Plan | Code | Agents | Preview"]
      Stage["主视口: 左树(200px)右码编辑器(⌘L回传) / Hunk Diff / Plan行内批注 / 并行泳道与锁矩阵"]
      Drawer["底部可拖拽抽屉: 共管 PTY 终端 + 后台常驻进程管理器"]
    end
  end

  subgraph Engine["FastAPI 核心引擎 (Genesis/api)"]
    TurnExec["TurnExecutor + AgentStateMachine"]
    Mesh["MultiAgentMesh (唯一子代理引擎) + WorkspaceLockManager"]
    Coord["ApprovalCoordinator + SessionEventBus"]
    PatchSvc["SafePatchReverter (文件/Hunk 逆向回滚 + Git 工作树双源状态)"]
  end

  Composer -->|"ContextChips + @swarm/@plan"| TurnExec
  TurnExec -->|"spawn / wait / steer / close"| Mesh
  Mesh -->|"StreamChannel.SUBAGENT (无截断报告/Token/写锁矩阵)"| Workbench
  Mesh -->|"PermissionDecision.ASK 单协程挂起"| Coord
  Coord -->|"带 agent_id 确认信封"| ApprovalBar
  Stage -->|"⌘L 代码选区 / Plan 行内批注"| Composer
  Stage -->|"单文件/Hunk 安全回滚"| PatchSvc
```

---

## 三、 四阶段详细重构任务拆解

### Phase 1：Design System 落地、清退 4370 行异构皮肤与重塑同轴对话流

**阶段验收目标**：全站消灭散装硬编码杂色与 13 种混乱字号；深/浅/跟随系统真双主题零闪烁切换；清退羊皮纸等 3 套异构确认皮肤；对话区实现御三家同款左对齐无气泡排版与 1px 左轨极简工具流。

1. **建立 CSS Variables、字体与滚动条标准底座**
   - **`[MODIFY]`** `Genesis/web/app/globals.css`：写入 `:root` / `html[data-theme="dark"]` / `html[data-theme="light"]` 变量集与 `color-scheme`；卸载 `@fontsource/newsreader` 导入；依据 Modern Web Guidance 修复 `.scrollbar-hover` 混写 `scrollbar-color`（带动画）与 `::-webkit-scrollbar` 导致 WebKit 闪烁失效的 Bug（用 `@supports not (scrollbar-color: auto)` 隔离回退且禁止 `transition: scrollbar-color`）。
   - **`[MODIFY]`** `Genesis/web/tailwind.config.ts`：映射全部语义色变量，接入 `app/layout.tsx` 已加载却未启用的 `--font-geist-sans` 与 `--font-geist-mono`，收口 6 档语义字阶（`2xs: 11px`、`xs: 12px`、`sm: 13px`、`prose: 14.5px/1.65`、`code: 12.5px`、`title: 16px`）与 3 档圆角（`ctrl: 4px`、`card: 8px`、`modal: 12px`）。
   - **`[MODIFY]`** `Genesis/web/app/layout.tsx`：注入 `<meta name="color-scheme" content="light dark" />` 与首屏同步防闪烁（Zero-FOUC）主题脚本。
2. **沉淀 `components/ui/` 基础原子组件规范**
   - **`[NEW]`** `Genesis/web/components/ui/{Button,IconButton,Badge,Kbd,SegmentedControl,Tooltip,PanelHeader}.tsx`：统一 `28px/32px` 控件高度、1px hairline 描边、焦点环与中性状态点徽章（禁止业务层再散写彩虹色 Tailwind 类）。
3. **打通真双主题开关并清退 4,370 行异构确认卡皮肤**
   - **`[MODIFY]`** `Genesis/web/stores/useSettingsStore.ts` & `Genesis/web/app/(main)/settings/components/AppearanceTab.tsx`：实现 `theme: "dark" | "light" | "system"` 持久化与系统 `prefers-color-scheme` 实时监听，激活 `AppearanceTab` 主题卡片点击切换，删除 `serifReading` 与气泡皮肤选择器。
   - **`[DELETE]`**
     - `Genesis/web/components/agent-confirmation/styles/ParchmentStyle.tsx`
     - `Genesis/web/components/agent-confirmation/styles/MaterialStyle.tsx`
     - `Genesis/web/components/agent-confirmation/styles/CharcoalStyle.tsx`
     - `Genesis/web/components/agent-confirmation/StylePreferenceSwitcher.tsx`
     - `Genesis/web/components/agent-confirmation/confirm-tokens.css`
   - **`[MODIFY]`** `Genesis/web/components/agent-confirmation/ConfirmationDock.tsx` & `Genesis/web/components/agent-confirmation/styles/ConfirmationCardCore.tsx`：将 1946 行核心卡拆解瘦身为单一原生 IDE 风格审批组件（`IDEConfirmationCard.tsx` + `ToolApprovalBody.tsx` + `ClarificationFormBody.tsx`，每文件 `<= 320` 行），同时在头部预留 `[Subagent Badge]` 槽位供 Phase 3 冒泡审批直接复用。
4. **主工作台外壳与无气泡同轴对话流重构**
   - **`[MODIFY]`** `Genesis/web/app/(main)/layout.tsx`、`Genesis/web/components/sidebar/Sidebar.tsx`、`Genesis/web/components/sidebar/ProjectTree.tsx`：统一应用 `bg-canvas` / `bg-panel` / `border-hairline`，左侧栏宽收敛至 `240px`；顶栏右侧增设工作台快捷态势胶囊组（未展开工作台时展示待审变更数、活跃子代理数、终端运行指示）。
   - **`[MODIFY]`** `Genesis/web/components/chat/UserMessageItem.tsx`：废除 `#183E76` 右对齐深蓝发光圆泡，改为**左对齐通栏微凸指令面板**（`bg-surface border border-hairline rounded-card px-3.5 py-2.5`）。
   - **`[MODIFY]`** `Genesis/web/components/chat/{AssistantMessageItem,ActionTimeline,ActionTimelineEntry,ThinkingAccordion,MarkdownRenderer,CodeBlock,EmptyStateView}.tsx`：
     - 去掉“盒套盒”背景框，思考链与工具流统一为**无外框 + 左侧 1px 垂直引导轨 + 单行高信噪比折叠项**；
     - **`[NEW]`** `Genesis/web/components/chat/LiveFocusBar.tsx` 在流式生成顶部单行动态汇总当前执行焦点；
     - 代码路径行内芯片改为克制的 `bg-elevated border-hairline font-mono text-code`。

---

### Phase 2：双层复合式右侧工作台（Compound Workbench）与安全回滚闭环

**阶段验收目标**：右侧栏实现智能按需唤醒（`48%` 宽 / 最小 `440px` + 窄屏 `<1180px` 自动折叠左栏）；顶部 5 大一级模式轨 + 底部可停靠终端/后台进程合一抽屉成型；标准 IDE 左树右码 + Monaco `⌘L` 选区回传聊天 + Plan 行内段落批注跑通；后端彻底根除 `git clean -fd` 误删文件隐患。

1. **后端 P0 修复：文件/Hunk 级安全逆向回滚与真实 Git 状态接口**
   - **`[NEW]`** `Genesis/api/migrations/005_safe_snapshot_metadata.sql` & **`[MODIFY]`** `Genesis/api/core/sqlite_db.py`、`Genesis/api/services/workspace_tool_executor.py`：在 `file_snapshots` 表幂等新增 `existed_before`（布尔）与 `post_write_sha256`（文本）；文件写入前实测磁盘存在性，解决空文件（如 `__init__.py`）回滚被误 `unlink()` 的缺陷。
   - **`[NEW]`** `Genesis/api/services/workspace/patch_reverter.py` & **`[MODIFY]`** `Genesis/api/routers/workspace.py`、`Genesis/api/routers/chat.py`：
     - **物理移除单文件回滚中的 `ShadowGitCheckpoint.restore_checkpoint`（`git read-tree --reset -u && git clean -fd`）调用**；
     - 实现单文件哈希冲突检测（若外部已做冲突修改返回 `409`，支持 `force=True`）及可选 `hunk_indices: list[int]` **Hunk 级局部逆向补丁回滚**；
     - 新增 `GET /api/workspace/git_status`（返回 `{ is_git_repo, branch, files: [{ path, status, additions, deletions }] }`）与 `GET /api/workspace/git_diff?path=...`，支撑刷新不丢的真实 Git 工作树审阅。
2. **复合工作台外壳、智能按需滑出与底部终端进程抽屉**
   - **`[MODIFY]`** `Genesis/web/stores/useUIStore.ts`、`Genesis/web/stores/workbench/types.ts`、`Genesis/web/stores/workbench/tabsSlice.ts`：
     - 新空白会话默认 `isRightSidebarOpen: false`，展开默认宽度设为 `Math.max(440, Math.round(viewportWidth * 0.48))`（废除 `260px`）；
     - 建立 `activeMode: "review" | "plan" | "code" | "agents" | "preview"` 一级状态与 `revealWorkbench(mode, target)` 动作（收到 `plan_proposed`、`workbench_diff`、点击文件芯片/变更卡/子代理详情时自动滑出并聚焦；若 `window.innerWidth < 1180` 自动收起左侧会话栏）。
   - **`[MODIFY]`** `Genesis/web/components/inspector/RightSidebar.tsx` & **`[DELETE]`** `Genesis/web/components/workbench/tabs/NewTabView.tsx`：
     - 顶部改为 `36px` 常驻 **`WorkbenchActivityRail`**（5 个一级模式切换钮 + 实时动态数字/圆点角标 + 终端抽屉开关 + 最大化/收起）；
     - 底部内嵌可拖拽高度（`180px ~ 60%`）的 **`WorkbenchTerminalDrawer.tsx`**：整合共管/独立 PTY 终端（`TerminalTabView.tsx`）与原聊天框顶部的后台常驻进程面板（迁出 `RunningTasksBanner.tsx`，释放聊天输入视野）。
3. **五大一级视图精修（左树右码、`⌘L` 投喂、双源 Hunk Diff、Plan 行内批注）**
   - **`[MODIFY]`** `Genesis/web/components/workbench/tabs/FileExplorerTabView.tsx` & `Genesis/web/components/canvas/MonacoCodeEditor.tsx`：
     - 改为标准 IDE **左窄目录树（`200px`，支持拖拽与一键收起）+ 右侧多文件 Sub-tabs 编辑器**；
     - 支持 `file.ts:40-55` 行区间自动滚动与高亮；
     - 在 Monaco 注册选区浮动条与 `⌘L` 快捷键（`Add to Chat`），将 `{ filePath, startLine, endLine, snippet }` 推入输入框上下文芯片栏。
   - **`[MODIFY]`** `Genesis/web/components/workbench/tabs/ChangesTabView.tsx` & `Genesis/web/components/workbench/DiffReviewBar.tsx`：改为左变更树（`200px`）+ 右 Monaco Diff；顶部支持切换 `本轮补丁 (Session)` 与 `Git 工作树 (Git)`，增加 Hunk 级局部回滚按钮与按 `agent_id` 过滤选择器。
   - **`[NEW]`** `Genesis/web/components/workbench/tabs/PlanArtifactView.tsx`：渲染当前规划文档、Mermaid 图表与步骤检查点；支持悬停段落左侧 `+` 添加多条行内修订批注，底部一键 **`提交 N 条修订意见`** 或 **`批准并执行 (⌘⏎)`**。
   - **`[MODIFY]`** `Genesis/web/components/workbench/tabs/BrowserTabView.tsx`：增加 `Desktop / Tablet / Mobile` 视口宽度切换，移除红渐变横幅改为克制语义状态条，并经 `postMessage` 同步深浅主题。

---

### Phase 3：多智能体协同（Multi-Agent Mesh）前后端统一收口

**阶段验收目标**：彻底废除旧 `SubagentRunner`；建立独立 `StreamChannel.SUBAGENT` 事件协议（无 200 字截断、无主轮 `done` 误杀）；打通子代理冒泡审批（单协程挂起不阻塞兄弟代理）；右侧落地并行泳道 + `WorkspaceLockManager` 写锁矩阵 + 单点插话/终止/按代理看 Diff；输入框支持 `@swarm` 主动开启并行协同。

```mermaid
sequenceDiagram
  participant User as "用户 (Composer / Agents 舱)"
  participant Turn as "主 Agent (TurnExecutor)"
  participant Mesh as "MultiAgentMesh + LockManager"
  participant Sub as "子代理协程 (Worker / Verify)"
  participant Bus as "ApprovalCoordinator + SessionEventBus"
  participant UI as "StreamDispatcher -> Workbench & Dock"

  User->>Turn: "提交任务 (可激活 @swarm 并行协同)"
  Turn->>Mesh: "spawn_agent(mode='code_worker', write_scope=['web/components/**'])"
  Mesh->>UI: "Channel: SUBAGENT | status='running', held_scopes, lock_snapshot"
  Note over Turn,UI: "主轮 SSE 即使结束，后台子代理转由 SessionEventBus 持续推流，绝不误标 completed"
  Sub->>Mesh: "命中需审批命令/操作 (PermissionDecision.ASK)"
  Mesh->>UI: "Channel: SUBAGENT | status='awaiting_approval'"
  Mesh->>Bus: "仅挂起当前子代理 Future (其余并行子代理照常推进)"
  Bus->>UI: "confirmation_required (含 agent_id, agent_role, display_name)"
  User->>Bus: "在 ConfirmationDock 批准/拒绝"
  Bus->>Sub: "唤醒该子代理继续执行"
  Sub->>Mesh: "任务完成，自动释放 write_scope 唤醒排队中的兄弟代理"
  Mesh->>UI: "Channel: SUBAGENT | status='completed' (完整 full_summary, tokens, modified_files)"
```

1. **后端引擎合一、独立通道与冒泡审批闭环**
   - **`[DELETE]`** `Genesis/api/services/subagent_runner.py`；**`[MODIFY]`** `Genesis/api/services/agent_state_machine.py` & `Genesis/api/services/tool_adapter.py`：下线 `workspace__dispatch_subagent`，全量收敛至异步四原语 `spawn_agent / wait_agent / send_input / close_agent`。
   - **`[MODIFY]`** `Genesis/api/models/schemas/stream_envelope.py` & `Genesis/api/services/multi_agent_mesh.py`：
     - 新增 `StreamChannel.SUBAGENT = "subagent"`；
     - `SubagentInfo` 增加 `tokens_used`、`waiting_on_agent_id`、`waiting_scope`、`status` 扩展 `WAITING_LOCK` 与 `AWAITING_APPROVAL`；
     - `spawn_agent` 默认开启带超时（`45s`）的异步锁排队并实时广播锁等待拓扑关系，释放写锁时自动唤醒并广播锁转移；
     - 修复 `[:200]` 报告截断，下发完整 `full_summary`、`modified_files`、`tokens_used`、`duration_ms`；当主轮 `parent_emitter` 已关闭时自动通过 `session_event_bus` 持续广播至 `/api/chat/{sid}/events`。
   - **`[MODIFY]`** `Genesis/api/services/tool_execution_pipeline.py` & `Genesis/api/services/chat/approval_coordinator.py`：替换子代理 `PermissionDecision.ASK` 硬拦截逻辑，接入异步审批挂起回调，携带 `agent_id` 与子代理角色名冒泡至主会话 `ConfirmationDock`。
   - **`[MODIFY]`** `Genesis/api/services/chat/turn_executor.py`：支持 `swarm_mode: bool` 请求参数，开启后向主 Agent 注入并行探索 → 无冲突 `write_scope` 并行实现 → 独立测试验证的标准编排协议。
2. **前端协议收口、并行聚合条与右侧协同态势舱**
   - **`[MODIFY]`** `Genesis/web/services/streamDispatcher.ts` & `Genesis/web/stores/workbench/subagentSlice.ts`：删除 `agent-${tcId}` 脏映射；移除 `case "done"` 中强行将运行中子代理标为 `completed` 的错误清理；将 `/api/chat/{sid}/events` 旁路子代理帧统一喂入 `streamDispatcher`；为子代理产生的文件补丁打上 `agentId` 标签。
   - **`[MODIFY]`** `Genesis/web/components/chat/InlineSubAgentCard.tsx` & **`[NEW]`** `Genesis/web/components/chat/ParallelSubAgentGroup.tsx`：单代理收敛为 `32px` 单行高密度状态条（隐藏内部哈希 ID）；同轮 `>= 2` 个并行子代理自动聚合为紧凑并行组视图。
   - **`[MODIFY]`** `Genesis/web/components/workbench/tabs/SubagentTabView.tsx`：重构为上下双区**多智能体态势控制台**：
     - **上半区**：并行泳道进度列表 + `WorkspaceLockManager` 实时写锁占用/等待矩阵；
     - **下半区**：选中代理详情（执行步骤 & 完整 Markdown 报告 / 思考链 / 该代理修改文件清单一键跳 `Review` 过滤 Diff）+ 底部常驻 **Inline Steer 实时插话框** 与 **单点终止释放写锁按钮**。

---

### Phase 4：多源上下文引擎（`@`）、全局命令面板（`⌘K`）与巨石文件拆解

**阶段验收目标**：输入框 `@` 支持工作区文件/目录/Git未提交变更/终端输出秒级装配（且不击穿历史 Prefix KV Cache）；`⌘K` 升级为全局 IDE 命令中枢；前后端 `1000+` 行核心巨石文件按单一职责完成模块化拆解。

1. **`@` 多源上下文胶囊装配引擎**
   - **`[MODIFY]`** `Genesis/api/routers/workspace.py`：新增 `GET /api/workspace/search_paths?q=...&limit=30` 毫秒级工作区相对路径模糊检索接口（忽略构建与依赖目录；Web 纯本地句柄态由前端目录树缓存兜底）。
   - **`[NEW]`** `Genesis/web/components/chat/ContextChipsBar.tsx` & **`[MODIFY]`** `Genesis/web/components/chat/SkillMentionDropdown.tsx`、`Genesis/web/components/chat/ChatInputBar.tsx`：
     - 支持 `@文件`、`@目录`、`@git-diff`（当前工作区未提交 Diff）、`@terminal`（共管终端最近 80 行输出）、`@swarm`、`@plan` 及已安装 Skill/MCP，与 Phase 2 的编辑器 `⌘L` 选区共用统一的顶部紧凑 `ContextChip` 栏；
     - **`[MODIFY]`** `Genesis/api/services/context_compiler.py`：将 `attached_contexts` 仅在当轮 User Message 末尾编译为结构化 `<attached_context>` 标签块，严禁回写改动历史轮次消息，确保 Prefix KV Cache 稳定命中。
2. **`⌘K` 全局命令面板（Command Palette）**
   - **`[NEW]`** `Genesis/web/components/command/CommandPaletteModal.tsx`（替换旧 `Genesis/web/components/sidebar/HistorySearchModal.tsx`）：统一接管 `⌘K` / `⌘P`，支持「秒搜并打开工作区文件至右侧编辑器」「切换工作台 5 大视图与开关底部终端」「切换深/浅/系统主题」「开启 `@plan` / `@swarm`」「一键终止所有活跃子代理/后台进程」「搜索历史与归档会话」。
3. **核心巨石文件模块化拆解与仓库卫生治理**
   - `Genesis/web/services/streamDispatcher.ts`（1433 行）→ 拆分为 `Genesis/web/services/stream/{StreamDispatcher,envelopeNormalizer,highFreqBuffer,subagentChannelRouter,controlEventRouter}.ts`（每文件 `<= 380` 行）。
   - `Genesis/web/stores/useChatStore.ts`（1556 行）→ 拆分为 `Genesis/web/stores/chat/{messagesSlice,streamFrameSlice,steeringSlice,composerContextSlice}.ts`。
   - `Genesis/web/components/chat/ChatInputBar.tsx`（968 行）→ 拆分为 `ChatInputBar.tsx`、`ContextChipsBar.tsx`、`ComposerToolbar.tsx`、`WorkspaceBindBanner.tsx`。
   - `Genesis/api/services/workspace_tool_executor.py`（1657 行）→ 抽离 `services/workspace/patch_reverter.py` 与 `services/workspace/process_supervisor.py`。
   - 清理 `Genesis/web/stores/examples/` 演示死代码，收紧 `.gitignore` 屏蔽运行态 `.db` 与临时测试产物。

---

## 四、 强制验证矩阵与重规划守卫（Verification & Re-plan Guards）

### 每个 Phase 必跑的 4 道硬门禁命令

```bash
# 1. 前端 Vitest 单元与组件回归测试
cd /Users/lyon/Desktop/agentProject/Genesis/web && pnpm test

# 2. 后端 PyTest 全量回归测试
cd /Users/lyon/Desktop/agentProject/Genesis/api && uv run pytest -q

# 3. Web 端标准生产构建校验
cd /Users/lyon/Desktop/agentProject/Genesis/web && pnpm build

# 4. Electron 桌面端纯静态导出 (output: 'export') 零死角校验
cd /Users/lyon/Desktop/agentProject/Genesis/web && npx cross-env DESKTOP_BUILD=true pnpm build
```

### 异常中止与重规划触发条件（Re-plan If）

- 若 `DESKTOP_BUILD=true pnpm build` 报任何动态路由或服务端渲染错误，立即阻断合并并回退至纯客户端/FastAPI 通信实现；
- 若 SQLite 与 PostgreSQL（Supabase）迁移脚本在 `test_phase2_db_dual_mode.py` 中出现字段类型不兼容，优先采用双端通用基础类型并在 Repository 层做归一化；
- 若旧历史会话中持久化的 `dispatch_subagent` 消息在新 UI 下无法正常渲染摘要，必须在前端归一化适配器补齐只读向下兼容用例后再进入下一阶段。
