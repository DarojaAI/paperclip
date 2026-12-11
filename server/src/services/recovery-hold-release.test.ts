import { randomUUID } from "node:crypto";
import { activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { recordExecutionWait, WAKE_HELD_BY_RECOVERY_ACTION } from "./execution-wait.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("resolved recovery hold release and wake signal", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("recovery-hold-release-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function heldIssue() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Hold fixture", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Hold agent", adapterType: "process", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Held task", status: "todo", assigneeAgentId: agentId });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "cancelled", runtimeMode: "legacy",
      startedAt: new Date("2020-01-01T00:00:00Z"), finishedAt: new Date("2020-01-01T00:01:00Z"),
      contextSnapshot: { issueId } }).returning();
    const resolvedAt = new Date("2020-01-02T00:00:00Z");
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${run.id}`, status: "resolved", outcome: "blocked",
      resolvedAt, nextAction: "Inspect the source run.",
      evidence: { runId: run.id, automaticRecovery: { policy: "preserve_without_replay_v1", runId: run.id, replay: "blocked" } } }).returning();
    return { companyId, agentId, issueId, action, resolvedAt };
  }

  async function logChange(f: Awaited<ReturnType<typeof heldIssue>>, changes: Record<string, unknown>, at: Date) {
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: randomUUID(), action: "issue.updated",
      entityType: "issue", entityId: f.issueId, details: { changes }, createdAt: at });
  }

  it("keeps holding a resolved replay-blocked record while nothing changed", async () => {
    const f = await heldIssue();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });

  it("releases the hold after a new assignee following resolution", async () => {
    const f = await heldIssue();
    await logChange(f, { assigneeAgentId: { from: f.agentId, to: randomUUID() } }, new Date("2020-01-03T00:00:00Z"));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("releases the hold after a new todo transition following resolution", async () => {
    const f = await heldIssue();
    await logChange(f, { status: { from: "blocked", to: "todo" } }, new Date("2020-01-03T00:00:00Z"));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("ignores changes made before the record resolved and unrelated changes", async () => {
    const f = await heldIssue();
    await logChange(f, { assigneeAgentId: { from: null, to: f.agentId } }, new Date("2020-01-01T12:00:00Z"));
    await logChange(f, { status: { from: "todo", to: "in_progress" } }, new Date("2020-01-03T00:00:00Z"));
    await logChange(f, { priority: { from: "low", to: "high" } }, new Date("2020-01-04T00:00:00Z"));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });

  it("never releases an active record on reassignment", async () => {
    const f = await heldIssue();
    await db.update(issueRecoveryActions).set({ status: "active", outcome: null, resolvedAt: null }).where(eq(issueRecoveryActions.id, f.action.id));
    await logChange(f, { assigneeAgentId: { from: f.agentId, to: randomUUID() } }, new Date("2020-01-03T00:00:00Z"));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });

  it("leaves a visible activity entry when a wake is held, once per coalesced wait", async () => {
    const f = await heldIssue();
    const condition = { recoveryActionId: f.action.id, reason: "execution_reconciliation_required", message: "Held by a recovery record." };
    const wake = () => recordExecutionWait(db, { issueId: f.issueId, condition, coalesce: true,
      request: { companyId: f.companyId, agentId: f.agentId, source: "assignment", triggerDetail: "system",
        reason: "execution_reconciliation_required", error: "Comment as a person." } });
    expect((await wake()).created).toBe(true);
    expect((await wake()).created).toBe(false);
    const entries = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issueId), eq(activityLog.action, WAKE_HELD_BY_RECOVERY_ACTION)));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.details).toMatchObject({ recoveryActionId: f.action.id, wakeSource: "assignment" });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toHaveLength(1);
  });
});
