import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { visibleIssueCondition } from "./issue-visibility.js";

/**
 * An agent may not close a task while work under it is parked in Backlog.
 * Paperclip never wakes Backlog tasks, so a parent closed over them leaves
 * them forgotten. The agent asks the board instead (RULES.md, Parked
 * subtasks): one request_confirmation naming the parked tasks, task in_review.
 * A human "No" on that card means "finish anyway"; a "Yes" means "unpark",
 * so the tasks must leave Backlog before the task can close.
 */

type Queryable = Pick<Db, "select" | "execute">;

export interface ParkedDescendant {
  id: string;
  identifier: string | null;
  updatedAt: Date;
}

export interface ParkedSubtasksState {
  parked: ParkedDescendant[];
  /** Parked tasks not covered by a human "finish anyway" answer. Empty = may close. */
  blocking: ParkedDescendant[];
}

export const PARKED_SUBTASKS_CODE = "parked_subtasks";

/** Visible Backlog tasks anywhere under `issueId` (any depth, the task itself excluded). */
export async function findParkedDescendants(db: Queryable, issue: { id: string; companyId: string }): Promise<ParkedDescendant[]> {
  const tree = await db.execute<{ id: string }>(sql`
    WITH RECURSIVE issue_tree(id) AS (
      SELECT child.id
      FROM ${issues} child
      WHERE child.company_id = ${issue.companyId}
        AND child.parent_id = ${issue.id}
      UNION
      SELECT child.id
      FROM ${issues} child
      JOIN issue_tree parent ON child.parent_id = parent.id
      WHERE child.company_id = ${issue.companyId}
    )
    SELECT id FROM issue_tree
  `);
  const ids = Array.from(tree, row => row.id).filter(id => id !== issue.id);
  if (ids.length === 0) return [];
  return db.select({ id: issues.id, identifier: issues.identifier, updatedAt: issues.updatedAt })
    .from(issues)
    .where(and(eq(issues.companyId, issue.companyId), inArray(issues.id, ids), eq(issues.status, "backlog"), visibleIssueCondition()))
    .orderBy(issues.identifier, issues.id);
}

function parkedLabel(task: ParkedDescendant) {
  return task.identifier ?? task.id;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-token match, so "RNH-58" is not found inside "RNH-582". */
export function namesIdentifier(text: string, label: string) {
  return new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(label)}(?![A-Za-z0-9_])`, "i").test(text);
}

/**
 * Reads which parked tasks still block an agent from closing the task. A
 * request_confirmation on the task exempts them all only when an
 * authenticated human rejected it (same human test as the required quality
 * review), it was created after every parked task last changed, and its text
 * names every parked task.
 */
export async function readParkedSubtasks(db: Queryable, issue: { id: string; companyId: string }): Promise<ParkedSubtasksState> {
  const parked = await findParkedDescendants(db, issue);
  if (parked.length === 0) return { parked, blocking: [] };
  const newest = parked.reduce((latest, task) => task.updatedAt > latest ? task.updatedAt : latest, parked[0]!.updatedAt);
  const cards = await db.select({
    title: issueThreadInteractions.title,
    summary: issueThreadInteractions.summary,
    payload: issueThreadInteractions.payload,
    result: issueThreadInteractions.result,
  }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, issue.companyId),
    eq(issueThreadInteractions.issueId, issue.id),
    eq(issueThreadInteractions.kind, "request_confirmation"),
    eq(issueThreadInteractions.status, "rejected"),
    isNotNull(issueThreadInteractions.resolvedByUserId),
    isNull(issueThreadInteractions.resolvedByAgentId),
    gt(issueThreadInteractions.createdAt, newest),
  )).orderBy(desc(issueThreadInteractions.createdAt)).limit(20);
  const exempt = cards.some(card => {
    if ((card.result as { outcome?: unknown } | null)?.outcome !== "rejected") return false;
    const text = [card.title ?? "", card.summary ?? "", JSON.stringify(card.payload ?? {})].join("\n");
    return parked.every(task => namesIdentifier(text, parkedLabel(task)));
  });
  return { parked, blocking: exempt ? [] : parked };
}

export function parkedLabels(tasks: ParkedDescendant[]) {
  return tasks.map(parkedLabel);
}

/** The text an agent is given: which tasks are parked and what to do instead of Done. */
export function parkedSubtasksMessage(labels: string[]) {
  return `${labels.join(", ")} ${labels.length === 1 ? "is" : "are"} in Backlog. Post the unpark card on this task and set it in_review (RULES.md, Parked subtasks).`;
}

/** Only agents are held; board users and system actors may always close. */
export function isAgentOnlyActor(actor: { actorAgentId?: string | null; actorUserId?: string | null }) {
  return Boolean(actor.actorAgentId) && !actor.actorUserId;
}

export async function assertNoParkedSubtasksOnDone(db: Queryable, input: {
  issue: { id: string; companyId: string };
  actorAgentId?: string | null;
  actorUserId?: string | null;
}) {
  if (!isAgentOnlyActor(input)) return;
  const { blocking } = await readParkedSubtasks(db, input.issue);
  if (blocking.length === 0) return;
  const labels = parkedLabels(blocking);
  throw conflict(parkedSubtasksMessage(labels), { code: PARKED_SUBTASKS_CODE, parked: labels });
}
