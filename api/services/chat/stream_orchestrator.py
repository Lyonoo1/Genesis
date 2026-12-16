"""会话流式生命周期编排器 (StreamOrchestrator)。

负责：
- `RUNNING_TASKS`、`run_token`、`steering_queue`、`PreemptiveController`、`AgentStateMachine` 生命周期管理
- 模型凭据解析、User 消息入库、`session_info` 广播与异步标题任务启动
- 工作区解析、工具装配、上下文编译与遥测发射
- 委派 `TurnExecutor.run_react_loop` 执行 ReAct 循环
- 收尾（兜底剩余插话、广播标题、持久化 metrics、DONE 事件）、异常处理与 run_token 精确清理
"""

import asyncio
import json
import logging
import time
import uuid
from typing import Any, AsyncGenerator, Optional

from core.exceptions import AppException
from models.schemas.chat import ChatRequest, SSEEventName
from models.schemas.message import MessageCreate, MessageRole, MessageStatus
from models.schemas.session import SessionUpdate
from models.schemas.stream_envelope import EnvelopeEmitter, StreamChannel
from services.agent_guard import resolve_effective_model_credentials
from services.agent_state_machine import (
    AgentLifecycleState,
    AgentRunMode,
    AgentStateMachine,
    PreemptiveController,
    tool_registry,
)
from services.chat.turn_executor import (
    TurnExecutionContext,
    TurnExecutor,
    turn_executor,
)
from services.context_manager import ContextManager
from services.permission_manager import PermissionMode, permission_manager

logger = logging.getLogger("genesis.chat.stream_orchestrator")


