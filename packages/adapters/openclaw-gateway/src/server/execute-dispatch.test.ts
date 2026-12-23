import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const websocketState = vi.hoisted(() => ({
  connectionAttempts: 0,
  failConnectAttempts: 0,
  failAgentRequests: 0,
  events: [] as string[],
  messages: [] as string[],
  assistantChunks: [] as Array<{ delta: string; text?: string }>,
  agentStatus: "ok" as string,
  waitResponses: [] as Array<Record<string, unknown>>,
  waitFallback: { status: "ok" } as Record<string, unknown>,
  requests: [] as Array<{ method: string; params: unknown }>,
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");

  class FakeWebSocket extends EventEmitter {
    static readonly OPEN = 1;
    readonly readyState = FakeWebSocket.OPEN;
    readonly attempt: number;

    constructor() {
      super();
      this.attempt = ++websocketState.connectionAttempts;
      websocketState.events.push(`construct:${this.attempt}`);
      queueMicrotask(() => {
        if (this.attempt <= websocketState.failConnectAttempts) {
          this.emit("error", new Error("ECONNREFUSED"));
          return;
        }
        this.emit("open");
        this.emit("message", JSON.stringify({
          type: "event",
          event: "connect.challenge",
          payload: { nonce: "test-nonce" },
        }));
      });
    }

    send(payload: string) {
      const request = JSON.parse(payload) as { id: string; method: string; params?: { message?: string; [key: string]: unknown } };
      websocketState.requests.push({ method: request.method, params: request.params });
      if (request.method === "agent") websocketState.messages.push(request.params?.message ?? "");
      websocketState.events.push(`send:${request.method}`);
      if (request.method === "agent" && websocketState.failAgentRequests > 0) {
        websocketState.failAgentRequests--;
        queueMicrotask(() => {
          this.emit("close", 1006, Buffer.from("ECONNRESET"));
        });
        return;
      }
      const responsePayload = request.method === "connect"
        ? { protocol: 3 }
        : request.method === "agent"
          ? { status: websocketState.agentStatus, runId: "remote-run-1", summary: "done" }
          : request.method === "agent.wait"
            ? (websocketState.waitResponses.shift() ?? websocketState.waitFallback)
            : request.method === "sessions.abort"
              ? { ok: true, abortedRunId: "remote-run-1", status: "aborted" }
              : { status: "ok", runId: "remote-run-1", summary: "done" };
      queueMicrotask(() => {
        if (request.method === "agent") {
          for (const data of websocketState.assistantChunks) {
            this.emit("message", JSON.stringify({
              type: "event",
              event: "agent",
              payload: { runId: "run-1", stream: "assistant", data },
            }));
          }
        }
        this.emit("message", JSON.stringify({
          type: "res",
          id: request.id,
          ok: true,
          payload: responsePayload,
        }));
      });
    }

    close() {}
  }

  return { WebSocket: FakeWebSocket };
});

import { execute } from "./execute.js";

function createContext(input: {
  onDispatch?: () => void;
  onLog?: AdapterExecutionContext["onLog"];
  config?: Record<string, unknown>;
} = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "OpenClaw Agent",
      adapterType: "openclaw_gateway",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: {
      url: "ws://127.0.0.1:18789",
      disableDeviceAuth: true,
      timeoutSec: 1,
      ...input.config,
    },
    context: {
      issueId: "issue-1",
      taskId: "issue-1",
      wakeReason: "interaction_resolved",
    },
    onLog: input.onLog ?? (async () => {}),
    onDispatch: input.onDispatch,
  };
}

