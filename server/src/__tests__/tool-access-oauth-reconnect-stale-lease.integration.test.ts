import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, createDb, connectionGrants, toolConnections } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { toolAccessService } from "../services/tool-access.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { errorHandler } from "../middleware/index.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// A refresh that the server never finished (for example, the process stopped
// while the token request was in flight) leaves a refresh lease on the shared
// organization grant. Refreshing again is refused on purpose, because the old
// refresh token may already be spent, and the person is told to reconnect.
// Reconnecting must then actually recover the connection.
describe("reconnecting an OAuth connection after an unfinished refresh", () => {
  let fixture: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let keyDir: string;

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "tool-oauth-reconnect-lease-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "http://127.0.0.1:3100");
    vi.stubEnv("PAPERCLIP_TOOL_OAUTH_CLIENT_ID", "");
    vi.stubEnv("PAPERCLIP_TOOL_OAUTH_CLIENT_SECRET", "");
    fixture = await startEmbeddedPostgresTestDatabase("tool-oauth-reconnect-lease-");
    db = createDb(fixture.connectionString);
  });

  afterAll(async () => {
    await fixture?.cleanup();
    vi.unstubAllEnvs();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  });

  it.each(["organization", "user"] as const)("clears the abandoned lease on the %s grant, and the connection is healthy", async (grantKind) => {
    const userId = `oauth-user-${randomUUID()}`;
    const [company] = await db.insert(companies).values({
      name: "OAuth reconnect fixture", issuePrefix: `R${randomUUID().slice(0, 5)}`,
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company.id, principalType: "user", principalId: userId,
      status: "active", membershipRole: "admin",
    });
    let origin: string;
    let issued = 0;
    let currentAccessToken = "";
    const tokenGrantTypes: string[] = [];
    const provider = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const path = new URL(req.url!, origin).pathname;
      const json = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (path.startsWith("/.well-known/oauth-protected-resource")) {
        return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (path === "/.well-known/oauth-authorization-server") {
        return json({
          issuer: origin, authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`,
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["tools.write"],
          grant_types_supported: ["authorization_code", "refresh_token"],
        });
      }
      if (path === "/register") return json({ ...JSON.parse(body), client_id: "fixture-client" });
      if (path === "/token") {
        tokenGrantTypes.push(new URLSearchParams(body).get("grant_type") ?? "");
        issued += 1;
        currentAccessToken = `fixture-access-${issued}`;
        return json({ access_token: currentAccessToken, refresh_token: `fixture-refresh-${issued}`,
          expires_in: 3600, token_type: "Bearer", scope: "tools.write" });
      }
      if (path === "/mcp") {
        if (req.headers.authorization !== `Bearer ${currentAccessToken}`) {
          res.setHeader("www-authenticate", `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
          return json({}, 401);
        }
        const rpc = JSON.parse(body);
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        return json({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : { tools: [{ name: "read_fixture", description: "Read fixture", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] },
        });
      }
      json({}, 404);
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = { type: "board", userId, source: "local_implicit", isInstanceAdmin: true };
        next();
      });
      app.use("/api", toolAccessRoutes(db, { deploymentMode: "local_trusted", deploymentExposure: "private", paperclipCloudConnector: null }));
      app.use(errorHandler);
      const service = toolAccessService(db, { deploymentMode: "local_trusted", deploymentExposure: "private", paperclipCloudConnector: null });
      const actor = { actorType: "user" as const, actorId: userId };

      const connected = await request(app).post(`/api/companies/${company.id}/tools/apps/connect`)
        .send({ link: `${origin}/mcp`, name: `${grantKind} OAuth`, grantKind }).expect(201);
      const connectionId: string = connected.body.connectionId;
      const firstState = new URL(connected.body.auth.startUrl).searchParams.get("state")!;
      const completed = await request(app).get("/api/tools/oauth/callback")
        .query({ state: firstState, code: "first-code", iss: origin }).expect(200);
      if (grantKind === "user") {
        await request(app).post(`/api/companies/${company.id}/tools/apps/${connectionId}/finalize-oauth-access`)
          .send({ grantKind }).expect(200);
      }
      await request(app).post(`/api/companies/${company.id}/tools/apps/${connectionId}/finish`)
        .send({ enabledCatalogEntryIds: completed.body.catalog.map((entry: { id: string }) => entry.id), askFirstCatalogEntryIds: [], access: "all_agents" }).expect(200);

      const grantsOf = () => db.select().from(connectionGrants).where(eq(connectionGrants.connectionId, connectionId));
      const [grant] = await db.select().from(connectionGrants).where(and(
        eq(connectionGrants.connectionId, connectionId), eq(connectionGrants.kind, grantKind)));

      // A grant refresh recorded its own access-token expiry, and a later
      // refresh claimed the lease but never finished.
      const staleExpiry = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
      await db.update(connectionGrants).set({ providerTenant: {
        ...grant.providerTenant,
        oauth: {
          ...grant.providerTenant?.oauth,
          accessTokenExpiresAt: staleExpiry,
          refreshLease: { id: randomUUID(), expiresAt: new Date(Date.now() - 60 * 60_000).toISOString() },
        },
      } }).where(eq(connectionGrants.id, grant.id));

      await expect(service.checkHealth(connectionId, actor)).rejects.toMatchObject({
        message: expect.stringContaining("previous OAuth refresh did not finish"),
      });
      const [stuck] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
      expect(stuck.healthStatus).toBe("error");

      const exchangesBeforeReconnect = tokenGrantTypes.length;
      const started = await request(app).post(`/api/tools/oauth/${connectionId}/start`)
        .send(grantKind === "user" ? { asCurrentUser: true } : {}).expect(200);
      const reconnectState = new URL(started.body.authorizationUrl).searchParams.get("state")!;
      await request(app).get("/api/tools/oauth/callback")
        .query({ state: reconnectState, code: "reconnect-code", iss: origin }).expect(200);

      // Reconnecting exchanged the new code only; it never retried the
      // abandoned refresh.
      expect(tokenGrantTypes.slice(exchangesBeforeReconnect)).toEqual(["authorization_code"]);
      const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
      expect(connection).toMatchObject({ status: "active", enabled: true, healthStatus: "ok" });
      const grantsAfter = await grantsOf();
      expect(grantsAfter.filter((row) => row.status === "active").map((row) => row.id)).toEqual([grant.id]);
      const oauth = grantsAfter.find((row) => row.id === grant.id)?.providerTenant?.oauth;
      expect(oauth).not.toHaveProperty("refreshLease");
      expect(oauth?.accessTokenExpiresAt).not.toBe(staleExpiry);
      expect(oauth?.consentedAt).toEqual(expect.any(String));
      await expect(service.checkHealth(connectionId, actor)).resolves.toMatchObject({ connection: { healthStatus: "ok" } });
      expect(tokenGrantTypes.slice(exchangesBeforeReconnect)).toEqual(["authorization_code"]);
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
    }
  });
});
