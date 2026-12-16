import asyncio
import json
from pathlib import Path
from typing import Any, AsyncGenerator, Optional
from unittest.mock import MagicMock

import pytest

from models.schemas.chat import ChatRequest
from models.schemas.stream_envelope import EnvelopeEmitter, StreamChannel
from services.agent_state_machine import tool_registry
from services.chat.turn_executor import (
    SWARM_ORCHESTRATION_PROTOCOL,
    TurnExecutionContext,
    TurnExecutor,
)
from services.llm_adapter import LLMAdapter, StreamChunk
from services.multi_agent_mesh import MultiAgentMesh, WorkspaceLockManager
from services.permission_manager import PermissionMode, permission_manager
from services.session_event_bus import session_event_bus
from services.tool_adapter import ToolAdapter


class SequenceLLMAdapter(LLMAdapter):
    def __init__(self, script_by_call: list[list[StreamChunk]]):
        super().__init__()
        self._scripts = list(script_by_call)

    async def stream_chat(
        self,
        messages: list[dict[str, Any]],
        tools: Optional[list[dict[str, Any]]] = None,
        model: str = "gpt-4o",
        temperature: float = 0.7,
        max_tokens: Optional[int] = None,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        provider: Optional[str] = None,
    ) -> AsyncGenerator[StreamChunk, None]:
        chunks = self._scripts.pop(0) if self._scripts else [
            StreamChunk(type="text", text="done"),
            StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5),
        ]
        for ch in chunks:
            yield ch


def test_subagent_runner_retired_and_stream_channel_subagent_defined():
    """验证旧 SubagentRunner 已物理删除，dispatch_subagent 已下线，StreamChannel.SUBAGENT 已注册"""
    api_dir = Path(__file__).resolve().parents[1]
    assert not (api_dir / "services" / "subagent_runner.py").exists()

    builtin_names = {t["function"]["name"] for t in ToolAdapter.BUILTIN_WORKSPACE_TOOLS}
    assert "workspace__dispatch_subagent" not in builtin_names
    assert {
        "workspace__spawn_agent",
        "workspace__wait_agent",
        "workspace__send_input",
        "workspace__close_agent",
    }.issubset(builtin_names)
    assert tool_registry.get("workspace__dispatch_subagent") is None
    assert StreamChannel.SUBAGENT.value == "subagent"


