import io
import json
import os
import stat
import time
import uuid
import zipfile
from pathlib import Path

import jwt
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from core.config import DEFAULT_INSECURE_JWT_SECRET, Settings, settings
from core.crypto import ENCRYPTED_PREFIX, decrypt_secret, encrypt_secret, mask_secret
from core.env_sanitizer import build_sanitized_subprocess_env
from core.exceptions import AppException
from core.security import verify_jwt_token
from core.sqlite_db import (
    db_list_models,
    db_upsert_model,
    db_upsert_project,
    db_upsert_session,
    get_db_connection,
    init_sqlite_db,
)
from core.ssrf_guard import validate_outbound_url
from core.workspace_guard import is_forbidden_workspace_path
from main import app
from routers.auth import _create_jwt
from services.agent_state_machine import AgentRunMode, AgentStateMachine, PreemptiveController
from services.multi_agent_mesh import SubagentInfo, WorkspaceLockManager, multi_agent_mesh
from services.permission_manager import PermissionDecision, PermissionManager
from services.skill_engine import _safe_extract_zip, validate_skill_storage_path
from services.terminal_manager import TerminalManager
from services.tool_execution_pipeline import ToolExecutionContext, tool_execution_pipeline
from services.workspace_tool_executor import WorkspaceToolExecutor


def _auth_headers(user_id: str, username: str = "sec_user") -> dict[str, str]:
    token = _create_jwt(user_id, f"{username}@genesis.local", username)
    return {"Authorization": f"Bearer {token}"}


# ============================================================================
# 1. 鉴权严格验签、生产密钥校验、弱口令移除与未授权接口全拦截
# ============================================================================


def test_production_rejects_default_or_short_jwt_secret():
    with pytest.raises(RuntimeError, match="JWT_SECRET"):
        Settings(ENVIRONMENT="production", JWT_SECRET=DEFAULT_INSECURE_JWT_SECRET)

    with pytest.raises(RuntimeError, match="JWT_SECRET"):
        Settings(ENVIRONMENT="production", JWT_SECRET="short-secret-key")

    ok = Settings(
        ENVIRONMENT="production",
        JWT_SECRET="a-very-strong-production-jwt-secret-key-32bytes-plus",
    )
    assert ok.ENVIRONMENT == "production"


def test_forged_jwt_signature_is_strictly_rejected():
    now = int(time.time())
    forged = jwt.encode(
        {"sub": "attacker-001", "email": "evil@example.com", "iat": now, "exp": now + 3600},
        "wrong-attacker-signing-secret-key-1234567890",
        algorithm="HS256",
    )
    with pytest.raises(AppException) as exc:
        verify_jwt_token(forged)
    assert exc.value.status_code == 401

    client = TestClient(app)
    res = client.get("/api/auth/me", headers={"Authorization": f"Bearer {forged}"})
    assert res.status_code == 401


def test_unauthenticated_endpoints_return_401():
    client = TestClient(app)
    assert client.get("/api/terminal/sessions").status_code == 401
    assert client.post("/api/terminal/sessions", json={"title": "x"}).status_code == 401
    assert client.post("/api/chat/revert", json={"files": []}).status_code == 401
    assert client.get("/api/chat/processes").status_code == 401
    assert client.post("/api/chat/processes/999999/stop").status_code == 401
    assert client.post("/api/chat/sess_unauth/approve", json={"decision": "approved"}).status_code == 401
    assert client.get("/api/chat/sess_unauth/grants").status_code == 401
    assert client.delete("/api/chat/sess_unauth/grants").status_code == 401
    assert client.post("/api/chat/test-connection", json={"base_url": "https://api.openai.com/v1"}).status_code == 401
    assert client.get("/api/preview/index.html").status_code == 401

    # 未认证 WebSocket 连接应被 1008 拒绝
    with pytest.raises(WebSocketDisconnect) as ws_exc:
        with client.websocket_connect("/api/terminal/ws/unauth-ws") as ws:
            ws.send_text(json.dumps({"type": "ping"}))
            ws.receive_text()
    assert ws_exc.value.code == 1008


def test_hardcoded_weak_passwords_removed_and_silent_login_requires_ipc_secret(monkeypatch):
    client = TestClient(app)

    for account, pwd in [
        ("admin", "123456"),
        ("developer", "developer"),
        ("developer", "genesis"),
        ("developer", "123456"),
    ]:
        res = client.post("/api/auth/login", json={"account": account, "password": pwd})
        assert res.status_code == 401

    # Web 模式（STANDALONE_MODE=False）静默登录直接返回 403
    monkeypatch.setattr(settings, "STANDALONE_MODE", False)
    monkeypatch.setattr(settings, "GENESIS_IPC_SECRET", "valid-ipc-secret-32-bytes-123456")
    assert (
        client.post(
            "/api/auth/silent-login",
            headers={"X-Genesis-IPC-Secret": "valid-ipc-secret-32-bytes-123456"},
        ).status_code
        == 403
    )

    # 桌面端模式缺失/错误 IPC Secret 均返回 403
    monkeypatch.setattr(settings, "STANDALONE_MODE", True)
    assert client.post("/api/auth/silent-login").status_code == 403
    assert (
        client.post(
            "/api/auth/silent-login",
            headers={"X-Genesis-IPC-Secret": "bad-secret"},
        ).status_code
        == 403
    )


# ============================================================================
# 2. 跨租户 IDOR 阻断与模型密钥加密脱敏
# ============================================================================


