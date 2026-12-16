// @vitest-environment node
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveSafePathForRoot,
  buildSanitizedShellEnv,
  getWsUrl,
  isAllowedRpcMethod,
  expandHomeDir,
} from "../../../scripts/genesis-bridge.mjs";

describe("genesis-bridge.mjs 安全防线回归测试", () => {
  it("阻断兄弟目录前缀穿越、父目录穿越、空字节与 symlink 逃逸", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-bridge-test-"));
    const workspaceDir = path.join(tmpBase, "project");
    const siblingDir = path.join(tmpBase, "project-secret");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const insideFile = path.join(workspaceDir, "safe.txt");
    const siblingFile = path.join(siblingDir, "leak.txt");
    fs.writeFileSync(insideFile, "ok", "utf-8");
    fs.writeFileSync(siblingFile, "SECRET", "utf-8");

    const escapeLink = path.join(workspaceDir, "escape-link.txt");
    fs.symlinkSync(siblingFile, escapeLink);

    const realRoot = fs.realpathSync(workspaceDir);

    try {
      // 合法相对路径放行
      expect(resolveSafePathForRoot(realRoot, "safe.txt")).toBe(
        fs.realpathSync(insideFile)
      );
      expect(resolveSafePathForRoot(realRoot, "nested/new-file.txt")).toBe(
        path.join(realRoot, "nested", "new-file.txt")
      );

      // 兄弟目录前缀穿越 (../project-secret/leak.txt) 阻断
      expect(() =>
        resolveSafePathForRoot(realRoot, "../project-secret/leak.txt")
      ).toThrow(/越权/);

      // 绝对路径越权阻断
      expect(() => resolveSafePathForRoot(realRoot, siblingFile)).toThrow(/越权/);

      // symlink 逃逸阻断
      expect(() => resolveSafePathForRoot(realRoot, "escape-link.txt")).toThrow(
        /越权/
      );

      // 空字节注入阻断
      expect(() => resolveSafePathForRoot(realRoot, "safe.txt\0.jpg")).toThrow(
        /空字节/
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("RPC 方法分发阻断原型链属性污染", () => {
    expect(isAllowedRpcMethod("fs.readFile")).toBe(true);
    expect(isAllowedRpcMethod("shell.execute")).toBe(true);
    expect(isAllowedRpcMethod("toString")).toBe(false);
    expect(isAllowedRpcMethod("constructor")).toBe(false);
    expect(isAllowedRpcMethod("__proto__")).toBe(false);
    expect(isAllowedRpcMethod("valueOf")).toBe(false);
  });

  it("shell.execute 环境白名单彻底剥离 GENESIS_TOKEN 与各类密钥", () => {
    const safe = buildSanitizedShellEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/tester",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      GENESIS_TOKEN: "eyJ-super-secret-bridge-token",
      JWT_SECRET: "super-secret-jwt",
      OPENAI_API_KEY: "sk-openai-secret",
      SUPABASE_SERVICE_ROLE_KEY: "supabase-secret",
      DATABASE_URL: "postgres://user:pass@host/db",
      CUSTOM_PASSWORD: "p@ss",
    });

    expect(safe.PATH).toBe("/usr/bin:/bin");
    expect(safe.HOME).toBe("/Users/tester");
    expect(safe.LC_ALL).toBe("en_US.UTF-8");
    expect(safe.GENESIS_TOKEN).toBeUndefined();
    expect(safe.JWT_SECRET).toBeUndefined();
    expect(safe.OPENAI_API_KEY).toBeUndefined();
    expect(safe.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(safe.DATABASE_URL).toBeUndefined();
    expect(safe.CUSTOM_PASSWORD).toBeUndefined();
  });

  it("getWsUrl 默认升级加密 wss:// 且不在 URL Query 中暴露 Token", () => {
    expect(getWsUrl("genesis.example.com")).toBe(
      "wss://genesis.example.com/api/bridge/ws"
    );
    expect(getWsUrl("https://genesis.example.com/")).toBe(
      "wss://genesis.example.com/api/bridge/ws"
    );
    expect(getWsUrl("http://127.0.0.1:8000")).toBe(
      "ws://127.0.0.1:8000/api/bridge/ws"
    );
    expect(getWsUrl("https://genesis.example.com")).not.toContain("token=");
  });

  it("expandHomeDir 正确展开 ~ 与 ~/ 前缀为当前用户家目录", () => {
    expect(expandHomeDir("~")).toBe(os.homedir());
    expect(expandHomeDir("~/Desktop/my-project")).toBe(
      path.join(os.homedir(), "Desktop/my-project")
    );
    expect(expandHomeDir("~\\Desktop\\my-project")).toBe(
      path.join(os.homedir(), "Desktop\\my-project")
    );
    expect(expandHomeDir("/tmp/demo")).toBe("/tmp/demo");
  });
});