@pytest.mark.anyio
async def test_subagent_channel_full_summary_and_session_event_bus_fallback(tmp_path):
    """验证 StreamChannel.SUBAGENT 无 200 字截断且主 emitter 关闭后自动切换至 session_event_bus 持续推流"""
    long_report = "# 完整架构分析报告\n\n" + ("细节段落-" * 180)
    assert len(long_report) > 800

    class DelayedLLMAdapter(LLMAdapter):
        async def stream_chat(self, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            await asyncio.sleep(0.06)
            yield StreamChunk(type="text", text=long_report)
            yield StreamChunk(
                type="finish",
                finish_reason="stop",
                input_tokens=120,
                output_tokens=340,
            )

    sid = "sess_bus_fallback_p3"
    q = session_event_bus.subscribe(sid)
    emitter = EnvelopeEmitter(turn_id="turn_main_closed")
    mesh = MultiAgentMesh(llm=DelayedLLMAdapter(), lock_manager=WorkspaceLockManager())

    try:
        spawned = await mesh.spawn_agent(
            task="后台持续输出长报告",
            mode="explore",
            workspace_root=str(tmp_path),
            session_id=sid,
            parent_emitter=emitter,
            parent_call_id="tc_spawn_bus",
            api_key="sk-test",
        )
        aid = spawned["agent_id"]

        # 模拟主轮 SSE 在子代理完成前关闭
        emitter.close()

        wait_res = await mesh.wait_agent([aid], timeout_ms=3000, session_id=sid)
        assert wait_res["all_completed"] is True
        report = wait_res["completed"][aid]
        assert report["full_summary"] == long_report
        assert report["tokens_used"] == 460

        bus_events: list[tuple[str, dict[str, Any]]] = []
        while not q.empty():
            bus_events.append(q.get_nowait())

        completed_bus = [
            data
            for ev, data in bus_events
            if ev == "subagent_progress" and data.get("status") == "completed"
        ]
        assert len(completed_bus) == 1
        assert completed_bus[0]["channel"] == StreamChannel.SUBAGENT.value
        assert completed_bus[0]["full_summary"] == long_report
        assert completed_bus[0]["tokens_used"] == 460
        assert completed_bus[0]["duration_ms"] >= 0
    finally:
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_spawn_agent_async_lock_queue_wakeup_and_transfer(tmp_path):
    """验证 code_worker 写锁冲突默认进入 WAITING_LOCK 异步排队，释放写锁后自动唤醒并广播锁转移"""
    sid = "sess_lock_queue_p3"
    q = session_event_bus.subscribe(sid)
    lock_mgr = WorkspaceLockManager()
    release_first = asyncio.Event()

    class CoordinatedLLM(LLMAdapter):
        def __init__(self):
            super().__init__()
            self.calls = 0

        async def stream_chat(self, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            self.calls += 1
            idx = self.calls
            if idx == 1:
                await release_first.wait()
                yield StreamChunk(type="text", text="worker-1 finished")
            else:
                yield StreamChunk(type="text", text="worker-2 finished after lock transfer")
            yield StreamChunk(type="finish", finish_reason="stop", input_tokens=10, output_tokens=10)

    mesh = MultiAgentMesh(llm=CoordinatedLLM(), lock_manager=lock_mgr)
    try:
        r1 = await mesh.spawn_agent(
            task="修改认证模块",
            mode="code_worker",
            write_scope=["src/auth/**"],
            workspace_root=str(tmp_path),
            session_id=sid,
            api_key="sk-test",
        )
        assert r1["success"] is True
        assert r1["status"] == "RUNNING"
        aid1 = r1["agent_id"]

        # 第二个重叠写作用域 worker 默认开启异步锁排队，非阻塞立即返回 WAITING_LOCK
        r2 = await mesh.spawn_agent(
            task="更新 OAuth 逻辑",
            mode="code_worker",
            write_scope=["src/auth/oauth.py"],
            workspace_root=str(tmp_path),
            session_id=sid,
            api_key="sk-test",
            lock_wait_timeout=5.0,
        )
        assert r2["success"] is True
        assert r2["status"] == "WAITING_LOCK"
        assert r2["waiting_on_agent_id"] == aid1
        aid2 = r2["agent_id"]

        snapshot = lock_mgr.get_lock_snapshot(str(tmp_path))
        assert aid1 in snapshot["write_locks"]
        assert any(w["agent_id"] == aid2 and w["waiting_on_agent_id"] == aid1 for w in snapshot["waiting_queue"])

        # 释放 worker-1 -> worker-2 自动被唤醒获取锁并执行完成
        release_first.set()
        wait_res = await mesh.wait_agent([aid1, aid2], timeout_ms=5000, session_id=sid)
        assert wait_res["all_completed"] is True
        assert wait_res["completed"][aid1]["status"] == "COMPLETED"
        assert wait_res["completed"][aid2]["status"] == "COMPLETED"
        assert "worker-2 finished" in wait_res["completed"][aid2]["full_summary"]

        bus_events: list[dict[str, Any]] = []
        while not q.empty():
            ev, data = q.get_nowait()
            if ev == "subagent_progress":
                bus_events.append(data)

        assert any(e.get("agent_id") == aid2 and e.get("status") == "waiting_lock" for e in bus_events)
        assert any(
            e.get("agent_id") == aid2 and e.get("lock_event") == "acquired"
            for e in bus_events
        )
    finally:
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_subagent_bubbling_approval_suspends_single_coroutine_without_blocking_sibling(tmp_path):
    """验证子代理命中 PermissionDecision.ASK 时仅挂起自身协程并冒泡审批，兄弟子代理并发不受阻塞"""
    sid = "sess_bubble_approval_p3"
    q = session_event_bus.subscribe(sid)
    (tmp_path / "app.py").write_text("x = 1\n", encoding="utf-8")

    class ApprovalTestLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            prompt = str(messages[1]["content"])
            has_tool_result = any(m.get("role") == "tool" for m in messages)
            if "需要审批命令" in prompt and not has_tool_result:
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id="tc_need_ask",
                    tool_name="workspace__execute_command",
                    arguments={"command": "python3 -c 'print(42)'"},
                )
                yield StreamChunk(type="finish", finish_reason="tool_calls", input_tokens=10, output_tokens=10)
            elif "需要审批命令" in prompt and has_tool_result:
                tool_out = next(m["content"] for m in reversed(messages) if m.get("role") == "tool")
                yield StreamChunk(type="text", text=f"命令执行完成: {tool_out}")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=10, output_tokens=10)
            else:
                yield StreamChunk(type="text", text="兄弟代理已完成只读分析")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=8, output_tokens=8)

    mesh = MultiAgentMesh(llm=ApprovalTestLLM(), lock_manager=WorkspaceLockManager())
    try:
        # 1. 启动需要审批的 verify 子代理（default 模式下 python3 -c 命中 ASK）
        r_verify = await mesh.spawn_agent(
            task="运行需要审批命令并回报输出",
            mode="verify",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_p3",
            permission_mode=PermissionMode.DEFAULT,
            api_key="sk-test",
        )
        aid_verify = r_verify["agent_id"]

        # 2. 等待冒泡 confirmation_required 到达 session_event_bus
        req_envelope: Optional[dict[str, Any]] = None
        for _ in range(40):
            while not q.empty():
                ev, data = q.get_nowait()
                if ev == "confirmation_required" and data.get("agent_id") == aid_verify:
                    req_envelope = data
                    break
            if req_envelope is not None:
                break
            await asyncio.sleep(0.05)

        assert req_envelope is not None
        assert req_envelope["agent_id"] == aid_verify
        assert req_envelope["agent_role"] == "verify"
        assert req_envelope.get("display_name")
        assert mesh.get_agent(aid_verify).status == "AWAITING_APPROVAL"

        # 3. 此时派发兄弟 explore 子代理，必须在 verify 仍挂起审批期间独立完成
        r_sibling = await mesh.spawn_agent(
            task="兄弟只读调研",
            mode="explore",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_p3",
            api_key="sk-test",
        )
        aid_sibling = r_sibling["agent_id"]
        sibling_wait = await mesh.wait_agent([aid_sibling], timeout_ms=3000, session_id=sid)
        assert sibling_wait["all_completed"] is True
        assert sibling_wait["completed"][aid_sibling]["status"] == "COMPLETED"
        # verify 子代理此时仍在挂起等待审批
        assert mesh.get_agent(aid_verify).status == "AWAITING_APPROVAL"

        # 4. 批准冒泡审批 -> 唤醒 verify 子代理继续执行并完成
        resolved = permission_manager.resolve(
            sid,
            req_envelope["request_id"],
            {
                "request_id": req_envelope["request_id"],
                "kind": "tool_approval",
                "decision": "approved",
                "permission_scope": "once",
            },
        )
        assert resolved is True

        verify_wait = await mesh.wait_agent([aid_verify], timeout_ms=5000, session_id=sid)
        assert verify_wait["all_completed"] is True
        assert verify_wait["completed"][aid_verify]["status"] == "COMPLETED"
        assert "42" in verify_wait["completed"][aid_verify]["full_summary"]
    finally:
        permission_manager.cleanup_session(sid)
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


def test_turn_executor_swarm_mode_protocol_injection_preserves_prefix():
    """验证 swarm_mode=True 仅在当轮末尾 user 消息注入三阶段并行编排协议，不污染 frozen system prompt"""
    frozen_sys = "FROZEN_SYSTEM_PROMPT"
    messages = [
        {"role": "system", "content": frozen_sys},
        {"role": "user", "content": "历史轮次问题"},
        {"role": "assistant", "content": "历史轮次回复"},
        {"role": "user", "content": "重构认证与前端设置模块"},
    ]
    req = ChatRequest(content="重构认证与前端设置模块", swarm_mode=True)
    ctx = TurnExecutionContext(
        service=MagicMock(),
        session_id="sess_swarm",
        req=req,
        user_id="u1",
        workspace_root=".",
        effective_model="gpt-4o",
        effective_api_key=None,
        effective_base_url=None,
        effective_provider=None,
        effective_context_window=128000,
        emitter=EnvelopeEmitter(),
        bg_sse_queue=asyncio.Queue(),
        bg_emitter=EnvelopeEmitter(),
        drain_bg_sse=lambda: [],
        controller=MagicMock(),
        state_machine=MagicMock(),
        available_tools=[],
        tools_lookup={},
        messages=messages,
        permission_mode="accept_edits",
        allow_ask_user=True,
        max_steps=10,
        last_message_id="m1",
        swarm_mode=True,
    )

    injected = TurnExecutor.inject_swarm_protocol_if_needed(ctx)
    assert injected is True
    # System prompt 与历史消息一字未改（Prefix KV Cache 稳定）
    assert ctx.messages[0]["content"] == frozen_sys
    assert ctx.messages[1]["content"] == "历史轮次问题"
    assert SWARM_ORCHESTRATION_PROTOCOL in ctx.messages[-1]["content"]
    # 幂等：二次调用不重复注入
    assert TurnExecutor.inject_swarm_protocol_if_needed(ctx) is False


