import asyncio
import json
import logging
import os
import re
from typing import Any, AsyncGenerator, Optional

from core.workspace_guard import (
    get_api_source_root,
    get_isolated_sandbox_workspace,
    is_forbidden_workspace_path,
    is_restricted_env,
    is_sandbox_root_path,
)
from models.schemas.chat import ChatRequest
from repositories.mcp_repository import McpRepository
from repositories.message_repository import MessageRepository
from repositories.project_repository import ProjectRepository
from repositories.session_repository import SessionRepository
from repositories.skill_repository import SkillRepository
from services.agent_state_machine import (
    AgentStateMachine,
    PreemptiveController,
    tool_registry,
)
from services.chat.stream_orchestrator import stream_orchestrator
from services.context_manager import ContextManager, context_manager
from services.llm_adapter import LLMAdapter, StreamChunk, llm_adapter
from services.mcp_client import McpClientManager, mcp_client_manager
from services.permission_manager import permission_manager
from services.skill_engine import SkillEngine, skill_engine
from services.tool_adapter import ToolAdapter
import services.multi_agent_mesh  # noqa: F401 - 确保多代理工具注册到 tool_registry
import services.pty_tool_bridge  # noqa: F401 - 确保 PTY 工具注册到 tool_registry

logger = logging.getLogger("genesis.chat_service")

# Codex 范式：纯日常问候门控正则
GREETING_PATTERN = re.compile(
    r"^(你好[啊呀嘛呢]?|您好|hi|hello|hey|在吗|在么|早|早安|晚安|哈喽|早上好|下午好|晚上好)[\s!！。.~?？]*$",
    re.IGNORECASE,
)

# 全局正在运行的生成任务注册表: "{user_id}:{session_id}" -> asyncio.Task
RUNNING_TASKS: dict[str, asyncio.Task] = {}


def format_sse(event: str, data: dict[str, Any]) -> str:
    """按 W3C 标准格式化 SSE 消息报文"""
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


# 类似 Claude 架构的轻量模型旁路分流映射表 (避免主模型/思考模型产生高额延迟和成本)
FAST_TITLE_MODEL_MAPPING: dict[str, str] = {
    "deepseek-reasoner": "deepseek-chat",
    "deepseek-r1": "deepseek-chat",
    "deepseek-flash": "deepseek-chat",
    "o1": "gpt-4o-mini",
    "o1-mini": "gpt-4o-mini",
    "o3-mini": "gpt-4o-mini",
    "gpt-4o": "gpt-4o-mini",
    "claude-3-7-sonnet": "claude-3-5-haiku",
    "claude-3-5-sonnet": "claude-3-5-haiku",
    "claude-3-opus": "claude-3-haiku",
}


