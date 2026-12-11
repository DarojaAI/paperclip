import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";

export const WAKE_HELD_BY_RECOVERY_ACTION = "issue.wake_held_by_recovery_record";

type WakeRequest = typeof agentWakeupRequests.$inferInsert;

/**
 * Record a known gate without inventing an execution attempt. The caller holds
 * the company-scoped issue row lock. Only replaceable automatic signals may
 * coalesce; messages and authorized interaction receipts keep their identity.
 * These receipts are diagnostics, never authority to suppress a future wake:
 * admission must read the current gate again before calling this function.
 */
export async function recordExecutionWait(
  tx: Db,
  input: {
    issueId: string;
    request: WakeRequest;
    condition: Record<string, unknown>;
    coalesce: boolean;
  },
): Promise<{ created: boolean }> {
  const { request, issueId, condition } = input;
  const digest = createHash("sha256")
    .update(JSON.stringify([request.companyId, request.agentId, issueId, request.reason, condition]))
    .digest("hex");
  const key = `execution-wait:${digest}`;
  if (input.coalesce) {
    const [existing] = await tx.select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, request.companyId),
        eq(agentWakeupRequests.agentId, request.agentId),
        eq(agentWakeupRequests.status, "skipped"),
        eq(agentWakeupRequests.idempotencyKey, key),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
      )).limit(1);
    if (existing) {
      await tx.update(agentWakeupRequests).set({
        coalescedCount: sql`${agentWakeupRequests.coalescedCount} + 1`,
        updatedAt: new Date(),
      }).where(and(
        eq(agentWakeupRequests.companyId, request.companyId),
        eq(agentWakeupRequests.id, existing.id),
      ));
      return { created: false };
    }
  }
  await tx.insert(agentWakeupRequests).values({
    ...request,
    status: "skipped",
    runId: null,
    finishedAt: new Date(),
    idempotencyKey: input.coalesce ? key : request.idempotencyKey,
    payload: {
      ...request.payload,
      issueId,
      executionWait: { ...condition, requestedIdempotencyKey: request.idempotencyKey ?? null },
    },
  });
  // A held wake creates no run, so the person or agent who triggered it would
  // otherwise get no signal. Leave a visible entry on the issue. Coalesced
  // repeats stay quiet: the first entry already names the hold.
  if (request.reason === "execution_reconciliation_required") {
    await logActivity(tx, {
      companyId: request.companyId,
      actorType: "system",
      actorId: "system",
      action: WAKE_HELD_BY_RECOVERY_ACTION,
      entityType: "issue",
      entityId: issueId,
      agentId: request.agentId,
      details: {
        skippedWakeReason: request.reason,
        wakeSource: request.source ?? null,
        wakeTriggerDetail: request.triggerDetail ?? null,
        requestedByActorType: request.requestedByActorType ?? null,
        requestedByActorId: request.requestedByActorId ?? null,
        recoveryActionId: condition.recoveryActionId ?? null,
        message: condition.message ?? null,
        nextAction: request.error ?? null,
        howToRelease: "Comment on the issue as a person, or assign it to someone else, or move it to todo again. A resolved record releases on a new assignee or a new todo transition.",
      },
    });
  }
  return { created: true };
}