@pytest.mark.anyio
async def test_lock_queue_timeout_and_subagent_diff_event_with_agent_id(tmp_path):
    """验证写锁排队超时返回 LOCK_TIMEOUT，以及 code_worker 修改文件发射带 agent_id 的 WORKBENCH_DIFF 事件"""
    sid = "sess_timeout_and_diff_p3"
    q = session_event_bus.subscribe(sid)
    lock_mgr = WorkspaceLockManager()
    hold_forever = asyncio.Event()

    class DiffWorkerLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            prompt = str(messages[1]["content"])
            has_tool = any(m.get("role") == "tool" for m in messages)
            if "写入文件" in prompt and not has_tool:
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id="tc_write_1",
                    tool_name="workspace__write_file",
                    arguments={"path": "src/demo.py", "content": "VALUE = 1\n"},
                )
                yield StreamChunk(type="finish", finish_reason="tool_calls", input_tokens=10, output_tokens=10)
            elif "写入文件" in prompt:
                yield StreamChunk(type="text", text="已完成 src/demo.py 写入")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=10, output_tokens=10)
            else:
                await hold_forever.wait()
                yield StreamChunk(type="text", text="done")
                yield StreamChunk(type="finish", finish_reason="stop")

    mesh = MultiAgentMesh(llm=DiffWorkerLLM(), lock_manager=lock_mgr)
    try:
        # 1. code_worker 正常写文件 -> 发射带 agent_id 的 WORKBENCH_DIFF 事件
        w_ok = await mesh.spawn_agent(
            task="写入文件 src/demo.py",
            mode="code_worker",
            write_scope=["src/**"],
            workspace_root=str(tmp_path),
            session_id=sid,
            permission_mode=PermissionMode.ACCEPT_EDITS,
            api_key="sk-test",
        )
        aid_ok = w_ok["agent_id"]
        res_ok = await mesh.wait_agent([aid_ok], timeout_ms=5000, session_id=sid)
        assert res_ok["completed"][aid_ok]["status"] == "COMPLETED"
        assert "src/demo.py" in res_ok["completed"][aid_ok]["modified_files"]

        diff_events = []
        while not q.empty():
            ev, data = q.get_nowait()
            if ev == "workbench_file_change":
                diff_events.append(data)
        assert any(
            d.get("agent_id") == aid_ok
            and d.get("path") == "src/demo.py"
            and d.get("channel") == StreamChannel.WORKBENCH_DIFF.value
            for d in diff_events
        )

        # 2. 写锁排队超时 -> 失败并报 LOCK_TIMEOUT
        holder = await mesh.spawn_agent(
            task="长期持锁",
            mode="code_worker",
            write_scope=["locked/**"],
            workspace_root=str(tmp_path),
            session_id=sid,
            api_key="sk-test",
        )
        waiter = await mesh.spawn_agent(
            task="等待超时的子代理",
            mode="code_worker",
            write_scope=["locked/a.py"],
            workspace_root=str(tmp_path),
            session_id=sid,
            api_key="sk-test",
            lock_wait_timeout=0.15,
        )
        assert waiter["status"] == "WAITING_LOCK"
        wait_timeout_res = await mesh.wait_agent([waiter["agent_id"]], timeout_ms=2000, session_id=sid)
        assert wait_timeout_res["completed"][waiter["agent_id"]]["status"] == "FAILED"
        assert wait_timeout_res["completed"][waiter["agent_id"]]["error_code"] == "LOCK_TIMEOUT"

        hold_forever.set()
        await mesh.close_agent(holder["agent_id"], session_id=sid)
    finally:
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_chained_write_lock_transfer_and_close_agent_idempotency(tmp_path):
    """验证写锁链式传递（A 持锁 -> B/C 排队等 A -> 强杀 A -> B 获锁 -> C 实时更新等待 B）及已完成代理 close_agent 幂等性"""
    sid = "sess_chained_lock_p3"
    q = session_event_bus.subscribe(sid)
    lock_mgr = WorkspaceLockManager()
    gate_a = asyncio.Event()
    gate_b = asyncio.Event()

    class ChainLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            prompt = str(messages[1]["content"])
            if "AGENT_A" in prompt:
                await gate_a.wait()
                yield StreamChunk(type="text", text="A done")
            elif "AGENT_B" in prompt or "AGENT_C" in prompt:
                await gate_b.wait()
                tag = "B" if "AGENT_B" in prompt else "C"
                yield StreamChunk(type="text", text=f"{tag} done")
            else:
                yield StreamChunk(type="text", text="done")
            yield StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5)

    mesh = MultiAgentMesh(llm=ChainLLM(), lock_manager=lock_mgr)
    try:
        ra = await mesh.spawn_agent(
            task="AGENT_A",
            mode="code_worker",
            write_scope=["src/core/**"],
            workspace_root=str(tmp_path),
            session_id=sid,
            api_key="sk-test",
        )
        rb = await mesh.spawn_agent(
            task="AGENT_B",
            mode="code_worker",
            write_scope=["src/core/shared.py"],
            workspace_root=str(tmp_path),
            session_id=sid,
            api_key="sk-test",
            lock_wait_timeout=5.0,
        )
        rc = await mesh.spawn_agent(
            task="AGENT_C",
            mode="code_worker",
            write_scope=["src/core/shared.py"],
            workspace_root=str(tmp_path),
            session_id=sid,
            api_key="sk-test",
            lock_wait_timeout=5.0,
        )
        aid_a, aid_b, aid_c = ra["agent_id"], rb["agent_id"], rc["agent_id"]
        assert rb["status"] == "WAITING_LOCK" and rb["waiting_on_agent_id"] == aid_a
        assert rc["status"] == "WAITING_LOCK" and rc["waiting_on_agent_id"] == aid_a

        # 让 B 和 C 进入 condition.wait()
        await asyncio.sleep(0.05)

        # 强杀持锁者 A -> 其中一个排队者获得锁，另一个排队者的 waiting_on_agent_id 必须动态更新为新持锁者
        await mesh.close_agent(aid_a, session_id=sid)

        second_holder = None
        remaining_waiter = None
        for _ in range(40):
            snap = mesh.get_session_lock_snapshot(sid, str(tmp_path))
            holders = list(snap["write_locks"].keys())
            waiters = snap["waiting_queue"]
            if len(holders) == 1 and len(waiters) == 1:
                second_holder = holders[0]
                remaining_waiter = waiters[0]
                break
            await asyncio.sleep(0.03)

        assert second_holder in (aid_b, aid_c)
        assert remaining_waiter is not None
        assert remaining_waiter["waiting_on_agent_id"] == second_holder
        waiter_info = mesh.get_agent(remaining_waiter["agent_id"])
        assert waiter_info is not None
        assert waiter_info.waiting_on_agent_id == second_holder

        # 放行 B -> B 和 C 全部完成
        gate_b.set()
        res = await mesh.wait_agent([aid_b, aid_c], timeout_ms=5000, session_id=sid)
        assert res["all_completed"] is True
        assert res["completed"][aid_b]["status"] == "COMPLETED"
        assert res["completed"][aid_c]["status"] == "COMPLETED"

        # 清空队列后，对已完成代理重复调用 close_agent 必须幂等，不得将其覆写为 terminated
        while not q.empty():
            q.get_nowait()
        close_completed = await mesh.close_agent(aid_b, session_id=sid)
        assert close_completed["status"] == "COMPLETED"
        assert mesh.get_agent(aid_b).status == "COMPLETED"
        assert q.empty()
    finally:
        gate_a.set()
        gate_b.set()
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_concurrent_bubbled_approvals_single_close_and_stop_session_cleanup(tmp_path):
    """验证双子代理并发冒泡审批时单点 close_agent 不误伤兄弟审批，且 stop_session_agents 广播终止态并清理审批"""
    sid = "sess_multi_bubble_p3"
    q = session_event_bus.subscribe(sid)

    class TwoAskLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            prompt = str(messages[1]["content"])
            has_tool = any(m.get("role") == "tool" for m in messages)
            if not has_tool:
                tag = "A" if "ASK_A" in prompt else "B"
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id=f"tc_ask_{tag}",
                    tool_name="workspace__execute_command",
                    arguments={"command": f"python3 -c 'print(\"{tag}_OK\")'"},
                )
                yield StreamChunk(type="finish", finish_reason="tool_calls", input_tokens=5, output_tokens=5)
            else:
                out = next(m["content"] for m in reversed(messages) if m.get("role") == "tool")
                yield StreamChunk(type="text", text=f"DONE:{out}")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5)

    mesh = MultiAgentMesh(llm=TwoAskLLM(), lock_manager=WorkspaceLockManager())
    try:
        ra = await mesh.spawn_agent(
            task="ASK_A",
            mode="verify",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_multi",
            permission_mode=PermissionMode.DEFAULT,
            api_key="sk-test",
        )
        rb = await mesh.spawn_agent(
            task="ASK_B",
            mode="verify",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_multi",
            permission_mode=PermissionMode.DEFAULT,
            api_key="sk-test",
        )
        aid_a, aid_b = ra["agent_id"], rb["agent_id"]

        reqs: dict[str, dict[str, Any]] = {}
        for _ in range(50):
            while not q.empty():
                ev, data = q.get_nowait()
                if ev == "confirmation_required" and data.get("agent_id") in (aid_a, aid_b):
                    reqs[data["agent_id"]] = data
            if len(reqs) == 2:
                break
            await asyncio.sleep(0.05)

        assert aid_a in reqs and aid_b in reqs

        # 单点终止 A -> 仅取消 A 的审批，B 的审批必须完好无损
        await mesh.close_agent(aid_a, session_id=sid)
        pending_ids = {r["request_id"] for r in permission_manager.snapshot(sid)}
        assert reqs[aid_a]["request_id"] not in pending_ids
        assert reqs[aid_b]["request_id"] in pending_ids

        # 批准 B -> B 顺利完成
        assert permission_manager.resolve(
            sid,
            reqs[aid_b]["request_id"],
            {"request_id": reqs[aid_b]["request_id"], "kind": "tool_approval", "decision": "approved", "permission_scope": "once"},
        )
        wait_b = await mesh.wait_agent([aid_b], timeout_ms=5000, session_id=sid)
        assert wait_b["completed"][aid_b]["status"] == "COMPLETED"
        assert "B_OK" in wait_b["completed"][aid_b]["full_summary"]

        # 测试 stop_session_agents 对挂起审批子代理的清理与 terminated 广播
        rc = await mesh.spawn_agent(
            task="ASK_A_STOP_TEST",
            mode="verify",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_multi",
            permission_mode=PermissionMode.DEFAULT,
            api_key="sk-test",
        )
        aid_c = rc["agent_id"]
        for _ in range(40):
            if any(r.get("agent_id") == aid_c for r in permission_manager.snapshot(sid)):
                break
            await asyncio.sleep(0.05)
        assert any(r.get("agent_id") == aid_c for r in permission_manager.snapshot(sid))

        stopped_cnt = mesh.stop_session_agents(sid)
        assert stopped_cnt == 1
        assert not any(r.get("agent_id") == aid_c for r in permission_manager.snapshot(sid))

        bus_events = []
        while not q.empty():
            bus_events.append(q.get_nowait())
        assert any(
            ev == "subagent_progress" and d.get("agent_id") == aid_c and d.get("status") == "terminated"
            for ev, d in bus_events
        )
    finally:
        permission_manager.cleanup_session(sid)
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_session_lock_snapshot_isolation_and_queued_emitter_done_race_and_multimodal_swarm(tmp_path):
    """验证跨会话写锁快照零泄漏、QueuedEnvelopeEmitter 独立关闭消除 DONE 丢帧竞态，以及多模态消息 @swarm 注入不破坏图片"""
    # 1. 跨会话锁快照隔离
    lock_mgr = WorkspaceLockManager()
    mesh = MultiAgentMesh(llm=SequenceLLMAdapter([]), lock_manager=lock_mgr)
    ws1 = tmp_path / "ws1"
    ws2 = tmp_path / "ws2"
    ws1.mkdir()
    ws2.mkdir()
    hold = asyncio.Event()

    class HoldLLM(LLMAdapter):
        async def stream_chat(self, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            await hold.wait()
            yield StreamChunk(type="text", text="done")
            yield StreamChunk(type="finish", finish_reason="stop")

    mesh.llm_adapter = HoldLLM()
    try:
        r1 = await mesh.spawn_agent(
            task="t1", mode="code_worker", write_scope=["secret_a/**"], workspace_root=str(ws1), session_id="sess_iso_1", api_key="sk-test"
        )
        r2 = await mesh.spawn_agent(
            task="t2", mode="code_worker", write_scope=["secret_b/**"], workspace_root=str(ws2), session_id="sess_iso_2", api_key="sk-test"
        )
        snap1 = mesh.get_session_lock_snapshot("sess_iso_1")
        assert r1["agent_id"] in snap1["write_locks"]
        assert r2["agent_id"] not in snap1["write_locks"]
        assert all("secret_b" not in sc for scopes in snap1["write_locks"].values() for sc in scopes)
    finally:
        hold.set()
        mesh.cleanup_all()

    # 2. QueuedEnvelopeEmitter 独立 close：关闭 bg_emitter 不提前关闭主 emitter
    parent_emitter = EnvelopeEmitter(turn_id="turn_race_check")
    bg_q: asyncio.Queue[str] = asyncio.Queue()
    bg_emitter = parent_emitter.fork_queued(bg_q)
    bg_emitter.close()
    assert bg_emitter.is_closed is True
    assert parent_emitter.is_closed is False
    done_frame = parent_emitter.emit_sse("done", {"session_id": "s_race"})
    assert '"event": "done"' in done_frame

    # 3. 多模态消息注入 @swarm 协议保留 image_url 块
    img_part = {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
    messages = [
        {"role": "system", "content": "FROZEN_SYS"},
        {"role": "user", "content": [{"type": "text", "text": "看图并行重构"}, img_part]},
    ]
    ctx = TurnExecutionContext(
        service=MagicMock(),
        session_id="sess_mm_swarm",
        req=ChatRequest(content="看图并行重构", swarm_mode=True),
        user_id="u1",
        workspace_root=".",
        effective_model="gpt-4o",
        effective_api_key=None,
        effective_base_url=None,
        effective_provider=None,
        effective_context_window=128000,
        emitter=EnvelopeEmitter(),
        bg_sse_queue=asyncio.Queue(),
        bg_emitter=EnvelopeEmitter(),
        drain_bg_sse=lambda: [],
        controller=MagicMock(),
        state_machine=MagicMock(),
        available_tools=[],
        tools_lookup={},
        messages=messages,
        permission_mode="accept_edits",
        allow_ask_user=True,
        max_steps=10,
        last_message_id="m1",
        swarm_mode=True,
    )
    assert TurnExecutor.inject_swarm_protocol_if_needed(ctx) is True
    assert isinstance(ctx.messages[-1]["content"], list)
    assert img_part in ctx.messages[-1]["content"]
    assert any(
        isinstance(p, dict) and SWARM_ORCHESTRATION_PROTOCOL in str(p.get("text") or "")
        for p in ctx.messages[-1]["content"]
    )
    assert TurnExecutor.inject_swarm_protocol_if_needed(ctx) is False


@pytest.mark.anyio
async def test_awaiting_approval_releases_concurrency_semaphore_so_5th_sibling_runs(tmp_path):
    """验证 4 个子代理同时挂起等待审批时会释放 max_concurrent_agents 信号量槽位，第 5 个兄弟子代理不被阻塞，且恢复/取消后信号量计数精确守恒"""
    sid = "sess_sem_approval_release_p3"
    q = session_event_bus.subscribe(sid)

    class FourAskAndSiblingLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            prompt = str(messages[1]["content"])
            has_tool = any(m.get("role") == "tool" for m in messages)
            if prompt.startswith("WAIT_ASK_") and not has_tool:
                tag = prompt.split("_")[-1]
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id=f"tc_sem_ask_{tag}",
                    tool_name="workspace__execute_command",
                    arguments={"command": f"python3 -c 'print(\"SEM_{tag}\")'"},
                )
                yield StreamChunk(type="finish", finish_reason="tool_calls", input_tokens=5, output_tokens=5)
            elif prompt.startswith("WAIT_ASK_") and has_tool:
                out = next(m["content"] for m in reversed(messages) if m.get("role") == "tool")
                yield StreamChunk(type="text", text=f"RESUMED:{out}")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5)
            else:
                yield StreamChunk(type="text", text="SIBLING_5_DONE")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=4, output_tokens=4)

    mesh = MultiAgentMesh(
        llm=FourAskAndSiblingLLM(),
        lock_manager=WorkspaceLockManager(),
        max_concurrent_agents=4,
    )
    try:
        # 1. 启动 4 个（占满 max_concurrent_agents=4）均需人工审批的 verify 子代理
        waiting_ids: list[str] = []
        for idx in range(1, 5):
            r = await mesh.spawn_agent(
                task=f"WAIT_ASK_{idx}",
                mode="verify",
                workspace_root=str(tmp_path),
                session_id=sid,
                user_id="u_sem",
                permission_mode=PermissionMode.DEFAULT,
                api_key="sk-test",
            )
            assert r["success"] is True
            waiting_ids.append(r["agent_id"])

        # 等待全部 4 个子代理进入 AWAITING_APPROVAL 并注册冒泡审批
        reqs_by_agent: dict[str, dict[str, Any]] = {}
        for _ in range(80):
            while not q.empty():
                ev, data = q.get_nowait()
                if ev == "confirmation_required" and data.get("agent_id") in waiting_ids:
                    reqs_by_agent[data["agent_id"]] = data
            if len(reqs_by_agent) == 4 and all(
                mesh.get_agent(aid).status == "AWAITING_APPROVAL" for aid in waiting_ids
            ):
                break
            await asyncio.sleep(0.03)

        assert len(reqs_by_agent) == 4
        assert all(mesh.get_agent(aid).status == "AWAITING_APPROVAL" for aid in waiting_ids)
        # 挂起审批期间 4 个并发槽位必须全部让出
        assert mesh._get_concurrency_semaphore()._value == 4

        # 2. 在 4 个子代理全部挂起待审批期间，启动第 5 个兄弟子代理，必须不被阻塞并立即完成
        r5 = await mesh.spawn_agent(
            task="第 5 个兄弟只读分析",
            mode="explore",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_sem",
            api_key="sk-test",
        )
        aid5 = r5["agent_id"]
        w5 = await mesh.wait_agent([aid5], timeout_ms=2500, session_id=sid)
        assert w5["all_completed"] is True
        assert w5["completed"][aid5]["status"] == "COMPLETED"
        assert "SIBLING_5_DONE" in w5["completed"][aid5]["full_summary"]
        # 4 个原待审代理仍保持挂起状态
        assert all(mesh.get_agent(aid).status == "AWAITING_APPROVAL" for aid in waiting_ids)

        # 3. 混合收尾：1 个在挂起态强杀(close_agent)，1 个拒绝，2 个批准；验证无双释放、无泄漏
        aid_cancel, aid_reject, aid_ok1, aid_ok2 = waiting_ids
        await mesh.close_agent(aid_cancel, session_id=sid)
        # 等待取消协程收尾
        await mesh.wait_agent([aid_cancel], timeout_ms=2000, session_id=sid)

        assert permission_manager.resolve(
            sid,
            reqs_by_agent[aid_reject]["request_id"],
            {
                "request_id": reqs_by_agent[aid_reject]["request_id"],
                "kind": "tool_approval",
                "decision": "rejected",
            },
        )
        for aid_ok in (aid_ok1, aid_ok2):
            assert permission_manager.resolve(
                sid,
                reqs_by_agent[aid_ok]["request_id"],
                {
                    "request_id": reqs_by_agent[aid_ok]["request_id"],
                    "kind": "tool_approval",
                    "decision": "approved",
                    "permission_scope": "once",
                },
            )

        rest = await mesh.wait_agent([aid_reject, aid_ok1, aid_ok2], timeout_ms=5000, session_id=sid)
        assert rest["all_completed"] is True
        assert rest["completed"][aid_reject]["status"] == "COMPLETED"
        assert "用户未批准" in rest["completed"][aid_reject]["full_summary"]
        assert rest["completed"][aid_ok1]["status"] == "COMPLETED"
        assert "SEM_3" in rest["completed"][aid_ok1]["full_summary"]
        assert rest["completed"][aid_ok2]["status"] == "COMPLETED"
        assert "SEM_4" in rest["completed"][aid_ok2]["full_summary"]

        # 全部结束后信号量槽位计数必须严格等于初始值 max_concurrent_agents=4（既不泄漏也不超额释放）
        assert mesh._get_concurrency_semaphore()._value == 4
    finally:
        permission_manager.cleanup_session(sid)
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_resumed_approval_respects_concurrency_limit_and_handles_cancel_while_reacquiring(tmp_path):
    """验证审批唤醒后必须重新获取并发槽位（不突破 max_concurrent_agents），且在等待重新获槽时被取消不会超额释放信号量"""
    sid = "sess_sem_reacquire_p3"
    q = session_event_bus.subscribe(sid)
    gate_siblings = asyncio.Event()
    siblings_running = 0
    both_siblings_entered = asyncio.Event()

    class ReacquireLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            nonlocal siblings_running
            prompt = str(messages[1]["content"])
            has_tool = any(m.get("role") == "tool" for m in messages)
            if prompt.startswith("APPROVAL_TARGET") and not has_tool:
                tag = prompt.split("_")[-1]
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id=f"tc_reacq_{tag}",
                    tool_name="workspace__execute_command",
                    arguments={"command": f"python3 -c 'print(\"REACQ_{tag}\")'"},
                )
                yield StreamChunk(type="finish", finish_reason="tool_calls", input_tokens=5, output_tokens=5)
            elif prompt.startswith("APPROVAL_TARGET") and has_tool:
                out = next(m["content"] for m in reversed(messages) if m.get("role") == "tool")
                yield StreamChunk(type="text", text=f"AFTER_REACQ:{out}")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5)
            else:
                siblings_running += 1
                if siblings_running >= 2:
                    both_siblings_entered.set()
                await gate_siblings.wait()
                yield StreamChunk(type="text", text="OCCUPY_DONE")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5)

    mesh = MultiAgentMesh(
        llm=ReacquireLLM(),
        lock_manager=WorkspaceLockManager(),
        max_concurrent_agents=2,
    )
    try:
        r1 = await mesh.spawn_agent(
            task="APPROVAL_TARGET_1",
            mode="verify",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_reacq",
            permission_mode=PermissionMode.DEFAULT,
            api_key="sk-test",
        )
        r2 = await mesh.spawn_agent(
            task="APPROVAL_TARGET_2",
            mode="verify",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_reacq",
            permission_mode=PermissionMode.DEFAULT,
            api_key="sk-test",
        )
        aid1, aid2 = r1["agent_id"], r2["agent_id"]

        reqs: dict[str, dict[str, Any]] = {}
        for _ in range(60):
            while not q.empty():
                ev, data = q.get_nowait()
                if ev == "confirmation_required" and data.get("agent_id") in (aid1, aid2):
                    reqs[data["agent_id"]] = data
            if len(reqs) == 2 and all(mesh.get_agent(a).status == "AWAITING_APPROVAL" for a in (aid1, aid2)):
                break
            await asyncio.sleep(0.03)
        assert len(reqs) == 2
        assert mesh._get_concurrency_semaphore()._value == 2

        # 派发 2 个活跃兄弟代理占满 max_concurrent_agents=2
        rs1 = await mesh.spawn_agent(
            task="OCCUPY_1", mode="explore", workspace_root=str(tmp_path), session_id=sid, api_key="sk-test"
        )
        rs2 = await mesh.spawn_agent(
            task="OCCUPY_2", mode="explore", workspace_root=str(tmp_path), session_id=sid, api_key="sk-test"
        )
        await asyncio.wait_for(both_siblings_entered.wait(), timeout=3.0)
        assert mesh._get_concurrency_semaphore()._value == 0

        # 批准 aid1 与 aid2 -> 它们必须排队等待并发槽位，不能突破上限立即完成
        for aid in (aid1, aid2):
            assert permission_manager.resolve(
                sid,
                reqs[aid]["request_id"],
                {"request_id": reqs[aid]["request_id"], "kind": "tool_approval", "decision": "approved", "permission_scope": "once"},
            )
        await asyncio.sleep(0.08)
        assert mesh.get_agent(aid1).status == "RUNNING"
        assert mesh.get_agent(aid2).status == "RUNNING"
        assert not mesh.get_agent(aid1).task_handle.done()
        assert not mesh.get_agent(aid2).task_handle.done()

        # 在 aid2 等待重新获取信号量期间将其取消 -> 不应导致信号量泄漏或超额释放
        await mesh.close_agent(aid2, session_id=sid)
        await mesh.wait_agent([aid2], timeout_ms=2000, session_id=sid)

        # 放行 2 个占槽兄弟 -> aid1 顺利重获槽位并执行完成
        gate_siblings.set()
        done_res = await mesh.wait_agent(
            [rs1["agent_id"], rs2["agent_id"], aid1], timeout_ms=5000, session_id=sid
        )
        assert done_res["all_completed"] is True
        assert done_res["completed"][aid1]["status"] == "COMPLETED"
        assert "REACQ_1" in done_res["completed"][aid1]["full_summary"]
        assert mesh._get_concurrency_semaphore()._value == 2
    finally:
        gate_siblings.set()
        permission_manager.cleanup_session(sid)
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_subagent_approval_timeout_publishes_resolved_on_bus_and_multi_ask_single_step_conserves_semaphore(
    tmp_path, monkeypatch
):
    """验证单 Step 连续两个 ASK 工具（批准 + 超时）：
    1. 每次挂起均释放并发信号量并按序重获，最终信号量精确守恒；
    2. 超时路径在 parent_emitter 关闭（仅靠 session_event_bus）时仍必须向总线广播 confirmation_resolved(decision=timeout, agent_id=...)，防止前端审批卡死。
    """
    from core.config import settings

    sid = "sess_multi_ask_timeout_p3"
    q = session_event_bus.subscribe(sid)

    class MultiAskSingleStepLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            has_tool = any(m.get("role") == "tool" for m in messages)
            if not has_tool:
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id="tc_multi_1",
                    tool_name="workspace__execute_command",
                    arguments={"command": "python3 -c 'print(\"STEP_TC1_OK\")'"},
                )
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id="tc_multi_2",
                    tool_name="workspace__execute_command",
                    arguments={"command": "python3 -c 'print(\"STEP_TC2_TIMEOUT\")'"},
                )
                yield StreamChunk(
                    type="finish",
                    finish_reason="tool_calls",
                    input_tokens=8,
                    output_tokens=8,
                )
            else:
                tool_outputs = [m["content"] for m in messages if m.get("role") == "tool"]
                yield StreamChunk(
                    type="text",
                    text="MULTI_DONE|" + "||".join(tool_outputs),
                )
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=6, output_tokens=6)

    # 给 tc_multi_1 足够时间手动批准，随后在 tc_multi_2 注册前把超时改短触发真实超时路径
    monkeypatch.setattr(settings, "CONFIRMATION_TIMEOUT_S", 5)
    mesh = MultiAgentMesh(
        llm=MultiAskSingleStepLLM(),
        lock_manager=WorkspaceLockManager(),
        max_concurrent_agents=1,
    )
    try:
        r = await mesh.spawn_agent(
            task="单步双命令审批与超时测试",
            mode="verify",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_multi",
            permission_mode=PermissionMode.DEFAULT,
            api_key="sk-test",
        )
        aid = r["agent_id"]

        # 等待第一个工具请求到达总线且信号量已释放
        req1 = None
        for _ in range(60):
            while not q.empty():
                ev, data = q.get_nowait()
                if ev == "confirmation_required" and data.get("agent_id") == aid:
                    req1 = data
                    break
            if req1 is not None and mesh.get_agent(aid).status == "AWAITING_APPROVAL":
                break
            await asyncio.sleep(0.02)

        assert req1 is not None
        assert mesh._get_concurrency_semaphore()._value == 1

        # 缩短第二个工具的审批超时时间为 0.15s，然后批准第一个工具
        monkeypatch.setattr(settings, "CONFIRMATION_TIMEOUT_S", 0.15)
        assert permission_manager.resolve(
            sid,
            req1["request_id"],
            {
                "request_id": req1["request_id"],
                "kind": "tool_approval",
                "decision": "approved",
                "permission_scope": "once",
            },
        )

        # 等待子代理完成（第 1 条执行成功，第 2 条超时自动拒绝）
        res = await mesh.wait_agent([aid], timeout_ms=5000, session_id=sid)
        assert res["all_completed"] is True
        assert res["completed"][aid]["status"] == "COMPLETED"
        summary = res["completed"][aid]["full_summary"]
        assert "STEP_TC1_OK" in summary
        assert "timeout" in summary

        # 收集总线事件，验证第 2 条工具的 confirmation_resolved(timeout) 确实送达 session_event_bus
        bus_events: list[tuple[str, dict[str, Any]]] = []
        while not q.empty():
            bus_events.append(q.get_nowait())

        req2_ids = [
            d.get("request_id")
            for ev, d in bus_events
            if ev == "confirmation_required"
            and isinstance(d, dict)
            and d.get("request_id") != req1["request_id"]
        ]
        assert len(req2_ids) == 1
        req2_id = req2_ids[0]

        timeout_resolved = [
            d
            for ev, d in bus_events
            if ev == "confirmation_resolved"
            and isinstance(d, dict)
            and d.get("request_id") == req2_id
            and d.get("decision") == "timeout"
        ]
        assert len(timeout_resolved) == 1
        assert timeout_resolved[0].get("agent_id") == aid

        # 连续两次释放/重获信号量后严格守恒
        assert mesh._get_concurrency_semaphore()._value == 1
    finally:
        permission_manager.cleanup_session(sid)
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()