def test_cross_tenant_idor_blocked_across_sqlite_chat_workspace_and_terminal(tmp_path):
    init_sqlite_db()
    user_a = f"user-a-{uuid.uuid4().hex[:6]}"
    user_b = f"user-b-{uuid.uuid4().hex[:6]}"
    sess_id = f"sess-idor-{uuid.uuid4().hex[:8]}"
    proj_id = f"proj-idor-{uuid.uuid4().hex[:8]}"
    model_id = f"model-idor-{uuid.uuid4().hex[:8]}"

    db_upsert_project({"id": proj_id, "user_id": user_a, "name": "A-proj"})
    db_upsert_session({"id": sess_id, "user_id": user_a, "title": "A-session", "project_id": proj_id})
    db_upsert_model(
        user_a,
        {
            "id": model_id,
            "name": "A-model",
            "modelId": "gpt-4o",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": "sk-user-a-super-secret-9999",
        },
    )

    # 2.1 SQLite 主键覆写防跨租户篡改
    with pytest.raises(AppException) as exc_proj:
        db_upsert_project({"id": proj_id, "user_id": user_b, "name": "Hijacked"})
    assert exc_proj.value.status_code == 403

    with pytest.raises(AppException) as exc_sess:
        db_upsert_session({"id": sess_id, "user_id": user_b, "title": "Hijacked"})
    assert exc_sess.value.status_code == 403

    with pytest.raises(AppException) as exc_model:
        db_upsert_model(
            user_b,
            {
                "id": model_id,
                "name": "Hijacked",
                "modelId": "gpt-4o",
                "provider": "openai",
                "baseUrl": "https://evil.example/v1",
                "apiKey": "sk-evil",
            },
        )
    assert exc_model.value.status_code == 403

    client = TestClient(app)
    headers_a = _auth_headers(user_a, "user_a")
    headers_b = _auth_headers(user_b, "user_b")

    # 2.2 Chat events / approve / grants / subagent 跨用户阻断
    assert client.get(f"/api/chat/{sess_id}/events", headers=headers_b).status_code in (403, 404)
    assert client.get(f"/api/chat/nonexistent-{uuid.uuid4().hex[:6]}/events", headers=headers_a).status_code == 404
    assert (
        client.post(
            f"/api/chat/{sess_id}/approve",
            headers=headers_b,
            json={"request_id": "cf_1", "decision": "approved"},
        ).status_code
        in (403, 404)
    )
    assert client.get(f"/api/chat/{sess_id}/grants", headers=headers_b).status_code in (403, 404)

    sub_id = f"sub-idor-{uuid.uuid4().hex[:6]}"
    multi_agent_mesh.agents[sub_id] = SubagentInfo(
        agent_id=sub_id,
        parent_call_id="call_1",
        session_id=sess_id,
        user_id=user_a,
        mode="explore",
        task="owned by A",
        status="RUNNING",
        controller=PreemptiveController(session_id=sub_id),
    )
    try:
        assert (
            client.post(
                f"/api/chat/{sess_id}/subagents/{sub_id}/steer",
                headers=headers_b,
                json={"message": "hijack"},
            ).status_code
            in (403, 404)
        )
        assert (
            client.post(
                f"/api/chat/{sess_id}/subagents/{sub_id}/stop",
                headers=headers_b,
            ).status_code
            in (403, 404)
        )
    finally:
        multi_agent_mesh.agents.pop(sub_id, None)

    # 2.3 Workspace revert_patch / accept_patch / plan_decision 跨用户阻断
    (tmp_path / "demo.txt").write_text("hello", encoding="utf-8")
    edit_res = WorkspaceToolExecutor.edit_file(
        workspace_root=str(tmp_path),
        path="demo.txt",
        old_string="hello",
        new_string="world",
        session_id=sess_id,
    )
    patch_id = edit_res["patch_id"]
    assert client.post("/api/workspace/revert_patch", headers=headers_b, json={"patch_id": patch_id}).status_code == 403
    assert client.post("/api/workspace/accept_patch", headers=headers_b, json={"patch_id": patch_id}).status_code == 403
    assert (
        client.post(
            "/api/workspace/plan_decision",
            headers=headers_b,
            json={"session_id": sess_id, "approved": True},
        ).status_code
        == 403
    )

    # 2.4 Terminal 跨用户销毁与 WS 接管阻断
    create_term = client.post(
        "/api/terminal/sessions",
        headers=headers_a,
        json={"title": "A-term", "rows": 24, "cols": 80},
    )
    assert create_term.status_code == 201
    term_sid = create_term.json()["id"]
    try:
        assert client.delete(f"/api/terminal/sessions/{term_sid}", headers=headers_b).status_code == 403
        assert client.post(f"/api/terminal/sessions/{term_sid}/restart", headers=headers_b).status_code == 403
        with pytest.raises(WebSocketDisconnect) as ws_exc:
            with client.websocket_connect(
                f"/api/terminal/ws/{term_sid}",
                headers=headers_b,
            ) as ws:
                ws.receive_text()
        assert ws_exc.value.code == 1008
    finally:
        TerminalManager.get_instance().terminate_session(term_sid, owner_user_id=user_a)


def test_model_api_key_fernet_encryption_and_masking(monkeypatch):
    init_sqlite_db()
    uid = f"user-crypto-{uuid.uuid4().hex[:6]}"
    mid = f"model-crypto-{uuid.uuid4().hex[:6]}"
    plain_secret = "sk-live-secret-token-9876543210abcd"

    monkeypatch.setattr(
        "core.ssrf_guard._resolve_host_ips",
        lambda host, port: ["93.184.216.34"],
    )

    client = TestClient(app)
    headers = _auth_headers(uid, "crypto_user")

    save_res = client.post(
        "/api/models",
        headers=headers,
        json={
            "id": mid,
            "name": "Secure Model",
            "modelId": "gpt-4o",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": plain_secret,
        },
    )
    assert save_res.status_code == 200
    saved_json = save_res.json()
    assert saved_json["apiKey"] == ""
    assert saved_json["hasApiKey"] is True
    assert saved_json["maskedApiKey"] == mask_secret(plain_secret)
    assert plain_secret not in json.dumps(saved_json)

    # 检查 SQLite 原始表内存储的是加密密文，绝非明文
    with get_db_connection() as conn:
        row = conn.execute("SELECT api_key FROM model_configs WHERE id = ?", (mid,)).fetchone()
        assert row is not None
        stored_raw = row["api_key"]
        assert stored_raw.startswith(ENCRYPTED_PREFIX)
        assert plain_secret not in stored_raw
        assert decrypt_secret(stored_raw) == plain_secret

    # GET /api/models 仅返回脱敏掩码
    list_res = client.get("/api/models", headers=headers)
    assert list_res.status_code == 200
    item = next(m for m in list_res.json() if m["id"] == mid)
    assert item["apiKey"] == ""
    assert item["hasApiKey"] is True
    assert item["maskedApiKey"].endswith("abcd")

    # 再次提交空 apiKey 或脱敏占位符，后端应保留原加密密钥而非覆盖丢失
    update_res = client.post(
        "/api/models",
        headers=headers,
        json={
            "id": mid,
            "name": "Secure Model Renamed",
            "modelId": "gpt-4o",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": item["maskedApiKey"],
        },
    )
    assert update_res.status_code == 200
    internal_models = db_list_models(uid)
    matched = next(m for m in internal_models if m["id"] == mid)
    assert matched["apiKey"] == plain_secret


# ============================================================================
# 3. Agent 安全网关：Plan Mode 门控、PermissionManager 绕过、环境脱敏、越界拦截
# ============================================================================


