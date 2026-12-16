"""Phase 2.2 / 2.3 / 2.4 综合回归测试：必现 Bug、进程/并发安全、内存上限与 LLM 流式协议健壮性"""

import asyncio
import json
import sys
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from core.exceptions import AppException


# ---------------------------------------------------------------------------
# 1. Phase 2.2 必现 Bug 回归
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_agent_state_machine_mcp_call_tool_uses_connection_kwarg(tmp_path):
    """验证 AgentStateMachine.execute_tool_call 调用 MCP 工具时传入 connection= 而非已废弃的 config="""
    from services.agent_state_machine import AgentStateMachine, PreemptiveController

    captured: dict[str, Any] = {}

    class _FakeMcpMgr:
        async def call_tool(self, *, connection, tool_name, arguments):
            captured["connection"] = connection
            captured["tool_name"] = tool_name
            captured["arguments"] = arguments
            return {"ok": True, "echo": arguments}

    sm = AgentStateMachine(
        session_id="sess-mcp-fix",
        controller=PreemptiveController(session_id="sess-mcp-fix"),
    )
    server_cfg = {"id": "srv-1", "name": "demo", "transport_type": "sse"}
    result = await sm.execute_tool_call(
        tool_name="mcp__demo__ping",
        tool_args={"x": 1},
        workspace_root=str(tmp_path),
        user_id="user-1",
        session_id="sess-mcp-fix",
        tool_meta={"type": "mcp", "server": server_cfg, "raw_name": "ping"},
        mcp_client_manager=_FakeMcpMgr(),
        step=1,
    )
    assert result == {"ok": True, "echo": {"x": 1}}
    assert captured["connection"] is server_cfg
    assert captured["tool_name"] == "ping"
    AgentStateMachine.unregister_active("sess-mcp-fix", sm)


@pytest.mark.anyio
async def test_sessions_generate_title_arg_order_and_credentials(monkeypatch):
    """验证 generate_title_endpoint 按 (session_id, user.id, limit=5) 调用并动态解析模型凭据"""
    from routers import sessions as sessions_router
    from core.security import AuthenticatedUser
    import services.agent_guard as agent_guard_mod
    from services import chat_service as chat_service_mod

    captured_list_args: dict[str, Any] = {}
    captured_gen_kwargs: dict[str, Any] = {}

    class _FakeSessionRepo:
        async def get_by_id(self, user_id, session_id):
            return {"id": str(session_id), "title": "新对话"}

        async def update(self, user_id, session_id, body):
            return {"id": str(session_id), "title": body.title}

    class _FakeMessageRepo:
        async def list_by_session(self, session_id, user_id, limit=100, offset=0):
            captured_list_args["session_id"] = session_id
            captured_list_args["user_id"] = user_id
            captured_list_args["limit"] = limit
            return ([{"role": "user", "content": "帮我重构 SQLite 双模数据库"}], 1)

    async def _fake_gen_title(**kwargs):
        captured_gen_kwargs.update(kwargs)
        return "SQLite双模重构"

    monkeypatch.setattr(
        agent_guard_mod,
        "resolve_effective_model_credentials",
        lambda **kwargs: {
            "model": "gpt-4o-mini",
            "api_key": "sk-resolved",
            "base_url": "https://api.example.com/v1",
            "provider": "openai",
            "context_window": 128000,
        },
    )
    monkeypatch.setattr(chat_service_mod.chat_service, "generate_session_title", _fake_gen_title)

    user = AuthenticatedUser(user_id="user-abc", email="u@test.local")
    res = await sessions_router.generate_title_endpoint(
        session_id="sess-xyz",
        user=user,
        session_repo=_FakeSessionRepo(),
        message_repo=_FakeMessageRepo(),
    )
    assert res == {"id": "sess-xyz", "title": "SQLite双模重构"}
    assert captured_list_args == {"session_id": "sess-xyz", "user_id": "user-abc", "limit": 5}
    assert captured_gen_kwargs["model"] == "gpt-4o-mini"
    assert captured_gen_kwargs["api_key"] == "sk-resolved"
    assert captured_gen_kwargs["provider"] == "openai"


