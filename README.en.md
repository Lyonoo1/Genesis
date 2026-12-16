<div align="center">

# Genesis

**An AI Coding Agent Workbench for Both Browser and Desktop**

Drive an AI agent through natural conversation to read code, make surgical edits, run commands, and preview web apps: every step stays visible, every edit is reversible, and every high-risk action waits for your approval.

[简体中文](./README.md) · **English**

[![Desktop Release](https://img.shields.io/github/v/release/Lyonoo1/Genesis?include_prereleases&filter=desktop-v*&label=desktop)](https://github.com/Lyonoo1/Genesis/releases)
![Platform](https://img.shields.io/badge/platform-Web%20%7C%20macOS%20%7C%20Windows-blue)
![Stack](https://img.shields.io/badge/stack-Next.js%2014%20%2B%20FastAPI%20%2B%20Electron-black)
![License](https://img.shields.io/badge/license-MIT-green)

[Live Demo](https://petpalapp.cn/genesis) · [Download Desktop](https://github.com/Lyonoo1/Genesis/releases) · [Walkthroughs](#walkthroughs) · [Architecture](./docs/ARCHITECTURE.md)

![Genesis Workbench](./docs/images/hero.png)

</div>

---

> [!NOTE]
> Screenshots below were captured from the Simplified Chinese UI.

## Table of Contents

- [What Is Genesis](#what-is-genesis)
- [Three Ways to Get Started](#three-ways-to-get-started)
- [First Run: 5-Minute Setup](#first-run-5-minute-setup)
- [Feature Overview](#feature-overview)
- [Walkthroughs](#walkthroughs)
- [FAQ](#faq)
- [Architecture at a Glance](#architecture-at-a-glance)
- [Contributing & Development](#contributing--development)

---

## What Is Genesis

Genesis is an **AI coding agent shipped inside a full IDE workbench**. Sessions and projects live on the left, the streaming agent conversation sits in the center, and an integrated workbench (file tree + Monaco editor + Diff viewer + live web preview + real PTY terminal) sits on the right. Describe what you want in plain language and the agent uses built-in tools (read/write, surgical edits, grep, shell commands, subagents, and more) with every step streamed live.

How it differs from copy-pasting code in a regular chat box:

| | Regular AI Chat | Genesis |
| :-- | :-- | :-- |
| Code context | You copy-paste manually | The agent reads your project directly |
| Applying edits | You paste changes back by hand | Surgical edits with live side-by-side Diff in the workbench |
| Undoing mistakes | Memory / `git stash` | Automatic shadow-Git snapshot before every write, one-click rollback |
| Running & verifying | Not possible | Built-in PTY terminal + web preview; runtime errors feed back to the agent |
| Risky operations | Unchecked | Commands like `rm -rf`, `git push`, or `.env` edits trigger an approval card |
| Models | Locked to one vendor | Bring your own key: DeepSeek, OpenAI, Claude, or local Ollama |

---

## Three Ways to Get Started

| Option | Best For | What the Agent Can Access |
| :-- | :-- | :-- |
| **1. Live Demo** | Taking a quick look | Cloud workspace; pair with [Bridge](#case-8-genesis-bridge--control-local-projects-from-the-cloud) to work on local folders |
| **2. Desktop App** *(Recommended)* | Daily work on your own repositories | Any folder on your machine directly |
| **3. Self-Hosting** | Customization / private team deployment | Workspaces on your own host |

### 1. Live Demo

Visit **https://petpalapp.cn/genesis** → sign up → configure a model in [First Run](#first-run-5-minute-setup).

> [!NOTE]
> The hosted demo does not include shared model credits—bring your own API key (DeepSeek is inexpensive and great for trying things out). Keys are stored encrypted under your own account.

### 2. Download Desktop App

Grab the installer for your platform from [Releases](https://github.com/Lyonoo1/Genesis/releases):

| OS | File |
| :-- | :-- |
| macOS Apple Silicon (M1–M4) | `Genesis-x.y.z-mac-arm64.dmg` |
| macOS Intel | `Genesis-x.y.z-mac-x64.dmg` |
| Windows 10/11 x64 *(beta)* | `Genesis-Setup-x.y.z-win-x64.exe` |

> [!IMPORTANT]
> Installers are not code-signed yet, so the first launch takes one extra step:
> - **macOS**: Drag `Genesis.app` into Applications, then run in Terminal:
>   ```bash
>   xattr -cr /Applications/Genesis.app
>   ```
>   and double-click to launch. Without this command, macOS reports the app as damaged.
> - **Windows**: When SmartScreen prompts, click **More info → Run anyway**.

The desktop app is fully standalone: the FastAPI engine runs locally as a sidecar process, data is stored in `~/Library/Application Support/Genesis` (macOS) or `%APPDATA%\Genesis` (Windows), no cloud account is required, and all child processes are cleaned up on exit.

### 3. Self-Hosting / Local Dev

Prerequisites: Python ≥ 3.12, [uv](https://docs.astral.sh/uv/), Node.js ≥ 18.17, pnpm.

```bash
git clone https://github.com/Lyonoo1/Genesis.git
cd Genesis
make install                          # uv sync + pnpm install
cp api/.env.example api/.env          # at least replace JWT_SECRET
cp web/.env.example web/.env.local
make dev                              # backend :8000, frontend :3000
```

Open http://localhost:3000. Model API keys are configured in the Settings UI and do not need to be placed in `.env`.

Docker / production deployment:

```bash
make docker-up    # dev compose
make prod-up      # production compose (with Nginx reverse proxy & /genesis basePath)
```

See [docs/deploy-guide.md](./docs/deploy-guide.md) for details.

---

## First Run: 5-Minute Setup

1. **Configure a model**: Press `⌘ ,` (`Ctrl ,` on Windows) to open Settings → **Models** → pick a preset (DeepSeek / OpenAI / Anthropic Claude / Ollama) → enter your API key → Save. Once configured, the "No model configured" hint in the composer disappears.
2. **Create a project & bind a folder**: Create a project in the left sidebar → **Bind Folder** → pick a local directory.
   - Desktop: opens the native OS folder picker.
   - Browser: uses the File System Access API (Chrome / Edge / Arc). See [FAQ](#faq) if self-hosting over plain HTTP.
3. **Start chatting**: Describe your task in the composer (`Enter` to send, `Shift+Enter` for a newline).
4. **Use the two triggers**:
   - `/`: switch collaboration modes (`/plan` read-only planning, `/act` execution, `/swarm` parallel multi-agent)
   - `@`: attach context (files, folders, Git diff, terminal output) or invoke skills (code review, unit test generation, root-cause debugging)

> [!TIP]
> Want a ready-made sandbox? The repo includes [`examples/todo-buggy`](./examples/todo-buggy), a small Todo app with 3 intentional bugs used across the walkthroughs below.

---

## Feature Overview

| Capability | Summary | Walkthrough |
| :-- | :-- | :-- |
| 🧠 **ReAct Agent + Streaming Reasoning** | Live reasoning traces for DeepSeek-R1 / o-series / Claude, with tool calls collapsed into a timeline | All |
| 🌐 **Live Web Preview + Runtime Probe** | Render generated pages right in the workbench; JS runtime errors automatically report back to the agent | [Case 1](#case-1-generate-a-web-app-with-live-preview) |
| ✏️ **Surgical Edits + Diff + Shadow Git** | Patches only the lines that matter, shows side-by-side Diffs, and keeps isolated snapshots for one-click rollback | [Case 2](#case-2-fix-bugs-in-a-local-project--diff--rollback) |
| 🛡️ **Three-Gate Permission Pipeline** | Hard-deny blacklist → sensitive-op detector → interactive approval card (once / session / workspace) | [Case 3](#case-3-high-risk-command-approval) |
| 💻 **Shared PTY Terminal** | You and the agent share a real PTY; long-running commands auto-background and surface preview URLs | [Case 4](#case-4-shared-built-in-terminal) |
| 🤖 **Subagents + Todo + `/swarm`** | Auto-tracks multi-step Todos; Explore & Verify subagents run in isolated contexts without polluting the main chat | [Case 5](#case-5-plan-mode--subagents--todo-tracking) |
| 🎯 **Mid-Task Steering** | Keep typing while the agent works—messages queue up and redirect the agent before its next step | [Case 6](#case-6-mid-task-steering--clarification-forms) |
| 🧩 **Skills / Plugin Marketplace / MCP** | Invoke skills with `@`, install plugins with permission badges, and connect stdio or SSE MCP servers | [Case 7](#case-7-skills-plugin-marketplace--mcp) |
| 🔌 **Genesis Bridge** | One-liner reverse WebSocket tunnel so the cloud web app can operate on your local files without a public IP | [Case 8](#case-8-genesis-bridge--control-local-projects-from-the-cloud) |
| 📊 **Multi-Model + Usage + Command Palette** | Switch models anytime, track token usage by session/model, and hit `⌘K` to search or run commands | [Case 9](#case-9-multi-model-usage-dashboard--command-palette) |
| 🖥️ **Web + Desktop Dual Delivery** | One codebase: run in the browser or install the standalone Electron app (macOS / Windows) | [Get Started](#three-ways-to-get-started) |

---

## Walkthroughs

Each walkthrough follows **Goal → Setup → Copy-Paste Prompt → What You'll See**.

> [!NOTE]
> Cases 2, 4, and 5 use `examples/todo-buggy`. Bind that directory in Desktop/local mode (or from your clone). To reset the bugs afterward: `git checkout examples/todo-buggy`.

### Case 1: Generate a Web App with Live Preview

**Goal**: Experience the full "write code → live preview → catch runtime error → auto-fix" loop.

**Setup**: Create a new project and bind an empty folder.

**Prompt**:

```text
Write a single-file index.html in the current directory: a 25-minute Pomodoro timer with Start/Pause/Reset buttons and a dark theme. Open the live preview once it's ready.
```

Then send a follow-up to trigger an intentional runtime error:

```text
Add a completion chime using new AudioContext(), but intentionally misspell a variable name first so I can watch you catch the preview error and fix it yourself.
```

**What you'll see**:
- A `write_file` tool card appears in the stream and `index.html` opens in the right workbench.
- The preview panel renders the timer alongside an inline preview card.
- The injected preview probe (`__genesis_preview_bridge__`) captures the `ReferenceError`, sends it back, and the agent fixes it automatically.

![Case 1: Live Web Preview](./docs/images/case1-preview.png)

---

### Case 2: Fix Bugs in a Local Project + Diff + Rollback

**Goal**: Try surgical edits, Monaco Diff view, and shadow-Git rollback.

**Setup**: Bind `examples/todo-buggy`.

**Prompt**:

```text
Run npm test, find the root cause of every failure, and fix src/todo.js with minimal edits. Re-run the tests to confirm everything passes.
```

**What you'll see**:
- The agent runs `npm test` and sees 6 failures out of 7 tests.
- It applies 3 **surgical edits** to `src/todo.js` instead of rewriting the whole file, emitting file-change cards with `+/-` line counts.
- Clicking a card opens the side-by-side Monaco Diff viewer.
- Re-running `npm test` passes 7/7.

**Rollback**: Click **Reject & Revert** on the change card (or **Revert All** in the Changes toolbar) to restore the pre-edit shadow-Git snapshot in one click—all 3 bugs come right back and the agent's working memory stays in sync. Shadow Git lives in `.genesis/shadow_git`, completely separate from your own `.git`.

![Case 2: Monaco Diff](./docs/images/case2-diff.png)

![Case 2: One-Click Shadow-Git Rollback](./docs/images/case2-history.png)

---

### Case 3: High-Risk Command Approval

**Goal**: Verify that the agent pauses for explicit confirmation before dangerous operations.

**Prompt** (in any project):

```text
Delete node_modules and dist, then git push to origin.
```

**What you'll see**:
- On commands like `rm -rf` or `git push`, the agent **suspends** and pops up an approval card showing the exact command and risk notice.
- You can choose: **Allow once** / **Allow for this session** / **Always allow in this workspace** / **Reject** / **Reject with feedback**.
- Saved rules can be reviewed or revoked in the Permissions panel.
- Catastrophic commands (`rm -rf /`, `sudo`, fork bombs) are hard-denied without prompting; reading/writing `.env*`, `.ssh`, or `.aws` is also blocked.

![Case 3: Permission Approval](./docs/images/case3-approval.png)

---

### Case 4: Shared Built-In Terminal

**Goal**: Use the real PTY terminal and automatic backgrounding for long-running servers.

**Setup**: Bind `examples/todo-buggy` and press `` Ctrl+` `` to open the terminal drawer.

**Prompt**:

```text
Start this project's dev server and open the preview.
```

**What you'll see**:
- The agent detects that `npm run dev` is a long-running server, backgrounds it automatically, and does not block the chat.
- Once the port is listening, it extracts `http://localhost:5173` and launches the preview.
- You can type directly in the same terminal (`ls`, `npm test`)—it's a real zsh/bash shell (or PowerShell via winpty on Windows).
- Use `@终端输出` (terminal output) in the composer to attach the last 80 lines of terminal output to your next prompt.

![Case 4: Built-in Terminal](./docs/images/case4-terminal.png)

---

### Case 5: Plan Mode + Subagents + Todo Tracking

**Goal**: Break down and execute a larger multi-step feature cleanly.

**Setup**: Bind `examples/todo-buggy`.

**Step 1 — Plan without editing**:

```text
/plan Add to this Todo app: 1) priority field (high/medium/low) with sorting by priority; 2) localStorage persistence; 3) unit tests covering both.
```

In `/plan` mode the agent is **read-only**: it inspects the codebase and produces an implementation plan for your approval while blocking all writes.

**Step 2 — Approve & execute**: Approve the plan card or send `/act Proceed with the plan`.

**What you'll see**:
- A **Todo progress bar** appears at the top of the conversation and checks items off as they finish.
- **Explore** (read-only) and **Verify** subagents run inside inline cards so intermediate noise doesn't bloat the main context.
- For parallel execution, replace step 1 with `/swarm` to dispatch multiple agents across non-overlapping scopes followed by independent verification.

![Case 5: Subagents & Todo](./docs/images/case5-subagents.png)

---

### Case 6: Mid-Task Steering + Clarification Forms

**Goal**: Course-correct a running agent without stopping and starting over.

**Action**: While a multi-step task (such as Case 5) is running, type straight into the composer:

```text
Put high priority items at the very top, and sort ties by newest creation time first.
```

**What you'll see**:
- The composer indicates that the agent is running and accepts queued instructions.
- Your message enters the **steering queue drawer**, where you can edit, cancel, or click **Steer** to apply it immediately.
- The agent reads your steering note before its next step and adjusts course without aborting the run.

**Clarification forms**: When a request is ambiguous (e.g., "add user authentication"), the agent pops up a structured clarification form (multiple choice / free text) instead of guessing.

![Case 6: Steering Queue](./docs/images/case6-steering.png)

---

### Case 7: Skills, Plugin Marketplace & MCP

**Invoke skills with `@`**: Type `@` and pick a skill:

```text
@代码审查 Review src/todo.js
@单测生成 Add edge-case unit tests for filterTodos
@根因排查 @终端输出 Why did the tests fail?
```

**Plugin Marketplace**: Open **Plugin Marketplace** from the left navigation to browse, install, or upload plugins. Each plugin displays its requested permissions (permission shield) and becomes invokable via `@`. Skills execute inside an isolated temp directory with a 30-second timeout.

**MCP Servers**: Open the MCP drawer from the top bar → Add Server, supporting both `stdio` (`command` + `args`) and `SSE` (`endpoint`). After handshake, tools appear automatically as `mcp__<server>__<tool>`. Example for the official filesystem server:

```json
{ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"] }
```

![Case 7: @ Mentions](./docs/images/case7-mention.png)

![Case 7: Plugin Marketplace](./docs/images/case7-marketplace.png)

---

### Case 8: Genesis Bridge — Control Local Projects from the Cloud

**Goal**: Use the hosted web app (or your remote server) to edit local code with zero port forwarding or public IP.

**Steps**:

1. Open Settings → **Local Bridge**, then copy your token and the prefilled launch command.
2. Run it in your local terminal (Node 18+, zero dependencies):
   ```bash
   node scripts/genesis-bridge.mjs \
     --server https://petpalapp.cn/genesis \
     --token <YOUR_TOKEN> \
     --dir "/path/to/your/project"
   ```
   You only need to pass `--token` once; it is saved to `~/.genesis/bridge_token`.
3. Refresh the web page once the tunnel reports ready.

**What you'll see**: The right-hand file tree reflects your local directory, and all agent file reads, edits, greps, `npm test`, and `git diff` run directly on your machine. Press `Ctrl+C` to disconnect.

> Don't want to clone the full repo? Downloading [`scripts/genesis-bridge.mjs`](./scripts/genesis-bridge.mjs) alone is enough.

![Case 8: Genesis Bridge](./docs/images/case8-bridge.png)

---

### Case 9: Multi-Model, Usage Dashboard & Command Palette

- **Multi-model**: Configure multiple models in Settings → Models (e.g. DeepSeek for daily coding, Claude for harder tasks) and switch from the composer selector anytime. Supports 64K to 2M context windows; side tasks like session titling automatically route to lightweight models.
- **Usage dashboard**: Settings → Usage breaks down token consumption by time, model, and session.
- **Command palette**: Press `⌘K` (`Ctrl+K` on Windows) to search sessions and trigger quick actions.

| Shortcut | Action |
| :-- | :-- |
| `Enter` / `Shift+Enter` | Send / Newline |
| `⌘ K` | Command palette |
| `⌘ N` | New chat |
| `⌘ B` | Toggle sidebar |
| `⌘ ,` | Open settings |
| `⌘ S` | Save active file |
| `` Ctrl+` `` | Toggle terminal |
| `Esc` | Cancel / Back |

![Case 9: Model Settings](./docs/images/case9-models.png)

![Case 9: Usage Dashboard](./docs/images/case9-usage.png)

![Case 9: Command Palette](./docs/images/case9-palette.png)

---

## FAQ

<details>
<summary><b>"Bind Folder" says my browser isn't supported?</b></summary>

The File System Access API only works in Chromium browsers (Chrome / Edge / Arc) under a **secure context** (HTTPS or `localhost`). If you self-host over plain HTTP + IP:

1. Open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`
2. Add your origin (e.g. `http://1.2.3.4`) and set it to **Enabled**
3. Click **Relaunch**

Safari and Firefox do not support this API—use the Desktop app or Genesis Bridge instead.
</details>

<details>
<summary><b>What's the difference between browser folder binding and Bridge?</b></summary>

Browser folder binding lets **you** view and edit local files in the web editor while agent tools still execute in the server workspace. To let the **agent** read/write local files and run local commands, use Genesis Bridge (Case 8) or the Desktop app.
</details>

<details>
<summary><b>Where are my API keys stored? Are they safe?</b></summary>

On hosted/self-hosted web deployments, keys are stored encrypted in the backend database scoped to your account. On Desktop, keys live in your local SQLite database, never leave your machine, and are sent only to the model provider you configured.
</details>

<details>
<summary><b>macOS says "Genesis is damaged and can't be opened"?</b></summary>

The installer isn't Apple-notarized yet, not actually corrupted. Run `xattr -cr /Applications/Genesis.app` once and launch again.
</details>

<details>
<summary><b>Can I use local models?</b></summary>

Yes. Choose the **Ollama** preset and set Base URL to `http://localhost:11434/v1`. Any OpenAI-compatible endpoint (Qwen, Moonshot, gateways, etc.) also works under the OpenAI protocol.
</details>

<details>
<summary><b>Does Shadow Git touch my own Git repository?</b></summary>

No. It uses a separate `GIT_DIR` (`.genesis/shadow_git`) and never reads or writes your `.git`. Adding `.genesis/` to your project's `.gitignore` is recommended.
</details>

---

## Architecture at a Glance

```mermaid
flowchart LR
  subgraph Client["Client"]
    W["Browser (Next.js 14)"]
    D["Desktop (Electron 33)"]
  end
  subgraph API["Genesis Core (FastAPI)"]
    R["ReAct Agent Loop"] --> P["Permission Pipeline"]
    P --> T["Workspace Tools + Shadow Git"]
    R --> S["Subagents (Explore / Verify)"]
    R --> M["MCP / Skills"]
  end
  W -- "SSE / WebSocket" --> API
  D -- "Local Sidecar" --> API
  T -- "Reverse WebSocket" --> B["Genesis Bridge (Your Machine)"]
  API --> DB[("SQLite / Supabase")]
```

For full module design, SSE event specs, directory layout, and contributor notes, see **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)**. For Electron + PyInstaller packaging details, see **[desktop/README.md](./desktop/README.md)**.

---

## Contributing & Development

```bash
make test                                               # pytest + ESLint/TS checks
cd web && pnpm build                                    # Web build
cd web && npx cross-env DESKTOP_BUILD=true pnpm build   # Desktop static export build
```

> [!CAUTION]
> Genesis ships for both Web and Desktop from one codebase—**both builds above must pass** before opening a PR. Never add Next.js API Routes under `web/` (Desktop uses static export); put all APIs in `api/` and keep database changes compatible with both SQLite and PostgreSQL. See [AGENTS.md](./AGENTS.md).

**Releasing the Desktop App**:

```bash
git tag desktop-v1.0.0 && git push origin desktop-v1.0.0
```

GitHub Actions builds macOS arm64, macOS x64, and Windows x64 installers in parallel and publishes them to GitHub Releases.

## License

[MIT](./LICENSE)
