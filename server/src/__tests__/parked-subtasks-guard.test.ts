import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issueThreadInteractions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { completeTaskClaim } from "../services/headless-task-queue.js";
import type { HeadlessActorContext } from "../services/headless-common.js";
import { findParkedDescendants, namesIdentifier, readParkedSubtasks } from "../services/parked-subtasks-guard.js";

describe("namesIdentifier", () => {
  it("matches whole identifiers only", () => {
    expect(namesIdentifier("Unpark RNH-582, RNH-583 (Backlog → To do)?", "RNH-582")).toBe(true);
    expect(namesIdentifier("Unpark RNH-582?", "RNH-58")).toBe(false);
    expect(namesIdentifier("Unpark RNH-58?", "RNH-582")).toBe(false);
    expect(namesIdentifier("(rnh-584)", "RNH-584")).toBe(true);
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("parked subtasks guard on Done", () => {
  let db: ReturnType<typeof createDb>, temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("parked-subtasks-guard-");
    db = createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false, enableAgentChat: true });
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = "local-board";
    const prefix = `P${companyId.slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Parked", issuePrefix: prefix });
    await db.insert(agents).values({ id: agentId, companyId, name: "Orchestrator", status: "idle", adapterType: "paperclip_runner" });
    let next = 1;
    const addIssue = async (input: { parentId?: string | null; status: string; hiddenAt?: Date }) => {
      const [row] = await db.insert(issues).values({ id: randomUUID(), companyId, title: `Task ${next}`, identifier: `${prefix}-${next}`,
        issueNumber: next, status: input.status, parentId: input.parentId ?? null, assigneeAgentId: agentId, createdByUserId: userId,
        hiddenAt: input.hiddenAt ?? null }).returning();
      next += 1;
      return row!;
    };
    const parent = await addIssue({ status: "in_progress" });
    const service = issueThreadInteractionService(db);
    const card = async (prompt: string) => service.create(parent, { kind: "request_confirmation", idempotencyKey: randomUUID(),
      payload: { version: 1, prompt } }, { userId });
    const reject = async (prompt: string) => {
      const created = await card(prompt);
      await service.rejectInteraction(parent, created.id, { reason: "Finish anyway" }, { userId });
      return created;
    };
    const agentDone = () => issueService(db).update(parent.id, { status: "done", actorAgentId: agentId });
    return { companyId, agentId, userId, prefix, parent, addIssue, service, card, reject, agentDone };
  }

  it("refuses an agent Done while a direct subtask is in Backlog", async () => {
    const f = await fixture();
    const child = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    await expect(f.agentDone()).rejects.toMatchObject({ status: 409, details: { code: "parked_subtasks", parked: [child.identifier] } });
    await expect(f.agentDone()).rejects.toThrow(`${child.identifier} is in Backlog. Post the unpark card on this task and set it in_review (RULES.md, Parked subtasks).`);
    const [row] = await db.select().from(issues).where(eq(issues.id, f.parent.id));
    expect(row!.status).toBe("in_progress");
  });

  it("finds a Backlog task at any depth", async () => {
    const f = await fixture();
    const child = await f.addIssue({ parentId: f.parent.id, status: "todo" });
    const grandchild = await f.addIssue({ parentId: child.id, status: "backlog" });
    expect((await findParkedDescendants(db, f.parent)).map(task => task.identifier)).toEqual([grandchild.identifier]);
    await expect(f.agentDone()).rejects.toMatchObject({ details: { code: "parked_subtasks", parked: [grandchild.identifier] } });
  });

  it("lets a board user close the task", async () => {
    const f = await fixture();
    await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    expect(await issueService(db).update(f.parent.id, { status: "done", actorUserId: f.userId })).toMatchObject({ status: "done" });
  });

  it("lets an agent close when no subtask is parked, or only hidden ones are", async () => {
    const f = await fixture();
    for (const status of ["todo", "done", "cancelled"]) await f.addIssue({ parentId: f.parent.id, status });
    await f.addIssue({ parentId: f.parent.id, status: "backlog", hiddenAt: new Date() });
    expect(await f.agentDone()).toMatchObject({ status: "done" });
  });

  it("does not look at the task's own status or its siblings", async () => {
    const f = await fixture();
    const sibling = await f.addIssue({ status: "backlog" });
    expect(sibling.parentId).toBeNull();
    expect(await f.agentDone()).toMatchObject({ status: "done" });
  });

  it("lets an agent close after a human said No to an unpark card naming every parked task", async () => {
    const f = await fixture();
    const a = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    const mid = await f.addIssue({ parentId: f.parent.id, status: "todo" });
    const b = await f.addIssue({ parentId: mid.id, status: "backlog" });
    await f.reject(`Unpark ${a.identifier}, ${b.identifier} (Backlog → To do)?`);
    expect(await readParkedSubtasks(db, f.parent)).toMatchObject({ blocking: [] });
    expect(await f.agentDone()).toMatchObject({ status: "done" });
  });

  it("still refuses when the rejected card misses a parked task", async () => {
    const f = await fixture();
    const a = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    const b = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    await f.reject(`Unpark ${a.identifier} (Backlog → To do)?`);
    await expect(f.agentDone()).rejects.toMatchObject({ details: { code: "parked_subtasks", parked: [a.identifier, b.identifier] } });
  });

  it("still refuses when a parked task changed after the card was made", async () => {
    const f = await fixture();
    const a = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    await f.reject(`Unpark ${a.identifier}?`);
    await db.update(issues).set({ updatedAt: new Date(Date.now() + 60_000) }).where(eq(issues.id, a.id));
    await expect(f.agentDone()).rejects.toMatchObject({ details: { code: "parked_subtasks" } });
  });

  it("still refuses when a parked task appears after the card", async () => {
    const f = await fixture();
    const a = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    await f.reject(`Unpark ${a.identifier}?`);
    const late = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    await db.update(issues).set({ updatedAt: new Date(Date.now() + 60_000) }).where(eq(issues.id, late.id));
    await expect(f.agentDone()).rejects.toMatchObject({ details: { code: "parked_subtasks" } });
  });

  it("does not take an accepted card as leave to close (Yes means unpark)", async () => {
    const f = await fixture();
    const a = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    const created = await f.card(`Unpark ${a.identifier}?`);
    await f.service.acceptInteraction(f.parent, created.id, {}, { userId: f.userId });
    await expect(f.agentDone()).rejects.toMatchObject({ details: { code: "parked_subtasks" } });
    await issueService(db).update(a.id, { status: "todo", actorAgentId: f.agentId });
    expect(await f.agentDone()).toMatchObject({ status: "done" });
  });

  it("does not take a pending card or one an agent resolved", async () => {
    const f = await fixture();
    const a = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    await f.card(`Unpark ${a.identifier}?`);
    await expect(f.agentDone()).rejects.toMatchObject({ details: { code: "parked_subtasks" } });
    const rejected = await f.reject(`Unpark ${a.identifier}?`);
    await db.update(issueThreadInteractions).set({ resolvedByAgentId: f.agentId, resolvedByUserId: null })
      .where(eq(issueThreadInteractions.id, rejected.id));
    await expect(f.agentDone()).rejects.toMatchObject({ details: { code: "parked_subtasks" } });
  });

  it("refuses a headless claim completion by an agent", async () => {
    const f = await fixture();
    const a = await f.addIssue({ parentId: f.parent.id, status: "backlog" });
    const actor = {
      companyId: f.companyId, companyName: "Parked", companyPrefix: f.prefix, agentIdentityPolicy: "shared",
      principalType: "agent", userId: f.userId, agentId: f.agentId, agentName: "Orchestrator", agentRole: null,
      actorProfile: null, scopes: null, isInstanceAdmin: false, responsibleUserId: f.userId,
    } as unknown as HeadlessActorContext;
    await expect(completeTaskClaim(db, f.parent.id, actor, {})).rejects.toMatchObject({
      status: 409, details: { code: "parked_subtasks", parked: [a.identifier] },
    });
    const [row] = await db.select().from(issues).where(eq(issues.id, f.parent.id));
    expect(row!.status).toBe("in_progress");
  });
});
