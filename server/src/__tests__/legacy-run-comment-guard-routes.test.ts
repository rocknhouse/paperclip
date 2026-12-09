import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issueThreadInteractions, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { TASK_HISTORY_READ_EVENT } from "../services/queued-comment-delivery.js";

// RNH-114 (2026-12-08): a person commented while a legacy run was working.
// The run's question card was refused as newer_comment_not_delivered, and a
// legacy run had no way to show it had seen the comment, so every retry in
// that run was refused too.
describe("legacy run newer-comment guard", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-legacy-comment-guard-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Guard", issuePrefix: "GRD",
      defaultResponsibleUserId: "board-user", requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer",
      adapterType: "claude_local", status: "active" });
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await database?.cleanup(); });

  let issueNumber = 0;
  async function fixture() {
    const issueId = randomUUID(), runId = randomUUID();
    issueNumber += 1;
    await db.insert(issues).values({ id: issueId, companyId, title: "Deploy apps", identifier: `GRD-${issueNumber}`,
      issueNumber, status: "in_progress", assigneeAgentId: agentId });
    const startedAt = new Date(Date.now() - 60_000);
    // A legacy run: its wake context lists the comments it was given (none).
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation",
      status: "running", runtimeMode: "legacy", createdAt: startedAt, startedAt,
      contextSnapshot: { issueId, paperclipWake: { comments: [] } } });
    const [comment] = await db.insert(issueComments).values({ companyId, issueId, authorType: "user",
      authorUserId: "board-user", body: "Use the C1 plan, not C2.",
      createdAt: new Date(Date.now() - 30_000), updatedAt: new Date(Date.now() - 30_000) }).returning();
    return { issueId, runId, commentId: comment.id };
  }
  function app(runId: string) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => {
      req.actor = { type: "agent", companyId, agentId, runId, source: "agent_jwt",
        onBehalfOfUserId: null, onBehalfOfMemberships: [] } as unknown as Express.Request["actor"];
      next();
    });
    instance.use("/api", issueRoutes(db, {} as never));
    instance.use(errorHandler);
    return instance;
  }
  const question = {
    kind: "ask_user_questions",
    continuationPolicy: "wake_assignee",
    payload: { version: 1, questions: [{ id: "target", prompt: "Deploy to prod?", selectionMode: "single",
      options: [{ id: "prod", label: "Prod" }, { id: "dev", label: "Dev" }] }] },
  };
  const ask = (runId: string, issueId: string) =>
    request(app(runId)).post(`/api/issues/${issueId}/interactions`).send(question);
  const pendingQuestions = (issueId: string) => db.select().from(issueThreadInteractions)
    .where(and(eq(issueThreadInteractions.issueId, issueId), eq(issueThreadInteractions.status, "pending")));

  it("returns the missing comment in the refusal, and the run's next ask is accepted", async () => {
    const f = await fixture();
    const refused = await ask(f.runId, f.issueId);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details ?? refused.body).toMatchObject({
      reason: "newer_comment_not_delivered",
      commentIds: [f.commentId],
      comments: [expect.objectContaining({ id: f.commentId, body: "Use the C1 plan, not C2.", authorUserId: "board-user" })],
    });
    expect(await pendingQuestions(f.issueId)).toHaveLength(0);

    const retried = await ask(f.runId, f.issueId);
    expect(retried.status, JSON.stringify(retried.body)).toBe(201);
    expect(await pendingQuestions(f.issueId)).toHaveLength(1);
  });

  it("accepts the question once the run has read the comments", async () => {
    const f = await fixture();
    const read = await request(app(f.runId)).get(`/api/issues/${f.issueId}/comments`);
    expect(read.status).toBe(200);
    expect(read.body.map((comment: { id: string }) => comment.id)).toContain(f.commentId);
    const events = await db.select().from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.eventType, TASK_HISTORY_READ_EVENT)));
    expect(events).toHaveLength(1);

    const asked = await ask(f.runId, f.issueId);
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
  });

  it("still refuses when the comment was edited after the run read it", async () => {
    const f = await fixture();
    expect((await request(app(f.runId)).get(`/api/issues/${f.issueId}/comments`)).status).toBe(200);
    await db.update(issueComments).set({ body: "Use C2 after all.", updatedAt: new Date() })
      .where(eq(issueComments.id, f.commentId));
    const refused = await ask(f.runId, f.issueId);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details ?? refused.body).toMatchObject({
      comments: [expect.objectContaining({ id: f.commentId, body: "Use C2 after all." })],
    });
  });

  it("does not count a read by a run that is not working on the task", async () => {
    const f = await fixture();
    const other = await fixture();
    // The other run reads this task's comments; that read is not this run's.
    expect((await request(app(other.runId)).get(`/api/issues/${f.issueId}/comments`)).status).toBe(200);
    const finished = randomUUID();
    await db.insert(heartbeatRuns).values({ id: finished, companyId, agentId, invocationSource: "automation",
      status: "succeeded", runtimeMode: "legacy", contextSnapshot: { issueId: f.issueId } });
    expect((await request(app(finished)).get(`/api/issues/${f.issueId}/comments`)).status).toBe(200);
    expect(await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.eventType, TASK_HISTORY_READ_EVENT))
      .then(rows => rows.filter(row => row.runId === other.runId || row.runId === finished))).toHaveLength(0);
    expect((await ask(f.runId, f.issueId)).status).toBe(409);
  });
});
