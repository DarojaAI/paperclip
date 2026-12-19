import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

import { execute } from "./execute.js";
import { sessionCodec } from "./index.js";

const SESSION_ID = "20261219_010000_resumea";
const FRESH_SESSION_ID = "20261219_010001_freshbb";
const POLICY_REFUSAL =
  "Error: Resume retains gateway session policy; creation overrides are unsupported on resume. " +
  "-m/--model and --provider differ from this session's launch: resume without them and use /model after resuming to switch.";

describe("hermes_local execute — session launch policy on resume (DAR-6704)", () => {
  let dir: string;
  let command: string;
  let capturePath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-resume-"));
    command = path.join(dir, "hermes-resume-fixture.cjs");
    capturePath = path.join(dir, "invocations.jsonl");
    await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CAPTURE_PATH, JSON.stringify({ args }) + "\\n");
const resumeIndex = args.indexOf("--resume");
const resumeId = resumeIndex >= 0 ? args[resumeIndex + 1] : null;
if (resumeId && process.env.FIXTURE_POLICY_REFUSAL === "1") {
  console.error(${JSON.stringify(POLICY_REFUSAL)});
  process.exit(2);
}
if (resumeId && process.env.FIXTURE_MISSING_SESSION === "1") {
  console.error("Error: Session not found: " + resumeId);
  process.exit(1);
}
console.log("Fixture completed\\nsession_id: " + (resumeId ? resumeId : ${JSON.stringify(FRESH_SESSION_ID)}));
`, { mode: 0o700 });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function context(
    overrides: Partial<AdapterExecutionContext["config"]> = {},
    runtime: Record<string, unknown> = {},
  ): AdapterExecutionContext {
    return {
      runId: "run-resume",
      agent: {
        id: "agent-synthetic",
        companyId: "company-synthetic",
        name: "Hermes fixture",
        adapterType: "hermes_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: "task-synthetic",
        ...runtime,
      },
      config: {
        hermesCommand: command,
        provider: "openrouter",
        model: "fixture-model",
        cwd: dir,
        env: { CAPTURE_PATH: capturePath },
        timeoutSec: 10,
        graceSec: 1,
        ...overrides,
      },
      context: { issueId: "task-synthetic", paperclipWake: null },
      onLog: async () => {},
    } as AdapterExecutionContext;
  }

  async function invocations(): Promise<Array<{ args: string[] }>> {
    return (await fs.readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  function resumeArgs(args: string[]): string[] {
    const index = args.indexOf("--resume");
    return index >= 0 ? args.slice(index, index + 2) : [];
  }

  function flagValue(args: string[], flag: string): string | undefined {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  }

  it("records the launch policy next to the session id on a fresh session", async () => {
    const result = await execute(context());

    expect(result.sessionParams).toEqual({
      sessionId: FRESH_SESSION_ID,
      launchPolicy: {
        model: "fixture-model",
        provider: "openrouter",
        source: "tool",
        yolo: true,
      },
    });
    const [invocation] = await invocations();
    expect(invocation.args).not.toContain("--resume");
  });

  it("keeps --resume when the stored launch policy matches the current flags", async () => {
    const first = await execute(context());
    await execute(
      context({}, { sessionParams: first.sessionParams ?? null }),
    );

    const [initial, resumed] = await invocations();
    expect(initial.args).not.toContain("--resume");
    expect(resumeArgs(resumed.args)).toEqual(["--resume", FRESH_SESSION_ID]);
  });

  it("drops --resume when the model changed and records the new policy", async () => {
    const first = await execute(context());
    const second = await execute(
      context({ model: "other-model" }, { sessionParams: first.sessionParams ?? null }),
    );

    const [, fresh] = await invocations();
    expect(fresh.args).not.toContain("--resume");
    expect(flagValue(fresh.args, "-m")).toBe("other-model");
    expect(second.sessionParams).toEqual({
      sessionId: FRESH_SESSION_ID,
      launchPolicy: {
        model: "other-model",
        provider: "openrouter",
        source: "tool",
        yolo: true,
      },
    });
  });

  it("drops --resume when the provider changed and resumes again once the policy is restable", async () => {
    const first = await execute(context());
    const second = await execute(
      context({ provider: "nous" }, { sessionParams: first.sessionParams ?? null }),
    );
    const third = await execute(
      context({ provider: "nous" }, { sessionParams: second.sessionParams ?? null }),
    );

    const [, fresh, resumedAgain] = await invocations();
    expect(fresh.args).not.toContain("--resume");
    expect(flagValue(fresh.args, "--provider")).toBe("nous");
    expect(second.sessionParams?.launchPolicy).toMatchObject({ provider: "nous" });
    expect(resumeArgs(resumedAgain.args)).toEqual(["--resume", FRESH_SESSION_ID]);
    expect(third.sessionParams?.launchPolicy).toMatchObject({ provider: "nous" });
  });

  it("drops --resume when toolsets or maxTurns changed", async () => {
    const first = await execute(context({ toolsets: "file,web", maxTurnsPerRun: 8 }));
    const second = await execute(
      context({ toolsets: "file", maxTurnsPerRun: 8 }, { sessionParams: first.sessionParams ?? null }),
    );
    const third = await execute(
      context({ toolsets: "file", maxTurnsPerRun: 4 }, { sessionParams: second.sessionParams ?? null }),
    );

    const [initial, toolsetsChanged, turnsChanged] = await invocations();
    expect(flagValue(initial.args, "-t")).toBe("file,web");
    expect(toolsetsChanged.args).not.toContain("--resume");
    expect(flagValue(toolsetsChanged.args, "-t")).toBe("file");
    expect(second.sessionParams?.launchPolicy).toMatchObject({ toolsets: "file", maxTurns: 8 });
    expect(turnsChanged.args).not.toContain("--resume");
    expect(flagValue(turnsChanged.args, "--max-turns")).toBe("4");
    expect(third.sessionParams?.launchPolicy).toMatchObject({ toolsets: "file", maxTurns: 4 });
  });

  it("resumes a legacy session that has only a session id when Hermes accepts the flags", async () => {
    await execute(context({}, { sessionParams: { sessionId: SESSION_ID } }));

    const [resumed] = await invocations();
    expect(resumeArgs(resumed.args)).toEqual(["--resume", SESSION_ID]);
  });

  it("starts one fresh session when Hermes refuses to resume a legacy session without a stored policy", async () => {
    const result = await execute(
      context(
        { env: { CAPTURE_PATH: capturePath, FIXTURE_POLICY_REFUSAL: "1" } },
        { sessionParams: { sessionId: SESSION_ID } },
      ),
    );

    const calls = await invocations();
    expect(calls).toHaveLength(2);
    expect(resumeArgs(calls[0].args)).toEqual(["--resume", SESSION_ID]);
    expect(calls[1].args).not.toContain("--resume");
    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeUndefined();
    expect(result.sessionParams).toEqual({
      sessionId: FRESH_SESSION_ID,
      launchPolicy: {
        model: "fixture-model",
        provider: "openrouter",
        source: "tool",
        yolo: true,
      },
    });
  });

  it("still fails a legacy resume on a non-policy error without retrying", async () => {
    const result = await execute(
      context(
        { env: { CAPTURE_PATH: capturePath, FIXTURE_MISSING_SESSION: "1" } },
        { sessionParams: { sessionId: SESSION_ID } },
      ),
    );

    expect(await invocations()).toHaveLength(1);
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("Session not found");
    expect(result.sessionParams).toBeUndefined();
  });

  it("does not retry a stored-policy mismatch refusal when the policy matched", async () => {
    const first = await execute(context());
    const result = await execute(
      context(
        { env: { CAPTURE_PATH: capturePath, FIXTURE_POLICY_REFUSAL: "1" } },
        { sessionParams: first.sessionParams ?? null },
      ),
    );

    const calls = await invocations();
    expect(calls).toHaveLength(2);
    expect(resumeArgs(calls[1].args)).toEqual(["--resume", FRESH_SESSION_ID]);
    expect(result.exitCode).toBe(2);
    expect(result.errorMessage).toContain("Resume retains gateway session policy");
  });
});

describe("hermes_local session codec — launch policy round-trip", () => {
  it("keeps the launch policy through serialize and deserialize", () => {
    const params = {
      sessionId: SESSION_ID,
      launchPolicy: {
        model: "fixture-model",
        provider: "openrouter",
        toolsets: "file",
        maxTurns: 4,
        checkpoints: true,
        source: "tool",
        yolo: true,
      },
    };
    expect(sessionCodec.deserialize(sessionCodec.serialize(params))).toEqual(params);
  });

  it("drops a malformed launch policy but keeps the session id", () => {
    expect(
      sessionCodec.deserialize({ sessionId: SESSION_ID, launchPolicy: { model: 42 } }),
    ).toEqual({ sessionId: SESSION_ID });
  });
});