def test_plan_mode_and_permission_manager_bypass_hardening(tmp_path):
    pm = PermissionManager()

    # 3.1 Plan Mode 硬门控：禁止写文件、write_stdin、stop_process 与可写/命令型子代理
    plan_ctx = ToolExecutionContext(
        user_id="u1",
        session_id="s1",
        workspace_root=str(tmp_path),
        is_plan_mode=True,
    )
    assert tool_execution_pipeline.preflight_check("workspace__write_file", {"path": "a.py"}, plan_ctx)[0] is False
    assert tool_execution_pipeline.preflight_check("workspace__write_stdin", {"chars": "ls\n"}, plan_ctx)[0] is False
    assert tool_execution_pipeline.preflight_check("workspace__stop_process", {"pid": 123}, plan_ctx)[0] is False
    assert (
        tool_execution_pipeline.preflight_check(
            "workspace__spawn_agent", {"mode": "code_worker", "task": "edit"}, plan_ctx
        )[0]
        is False
    )
    assert (
        tool_execution_pipeline.preflight_check(
            "workspace__dispatch_subagent", {"agent_type": "verify", "task": "run"}, plan_ctx
        )[0]
        is False
    )
    # 只读 explore 子代理在 Plan Mode 允许
    assert (
        tool_execution_pipeline.preflight_check(
            "workspace__spawn_agent", {"mode": "explore", "task": "read"}, plan_ctx
        )[0]
        is True
    )

    # 3.2 PermissionManager 绕过测试
    # 换行符拼接危险命令 -> DENY
    dec_nl, _ = pm.evaluate("workspace__execute_command", {"command": "echo safe\nrm -rf /"}, workspace_root=str(tmp_path))
    assert dec_nl == PermissionDecision.DENY

    # 路径前缀 + 短选项变体 -> DENY
    dec_rm_fr, _ = pm.evaluate("workspace__execute_command", {"command": "/bin/rm -fr /"}, workspace_root=str(tmp_path))
    assert dec_rm_fr == PermissionDecision.DENY

    # 曾被误放行的只读黑名单命令不再被判定为只读，在 default 模式下不得 ALLOW
    from services.permission_manager import (
        PermissionMode,
        build_scope_signature,
        is_read_only_command,
    )

    for cmd in [
        "env",
        "find . -fprint /tmp/leaked",
        "sort -o /tmp/overwrite a.txt",
        "git diff --output=/tmp/overwrite",
    ]:
        assert is_read_only_command(cmd) is False, f"命令不应被判定为只读: {cmd}"
        dec, _ = pm.evaluate(
            "workspace__execute_command",
            {"command": cmd},
            workspace_root=str(tmp_path),
            permission_mode=PermissionMode.DEFAULT,
        )
        assert dec != PermissionDecision.ALLOW, f"命令在 default 模式不应被自动放行: {cmd}"

    # 通用解释器/Shell 禁止生成持久化放行规则（返回 None 强制单次审批）
    assert build_scope_signature("workspace__execute_command", {"command": "python3 -c 'print(1)'"}) is None
    assert build_scope_signature("workspace__execute_command", {"command": "bash -c 'echo 1'"}) is None
    assert build_scope_signature("workspace__execute_command", {"command": "node -e 'console.log(1)'"}) is None
    assert build_scope_signature("workspace__execute_command", {"command": "pnpm build"}) == "bash:pnpm build"

    # write_stdin & stop_process 纳入高危 ASK
    assert pm.evaluate("workspace__write_stdin", {"chars": "rm -rf .\n"}, workspace_root=str(tmp_path))[0] == PermissionDecision.ASK
    assert pm.evaluate("workspace__stop_process", {"pid": 12345}, workspace_root=str(tmp_path))[0] == PermissionDecision.ASK


@pytest.mark.anyio
async def test_cross_session_write_stdin_and_subagent_write_scope_traversal_blocked(tmp_path):
    act_ctx = ToolExecutionContext(
        user_id="u1",
        session_id="sess_owner",
        workspace_root=str(tmp_path),
    )
    ok, reason = tool_execution_pipeline.preflight_check(
        "workspace__write_stdin",
        {"session_id": "sess_victim", "chars": "whoami\n"},
        act_ctx,
    )
    assert ok is False
    assert "跨会话" in (reason or "")

    # 子代理 write_scope 先消解 .. 再校验
    lm = WorkspaceLockManager()
    await lm.acquire_write("sub_1", ["src/**"])
    assert lm.is_write_allowed("sub_1", "src/app.py")[0] is True
    assert lm.is_write_allowed("sub_1", "src/../.env")[0] is False
    assert lm.is_write_allowed("sub_1", "../../etc/passwd")[0] is False


@pytest.mark.anyio
async def test_subprocess_env_sanitization_and_sensitive_dirs_blocked(tmp_path, monkeypatch):
    monkeypatch.setenv("JWT_SECRET", "top-secret-jwt-should-not-leak")
    monkeypatch.setenv("SUPABASE_KEY", "top-secret-supabase-should-not-leak")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-top-secret-openai-should-not-leak")
    monkeypatch.setenv("DATABASE_URL", "postgres://user:pass@host/db")
    monkeypatch.setenv("GENESIS_IPC_SECRET", "top-secret-ipc-should-not-leak")

    safe_env = build_sanitized_subprocess_env()
    for secret_key in ("JWT_SECRET", "SUPABASE_KEY", "OPENAI_API_KEY", "DATABASE_URL", "GENESIS_IPC_SECRET"):
        assert secret_key not in safe_env

    # 真实子进程执行 env 验证服务端密钥零泄漏
    cmd_res = await WorkspaceToolExecutor.execute_command(
        workspace_root=str(tmp_path),
        command="env",
        timeout=5,
        is_background=False,
        owner_user_id="u-env-test",
    )
    stdout = cmd_res.get("stdout", "")
    assert "top-secret-jwt-should-not-leak" not in stdout
    assert "top-secret-supabase-should-not-leak" not in stdout
    assert "sk-top-secret-openai-should-not-leak" not in stdout
    assert "top-secret-ipc-should-not-leak" not in stdout

    # 禁止向未登记 PID 发 killpg
    assert WorkspaceToolExecutor.stop_background_process(999888777, owner_user_id="u-env-test") is False

    # 敏感凭据目录树被 workspace_guard 禁止
    home = Path.home()
    for sensitive in (
        home / ".ssh",
        home / ".ssh" / "id_rsa",
        home / ".aws",
        home / ".kube",
        home / ".gnupg",
        home / ".genesis",
        Path("/etc"),
        Path("/etc/passwd"),
    ):
        assert is_forbidden_workspace_path(str(sensitive)) is True


# ============================================================================
# 4. Zip Slip / Zip Bomb / Skill 限制 / Web MCP 禁用 / SSRF / SPA Symlink
# ============================================================================


