// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { RoutineRunVariablesDialog, type RoutineRunDialogSubmitData } from "./RoutineRunVariablesDialog";

const mockIssuesList = vi.fn();

vi.mock("../api/issues", () => ({
  issuesApi: { list: (...args: unknown[]) => mockIssuesList(...args) },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: vi.fn().mockResolvedValue({ enableIsolatedWorkspaces: false }) },
}));

vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({
  useWorkspaceIsolationControls: () => ({ visible: false }),
}));

const agent = { id: "agent-1", name: "Orchestrator", role: "general", title: null, status: "idle" } as unknown as Agent;

describe("RoutineRunVariablesDialog parent task", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockIssuesList.mockResolvedValue([
      { id: "issue-2", identifier: "RNH-2", title: "Other task", conversationAgentId: null },
      { id: "chat-1", identifier: "RNH-3", title: "A chat", conversationAgentId: "agent-1" },
    ]);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function renderDialog(props: { defaultParentIssue?: { id: string; identifier: string; title: string } | null }) {
    const onSubmit = vi.fn<(data: RoutineRunDialogSubmitData) => void>();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RoutineRunVariablesDialog
            open
            onOpenChange={() => {}}
            companyId="company-1"
            routineName="PR review"
            projects={[]}
            agents={[agent]}
            defaultAssigneeAgentId="agent-1"
            variables={[]}
            isPending={false}
            onSubmit={onSubmit}
            {...props}
          />
        </QueryClientProvider>,
      );
    });
    await act(async () => { await Promise.resolve(); });
    return onSubmit;
  }

  function runButton() {
    return [...document.querySelectorAll("button")].find((button) => button.textContent === "Run routine")!;
  }

  it("preselects the task the run was started from and sends it as the parent", async () => {
    const onSubmit = await renderDialog({ defaultParentIssue: { id: "issue-1", identifier: "RNH-1", title: "Fix the alert" } });

    const trigger = document.querySelector('[data-testid="routine-run-parent-issue"]');
    expect(trigger?.textContent).toContain("RNH-1 Fix the alert");

    await act(async () => { runButton().click(); });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ parentIssueId: "issue-1", assigneeAgentId: "agent-1" });
  });

  it("sends no parent when none is chosen", async () => {
    const onSubmit = await renderDialog({});

    expect(document.querySelector('[data-testid="routine-run-parent-issue"]')?.textContent).toContain("No parent task");
    await act(async () => { runButton().click(); });

    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty("parentIssueId");
  });
});
