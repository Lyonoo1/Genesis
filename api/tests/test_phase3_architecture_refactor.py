"""Phase 3 架构解耦与子代理管线统一回归测试。

覆盖：
1. ChatService 拆分后导出符号与 handle_stream 参数签名（含 max_steps=80）100% 兼容
2. ApprovalCoordinator 正常审批、超时自动拒绝、取消发 dismissed 完整流程
3. WorkspaceLockManager 同工作区写锁互斥 vs 不同 workspace_root 写锁隔离互不误锁
4. MultiAgentMesh 并发信号量限流（max_concurrent_agents）
5. ToolExecutionPipeline.execute_subagent_tool_call 黑名单拦截与大输出截断 (gate_tool_output)
"""

import asyncio
import inspect
import json
from typing import Any

import pytest

from models.schemas.stream_envelope import EnvelopeEmitter
from services.chat.approval_coordinator import (
    ApprovalCoordinator,
    ApprovalOutcome,
)
from services.chat_service import (
    FAST_TITLE_MODEL_MAPPING,
    GREETING_PATTERN,
    RUNNING_TASKS,
    ChatService,
    chat_service,
    format_sse,
)
from services.llm_adapter import StreamChunk
from services.multi_agent_mesh import (
    LockConflictError,
    MultiAgentMesh,
    WorkspaceLockManager,
)
from services.permission_manager import PermissionMode, permission_manager
from services.tool_execution_pipeline import (
    ToolExecutionContext,
    tool_execution_pipeline,
)


def test_chat_service_exports_and_handle_stream_signature_compatible():
    """验证 ChatService 拆分后关键对外导出符号与 handle_stream 精确签名保持 100% 兼容"""
    assert isinstance(chat_service, ChatService)
    assert isinstance(RUNNING_TASKS, dict)
    assert isinstance(FAST_TITLE_MODEL_MAPPING, dict)
    assert GREETING_PATTERN.match("你好") is not None
    assert format_sse("ping", {"ok": True}).startswith("event: ping\n")

    sig = inspect.signature(ChatService.handle_stream)
    params = list(sig.parameters.keys())
    assert params == ["self", "session_id", "req", "user_id", "max_steps"]
    assert sig.parameters["max_steps"].default == 80


@pytest.mark.anyio
async def test_approval_coordinator_approved_timeout_and_cancelled():
    """验证 ApprovalCoordinator 在批准、超时、取消三种路径下均产出规范 SSE 事件并清理状态"""
    coordinator = ApprovalCoordinator()
    emitter = EnvelopeEmitter()

    # 1) 正常批准路径
    sid_ok = "p3_approval_ok"
    req_ok = "cf_p3_ok"
    env_ok, timeout_ok = coordinator.build_envelope(
        request_id=req_ok,
        session_id=sid_ok,
        kind="tool_approval",
        items=[{"item_id": "i1", "tool_name": "workspace__write_file"}],
        timeout_s=5,
    )
    outcome_ok = ApprovalOutcome(request_id=req_ok)

    async def _resolve_later():
        await asyncio.sleep(0.02)
        permission_manager.resolve(sid_ok, req_ok, {"decision": "approved"})

    resolver = asyncio.create_task(_resolve_later())
    frames_ok: list[str] = []
    async for frame in coordinator.await_confirmation(
        emitter=emitter,
        session_id=sid_ok,
        request_id=req_ok,
        envelope=env_ok,
        outcome=outcome_ok,
        timeout_s=timeout_ok,
    ):
        frames_ok.append(frame)
    await resolver

    assert outcome_ok.decision == "approved"
    assert any("confirmation_required" in f for f in frames_ok)
    assert any("confirmation_resolved" in f and '"approved"' in f for f in frames_ok)

    # 2) 超时自动降级路径
    sid_to = "p3_approval_timeout"
    req_to = "cf_p3_timeout"
    env_to, _ = coordinator.build_envelope(
        request_id=req_to,
        session_id=sid_to,
        kind="tool_approval",
        items=[{"item_id": "i2", "tool_name": "workspace__delete_file"}],
        timeout_s=1,
    )
    outcome_to = ApprovalOutcome(request_id=req_to)
    frames_to: list[str] = []
    async for frame in coordinator.await_confirmation(
        emitter=emitter,
        session_id=sid_to,
        request_id=req_to,
        envelope=env_to,
        outcome=outcome_to,
        timeout_s=0.05,  # type: ignore[arg-type]
        default_decision="rejected",
    ):
        frames_to.append(frame)

    assert outcome_to.decision == "timeout"
    assert any("confirmation_resolved" in f and '"timeout"' in f for f in frames_to)

    # 3) 外部取消会话审批路径（Future 被 cancel -> dismissed）
    sid_cancel = "p3_approval_cancel"
    req_cancel = "cf_p3_cancel"
    env_cancel, timeout_cancel = coordinator.build_envelope(
        request_id=req_cancel,
        session_id=sid_cancel,
        kind="tool_approval",
        items=[{"item_id": "i3", "tool_name": "workspace__execute_command"}],
        timeout_s=5,
    )
    outcome_cancel = ApprovalOutcome(request_id=req_cancel)

    async def _cancel_later():
        await asyncio.sleep(0.02)
        permission_manager.cancel_session_approvals(sid_cancel)

    canceller = asyncio.create_task(_cancel_later())
    frames_cancel: list[str] = []
    with pytest.raises(asyncio.CancelledError):
        async for frame in coordinator.await_confirmation(
            emitter=emitter,
            session_id=sid_cancel,
            request_id=req_cancel,
            envelope=env_cancel,
            outcome=outcome_cancel,
            timeout_s=timeout_cancel,
            default_decision="dismissed",
        ):
            frames_cancel.append(frame)
    await canceller

    assert any("confirmation_resolved" in f and '"dismissed"' in f for f in frames_cancel)