# ---------------------------------------------------------------------------
# 2. ContextCompiler 并发零串台、输出门控与步级预算
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_context_compiler_concurrent_telemetry_no_cross_talk():
    """验证多会话并发调用 ContextCompiler 单例时遥测对象和 SSE 绝不串台"""
    from models.schemas.stream_envelope import EnvelopeEmitter
    from services.context_compiler import ContextCompiler

    compiler = ContextCompiler()

    class _SlowRepo:
        def __init__(self, delay: float, label: str):
            self.delay = delay
            self.label = label

        async def list_by_session(self, user_id, session_id, limit=1000):
            await asyncio.sleep(self.delay)
            return ([{"role": "user", "content": f"history for {self.label}"}], 1)

    async def _run(sid: str, delay: float):
        emitter = EnvelopeEmitter()
        msgs, tel, sse = await compiler.compile_with_telemetry(
            user_id="u1",
            session_id=sid,
            new_prompt=f"prompt for {sid}",
            message_repo=_SlowRepo(delay, sid),
            emitter=emitter,
        )
        assert compiler.last_telemetry is not None
        assert compiler.last_telemetry.session_id == sid
        assert tel.session_id == sid
        assert sse is not None and f'"session_id": "{sid}"' in sse
        return msgs, tel, sse

    res_a, res_b = await asyncio.gather(
        _run("session-alpha", 0.05),
        _run("session-beta", 0.01),
    )
    assert res_a[1].session_id == "session-alpha"
    assert res_b[1].session_id == "session-beta"


def test_gate_tool_output_truncates_non_whitelist_keys_and_total_length():
    """验证 gate_tool_output 覆盖非白名单 JSON 字段、超长列表以及序列化后总长截断"""
    from services.context_compiler import ContextCompiler

    huge_payload = {
        "raw_output": "A" * 20000,
        "numbered_content": "B" * 18000,
        "matches": [f"match_{i}: " + ("X" * 300) for i in range(120)],
    }
    gated = ContextCompiler.gate_tool_output(json.dumps(huge_payload, ensure_ascii=False))
    assert len(gated) <= 15500
    assert "截断" in gated or "_truncated" in gated


def test_enforce_step_token_budget_compacts_large_tool_outputs():
    """验证 ReAct 步级 enforce_step_token_budget 计入 tools schema 并折叠早期工具大输出"""
    from services.context_compiler import ContextCompiler

    compiler = ContextCompiler()
    messages = [
        {"role": "system", "content": "You are Genesis."},
        {"role": "user", "content": "Run full diagnosis"},
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "tc_1",
                    "type": "function",
                    "function": {"name": "workspace__read_file", "arguments": '{"path":"a.py"}'},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "tc_1", "content": "log line\n" * 1500},
        {"role": "assistant", "content": "step 1 done"},
        {"role": "user", "content": "continue"},
        {"role": "assistant", "content": "step 2"},
        {"role": "user", "content": "continue 2"},
        {"role": "assistant", "content": "step 3"},
        {"role": "user", "content": "continue 3"},
    ]
    tools = [
        {
            "type": "function",
            "function": {
                "name": f"tool_{i}",
                "description": "tool desc " * 20,
                "parameters": {"type": "object", "properties": {}},
            },
        }
        for i in range(10)
    ]

    compacted, count = compiler.enforce_step_token_budget(
        messages=messages,
        tools=tools,
        model="gpt-4o",
        context_window=4000,
    )
    assert count >= 1
    tool_msgs = [m for m in compacted if m.get("role") == "tool"]
    assert tool_msgs and "Step-Budget Compacted Tool Output" in tool_msgs[0]["content"]


