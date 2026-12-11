// A task held by an older failed run must still be releasable by Retry, and by
// answering a question the held run asked (seen live as ROC-176 on 2026-12-05).
import { randomUUID } from "node:crypto";
import os from "node:os";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companyMemberships, companies, completionContracts, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns,
  issueComments, issueRecoveryActions, issueThreadInteractions, issues, nativeRunFinalizations, nativeRunResults,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase, getEmbeddedPostgresTestSupport } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { PROCESS_IDENTITY_RECORDED } from "./native-process-start-events.js";
import { buildExecutionContinuation } from "./execution-continuation.js";
import { heartbeatService } from "./heartbeat.js";
import { PAPERCLIP_HARNESS_CHECKOUT_KEY } from "./heartbeat/run-preparation.js";
import { requestTaskRetry } from "./task-retry.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { remoteTerminationReceipt } from "./remote-execution-termination.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("a task held by an older failed run", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("held-task-continuation-");
    db = createDb(database.connectionString);
  }, 180_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  type Shape = { kind: "claude" | "ssh"; later: boolean; settled?: boolean; proven?: boolean; status?: string };
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  async function seed(shape: Shape) {
    const native = shape.kind === "ssh";
    const processStartedAt = ago(58);
    const proven = shape.proven ?? true;
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const failedRunId = randomUUID(), succeededRunId = randomUUID();
    const oldCommentId = randomUUID(), interactionId = randomUUID(), contractId = randomUUID(), resultId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Held task", defaultResponsibleUserId: "board",
      issuePrefix: `H${companyId.replaceAll("-", "")}` });
    await db.insert(authUsers).values({ id: "board", name: "Board", email: "board@example.test",
      emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer",
      adapterType: native ? "paperclip_runner" : "claude_local", status: "idle",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Ship", status: shape.status ?? "blocked", assigneeAgentId: agentId,
      responsibleUserId: "board", ...(shape.status && shape.status !== "blocked" ? {} : { blockedTransitionAt: ago(30) }) });
    await db.insert(issueComments).values({ id: oldCommentId, companyId, issueId, authorType: "user",
      authorUserId: "board", body: "do the work", createdAt: ago(60) });
    const how = native ? { runtimeMode: "native", driverKind: "codex_app_server", runnerInstanceId: randomUUID() }
      : { runtimeMode: "legacy", processPid: proven ? 999999 : process.pid, processStartedAt };
    await db.insert(heartbeatRuns).values({ id: failedRunId, companyId, agentId,
      ...(native ? { nativeIssueId: issueId } : {}), ...how, status: "failed",
      errorCode: native ? "native_provider_terminal_failed" : "process_lost",
      contextSnapshot: { issueId, wakeCommentId: oldCommentId, wakeCommentIds: [oldCommentId] },
      createdAt: ago(59), startedAt: ago(58), finishedAt: ago(30) });
    // The launch record that lets a saved wake resume once the process is gone.
    if (!native) await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId: failedRunId, seq: 1,
      eventType: PROCESS_IDENTITY_RECORDED, payload: { targetKind: "local", hostname: os.hostname(),
        processPid: proven ? 999999 : process.pid, processGroupId: null,
        processStartedAt: processStartedAt.toISOString() } });
    if (native) await db.insert(nativeRunFinalizations).values({ runId: failedRunId, companyId, issueId,
      phase: "terminal_failure", attempt: 1 });
    const cause = native ? "native_provider_terminal_failed" : "legacy_execution_requires_reconciliation";
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause, fingerprint: failedRunId, status: shape.settled ? "resolved" : "active",
      ...(shape.settled ? { outcome: "blocked" } : {}), nextAction: "Inspect the failed run.",
      evidence: { runId: failedRunId, ...(shape.settled ? { automaticRecovery: { runId: failedRunId, replay: "blocked",
        policy: "preserve_without_replay_v1", actionOutcome: "unknown" } } : {}) } });
    const lease = async (runId: string) => (await db.insert(environmentLeases).values({ companyId,
      heartbeatRunId: runId, ...(native ? { provider: "ssh", providerLeaseId: `ssh://runner@host:22/work/${runId}`,
        status: "failed", metadata: { driver: "ssh" } } : { provider: "local", providerLeaseId: runId,
        status: "released", metadata: { driver: "local" } }),
      leasePolicy: "ephemeral", releasedAt: ago(30) }).returning())[0]!;
    const failedLease = await lease(failedRunId);
    if (native && proven) {
      const receipt = remoteTerminationReceipt(failedLease, { providerLeaseId: failedLease.providerLeaseId, state: "stopped" });
      await db.update(environmentLeases).set({ cleanupStatus: "success",
        metadata: { ...failedLease.metadata, remoteExecutionTermination: receipt } }).where(eq(environmentLeases.id, failedLease.id));
    }
    await db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId,
      kind: "ask_user_questions", status: "answered", continuationPolicy: "wake_assignee",
      sourceRunId: failedRunId, createdByAgentId: agentId, resolvedByUserId: "board",
      createdAt: ago(45), resolvedAt: ago(1), updatedAt: ago(1),
      payload: { version: 1, questions: [{ id: "q1", prompt: "Which branch?", selectionMode: "single",
        options: [{ id: "a", label: "A" }] }] },
      result: { version: 1, answers: [{ questionId: "q1", optionIds: ["a"] }] } });
    if (shape.later) {
      if (native) await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
        schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
        completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal", contractJson: {},
        canonicalSha256: contractId, createdByActorType: "system", createdByActorId: "test" });
      await db.insert(heartbeatRuns).values({ id: succeededRunId, companyId, agentId,
        ...(native ? { nativeIssueId: issueId, runtimeMode: "native", driverKind: "acpx_runtime",
          runnerInstanceId: randomUUID(), completionContractId: contractId } : { runtimeMode: "legacy" }),
        status: "succeeded", contextSnapshot: { issueId }, createdAt: ago(20), startedAt: ago(19), finishedAt: ago(10) });
      if (native) {
        await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId: succeededRunId,
          completionContractId: contractId, serverFingerprint: resultId, schemaStatus: "accepted",
          canonicalSha256: resultId, resultJson: { terminal: { runTerminalState: "succeeded" } } });
        await db.insert(nativeRunFinalizations).values({ runId: succeededRunId, companyId, issueId,
          phase: "committed", resultId, attempt: 1 });
      }
      await lease(succeededRunId);
    }
    // Another running row for this agent keeps any new successor queued, so no adapter starts.
    const [occupant] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning();
    return { companyId, agentId, issueId, failedRunId, succeededRunId, oldCommentId, interactionId, failedLease, occupant: occupant!.id };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const queuedRuns = (f: Fixture) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "queued")));
  const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;
  const wakes = (f: Fixture) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
  const held = (f: Fixture) => getExecutionBlocker(db, f.companyId, f.issueId);
  const waitReason = (wake: { payload: unknown }) => (wake.payload as any)?.executionWait?.reason;
  async function sweep(f: Fixture) {
    await db.update(agentWakeupRequests).set({ updatedAt: new Date(0) }).where(and(
      eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
    await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
  }
  const retry = (f: Fixture) => requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId,
    actorId: "board", actorSource: "local_implicit", observedRunId: f.succeededRunId, idempotencyKey: randomUUID() });
  /** The wake question-response-delivery.ts sends for an answered question. */
  function answer(f: Fixture, options: { sourceComment?: boolean; actorId?: string } = {}) {
    const comment = options.sourceComment === false ? {} :
      { wakeCommentId: f.oldCommentId, wakeCommentIds: [f.oldCommentId] };
    const shared = { issueId: f.issueId, interactionId: f.interactionId, interactionKind: "ask_user_questions",
      interactionStatus: "answered", mutation: "interaction", sourceRunId: f.failedRunId,
      sourceCommentId: options.sourceComment === false ? null : f.oldCommentId,
      externalChatContinuation: false, ...comment };
    return heartbeatService(db).wakeup(f.agentId, { source: "automation", triggerDetail: "system",
      reason: "issue_commented", payload: shared, idempotencyKey: `question-response:${f.interactionId}`,
      requestedByActorType: "user", requestedByActorId: options.actorId ?? "board",
      contextSnapshot: { ...shared, taskId: f.issueId, wakeReason: "issue_commented", source: "issue.interaction.respond" } });
  }
  async function claim(f: Fixture, runId: string) {
    await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId: f.companyId, runId,
      expectedStatus: "queued", now: new Date() });
    return readRun(runId);
  }
  const dispatchContext = (f: Fixture, run: typeof heartbeatRuns.$inferSelect) => buildExecutionContinuation({ db,
    companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: run.contextSnapshot!, runId: run.id,
    summary: null, exposeLowTrustRaw: false });
  /** Lets the agent start the queued run for real. No provider is installed here, so it fails later. */
  async function start(f: Fixture, runId: string) {
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, f.occupant));
    await heartbeatService(db).resumeQueuedRuns();
    await vi.waitFor(async () => expect(["queued", "running"]).not.toContain((await readRun(runId)).status),
      { timeout: 45_000, interval: 100 });
    return readRun(runId);
  }
  const shapes = [["claude", false], ["claude", true], ["ssh", false], ["ssh", true]] as const;

  describe("Retry while the latest run succeeded", () => {
    it.each(shapes)("releases the older failed run (%s, settled hold: %s)", async (kind, settled) => {
      const f = await seed({ kind, later: true, settled });
      expect(await held(f)).toMatchObject({ runId: f.failedRunId });
      const receipt = await retry(f);
      expect(receipt).toMatchObject({ accepted: true, observedRunId: f.succeededRunId });
      await sweep(f);
      const runs = await queuedRuns(f);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.contextSnapshot).toMatchObject({ previousRunId: f.failedRunId, forceFreshSession: true,
        explicitUserContinuation: { previousRunId: f.failedRunId, retriedRunId: f.succeededRunId, commentId: null } });
      expect(await held(f)).toBeNull();
      expect((await wakes(f)).find(w => w.id === receipt.requestId)).toMatchObject({ status: "coalesced", runId: runs[0]!.id,
        payload: { taskRetry: { sourceRunId: f.succeededRunId } } });
      await expect(dispatchContext(f, runs[0]!)).resolves.toMatchObject({ companyId: f.companyId });
      expect(await claim(f, runs[0]!.id)).toMatchObject({ status: "queued" });
    });

    it.each(["claude", "ssh"] as const)("starts the released %s run for real", async kind => {
      const f = await seed({ kind, later: true });
      await retry(f);
      await sweep(f);
      const [run] = await queuedRuns(f);
      const finished = await start(f, run!.id);
      expect(["issue_not_in_progress", "continuation_user_authorization_missing", "execution_reconciliation_required"])
        .not.toContain(finished.errorCode);
      expect(finished.startedAt).not.toBeNull();
    });

    it("keeps waiting while the previous process still runs", async () => {
      const f = await seed({ kind: "claude", later: true, proven: false });
      await retry(f);
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
      expect((await wakes(f)).map(waitReason)).toContain("process_running");
    });

    it("keeps waiting until the remote environment has stopped", async () => {
      const f = await seed({ kind: "ssh", later: true, proven: false });
      await retry(f);
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect((await wakes(f)).map(waitReason)).toContain("remote_cleanup");
      const receipt = remoteTerminationReceipt(f.failedLease, { providerLeaseId: f.failedLease.providerLeaseId, state: "stopped" });
      await db.update(environmentLeases).set({ cleanupStatus: "success",
        metadata: { ...f.failedLease.metadata, remoteExecutionTermination: receipt } })
        .where(eq(environmentLeases.id, f.failedLease.id));
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(1);
    });

    it("does not release a failed run the user had stopped", async () => {
      const f = await seed({ kind: "claude", later: true });
      await db.update(heartbeatRuns).set({ resultJson: { cancellation: { source: "operator", expected: true,
        initiator: { type: "user", id: "board" }, reason: "Stopped", recordedAt: new Date(Date.now() - 31 * 60_000).toISOString() } } })
        .where(eq(heartbeatRuns.id, f.failedRunId));
      await retry(f);
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
      expect((await wakes(f)).map(waitReason)).toContain("held_run_not_retryable");
    });

    it.each(["cancelled", "interrupted"])("does not release a %s held run", async status => {
      const f = await seed({ kind: "claude", later: true });
      await db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, f.failedRunId));
      await retry(f);
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
      expect((await wakes(f)).map(waitReason)).toContain("held_run_not_retryable");
    });

    it("keeps waiting while the retried success still has to be cleaned up", async () => {
      const f = await seed({ kind: "claude", later: true });
      await db.update(environmentLeases).set({ releasedAt: null, status: "active" })
        .where(eq(environmentLeases.heartbeatRunId, f.succeededRunId));
      await retry(f);
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
      expect((await wakes(f)).map(waitReason)).toContain("cleanup_pending");
    });

    it("refuses at dispatch when the receipt names another retried run", async () => {
      const f = await seed({ kind: "claude", later: true });
      await retry(f);
      await sweep(f);
      const [run] = await queuedRuns(f);
      expect(run).toBeDefined();
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, f.companyId));
      for (const retriedRunId of [randomUUID(), f.failedRunId, undefined]) {
        await db.update(issueRecoveryActions).set({ evidence: { ...action!.evidence, explicitUserContinuation: {
          ...(action!.evidence.explicitUserContinuation as object), retriedRunId } } })
          .where(eq(issueRecoveryActions.id, action!.id));
        await expect(dispatchContext(f, run!)).rejects.toThrow("continuation_user_authorization_missing");
      }
    });
  });

  describe("answer to a question the held run asked", () => {
    it.each(shapes)("continues with the answer (%s, settled hold: %s)", async (kind, settled) => {
      const f = await seed({ kind, later: false, settled });
      await answer(f);
      const runs = await queuedRuns(f);
      expect(runs).toHaveLength(1);
      const context = runs[0]!.contextSnapshot!;
      expect(context).toMatchObject({ previousRunId: f.failedRunId, forceFreshSession: true,
        interactionId: f.interactionId, interactionStatus: "answered",
        explicitUserContinuation: { previousRunId: f.failedRunId, commentId: null, interactionId: f.interactionId } });
      // The comment the failed run already read is not delivered again as new input.
      expect(context.wakeCommentId).toBeUndefined();
      expect(context.wakeCommentIds).toBeUndefined();
      expect(await held(f)).toBeNull();
      const envelope = await dispatchContext(f, runs[0]!);
      expect(envelope.trigger.interactionId).toBe(f.interactionId);
      expect(envelope.humanResponses).toMatchObject([{ id: f.interactionId, status: "answered",
        result: { answers: [{ questionId: "q1", optionIds: ["a"] }] } }]);
      expect(await claim(f, runs[0]!.id)).toMatchObject({ status: "queued" });
    });

    it.each([["claude", "blocked"], ["claude", "todo"], ["claude", "in_progress"], ["ssh", "blocked"]] as const)(
      "starts the answer run for real (%s, %s task)", async (kind, status) => {
        const f = await seed({ kind, later: false, status });
        await answer(f);
        const [run] = await queuedRuns(f);
        expect(run).toBeDefined();
        const finished = await start(f, run!.id);
        expect(["issue_not_in_progress", "continuation_user_authorization_missing", "execution_reconciliation_required"])
          .not.toContain(finished.errorCode);
        expect(finished.startedAt).not.toBeNull();
        expect(finished.contextSnapshot).toMatchObject({ [PAPERCLIP_HARNESS_CHECKOUT_KEY]: true });
      });

    it("does not start the answer run once someone parks the task again", async () => {
      const f = await seed({ kind: "claude", later: false });
      await answer(f);
      const [run] = await queuedRuns(f);
      expect(run).toBeDefined();
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(task!.status).toBe("todo");
      await db.update(issues).set({ status: "blocked", statusVersion: sql`${issues.statusVersion} + 1` })
        .where(eq(issues.id, f.issueId));
      expect(await claim(f, run!.id)).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    });

    it("keeps a task a person set to blocked, until it is moved back", async () => {
      const f = await seed({ kind: "claude", later: false });
      await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: "board",
        action: "issue.updated", entityType: "issue", entityId: f.issueId, details: { status: "blocked" } });
      await db.update(issues).set({ blockedTransitionAt: new Date() }).where(eq(issues.id, f.issueId));
      await answer(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
      expect((await wakes(f)).map(waitReason)).toContain("task_parked");
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      const [parked] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(parked).toMatchObject({ status: "blocked" });
      await db.update(issues).set({ status: "todo", blockedTransitionAt: null }).where(eq(issues.id, f.issueId));
      await sweep(f);
      const [run] = await queuedRuns(f);
      expect(run).toBeDefined();
      expect(await claim(f, run!.id)).toMatchObject({ status: "queued" });
    });

    it("keeps an answer with no source comment on a task a person set to blocked", async () => {
      const f = await seed({ kind: "claude", later: false, status: "blocked" });
      await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: "board",
        action: "issue.updated", entityType: "issue", entityId: f.issueId, details: { status: "blocked" } });
      await db.update(issues).set({ blockedTransitionAt: new Date() }).where(eq(issues.id, f.issueId));
      await answer(f, { sourceComment: false });
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
      expect((await wakes(f)).map(waitReason)).toContain("task_parked");
    });

    it("keeps a backlog task parked", async () => {
      const f = await seed({ kind: "claude", later: false, status: "backlog" });
      await answer(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
    });

    it("starts on the block the agent set while asking", async () => {
      const f = await seed({ kind: "claude", later: false });
      const [task] = await db.update(issues).set({ blockedTransitionAt: new Date(Date.now() - 44 * 60_000) })
        .where(eq(issues.id, f.issueId)).returning();
      await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.agentId,
        agentId: f.agentId, runId: f.failedRunId, action: "issue.updated", entityType: "issue", entityId: f.issueId,
        createdAt: new Date(Date.now() - 44 * 60_000),
        details: { changes: { status: { to: "blocked" }, statusVersion: { to: Number(task!.statusVersion) } } } });
      await answer(f);
      const [run] = await queuedRuns(f);
      expect(run).toBeDefined();
      const finished = await start(f, run!.id);
      expect(finished.errorCode).not.toBe("issue_not_in_progress");
      expect(finished.startedAt).not.toBeNull();
    });

    it("also releases when the answer has no source comment", async () => {
      const f = await seed({ kind: "claude", later: false });
      await answer(f, { sourceComment: false });
      const [run] = await queuedRuns(f);
      expect(run).toBeDefined();
      const finished = await start(f, run!.id);
      expect(finished.errorCode).not.toBe("issue_not_in_progress");
      expect(finished.startedAt).not.toBeNull();
    });

    it.each(["claude", "ssh"] as const)("delivers a saved %s answer once the previous execution has stopped", async kind => {
      const f = await seed({ kind, later: false, proven: false });
      await answer(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect((await wakes(f)).map(waitReason)).toContain(kind === "ssh" ? "remote_cleanup" : "process_running");
      if (kind === "ssh") {
        const receipt = remoteTerminationReceipt(f.failedLease, { providerLeaseId: f.failedLease.providerLeaseId, state: "stopped" });
        await db.update(environmentLeases).set({ cleanupStatus: "success",
          metadata: { ...f.failedLease.metadata, remoteExecutionTermination: receipt } })
          .where(eq(environmentLeases.id, f.failedLease.id));
      } else {
        await db.update(heartbeatRuns).set({ processPid: 999999 }).where(eq(heartbeatRuns.id, f.failedRunId));
        const [launch] = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.failedRunId));
        await db.update(heartbeatRunEvents).set({ payload: { ...launch!.payload, processPid: 999999 } })
          .where(eq(heartbeatRunEvents.runId, f.failedRunId));
      }
      await sweep(f);
      await sweep(f);
      const runs = await queuedRuns(f);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.contextSnapshot).toMatchObject({ previousRunId: f.failedRunId,
        explicitUserContinuation: { interactionId: f.interactionId } });
      expect(runs[0]!.contextSnapshot!.wakeCommentId).toBeUndefined();
    });

    it.each(["answered_before_stop", "other_user", "agent_resolved", "other_kind", "already_delivered",
      "second_question_pending", "other_agents_question"])("stays held: %s", async state => {
      const f = await seed({ kind: "claude", later: false });
      const update = (values: Partial<typeof issueThreadInteractions.$inferInsert>) =>
        db.update(issueThreadInteractions).set(values).where(eq(issueThreadInteractions.id, f.interactionId));
      if (state === "answered_before_stop") await update({ resolvedAt: new Date(Date.now() - 40 * 60_000) });
      if (state === "other_user") await update({ resolvedByUserId: "another" });
      if (state === "agent_resolved") await update({ resolvedByUserId: null, resolvedByAgentId: f.agentId });
      if (state === "other_kind") await update({ kind: "request_confirmation" });
      if (state === "already_delivered") await db.insert(heartbeatRuns).values({ companyId: f.companyId,
        agentId: f.agentId, status: "succeeded", createdAt: new Date(Date.now() - 50 * 60_000),
        startedAt: new Date(Date.now() - 50 * 60_000),
        contextSnapshot: { issueId: f.issueId, interactionId: f.interactionId, interactionStatus: "answered" } });
      if (state === "second_question_pending") await db.insert(issueThreadInteractions).values({ companyId: f.companyId,
        issueId: f.issueId, kind: "ask_user_questions", status: "pending", createdByAgentId: f.agentId,
        payload: { version: 1, questions: [] } });
      if (state === "other_agents_question") {
        const [other] = await db.insert(agents).values({ companyId: f.companyId, name: "Other", role: "engineer",
          adapterType: "claude_local", status: "idle" }).returning();
        await update({ createdByAgentId: other!.id });
      }
      await answer(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      await sweep(f);
      expect(await queuedRuns(f)).toHaveLength(0);
      expect(await held(f)).not.toBeNull();
    });
  });
});
