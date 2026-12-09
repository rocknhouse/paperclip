import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";
import { readRunCancellation } from "./run-cancellation.js";
import { EXECUTION_RECONCILIATION_CAUSES } from "@paperclipai/shared";

export function isPreDispatchResourceWait(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const evidence = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && evidence?.providerWorkStarted === false &&
    (run.errorCode === "workspace_busy" && evidence.kind === "workspace_wait" ||
      run.errorCode === "agent_directory_busy" && evidence.kind === "agent_directory_wait" ||
      ["ai_connection_busy", "ai_connection_pool_exhausted", "provider_limit_wait"].includes(run.errorCode ?? "") &&
      evidence.kind === "ai_connection_wait");
}

export function isAgentDirectoryPreparationWait(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const evidence = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  const cancellation = run.resultJson?.cancellation as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && run.errorCode === "agent_directory_busy"
    && evidence?.kind === "agent_directory_wait" && evidence.providerWorkStarted === false
    && cancellation?.source === "control_plane" && cancellation.expected === true;
}

export function agentDirectoryPreparationWaitPredicate() {
  return sql`(${heartbeatRuns.runtimeMode} = 'legacy' and ${heartbeatRuns.status} = 'cancelled'
    and ${heartbeatRuns.errorCode} = 'agent_directory_busy'
    and ${heartbeatRuns.resultJson}#>>'{executionRecovery,kind}' = 'agent_directory_wait'
    and ${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}' = 'false'::jsonb
    and ${heartbeatRuns.resultJson}#>>'{cancellation,source}' = 'control_plane'
    and ${heartbeatRuns.resultJson}#>'{cancellation,expected}' = 'true'::jsonb)`;
}

/** The control plane cancels a run that is still waiting, for example a
 * scheduled retry superseded by a task change. This row check only selects a
 * candidate cheaply; `unclaimedControlPlaneCancellationPredicate` (with the
 * chain rule) plus `noRetainedExecutionPredicate` is the proof. */
export function isUnclaimedControlPlaneCancellationCandidate(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const cancellation = readRunCancellation(run.resultJson);
  return run.runtimeMode === "legacy" && run.status === "cancelled" && run.errorCode === "cancelled" &&
    cancellation?.source === "control_plane" && cancellation.expected && cancellation.initiator.type === "system";
}

/** A retry continues its chain, so its own missing execution evidence is not
 * enough. Terminalization records a reconciliation hold on any predecessor
 * whose outcome is unknown, and the scheduler refuses to retry such a run.
 * The chain is settled when the predecessor exists and carries no such hold
 * that is still effective or was superseded. A row with retry metadata whose
 * predecessor was deleted fails closed. Workspace-wait retries keep their own
 * proof (`isCancelledNativeStartup`). */
export function settledRetryPredecessorPredicate() {
  return sql`(case when ${heartbeatRuns.retryOfRunId} is null
    then ${heartbeatRuns.scheduledRetryAttempt} = 0 and ${heartbeatRuns.scheduledRetryReason} is null
    else coalesce(${heartbeatRuns.scheduledRetryReason}, '') <> 'workspace_busy'
      and exists (select 1 from heartbeat_runs predecessor
        where predecessor.company_id = ${heartbeatRuns.companyId} and predecessor.id = ${heartbeatRuns.retryOfRunId}
          and predecessor.agent_id = ${heartbeatRuns.agentId} and predecessor.finished_at is not null)
      and not exists (select 1 from ${issueRecoveryActions}
        where ${issueRecoveryActions.companyId} = ${heartbeatRuns.companyId}
          and coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')
            = ${heartbeatRuns.retryOfRunId}::text
          and (${effectiveReconciliationHoldPredicate()}
            -- A newer hold superseded this one; the predecessor's obligation was not settled.
            or (${inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES])}
              and ${issueRecoveryActions.status} = 'cancelled' and ${issueRecoveryActions.outcome} = 'cancelled')))
    end)`;
}

/** A reconciliation hold that still blocks execution: open, or resolved with
 * automatic replay blocked. Shared by the task blocker and the retry-chain proof. */