@pytest.mark.anyio
async def test_workspace_lock_manager_isolates_different_workspaces(tmp_path):
    """验证 WorkspaceLockManager 同工作区写锁互斥，不同 workspace_root 写锁隔离互不误锁"""
    ws_a = str(tmp_path / "repo_a")
    ws_b = str(tmp_path / "repo_b")
    lock_mgr = WorkspaceLockManager()

    # repo_a 中 agent_1 锁定 src/**
    ok1 = await lock_mgr.acquire_write("agent_1", ["src/**"], workspace_root=ws_a)
    assert ok1 is True

    # 同工作区 repo_a 中 agent_2 申请重叠路径 src/app.py 必须冲突抛 LockConflictError
    with pytest.raises(LockConflictError) as exc_info:
        await lock_mgr.acquire_write("agent_2", ["src/app.py"], workspace_root=ws_a)
    assert exc_info.value.conflicting_agent_id == "agent_1"

    # 不同工作区 repo_b 中 agent_3 申请同样相对路径 src/app.py 必须成功（跨工作区不误锁）
    ok3 = await lock_mgr.acquire_write("agent_3", ["src/app.py"], workspace_root=ws_b)
    assert ok3 is True

    # 释放 agent_1 后，repo_a 中 agent_2 再次申请即可成功
    await lock_mgr.release_async("agent_1")
    ok4 = await lock_mgr.acquire_write("agent_2", ["src/app.py"], workspace_root=ws_a)
    assert ok4 is True


@pytest.mark.anyio
async def test_multi_agent_mesh_concurrency_semaphore_throttling(tmp_path):
    """验证 MultiAgentMesh 并发信号量限流：max_concurrent_agents=2 时 4 个子代理峰值并发不超过 2"""
    active = 0
    peak = 0

    class _SlowMockLLM:
        async def stream_chat(self, **kwargs: Any):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.06)
                yield StreamChunk(type="text", text="done")
                yield StreamChunk(type="finish", finish_reason="stop")
            finally:
                active -= 1

    mesh = MultiAgentMesh(
        llm=_SlowMockLLM(),  # type: ignore[arg-type]
        lock_manager=WorkspaceLockManager(),
        max_concurrent_agents=2,
    )

    session_id = "p3_mesh_throttle_session"
    agent_ids: list[str] = []
    for idx in range(4):
        res = await mesh.spawn_agent(
            task=f"task #{idx}",
            mode="explore",
            workspace_root=str(tmp_path),
            session_id=session_id,
            model="test-model",
            api_key="test-key",
        )
        assert res["success"] is True
        agent_ids.append(res["agent_id"])

    wait_res = await mesh.wait_agent(agent_ids, timeout_ms=5000, session_id=session_id)
    assert wait_res["all_completed"] is True
    assert len(wait_res["completed"]) == 4
    assert peak <= 2
    assert peak >= 1
    mesh.stop_session_agents(session_id)


@pytest.mark.anyio
async def test_subagent_tool_pipeline_blacklist_and_output_gating(tmp_path):
    """验证 ToolExecutionPipeline.execute_subagent_tool_call 统一执行黑名单拦截与大输出门控截断"""
    big_file = tmp_path / "huge.txt"
    big_file.write_text("A" * 60000, encoding="utf-8")

    ctx = ToolExecutionContext(
        user_id="u_p3",
        session_id="s_p3",
        workspace_root=str(tmp_path),
        permission_mode=PermissionMode.ACCEPT_EDITS,
        is_subagent=True,
        subagent_id="sa_p3",
        subagent_mode="explore",
    )

    # 1) 黑名单工具必须被物理拦截
    norm_name, _, payload_deny, is_err_deny, msg_deny = (
        await tool_execution_pipeline.execute_subagent_tool_call(
            {
                "id": "tc_forbid",
                "name": "workspace__write_file",
                "arguments": json.dumps({"path": "x.txt", "content": "hack"}),
            },
            ctx,
            forbidden_tools={"workspace__write_file", "dispatch_subagent"},
            gate_output=True,
        )
    )
    assert norm_name == "workspace__write_file"
    assert is_err_deny is True
    assert "权限拒绝" in payload_deny["error"]
    assert msg_deny["is_error"] is True

    # 2) 读取超大文件时必须经过 ContextManager.gate_tool_output 截断
    _, _, payload_ok, is_err_ok, msg_ok = (
        await tool_execution_pipeline.execute_subagent_tool_call(
            {
                "id": "tc_read_big",
                "name": "workspace__read_file",
                "arguments": {"path": "huge.txt"},
            },
            ctx,
            forbidden_tools={"workspace__write_file"},
            gate_output=True,
        )
    )
    assert is_err_ok is False
    assert payload_ok.get("success") is True
    # gate_tool_output 默认上限 16000 字符（远小于原始 60000 字符）
    assert len(msg_ok["content"]) < 20000
