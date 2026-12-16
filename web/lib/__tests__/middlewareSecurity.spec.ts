// @vitest-environment node
import { describe, it, expect, afterEach } from "vitest";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";

describe("Edge Middleware JWT 严格验签回归测试", () => {
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalSupabaseSecret = process.env.SUPABASE_JWT_SECRET;

  afterEach(() => {
    if (originalJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalJwtSecret;
    }
    if (originalSupabaseSecret === undefined) {
      delete process.env.SUPABASE_JWT_SECRET;
    } else {
      process.env.SUPABASE_JWT_SECRET = originalSupabaseSecret;
    }
  });

  it("未配置密钥时绝不使用默认弱密钥或降级放行", async () => {
    delete process.env.JWT_SECRET;
    delete process.env.SUPABASE_JWT_SECRET;

    const legacyDefaultToken = await new SignJWT({ sub: "attacker" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("2h")
      .sign(new TextEncoder().encode("genesis-standalone-secret-key-at-least-32chars"));

    const req = new NextRequest("http://localhost:3000/chat/session-1", {
      headers: { cookie: `genesis_auth_token=${legacyDefaultToken}` },
    });
    const res = await middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
  });

  it("伪造签名 JWT 一律拒绝并重定向登录，合法签名 JWT 放行", async () => {
    const validSecret = "middleware-strong-secret-key-at-least-32-bytes";
    process.env.JWT_SECRET = validSecret;
    delete process.env.SUPABASE_JWT_SECRET;

    const forgedToken = await new SignJWT({ sub: "attacker" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("2h")
      .sign(new TextEncoder().encode("wrong-secret-key-at-least-32-bytes-000"));

    const badReq = new NextRequest("http://localhost:3000/chat/session-1", {
      headers: { cookie: `genesis_auth_token=${forgedToken}` },
    });
    const badRes = await middleware(badReq);
    expect(badRes.status).toBe(307);
    expect(badRes.headers.get("location")).toContain("/login");

    const validToken = await new SignJWT({ sub: "user-legit" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("2h")
      .sign(new TextEncoder().encode(validSecret));

    const goodReq = new NextRequest("http://localhost:3000/chat/session-1", {
      headers: { cookie: `genesis_auth_token=${validToken}` },
    });
    const goodRes = await middleware(goodReq);
    expect(goodRes.status).toBe(200);

    // 验证前端 encodeURIComponent 编码写入的 Cookie 也能正常解码验签
    const encodedReq = new NextRequest("http://localhost:3000/chat/session-1", {
      headers: { cookie: `genesis_auth_token=${encodeURIComponent(validToken)}` },
    });
    const encodedRes = await middleware(encodedReq);
    expect(encodedRes.status).toBe(200);
  });
});
