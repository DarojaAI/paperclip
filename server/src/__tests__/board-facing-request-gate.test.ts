import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { BOARD_REQUEST_VETTING_AGENT_ENV, boardFacingRequestGate } from "../services/board-facing-request-gate.js";

describe("board-facing request gate (DAR-5281)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("board-facing-request-gate-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed(interactions: Record<string, boolean> | undefined, withManager = true) {
    const companyId = randomUUID(), cto = randomUUID(), manager = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Gate", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: cto, companyId, name: "CTO", adapterType: "process", status: "idle", permissions: {} },
      { id: manager, companyId, name: "Manager", adapterType: "process", status: "idle", permissions: {} },
    ]);
    await db.insert(agents).values({ id: agentId, companyId, name: "Pip", adapterType: "process", status: "idle",
      reportsTo: withManager ? manager : null, permissions: interactions ? { interactions } : {} });
    return { companyId, cto, manager, agentId };
  }

  it("leaves agents unrestricted by default", async () => {
    const f = await seed(undefined);
    expect(await boardFacingRequestGate(db, f.companyId, f.agentId, {})).toEqual({ restricted: false, vettingAgentId: null });
  });

  it("routes a restricted agent to the configured vetting agent before its manager", async () => {
    const f = await seed({ canCreateBoardFacingRequests: false });
    expect(await boardFacingRequestGate(db, f.companyId, f.agentId, { [BOARD_REQUEST_VETTING_AGENT_ENV]: f.cto }))
      .toEqual({ restricted: true, vettingAgentId: f.cto });
  });

  it("falls back to the manager, and to none for an unknown or foreign vetting agent", async () => {
    const f = await seed({ canCreateBoardFacingRequests: false });
    expect(await boardFacingRequestGate(db, f.companyId, f.agentId, {}))
      .toEqual({ restricted: true, vettingAgentId: f.manager });
    const lone = await seed({ canCreateBoardFacingRequests: false }, false);
    expect(await boardFacingRequestGate(db, lone.companyId, lone.agentId, { [BOARD_REQUEST_VETTING_AGENT_ENV]: f.cto }))
      .toEqual({ restricted: true, vettingAgentId: null });
  });
});
