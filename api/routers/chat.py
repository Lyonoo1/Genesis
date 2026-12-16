import asyncio
from datetime import datetime, timezone
from uuid import UUID
from typing import Optional
from pydantic import BaseModel
from fastapi import APIRouter, Depends, Request, status
from fastapi.responses import StreamingResponse

from core.security import get_current_user, AuthenticatedUser
from core.exceptions import AppException, ErrorCode
from models.schemas.chat import ChatRequest, ChatStopResponse, SSEEventName
from repositories.session_repository import SessionRepository
from services.chat_service import ChatService, chat_service

router = APIRouter(prefix="/chat", tags=["Agent Chat & SSE Streaming"])


def get_chat_service() -> ChatService:
    return chat_service


def get_session_repository() -> SessionRepository:
    return SessionRepository()


def _ensure_not_owned_by_other(user_id: str, session_id: str) -> None:
    """若目标 session_id 在库中已存在且归属其他用户，立即返回 403 阻断跨租户 IDOR"""
    from core.sqlite_db import db_get_session_owner

    owner = db_get_session_owner(session_id)
    if owner is not None and str(owner) != str(user_id):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="无权操作其他用户的会话",
            status_code=status.HTTP_403_FORBIDDEN,
        )


@router.post(
    "/{session_id}/completion",
    summary="全双工 ReAct 智能体多步 Tool Calling 与打字机流式响应",
    description="支持穿透反向代理缓冲 (X-Accel-Buffering: no) 的标准 SSE 事件流",
)
@router.post(
    "/{session_id}/stream",
    summary="全双工流式推送别名路由 (兼容前端 SDK)",
    include_in_schema=False,
)
async def send_chat_completion(
    session_id: str,
    req: ChatRequest,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
    service: ChatService = Depends(get_chat_service),
):
    # 1. 阻断跨用户向他人 session_id 注入对话流或污染事件总线
    _ensure_not_owned_by_other(user.id, session_id)

    # 2. 若客户端显式传入自定义 base_url，先执行统一 SSRF 出站地址校验
    if req.base_url and req.base_url.strip():
        from core.ssrf_guard import validate_outbound_url

        validate_outbound_url(req.base_url, allow_localhost_if_configured=True)

    sess = await session_repo.get_by_id(user.id, session_id)
    if not sess:
        from core.sqlite_db import db_upsert_session

        now = datetime.now(timezone.utc).isoformat()
        sess = db_upsert_session(
            {
                "id": str(session_id),
                "user_id": str(user.id),
                "title": "新对话",
                "pinned": False,
                "is_archived": False,
                "created_at": now,
                "updated_at": now,
            }
        )

    # 2. 检查会话是否正在运行中，若正在运行则自动进入实时插话 (Mid-task Steering) 流程
    if service.is_task_running(user.id, session_id):
        from services.chat_service import format_sse
        enqueued = service.add_steering_message(user.id, session_id, req.content)
        async def _steer_event_stream():
            yield format_sse("mid_task_steered", {
                "session_id": str(session_id),
                "content": req.content,
                "status": "enqueued" if enqueued else "failed",
                "message": "插话指令已加入队列，将在本步骤工具执行完毕后生效",
            })
            yield format_sse("done", {
                "session_id": str(session_id),
                "message": "插话完成",
            })
        return StreamingResponse(
            _steer_event_stream(),
            media_type="text/event-stream",
            headers={
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    # 3. 启动异步 ReAct 流式生成器
    stream_generator = service.handle_stream(
        session_id=session_id,
        req=req,
        user_id=user.id,
    )

    # 4. 构造穿透缓冲的 SSE 响应头
    sse_headers = {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",  # 核心击穿 Nginx / Caddy / Cloudflare 反向代理缓冲标记
    }

    return StreamingResponse(
        stream_generator,
        media_type="text/event-stream",
        headers=sse_headers,
    )


@router.post(
    "/{session_id}/steer",
    summary="运行中实时插话 (Mid-task Steering)",
    description="在 Agent Loop 运行期间实时注入新指令，不打断当前正在执行的工具，在下一步前自动转向",
)
async def steer_chat_completion(
    session_id: str,
    req: dict,
    user: AuthenticatedUser = Depends(get_current_user),
    service: ChatService = Depends(get_chat_service),
):
    _ensure_not_owned_by_other(user.id, session_id)
    content = req.get("content") or req.get("message", "")
    if not content or not str(content).strip():
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="插话指令内容不能为空",
        )
    preempt = bool(req.get("preempt", True))
    try:
        steered = service.add_steering_message(
            user.id, session_id, str(content).strip(), preempt=preempt
        )
    except TypeError:
        steered = service.add_steering_message(user.id, session_id, str(content).strip())
    return {
        "success": steered,
        "session_id": session_id,
        "steered": steered,
        "preempt": preempt,
        "message": "插话指令已加入队列，将在当前步骤工具执行完毕后生效" if steered else "当前会话未在运行中或未就绪",
    }


@router.post(
    "/{session_id}/stop",
    response_model=ChatStopResponse,
    summary="中止指定会话当前正在运行的流式生成任务",
)
async def stop_chat_completion(
    session_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
    service: ChatService = Depends(get_chat_service),
):
    _ensure_not_owned_by_other(user.id, session_id)
    stopped = service.stop_task(user.id, session_id)
    if stopped:
        return ChatStopResponse(success=True, message="已成功中止当前生成任务")
    return ChatStopResponse(success=False, message="当前会话无正在运行的生成任务")


async def _require_owned_session(
    session_repo: SessionRepository, user_id: str, session_id: str
) -> dict:
    """强制校验目标会话存在且归属当前用户"""
    sess = await session_repo.get_by_id(user_id, session_id)
    if sess is None:
        raise AppException(
            code=ErrorCode.SESSION_NOT_FOUND,
            message="目标会话不存在或无权访问",
            status_code=status.HTTP_404_NOT_FOUND,
        )
    owner_id = sess.get("user_id") if isinstance(sess, dict) else getattr(sess, "user_id", None)
    if str(owner_id) != str(user_id):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="无权操作其他用户的会话",
            status_code=status.HTTP_403_FORBIDDEN,
        )
    return sess


