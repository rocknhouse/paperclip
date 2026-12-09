import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues, issueThreadInteractions } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_input: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0, signal: null, timedOut: false, errorMessage: null,
    summary: "Answered the comment.", provider: "test", model: "test-model",
  })),
);
vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { assignedWorkContinuationDispatchBlock } from "../services/recovery/assigned-work-dispatch-gate.js";
import { legacyExecutionNeedsReconciliationWithEvidence } from "../services/legacy-execution-recovery.js";

// A person's wake that arrives while a scheduled disposition repair or
// assigned-work continuation holds the task is deferred behind it (PR #3: the
// two never share a run). The scheduled run's own dispatch check would drop it
// once it came due (up to 8 minutes later), and only then would the person's
// wake start. RNH-114 (2026-12-08) waited that long for an answer.
describe("scheduled run ahead of a deferred person wake", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("deferred-wake-release-"); db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "fixture-owner", name: "Fixture Owner", email: "fixture-owner@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
  }, 20_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sourceRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Release fixture", issuePrefix: `R${companyId.slice(0, 6)}`, defaultResponsibleUserId: "fixture-owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "fixture-owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Implement export", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy",
      contextSnapshot: { issueId }, livenessState: "blocked", finishedAt: new Date(Date.now() - 60_000), resultJson: { summary: "All done. Need approval. I will continue." } });
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const wakes = () => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    return { companyId, agentId, issueId, sourceRunId, runs, wakes };
  }

  /** Schedules attempt 2 of a disposition repair the way recovery does. */
  async function scheduleRepair(f: Awaited<ReturnType<typeof fixture>>) {
    const recovery = recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: targetAgentId, source: "automation", reason: opts?.reason, payload: opts?.payload, idempotencyKey: opts?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: targetAgentId, invocationSource: "automation", status: "queued", runtimeMode: "legacy", wakeupRequestId: wake.id, contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }),
    });
    await recovery.reconcileLegacyContinuation(f.sourceRunId);
    const first = (await f.runs()).find(r => r.id !== f.sourceRunId)!;
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(Date.now() - 30_000) }).where(eq(heartbeatRuns.id, first.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, first.wakeupRequestId!));
    await recovery.reconcileLegacyContinuation(first.id);
    const scheduled = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(scheduled.scheduledRetryAt!.getTime()).toBeGreaterThan(Date.now());
    return scheduled;
  }

  /** An assigned-work continuation waiting on a retry slot. */
  async function scheduleContinuation(f: Awaited<ReturnType<typeof fixture>>) {
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation", triggerDetail: "system",
      reason: "issue_continuation_needed", payload: { issueId: f.issueId }, status: "queued", requestedByActorType: "system" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "scheduled_retry", runtimeMode: "legacy", wakeupRequestId: wake.id, retryOfRunId: f.sourceRunId,
      scheduledRetryAt: new Date(Date.now() + 5 * 60_000), scheduledRetryAttempt: 1, scheduledRetryReason: "transient_failure",
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, source: "issue.assigned_work_invariant", wakeReason: "issue_continuation_needed", previousRunId: f.sourceRunId } }).returning();
    await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
    return run;
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Heartbeat = ReturnType<typeof heartbeatService>;

  async function personComments(f: Fixture, heartbeat: Heartbeat) {
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorUserId: "fixture-owner", body: "Use the CSV format." }).returning();
    await heartbeat.wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, commentId: comment.id, mutation: "comment" },
      requestedByActorType: "user", requestedByActorId: "fixture-owner",
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: comment.id, wakeCommentId: comment.id, source: "issue.comment", wakeReason: "issue_commented" },
    });
    return { key: "commentId", id: comment.id };
  }

  // The card's own wake never joins another run (an interaction receipt).
  async function personAcceptsCard(f: Fixture, heartbeat: Heartbeat) {
    const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation",
      status: "accepted", continuationPolicy: "wake_assignee_on_accept", resolvedByUserId: "fixture-owner", resolvedAt: new Date(),
      payload: { version: 1, prompt: "Ship the CSV export?" } }).returning();
    const wake = { issueId: f.issueId, interactionId: card.id, interactionKind: card.kind, interactionStatus: "accepted" };
    await heartbeat.wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { ...wake, mutation: "interaction" }, idempotencyKey: `interaction:${card.id}:accepted`,
      requestedByActorType: "user", requestedByActorId: "fixture-owner",
      contextSnapshot: { ...wake, taskId: f.issueId, wakeReason: "issue_commented", source: "issue.interaction" },
    });
    return { key: "interactionId", id: card.id };
  }

  it.each([
    { holder: "disposition repair", person: "comments", schedule: scheduleRepair, act: personComments, errorCode: "legacy_disposition_repair_suppressed" },
    { holder: "disposition repair", person: "accepts a card", schedule: scheduleRepair, act: personAcceptsCard, errorCode: "legacy_disposition_repair_suppressed" },
    { holder: "assigned-work continuation", person: "accepts a card", schedule: scheduleContinuation, act: personAcceptsCard, errorCode: "assigned_work_continuation_suppressed" },
  ])("drops a scheduled $holder at once when a person $person, and runs the person's wake", async ({ schedule, act, errorCode }) => {
    const f = await fixture();
    const scheduled = await schedule(f);
    const heartbeat = heartbeatService(db);
    mockAdapterExecute.mockClear();
    const input = await act(f, heartbeat);

    const held = (await f.runs()).find(r => r.id === scheduled.id)!;
    expect(held).toMatchObject({ status: "cancelled", errorCode });
    expect(held.resultJson?.cancellation).toMatchObject({ source: "control_plane", expected: true });
    const personWake = (await f.wakes()).find(w => (w.payload as Record<string, unknown> | null)?.[input.key] === input.id)!;
    expect(personWake.status).not.toBe("deferred_issue_execution");

    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const personRunId = (await f.wakes()).find(w => w.id === personWake.id)!.runId;
    const ran = (await f.runs()).find(r => r.id === personRunId)!;
    expect(ran.contextSnapshot).toMatchObject({ [input.key]: input.id });
    // The person's wake is the next turn. (The stub agent records no
    // disposition, so recovery may repair that run afterwards.)
    const invoked = mockAdapterExecute.mock.calls.map(([call]) => call.runId);
    expect(invoked[0]).toBe(personRunId);
    expect(invoked).not.toContain(scheduled.id);
    expect(ran.status).toBe("succeeded");
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue.status).not.toBe("blocked");
  });

  // A wake can still wait behind a scheduled repair when the repair comes
  // due: the early check above did not run (a restart between the deferral
  // and the check, or the check failed), or another path deferred the wake.
  // At its due time the repair is superseded because of that very wake (it is
  // an active execution path), so dropping the repair must start the wake. In
  // the 2026-12-09 e2e on e1a407c2d the wake still had no run 35 s after the
  // drop; only the assigned-work sweep picks such a task up, after 5 minutes.
  it.each([
    { via: "the due-time sweep", promote: (h: Heartbeat, due: Date, _issueId: string) => h.promoteDueScheduledRetries(due) },
    { via: "Retry now", promote: (h: Heartbeat, due: Date, issueId: string) => h.retryScheduledRetryNow({ issueId, now: due }) },
  ])("starts a wake still deferred behind a repair dropped by $via", async ({ promote }) => {
    const f = await fixture();
    const scheduled = await scheduleRepair(f);
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorUserId: "fixture-owner", body: "Use the CSV format." }).returning();
    const context = { issueId: f.issueId, taskId: f.issueId, commentId: comment.id, wakeCommentId: comment.id, source: "issue.comment", wakeReason: "issue_commented" };
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation", triggerDetail: "system",
      reason: "issue_commented", payload: { issueId: f.issueId, commentId: comment.id, mutation: "comment", _paperclipWakeContext: context },
      status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: "fixture-owner" }).returning();
    const heartbeat = heartbeatService(db);
    mockAdapterExecute.mockClear();
    await promote(heartbeat, new Date(scheduled.scheduledRetryAt!.getTime() + 1), f.issueId);

    expect((await f.runs()).find(r => r.id === scheduled.id)).toMatchObject({ status: "cancelled", errorCode: "issue_disposition_repair_superseded" });
    // Never admitted: the dropped repair holds nothing for reconciliation.
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, (await f.runs()).find(r => r.id === scheduled.id)!)).toBe(false);
    const promoted = (await f.wakes()).find(w => w.id === wake.id)!;
    expect(promoted.status).not.toBe("deferred_issue_execution");
    expect(promoted.runId).toBeTruthy();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const invoked = mockAdapterExecute.mock.calls.map(([call]) => call.runId);
    expect(invoked[0]).toBe(promoted.runId);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue.status).not.toBe("blocked");
  });

  it("keeps a continuation that a comment joined: it carries the comment", async () => {
    const f = await fixture();
    const scheduled = await scheduleContinuation(f);
    const input = await personComments(f, heartbeatService(db));
    const joined = (await f.runs()).find(r => r.id === scheduled.id)!;
    expect(joined.contextSnapshot).toMatchObject({ wakeCommentId: input.id });
    expect(await assignedWorkContinuationDispatchBlock(db, scheduled.id)).toBeNull();
  });

  // RNH-118 (2026-12-08): two continuations queued behind a card accept ran
  // after the agent had already set in_review with a new card pending.
  it.each([
    { state: "is still open with nothing pending", change: async () => {}, block: null },
    { state: "is in review", change: async (f: Fixture) => { await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId)); }, block: "recorded_disposition" },
    { state: "is done", change: async (f: Fixture) => { await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId)); }, block: "recorded_disposition" },
    { state: "is in review with a new card pending", change: async (f: Fixture) => {
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
      await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Merge?" } });
    }, block: "recorded_disposition" },
    { state: "waits on a pending card", change: async (f: Fixture) => {
      await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Merge?" } });
    }, block: "pending_interaction" },
    { state: "was reassigned", change: async (f: Fixture) => { await db.update(issues).set({ assigneeAgentId: null, assigneeUserId: "fixture-owner" }).where(eq(issues.id, f.issueId)); }, block: "owner_changed" },
    { state: "has a person's wake waiting", change: async (f: Fixture) => {
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation", reason: "issue_commented",
        payload: { issueId: f.issueId, commentId: randomUUID() }, status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: "fixture-owner" });
    }, block: "person_wake_pending" },
    { state: "has only a system wake waiting", change: async (f: Fixture) => {
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation", reason: "issue_checkpoint",
        payload: { issueId: f.issueId }, status: "deferred_issue_execution", requestedByActorType: "system" });
    }, block: null },
  ])("the dispatch check drops a queued continuation when the task $state: $block", async ({ change, block }) => {
    const f = await fixture();
    const run = await scheduleContinuation(f);
    await db.update(heartbeatRuns).set({ status: "queued", scheduledRetryAt: null }).where(eq(heartbeatRuns.id, run.id));
    await change(f);
    expect(await assignedWorkContinuationDispatchBlock(db, run.id)).toBe(block);
  });

  it.each([
    { state: "in review with a new card pending", status: "in_review", card: true, suppressed: true },
    { state: "still open", status: "todo", card: false, suppressed: false },
  ])("at dispatch, drops a queued continuation for a task $state", async ({ status, card, suppressed }) => {
    const f = await fixture();
    const run = await scheduleContinuation(f);
    await db.update(heartbeatRuns).set({ status: "queued", scheduledRetryAt: null }).where(eq(heartbeatRuns.id, run.id));
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    if (card) await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Merge?" } });
    const heartbeat = heartbeatService(db);
    mockAdapterExecute.mockClear();
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const after = (await f.runs()).find(r => r.id === run.id)!;
    const invoked = mockAdapterExecute.mock.calls.map(([call]) => call.runId);
    if (suppressed) {
      expect(after).toMatchObject({ status: "cancelled", errorCode: "assigned_work_continuation_suppressed" });
      expect(after.resultJson?.cancellation).toMatchObject({ source: "control_plane", expected: true });
      expect(invoked).not.toContain(run.id);
      // Proven never launched: no reconciliation hold blocks the task.
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, after)).toBe(false);
      expect((await f.wakes()).find(w => w.id === run.wakeupRequestId)?.status).toBe("skipped");
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(issue).toMatchObject({ status: "in_review", executionRunId: null });
    } else {
      expect(invoked).toContain(run.id);
    }
  });

  it.each([
    { shape: "a native run", patch: { runtimeMode: "native" } },
    { shape: "another source", patch: { contextSnapshot: { source: "issue.comment" } } },
    { shape: "a finished run", patch: { status: "succeeded" } },
    { shape: "a comment merged in", patch: { contextSnapshot: { wakeCommentIds: [randomUUID()] } } },
  ])("never drops $shape", async ({ patch }) => {
    const f = await fixture();
    const run = await scheduleContinuation(f);
    const { contextSnapshot, ...rest } = patch as { contextSnapshot?: Record<string, unknown> } & Record<string, unknown>;
    await db.update(heartbeatRuns).set({ ...rest, status: (rest.status as string | undefined) ?? "queued",
      ...(contextSnapshot ? { contextSnapshot: { ...(run.contextSnapshot as Record<string, unknown>), ...contextSnapshot } } : {}) })
      .where(eq(heartbeatRuns.id, run.id));
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
    expect(await assignedWorkContinuationDispatchBlock(db, run.id)).toBeNull();
  });
});