describe("openclaw_gateway execute dispatch boundary", () => {
  beforeEach(() => {
    websocketState.connectionAttempts = 0;
    websocketState.failConnectAttempts = 0;
    websocketState.failAgentRequests = 0;
    websocketState.events = [];
    websocketState.messages = [];
    websocketState.assistantChunks = [];
    websocketState.agentStatus = "ok";
    websocketState.waitResponses = [];
    websocketState.waitFallback = { status: "ok" };
    websocketState.requests = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves a space delta when the event also includes accumulated text", async () => {
    websocketState.assistantChunks = [
      { delta: "Hello", text: "Hello" },
      { delta: " ", text: "Hello " },
      { delta: "world", text: "Hello world" },
    ];

    const result = await execute(createContext());
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Hello world");
  });

  it.each([false, true])("sends conversation policy without the issue-completion workflow (resumed=%s)", async (resumed) => {
    const ctx = createContext();
    const directive = "Chat directive: clarify goals and hand plans off to project tasks.";
    ctx.context = {
      ...ctx.context,
      conversationMode: true,
      paperclipTaskMarkdown: directive,
      paperclipTaskMarkdownCompact: directive,
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: "issue-1", workMode: "planning", status: "in_progress" },
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      },
    };
    if (resumed) ctx.runtime.sessionId = "prior-session";
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(websocketState.messages).toHaveLength(1);
    const prompt = websocketState.messages[0]!;
    expect(prompt).toContain(directive);
    expect(prompt).toContain("X-Paperclip-Run-Id");
    expect(prompt).not.toContain("Execution contract:");
    expect(prompt).not.toContain("Create child issues");
    expect(prompt).not.toContain('"status":"done"');
    expect(prompt).not.toContain("GET /api/issues/{issueId}/comments");
  });

  it("sends assignment context on an ordinary gateway task turn", async () => {
    const ctx = createContext();
    ctx.context = createPromptContextFixture();
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(websocketState.messages).toHaveLength(1);
    const prompt = websocketState.messages[0]!;
    expect(prompt).toContain("## Owned assignment");
    expect(prompt.indexOf("Append the same ledger entry.")).toBeLessThan(prompt.indexOf("Change the final scope to the launch checklist."));
    expect(prompt.split("Append the same ledger entry.")).toHaveLength(3);
    expect(prompt).not.toContain("Structured wake payload JSON:");
  });

  it("reports dispatch after transport setup and before the remote agent request", async () => {
    const onDispatch = vi.fn(() => {
      websocketState.events.push("dispatch");
    });

    const result = await execute(createContext({ onDispatch }));

    expect(result).toMatchObject({ exitCode: 0 });
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(websocketState.events).toEqual([
      "construct:1",
      "send:connect",
      "dispatch",
      "send:agent",
    ]);
  });

  it("retains the continuation gate through transient connection backoff", async () => {
    vi.useFakeTimers();
    websocketState.failConnectAttempts = 1;
    let resolveBackoff!: () => void;
    const backoffReached = new Promise<void>((resolve) => {
      resolveBackoff = resolve;
    });
    let resolveAuthorityChange!: () => void;
    const authorityChange = new Promise<void>((resolve) => {
      resolveAuthorityChange = resolve;
    });
    const onDispatch = vi.fn(resolveAuthorityChange);
    const resultPromise = execute(createContext({
      onDispatch,
      onLog: async (_stream, chunk) => {
        if (chunk.includes("transient error, retry")) resolveBackoff();
      },
    }));

    await backoffReached;
    expect(websocketState.connectionAttempts).toBe(1);
    expect(onDispatch).not.toHaveBeenCalled();

    let authorityChangeSettled = false;
    void authorityChange.then(() => {
      authorityChangeSettled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(authorityChangeSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    const result = await resultPromise;
    await authorityChange;

    expect(result).toMatchObject({ exitCode: 0 });
    expect(websocketState.connectionAttempts).toBe(2);
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(authorityChangeSettled).toBe(true);
  });

  it("does not retry after the remote-work boundary has been crossed", async () => {
    websocketState.failAgentRequests = 1;
    const onDispatch = vi.fn();

    const result = await execute(createContext({ onDispatch }));

    expect(result).toMatchObject({
      exitCode: 1,
      errorCode: "openclaw_gateway_request_failed",
    });
    expect(websocketState.connectionAttempts).toBe(1);
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  describe("gateway lane queue wait (DAR-7591)", () => {
    const queued = { runId: "remote-run-1", status: "pending", timeoutPhase: "queue", providerStarted: false };
    const requestsFor = (method: string) => websocketState.requests.filter((r) => r.method === method);

    it("does not count lane queue time against the run wait budget", async () => {
      vi.useFakeTimers();
      websocketState.agentStatus = "accepted";
      websocketState.waitResponses = [queued, queued, queued, { runId: "remote-run-1", status: "ok" }];

      const resultPromise = execute(createContext({ config: { waitTimeoutMs: 1_000 } }));
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await resultPromise;

      expect(result).toMatchObject({ exitCode: 0, timedOut: false });
      expect(requestsFor("agent.wait")).toHaveLength(4);
      expect(requestsFor("agent.wait").at(-1)?.params).toMatchObject({ runId: "remote-run-1", timeoutMs: 1_000 });
      expect(requestsFor("sessions.abort")).toHaveLength(0);
    });

    it("aborts the gateway run when the execution wait times out", async () => {
      websocketState.agentStatus = "accepted";
      websocketState.waitResponses = [{ runId: "remote-run-1", status: "timeout" }];

      const result = await execute(createContext());

      expect(result).toMatchObject({
        exitCode: 1,
        timedOut: true,
        errorCode: "openclaw_gateway_wait_timeout",
      });
      expect(requestsFor("sessions.abort")).toHaveLength(1);
      expect(requestsFor("sessions.abort")[0]?.params).toMatchObject({ runId: "remote-run-1" });
    });

    it("aborts and reports a queue timeout when the run never leaves the lane queue", async () => {
      vi.useFakeTimers();
      websocketState.agentStatus = "accepted";
      websocketState.waitFallback = queued;

      const resultPromise = execute(createContext({ config: { queueWaitTimeoutMs: 12_000 } }));
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await resultPromise;

      expect(result).toMatchObject({
        exitCode: 1,
        timedOut: true,
        errorCode: "openclaw_gateway_queue_timeout",
      });
      expect(requestsFor("sessions.abort")).toHaveLength(1);
      expect(requestsFor("sessions.abort")[0]?.params).toMatchObject({ runId: "remote-run-1" });
    });
  });
});