export function effectiveReconciliationHoldPredicate() {
  return and(
    inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES]),
    or(inArray(issueRecoveryActions.status, ["active", "escalated"]),
      sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`),
  )!;
}

/** SQL proof for `isUnclaimedControlPlaneCancellationCandidate`. Callers add
 * `noRetainedExecutionPredicate` for the run's own execution evidence. */
export function unclaimedControlPlaneCancellationPredicate() {
  return sql`(${heartbeatRuns.errorCode} = 'cancelled'
    and ${heartbeatRuns.resultJson}#>>'{cancellation,source}' = 'control_plane'
    and ${heartbeatRuns.resultJson}#>'{cancellation,expected}' = 'true'::jsonb
    and ${heartbeatRuns.resultJson}#>>'{cancellation,initiator,type}' = 'system'
    and ${settledRetryPredecessorPredicate()})`;
}

export function executionStartedEventPredicate() {
  return or(isNotNull(heartbeatRunEvents.sourceEventId), inArray(heartbeatRunEvents.eventType,
    ["adapter.invoke", PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED, "harness.ready", "session.started",
      "session.resumed", "session.updated", "turn.started", "provider.event", "provider.rpc_result", "tool.execution.started"]));
}

/** Error codes of the dispatch gates that cancel a legacy run after admission
 * and before adapter bootstrap: the disposition-repair gate and the
 * assigned-work continuation gate. */
export const DISPATCH_SUPPRESSED_ERROR_CODES: readonly string[] = [
  "legacy_disposition_repair_suppressed",
  "assigned_work_continuation_suppressed",
];

/** A legacy run a dispatch gate (disposition repair, assigned-work continuation) cancelled. That gate
 * cancels after admission but before the adapter is invoked, so the run never
 * had a provider process to stop. The error code only selects the case; the
 * proof is the absence of every process, session and execution-start record.
 * Without it, every later message waits for a stop record that can never be
 * written (`process_identity_missing`). */
export async function legacyDispatchSuppressedRunNeverLaunched(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "runtimeMode" | "status" | "errorCode" | "processPid" | "processGroupId" | "processStartedAt" |
  "nativeIssueId" | "nativeSessionId" | "runnerInstanceId" | "sessionIdAfter" | "resultJson">): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" ||
    !(DISPATCH_SUPPRESSED_ERROR_CODES.includes(run.errorCode ?? "") ||
      run.resultJson?.[SCHEDULED_RETRY_SUPPRESSED_KEY] === true)) return false;
  if (run.processPid || run.processGroupId || run.processStartedAt || run.nativeIssueId || run.nativeSessionId ||
    run.runnerInstanceId || run.sessionIdAfter) return false;
  const [started] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id), executionStartedEventPredicate(),
  )).limit(1);
  return !started;
}

/** Marks a scheduled retry the promotion gate dropped at its due time. */
export const SCHEDULED_RETRY_SUPPRESSED_KEY = "scheduledRetrySuppressed";

/** The result the scheduled-retry gate records when it drops a retry at its
 * due time. The run never left `scheduled_retry`, so it was never admitted or
 * launched. Without this the dropped run read as an unexplained legacy stop,
 * and the reconciliation hold kept a wake deferred behind it from starting
 * (the release drain stops at that hold). */
export function scheduledRetrySuppressedResult(reason: string, at: Date): Record<string, unknown> {
  return { ...dispatchSuppressedResult(reason, at), [SCHEDULED_RETRY_SUPPRESSED_KEY]: true };
}

/** The result the disposition-repair dispatch gate records when it cancels a
 * legacy run. The gate runs after admission but before adapter bootstrap, so
 * the stop is an expected control-plane decision and no provider work started.
 * Without this the run read as an unexplained stop (`source: unknown`,
 * `expected: false`), which held it for reconciliation and blocked the task. */
export function legacyDispositionRepairSuppressedResult(reason: string, at: Date): Record<string, unknown> {
  return dispatchSuppressedResult(`Disposition repair suppressed: ${reason}`, at);
}

/** The same record for the assigned-work continuation gate. */
export function assignedWorkContinuationSuppressedResult(reason: string, at: Date): Record<string, unknown> {
  return dispatchSuppressedResult(`Assigned-work continuation suppressed: ${reason}`, at);
}

function dispatchSuppressedResult(reason: string, at: Date): Record<string, unknown> {
  return {
    cancellation: { source: "control_plane", expected: true, initiator: { type: "system" },
      reason: reason.slice(0, 512), recordedAt: at.toISOString() },
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false, preparationSettledAt: at.toISOString() },
  };
}

/** Both dispatch cancellation policies require this same retained-evidence
 * proof. Each caller still owns its terminal status and admission receipt. */
export function noRetainedExecutionPredicate() {
  return and(
    isNull(heartbeatRuns.startedAt), isNull(heartbeatRuns.runtimeModeResolvedAt),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt),
    isNull(heartbeatRuns.nativeIssueId), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.sessionIdAfter),
    isNull(heartbeatRuns.controllerBootId), isNull(heartbeatRuns.controllerLeaseExpiresAt), isNull(heartbeatRuns.executionStage),
    sql`coalesce(${heartbeatRuns.resultJson}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'`,
    sql`coalesce(${heartbeatRuns.resultJson}->'workspaceRestoreRecovery'->>'schema', '') <> ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
    sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'remoteWorkspace', 'nativeWorkspaceFinalizationOwner', 'sessionCheckpoint'])`,
    sql`not exists (select 1 from ${nativeRunFinalizations}
      where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${environmentLeases}
      where ${environmentLeases.companyId} = ${heartbeatRuns.companyId} and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${heartbeatRunEvents}
      where ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())})`,
  );
}
