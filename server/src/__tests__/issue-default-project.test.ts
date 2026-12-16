import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { companies, createDb, issues, projects } from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { shouldApplyDefaultProject } from "../services/issue-default-project.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

describe("shouldApplyDefaultProject", () => {
  it("applies only to project-less, parent-less, open, non-chat issues", () => {
    expect(shouldApplyDefaultProject({ projectId: null })).toBe(true);
    expect(shouldApplyDefaultProject({ projectId: "p" })).toBe(false);
    expect(shouldApplyDefaultProject({ projectId: null, parentId: "x" })).toBe(false);
    expect(shouldApplyDefaultProject({ projectId: null, visibility: "private" })).toBe(false);
    expect(shouldApplyDefaultProject({ projectId: null, channelId: "c" })).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("company defaultProjectId", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const defaultProjectId = randomUUID();
  const otherProjectId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-default-project-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
    await db.insert(companies).values({
      id: companyId, name: "DP", issuePrefix: "DPJ", requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values([
      { id: defaultProjectId, companyId, name: "Default", status: "in_progress" },
      { id: otherProjectId, companyId, name: "Other", status: "in_progress" },
    ]);
    await db.update(companies).set({ defaultProjectId }).where(eq(companies.id, companyId));
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const base = { description: null, status: "todo" as const, priority: "medium" as const };

  it("POST default applies when no project and no parent", async () => {
    const issue = await svc.create(companyId, { ...base, title: "no project" });
    expect(issue.projectId).toBe(defaultProjectId);
  });

  it("keeps an explicit project", async () => {
    const issue = await svc.create(companyId, { ...base, title: "explicit", projectId: otherProjectId });
    expect(issue.projectId).toBe(otherProjectId);
  });

  it("PATCH projectId null applies the default", async () => {
    const issue = await svc.create(companyId, { ...base, title: "moved", projectId: otherProjectId });
    const updated = await svc.update(issue.id, { projectId: null });
    expect(updated?.projectId).toBe(defaultProjectId);
  });

  it("routine-created issues get the default", async () => {
    const issue = await svc.create(companyId, {
      ...base, title: "routine run", originKind: "routine_execution", projectId: null,
    });
    expect(issue.projectId).toBe(defaultProjectId);
  });

  it("a parented subtask keeps the parent's project, not the default", async () => {
    const parent = await svc.create(companyId, { ...base, title: "parent", projectId: otherProjectId });
    const child = await svc.create(companyId, {
      ...base, title: "child", parentId: parent.id, projectId: parent.projectId,
    });
    expect(child.projectId).toBe(otherProjectId);
    const [row] = await db.select().from(issues).where(eq(issues.id, child.id));
    expect(row?.projectId).toBe(otherProjectId);
  });

  it("a parented subtask of a project-less parent is not given the default", async () => {
    await db.update(companies).set({ defaultProjectId: null }).where(eq(companies.id, companyId));
    const parent = await svc.create(companyId, { ...base, title: "bare parent" });
    await db.update(companies).set({ defaultProjectId }).where(eq(companies.id, companyId));
    const child = await svc.create(companyId, { ...base, title: "bare child", parentId: parent.id });
    expect(child.projectId).toBeNull();
  });
});
