import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@/lib/router";
import { routinesApi } from "../api/routines";
import { agentsApi } from "../api/agents";
import { describeError } from "../api/errors";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { queryKeys } from "../lib/queryKeys";
import { useToastActions } from "../context/ToastContext";
import { InlineEntitySelector, type InlineEntityOption } from "./InlineEntitySelector";
import {
  RoutineRunVariablesDialog,
  type RoutineRunDialogSubmitData,
  type RoutineRunParentIssue,
} from "./RoutineRunVariablesDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * Starts a routine for a task: pick the routine, fill in its run settings, and
 * the run's task is created under this task (its origin).
 */
export function RunRoutineForTaskDialog({
  open,
  onOpenChange,
  companyId,
  issue,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  issue: RoutineRunParentIssue;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [routineId, setRoutineId] = useState("");
  const [configuring, setConfiguring] = useState(false);

  const { data: routines } = useQuery({
    queryKey: queryKeys.routines.list(companyId),
    queryFn: () => routinesApi.list(companyId),
    enabled: open,
  });
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: open,
  });
  const { data: projects } = useQuery({ ...companyProjectsQuery(companyId, { includeArchived: true }), enabled: open });

  const activeRoutines = useMemo(
    () => (routines ?? []).filter((routine) => routine.status === "active"),
    [routines],
  );
  const routineOptions = useMemo<InlineEntityOption[]>(
    () => activeRoutines.map((routine) => ({ id: routine.id, label: routine.title, searchText: routine.title })),
    [activeRoutines],
  );
  const routine = activeRoutines.find((entry) => entry.id === routineId) ?? null;

  const close = () => {
    setConfiguring(false);
    setRoutineId("");
    onOpenChange(false);
  };

  const runRoutine = useMutation({
    mutationFn: ({ id, data }: { id: string; data: RoutineRunDialogSubmitData }) => routinesApi.run(id, {
      ...(data.variables && Object.keys(data.variables).length > 0 ? { variables: data.variables } : {}),
      ...(data.assigneeAgentId !== undefined ? { assigneeAgentId: data.assigneeAgentId } : {}),
      ...(data.projectId !== undefined ? { projectId: data.projectId } : {}),
      ...(data.parentIssueId ? { parentIssueId: data.parentIssueId } : {}),
      ...(data.executionWorkspaceId !== undefined ? { executionWorkspaceId: data.executionWorkspaceId } : {}),
      ...(data.executionWorkspacePreference !== undefined
        ? { executionWorkspacePreference: data.executionWorkspacePreference }
        : {}),
      ...(data.executionWorkspaceSettings !== undefined
        ? { executionWorkspaceSettings: data.executionWorkspaceSettings }
        : {}),
    }),
    onSuccess: async (run) => {
      close();
      await queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
      if (run.linkedIssueId) navigate(`/issues/${run.linkedIssueId}`);
    },
    onError: (error) => {
      pushToast({
        title: "Routine run failed",
        body: describeError(error, { action: "start the routine run" }).body,
        tone: "error",
      });
    },
  });

  if (configuring && routine) {
    return (
      <RoutineRunVariablesDialog
        open={open}
        onOpenChange={(next) => { if (!next) close(); }}
        companyId={companyId}
        routineName={routine.title}
        agents={agents ?? []}
        projects={projects ?? []}
        defaultProjectId={routine.projectId ?? null}
        defaultAssigneeAgentId={routine.assigneeAgentId ?? null}
        variables={routine.variables ?? []}
        defaultParentIssue={issue}
        isPending={runRoutine.isPending}
        onSubmit={(data) => runRoutine.mutate({ id: routine.id, data })}
      />
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Run a routine for this task</DialogTitle>
          <DialogDescription>
            The run's task is created under {issue.identifier ?? "this task"}.
          </DialogDescription>
        </DialogHeader>
        <InlineEntitySelector
          value={routineId}
          options={routineOptions}
          placeholder="Routine"
          noneLabel="Choose a routine"
          hideNone
          searchPlaceholder="Search routines..."
          emptyMessage="No active routines."
          disablePortal
          openOnFocus={false}
          triggerTestId="run-routine-for-task-picker"
          onChange={(id) => setRoutineId(id)}
          renderTriggerValue={(option) =>
            option ? <span className="truncate">{option.label}</span> : <span className="text-muted-foreground">Choose a routine</span>
          }
        />
        <DialogFooter>
          <Button variant="ghost" onClick={close}>Cancel</Button>
          <Button disabled={!routine} onClick={() => setConfiguring(true)}>Next</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