@router.post(
    "/{session_id}/subagents/{agent_id}/steer",
    summary="向指定子代理发送实时纠偏指令",
    description="供前端用户在对话框内联卡片直接向指定子代理发话纠偏，支持中断当前步骤",
)
async def steer_subagent_endpoint(
    session_id: str,
    agent_id: str,
    req: dict,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
):
    from services.multi_agent_mesh import multi_agent_mesh

    await _require_owned_session(session_repo, user.id, session_id)

    content = req.get("content") or req.get("message", "")
    if not content or not str(content).strip():
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="纠偏指令内容不能为空",
        )
    interrupt = bool(req.get("interrupt", True))
    res = await multi_agent_mesh.send_input(
        agent_id=agent_id,
        message=str(content).strip(),
        interrupt=interrupt,
        user_id=user.id,
        session_id=session_id,
    )
    if not res.get("success"):
        if res.get("forbidden"):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=res.get("error") or "无权操控该子代理",
                status_code=status.HTTP_403_FORBIDDEN,
            )
        raise AppException(
            code=ErrorCode.NOT_FOUND,
            message=res.get("error") or "子代理不存在或未在运行中",
        )
    return res


@router.post(
    "/{session_id}/subagents/{agent_id}/stop",
    summary="单点终止指定子代理并释放锁",
    description="供前端用户单点终止某个子代理而不打断主 Agent",
)
async def stop_subagent_endpoint(
    session_id: str,
    agent_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
):
    from services.multi_agent_mesh import multi_agent_mesh

    await _require_owned_session(session_repo, user.id, session_id)
    res = await multi_agent_mesh.close_agent(
        agent_id=agent_id,
        user_id=user.id,
        session_id=session_id,
    )
    if not res.get("success") and res.get("forbidden"):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message=res.get("error") or "无权终止该子代理",
            status_code=status.HTTP_403_FORBIDDEN,
        )
    return res


@router.post(
    "/test-connection",
    summary="测试自定义模型与 API Key 的连通性",
)
async def test_model_connection(
    req: dict,
    user: AuthenticatedUser = Depends(get_current_user),
):
    from core.crypto import is_masked_placeholder
    from core.sqlite_db import db_list_models
    from core.ssrf_guard import validate_outbound_url
    from services.agent_guard import default_base_url_for_provider, extract_url_origin
    from services.llm_adapter import llm_adapter

    provider = req.get("provider", "openai")
    base_url = str(req.get("base_url") or default_base_url_for_provider(provider)).strip()
    api_key = str(req.get("api_key") or "").strip()
    model = req.get("model", "gpt-4o")
    model_config_id = req.get("model_config_id")

    # 统一 SSRF 守卫校验（允许通过 ALLOW_LOCAL_LLM_HOSTS 显式白名单本机 Ollama/vLLM）
    validate_outbound_url(base_url, allow_localhost_if_configured=True)

    # 若前端未传明文 api_key（或传了脱敏掩码），允许通过已保存的 model_config_id 回查当前用户密钥
    # 必须校验 base_url 与已保存配置的源 (scheme/host/port) 一致，防止篡改 base_url 窃取服务端加密密钥
    if not api_key or is_masked_placeholder(api_key):
        api_key = ""
        if model_config_id:
            saved = db_list_models(user.id)
            matched = next((m for m in saved if m["id"] == str(model_config_id)), None)
            if matched and matched.get("apiKey"):
                saved_base = (
                    str(matched.get("baseUrl") or "").strip()
                    or default_base_url_for_provider(matched.get("provider"))
                )
                req_origin = extract_url_origin(base_url)
                saved_origin = extract_url_origin(saved_base)
                if req_origin is None or saved_origin is None or req_origin != saved_origin:
                    raise AppException(
                        code=ErrorCode.FORBIDDEN,
                        message="安全策略拦截：修改 API Base URL 域名后必须重新输入 API Key，禁止向新地址复用旧密钥",
                        status_code=status.HTTP_403_FORBIDDEN,
                    )
                api_key = str(matched["apiKey"])

    success, latency_ms, error_msg = await llm_adapter.test_connection(
        provider=provider,
        base_url=base_url,
        api_key=api_key,
        model=model,
    )
    return {
        "success": success,
        "latency_ms": latency_ms,
        "error": error_msg,
    }