@pytest.mark.anyio
async def test_code_worker_awaiting_approval_with_waiting_lock_sibling_and_saturated_semaphore(
    tmp_path,
):
    """验证混合并发锁序无死锁（write_lock -> sem）：
    max_concurrent_agents=1 下：
    - W1 持写锁进入 AWAITING_APPROVAL 并让出 sem；
    - W2 同作用域排队 WAITING_LOCK（且锁等待提示展示人类可读名称而非原始哈希 ID）；
    - E1 只读兄弟占满唯一的 sem 槽位；
    - 批准 W1 后放行 E1 -> W1 重获 sem 完成写盘并释放写锁 -> W2 唤醒拿到写锁与 sem 完成写盘，信号量与锁矩阵完全清零守恒。
    """
    sid = "sess_mixed_lock_sem_p3"
    q = session_event_bus.subscribe(sid)
    gate_explore = asyncio.Event()
    explore_entered = asyncio.Event()

    class MixedLockSemLLM(LLMAdapter):
        async def stream_chat(self, messages, *args, **kwargs) -> AsyncGenerator[StreamChunk, None]:
            prompt = str(messages[1]["content"])
            has_tool = any(m.get("role") == "tool" for m in messages)
            if "WORKER_ONE" in prompt and not has_tool:
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id="tc_w1_write",
                    tool_name="workspace__write_file",
                    arguments={"path": "app.py", "content": "v1 = True\n"},
                )
                yield StreamChunk(type="finish", finish_reason="tool_calls", input_tokens=5, output_tokens=5)
            elif "WORKER_ONE" in prompt and has_tool:
                yield StreamChunk(type="text", text="W1_WRITTEN")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5)
            elif "WORKER_TWO" in prompt and not has_tool:
                yield StreamChunk(
                    type="tool_finish",
                    tool_call_id="tc_w2_write",
                    tool_name="workspace__write_file",
                    arguments={"path": "app.py", "content": "v2 = True\n"},
                )
                yield StreamChunk(type="finish", finish_reason="tool_calls", input_tokens=5, output_tokens=5)
            elif "WORKER_TWO" in prompt and has_tool:
                yield StreamChunk(type="text", text="W2_WRITTEN")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=5, output_tokens=5)
            else:
                explore_entered.set()
                await gate_explore.wait()
                yield StreamChunk(type="text", text="EXPLORE_OK")
                yield StreamChunk(type="finish", finish_reason="stop", input_tokens=4, output_tokens=4)

    lock_mgr = WorkspaceLockManager()
    mesh = MultiAgentMesh(
        llm=MixedLockSemLLM(),
        lock_manager=lock_mgr,
        max_concurrent_agents=1,
    )
    try:
        # 1. W1 获取 app.py 写锁并在 review_all 模式下对 write_file 触发冒泡审批
        r_w1 = await mesh.spawn_agent(
            task="WORKER_ONE 写入初始版本",
            mode="code_worker",
            write_scope=["app.py"],
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_mix",
            permission_mode=PermissionMode.REVIEW_ALL,
            api_key="sk-test",
        )
        assert r_w1["success"] is True
        aid_w1 = r_w1["agent_id"]

        req_w1 = None
        for _ in range(60):
            while not q.empty():
                ev, data = q.get_nowait()
                if ev == "confirmation_required" and data.get("agent_id") == aid_w1:
                    req_w1 = data
                    break
            if req_w1 is not None and mesh.get_agent(aid_w1).status == "AWAITING_APPROVAL":
                break
            await asyncio.sleep(0.02)
        assert req_w1 is not None
        assert mesh._get_concurrency_semaphore()._value == 1

        # 2. W2 同作用域排队等待 W1 的写锁（不占 sem，且不泄露 aid_w1 哈希）
        r_w2 = await mesh.spawn_agent(
            task="WORKER_TWO 覆盖最终版本",
            mode="code_worker",
            write_scope=["app.py"],
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_mix",
            permission_mode=PermissionMode.ACCEPT_EDITS,
            api_key="sk-test",
        )
        assert r_w2["success"] is True
        assert r_w2["status"] == "WAITING_LOCK"
        aid_w2 = r_w2["agent_id"]

        waiting_previews: list[str] = []
        while not q.empty():
            ev, data = q.get_nowait()
            if (
                ev == "subagent_progress"
                and isinstance(data, dict)
                and data.get("agent_id") == aid_w2
                and data.get("status") == "waiting_lock"
            ):
                waiting_previews.append(str(data.get("summary_preview") or ""))
        assert waiting_previews
        assert all(aid_w1 not in preview for preview in waiting_previews)

        # 3. E1 占满唯一并发槽位 sem（证明 W1 挂起与 W2 等锁均未占槽）
        r_e1 = await mesh.spawn_agent(
            task="只读分析兄弟",
            mode="explore",
            workspace_root=str(tmp_path),
            session_id=sid,
            user_id="u_mix",
            api_key="sk-test",
        )
        aid_e1 = r_e1["agent_id"]
        await asyncio.wait_for(explore_entered.wait(), timeout=3.0)
        assert mesh._get_concurrency_semaphore()._value == 0

        # 4. 批准 W1（此时 W1 排队等 E1 释放 sem），再放行 E1 -> W1 写盘释放写锁 -> W2 唤醒写盘
        assert permission_manager.resolve(
            sid,
            req_w1["request_id"],
            {
                "request_id": req_w1["request_id"],
                "kind": "tool_approval",
                "decision": "approved",
                "permission_scope": "once",
            },
        )
        gate_explore.set()

        done = await mesh.wait_agent([aid_e1, aid_w1, aid_w2], timeout_ms=5000, session_id=sid)
        assert done["all_completed"] is True
        assert done["completed"][aid_e1]["status"] == "COMPLETED"
        assert done["completed"][aid_w1]["status"] == "COMPLETED"
        assert done["completed"][aid_w2]["status"] == "COMPLETED"
        assert (tmp_path / "app.py").read_text(encoding="utf-8") == "v2 = True\n"
        snap = mesh.get_session_lock_snapshot(sid, str(tmp_path))
        assert snap["write_locks"] == {}
        assert snap["waiting_queue"] == []
        assert mesh._get_concurrency_semaphore()._value == 1
    finally:
        gate_explore.set()
        permission_manager.cleanup_session(sid)
        session_event_bus.unsubscribe(sid, q)
        mesh.cleanup_all()