def test_memory_bounds_on_trackers_and_registries():
    """验证 WorkspaceDirtyTracker / TodoManager / AgentStateMachine / PermissionManager 均有容量上限"""
    from services.agent_state_machine import AgentStateMachine
    from services.context_compiler import WorkspaceDirtyTracker
    from services.permission_manager import PermissionManager
    from services.todo_manager import TodoManager

    # 1. WorkspaceDirtyTracker：单文件截断 + 会话 LRU 上限
    tracker = WorkspaceDirtyTracker()
    entry = tracker.record_agent_file_access("s0", "huge.txt", "Z" * 50000)
    assert len(entry["last_content"]) < 20000
    for i in range(tracker.MAX_TRACKED_SESSIONS + 20):
        tracker.record_agent_file_access(f"s_{i}", "f.py", "print(1)")
    assert len(tracker._session_files) <= tracker.MAX_TRACKED_SESSIONS

    # 2. TodoManager：会话 LRU 256 上限
    TodoManager._session_todos.clear()
    for i in range(TodoManager._MAX_CACHED_SESSIONS + 25):
        TodoManager._put_cached(f"todo_s_{i}", [{"id": "1", "content": "task", "status": "pending"}])
    assert len(TodoManager._session_todos) <= TodoManager._MAX_CACHED_SESSIONS
    TodoManager._session_todos.clear()

    # 3. AgentStateMachine._active_machines：256 上限 + unregister_active
    created = []
    for i in range(AgentStateMachine._MAX_ACTIVE_MACHINES + 10):
        created.append(AgentStateMachine(session_id=f"asm_s_{i}"))
    assert len(AgentStateMachine._active_machines) <= AgentStateMachine._MAX_ACTIVE_MACHINES
    for sm in created:
        AgentStateMachine.unregister_active(sm.session_id, sm)

    # 4. PermissionManager：cancel_session_approvals 清理游离 _request_context（键格式 "{sid}:{req_id}"）
    pm = PermissionManager()
    pm._request_context["pm-sess-1:req-leak-check"] = {"session_id": "pm-sess-1"}
    pm._envelopes["pm-sess-1:req-leak-check"] = {"session_id": "pm-sess-1"}
    pm.cancel_session_approvals("pm-sess-1")
    assert "pm-sess-1:req-leak-check" not in pm._request_context


# ---------------------------------------------------------------------------
# 3. ChatService 同会话并发 RunToken 隔离
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_chat_service_run_token_prevents_old_stream_clobbering_new_stream():
    """验证同会话旧流退出时不会覆盖/销毁新流的任务注册、控制句柄与 HITL 挂起审批"""
    from models.schemas.chat import ChatRequest
    from services.chat_service import ChatService, RUNNING_TASKS
    from services.llm_adapter import StreamChunk
    from services.permission_manager import permission_manager

    gate_old = asyncio.Event()
    old_started = asyncio.Event()
    new_started = asyncio.Event()
    gate_new = asyncio.Event()

    class _FakeRepo:
        async def create(self, user_id, msg_in):
            return {"id": "msg-1"}

        async def get_by_id(self, user_id, session_id):
            return {"id": str(session_id), "title": "已有标题"}

        async def update_metrics(self, message_id, metrics):
            return True

    class _FakeCtx:
        compiler = MagicMock(last_telemetry_sse=None, last_telemetry=None)

        async def build_context(self, **kwargs):
            return [{"role": "user", "content": kwargs["new_prompt"]}]

        def __init__(self):
            self.compiler.attach_working_memory_to_messages = MagicMock(
                side_effect=lambda messages, **kw: (messages, 0, [])
            )

    class _ControllableLLM:
        async def stream_chat(self, **kwargs):
            prompt = kwargs["messages"][-1]["content"]
            if "OLD" in prompt:
                old_started.set()
                await gate_old.wait()
                yield StreamChunk(type="text", text="old")
                yield StreamChunk(type="finish", finish_reason="stop")
            else:
                new_started.set()
                await gate_new.wait()
                yield StreamChunk(type="text", text="new")
                yield StreamChunk(type="finish", finish_reason="stop")

    svc = ChatService(
        message_repo=_FakeRepo(),
        session_repo=_FakeRepo(),
        llm=_ControllableLLM(),
        ctx_mgr=_FakeCtx(),
    )
    svc.resolve_workspace_root = AsyncMock(return_value=None)
    svc.collect_tools = AsyncMock(return_value=([], {}))

    sid = "sess-run-token-race"
    uid = "user-race"
    key = svc._task_key(uid, sid)

    async def _consume(prompt: str):
        req = ChatRequest(content=prompt, model="gpt-4o")
        out = []
        async for frame in svc.handle_stream(sid, req, uid):
            out.append(frame)
        return out

    t_old = asyncio.create_task(_consume("OLD request"))
    await old_started.wait()

    t_new = asyncio.create_task(_consume("NEW request"))
    await new_started.wait()

    # 为新流挂起一条模拟审批（标准键格式 "{sid}:{req_id}"），验证旧流退出时不会误杀该审批
    loop = asyncio.get_running_loop()
    pending_fut = loop.create_future()
    pm_key = f"{sid}:req-new-live"
    permission_manager._pending[pm_key] = pending_fut
    permission_manager._envelopes[pm_key] = {"session_id": sid}
    permission_manager._request_context[pm_key] = {"session_id": sid}

    # 放行旧流结束
    gate_old.set()
    await t_old

    # 新流仍在运行，其注册表项与挂起审批必须完好无损
    assert RUNNING_TASKS.get(key) is t_new
    assert key in svc._run_tokens
    assert not pending_fut.done()

    # 清理并结束新流
    gate_new.set()
    await t_new
    assert key not in RUNNING_TASKS
    assert key not in svc._run_tokens
    assert pending_fut.done()
    assert pm_key not in permission_manager._request_context


