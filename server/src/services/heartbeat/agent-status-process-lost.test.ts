import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createHeartbeatAgentStatus } from "./agent-status.js";
import { runControlPostgresSupport, setupRunControlDatabase } from "./__tests__/run-control-fixtures.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../local-service-supervisor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../local-service-supervisor.js")>(),
  terminateLocalService: vi.fn(async () => undefined),
}));

describe.skipIf(!runControlPostgresSupport.supported)("clearProcessLostErrors (DAR-4004)", () => {
  let db: Db;
  const { fixture } = setupRunControlDatabase("paperclip-agent-status-process-lost", value => { db = value; });
  const status = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0].status;

  it("returns an errored agent to idle when its last run was reaped as process_lost", async () => {
    const { company, agent } = await fixture();
    await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "failed",
      errorCode: "process_lost", error: "Process lost -- server may have restarted", finishedAt: new Date(), runtimeMode: "legacy" });
    await db.update(agents).set({ status: "error", errorReason: "Process lost" }).where(eq(agents.id, agent.id));
    expect(await createHeartbeatAgentStatus(db).clearProcessLostErrors(() => new Set())).toContain(agent.id);
    expect(await status(agent.id)).toBe("idle");
  });

  it("leaves an agent in error when its last run failed for another reason", async () => {
    const { company, agent } = await fixture();
    await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "failed",
      errorCode: "adapter_failed", finishedAt: new Date(), runtimeMode: "legacy" });
    await db.update(agents).set({ status: "error" }).where(eq(agents.id, agent.id));
    await createHeartbeatAgentStatus(db).clearProcessLostErrors(() => new Set());
    expect(await status(agent.id)).toBe("error");
  });

  it("leaves an agent in error while it still has a running run", async () => {
    const { company, agent } = await fixture();
    await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "running", runtimeMode: "legacy" });
    await db.update(agents).set({ status: "error" }).where(eq(agents.id, agent.id));
    await createHeartbeatAgentStatus(db).clearProcessLostErrors(() => new Set());
    expect(await status(agent.id)).toBe("error");
  });
});
