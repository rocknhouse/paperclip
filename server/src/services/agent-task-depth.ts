import { MAX_AGENT_TASK_HIERARCHY_DEPTH } from "@paperclipai/shared";

/**
 * How deep agents (and automation acting for them) may nest tasks. A root task
 * has depth 1. The default is the shared constant (root + one level of
 * children); an instance may raise it with PAPERCLIP_AGENT_TASK_MAX_DEPTH.
 * Board users are never limited. Kept free of other server imports so the
 * config loader can validate it at startup.
 */
export const AGENT_TASK_MAX_DEPTH_ENV = "PAPERCLIP_AGENT_TASK_MAX_DEPTH";
/** Upper bound for the setting: still a backstop against runaway delegation trees. */
export const AGENT_TASK_MAX_DEPTH_LIMIT = 64;

/** Parses the setting. Unset or empty gives the default; anything else must be an integer 2..64. */
export function parseAgentTaskMaxDepth(raw: string | undefined | null): number {
  if (raw === undefined || raw === null || raw.trim() === "") return MAX_AGENT_TASK_HIERARCHY_DEPTH;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new Error(`${AGENT_TASK_MAX_DEPTH_ENV} must be a whole number from 2 to ${AGENT_TASK_MAX_DEPTH_LIMIT}, got "${raw}"`);
  }
  const depth = Number(value);
  if (depth < 2 || depth > AGENT_TASK_MAX_DEPTH_LIMIT) {
    throw new Error(`${AGENT_TASK_MAX_DEPTH_ENV} must be a whole number from 2 to ${AGENT_TASK_MAX_DEPTH_LIMIT}, got ${depth}`);
  }
  return depth;
}

let testOverride: number | null = null;

/** The agent task depth limit in effect for this process. */
export function agentTaskMaxDepth(): number {
  return testOverride ?? parseAgentTaskMaxDepth(process.env[AGENT_TASK_MAX_DEPTH_ENV]);
}

/** Tests only: force the limit (null restores the environment value). */
export function setAgentTaskMaxDepthForTests(depth: number | null): void {
  testOverride = depth;
}
