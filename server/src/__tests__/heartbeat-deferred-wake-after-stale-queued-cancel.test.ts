import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { truncateTablesWithDeadlockRetry } from "./helpers/truncate-with-deadlock-retry.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Deferred wake promotion test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { queuedRunDispatchFacts } from "../services/heartbeat/queued-run-line.ts";
import { legacyExecutionNeedsReconciliationWithEvidence } from "../services/legacy-execution-recovery.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres deferred-wake promotion tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

describeEmbeddedPostgres("deferred wake promotion after a queued holder is withdrawn before start", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-deferred-wake-stale-cancel-");
    db = createDb(tempDb.connectionString);
    await ensureIssueRelationsTable(db);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
  }, 60_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await truncateTablesWithDeadlockRetry(
      db,
      `
        TRUNCATE TABLE
          "issue_thread_interactions",
          "issue_comments",
          "issues",
          "heartbeat_run_events",
          "cost_events",
          "activity_log",
          "heartbeat_runs",
          "agent_wakeup_requests",
          "agent_runtime_state",
          "agents",
          "companies"
        RESTART IDENTITY CASCADE
      `,
      { attempts: 10, delayMs: () => 100 },
    );
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const assigneeAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const issueId = randomUUID();
    const holderRunId = randomUUID();
    const holderWakeId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values([
      {
        id: assigneeAgentId,
        companyId,
        name: "Assignee",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Other",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      },
    ]);

    await db.insert(agentWakeupRequests).values({
      id: holderWakeId,
      companyId,
      agentId: otherAgentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: holderRunId,
      companyId,
      agentId: otherAgentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: holderWakeId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
    });
    await db.update(agentWakeupRequests).set({ runId: holderRunId }).where(eq(agentWakeupRequests.id, holderWakeId));
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Deferred wake behind a withdrawn queued run",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId,
      executionRunId: null,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });

    return { companyId, assigneeAgentId, otherAgentId, issueId, holderRunId };
  }

  async function deferredWakesFor(agentId: string) {
    return db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
  }

  async function issueExecutionRunId(issueId: string) {
    return db.select({ id: issues.executionRunId }).from(issues).where(eq(issues.id, issueId)).then((r) => r[0]?.id ?? null);
  }

  async function assigneeRuns(agentId: string, holderRunId: string) {
    const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    return rows.filter((row) => row.id !== holderRunId);
  }

  it("promotes the assignee's deferred wake when the claim gate withdraws the queued holder", async () => {
    const { companyId, assigneeAgentId, otherAgentId, issueId, holderRunId } = await seed();

    const deferredRun = await heartbeat.wakeup(assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
    });
    expect(deferredRun).toBeNull();
    const [deferred] = await deferredWakesFor(assigneeAgentId);
    expect(deferred).toBeDefined();
    expect(await issueExecutionRunId(issueId)).toBe(holderRunId);

    await heartbeat.resumeQueuedRunsForAgent(companyId, otherAgentId);

    const holder = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId)).then((r) => r[0]);
    expect(holder?.status).toBe("cancelled");
    expect(holder?.errorCode).toBe("issue_assignee_changed");
    expect(holder?.startedAt).toBeNull();
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, holder!)).toBe(false);

    const promoted = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, deferred!.id)).then((r) => r[0]);
    expect(promoted?.status).not.toBe("deferred_issue_execution");
    const runs = await assigneeRuns(assigneeAgentId, holderRunId);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.wakeupRequestId).toBe(deferred!.id);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runs[0]!.id)))[0]?.status).toBe("succeeded");

    await db.insert(heartbeatRunEvents).values({ companyId, runId: holderRunId, agentId: otherAgentId,
      seq: 99, eventType: "adapter.invoke" });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, holder!)).toBe(true);
  });

  it("promotes an answered-question resume wake when the addressee's queued run is withdrawn after the answer", async () => {
    const { companyId, assigneeAgentId, otherAgentId, issueId, holderRunId } = await seed();
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "ask_user_questions",
      status: "answered",
      continuationPolicy: "wake_assignee",
      addresseeAgentId: otherAgentId,
      resolvedByAgentId: otherAgentId,
      resolvedAt: new Date(),
      payload: { version: 1, questions: [{ id: "q1", prompt: "Which window?", selectionMode: "single",
        options: [{ id: "after", label: "After the current run" }] }] },
      result: { version: 1, answers: [{ questionId: "q1", optionIds: ["after"] }] },
    });
    await db.update(heartbeatRuns).set({
      contextSnapshot: {
        issueId, taskId: issueId, wakeReason: "interaction_pending", source: "issue.interaction.created",
        interactionId, interactionKind: "ask_user_questions", sourceCommentId: null,
      },
    }).where(eq(heartbeatRuns.id, holderRunId));

    const deferredRun = await heartbeat.wakeup(assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId, interactionId, interactionKind: "ask_user_questions", interactionStatus: "answered",
        sourceCommentId: null, sourceRunId: null, mutation: "interaction",
      },
      idempotencyKey: `interaction:${interactionId}:answered`,
      contextSnapshot: {
        issueId, taskId: issueId, interactionId, interactionKind: "ask_user_questions",
        interactionStatus: "answered", wakeReason: "issue_commented", source: "issue.interaction.respond",
      },
      requestedByActorType: "agent",
      requestedByActorId: otherAgentId,
    });
    expect(deferredRun).toBeNull();
    const [deferred] = await deferredWakesFor(assigneeAgentId);
    expect(deferred).toBeDefined();
    expect(await issueExecutionRunId(issueId)).toBe(holderRunId);

    await heartbeat.resumeQueuedRunsForAgent(companyId, otherAgentId);

    const holder = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId)).then((r) => r[0]);
    expect(holder?.status).toBe("cancelled");
    expect(holder?.startedAt).toBeNull();

    const promoted = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, deferred!.id)).then((r) => r[0]);
    expect(promoted?.status).not.toBe("deferred_issue_execution");
    const runs = await assigneeRuns(assigneeAgentId, holderRunId);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.wakeupRequestId).toBe(deferred!.id);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runs[0]!.id)))[0]?.status).toBe("succeeded");
  });
  it("promotes the deferred wake when the claim gate withdraws the queued holder for a status change", async () => {
    const { companyId, assigneeAgentId, otherAgentId, issueId, holderRunId } = await seed();
    await db.update(heartbeatRuns).set({
      contextSnapshot: {
        issueId, taskId: issueId, wakeReason: "issue_commented", source: "connection_intent.resolved",
        interactionId: randomUUID(), interactionKind: "connection_intent", interactionStatus: "accepted",
        interactionResolvedAt: new Date().toISOString(), mutation: "interaction",
      },
    }).where(eq(heartbeatRuns.id, holderRunId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));

    const deferredRun = await heartbeat.wakeup(assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
    });
    expect(deferredRun).toBeNull();
    const [deferred] = await deferredWakesFor(assigneeAgentId);
    expect(deferred).toBeDefined();
    expect(await issueExecutionRunId(issueId)).toBe(holderRunId);

    await heartbeat.resumeQueuedRunsForAgent(companyId, otherAgentId);

    const holder = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId)).then((r) => r[0]);
    expect(holder?.status).toBe("cancelled");
    expect(holder?.errorCode).toBe("issue_not_in_progress");
    expect(holder?.startedAt).toBeNull();

    const promoted = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, deferred!.id)).then((r) => r[0]);
    expect(promoted?.status).not.toBe("deferred_issue_execution");
    const runs = await assigneeRuns(assigneeAgentId, holderRunId);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.wakeupRequestId).toBe(deferred!.id);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runs[0]!.id)))[0]?.status).toBe("succeeded");
  });

  async function seedChatWithQueuedMonitor() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const holderRunId = randomUUID();
    const holderWakeId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix, requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Chat owner", role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });

    await db.insert(agentWakeupRequests).values({
      id: holderWakeId, companyId, agentId, source: "automation", triggerDetail: "system",
      reason: "issue_monitor_due", payload: { issueId }, status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: holderRunId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      status: "queued", wakeupRequestId: holderWakeId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_monitor_due" },
    });
    await db.update(agentWakeupRequests).set({ runId: holderRunId }).where(eq(agentWakeupRequests.id, holderWakeId));
    await db.insert(issues).values({
      id: issueId, companyId, title: "Operator chat", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, scope: "chat", conversationAgentId: agentId,
      conversationUserId: "responsible-user", conversationState: "active",
      executionRunId: holderRunId,
      issueNumber: 1, identifier: `${issuePrefix}-1`,
    });
    return { companyId, agentId, issueId, holderRunId, holderWakeId };
  }

  it("supersedes a queued automated run when an operator comments on its conversation", async () => {
    const { agentId, issueId, holderRunId, holderWakeId } = await seedChatWithQueuedMonitor();

    const operatorRun = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
      idempotencyKey: `conversation-comment:${randomUUID()}`,
    });
    expect(operatorRun).not.toBeNull();

    const holder = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId)).then((r) => r[0]);
    expect(holder?.status).toBe("cancelled");
    expect(holder?.errorCode).toBe("superseded_by_operator_comment");
    expect(holder?.startedAt).toBeNull();
    const holderWake = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, holderWakeId)).then((r) => r[0]);
    expect(holderWake?.status).toBe("cancelled");
    // The monitor was consumed when it queued the run, so its wake waits behind the comment instead of being lost.
    const monitorWakes = await deferredWakesFor(agentId);
    expect(monitorWakes.map((wake) => wake.reason)).toEqual(["issue_monitor_due"]);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const commentRuns = runs.filter((run) => run.id !== holderRunId);
    expect(commentRuns).toHaveLength(1);
    const commentWake = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, commentRuns[0]!.wakeupRequestId!)).then((r) => r[0]);
    expect(commentWake?.requestedByActorType).toBe("user");
    expect(commentWake?.reason).toBe("issue_commented");
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, commentRuns[0]!.id)))[0]?.status).toBe("succeeded");
    const [resumed] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, monitorWakes[0]!.id));
    expect(resumed?.status).not.toBe("deferred_issue_execution");
    expect(resumed?.runId).toBeTruthy();
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, resumed!.runId!)))[0]?.status).toBe("succeeded");
  });

  it("runs a later operator comment before the automated wake it postponed", async () => {
    const { agentId, issueId } = await seedChatWithQueuedMonitor();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await gate;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "First reply.",
        provider: "test", model: "test-model" };
    });
    const comment = () => heartbeat.wakeup(agentId, {
      source: "on_demand", triggerDetail: "manual", reason: "issue_commented", payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      idempotencyKey: `conversation-comment:${randomUUID()}`,
    });

    expect(await comment()).not.toBeNull();
    await vi.waitFor(() => expect(mockAdapterExecute).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    await comment();
    release();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    // Promotion rewrites the wake row's reason, so read what each run was started for from its context.
    const startedReasons = runs.filter((run) => run.startedAt)
      .sort((a, b) => a.startedAt!.getTime() - b.startedAt!.getTime())
      .map((run) => (run.contextSnapshot as Record<string, unknown> | null)?.wakeReason);
    expect(startedReasons.slice(0, 3)).toEqual(["issue_commented", "issue_commented", "issue_monitor_due"]);
  });

  it("keeps a queued run that a person already requested when an operator comments", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const holderRunId = randomUUID();
    const holderWakeId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix, requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Chat owner", role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: holderWakeId, companyId, agentId, source: "on_demand", triggerDetail: "manual",
      reason: "issue_assigned", payload: { issueId }, status: "queued",
      requestedByActorType: "user", requestedByActorId: "responsible-user",
    });
    await db.insert(heartbeatRuns).values({
      id: holderRunId, companyId, agentId, invocationSource: "on_demand", triggerDetail: "manual",
      status: "queued", wakeupRequestId: holderWakeId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    });
    await db.update(agentWakeupRequests).set({ runId: holderRunId }).where(eq(agentWakeupRequests.id, holderWakeId));
    await db.insert(issues).values({
      id: issueId, companyId, title: "Person-requested queued work", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, scope: "chat", conversationAgentId: agentId,
      conversationUserId: "responsible-user", conversationState: "active",
      executionRunId: holderRunId,
      issueNumber: 1, identifier: `${issuePrefix}-1`,
    });

    const followUpRun = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
      idempotencyKey: `conversation-comment:${randomUUID()}`,
    });
    // The holder is already a person's run, so the comment waits behind it.
    expect(followUpRun).toBeNull();
    expect(await deferredWakesFor(agentId)).toHaveLength(1);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    expect(runs.map((run) => run.id)).toEqual([holderRunId]);
    // The deferred comment starts nothing, so dispatch the holder here.
    await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
    // The drain can add recovery runs, so only the holder's result is checked after it.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId)))[0]?.status).toBe("succeeded");
  });

  it("merges an operator comment on a work issue into the queued automated run", async () => {
    const { companyId, assigneeAgentId, issueId, holderRunId, otherAgentId } = await seed();
    // Give the seeded queued holder to the assignee, so the comment wakes its owner.
    await db.update(agentWakeupRequests).set({ agentId: assigneeAgentId, reason: "issue_monitor_due" })
      .where(eq(agentWakeupRequests.agentId, otherAgentId));
    await db.update(heartbeatRuns).set({ agentId: assigneeAgentId }).where(eq(heartbeatRuns.id, holderRunId));
    await db.update(issues).set({ executionRunId: holderRunId }).where(eq(issues.id, issueId));

    const followUpRun = await heartbeat.wakeup(assigneeAgentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
    });
    expect(followUpRun?.id).toBe(holderRunId);
    const holder = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId)).then((r) => r[0]);
    expect(holder?.errorCode).not.toBe("superseded_by_operator_comment");
    // The merged run now sorts as a person's run.
    const { facts: [facts] } = await queuedRunDispatchFacts(db, {
      agent: { id: assigneeAgentId, companyId }, queuedRuns: [holder!], dependencyReadiness: new Map(),
      issueById: new Map([[issueId, { status: "in_progress", priority: "medium" }]]), now: new Date(),
    });
    expect(facts!.requestedByUser).toBe(true);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });

  it("does not supersede the assignee's queued run when the comment wakes another agent", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const issueId = randomUUID();
    const holderRunId = randomUUID();
    const holderWakeId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix, requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values([agentId, otherAgentId].map((id) => ({
      id, companyId, name: `Agent ${id.slice(0, 8)}`, role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(agentWakeupRequests).values({
      id: holderWakeId, companyId, agentId: otherAgentId, source: "automation", triggerDetail: "system",
      reason: "issue_monitor_due", payload: { issueId }, status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: holderRunId, companyId, agentId: otherAgentId, invocationSource: "automation", triggerDetail: "system",
      status: "queued", wakeupRequestId: holderWakeId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_monitor_due" },
    });
    await db.update(agentWakeupRequests).set({ runId: holderRunId }).where(eq(agentWakeupRequests.id, holderWakeId));
    await db.insert(issues).values({
      id: issueId, companyId, title: "Another agent is queued", status: "in_progress", priority: "medium",
      assigneeAgentId: otherAgentId, executionRunId: holderRunId,
      issueNumber: 1, identifier: `${issuePrefix}-1`,
    });

    const operatorRun = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_commented" },
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
      idempotencyKey: `conversation-comment:${randomUUID()}`,
    });
    expect(operatorRun).toBeNull();
    const holder = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId)).then((r) => r[0]);
    expect(holder?.errorCode).not.toBe("superseded_by_operator_comment");
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });
});