# ---------------------------------------------------------------------------
# 4. 进程管道、沙箱强杀与 Bridge 连接治理
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_workspace_executor_handles_over_64kb_single_line_without_deadlock(tmp_path):
    """验证单行 >100KB 无换行输出不触发 readline 64KB LimitOverrunError 管道死锁"""
    from services.workspace_tool_executor import WorkspaceToolExecutor

    cmd = f"{sys.executable} -c \"import sys; sys.stdout.write('X' * 120000); sys.stdout.flush()\""
    res = await WorkspaceToolExecutor.execute_command(
        workspace_root=str(tmp_path),
        command=cmd,
        timeout=15,
    )
    assert res["success"] is True
    assert res.get("returncode", res.get("exit_code", 0)) == 0
    assert len(res["stdout"]) > 0


@pytest.mark.anyio
async def test_sandbox_executor_bounded_output_and_timeout_cleanup(tmp_path):
    """验证 SandboxExecutor.run_skill 超时强杀与大输出有界读取防 OOM"""
    from plugins.sandbox.executor import SandboxExecutor

    # 1. 输出超界截断
    big_script = tmp_path / "big.py"
    big_script.write_text("import sys; sys.stdout.write('A' * 200000)", encoding="utf-8")
    res_big = await SandboxExecutor.run_skill(
        entry_path=str(big_script),
        working_dir=str(tmp_path),
        input_args={},
        timeout=10,
        max_output_bytes=16384,
    )
    assert "raw_output" in res_big
    assert len(res_big["raw_output"]) <= 17000
    assert len(res_big["raw_output"]) < 200000

    # 2. 超时强杀不阻塞
    slow_script = tmp_path / "slow.py"
    slow_script.write_text("import time; time.sleep(30)", encoding="utf-8")
    with pytest.raises(AppException) as exc_to:
        await SandboxExecutor.run_skill(
            entry_path=str(slow_script),
            working_dir=str(tmp_path),
            input_args={},
            timeout=1,
        )
    assert "超时" in exc_to.value.message