class ChatService:
    """Agent ReAct Loop 核心编排引擎：驱动多步 Tool Calling、状态机、抢占控制与流式信封推送"""

    def __init__(
        self,
        message_repo: Optional[MessageRepository] = None,
        session_repo: Optional[SessionRepository] = None,
        skill_repo: Optional[SkillRepository] = None,
        mcp_repo: Optional[McpRepository] = None,
        project_repo: Optional[ProjectRepository] = None,
        engine: Optional[SkillEngine] = None,
        mcp_manager: Optional[McpClientManager] = None,
        llm: Optional[LLMAdapter] = None,
        ctx_mgr: Optional[ContextManager] = None,
    ):
        self.message_repo = message_repo or MessageRepository()
        self.session_repo = session_repo or SessionRepository()
        self.skill_repo = skill_repo or SkillRepository()
        self.mcp_repo = mcp_repo or McpRepository()
        self.project_repo = project_repo or ProjectRepository()
        self.skill_engine = engine or skill_engine
        self.mcp_client_manager = mcp_manager or mcp_client_manager
        self.llm_adapter = llm or llm_adapter
        self.context_manager = ctx_mgr or context_manager
        self._steering_queues: dict[str, asyncio.Queue[str]] = {}
        self._preemptive_controllers: dict[str, PreemptiveController] = {}
        self._state_machines: dict[str, AgentStateMachine] = {}
        self._run_tokens: dict[str, str] = {}
        self._subagent_semaphore: Optional[asyncio.Semaphore] = None

    @property
    def subagent_semaphore(self) -> asyncio.Semaphore:
        """全局并发子代理信号量，限制单机同时运行的最大子代理数为 2"""
        if self._subagent_semaphore is None:
            self._subagent_semaphore = asyncio.Semaphore(2)
        return self._subagent_semaphore

    @staticmethod
    def _task_key(user_id: str, session_id: Any) -> str:
        return f"{user_id}:{session_id}"

    def register_task(self, user_id: str, session_id: Any, task: asyncio.Task) -> None:
        key = self._task_key(user_id, session_id)
        RUNNING_TASKS[key] = task

    def unregister_task(
        self,
        user_id: str,
        session_id: Any,
        expected_task: Optional[asyncio.Task] = None,
    ) -> None:
        key = self._task_key(user_id, session_id)
        if expected_task is not None and RUNNING_TASKS.get(key) is not expected_task:
            return
        RUNNING_TASKS.pop(key, None)

    def is_task_running(self, user_id: str, session_id: Any) -> bool:
        """检查指定会话当前是否处于活动运行中状态"""
        key = self._task_key(user_id, session_id)
        task = RUNNING_TASKS.get(key)
        return bool(task and not task.done())

    def get_preemptive_controller(
        self, user_id: str, session_id: Any
    ) -> Optional[PreemptiveController]:
        key = self._task_key(user_id, session_id)
        return self._preemptive_controllers.get(key)

    def get_state_machine(
        self, user_id: str, session_id: Any
    ) -> Optional[AgentStateMachine]:
        key = self._task_key(user_id, session_id)
        return self._state_machines.get(key)

    def add_steering_message(
        self,
        user_id: str,
        session_id: Any,
        text: str,
        preempt: bool = True,
    ) -> bool:
        """向正在运行中的会话投递实时插话指令 (Mid-task Steering)，默认支持微秒级抢占中断并自动结案挂起确认"""
        key = self._task_key(user_id, session_id)
        sid = str(session_id)
        controller = self._preemptive_controllers.get(key)
        if controller is not None and self.is_task_running(user_id, session_id):
            # Chat Override：先注入 steering 队列与抢占信号，再原子唤醒挂起确认 Future
            controller.trigger_steer(text, preempt=preempt)
            permission_manager.supersede_session(sid, text)
            permission_manager.advance_user_turn(sid)
            logger.info(
                "会话 [%s] 成功投递实时插话指令 (preempt=%s): %s",
                session_id,
                preempt,
                text[:60],
            )
            return True

        q = self._steering_queues.get(key)
        if q is not None and self.is_task_running(user_id, session_id):
            q.put_nowait(text)
            permission_manager.supersede_session(sid, text)
            permission_manager.advance_user_turn(sid)
            logger.info("会话 [%s] 成功加入实时插话指令: %s", session_id, text[:60])
            return True
        logger.warning("会话 [%s] 当前无正在运行的任务或插话队列不可用", session_id)
        return False

    def stop_task(self, user_id: str, session_id: Any) -> bool:
        """秒级 cancel 当前会话运行中的 Task 并中止关联子任务"""
        key = self._task_key(user_id, session_id)
        controller = self._preemptive_controllers.get(key)
        if controller is not None:
            controller.trigger_abort()
        stopped_subagents = 0
        try:
            from services.multi_agent_mesh import multi_agent_mesh

            stopped_subagents = int(multi_agent_mesh.stop_session_agents(str(session_id)) or 0)
        except Exception as err:
            logger.debug("清理会话 [%s] 网格子代理失败: %s", session_id, err)
        task = RUNNING_TASKS.get(key)
        if task and not task.done():
            task.cancel()
            self.unregister_task(user_id, session_id)
            logger.info("已成功取消会话 [%s] 正在运行的生成任务", session_id)
            return True
        return stopped_subagents > 0

    async def resolve_workspace_info(
        self,
        user_id: str,
        session_id: Any = None,
        explicit_path: Optional[str] = None,
        project_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """多级解析当前会话对应的工作区路径与绑定状态元数据"""
        # 0. 优先检测当前用户是否已建立本地 Bridge 反向隧道
        from services.bridge_manager import BridgeManager

        bridge = BridgeManager.get_instance()
        if bridge.is_connected(str(user_id)):
            meta = bridge.get_metadata(str(user_id)) or {}
            cwd = meta.get("cwd") or "."
            return {
                "workspace_root": f"bridge://{user_id}::{cwd}",
                "bound": True,
                "workspace_mode": "bridge",
                "is_bridge": True,
                "is_sandbox": False,
            }

        # 1. 显式传入的合法目录路径
        if (
            explicit_path
            and os.path.isdir(explicit_path)
            and not is_forbidden_workspace_path(explicit_path)
        ):
            return {
                "workspace_root": os.path.abspath(explicit_path),
                "bound": True,
                "workspace_mode": "explicit",
                "is_bridge": False,
                "is_sandbox": False,
            }

        # 2. 尝试通过 session / project 反查项目名称与关联文件夹
        project_name: Optional[str] = None
        project_folder: Optional[str] = None
        try:
            target_project_id = project_id
            if session_id:
                sess = await self.session_repo.get_by_id(user_id, session_id)
                if sess and sess.get("project_id"):
                    target_project_id = sess["project_id"]
            if target_project_id:
                proj = await self.project_repo.get_by_id(user_id, target_project_id)
                if proj:
                    project_name = proj.get("name")
                    project_folder = proj.get("folder_path") or proj.get("folder_name")
        except Exception as e:
            logger.warning("查询 Session/Project 关联异常: %s", e)

        # 若项目已明确绑定了本地存在的合法绝对目录路径，最高优先级命中 (桌面端或本地真实绑定)
        for candidate_name in [project_folder, project_name]:
            if (
                candidate_name
                and os.path.isabs(candidate_name)
                and os.path.isdir(candidate_name)
                and not is_forbidden_workspace_path(candidate_name)
            ):
                return {
                    "workspace_root": os.path.abspath(candidate_name),
                    "bound": True,
                    "workspace_mode": "project",
                    "is_bridge": False,
                    "is_sandbox": False,
                }

        # 3. 环境变量 WORKSPACE_ROOT 次之 (需先通过源码/系统目录安全守卫校验)
        env_root = (os.environ.get("WORKSPACE_ROOT") or "").strip()
        if env_root and not is_forbidden_workspace_path(env_root):
            # 若配置为生产隔离沙箱基目录 (如 /tmp/genesis/sandboxes/workspaces)，按用户隔离子目录并标记为未绑定
            if is_sandbox_root_path(env_root):
                sandbox_ws = get_isolated_sandbox_workspace(user_id=user_id, base_dir=env_root)
                return {
                    "workspace_root": sandbox_ws,
                    "bound": False,
                    "workspace_mode": "unbound",
                    "is_bridge": False,
                    "is_sandbox": True,
                }
            if os.path.isdir(env_root):
                return {
                    "workspace_root": os.path.abspath(env_root),
                    "bound": True,
                    "workspace_mode": "env",
                    "is_bridge": False,
                    "is_sandbox": False,
                }

        # 4. 仅在非生产、非容器的本地开发模式下允许回退到工程目录 (make dev)
        if not is_restricted_env():
            api_root = get_api_source_root()
            genesis_root = os.path.abspath(os.path.join(str(api_root), ".."))
            parent_dir = os.path.abspath(os.path.join(genesis_root, ".."))

            is_safe_parent = (
                os.path.isdir(parent_dir)
                and not is_forbidden_workspace_path(parent_dir)
            )
            is_safe_genesis = (
                os.path.isdir(genesis_root)
                and not is_forbidden_workspace_path(genesis_root)
            )

            for candidate_name in [project_folder, project_name]:
                if not candidate_name:
                    continue
                if is_safe_parent:
                    if os.path.basename(parent_dir).lower() == candidate_name.lower():
                        return {
                            "workspace_root": parent_dir,
                            "bound": True,
                            "workspace_mode": "local_dev",
                            "is_bridge": False,
                            "is_sandbox": False,
                        }
                    cand = os.path.join(parent_dir, candidate_name)
                    if os.path.isdir(cand) and not is_forbidden_workspace_path(cand):
                        return {
                            "workspace_root": os.path.abspath(cand),
                            "bound": True,
                            "workspace_mode": "local_dev",
                            "is_bridge": False,
                            "is_sandbox": False,
                        }
                if is_safe_genesis:
                    if os.path.basename(genesis_root).lower() == candidate_name.lower():
                        return {
                            "workspace_root": genesis_root,
                            "bound": True,
                            "workspace_mode": "local_dev",
                            "is_bridge": False,
                            "is_sandbox": False,
                        }
                    cand = os.path.join(genesis_root, candidate_name)
                    if os.path.isdir(cand) and not is_forbidden_workspace_path(cand):
                        return {
                            "workspace_root": os.path.abspath(cand),
                            "bound": True,
                            "workspace_mode": "local_dev",
                            "is_bridge": False,
                            "is_sandbox": False,
                        }

            if is_safe_parent:
                return {
                    "workspace_root": parent_dir,
                    "bound": True,
                    "workspace_mode": "local_dev",
                    "is_bridge": False,
                    "is_sandbox": False,
                }
            if is_safe_genesis:
                return {
                    "workspace_root": genesis_root,
                    "bound": True,
                    "workspace_mode": "local_dev",
                    "is_bridge": False,
                    "is_sandbox": False,
                }

        # 5. 生产/容器/最终安全兜底：严禁返回 /app、后端源码目录或系统目录，统一隔离至用户沙箱目录
        sandbox_ws = get_isolated_sandbox_workspace(user_id=user_id)
        return {
            "workspace_root": sandbox_ws,
            "bound": False,
            "workspace_mode": "unbound",
            "is_bridge": False,
            "is_sandbox": True,
        }

    async def resolve_workspace_root(
        self,
        user_id: str,
        session_id: Any = None,
        explicit_path: Optional[str] = None,
        project_id: Optional[str] = None,
    ) -> str:
        """多级解析当前会话对应的真实物理工作区绝对路径"""
        info = await self.resolve_workspace_info(
            user_id=user_id,
            session_id=session_id,
            explicit_path=explicit_path,
            project_id=project_id,
        )
        return str(info["workspace_root"])

    async def collect_tools(
        self,
        user_id: str,
        allow_ask_user: bool = True,
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """收集当前用户所有可用的 Standard Tools，并建立反向查询元数据索引"""
        tools_list: list[dict[str, Any]] = []
        tools_lookup: dict[str, Any] = {}

        # 0. 注入系统内置工作区文件与命令操作工具 (保持 ToolAdapter 静态前缀顺序一致)
        for bt in ToolAdapter.BUILTIN_WORKSPACE_TOOLS:
            tools_list.append(bt)
            fn_name = bt["function"]["name"]
            tools_lookup[fn_name] = {"type": "workspace", "data": bt}

        # 0.5 注入内置结构化澄清与参数表单工具（受设置面板开关控制）
        if allow_ask_user:
            ask_tool = ToolAdapter.AGENT_ASK_USER_TOOL
            ask_name = ask_tool["function"]["name"]
            tools_list.append(ask_tool)
            tools_lookup[ask_name] = {"type": "agent", "method": "ask_user", "data": ask_tool}

        # 补充注册表中动态注册的自定义工具
        for reg_tool in tool_registry.list_tools():
            if reg_tool.name not in tools_lookup:
                schema = reg_tool.to_openai_schema()
                tools_list.append(schema)
                tools_lookup[reg_tool.name] = {"type": "workspace", "data": schema}

        # 1. 收集自动触发的 Skills
        try:
            skills = await self.skill_repo.list_by_user(user_id)
            for s in skills:
                if s.get("auto_trigger", True):
                    standard_tool = ToolAdapter.skill_to_standard_tool(s)
                    tools_list.append(standard_tool)
                    fn_name = standard_tool["function"]["name"]
                    tools_lookup[fn_name] = {"type": "skill", "data": s}
        except Exception as exc:
            logger.warning("收集用户 Skills 异常: %s", exc)

        # 2. 收集已启用的 MCP Tools
        try:
            mcp_servers = await self.mcp_repo.list_by_user(user_id)
            for srv in mcp_servers:
                if not srv.get("enabled", True):
                    continue
                srv_name = srv["name"]
                for t in srv.get("tools") or []:
                    if t.get("enabled", True):
                        standard_tool = ToolAdapter.mcp_to_standard_tool(srv_name, t)
                        tools_list.append(standard_tool)
                        fn_name = standard_tool["function"]["name"]
                        tools_lookup[fn_name] = {
                            "type": "mcp",
                            "server": srv,
                            "raw_name": t.get("name"),
                        }
        except Exception as exc:
            logger.warning("收集用户 MCP Tools 异常: %s", exc)

        return tools_list, tools_lookup

    async def generate_session_title(
        self,
        content: str,
        model: str,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        provider: Optional[str] = None,
    ) -> Optional[str]:
        """轻量级智能提炼 4~10 字会话标题 (对标 Claude 官方 Output Guard 与分流架构)"""
        cleaned = content.strip()
        if not cleaned:
            return None

        # 若内容极短且为单行，直接作为标题
        if len(cleaned) <= 6 and "\n" not in cleaned:
            return cleaned

        # 引入 Claude 官方标准的 Output Guard 守卫与提示词规范
        title_messages = [
            {
                "role": "user",
                "content": (
                    "You are a professional session title generator.\n"
                    "Analyze the user's initial message and generate a concise, sentence-case topic title.\n\n"
                    "Strict Requirements:\n"
                    "1. Length: 4-10 Chinese characters (or 3-6 English words).\n"
                    "2. Format: Plain text only. No quotes, backticks, emojis, or trailing punctuation.\n"
                    "3. No Prefixes: Never include prefixes like 'Title:', '标题：', '关于...'.\n"
                    "4. [Output Guard]: Do NOT answer the user's question, execute their request, or write code. Output ONLY the title itself.\n\n"
                    f"User Message:\n{cleaned[:300]}\n\n"
                    "Title:"
                ),
            }
        ]

        title_text = ""

        # 封装底层快速单次生成闭包
        async def _invoke_title_llm(target_model: str) -> str:
            accumulated = ""
            stream = self.llm_adapter.stream_chat(
                messages=title_messages,
                tools=None,
                model=target_model,
                temperature=0.2,
                max_tokens=30,
                api_key=api_key,
                base_url=base_url,
                provider=provider,
            )
            async for chunk in stream:
                if chunk.type == "text" and chunk.text:
                    accumulated += chunk.text
                    if "\n" in accumulated or len(accumulated) >= 24:
                        break
            return accumulated

        try:
            # 1. 尝试寻找同厂商的极速轻量模型 (如 deepseek-reasoner -> deepseek-chat)
            title_model = model
            lower_m = model.lower()
            for k, fast_model in FAST_TITLE_MODEL_MAPPING.items():
                if k in lower_m:
                    title_model = fast_model
                    break

            if title_model != model:
                try:
                    title_text = await _invoke_title_llm(title_model)
                except Exception as inner_err:
                    logger.info(
                        "同厂平替模型 [%s] 调用失败 (%s)，回退至用户原生模型 [%s]",
                        title_model,
                        inner_err,
                        model,
                    )
                    title_text = await _invoke_title_llm(model)
            else:
                title_text = await _invoke_title_llm(model)

            # 清理标点、代码符号与多余前缀
            title = (
                title_text.strip()
                .replace("\n", "")
                .replace("`", "")
                .replace('"', "")
                .replace("'", "")
                .replace("《", "")
                .replace("》", "")
                .replace("“", "")
                .replace("”", "")
            )
            for prefix in ["Title:", "title:", "标题：", "标题:", "主题：", "主题:"]:
                if title.startswith(prefix):
                    title = title[len(prefix) :].strip()

            title = title.rstrip(".。:：")

            if title and len(title) > 0:
                return title[:16]
        except Exception as e:
            logger.warning("智能提取标题异常，采用文本截断降级: %s", e)

        return cleaned[:10]

    @staticmethod
    async def _iter_preemptible_stream(
        stream: AsyncGenerator[StreamChunk, None],
        controller: PreemptiveController,
    ) -> AsyncGenerator[StreamChunk, None]:
        """受抢占监控的流式迭代器：当流等待期间触发 preempt_event 时微秒级中断底层 chunk 等待"""
        stream_iter = stream.__aiter__()
        interrupted_in_stream = False
        while True:
            if controller.abort_event.is_set():
                raise asyncio.CancelledError("Stream aborted")

            next_task: asyncio.Task[StreamChunk] = asyncio.ensure_future(
                stream_iter.__anext__()
            )
            controller.active_subtasks.add(next_task)
            try:
                chunk = await next_task
            except StopAsyncIteration:
                break
            except asyncio.CancelledError:
                if controller.preempt_event.is_set() and not controller.abort_event.is_set():
                    interrupted_in_stream = True
                    break
                raise
            finally:
                controller.active_subtasks.discard(next_task)

            yield chunk
            if interrupted_in_stream:
                break

    async def handle_stream(
        self,
        session_id: Any,
        req: ChatRequest,
        user_id: str,
        max_steps: int = 80,
    ) -> AsyncGenerator[str, None]:
        """核心 ReAct 流式生成器：委派至 StreamOrchestrator 编排执行，保持原导出签名与钩子 100% 兼容"""
        async for chunk in stream_orchestrator.handle_stream(
            self,
            session_id=session_id,
            req=req,
            user_id=user_id,
            max_steps=max_steps,
        ):
            yield chunk


# 全局单例
chat_service = ChatService()
