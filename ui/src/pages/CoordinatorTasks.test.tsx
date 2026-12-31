// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { Issue } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createIssue } from "../../storybook/fixtures/paperclipData";
import { CoordinatorTasks } from "./CoordinatorTasks";

const scope = vi.hoisted(() => ({ companyId: "company-a", userId: "user-a" }));
const noop = vi.hoisted(() => vi.fn());

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: scope.companyId }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: noop }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: noop }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: scope.userId, loaded: true }),
}));

it("remembers the layout after reloading and keeps it scoped to the viewer and organization", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (navigation: number) => act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter key={navigation} initialEntries={["/issues?view=all"]}>
          <TooltipProvider>
            <CoordinatorTasks />
          </TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const pressed = (label: string) => button(label).getAttribute("aria-pressed");

  try {
    await render(0);
    expect(pressed("List view")).toBe("true");
    await act(async () => button("Board view").click());
    expect(pressed("Board view")).toBe("true");
    await render(1);
    expect(pressed("Board view")).toBe("true");

    scope.companyId = "company-b";
    await render(1);
    expect(pressed("List view")).toBe("true");
    scope.companyId = "company-a";
    scope.userId = "user-b";
    await render(1);
    expect(pressed("List view")).toBe("true");
    scope.userId = "user-a";
    await render(1);
    expect(pressed("Board view")).toBe("true");

    await act(async () => button("List view").click());
    await render(2);
    expect(pressed("List view")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

describe("parents outside the loaded page", () => {
  const task = (number: number, parent: number | null, day: number, extra: Partial<Issue> = {}) => createIssue({
    id: `task-${number}`, identifier: `PAP-${number}`, issueNumber: number, title: `Task ${number}`,
    companyId: "company-a", parentId: parent === null ? null : `task-${parent}`,
    updatedAt: new Date(Date.UTC(2026, 0, day)), lastActivityAt: new Date(Date.UTC(2026, 0, day)), ...extra,
  });
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function open(search: string, pages: Issue[][], unloaded: Issue[], { failParents = false } = {}) {
    const byId = new Map(unloaded.map(issue => [issue.id, issue]));
    const state = { parentRequests: [] as string[][], failParents, holdParents: null as Promise<void> | null };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (!url.pathname.endsWith("/companies/company-a/issues")) return Response.json([]);
      const ids = url.searchParams.get("ids")?.split(",");
      if (!ids) return Response.json(pages[Number(url.searchParams.get("offset") ?? 0) / 200] ?? []);
      if (url.searchParams.get("view") !== "index") return Response.json([]);
      state.parentRequests.push(ids);
      if (state.holdParents) await state.holdParents;
      return state.failParents
        ? Response.json({ error: "Unavailable" }, { status: 400 })
        : Response.json(ids.flatMap(id => byId.get(id) ?? []));
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      client.clear();
      container.remove();
    });
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/issues?${search}`]}>
          <TooltipProvider><CoordinatorTasks /></TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ));
    const families = () => [...container.querySelectorAll('[aria-label$=" task group"]')]
      .map(group => [...new Set([...group.querySelectorAll("a[href]")].flatMap(link => link.getAttribute("href")!.match(/PAP-\d+/) ?? []))]);
    const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent === label)!;
    return { container, families, button, state };
  }

  it("shows a subtask under its whole parent chain, at the subtask's place in the list", async () => {
    const view = await open("view=all", [[task(9, 2, 20), task(8, null, 15)]], [task(2, 1, 3), task(1, null, 2)]);
    await vi.waitFor(() => expect(view.families()).toEqual([["PAP-1", "PAP-2", "PAP-9"], ["PAP-8"]]));
    expect(view.state.parentRequests).toEqual([["task-2"], ["task-1"]]);
  });

  it("keeps unread subtasks under their parents", async () => {
    const view = await open("view=unread", [[task(9, 2, 20)]], [task(2, null, 3)]);
    await vi.waitFor(() => expect(view.families()).toEqual([["PAP-2", "PAP-9"]]));
  });

  it.each(["view=all&q=Task", "view=all&workspaceId=workspace", "view=all&participantAgentId=agent", "view=archived"])(
    "does not add parents that %s leaves out", async search => {
      const view = await open(search, [[task(9, 2, 20)]], [task(2, null, 3)]);
      await vi.waitFor(() => expect(view.families()).toEqual([["PAP-9"]]));
      expect(view.state.parentRequests).toEqual([]);
    });

  it("keeps the list when parents fail to load, and retries", async () => {
    const view = await open("view=all", [[task(9, 2, 20)]], [task(2, null, 3)], { failParents: true });
    await vi.waitFor(() => expect(view.container.textContent).toContain("Some parent tasks couldn’t load."));
    expect(view.families()).toEqual([["PAP-9"]]);
    view.state.failParents = false;
    await act(async () => view.button("Retry").click());
    await vi.waitFor(() => expect(view.families()).toEqual([["PAP-2", "PAP-9"]]));
    expect(view.container.textContent).not.toContain("Some parent tasks couldn’t load.");
  });

  it("keeps families together while the next page looks up its parents", async () => {
    // 200 rows take most of waitFor's default second to render, and more on a busy machine.
    const slowRender = { timeout: 10_000 };
    const filler = Array.from({ length: 199 }, (_, index) => task(1000 + index, null, 10));
    const view = await open("view=all", [[task(9, 2, 20), ...filler], [task(7, 3, 9)]], [task(2, null, 3), task(3, null, 2)]);
    await vi.waitFor(() => expect(view.families()[0]).toEqual(["PAP-2", "PAP-9"]), slowRender);
    let release = () => {};
    view.state.holdParents = new Promise<void>(resolve => { release = resolve; });
    await act(async () => view.button("Load more tasks").click());
    await vi.waitFor(() => expect(view.state.parentRequests.at(-1)).toEqual(["task-2", "task-3"]), slowRender);
    expect(view.families()[0]).toEqual(["PAP-2", "PAP-9"]);
    await act(async () => release());
  }, 30_000);
});
