import { and, eq, sql } from "drizzle-orm";
import { issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

/**
 * An answer that released a held failed run starts the todo task that release
 * left behind. The authority is the committed admission receipt for this exact
 * run and answer, and only while the task is unchanged since that admission.
 * A task still blocked is not covered: the agent's own blocking question has its
 * own proof, and every other block stays.
 */
export async function readReleasedAnswerWait(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; agentId: string; runId: string; interactionId: unknown },
): Promise<boolean> {
  const interactionId = typeof input.interactionId === "string" ? input.interactionId : null;
  if (!interactionId || !isUuidLike(interactionId)) return false;
  const [row] = await db
    .select({ id: issues.id })
    .from(issueRecoveryActions)
    .innerJoin(issues, and(
      eq(issues.id, issueRecoveryActions.sourceIssueId),
      eq(issues.companyId, issueRecoveryActions.companyId),
    ))
    .where(and(
      eq(issueRecoveryActions.companyId, input.companyId),
      eq(issueRecoveryActions.sourceIssueId, input.issueId),
      sql`${issueRecoveryActions.evidence}#>>'{explicitUserContinuation,runId}' = ${input.runId}`,
      sql`${issueRecoveryActions.evidence}#>>'{explicitUserContinuation,interactionId}' = ${interactionId}`,
      sql`${issueRecoveryActions.evidence}#>>'{explicitUserContinuation,issueStatusVersion}' = ${issues.statusVersion}::text`,
      eq(issues.status, "todo"),
      eq(issues.assigneeAgentId, input.agentId),
    ))
    .limit(1);
  return Boolean(row);
}
