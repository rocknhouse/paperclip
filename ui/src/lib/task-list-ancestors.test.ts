import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { contextAncestorSortTimes } from "./task-list-ancestors";

const issue = (id: string, parentId: string | null, day: number) =>
  ({ id, parentId, updatedAt: `2026-01-${String(day).padStart(2, "0")}T00:00:00Z` }) as unknown as Issue;
const days = (times: ReadonlyMap<string, Date | string>) =>
  Object.fromEntries([...times].map(([id, time]) => [id, new Date(time).getUTCDate()]));

describe("contextAncestorSortTimes", () => {
  it("places unloaded parents, and loaded tasks above them, at the newest waiting subtask", () => {
    const listed = [issue("new", "middle", 20), issue("newer", "middle", 22), issue("root", null, 10)];
    expect(days(contextAncestorSortTimes(listed, [issue("middle", "root", 2)], "desc"))).toEqual({ middle: 22, root: 22 });
  });

  it("uses the oldest waiting subtask when the list runs oldest first", () => {
    const listed = [issue("old", "parent", 3), issue("older", "parent", 1)];
    expect(days(contextAncestorSortTimes(listed, [issue("parent", null, 9)], "asc"))).toEqual({ parent: 1 });
  });

  it("leaves families with a loaded parent alone", () => {
    const listed = [issue("child", "parent", 20), issue("parent", null, 5), issue("waiting", "other", 8)];
    expect(days(contextAncestorSortTimes(listed, [issue("other", null, 1)], "desc"))).toEqual({ other: 8 });
    expect(contextAncestorSortTimes(listed, [], "desc").size).toBe(0);
  });

  it("ends on a parent cycle", () => {
    const context = [issue("a", "b", 1), issue("b", "a", 1)];
    expect(days(contextAncestorSortTimes([issue("child", "a", 4)], context, "desc"))).toEqual({ a: 4, b: 4 });
  });
});
