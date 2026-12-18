import { beforeEach, describe, expect, it, vi } from "vitest";

const BASE_STDOUT = [
  "│ apps/web/src/page.tsx │",
  "│ @@ -1,2 +1,3 @@",
  "\x1b[2m│\x1b[0m \x1b[32m+const x = 1;\x1b[0m",
  "Implemented the page and ran the tests.",
  "",
  "session_id: 20261103_120000_abcdef",
].join("\n");

const childState = vi.hoisted(() => ({
  stdout: "",
  stderr: "",
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: childState.stdout,
      stderr: childState.stderr,
    })),
  };
});

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import { execute } from "./execute.js";

function makeCtx() {
  return {
    runId: "test-run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Hermes",
      adapterType: "hermes_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: {
      command: "/usr/bin/hermes",
      timeoutSec: 60,
      graceSec: 5,
      quiet: true,
    },
    context: {
      issueId: "issue-1",
      wakeReason: "manual",
      paperclipWake: null,
    },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  };
}

async function runWith(stdout: string, stderr = "") {
  childState.stdout = stdout;
  childState.stderr = stderr;
  return execute(makeCtx() as unknown as Parameters<typeof execute>[0]);
}

beforeEach(() => {
  childState.stdout = BASE_STDOUT;
  childState.stderr = "";
});

describe("hermes_local execute — response cleaning", () => {
  it("drops inline diff gutter lines from the summary and result", async () => {
    const result = await runWith(BASE_STDOUT);

    expect(result.summary).toBe("Implemented the page and ran the tests.");
    expect((result.resultJson as { result: string }).result).toBe(
      "Implemented the page and ran the tests.",
    );
  });

  it("strips a classic Reasoning box and takes the answer after it", async () => {
    const stdout = [
      "",
      "\x1b[2m┌─ Reasoning ─────────────────────────────┐\x1b[0m",
      "\x1b[2mThe user wants only OK, so I should reply OK.\x1b[0m",
      "\x1b[2mNo tools needed.\x1b[0m",
      "\x1b[2m└──────────────────────────────────────────┘\x1b[0m",
      "OK",
      "",
    ].join("\n");
    const result = await runWith(stdout, "\nsession_id: local-roundtrip123\n");

    expect(result.summary).toBe("OK");
    expect((result.resultJson as { result: string }).result).toBe("OK");
    expect((result.sessionParams as { sessionId?: string } | undefined)?.sessionId).toBe(
      "local-roundtrip123",
    );
  });

  it("strips the Reasoning box when session_id is on stdout", async () => {
    const stdout = [
      "┌─ Reasoning ──────┐",
      "private thinking text",
      "└──────────────────┘",
      "The answer is 42.",
      "",
      "session_id: 20261218_120000_abcdef",
    ].join("\n");
    const result = await runWith(stdout);

    expect(result.summary).toBe("The answer is 42.");
    expect((result.resultJson as { result: string }).result).toBe("The answer is 42.");
  });

  it("keeps an answer longer than 2000 characters instead of slicing it", async () => {
    const longAnswer = Array.from(
      { length: 400 },
      (_, i) => `Sentence number ${i + 1} is here.`,
    ).join(" ");
    expect(longAnswer.length).toBeGreaterThan(2000);
    const stdout = `${longAnswer}\n\nsession_id: 20261218_120001_abcdef`;

    const result = await runWith(stdout);

    expect(result.summary).toBe(longAnswer);
    expect((result.resultJson as { result: string }).result).toBe(longAnswer);
  });
});
