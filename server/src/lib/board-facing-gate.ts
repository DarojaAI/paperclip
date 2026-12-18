import { agents, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { forbidden } from "../errors.js";

/** CTO agent that receives rerouted board-facing cards. Override with PAPERCLIP_BOARD_FACING_REROUTE_AGENT_ID. */
export const DEFAULT_BOARD_FACING_REROUTE_AGENT_ID = "22fa9c01-eee7-46e2-8730-63546ee3e0f8";

const BOARD_FACING_KINDS = new Set([
  "request_confirmation",
  "ask_user_questions",
  "request_checkbox_confirmation",
  "request_item_verdicts",
]);

export function boardFacingRerouteAgentId(env: NodeJS.ProcessEnv = process.env): string {
  return env.PAPERCLIP_BOARD_FACING_REROUTE_AGENT_ID?.trim() || DEFAULT_BOARD_FACING_REROUTE_AGENT_ID;
}

/** True when the agent has `interactions.canCreateBoardFacingInteractions === false` (default is granted). */
export async function agentLacksBoardFacingPermission(db: Db, agentId: string): Promise<boolean> {
  const row = await db.select({ permissions: agents.permissions }).from(agents)
    .where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
  const interactions = (row?.permissions as Record<string, unknown> | null | undefined)?.interactions;
  return !!interactions && typeof interactions === "object"
    && (interactions as Record<string, unknown>).canCreateBoardFacingInteractions === false;
}

/**
 * Rewrite an interaction create body so a restricted agent's board-facing card is addressed to the
 * reroute agent (CTO) instead of the board. Returns the body unchanged for other kinds, or when the
 * actor is itself the reroute agent (self-addressing is rejected downstream).
 */
export function rerouteBoardFacingInteractionBody<T extends { kind?: string }>(
  body: T, actorAgentId: string, env: NodeJS.ProcessEnv = process.env,
): T {
  const target = boardFacingRerouteAgentId(env);
  if (!body.kind || !BOARD_FACING_KINDS.has(body.kind) || actorAgentId === target) return body;
  const { resolverPolicy: _drop, ...rest } = body as T & { resolverPolicy?: unknown };
  return { ...rest, addresseeAgentId: target, addresseeUserId: null } as T;
}

export function boardFacingApprovalDenied() {
  return forbidden(
    "This agent may not create board approvals (canCreateBoardFacingInteractions is off). "
    + "Open a blocker card for the CTO instead.",
    { code: "board_facing_interaction_denied" },
  );
}
