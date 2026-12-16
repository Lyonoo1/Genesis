import pytest
from fastapi.testclient import TestClient
from main import app

client = TestClient(app)


def test_standalone_auth_flow(monkeypatch):
    import uuid
    from core.config import settings

    monkeypatch.setattr(settings, "STANDALONE_MODE", True)

    # 0. 硬编码弱口令后门已被移除，未注册账号登录返回 401
    weak_res = client.post(
        "/api/auth/login",
        json={"account": "admin", "password": "123456"},
    )
    assert weak_res.status_code == 401

    # 1. 注册合法用户并登录
    acct = f"standalone_{uuid.uuid4().hex[:8]}"
    pwd = "StrongPassword123!"
    reg_res = client.post(
        "/api/auth/register",
        json={"account": acct, "password": pwd},
    )
    assert reg_res.status_code == 200
    reg_user_id = reg_res.json()["user"]["id"]

    res = client.post(
        "/api/auth/login",
        json={"account": acct, "password": pwd},
    )
    assert res.status_code == 200
    data = res.json()
    assert "access_token" in data
    token = data["access_token"]
    assert data["user"]["id"] == reg_user_id

    # 2. 验证受保护的 /api/auth/me 端点
    me_res = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert me_res.status_code == 200
    me_data = me_res.json()
    assert me_data["id"] == reg_user_id
    assert me_data["standalone"] is True

    # 3. 错误密码拦截
    err_res = client.post(
        "/api/auth/login",
        json={"account": acct, "password": "wrongpassword123"},
    )
    assert err_res.status_code == 401