@router.post(
    "/{session_id}/approve",
    summary="人机协同确认/审批决议回调（兼容旧 approve 载荷）",
)
async def approve_tool_call(
    session_id: str,
    req: dict,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
):
    from services.permission_manager import permission_manager

    await _require_owned_session(session_repo, user.id, session_id)

    payload = dict(req or {})
    if "decision" not in payload:
        # 向下兼容旧前端 {tool_call_id / approval_id, approved}
        raw_id = str(payload.get("tool_call_id") or payload.get("approval_id") or "")
        req_id = raw_id if raw_id.startswith("cf_") else f"cf_{raw_id}"
        approved = bool(payload.get("approved", True))
        payload = {
            "request_id": req_id,
            "kind": "tool_approval",
            "decision": "approved" if approved else "rejected",
            "permission_scope": "once",
        }
        # 若旧代码直接以裸 tool_call_id 注册，也做一次回退匹配
        resolved = permission_manager.resolve(session_id, req_id, payload)
        if not resolved and raw_id and raw_id != req_id:
            resolved = permission_manager.resolve(session_id, raw_id, payload)
    else:
        req_id = str(
            payload.get("request_id")
            or payload.get("tool_call_id")
            or payload.get("approval_id")
            or ""
        )
        payload["request_id"] = req_id
        resolved = permission_manager.resolve(session_id, req_id, payload)

    decision = str(payload.get("decision") or "")
    approved_flag = decision in ("approved", "submitted")
    if not approved_flag and req.get("path"):
        from services.context_compiler import workspace_dirty_tracker

        workspace_dirty_tracker.record_user_external_modification(
            session_id=session_id,
            path=req.get("path"),
            source="diff_rejected",
            patch_id=req.get("patch_id") or payload.get("request_id") or "",
        )
    return {
        "success": resolved,
        "session_id": session_id,
        "request_id": payload.get("request_id", ""),
        "tool_call_id": req.get("tool_call_id") or req.get("approval_id") or "",
        "decision": decision,
        "approved": approved_flag,
    }


@router.get(
    "/{session_id}/grants",
    summary="列出当前会话已授权的权限白名单签名",
)
async def list_session_grants(
    session_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
):
    from services.permission_manager import permission_manager

    await _require_owned_session(session_repo, user.id, session_id)
    grants = permission_manager.list_grants(session_id)
    return {
        "success": True,
        "session_id": session_id,
        "grants": grants,
    }


@router.delete(
    "/{session_id}/grants",
    summary="清空当前会话全部已授权的权限白名单签名",
)
async def clear_session_grants(
    session_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
):
    from services.permission_manager import permission_manager

    await _require_owned_session(session_repo, user.id, session_id)
    permission_manager.clear_grants(session_id)
    return {
        "success": True,
        "session_id": session_id,
        "grants": [],
    }