class StreamOrchestrator:
    """编排单次对话流式请求的完整生命周期（启动 -> 编译 -> ReAct -> 清理）"""

    def __init__(self, executor: Optional[TurnExecutor] = None) -> None:
        self.executor = executor or turn_executor

    async def handle_stream(
        self,
        service: Any,
        session_id: Any,
        req: ChatRequest,
        user_id: str,
        max_steps: int = 80,
    ) -> AsyncGenerator[str, None]:
        """核心流式编排生成器，100% 保持原 ChatService.handle_stream 对外行为与状态钩子兼容。"""
        current_task = asyncio.current_task()
        if current_task:
            service.register_task(user_id, session_id, current_task)

        task_key = service._task_key(user_id, session_id)
        run_token = uuid.uuid4().hex
        service._run_tokens[task_key] = run_token
        steering_queue: asyncio.Queue[str] = asyncio.Queue()
        service._steering_queues[task_key] = steering_queue

        resolved_model_cfg = resolve_effective_model_credentials(
            user_id=str(user_id),
            model=req.model,
            api_key=req.api_key,
            base_url=req.base_url,
            provider=req.provider,
            context_window=req.context_window,
        )
        effective_model: str = resolved_model_cfg["model"]
        effective_api_key: Optional[str] = resolved_model_cfg["api_key"]
        effective_base_url: Optional[str] = resolved_model_cfg["base_url"]
        effective_provider: Optional[str] = resolved_model_cfg["provider"]
        effective_context_window: int = resolved_model_cfg["context_window"]

        emitter = EnvelopeEmitter()
        bg_sse_queue: asyncio.Queue[str] = asyncio.Queue()
        bg_emitter = emitter.fork_queued(bg_sse_queue)

        def _drain_bg_sse() -> list[str]:
            frames: list[str] = []
            while not bg_sse_queue.empty():
                try:
                    frames.append(bg_sse_queue.get_nowait())
                except asyncio.QueueEmpty:
                    break
            return frames

        run_mode = (
            AgentRunMode.ACT
            if getattr(req, "approved_plan_id", None)
            else AgentRunMode(getattr(req, "mode", None) or "act")
        )
        controller = PreemptiveController(
            session_id=str(session_id),
            steering_queue=steering_queue,
        )
        state_machine = AgentStateMachine(
            session_id=str(session_id),
            mode=run_mode,
            initial_state=AgentLifecycleState.IDLE,
            registry=tool_registry,
            controller=controller,
            emitter=bg_emitter,
        )
        service._preemptive_controllers[task_key] = controller
        service._state_machines[task_key] = state_machine

        # 1. 持久化当前用户消息
        user_msg = await service.message_repo.create(
            user_id=user_id,
            msg_in=MessageCreate(
                session_id=session_id,
                parent_id=req.parent_id,
                role=MessageRole.USER,
                content=req.content,
                status=MessageStatus.SUCCESS,
            ),
        )
        last_message_id = user_msg["id"]
        run_t0 = time.time()

        yield emitter.emit_sse(
            "session_info",
            {
                "session_id": str(session_id),
                "model": effective_model,
                "mode": run_mode.value,
                "swarm_mode": bool(getattr(req, "swarm_mode", False)),
                "context_window": effective_context_window,
            },
            channel=StreamChannel.CHAT,
        )

        # 1.1 异步标题提炼机制
        title_task: Optional[asyncio.Task] = None
        try:
            sess = await service.session_repo.get_by_id(user_id, session_id)
            if sess and (not sess.get("title") or sess.get("title") == "新对话"):
                async def _title_worker():
                    try:
                        await asyncio.sleep(0.01)
                        generated = await service.generate_session_title(
                            content=req.content,
                            model=effective_model,
                            api_key=effective_api_key,
                            base_url=effective_base_url,
                            provider=effective_provider,
                        )
                        if generated:
                            curr = await service.session_repo.get_by_id(
                                user_id, session_id
                            )
                            if curr and (
                                not curr.get("title") or curr.get("title") == "新对话"
                            ):
                                await service.session_repo.update(
                                    user_id, session_id, SessionUpdate(title=generated)
                                )
                                logger.info(
                                    "会话 [%s] 标题已智能更新为: %s",
                                    session_id,
                                    generated,
                                )
                                return generated
                    except Exception as err:
                        logger.warning("异步提炼标题失败: %s", err)
                    return None

                title_task = asyncio.create_task(_title_worker())
        except Exception as e:
            logger.warning("检查会话标题状态异常: %s", e)

        permission_mode = PermissionMode.normalize(getattr(req, "permission_mode", None))
        allow_ask_user = bool(getattr(req, "allow_ask_user", True))
        permission_manager.advance_user_turn(str(session_id))

        ctx: Optional[TurnExecutionContext] = None
        try:
            # 2. 状态跃迁：编译上下文与动态工具装配
            if run_mode == AgentRunMode.PLAN:
                tr = state_machine.transition_to(
                    AgentLifecycleState.PLANNING,
                    reason="enter_plan_mode",
                    step=0,
                )
                yield emitter.emit_sse(
                    SSEEventName.STATE_TRANSITION.value,
                    tr,
                    channel=StreamChannel.PLAN_STATE,
                )
            else:
                state_machine.transition_to(
                    AgentLifecycleState.COMPILING_CONTEXT,
                    reason="build_initial_context",
                    step=0,
                )

            workspace_root = await service.resolve_workspace_root(
                user_id=user_id,
                session_id=session_id,
                explicit_path=req.workspace_path,
            )
            try:
                available_tools, tools_lookup = await service.collect_tools(
                    user_id, allow_ask_user=allow_ask_user
                )
            except TypeError:
                available_tools, tools_lookup = await service.collect_tools(user_id)
                if not allow_ask_user:
                    available_tools = [
                        t
                        for t in available_tools
                        if (t.get("function") or {}).get("name") != "agent__ask_user"
                    ]
                    tools_lookup.pop("agent__ask_user", None)

            compiled_telemetry = None
            compiled_telemetry_sse: Optional[str] = None
            attached_contexts = getattr(req, "attached_contexts", None)
            use_explicit_telemetry = (
                isinstance(service.context_manager, ContextManager)
                and "build_context" not in service.context_manager.__dict__
            )
            if use_explicit_telemetry:
                try:
                    (
                        messages,
                        compiled_telemetry,
                        compiled_telemetry_sse,
                    ) = await service.context_manager.build_context_with_telemetry(
                        user_id=user_id,
                        session_id=session_id,
                        new_prompt=req.content,
                        parent_id=req.parent_id,
                        model=effective_model,
                        has_tools=bool(available_tools),
                        tools=available_tools or None,
                        context_window=effective_context_window,
                        workspace_root=workspace_root,
                        mode=run_mode,
                        emitter=emitter,
                        api_key=effective_api_key,
                        base_url=effective_base_url,
                        provider=effective_provider,
                        attached_contexts=attached_contexts,
                    )
                except TypeError:
                    (
                        messages,
                        compiled_telemetry,
                        compiled_telemetry_sse,
                    ) = await service.context_manager.build_context_with_telemetry(
                        user_id=user_id,
                        session_id=session_id,
                        new_prompt=req.content,
                        parent_id=req.parent_id,
                        model=effective_model,
                        has_tools=bool(available_tools),
                        tools=available_tools or None,
                        context_window=effective_context_window,
                        workspace_root=workspace_root,
                        mode=run_mode,
                        emitter=emitter,
                        api_key=effective_api_key,
                        base_url=effective_base_url,
                        provider=effective_provider,
                    )
            else:
                try:
                    messages = await service.context_manager.build_context(
                        user_id=user_id,
                        session_id=session_id,
                        new_prompt=req.content,
                        parent_id=req.parent_id,
                        model=effective_model,
                        has_tools=bool(available_tools),
                        context_window=effective_context_window,
                        workspace_root=workspace_root,
                        mode=run_mode,
                        emitter=emitter,
                        api_key=effective_api_key,
                        base_url=effective_base_url,
                        provider=effective_provider,
                        attached_contexts=attached_contexts,
                    )
                except TypeError:
                    messages = await service.context_manager.build_context(
                        user_id=user_id,
                        session_id=session_id,
                        new_prompt=req.content,
                        parent_id=req.parent_id,
                        model=effective_model,
                        has_tools=bool(available_tools),
                        context_window=effective_context_window,
                        workspace_root=workspace_root,
                        mode=run_mode,
                        emitter=emitter,
                        api_key=effective_api_key,
                        base_url=effective_base_url,
                        provider=effective_provider,
                    )
                compiled_telemetry_sse = getattr(
                    service.context_manager.compiler, "last_telemetry_sse", None
                )
                compiled_telemetry = getattr(
                    service.context_manager.compiler, "last_telemetry", None
                )
                if compiled_telemetry_sse:
                    service.context_manager.compiler.last_telemetry_sse = None

            messages, _, _ = (
                service.context_manager.compiler.attach_working_memory_to_messages(
                    messages=messages,
                    session_id=session_id,
                    new_prompt=req.content,
                    mode=run_mode,
                    workspace_root=workspace_root,
                )
            )

            if compiled_telemetry_sse:
                yield compiled_telemetry_sse
            elif compiled_telemetry is not None:
                yield emitter.emit_sse(
                    SSEEventName.CONTEXT_TELEMETRY.value,
                    compiled_telemetry.to_dict(),
                    channel=StreamChannel.CONTEXT_TELEMETRY,
                )

            ctx = TurnExecutionContext(
                service=service,
                session_id=session_id,
                req=req,
                user_id=user_id,
                workspace_root=workspace_root,
                effective_model=effective_model,
                effective_api_key=effective_api_key,
                effective_base_url=effective_base_url,
                effective_provider=effective_provider,
                effective_context_window=effective_context_window,
                emitter=emitter,
                bg_sse_queue=bg_sse_queue,
                bg_emitter=bg_emitter,
                drain_bg_sse=_drain_bg_sse,
                controller=controller,
                state_machine=state_machine,
                available_tools=available_tools,
                tools_lookup=tools_lookup,
                messages=messages,
                permission_mode=permission_mode,
                allow_ask_user=allow_ask_user,
                max_steps=max_steps,
                last_message_id=last_message_id,
                swarm_mode=bool(getattr(req, "swarm_mode", False)),
                title_task=title_task,
            )

            # 3. 执行 ReAct 主循环
            async for sse in self.executor.run_react_loop(ctx):
                yield sse

            title_task = ctx.title_task
            last_message_id = ctx.last_message_id
            step = ctx.step
            total_input_tokens = ctx.total_input_tokens
            total_output_tokens = ctx.total_output_tokens

            # 若有未被执行的剩余插话指令，兜底持久化入库避免消息丢失
            leftover_steers = controller.drain_steering_messages()
            if leftover_steers:
                combined_leftover = "\n\n".join(leftover_steers)
                await service.message_repo.create(
                    user_id=user_id,
                    msg_in=MessageCreate(
                        session_id=session_id,
                        parent_id=last_message_id,
                        role=MessageRole.USER,
                        content=combined_leftover,
                        status=MessageStatus.SUCCESS,
                    ),
                )

            # 最终收尾如果还有未推送的 title_task
            if title_task:
                try:
                    if title_task.done():
                        gen_title = title_task.result()
                    else:
                        gen_title = await asyncio.wait_for(
                            asyncio.shield(title_task), timeout=0.8
                        )
                    if gen_title:
                        yield emitter.emit_sse(
                            SSEEventName.SESSION_TITLE_UPDATED.value,
                            {"session_id": str(session_id), "title": gen_title},
                        )
                except Exception:
                    pass
                title_task = None
                ctx.title_task = None

            # 4. 广播全流程完成事件并持久化本轮 metrics
            if state_machine.state != AgentLifecycleState.AWAITING_PLAN_APPROVAL:
                if state_machine.can_transition_to(AgentLifecycleState.COMPLETED):
                    state_machine.transition_to(
                        AgentLifecycleState.COMPLETED,
                        reason="turn_completed",
                        step=step if step <= max_steps else max_steps,
                    )

            wall_clock_ms = int((time.time() - run_t0) * 1000)
            metrics_dict = {
                "latency_ms": wall_clock_ms,
                "tokens": (total_input_tokens + total_output_tokens)
                if (total_input_tokens + total_output_tokens) > 0
                else None,
                "input_tokens": total_input_tokens if total_input_tokens > 0 else None,
                "output_tokens": total_output_tokens
                if total_output_tokens > 0
                else None,
            }
            if last_message_id:
                try:
                    await service.message_repo.update_metrics(
                        last_message_id, metrics_dict
                    )
                except Exception as _e:
                    logger.warning("更新消息 metrics 失败: %s", _e)

            # 先原子关闭后台队列发射器，确保此后产生的子代理帧直接走 session_event_bus，
            # 再彻底排空 bg_sse_queue 后发射 DONE（彻底消除 DONE 前后丢帧竞态窗口）
            bg_emitter.close()
            for bg_frame in _drain_bg_sse():
                yield bg_frame

            yield emitter.emit_sse(
                SSEEventName.DONE.value,
                {
                    "session_id": str(session_id),
                    "last_message_id": str(last_message_id),
                    "total_steps": step if step <= max_steps else max_steps,
                    "duration_ms": wall_clock_ms,
                    "state": state_machine.state.value,
                    "mode": state_machine.mode.value,
                    "tokens": {
                        "input": total_input_tokens,
                        "output": total_output_tokens,
                    },
                },
            )
            emitter.close()

        except asyncio.CancelledError:
            bg_emitter.close()
            logger.info("会话 [%s] 生成任务被客户端主动中止", session_id)
            raise
        except AppException as exc:
            bg_emitter.close()
            for bg_frame in _drain_bg_sse():
                yield bg_frame
            logger.error("会话 [%s] 业务异常: %s", session_id, exc.message)
            yield emitter.emit_sse(
                SSEEventName.ERROR.value,
                {"code": exc.code.value, "message": exc.message},
            )
        except Exception as exc:
            bg_emitter.close()
            for bg_frame in _drain_bg_sse():
                yield bg_frame
            logger.exception("会话 [%s] 发生未知异常: %s", session_id, exc)
            yield emitter.emit_sse(
                SSEEventName.ERROR.value,
                {"code": "INTERNAL_ERROR", "message": str(exc)},
            )
        finally:
            bg_emitter.close()
            emitter.close()
            # 异常/取消退出时若 bg_sse_queue 仍有滞留帧，全部转发至 session_event_bus 防止丢帧
            undelivered_frames = _drain_bg_sse()
            if undelivered_frames:
                from services.session_event_bus import session_event_bus

                for raw_frame in undelivered_frames:
                    ev_name = ""
                    data_str = ""
                    for line in raw_frame.splitlines():
                        if line.startswith("event:"):
                            ev_name = line[6:].strip()
                        elif line.startswith("data:"):
                            data_str = line[5:].strip()
                    if ev_name and data_str:
                        try:
                            parsed = json.loads(data_str)
                            if isinstance(parsed, dict):
                                session_event_bus.publish(str(session_id), ev_name, parsed)
                        except Exception:
                            pass
            active_title_task = ctx.title_task if ctx is not None else title_task
            if active_title_task is not None and not active_title_task.done():
                active_title_task.cancel()
            AgentStateMachine.unregister_active(str(session_id), state_machine)
            # 仅当当前 run_token 仍为该会话最新活跃流时才清理控制句柄与审批状态
            if service._run_tokens.get(task_key) == run_token:
                service._run_tokens.pop(task_key, None)
                service._steering_queues.pop(task_key, None)
                service._preemptive_controllers.pop(task_key, None)
                service._state_machines.pop(task_key, None)
                service.unregister_task(user_id, session_id, expected_task=current_task)
                from services.multi_agent_mesh import multi_agent_mesh

                has_bg_subagents = multi_agent_mesh.has_active_session_agents(
                    str(session_id)
                )
                permission_manager.cancel_session_approvals(
                    str(session_id), include_subagents=not has_bg_subagents
                )
            final_in = ctx.total_input_tokens if ctx is not None else 0
            final_out = ctx.total_output_tokens if ctx is not None else 0
            if final_in > 0 or final_out > 0:
                try:
                    from services.usage_service import usage_service

                    await usage_service.log_turn_usage(
                        user_id=user_id,
                        session_id=session_id,
                        model=req.model,
                        input_tokens=final_in,
                        output_tokens=final_out,
                    )
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    logger.warning("审计写入用量失败: %s", exc)


stream_orchestrator = StreamOrchestrator()
