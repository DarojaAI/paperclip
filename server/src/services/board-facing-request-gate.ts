import { agents, type Db } from "@paperclipai/db";
import { resolveAgentInteractionPermissions } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { forbidden } from "../errors.js";

/**
 * Server-side gate for agents whose `canCreateBoardFacingRequests` interaction
 * permission is false (DAR-5281). Such an agent cannot put a request in front of
 * the board: its thread interactions are readdressed to a vetting agent, and its
 * approval requests are refused. A card addressed to an invokable agent is not
 * in the board attention queue (attention-source-lanes.ts, boardInteractionRows).
 *
 * The vetting agent is `PAPERCLIP_BOARD_REQUEST_VETTING_AGENT_ID` when set,
 * else the restricted agent's manager (`reportsTo`).
 */
export const BOARD_REQUEST_VETTING_AGENT_ENV = "PAPERCLIP_BOARD_REQUEST_VETTING_AGENT_ID";

export interface BoardFacingRequestGate {
  restricted: boolean;
  vettingAgentId: string | null;
}

export async function boardFacingRequestGate(
  db: Db,
  companyId: string,
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BoardFacingRequestGate> {
  const [agent] = await db.select({ permissions: agents.permissions, reportsTo: agents.reportsTo })
    .from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
  if (!agent) return { restricted: false, vettingAgentId: null };
  const effective = resolveAgentInteractionPermissions(
    (agent.permissions as Record<string, unknown> | null)?.interactions ?? {},
  );
  if (effective.canCreateBoardFacingRequests) return { restricted: false, vettingAgentId: null };
  const configured = env[BOARD_REQUEST_VETTING_AGENT_ENV]?.trim() || null;
  let vettingAgentId = configured ?? agent.reportsTo ?? null;
  if (vettingAgentId === agentId) vettingAgentId = null;
  if (vettingAgentId) {
    const [vetter] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, vettingAgentId), eq(agents.companyId, companyId)));
    if (!vetter) vettingAgentId = null;
  }
  return { restricted: true, vettingAgentId };
}

const VETTING_HINT = "Open a blocker card for your vetting agent (the CTO) instead; it decides what goes to the board.";

export function boardFacingApprovalDenied(): never {
  throw forbidden(`This agent may not create board approvals. ${VETTING_HINT}`, {
    code: "board_facing_request_denied",
    permission: "canCreateBoardFacingRequests",
  });
}

export function boardFacingInteractionDenied(): never {
  throw forbidden(`This agent may not create board-facing interactions and has no vetting agent. ${VETTING_HINT}`, {
    code: "board_facing_request_denied",
    permission: "canCreateBoardFacingRequests",
  });
}