@pytest.mark.anyio
async def test_bridge_manager_unregister_mismatch_and_disconnect_fails_pending_rpc():
    """验证 BridgeManager 实例校验、跨用户 call_id 防御与断连即时 fail 挂起 RPC"""
    from services.bridge_manager import BridgeManager

    bm = BridgeManager()

    class _FakeWS:
        def __init__(self):
            self.sent: list[dict[str, Any]] = []

        async def send_text(self, text: str):
            self.sent.append(json.loads(text))

    ws_old = _FakeWS()
    ws_new = _FakeWS()

    bm.register("u1", ws_old, {"cwd": "/a"})
    bm.register("u1", ws_new, {"cwd": "/b"})

    # 旧连接迟到 unregister 不应误删新连接
    bm.unregister("u1", ws=ws_old)
    assert bm.is_connected("u1") is True
    assert bm._connections["u1"] is ws_new

    # 发起 RPC 并由其他用户尝试伪造响应 -> 应被拦截丢弃
    rpc_task = asyncio.create_task(bm.call_rpc("u1", "read_file", {"path": "a.txt"}, timeout=5.0))
    await asyncio.sleep(0.02)
    assert len(ws_new.sent) == 1
    call_id = ws_new.sent[0]["id"]

    bm.handle_incoming_message(
        "attacker_u2",
        json.dumps({"id": call_id, "result": {"hacked": True}}),
    )
    await asyncio.sleep(0.01)
    assert not rpc_task.done()

    # 真连接断开 -> 挂起 RPC 必须立即失败，不傻等 timeout
    bm.unregister("u1", ws=ws_new)
    res = await rpc_task
    assert res["success"] is False
    assert "断开" in res["error"]


# ---------------------------------------------------------------------------
# 5. LLMAdapter 协议路由、429 重试、流内 error、无 index 多工具与截断 JSON
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_llm_adapter_protocol_routing_retry_stream_error_and_parallel_tools(monkeypatch):
    """全面验证 LLMAdapter 2.4 健壮性加固项"""
    from services.llm_adapter import LLMAdapter

    # 1. 显式 provider="openai" + claude 模型名 -> 走 OpenAI /chat/completions
    assert LLMAdapter._should_use_anthropic_protocol("openai", "anthropic/claude-3.5-sonnet") is False
    assert LLMAdapter._should_use_anthropic_protocol("openrouter", "claude-3-7-sonnet") is False
    assert LLMAdapter._should_use_anthropic_protocol("anthropic", "claude-3-5-sonnet") is True
    assert LLMAdapter._should_use_anthropic_protocol(None, "claude-3-5-sonnet") is True

    monkeypatch.setattr(LLMAdapter, "_compute_retry_delay", staticmethod(lambda attempt, retry_after=None: 0.0))

    # 2. 429 自动重试 + 无 index 双并行 tool_call 正确拆分
    attempt_counter = {"n": 0}
    captured_urls: list[str] = []

    class _RetryAndParallelResponse:
        def __init__(self, status_code: int, lines: list[str]):
            self.status_code = status_code
            self.headers = {"retry-after": "0"}
            self._lines = lines

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def aread(self):
            return b"rate limited"

        async def aiter_lines(self):
            for ln in self._lines:
                yield ln

    class _FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        def stream(self, method, url, json=None, headers=None):
            captured_urls.append(url)
            attempt_counter["n"] += 1
            if attempt_counter["n"] == 1:
                return _RetryAndParallelResponse(429, [])
            return _RetryAndParallelResponse(
                200,
                [
                    'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.py\\"}"}}]}}]}',
                    'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_b","function":{"name":"read_file","arguments":"{\\"path\\":\\"b.py\\"}"}}]}}]}',
                    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
                    "data: [DONE]",
                ],
            )

    monkeypatch.setattr(httpx, "AsyncClient", _FakeClient)
    adapter = LLMAdapter(openai_key="sk-test", openai_base="https://openrouter.ai/api/v1")

    chunks = [
        c
        async for c in adapter.stream_chat(
            messages=[{"role": "user", "content": "hi"}],
            model="anthropic/claude-3.5-sonnet",
            provider="openrouter",
        )
    ]
    assert attempt_counter["n"] == 2
    assert all(u.endswith("/chat/completions") for u in captured_urls)
    tool_finishes = [c for c in chunks if c.type == "tool_finish"]
    assert len(tool_finishes) == 2
    assert tool_finishes[0].tool_call_id == "call_a"
    assert tool_finishes[0].arguments == {"path": "a.py"}
    assert tool_finishes[1].tool_call_id == "call_b"
    assert tool_finishes[1].arguments == {"path": "b.py"}

    # 3. OpenAI 流内 error 字段 -> 抛 AppException
    class _OpenAIErrorClient(_FakeClient):
        def stream(self, method, url, json=None, headers=None):
            return _RetryAndParallelResponse(
                200,
                ['data: {"error":{"type":"overloaded","message":"upstream busy"}}'],
            )

    monkeypatch.setattr(httpx, "AsyncClient", _OpenAIErrorClient)
    with pytest.raises(AppException) as exc_info:
        async for _ in adapter.stream_chat(
            messages=[{"role": "user", "content": "hi"}],
            model="gpt-4o",
            provider="openai",
        ):
            pass
    assert "upstream busy" in exc_info.value.message

    # 4. OpenAI 截断非法工具参数 JSON -> 抛 AppException，不再伪造 {"raw": ...}
    class _TruncatedToolClient(_FakeClient):
        def stream(self, method, url, json=None, headers=None):
            return _RetryAndParallelResponse(
                200,
                [
                    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_cut","function":{"name":"write_file","arguments":"{\\"path\\":\\"a.py\\",\\"content\\":\\"unterminated"}}]},"finish_reason":"length"}]}',
                    "data: [DONE]",
                ],
            )

    monkeypatch.setattr(httpx, "AsyncClient", _TruncatedToolClient)
    with pytest.raises(AppException) as exc_cut:
        async for _ in adapter.stream_chat(
            messages=[{"role": "user", "content": "hi"}],
            model="gpt-4o",
            provider="openai",
        ):
            pass
    assert "不完整" in exc_cut.value.message or "解析失败" in exc_cut.value.message

    # 5. Anthropic 流内 event_type == "error" -> 抛 AppException
    class _AnthropicErrorClient(_FakeClient):
        def stream(self, method, url, json=None, headers=None):
            return _RetryAndParallelResponse(
                200,
                ['data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'],
            )

    monkeypatch.setattr(httpx, "AsyncClient", _AnthropicErrorClient)
    anth_adapter = LLMAdapter(anthropic_key="sk-ant-test")
    with pytest.raises(AppException) as exc_ant:
        async for _ in anth_adapter.stream_chat(
            messages=[{"role": "user", "content": "hi"}],
            model="claude-3-5-sonnet",
            provider="anthropic",
        ):
            pass
    assert "Overloaded" in exc_ant.value.message


