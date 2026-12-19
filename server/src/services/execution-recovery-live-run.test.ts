// test-budget:allow-standalone-db: needs its own database to seed an exited controller pid and a live newer run without sharing recovery-suite fixtures
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { currentControllerProcessStamp } from "./controller-process-identity.js";
import { settleUnrecoverableExecutions } from "./execution-recovery-resolution.js";

// DAR-4007: settling an old run's recovery hold must not block a task or clear
// its locks while a newer run of the same task is queued or running.
describe("execution recovery with a live newer run", () => {
  let postgres: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    postgres = await startEmbeddedPostgresTestDatabase("recovery-live-run-");
    db = createDb(postgres.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await postgres?.cleanup(); });

  async function seed(withLiveRun: boolean) {
    const companyId = randomUUID(), issueId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    const live = currentControllerProcessStamp();
    const bootId = randomUUID();
    const exitedPid = Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
    const controllerProcess = { bootId, pid: exitedPid, hostHash: live.hostHash, processStartedAt: new Date(Date.now() - 120_000).toISOString() };
    await db.insert(companies).values({ id: companyId, name: "Live run company", issuePrefix: `L${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Follow up", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, status: "interrupted",
      errorCode: "server_shutdown_interrupted", runtimeMode: "legacy", executionStage: "preparing",
      contextSnapshot: { issueId }, finishedAt: new Date(), runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } },
      controllerBootId: bootId, controllerProcess, controllerLeaseExpiresAt: new Date(Date.now() + 55_000),
      resultJson: { stopReason: "interrupted", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      status: "active", ownerType: "board", returnOwnerAgentId: agentId, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${runId}`, nextAction: "Reconcile the interrupted execution.",
      evidence: { runId, originalFailureCode: "server_shutdown_interrupted" } }).returning();
    if (withLiveRun)
      await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId, issueId, status: "running",
        runtimeMode: "legacy", contextSnapshot: { issueId } });
    return { actionId: action!.id, issueId };
  }

  it("leaves the task and the hold alone when a newer run of the task is live", async () => {
    const { actionId, issueId } = await seed(true);
    await settleUnrecoverableExecutions(db);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue!.status).toBe("in_progress");
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
    expect(action).toMatchObject({ status: "active", resolvedAt: null });
  });

  it("still settles the hold when no newer run is live", async () => {
    const { actionId, issueId } = await seed(false);
    await settleUnrecoverableExecutions(db);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue!.status).toBe("blocked");
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
    expect(action).toMatchObject({ status: "resolved" });
  });
});
