import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { issueService } from "../services/issues.ts";
import { agentBlockingQuestionState } from "../services/blocked-question-answer.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Continued with the answer.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// RNH-114 and RNH-118 (2026-12-08): a legacy agent asked a question card and,
// in the same run, set its task to blocked through the issue API. Legacy runs
// write no status decision, so the answer's continuation was cancelled as
// issue_not_in_progress and the owner had to set the task to todo and repeat
// the answer as a comment.
describeEmbeddedPostgres("an answer to a legacy agent's own question continues the task it blocked on", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const userId = "legacy-question-user";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-legacy-blocked-question-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({ id: userId, name: "Board", email: "board@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
  }, 30_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), askingRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Legacy question fixture",
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Deploy to prod", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: userId, statusVersion: 1 });
    await db.insert(heartbeatRuns).values({ id: askingRunId, companyId, agentId, status: "succeeded",
      runtimeMode: "legacy", invocationSource: "assignment", triggerDetail: "system",
      contextSnapshot: { issueId }, finishedAt: new Date() });
    const [question] = await db.insert(issueThreadInteractions).values({ companyId, issueId,
      createdByAgentId: agentId, sourceRunId: askingRunId, kind: "ask_user_questions", status: "pending",
      continuationPolicy: "wake_assignee", title: "Which target?",
      payload: { version: 1, questions: [{ id: "target", prompt: "Which target?", selectionMode: "single",
        options: [{ id: "dev", label: "dev" }, { id: "prod", label: "prod" }] }] },
    }).returning();
    return { companyId, agentId, issueId, askingRunId, question: question! };
  }

  /** What the issue PATCH writes when an agent run sets its task to blocked. */
  async function block(input: { companyId: string; issueId: string; actorType: "agent" | "user"; actorId: string;
    runId: string | null }) {
    const [before] = await db.select().from(issues).where(eq(issues.id, input.issueId));
    const statusVersion = Number(before!.statusVersion) + 1;
    await db.update(issues).set({ status: "blocked", statusVersion, blockedTransitionAt: new Date() })
      .where(eq(issues.id, input.issueId));
    await db.insert(activityLog).values({ companyId: input.companyId, actorType: input.actorType, actorId: input.actorId,
      action: "issue.updated", entityType: "issue", entityId: input.issueId,
      agentId: input.actorType === "agent" ? input.actorId : null, runId: input.runId,
      details: { source: "comment", status: "blocked", changes: { status: { from: before!.status, to: "blocked" },
        statusVersion: { from: Number(before!.statusVersion), to: statusVersion } } } });
  }

  async function answer(question: typeof issueThreadInteractions.$inferSelect) {
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedByUserId: userId, resolvedAt: new Date(),
      result: { version: 1, answers: [{ questionId: "target", optionIds: ["prod"] }] } })
      .where(eq(issueThreadInteractions.id, question.id));
  }

  function answerContext(issueId: string, questionId: string) {
    return { issueId, mutation: "interaction", interactionId: questionId, interactionKind: "ask_user_questions",
      interactionStatus: "answered", interactionResolvedAt: new Date().toISOString(), wakeReason: "issue_commented" };
  }

  async function deliverAnswer(input: { agentId: string; issueId: string; questionId: string }) {
    const context = answerContext(input.issueId, input.questionId);
    const run = await heartbeat.wakeup(input.agentId, { source: "automation", triggerDetail: "system",
      reason: "issue_commented", payload: context, contextSnapshot: context,
      requestedByActorType: "user", requestedByActorId: userId });
    await heartbeat.drainActiveRunExecutions();
    return run ? (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]! : null;
  }

  it("delivers the answer when the run that asked also blocked the task", async () => {
    mockAdapterExecute.mockClear();
    const f = await seed();
    await block({ companyId: f.companyId, issueId: f.issueId, actorType: "agent", actorId: f.agentId, runId: f.askingRunId });
    await answer(f.question);
    const run = await deliverAnswer({ agentId: f.agentId, issueId: f.issueId, questionId: f.question.id });
    expect({ status: run?.status, errorCode: run?.errorCode ?? null, error: run?.error ?? null })
      .toEqual({ status: "succeeded", errorCode: null, error: null });
    expect(mockAdapterExecute).toHaveBeenCalled();
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue!.status).not.toBe("blocked");
    expect(issue!.blockedTransitionAt).toBeNull();
  }, 60_000);

  it("keeps cancelling the answer when a person blocked the task after the agent", async () => {
    mockAdapterExecute.mockClear();
    const f = await seed();
    await block({ companyId: f.companyId, issueId: f.issueId, actorType: "agent", actorId: f.agentId, runId: f.askingRunId });
    await db.update(issues).set({ status: "in_review", statusVersion: 3 }).where(eq(issues.id, f.issueId));
    await block({ companyId: f.companyId, issueId: f.issueId, actorType: "user", actorId: userId, runId: null });
    await answer(f.question);
    const run = await deliverAnswer({ agentId: f.agentId, issueId: f.issueId, questionId: f.question.id });
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 60_000);

  it("keeps cancelling the answer when another run of the agent blocked the task", async () => {
    mockAdapterExecute.mockClear();
    const f = await seed();
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: otherRunId, companyId: f.companyId, agentId: f.agentId,
      status: "succeeded", runtimeMode: "legacy", invocationSource: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: f.issueId }, finishedAt: new Date() });
    await block({ companyId: f.companyId, issueId: f.issueId, actorType: "agent", actorId: f.agentId, runId: otherRunId });
    await answer(f.question);
    const run = await deliverAnswer({ agentId: f.agentId, issueId: f.issueId, questionId: f.question.id });
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 60_000);

  it("keeps cancelling the answer when the asking run was native", async () => {
    const f = await seed();
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: f.issueId })
      .where(eq(heartbeatRuns.id, f.askingRunId));
    await block({ companyId: f.companyId, issueId: f.issueId, actorType: "agent", actorId: f.agentId, runId: f.askingRunId });
    await answer(f.question);
    expect(await agentBlockingQuestionState(db, { companyId: f.companyId, issueId: f.issueId, agentId: f.agentId,
      context: answerContext(f.issueId, f.question.id) })).toBeNull();
  }, 60_000);

  it("does not check out a task whose verified legacy block changed before checkout", async () => {
    const f = await seed();
    await block({ companyId: f.companyId, issueId: f.issueId, actorType: "agent", actorId: f.agentId, runId: f.askingRunId });
    await answer(f.question);
    const blockedState = await agentBlockingQuestionState(db, { companyId: f.companyId, issueId: f.issueId,
      agentId: f.agentId, context: answerContext(f.issueId, f.question.id) });
    expect(blockedState).toEqual({ lastStatusDecisionId: null, statusVersion: 2 });
    await db.update(issues).set({ status: "in_review", statusVersion: 3 }).where(eq(issues.id, f.issueId));
    await db.update(issues).set({ status: "blocked", statusVersion: 4 }).where(eq(issues.id, f.issueId));
    await expect(issueService(db).checkout(f.issueId, f.agentId, ["in_progress", "in_review", "blocked"], null,
      { blockedState: blockedState! })).rejects.toThrow();
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]).toMatchObject({ status: "blocked" });
  }, 60_000);
});
