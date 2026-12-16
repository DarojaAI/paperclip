import { describe, expect, it } from "vitest";
import { agentLacksBoardFacingPermission, boardFacingApprovalDenied, rerouteBoardFacingInteractionBody } from "../lib/board-facing-gate.js";

const fakeDb = (permissions: unknown) => ({
  select: () => ({ from: () => ({ where: () => Promise.resolve([{ permissions }]) }) }),
}) as never;

describe("board-facing gate helpers", () => {
  it("flags only an explicit false", async () => {
    expect(await agentLacksBoardFacingPermission(fakeDb({ interactions: { canCreateBoardFacingInteractions: false } }), "a")).toBe(true);
    expect(await agentLacksBoardFacingPermission(fakeDb({ interactions: {} }), "a")).toBe(false);
    expect(await agentLacksBoardFacingPermission(fakeDb({}), "a")).toBe(false);
  });
  it("approvals denial is a 403 telling the agent to open a CTO blocker card", () => {
    const err = boardFacingApprovalDenied() as { status: number; message: string };
    expect(err.status).toBe(403);
    expect(err.message).toContain("blocker card for the CTO");
  });
  it("does not reroute suggest_tasks or the CTO itself", () => {
    const cto = "22fa9c01-eee7-46e2-8730-63546ee3e0f8";
    expect(rerouteBoardFacingInteractionBody({ kind: "suggest_tasks" }, "x")).toEqual({ kind: "suggest_tasks" });
    expect(rerouteBoardFacingInteractionBody({ kind: "request_confirmation" }, cto)).toEqual({ kind: "request_confirmation" });
  });
  it("honours the env override", () => {
    const out = rerouteBoardFacingInteractionBody({ kind: "request_confirmation" }, "x",
      { PAPERCLIP_BOARD_FACING_REROUTE_AGENT_ID: "other" } as never);
    expect((out as { addresseeAgentId?: string }).addresseeAgentId).toBe("other");
  });
});
