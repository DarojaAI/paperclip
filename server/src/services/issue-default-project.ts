import { eq } from "drizzle-orm";
import { companies } from "@paperclipai/db";

type MaybeId = string | null | undefined;

/**
 * The company `defaultProjectId` applies only to issues that have no project,
 * no parent (a parented issue inherits the parent's project instead), and are
 * not private, chat or channel issues.
 */
export function shouldApplyDefaultProject(input: {
  projectId: MaybeId;
  parentId?: MaybeId;
  inheritFromIssueId?: MaybeId;
  visibility?: string | null;
  conversationAgentId?: MaybeId;
  channelId?: MaybeId;
}): boolean {
  if (input.projectId) return false;
  if (input.parentId || input.inheritFromIssueId) return false;
  if (input.visibility === "private") return false;
  if (input.conversationAgentId || input.channelId) return false;
  return true;
}

export async function getCompanyDefaultProjectId(
  db: { select: (...args: any[]) => any },
  companyId: string,
): Promise<string | null> {
  const rows = await db
    .select({ defaultProjectId: companies.defaultProjectId })
    .from(companies)
    .where(eq(companies.id, companyId));
  return rows[0]?.defaultProjectId ?? null;
}
