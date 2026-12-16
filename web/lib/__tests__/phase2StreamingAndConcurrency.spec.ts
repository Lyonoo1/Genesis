import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSSEStream, SSEHttpError } from "@/lib/api/streaming";
import { apiFetch } from "@/lib/api/client";
import { useChatStore } from "@/stores/useChatStore";

function createStreamReader(chunks: string[]): ReadableStreamDefaultReader<Uint8Array> {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return stream.getReader();
}

describe("Phase 2.2 / 2.3 前端 SSE 协议解析与并发收口测试", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    localStorage.clear();
    useChatStore.getState().resetChatStore();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
    delete (window as Window & { electronAPI?: unknown }).electronAPI;
  });

  it("parseSSEStream 完整支持 CRLF(\\r\\n\\r\\n)、多行 data 拼接与 EOF 残余事件 flush", async () => {
    const events: Array<{ event: string; data: unknown }> = [];
    const reader = createStreamReader([
      "event: text_delta\r\ndata: {\"delta\": \"line1\"}\r\n\r\n",
      "event: text_delta\r\ndata: first line\r\ndata: second line\r\n\r\n",
      // EOF 尾部不带双换行
      "event: done\r\ndata: {}",
    ]);

    await parseSSEStream(reader, (evt) => {
      events.push({ event: evt.event, data: evt.data });
    });

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ event: "text_delta", data: { delta: "line1" } });
    expect(events[1]).toEqual({ event: "text_delta", data: "first line\nsecond line" });
    expect(events[2]).toEqual({ event: "done", data: {} });
  });

  it("SSEHttpError 正确暴露 HTTP 状态码以便事件通道在 401/403 时停止重连", () => {
    const err = new SSEHttpError(401, "Unauthorized");
    expect(err.status).toBe(401);
    expect(err.name).toBe("SSEHttpError");
  });

  it("apiFetch 多并发 401 时桌面端 silentLogin 通过单飞锁仅触发一次且限制最大重试 1 次", async () => {
    let silentLoginCalls = 0;
    (window as Window & { electronAPI?: unknown }).electronAPI = {
      isDesktop: true,
      silentLogin: async () => {
        silentLoginCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return { access_token: "fresh-token", expires_in: 3600 };
      },
    };

    const callCountByUrl: Record<string, number> = {};
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      callCountByUrl[url] = (callCountByUrl[url] || 0) + 1;
      if (callCountByUrl[url] === 1) {
        return new Response(JSON.stringify({ detail: "expired" }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true, url }), { status: 200 });
    }) as unknown as typeof fetch;

    const [r1, r2] = await Promise.all([
      apiFetch<{ ok: boolean }>("/api/sessions"),
      apiFetch<{ ok: boolean }>("/api/projects"),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(silentLoginCalls).toBe(1);
  });

  it("apiFetch 传入外部 AbortSignal 时依然受 timeout 超时控制保护", async () => {
    const external = new AbortController();
    global.fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        })
    ) as unknown as typeof fetch;

    await expect(
      apiFetch("/api/slow", { signal: external.signal, timeout: 40 })
    ).rejects.toThrow();
  });

  it("useChatStore.resetChatStore 会中止所有活跃流并清空会话态映射", () => {
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    useChatStore.setState({
      streamingSessions: {
        s1: { isStreaming: true, activeStreamingMessageId: "m1", abortController: ctrlA },
        s2: { isStreaming: true, activeStreamingMessageId: "m2", abortController: ctrlB },
      },
      runModeBySession: { s1: "plan" },
      contextTelemetryBySession: {
        s1: {
          session_id: "s1",
          total_tokens: 100,
          context_window: 1000,
          usage_ratio: 0.1,
        } as never,
      },
    });

    useChatStore.getState().resetChatStore();

    expect(ctrlA.signal.aborted).toBe(true);
    expect(ctrlB.signal.aborted).toBe(true);
    expect(useChatStore.getState().streamingSessions).toEqual({});
    expect(useChatStore.getState().runModeBySession).toEqual({});
    expect(useChatStore.getState().contextTelemetryBySession).toEqual({});
  });
});
