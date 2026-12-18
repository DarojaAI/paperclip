import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

import { execute, resolveHermesLocalProcessSandboxOptions } from "./execute.js";

const SESSION_ID = "20261006_200000_sandbox";

describe("Hermes local process sandbox (DAR-6607)", () => {
  let dir: string;
  let workspaceDir: string;
  let hermesHome: string;
  let hermesCommand: string;
  let capturePath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-sandbox-"));
    workspaceDir = path.join(dir, "workspace");
    hermesHome = path.join(dir, "hermes-home");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(hermesHome, { recursive: true });
    hermesCommand = path.join(dir, "hermes.cjs");
    capturePath = path.join(dir, "invocations.jsonl");
    await fs.writeFile(hermesCommand, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.CAPTURE_PATH, JSON.stringify({ args: process.argv.slice(2) }) + "\\n");
console.log("Fixture completed\\nsession_id: ${SESSION_ID}");
`, { mode: 0o700 });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function context(overrides: Partial<AdapterExecutionContext["config"]> = {}): AdapterExecutionContext {
    return {
      runId: "run-sandbox",
      agent: {
        id: "agent-synthetic",
        companyId: "company-synthetic",
        name: "Hermes fixture",
        adapterType: "hermes_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task-synthetic" },
      config: {
        hermesCommand,
        provider: "openrouter",
        model: "fixture-model",
        cwd: workspaceDir,
        env: { HERMES_HOME: hermesHome, CAPTURE_PATH: capturePath },
        timeoutSec: 10,
        graceSec: 1,
        ...overrides,
      },
      context: { issueId: "task-synthetic", paperclipWake: null },
      onLog: async () => {},
    };
  }

  it("returns null when no filesystem or network scope is set", async () => {
    const result = await resolveHermesLocalProcessSandboxOptions({
      config: { hermesCommand, env: { HERMES_HOME: hermesHome } },
      cwd: workspaceDir,
      env: { HERMES_HOME: hermesHome },
    });
    expect(result).toBeNull();
  });

  it("builds workspace and allowlist sandbox options with named mounts", async () => {
    const credsDir = "/var/lib/agent-gh/creds/56a45b2a-3003-4efb-bb9e-01c2ace954f9";
    const options = await resolveHermesLocalProcessSandboxOptions({
      config: {
        hermesCommand,
        filesystemScope: "workspace",
        networkScope: "allowlist",
        networkAllowlist: ["inference-api.nousresearch.com", "github.com", "api.github.com"],
        filesystemExtraPaths: [credsDir],
        filesystemSandboxCommand: "/usr/bin/bwrap",
        env: { HERMES_HOME: hermesHome },
      },
      cwd: workspaceDir,
      env: { PAPERCLIP_API_URL: "http://127.0.0.1:8743/api", HERMES_HOME: hermesHome },
    });

    expect(options).not.toBeNull();
    expect(options?.workspaceDir).toBe(path.resolve(workspaceDir));
    expect(options?.filesystemScope).toBe("workspace");
    expect(options?.homeDir).toBe(path.dirname(path.resolve(hermesHome)));
    expect(options?.networkScope).toBe("allowlist");
    expect(options?.networkAllowlist).toEqual(["inference-api.nousresearch.com", "github.com", "api.github.com"]);
    expect(options?.networkTrustedUrls).toEqual(["http://127.0.0.1:8743/api"]);
    expect(options?.extraPaths).toEqual([{ path: credsDir, access: "ro" }]);
    expect(options?.command).toBe("/usr/bin/bwrap");
    expect(options?.managedPaths).toContainEqual({ path: path.resolve(hermesHome), access: "rw" });
    expect(options?.managedPaths).toContainEqual({ path: path.resolve(dir), access: "ro" });
    // The instructions directory is mounted only when configured.
    expect(options?.managedPaths?.some((entry) => entry.access === "rw" && entry.path !== path.resolve(hermesHome) && entry.path !== path.resolve(workspaceDir))).toBe(false);
  });

  it("mounts the configured instructions directory read-only", async () => {
    const instructionsDir = path.join(dir, "live");
    await fs.mkdir(instructionsDir, { recursive: true });
    const instructionsFilePath = path.join(instructionsDir, "AGENTS.md");
    await fs.writeFile(instructionsFilePath, "Instructions");

    const options = await resolveHermesLocalProcessSandboxOptions({
      config: {
        hermesCommand,
        instructionsFilePath,
        filesystemScope: "workspace",
        env: { HERMES_HOME: hermesHome },
      },
      cwd: workspaceDir,
      env: { HERMES_HOME: hermesHome },
    });

    expect(options?.managedPaths).toContainEqual({ path: path.resolve(instructionsDir), access: "ro" });
  });

  it("fails closed when Bubblewrap is missing and never runs Hermes unconfined", async () => {
    const result = await execute(context({
      filesystemScope: "workspace",
      filesystemSandboxCommand: "/nonexistent/bwrap",
    }));

    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toMatch(/Bubblewrap/i);
    await expect(fs.stat(capturePath)).rejects.toThrow();
  });
});
