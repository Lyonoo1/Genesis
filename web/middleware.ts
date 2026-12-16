import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { jwtVerify } from "jose";

let hasLoggedMissingJwtSecret = false;

/**
 * 校验 JWT 签名 + 过期时间（Edge Runtime 兼容）
 * 严格使用环境变量中配置的密钥进行 HMAC-SHA256 签名验证，彻底禁止无验签降级或硬编码默认密钥。
 */
async function verifyJwt(token: string): Promise<boolean> {
  const secrets = [
    process.env.JWT_SECRET,
    process.env.SUPABASE_JWT_SECRET,
  ]
    .map((s) => (s || "").trim())
    .filter((s) => s.length >= 16 && !s.includes("placeholder"));

  if (secrets.length === 0) {
    if (!hasLoggedMissingJwtSecret) {
      hasLoggedMissingJwtSecret = true;
      console.error(
        "[Genesis Middleware] 缺失有效的 JWT_SECRET 或 SUPABASE_JWT_SECRET（长度需 >= 16），所有受保护路由将被重定向至 /login。请确保 web 运行环境与 api 配置了相同的 JWT_SECRET。"
      );
    }
    return false;
  }

  for (const secret of secrets) {
    try {
      const secretKey = new TextEncoder().encode(secret);
      const { payload } = await jwtVerify(token, secretKey, {
        algorithms: ["HS256"],
      });
      if (payload.sub) {
        return true;
      }
    } catch {
      // 当前密钥不匹配，继续尝试下一个配置的密钥
    }
  }

  return false;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const rawToken = request.cookies.get("genesis_auth_token")?.value;
  let token = rawToken;
  if (rawToken) {
    try {
      token = decodeURIComponent(rawToken);
    } catch {
      token = rawToken;
    }
  }

  // 1. 公开路径白名单：登录、API 接口、静态资源直接放行
  const isAuthRoute = pathname.startsWith("/login") || pathname.startsWith("/register");
  const isApiRoute = pathname.startsWith("/api");
  const isStaticAsset =
    pathname.startsWith("/_next") ||
    pathname.includes(".") ||
    pathname === "/favicon.ico";

  // 2. 企业级安全响应头 (防点击劫持、MIME 嗅探、XSS 注入)
  const applySecurityHeaders = (res: NextResponse) => {
    res.headers.set("X-Frame-Options", "DENY");
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    res.headers.set(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()"
    );
    return res;
  };

  // 静态资源与 API 接口直接放行（不拦截 POST 请求）
  if (isStaticAsset || isApiRoute) {
    return NextResponse.next();
  }

  const isValidToken = token ? await verifyJwt(token) : false;

  // 3. 已登录用户访问 /login 或 /register 时，直接重定向回工作区主页
  if (isAuthRoute) {
    if (isValidToken) {
      const homeUrl = request.nextUrl.clone();
      homeUrl.pathname = "/";
      return applySecurityHeaders(NextResponse.redirect(homeUrl));
    }
    return applySecurityHeaders(NextResponse.next());
  }

  // 4. 受保护路由拦截：未登录或 Token 失效，强制重定向至 /login
  if (!isValidToken) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/login";
    if (pathname !== "/") {
      loginUrl.searchParams.set("redirect", pathname);
    }
    const response = NextResponse.redirect(loginUrl);
    // 清除可能残留的非法/过期 Cookie
    if (token) {
      response.cookies.delete("genesis_auth_token");
    }
    return applySecurityHeaders(response);
  }

  return applySecurityHeaders(NextResponse.next());
}

export const config = {
  matcher: [
    /*
     * 匹配除 Next 内部资源外的所有请求
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
