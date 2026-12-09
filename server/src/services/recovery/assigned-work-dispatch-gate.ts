import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { activeIssueInteractionCondition } from "../issue-question-context.js";

/** Context `source` of a continuation the assigned-work invariant queued. */
export const ASSIGNED_WORK_INVARIANT_SOURCE = "issue.assigned_work_invariant";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The run carries a person's input (a comment or a resolved card), merged
 * into its context or coalesced into it as another wake. Such a run is the
 * person's turn too and is never suppressed. */
async function carriesAnotherWake(db: Pick<Db, "select">, run: {
  id: string; companyId: string; wakeupRequestId: string | null; contextSnapshot: unknown;
}): Promise<boolean> {
  const context = record(run.contextSnapshot);
  if (text(context.wakeCommentId) || text(context.commentId) || text(context.interactionId) ||
    (Array.isArray(context.wakeCommentIds) && context.wakeCommentIds.length > 0)) return true;
  const [coalesced] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.runId, run.id),
    run.wakeupRequestId ? ne(agentWakeupRequests.id, run.wakeupRequestId) : undefined,
  )).limit(1);
  return Boolean(coalesced);
}

/**
 * An assigned-work continuation is queued when the sweep finds a task with
 * nobody working on it. By the time it is dispatched that may no longer be
 * true, and the run would be an extra agent turn (RNH-118, 2026-12-08: two
 * continuations queued behind a card accept ran after the agent had already
 * set `in_review` with a new card pending). Returns why the continuation is
 * no longer needed, or null to let it run:
 *
 * - `recorded_disposition`: the task left todo/in_progress (for example
 *   `in_review`, `blocked`, done), so its next step is recorded.
 * - `pending_interaction`: the task waits on a card or question.
 * - `person_wake_pending`: a person's own wake for the task (a comment, an
 *   answer or an accepted card) waits to run; it carries the next turn.
 * - `owner_changed` / `missing_issue`: the continuation's target is gone.
 *
 * A continuation that carries a person's input is never suppressed.
 */
export async function assignedWorkContinuationDispatchBlock(
  db: Pick<Db, "select">,
  runId: string,
): Promise<string | null> {
  const [run] = await db.select({
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    status: heartbeatRuns.status, runtimeMode: heartbeatRuns.runtimeMode,
    wakeupRequestId: heartbeatRuns.wakeupRequestId, contextSnapshot: heartbeatRuns.contextSnapshot,
  }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).limit(1);
  if (!run || run.runtimeMode === "native") return null;
  const context = record(run.contextSnapshot);
  if (context.source !== ASSIGNED_WORK_INVARIANT_SOURCE) return null;
  if (!["queued", "running", "scheduled_retry"].includes(run.status)) return null;
  const issueId = text(context.issueId) ?? text(context.taskId);
  if (!issueId) return null;
  if (await carriesAnotherWake(db, run)) return null;
  const [issue] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId }).from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId))).limit(1);
  if (!issue) return "missing_issue";
  if (issue.assigneeAgentId !== run.agentId || issue.assigneeUserId) return "owner_changed";
  if (!["todo", "in_progress"].includes(issue.status)) return "recorded_disposition";
  const [pending] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, run.companyId), eq(issueThreadInteractions.issueId, issueId),
    eq(issueThreadInteractions.status, "pending"), activeIssueInteractionCondition(),
  )).limit(1);
  if (pending) return "pending_interaction";
  const [personWake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
    inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    run.wakeupRequestId ? ne(agentWakeupRequests.id, run.wakeupRequestId) : undefined,
    or(eq(agentWakeupRequests.requestedByActorType, "user"),
      sql`${agentWakeupRequests.payload} ? 'interactionId'`,
      sql`${agentWakeupRequests.payload} ? 'commentId'`),
  )).limit(1);
  if (personWake) return "person_wake_pending";
  return null;
}
