import { and, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { issueComments, issueThreadInteractions, type Db } from "@paperclipai/db";

/**
 * How long a person's action owns the task's next turn before disposition
 * repair may treat the task as stranded again. The action's own wake is
 * normally recorded within milliseconds; the window only has to cover that.
 */
export const PERSON_FOLLOW_UP_GRACE_MS = 120_000;

/**
 * A person commented on the task, or answered, accepted or rejected one of its
 * cards, after the given run finished. That action moves the task (for example
 * an accepted card sets it to `todo`) and wakes the assignee itself, but the
 * two writes are separate commits. A recovery pass that reads between them
 * sees a `todo` task whose latest run succeeded with no queued wake, and
 * schedules a disposition repair of a run that did record a disposition (the
 * card the person just resolved). Until the grace window ends, the person's
 * action owns the next turn. After it, an unanswered task is repairable again.
 */
export async function hasRecentPersonFollowUp(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; after: Date; now?: Date },
): Promise<boolean> {
  const since = new Date((input.now ?? new Date()).getTime() - PERSON_FOLLOW_UP_GRACE_MS);
  const after = input.after.getTime() > since.getTime() ? input.after : since;
  const [comment] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId),
    isNotNull(issueComments.authorUserId), isNull(issueComments.deletedAt),
    gt(issueComments.createdAt, after),
  )).limit(1);
  if (comment) return true;
  const [resolution] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.issueId, input.issueId),
    isNotNull(issueThreadInteractions.resolvedByUserId), isNotNull(issueThreadInteractions.resolvedAt),
    // A card that never wakes the assignee leaves the next turn to recovery.
    ne(issueThreadInteractions.continuationPolicy, "none"),
    sql`${issueThreadInteractions.resolvedAt} > ${after.toISOString()}::timestamptz`,
  )).limit(1);
  return Boolean(resolution);
}