@router.get(
    "/{session_id}/events",
    summary="会话级事件长连接（确认快照 / 实时推送 / 白名单变更）",
)
async def session_events(
    session_id: str,
    request: Request,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
):
    from services.chat_service import format_sse
    from services.permission_manager import permission_manager
    from services.session_event_bus import session_event_bus

    # 强制校验会话存在且归属当前用户（使用 dict.get("user_id") 而非 getattr，不存在时返回 404）
    sess = await session_repo.get_by_id(user.id, session_id)
    if sess is None:
        raise AppException(
            code=ErrorCode.SESSION_NOT_FOUND,
            message="目标会话不存在或无权订阅事件流",
            status_code=status.HTTP_404_NOT_FOUND,
        )
    owner_id = sess.get("user_id") if isinstance(sess, dict) else getattr(sess, "user_id", None)
    if str(owner_id) != str(user.id):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="无权订阅该会话事件流",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    q = session_event_bus.subscribe(session_id)

    async def _event_gen():
        try:
            # 首包下发当前挂起请求快照、活跃子代理状态、会话级隔离写锁矩阵与服务端时钟（支持刷新恢复与多标签页同步）
            from services.multi_agent_mesh import multi_agent_mesh

            yield format_sse(
                SSEEventName.CONFIRMATION_SNAPSHOT.value,
                {
                    "session_id": str(session_id),
                    "requests": permission_manager.snapshot(session_id),
                    "grants": permission_manager.list_grants(session_id),
                    "subagents": multi_agent_mesh.list_session_agents(session_id),
                    "lock_snapshot": multi_agent_mesh.get_session_lock_snapshot(session_id),
                    "server_now": datetime.now(timezone.utc).isoformat(),
                },
            )
            while True:
                if await request.is_disconnected():
                    break
                try:
                    event, data = await asyncio.wait_for(q.get(), timeout=15.0)
                    yield format_sse(event, data)
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        except asyncio.CancelledError:
            raise
        finally:
            session_event_bus.unsubscribe(session_id, q)

    return StreamingResponse(
        _event_gen(),
        media_type="text/event-stream",
        headers={
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post(
    "/processes/{pid}/stop",
    summary="强制终止指定的后台守护进程",
)
async def stop_background_process_endpoint(
    pid: int,
    user: AuthenticatedUser = Depends(get_current_user),
):
    from services.workspace_tool_executor import WorkspaceToolExecutor

    try:
        success = WorkspaceToolExecutor.stop_background_process(
            pid, owner_user_id=user.id
        )
    except PermissionError as exc:
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message=str(exc),
            status_code=status.HTTP_403_FORBIDDEN,
        )
    if not success:
        raise AppException(
            code=ErrorCode.NOT_FOUND,
            message=f"未找到受托管的后台进程 (PID: {pid})",
            status_code=status.HTTP_404_NOT_FOUND,
        )
    return {
        "success": success,
        "pid": pid,
        "message": f"进程 (PID: {pid}) 已成功终止并释放端口",
    }


@router.get(
    "/processes",
    summary="列出当前用户存活的所有后台守护进程",
)
async def list_background_processes_endpoint(
    session_id: Optional[str] = None,
    user: AuthenticatedUser = Depends(get_current_user),
):
    from services.workspace_tool_executor import WorkspaceToolExecutor

    processes = WorkspaceToolExecutor.list_background_processes(
        session_id=session_id, owner_user_id=user.id
    )
    return {
        "success": True,
        "processes": processes,
    }


class RevertFileItem(BaseModel):
    path: str
    original_content: Optional[str] = ""


class RevertFilesRequest(BaseModel):
    files: list[RevertFileItem]
    session_id: Optional[str] = None


@router.post(
    "/revert",
    summary="撤销代码变更并恢复原内容",
)
async def revert_files_endpoint(
    req: RevertFilesRequest,
    user: AuthenticatedUser = Depends(get_current_user),
    session_repo: SessionRepository = Depends(get_session_repository),
):
    import logging
    from core.workspace_guard import is_forbidden_workspace_path
    from services.workspace_tool_executor import WorkspaceToolExecutor
    from services.chat_service import chat_service

    logger = logging.getLogger("genesis.revert")

    if req.session_id:
        await _require_owned_session(session_repo, user.id, req.session_id)

    primary_root = await chat_service.resolve_workspace_root(
        user_id=user.id,
        session_id=req.session_id,
    )
    if primary_root.startswith("bridge://") or is_forbidden_workspace_path(primary_root):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="安全策略拦截：当前工作区不可执行本地撤销操作",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    reverted = []
    for item in req.files:
        path = item.path.strip()
        if not path:
            continue
        try:
            full_path = WorkspaceToolExecutor.resolve_safe_path(primary_root, path)
            if item.original_content is None or item.original_content == "":
                # 之前是新建文件，撤销时将其删除
                if full_path.exists():
                    full_path.unlink()
                    reverted.append(path)
            else:
                # 还原已有文件为修改前的内容
                full_path.parent.mkdir(parents=True, exist_ok=True)
                full_path.write_text(item.original_content, encoding="utf-8")
                reverted.append(path)
        except Exception as exc:
            logger.debug("尝试在工作区 %s 下撤销 %s 异常: %s", primary_root, path, exc)

    return {
        "success": True,
        "reverted": reverted,
    }