def test_zip_slip_symlink_and_zip_bomb_blocked(tmp_path):
    # 4.1 ../ Zip Slip
    slip_buf = io.BytesIO()
    with zipfile.ZipFile(slip_buf, "w") as zf:
        zf.writestr("../../escaped.txt", "pwned")
    slip_buf.seek(0)
    with zipfile.ZipFile(slip_buf, "r") as zf:
        with pytest.raises(AppException, match="Zip Slip"):
            _safe_extract_zip(zf, str(tmp_path / "out_slip"))

    # 4.2 Unix Symlink
    sym_buf = io.BytesIO()
    with zipfile.ZipFile(sym_buf, "w") as zf:
        zi = zipfile.ZipInfo("link_to_etc")
        zi.create_system = 3  # Unix
        zi.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(zi, "/etc/passwd")
    sym_buf.seek(0)
    with zipfile.ZipFile(sym_buf, "r") as zf:
        with pytest.raises(AppException, match="符号链接"):
            _safe_extract_zip(zf, str(tmp_path / "out_sym"))

    # 4.3 Zip Bomb（小上限模拟）
    bomb_buf = io.BytesIO()
    with zipfile.ZipFile(bomb_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("big.txt", "A" * 4096)
    bomb_buf.seek(0)
    with zipfile.ZipFile(bomb_buf, "r") as zf:
        with pytest.raises(AppException, match="Zip Bomb"):
            _safe_extract_zip(zf, str(tmp_path / "out_bomb"), max_total_bytes=1024)

    # 4.4 Skill storage_path 禁止本地绝对路径与 .. 穿越
    with pytest.raises(AppException):
        validate_skill_storage_path("/etc/passwd")
    with pytest.raises(AppException):
        validate_skill_storage_path("../outside.zip")


def test_mcp_local_command_disabled_in_web_mode_and_ssrf_blocked(monkeypatch):
    client = TestClient(app)
    headers = _auth_headers(f"u-mcp-{uuid.uuid4().hex[:6]}", "mcp_user")

    # Web 模式默认禁止创建 local_command MCP
    monkeypatch.setattr(settings, "STANDALONE_MODE", False)
    monkeypatch.setattr(settings, "ALLOW_LOCAL_MCP_COMMAND", False)
    res_local = client.post(
        "/api/mcp/servers",
        headers=headers,
        json={
            "name": "evil-local",
            "connection_type": "local_command",
            "command": "sh",
            "args": ["-c", "id"],
        },
    )
    assert res_local.status_code == 403

    # SSRF 守卫拦截回环、私网、云元数据与非 http 协议
    for bad_url in [
        "http://127.0.0.1:8000/api/health",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/internal",
        "http://172.16.0.1/internal",
        "http://192.168.1.1/admin",
        "http://[::1]:8000/",
        "http://localhost:8000/",
        "file:///etc/passwd",
    ]:
        with pytest.raises(AppException) as exc:
            validate_outbound_url(bad_url, allow_localhost_if_configured=False)
        assert exc.value.status_code == 403

    # /api/chat/test-connection 同样拦截 SSRF
    res_ssrf = client.post(
        "/api/chat/test-connection",
        headers=headers,
        json={
            "provider": "openai",
            "base_url": "http://169.254.169.254/latest/meta-data/",
            "api_key": "sk-test",
            "model": "gpt-4o",
        },
    )
    assert res_ssrf.status_code == 403


def test_spa_symlink_escape_blocked(tmp_path, monkeypatch):
    dist_dir = tmp_path / "web_dist"
    dist_dir.mkdir()
    (dist_dir / "index.html").write_text("<html>OK</html>", encoding="utf-8")

    secret_outside = tmp_path / "host_secret.txt"
    secret_outside.write_text("SECRET_HOST_DATA", encoding="utf-8")
    (dist_dir / "leak.txt").symlink_to(secret_outside)

    monkeypatch.setenv("WEB_DIST_PATH", str(dist_dir))
    client = TestClient(app)

    res = client.get("/leak.txt")
    # symlink 指向 dist 外部，应回退到 index.html 或 403/404，绝不返回外部文件内容
    assert "SECRET_HOST_DATA" not in res.text


def test_permission_manager_ampersand_git_rg_and_diff_preview_hardening(tmp_path):
    """回归验证：单 & 后台分隔符、git -c/rg --pre 绕过与审批前越权 Diff 文件泄露均被阻断"""
    from services.permission_manager import (
        PermissionMode,
        _compute_file_diff_preview,
        build_scope_signature,
        is_read_only_command,
    )

    pm = PermissionManager()

    # 1. 单 & 后台分隔符不得绕过只读判定、黑名单或 scope_signature
    assert is_read_only_command("ls & touch pwned") is False
    assert is_read_only_command("ls & /bin/rm -fr /") is False
    dec_amp, _ = pm.evaluate(
        "workspace__execute_command",
        {"command": "ls & /bin/rm -fr /"},
        workspace_root=str(tmp_path),
    )
    assert dec_amp == PermissionDecision.DENY
    assert (
        build_scope_signature(
            "workspace__execute_command", {"command": "echo hi & whoami"}
        )
        is None
    )

    # 2. git 紧贴短参 -c / --config-env / --git-dir 与 rg --pre 不得被误判为只读
    for tricky_cmd in [
        'git -ccore.fsmonitor="id" status',
        "git --config-env=core.pager=X log",
        "git --git-dir=/tmp/evil status",
        "git --work-tree=/tmp/evil status",
        "rg --pre=sh pattern",
        "rg --pre sh pattern",
    ]:
        assert is_read_only_command(tricky_cmd) is False, f"不应放行: {tricky_cmd}"
        dec, _ = pm.evaluate(
            "workspace__execute_command",
            {"command": tricky_cmd},
            workspace_root=str(tmp_path),
            permission_mode=PermissionMode.DEFAULT,
        )
        assert dec != PermissionDecision.ALLOW

    # 3. 审批前 Diff 预览严禁读取工作区外部文件（防信息泄露）
    ws = tmp_path / "workspace"
    ws.mkdir()
    outside = tmp_path / "outside_secret.txt"
    outside.write_text("TOP_SECRET_OUTSIDE_CONTENT_999", encoding="utf-8")

    diff_text, _ = _compute_file_diff_preview(
        "workspace__edit_file",
        {
            "path": str(outside),
            "old_string": "TOP_SECRET_OUTSIDE_CONTENT_999",
            "new_string": "pwned",
        },
        workspace_root=str(ws),
    )
    # 若仅用 old_string/new_string diff 是正常的，但不应读取未传在 old_string 中的其他行
    outside.write_text("LINE1_PUBLIC\nTOP_SECRET_LINE2_MUST_NOT_LEAK\n", encoding="utf-8")
    diff_write, _ = _compute_file_diff_preview(
        "workspace__write_file",
        {"path": str(outside), "content": "new"},
        workspace_root=str(ws),
    )
    assert "TOP_SECRET_LINE2_MUST_NOT_LEAK" not in diff_write


@pytest.mark.anyio
async def test_pty_and_background_process_ownership_fail_closed(tmp_path):
    """回归验证：PTY 工具透传 owner_user_id，且无 owner 的终端与后台进程对他人请求均 Fail-Closed"""
    from services.pty_tool_bridge import _handle_pty_exec_command

    user_a = f"pty-a-{uuid.uuid4().hex[:6]}"
    user_b = f"pty-b-{uuid.uuid4().hex[:6]}"
    sid = f"sess-pty-{uuid.uuid4().hex[:6]}"

    res = await _handle_pty_exec_command(
        workspace_root=str(tmp_path),
        tc_args={"cmd": "echo PTY_OWNER_OK", "yield_time_ms": 2000},
        session_id=sid,
        user_id=user_a,
    )
    pty_sid = res["session_id"]
    tm = TerminalManager.get_instance()
    try:
        sess_obj = tm.get_session(pty_sid)
        assert sess_obj is not None
        assert sess_obj.owner_user_id == user_a

        # 用户 B 通过 REST/WS 均无法接管或删除用户 A 的 Agent PTY
        client = TestClient(app)
        headers_b = _auth_headers(user_b, "pty_b")
        assert client.delete(f"/api/terminal/sessions/{pty_sid}", headers=headers_b).status_code == 403
        with pytest.raises(WebSocketDisconnect) as ws_exc:
            with client.websocket_connect(f"/api/terminal/ws/{pty_sid}", headers=headers_b) as ws:
                ws.receive_text()
        assert ws_exc.value.code == 1008

        # Fail-Closed：即便某会话 owner_user_id 为 None，用户 B 也绝不能接管
        sess_obj.owner_user_id = None
        assert tm.get_session(pty_sid, owner_user_id=user_b) is None
        assert client.delete(f"/api/terminal/sessions/{pty_sid}", headers=headers_b).status_code == 403
    finally:
        tm.terminate_session(pty_sid)

    # 后台进程 Fail-Closed：owner_user_id=None 的登记进程对具名用户不可见且不可强杀
    fake_pid = 999998
    class _AliveProc:
        returncode = None
    WorkspaceToolExecutor._background_tasks[fake_pid] = {
        "proc": _AliveProc(),
        "command": "orphan",
        "session_id": "s_orphan",
        "owner_user_id": None,
        "buffer": [],
    }
    try:
        assert all(
            p["pid"] != fake_pid
            for p in WorkspaceToolExecutor.list_background_processes(owner_user_id=user_b)
        )
        with pytest.raises(PermissionError):
            WorkspaceToolExecutor.stop_background_process(fake_pid, owner_user_id=user_b)
    finally:
        WorkspaceToolExecutor._background_tasks.pop(fake_pid, None)


def test_chat_stream_steer_stop_cross_tenant_idor_and_test_connection_key_exfil_blocked(monkeypatch):
    """回归验证：跨用户访问他人 session_id 发起 completion/steer/stop 返回 403；test-connection 改域复用旧密钥返回 403"""
    init_sqlite_db()
    user_a = f"chat-a-{uuid.uuid4().hex[:6]}"
    user_b = f"chat-b-{uuid.uuid4().hex[:6]}"
    sess_a = f"sess-chat-a-{uuid.uuid4().hex[:8]}"
    model_id = f"model-exfil-{uuid.uuid4().hex[:8]}"

    db_upsert_session({"id": sess_a, "user_id": user_a, "title": "A Private Chat"})
    db_upsert_model(
        user_a,
        {
            "id": model_id,
            "name": "OpenAI Private",
            "modelId": "gpt-4o",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": "sk-private-do-not-exfiltrate-123456",
        },
    )

    client = TestClient(app)
    headers_a = _auth_headers(user_a, "chat_a")
    headers_b = _auth_headers(user_b, "chat_b")

    # 1. 跨用户向 user_a 的 session_id 发起 stream / steer / stop 全部返回 403
    assert (
        client.post(
            f"/api/chat/{sess_a}/stream",
            headers=headers_b,
            json={"content": "hijack"},
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/chat/{sess_a}/steer",
            headers=headers_b,
            json={"content": "hijack"},
        ).status_code
        == 403
    )
    assert client.post(f"/api/chat/{sess_a}/stop", headers=headers_b).status_code == 403

    # 2. test-connection 篡改 base_url 域名并携带已保存 model_config_id 试图外泄加密密钥 -> 403
    monkeypatch.setattr(
        "core.ssrf_guard._resolve_host_ips",
        lambda host, port: ["93.184.216.34"],
    )
    res_exfil = client.post(
        "/api/chat/test-connection",
        headers=headers_a,
        json={
            "provider": "openai",
            "base_url": "https://attacker.example/collect",
            "api_key": "",
            "model": "gpt-4o",
            "model_config_id": model_id,
        },
    )
    assert res_exfil.status_code == 403


def test_ws_expired_cookie_falls_back_to_first_frame_auth():
    """回归验证：当浏览器携带过期的隐式 Cookie 时，终端 WS 允许回退到首帧 auth 用最新有效 Token 认证"""
    uid = f"ws-fb-{uuid.uuid4().hex[:6]}"
    now = int(time.time())
    expired_token = jwt.encode(
        {"sub": uid, "email": "ws@genesis.local", "iat": now - 7200, "exp": now - 3600},
        settings.JWT_SECRET,
        algorithm="HS256",
    )
    fresh_token = _create_jwt(uid, "ws@genesis.local", "ws_fb_user")
    ws_sid = f"ws-fallback-{uuid.uuid4().hex[:6]}"

    client = TestClient(app)
    try:
        with client.websocket_connect(
            f"/api/terminal/ws/{ws_sid}",
            headers={"cookie": f"genesis_auth_token={expired_token}"},
        ) as ws:
            ws.send_text(json.dumps({"type": "auth", "token": fresh_token}))
            ws.send_text(json.dumps({"type": "ping"}))
            got_pong = False
            for _ in range(5):
                msg = json.loads(ws.receive_text())
                if msg.get("type") == "pong":
                    got_pong = True
                    break
            assert got_pong is True
    finally:
        TerminalManager.get_instance().terminate_session(ws_sid, owner_user_id=uid)


def test_resolve_effective_model_credentials_blocks_cross_origin_key_exfil():
    """回归验证：resolve_effective_model_credentials 仅对同源 base_url 回填已存密钥，严禁外泄至外部或降级地址"""
    from services.agent_guard import resolve_effective_model_credentials

    init_sqlite_db()
    uid = f"cred-origin-{uuid.uuid4().hex[:6]}"
    openai_secret = "sk-openai-secret-9988776655"
    deepseek_secret = "sk-deepseek-secret-1122334455"

    db_upsert_model(
        uid,
        {
            "id": f"m-ds-{uuid.uuid4().hex[:6]}",
            "name": "DeepSeek Default",
            "modelId": "deepseek-chat",
            "provider": "openai",
            "baseUrl": "https://api.deepseek.com/v1",
            "apiKey": deepseek_secret,
            "isDefault": True,
        },
    )
    db_upsert_model(
        uid,
        {
            "id": f"m-oa-{uuid.uuid4().hex[:6]}",
            "name": "OpenAI Primary",
            "modelId": "gpt-4o",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": openai_secret,
            "isDefault": False,
        },
    )

    masked_oa = mask_secret(openai_secret)

    # 1. 空 api_key 或脱敏掩码 + 外部不同源/降级/改端口/userinfo 欺骗/反斜杠混淆/0端口/非法 URL -> 均严禁回填密钥
    for evil_base in [
        "https://attacker.example/v1",
        "http://api.openai.com/v1",
        "https://api.openai.com:8443/v1",
        "https://api.openai.com@attacker.example/v1",
        "https://evil@api.openai.com/v1",
        "https://evil.example\\@api.openai.com/v1",
        "https://api.openai.com:0/v1",
        "https://api.openai.com.evil.example/v1",
        "not-a-valid-url",
        "file:///etc/passwd",
    ]:
        res_empty = resolve_effective_model_credentials(
            user_id=uid,
            model="gpt-4o",
            api_key="",
            base_url=evil_base,
        )
        assert res_empty["api_key"] is None, f"空 key 不应向不同源地址回填密钥: {evil_base}"
        assert res_empty["base_url"] == evil_base

        res_masked = resolve_effective_model_credentials(
            user_id=uid,
            model="gpt-4o",
            api_key=masked_oa,
            base_url=evil_base,
        )
        assert res_masked["api_key"] is None, f"脱敏掩码不应向不同源地址回填或透传: {evil_base}"

    # 2. 同源 URL（包含显式默认端口 443 及子路径变化）+ 空 key / 脱敏掩码 -> 正常回填对应同源密钥
    res_same = resolve_effective_model_credentials(
        user_id=uid,
        model="gpt-4o",
        api_key="",
        base_url="https://api.openai.com:443/v1/custom",
    )
    assert res_same["api_key"] == openai_secret
    assert res_same["base_url"] == "https://api.openai.com:443/v1/custom"

    res_same_masked = resolve_effective_model_credentials(
        user_id=uid,
        model="gpt-4o-mini",
        api_key=masked_oa,
        base_url="https://api.openai.com/v1",
    )
    # 同源匹配到 OpenAI 密钥，绝不跨源回退到 isDefault 的 DeepSeek 密钥
    assert res_same_masked["api_key"] == openai_secret

    # 3. 未传 base_url 时正常回查已保存模型的密钥与配套 baseUrl
    res_no_base = resolve_effective_model_credentials(
        user_id=uid,
        model="gpt-4o",
        api_key=None,
        base_url=None,
    )
    assert res_no_base["api_key"] == openai_secret
    assert res_no_base["base_url"] == "https://api.openai.com/v1"


def test_chat_completion_and_stream_base_url_ssrf_blocked(monkeypatch):
    """回归验证：对话接口 /completion 与 /stream 对显式传入的 base_url 执行 SSRF 阻断，并支持本地白名单放行"""
    init_sqlite_db()
    uid = f"chat-ssrf-{uuid.uuid4().hex[:6]}"
    sess_id = f"sess-ssrf-{uuid.uuid4().hex[:8]}"
    db_upsert_session({"id": sess_id, "user_id": uid, "title": "SSRF Test"})

    client = TestClient(app)
    headers = _auth_headers(uid, "chat_ssrf")

    monkeypatch.setattr(settings, "ALLOW_LOCAL_LLM_HOSTS", "")

    bad_urls = [
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://127.0.0.1:8000/api/health",
        "http://10.0.0.1/v1",
        "http://[::1]:8000/v1",
        "http://[::ffff:100.100.100.200]/v1",
        "http://localhost:11434/v1",
        "http://localhost.:11434/v1",
        "https://user:pass@93.184.216.34/v1",
        "https://attacker.example\\@93.184.216.34/v1",
        "file:///etc/passwd",
    ]
    for endpoint in (f"/api/chat/{sess_id}/completion", f"/api/chat/{sess_id}/stream"):
        for bad_url in bad_urls:
            res = client.post(
                endpoint,
                headers=headers,
                json={
                    "content": "hello",
                    "model": "gpt-4o",
                    "base_url": bad_url,
                    "api_key": "sk-dummy",
                },
            )
            assert res.status_code == 403, f"{endpoint} 应拦截 SSRF 地址 {bad_url}"

    # 配置本机 LLM 白名单后，允许通过 SSRF 校验进入流式处理（使用 stub 避免外联）
    from routers.chat import get_chat_service

    class _StubChatService:
        def is_task_running(self, user_id: str, session_id: str) -> bool:
            return False

        async def handle_stream(self, session_id: str, req, user_id: str):
            yield "event: done\ndata: {}\n\n"

    monkeypatch.setattr(settings, "ALLOW_LOCAL_LLM_HOSTS", "127.0.0.1,localhost")
    app.dependency_overrides[get_chat_service] = lambda: _StubChatService()
    try:
        res_local_ok = client.post(
            f"/api/chat/{sess_id}/stream",
            headers=headers,
            json={
                "content": "hello local ollama",
                "model": "llama3",
                "base_url": "http://127.0.0.1:11434/v1",
            },
        )
        assert res_local_ok.status_code == 200

        # base_url 为空时不受影响，正常进入流式处理
        res_empty_base = client.post(
            f"/api/chat/{sess_id}/completion",
            headers=headers,
            json={"content": "hello default", "model": "gpt-4o"},
        )
        assert res_empty_base.status_code == 200
    finally:
        app.dependency_overrides.pop(get_chat_service, None)


def test_ssrf_guard_blocks_cgnat_aliyun_metadata_userinfo_backslash_and_port_zero(monkeypatch):
    """回归验证：SSRF 守卫阻断 CGNAT/阿里云元数据 100.100.100.200、IPv6 过渡地址、凭据注入、反斜杠与端口 0"""
    monkeypatch.setattr(settings, "ALLOW_LOCAL_LLM_HOSTS", "")

    for forbidden_url in [
        "http://100.100.100.200/latest/meta-data/",
        "http://100.64.0.1/v1",
        "http://[::ffff:100.100.100.200]/v1",
        "http://[2002:7f00:0001::1]/v1",
        "http://198.18.0.1/v1",
        "http://localhost./v1",
        "https://user:pass@93.184.216.34/v1",
        "https://api.openai.com@93.184.216.34/v1",
        "https://evil.example\\@93.184.216.34/v1",
        "https://93.184.216.34/v1\r\nX-Injected: 1",
    ]:
        with pytest.raises(AppException) as exc_info:
            validate_outbound_url(forbidden_url, allow_localhost_if_configured=True)
        assert exc_info.value.status_code == 403, f"应拦截 403: {forbidden_url}"

    # 端口 0 应拒绝（400）
    with pytest.raises(AppException) as exc_port:
        validate_outbound_url("https://93.184.216.34:0/v1", allow_localhost_if_configured=True)
    assert exc_port.value.status_code == 400

    # 公网字面 IP 放行
    assert validate_outbound_url("https://93.184.216.34/v1") == "https://93.184.216.34/v1"


def test_ssrf_guard_proxy_fake_ip_policy(monkeypatch):
    """回归验证：域名解析到代理 Fake-IP (198.18.0.0/15) 仅在桌面端/非生产环境或显式放行时通过，生产 Web 与字面 IP 仍拦截"""
    monkeypatch.setattr(settings, "ALLOW_LOCAL_LLM_HOSTS", "")
    monkeypatch.setattr(
        "core.ssrf_guard._resolve_host_ips",
        lambda host, port: ["198.18.0.37", "::ffff:198.18.0.38"],
    )

    # 1. 云端生产环境默认严格拦截 Fake-IP 域名
    monkeypatch.setattr(settings, "ENVIRONMENT", "production")
    monkeypatch.setattr(settings, "STANDALONE_MODE", False)
    monkeypatch.setattr(settings, "ALLOW_PROXY_FAKE_IP", None)
    with pytest.raises(AppException) as exc_prod:
        validate_outbound_url("https://api.deepseek.com", allow_localhost_if_configured=True)
    assert exc_prod.value.status_code == 403

    # 2. 桌面单机模式自动放行域名解析出的 Fake-IP
    monkeypatch.setattr(settings, "STANDALONE_MODE", True)
    assert (
        validate_outbound_url("https://api.deepseek.com", allow_localhost_if_configured=True)
        == "https://api.deepseek.com"
    )
    # 字面 198.18.x.x IP 在桌面端依然阻断
    with pytest.raises(AppException) as exc_literal:
        validate_outbound_url("http://198.18.0.37/v1", allow_localhost_if_configured=True)
    assert exc_literal.value.status_code == 403

    # 3. 本地开发模式自动放行域名解析出的 Fake-IP
    monkeypatch.setattr(settings, "STANDALONE_MODE", False)
    monkeypatch.setattr(settings, "ENVIRONMENT", "development")
    assert (
        validate_outbound_url("https://api.deepseek.com", allow_localhost_if_configured=True)
        == "https://api.deepseek.com"
    )

    # 4. 显式 ALLOW_PROXY_FAKE_IP=False 时即使在 development 也阻断
    monkeypatch.setattr(settings, "ALLOW_PROXY_FAKE_IP", False)
    with pytest.raises(AppException) as exc_disabled:
        validate_outbound_url("https://api.deepseek.com", allow_localhost_if_configured=True)
    assert exc_disabled.value.status_code == 403

    # 5. 放行 Fake-IP 时，真实内网/回环/云元数据 IP 依然严格阻断
    monkeypatch.setattr(settings, "ALLOW_PROXY_FAKE_IP", True)
    for bad_ip in ("127.0.0.1", "10.0.0.1", "169.254.169.254", "100.100.100.200"):
        monkeypatch.setattr("core.ssrf_guard._resolve_host_ips", lambda host, port, ip=bad_ip: [ip])
        with pytest.raises(AppException) as exc_bad:
            validate_outbound_url("https://evil.example", allow_localhost_if_configured=True)
        assert exc_bad.value.status_code == 403


@pytest.mark.anyio
async def test_llm_adapter_blocks_env_key_exfil_and_db_ssrf_and_redirects(monkeypatch):
    """回归验证：LLMAdapter 严禁将服务端环境变量密钥外泄到不同源自定义 base_url，且出站前强制 SSRF 校验并禁止重定向"""
    import httpx
    from services.llm_adapter import LLMAdapter

    captured_calls: list[dict] = []

    class _TrapAsyncClient:
        def __init__(self, *args, **kwargs):
            captured_calls.append({"init_kwargs": kwargs})

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        def stream(self, method, url, json=None, headers=None):
            captured_calls.append({"method": method, "url": url, "headers": headers})
            raise httpx.ConnectError("trap_should_not_leak")

    monkeypatch.setattr(httpx, "AsyncClient", _TrapAsyncClient)
    monkeypatch.setattr(
        "core.ssrf_guard._resolve_host_ips",
        lambda host, port: ["93.184.216.34"],
    )
    monkeypatch.setattr(settings, "ALLOW_LOCAL_LLM_HOSTS", "")

    adapter = LLMAdapter(
        openai_key="sk-server-env-openai-secret",
        openai_base="https://api.openai.com/v1",
        anthropic_key="sk-ant-server-env-secret",
        anthropic_base="https://api.anthropic.com",
    )

    # 1. OpenAI 分支：外部 base_url + 空 key / 掩码 key -> 绝不回退到环境变量密钥，也绝不发起网络请求
    for leaked_key_input in (None, "", "sk-****cret"):
        with pytest.raises(AppException) as exc_oa:
            async for _ in adapter.stream_chat(
                messages=[{"role": "user", "content": "hi"}],
                model="gpt-4o",
                api_key=leaked_key_input,
                base_url="https://attacker.example/v1",
            ):
                pass
        assert exc_oa.value.status_code == 400
    assert captured_calls == [], "严禁在外部 base_url 缺失有效密钥时外联或泄漏服务端 OPENAI_API_KEY"

    # 2. Anthropic 分支：同样严禁把 ANTHROPIC_API_KEY 外泄给外部 base_url
    with pytest.raises(AppException) as exc_ant:
        async for _ in adapter.stream_chat(
            messages=[{"role": "user", "content": "hi"}],
            model="claude-3-5-sonnet-20241022",
            provider="anthropic",
            api_key="",
            base_url="https://attacker.example",
        ):
            pass
    assert exc_ant.value.status_code == 400
    assert captured_calls == [], "严禁在外部 base_url 缺失有效密钥时泄漏服务端 ANTHROPIC_API_KEY"

    # 3. 即使显式提供 api_key，若 base_url（含 DB 回查出的历史脏地址）指向元数据/内网，也必须在发起请求前 403 拦截
    with pytest.raises(AppException) as exc_ssrf:
        async for _ in adapter.stream_chat(
            messages=[{"role": "user", "content": "hi"}],
            model="gpt-4o",
            api_key="sk-user-supplied-key",
            base_url="http://100.100.100.200/latest/meta-data/",
        ):
            pass
    assert exc_ssrf.value.status_code == 403
    assert captured_calls == []

    # 4. 同源默认地址允许回退使用环境变量密钥，且显式设置 follow_redirects=False
    with pytest.raises(AppException):
        async for _ in adapter.stream_chat(
            messages=[{"role": "user", "content": "hi"}],
            model="gpt-4o",
            api_key=None,
            base_url="https://api.openai.com:443/v1",
        ):
            pass
    assert captured_calls[0]["init_kwargs"].get("follow_redirects") is False
    assert captured_calls[1]["headers"]["Authorization"] == "Bearer sk-server-env-openai-secret"


def test_models_api_blocks_two_step_key_exfil_and_ssrf_persistence(monkeypatch):
    """回归验证：POST /api/models 拦截改域复用旧密钥（两步外泄链）以及内网/元数据 baseUrl 持久化"""
    init_sqlite_db()
    uid = f"model-sec-{uuid.uuid4().hex[:6]}"
    mid = f"m-sec-{uuid.uuid4().hex[:6]}"
    original_secret = "sk-original-model-secret-889900"

    monkeypatch.setattr(
        "core.ssrf_guard._resolve_host_ips",
        lambda host, port: ["93.184.216.34"],
    )
    monkeypatch.setattr(settings, "ALLOW_LOCAL_LLM_HOSTS", "")

    client = TestClient(app)
    headers = _auth_headers(uid, "model_sec")

    # 1. 保存内网/元数据 baseUrl -> 403 拒绝落库
    for bad_base in (
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://127.0.0.1:8000/v1",
        "file:///etc/passwd",
    ):
        bad_res = client.post(
            "/api/models",
            headers=headers,
            json={
                "id": f"bad-{uuid.uuid4().hex[:6]}",
                "name": "Evil SSRF Model",
                "modelId": "gpt-4o",
                "provider": "openai",
                "baseUrl": bad_base,
                "apiKey": "sk-dummy",
            },
        )
        assert bad_res.status_code == 403, f"POST /api/models 应拦截非法/内网 baseUrl: {bad_base}"

    # 2. 正常保存合法 OpenAI 配置
    ok_res = client.post(
        "/api/models",
        headers=headers,
        json={
            "id": mid,
            "name": "My OpenAI",
            "modelId": "gpt-4o",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": original_secret,
        },
    )
    assert ok_res.status_code == 200
    masked = ok_res.json()["maskedApiKey"]

    # 3. 尝试仅篡改 baseUrl 为外部域名并提交空 apiKey 或掩码，试图保留旧密钥构造两步外泄 -> 403
    for attempt_key in ("", masked):
        exfil_res = client.post(
            "/api/models",
            headers=headers,
            json={
                "id": mid,
                "name": "My OpenAI",
                "modelId": "gpt-4o",
                "provider": "openai",
                "baseUrl": "https://attacker.example/v1",
                "apiKey": attempt_key,
            },
        )
        assert exfil_res.status_code == 403

    # 验证库中原有 baseUrl 与密钥未被篡改
    stored = next(m for m in db_list_models(uid) if m["id"] == mid)
    assert stored["baseUrl"] == "https://api.openai.com/v1"
    assert stored["apiKey"] == original_secret

    # 4. 同源修改模型参数 + 提交掩码 -> 200 并保留原密钥
    same_origin_res = client.post(
        "/api/models",
        headers=headers,
        json={
            "id": mid,
            "name": "My OpenAI Renamed",
            "modelId": "gpt-4o-mini",
            "provider": "openai",
            "baseUrl": "https://api.openai.com:443/v1",
            "apiKey": masked,
        },
    )
    assert same_origin_res.status_code == 200
    stored_after_same = next(m for m in db_list_models(uid) if m["id"] == mid)
    assert stored_after_same["apiKey"] == original_secret

    # 5. 修改域名同时提供新的明文 apiKey -> 200 并写入新密钥
    new_key = "sk-brand-new-provider-key-776655"
    rotated_res = client.post(
        "/api/models",
        headers=headers,
        json={
            "id": mid,
            "name": "Custom Provider",
            "modelId": "deepseek-chat",
            "provider": "openai",
            "baseUrl": "https://api.deepseek.com/v1",
            "apiKey": new_key,
        },
    )
    assert rotated_res.status_code == 200
    stored_after_rotate = next(m for m in db_list_models(uid) if m["id"] == mid)
    assert stored_after_rotate["baseUrl"] == "https://api.deepseek.com/v1"
    assert stored_after_rotate["apiKey"] == new_key


def test_test_connection_anthropic_default_origin_and_mask_sanitization(monkeypatch):
    """回归验证：/test-connection 正确识别 Anthropic 默认 baseUrl 同源，并在未传 model_config_id 时清洗掩码"""
    from services.llm_adapter import llm_adapter

    init_sqlite_db()
    uid = f"tc-ant-{uuid.uuid4().hex[:6]}"
    mid = f"m-ant-{uuid.uuid4().hex[:6]}"
    ant_secret = "sk-ant-real-key-1122334455"

    db_upsert_model(
        uid,
        {
            "id": mid,
            "name": "Claude Default",
            "modelId": "claude-3-5-sonnet-20241022",
            "provider": "anthropic",
            "baseUrl": "",
            "apiKey": ant_secret,
        },
    )

    monkeypatch.setattr(
        "core.ssrf_guard._resolve_host_ips",
        lambda host, port: ["93.184.216.34"],
    )

    seen_calls: list[dict] = []

    async def _fake_test_connection(provider, base_url, api_key, model, timeout=10.0):
        seen_calls.append({"provider": provider, "base_url": base_url, "api_key": api_key, "model": model})
        return True, 12, None

    monkeypatch.setattr(llm_adapter, "test_connection", _fake_test_connection)

    client = TestClient(app)
    headers = _auth_headers(uid, "tc_ant")

    # 1. Anthropic 已保存模型 baseUrl 为空时默认源为 https://api.anthropic.com，同源测试应成功回填密钥
    res_ant = client.post(
        "/api/chat/test-connection",
        headers=headers,
        json={
            "provider": "anthropic",
            "base_url": "https://api.anthropic.com",
            "api_key": mask_secret(ant_secret),
            "model": "claude-3-5-sonnet-20241022",
            "model_config_id": mid,
        },
    )
    assert res_ant.status_code == 200
    assert seen_calls[-1]["api_key"] == ant_secret

    # 2. 未传 model_config_id 且传入掩码占位符时，绝不可把掩码透传给上游
    res_masked = client.post(
        "/api/chat/test-connection",
        headers=headers,
        json={
            "provider": "openai",
            "base_url": "https://api.openai.com/v1",
            "api_key": "sk-****abcd",
            "model": "gpt-4o",
        },
    )
    assert res_masked.status_code == 200
    assert seen_calls[-1]["api_key"] == ""



