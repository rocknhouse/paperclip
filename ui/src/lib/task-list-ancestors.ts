import type { Issue } from "@paperclipai/shared";
import { issueUpdatedTime } from "./issue-filters";

export function contextAncestorSortTimes(
  listed: readonly Issue[],
  context: readonly Issue[],
  direction: "asc" | "desc",
): ReadonlyMap<string, Date | string> {
  const sortTimes = new Map<string, Date | string>();
  if (context.length === 0) return sortTimes;
  const listedIds = new Set(listed.map(issue => issue.id));
  const byId = new Map([...context, ...listed].map(issue => [issue.id, issue]));
  const sign = direction === "asc" ? -1 : 1;
  for (const issue of listed) {
    if (!issue.parentId || listedIds.has(issue.parentId)) continue;
    const updated = issueUpdatedTime(issue);
    const visited = new Set([issue.id]);
    let ancestor = byId.get(issue.parentId);
    while (ancestor && !visited.has(ancestor.id)) {
      visited.add(ancestor.id);
      const current = sortTimes.get(ancestor.id) ?? issueUpdatedTime(ancestor);
      if (sign * (new Date(updated).getTime() - new Date(current).getTime()) > 0) sortTimes.set(ancestor.id, updated);
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }
  }
  return sortTimes;
}
