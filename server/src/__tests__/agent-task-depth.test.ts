import { afterEach, describe, expect, it } from "vitest";
import { MAX_AGENT_TASK_HIERARCHY_DEPTH } from "@paperclipai/shared";
import {
  AGENT_TASK_MAX_DEPTH_ENV,
  agentTaskMaxDepth,
  parseAgentTaskMaxDepth,
  setAgentTaskMaxDepthForTests,
} from "../services/agent-task-depth.ts";
import { placeTaskParent, planParentChange, type ParentChainRow } from "../services/issue-hierarchy.ts";

/** A chain from the requested parent (depth `length`) up to its root. */
function chainOf(length: number): ParentChainRow[] {
  return Array.from({ length }, (_, index) => {
    const depth = length - index;
    return {
      id: `d${depth}`,
      identifier: `T-${depth}`,
      parentId: depth > 1 ? `d${depth - 1}` : null,
      conversationAgentId: null,
      executionPolicy: null,
    };
  });
}

describe("agent task depth setting", () => {
  const saved = process.env[AGENT_TASK_MAX_DEPTH_ENV];
  afterEach(() => {
    setAgentTaskMaxDepthForTests(null);
    if (saved === undefined) delete process.env[AGENT_TASK_MAX_DEPTH_ENV];
    else process.env[AGENT_TASK_MAX_DEPTH_ENV] = saved;
  });

  it("defaults to the shared constant when unset or empty", () => {
    expect(parseAgentTaskMaxDepth(undefined)).toBe(MAX_AGENT_TASK_HIERARCHY_DEPTH);
    expect(parseAgentTaskMaxDepth("")).toBe(MAX_AGENT_TASK_HIERARCHY_DEPTH);
    expect(parseAgentTaskMaxDepth("  ")).toBe(MAX_AGENT_TASK_HIERARCHY_DEPTH);
  });

  it("accepts whole numbers from 2 to 64", () => {
    expect(parseAgentTaskMaxDepth("2")).toBe(2);
    expect(parseAgentTaskMaxDepth(" 10 ")).toBe(10);
    expect(parseAgentTaskMaxDepth("64")).toBe(64);
  });

  it.each(["1", "0", "65", "-3", "2.5", "ten", "1e2"])("rejects %s", (raw) => {
    expect(() => parseAgentTaskMaxDepth(raw)).toThrow(AGENT_TASK_MAX_DEPTH_ENV);
  });

  it("reads the environment, and the test override wins", () => {
    process.env[AGENT_TASK_MAX_DEPTH_ENV] = "7";
    expect(agentTaskMaxDepth()).toBe(7);
    setAgentTaskMaxDepthForTests(3);
    expect(agentTaskMaxDepth()).toBe(3);
  });
});

describe("placeTaskParent with a depth limit", () => {
  it("keeps the requested parent while the new task fits", () => {
    for (let length = 1; length <= 3; length += 1) {
      expect(placeTaskParent(chainOf(length), "flatten", 4)).toEqual({ effectiveParentId: `d${length}`, adjustment: null });
    }
  });

  it("places a task past the limit under the deepest ancestor that fits", () => {
    const placement = placeTaskParent(chainOf(4), "flatten", 4);
    expect(placement.effectiveParentId).toBe("d3");
    expect(placement.adjustment).toMatchObject({
      reason: "max_agent_depth",
      applied: true,
      requestedParent: { id: "d4", identifier: "T-4" },
      effectiveParent: { id: "d3", identifier: "T-3" },
    });
    expect(placeTaskParent(chainOf(6), "flatten", 4).effectiveParentId).toBe("d3");
  });

  it("matches the two-level behavior at the default limit", () => {
    expect(placeTaskParent(chainOf(1), "flatten", 2).effectiveParentId).toBe("d1");
    expect(placeTaskParent(chainOf(2), "flatten", 2).effectiveParentId).toBe("d1");
    expect(placeTaskParent(chainOf(5), "flatten", 2).effectiveParentId).toBe("d1");
  });

  it("never limits allow_nested", () => {
    expect(placeTaskParent(chainOf(9), "allow_nested", 2)).toEqual({ effectiveParentId: "d9", adjustment: null });
  });
});

describe("planParentChange with a depth limit", () => {
  const existing = { parentId: null };
  const current = null;

  it("applies a move when the whole subtree fits", () => {
    expect(planParentChange(existing, chainOf(2), "d2", 1, current, "flatten", 4)).toEqual({ parentId: "d2", adjustment: null });
    expect(planParentChange(existing, chainOf(3), "d3", 0, current, "flatten", 4)).toEqual({ parentId: "d3", adjustment: null });
  });

  it("skips a move whose subtree would go past the limit", () => {
    const plan = planParentChange(existing, chainOf(3), "d3", 1, current, "flatten", 4);
    expect(plan.parentId).toBeUndefined();
    expect(plan.adjustment).toMatchObject({ reason: "has_children", applied: false });
  });

  it("places a childless move past the limit beside the requested parent", () => {
    const plan = planParentChange(existing, chainOf(4), "d4", 0, current, "flatten", 4);
    expect(plan.parentId).toBe("d3");
    expect(plan.adjustment).toMatchObject({ reason: "max_agent_depth", applied: true });
  });

  it("matches the two-level behavior at the default limit", () => {
    expect(planParentChange(existing, chainOf(1), "d1", 0, current, "flatten", 2)).toEqual({ parentId: "d1", adjustment: null });
    expect(planParentChange(existing, chainOf(1), "d1", 1, current, "flatten", 2).parentId).toBeUndefined();
    expect(planParentChange(existing, chainOf(2), "d2", 0, current, "flatten", 2).parentId).toBe("d1");
  });
});