# ---------------------------------------------------------------------------
# 6. MultiAgentMesh fork_context 孤立 tool_calls 剥离
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_multi_agent_mesh_fork_context_strips_orphan_tool_calls(monkeypatch, tmp_path):
    """验证 spawn_agent(fork_context=True) 克隆父上下文时剥离无 role=tool 配对的 assistant.tool_calls，防止 HTTP 400"""
    from services.multi_agent_mesh import MultiAgentMesh

    mesh = MultiAgentMesh()
    captured_initial: list[dict[str, Any]] = []

    async def _fake_worker_loop(self, *, info, initial_messages, **kwargs):
        captured_initial.extend(initial_messages)
        info.status = "completed"
        info.result_summary = "done"

    monkeypatch.setattr(MultiAgentMesh, "_subagent_worker_loop", _fake_worker_loop)

    parent_messages = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "start"},
        {
            "role": "assistant",
            "content": "calling read",
            "tool_calls": [
                {"id": "tc_ok", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": "tc_ok", "content": "file ok"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "tc_orphan", "type": "function", "function": {"name": "spawn_agent", "arguments": "{}"}}
            ],
        },
    ]

    spawn_res = await mesh.spawn_agent(
        session_id="sess-fork-test",
        task="check repo",
        workspace_root=str(tmp_path),
        mode="explore",
        fork_context=True,
        parent_messages=parent_messages,
    )
    info = mesh.get_agent(spawn_res["agent_id"])
    assert info is not None
    if info.task_handle:
        await info.task_handle

    # 任何克隆出来的消息都不应携带未闭合的 tool_calls（且无空壳 assistant 消息）
    assert captured_initial
    for m in captured_initial:
        assert "tool_calls" not in m
        assert m.get("role") != "tool"
    assert any("check repo" in str(m.get("content", "")) for m in captured_initial)
    mesh.cleanup_all()
