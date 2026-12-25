import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  keys: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  campaigns: { findFirst: vi.fn(), findMany: vi.fn() },
  dmLogs: { findMany: vi.fn() }, aiReplies: { findMany: vi.fn() }, accounts: { findMany: vi.fn(), findFirst: vi.fn() }, insights: vi.fn(), pages: { findMany: vi.fn() },
  context: vi.fn(), eval: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ prisma: { serviceKey: state.keys, automation: state.campaigns, dmLog: state.dmLogs, aiReply: state.aiReplies, instagramAccount: state.accounts, facebookPage: state.pages } }));
vi.mock("@/lib/workspace-access", () => ({ getCurrentWorkspaceContext: state.context, canManageWorkspace: (role: string) => ["OWNER", "ADMIN"].includes(role) }));
vi.mock("ioredis", () => ({ default: class { status = "ready"; eval = state.eval; listenerCount() { return 1; } } }));

vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (value: string) => value }));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => ({}),
  getUserInfo: async () => ({ followers_count: 55 }),
  getAllUserMedia: async () => [
    { id: "r1", media_product_type: "REELS", timestamp: "2026-12-23", permalink: "https://ig/r1", caption: "One" },
    { id: "p1", media_product_type: "FEED", timestamp: "2026-12-22" },
    { id: "r2", media_product_type: "REELS", timestamp: "2026-12-21", permalink: "https://ig/r2" },
  ],
  getMediaInsights: state.insights,
}));

import { authenticateService, hashServiceToken, newServiceToken } from "../lib/integrations/auth";
import { checkOrigin, readJson } from "../lib/integrations/http";
import { getCampaign } from "../lib/integrations/campaigns";
import { callTool, listTools } from "../lib/integrations/mcp";
import { GET as listKeys, POST as createKey, PATCH as updateKey, DELETE as revokeKey } from "../app/api/integrations/keys/route";
import { POST as mcp } from "../app/api/mcp/route";
import { GET as rest } from "../app/api/v1/campaigns/route";

const token = `orp_${"a".repeat(43)}`;
const key = { id: "key", workspaceId: "workspace", scopes: ["campaigns:read"], expiresAt: new Date("2099-01-01"), revokedAt: null };
const context = { workspaceId: "workspace", keyId: "key", scopes: ["campaigns:read"] };
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
const request = (body: unknown, extra = {}) => new Request("https://example.test/api/mcp", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  state.keys.findUnique.mockResolvedValue(key);
  state.keys.update.mockResolvedValue(key);
  state.keys.create.mockImplementation(async ({ data }) => ({ id: "new", name: data.name, scopes: data.scopes, expiresAt: data.expiresAt }));
  state.keys.findMany.mockResolvedValue([]);
  state.keys.updateMany.mockResolvedValue({ count: 1 });
  state.context.mockResolvedValue({ workspaceId: "workspace", role: "ADMIN" });
  state.eval.mockReset().mockResolvedValue(1);
});

describe("service authentication", () => {
  it("generates random secrets and stores lookups by hash only", async () => {
    const a = newServiceToken();
    expect(a).toMatch(/^orp_[A-Za-z0-9_-]{43}$/);
    expect(newServiceToken()).not.toBe(a);
    expect(hashServiceToken(a)).toMatch(/^[a-f0-9]{64}$/);
    expect(await authenticateService(request({}))).toEqual(context);
    expect(state.keys.findUnique).toHaveBeenCalledWith({ where: { tokenHash: hashServiceToken(token) } });
  });
  it.each(["", "Bearer bad", `Bearer ${token} extra`])("rejects invalid header %s before DB", async authorization => {
    await expect(authenticateService(request({}, { authorization }))).rejects.toMatchObject({ status: 401 });
    expect(state.keys.findUnique).not.toHaveBeenCalled();
  });
  it.each([null, { ...key, revokedAt: new Date() }, { ...key, expiresAt: new Date(0) }])("rejects missing, expired or revoked keys", async value => {
    state.keys.findUnique.mockResolvedValue(value);
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 401 });
    expect(state.eval).not.toHaveBeenCalled();
  });
  it("bounds requests and fails closed without Redis", async () => {
    state.eval.mockResolvedValueOnce(121);
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 429 });
    state.eval.mockRejectedValueOnce(new Error("redis unavailable"));
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 503 });
    vi.stubEnv("REDIS_URL", "");
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 503 });
  });
});

describe("key management", () => {
  it.each([30, 60, 90])("creates a %i-day key with safe one-time output", async days => {
    const before = Date.now();
    const response = await createKey(request({ name: "Reader", scopes: ["campaigns:read"], days }));
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const output = await response.json();
    expect(output.token).toMatch(/^orp_/);
    expect(output.key.tokenHash).toBeUndefined();
    const input = state.keys.create.mock.calls[0][0];
    expect(input.data.tokenHash).toBe(hashServiceToken(output.token));
    expect(input.data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + days * 86400000);
    expect(input.data.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + days * 86400000);
    expect(state.keys.update).not.toHaveBeenCalled();
  });
  it("defaults to 30 days", async () => {
    const before = Date.now();
    expect((await createKey(request({ name: "Reader", scopes: ["campaigns:read"] }))).status).toBe(201);
    expect(state.keys.create.mock.calls[0][0].data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * 86400000);
  });
  it.each([0, 91, 365, 1.5])("rejects lifetime %s", async days => {
    expect((await createKey(request({ name: "Reader", scopes: ["campaigns:read"], days }))).status).toBe(400);
    expect(state.keys.create).not.toHaveBeenCalled();
  });
  it.each([null, { workspaceId: "workspace", role: "MEMBER" }])("requires admin access for all management routes", async value => {
    state.context.mockResolvedValue(value);
    expect((await listKeys()).status).toBe(403);
    expect((await createKey(request({}))).status).toBe(403);
    expect((await revokeKey(new Request("https://example.test/api/integrations/keys?id=key"))).status).toBe(403);
  });
  it("rejects write scopes and foreign Origins", async () => {
    expect((await createKey(request({ name: "Reader", scopes: ["drafts:write"] }))).status).toBe(400);
    expect((await createKey(request({}, { origin: "https://evil.test" }))).status).toBe(403);
    expect(state.keys.create).not.toHaveBeenCalled();
  });
  it("lists safe workspace metadata and revokes only workspace keys", async () => {
    expect((await listKeys()).status).toBe(200);
    const selected = state.keys.findMany.mock.calls[0][0];
    expect(selected.where).toEqual({ workspaceId: "workspace" });
    expect(selected.select.tokenHash).toBeUndefined();
    expect((await revokeKey(new Request("https://example.test/api/integrations/keys?id=key"))).status).toBe(200);
    expect(state.keys.updateMany.mock.calls[0][0].where).toEqual({ id: "key", workspaceId: "workspace", revokedAt: null });
    state.keys.updateMany.mockResolvedValue({ count: 0 });
    expect((await revokeKey(new Request("https://example.test/api/integrations/keys?id=foreign"))).status).toBe(404);
  });
});

describe("read-only MCP and REST", () => {
  it("advertises only scoped read-only tools", async () => {
    expect(listTools({ ...context, scopes: [] })).toEqual([]);
    expect(listTools(context).map(tool => tool.name)).toEqual(["list_campaigns", "get_campaign", "get_campaign_stats"]);
    expect(listTools(context).every(tool => tool.annotations.readOnlyHint)).toBe(true);
    await expect(callTool(context, "create_draft", {})).rejects.toMatchObject({ status: 404 });
    await expect(callTool({ ...context, scopes: [] }, "get_campaign", { id: "test" })).rejects.toMatchObject({ status: 403 });
  });
  it("negotiates MCP, handles notifications and rejects unsupported methods", async () => {
    const response = await mcp(request({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } }));
    expect((await response.json()).result.protocolVersion).toBe("2025-11-25");
    expect((await mcp(request({ jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(202);
    expect((await (await mcp(request({ jsonrpc: "2.0", id: 2, method: "unknown" }))).json()).error.code).toBe(-32601);
    expect((await mcp(request({ jsonrpc: "2.0", id: 3, method: "ping" }, { "mcp-protocol-version": "invalid" }))).status).toBe(400);
    expect((await mcp(request({}, { accept: "application/json" }))).status).toBe(406);
  });
  it("keeps REST and MCP details identical and non-cached", async () => {
    state.campaigns.findFirst.mockResolvedValue({ id: "campaign", trackedLinks: [{ destinationUrl: "https://example.test/primary", label: "Primary", position: 0 }] });
    const restResponse = await rest(new Request("https://example.test/api/v1/campaigns?id=campaign", { headers }));
    const expected = (await restResponse.json()).data;
    const mcpResponse = await mcp(request({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_campaign", arguments: { id: "campaign" } } }));
    expect(JSON.parse((await mcpResponse.json()).result.content[0].text)).toEqual(expected);
    expect(restResponse.headers.get("cache-control")).toBe("no-store");
    expect(mcpResponse.headers.get("cache-control")).toBe("no-store");
    const selection = state.campaigns.findFirst.mock.calls[0][0];
    expect(selection.where).toEqual({ id: "campaign", workspaceId: "workspace" });
    expect(selection.select.trackedLinks.where).toEqual({ workspaceId: "workspace" });
    expect(selection.select.reportShareSlug).toBeUndefined();
    expect(selection.select.instagramAccount).toBeUndefined();
  });
  it("does not leak foreign campaigns or invent missing links", async () => {
    state.campaigns.findFirst.mockResolvedValue(null);
    await expect(getCampaign(context, "foreign")).rejects.toMatchObject({ status: 404 });
    state.campaigns.findFirst.mockResolvedValue({ id: "empty", trackedLinks: [] });
    expect(await getCampaign(context, "empty")).toMatchObject({ trackedDestinationUrl: null, secondaryDestinationUrl: null, trackedLinks: [] });
  });
});

describe("request boundaries", () => {
  it("enforces Origin while permitting non-browser clients", () => {
    expect(() => checkOrigin(request({}))).not.toThrow();
    expect(() => checkOrigin(request({}, { origin: "https://evil.test" }))).toThrow("Origin not allowed");
  });
  it("bounds chunked JSON independent of Content-Length", async () => {
    await expect(readJson(request({ padding: "x".repeat(65536) }))).rejects.toMatchObject({ status: 413 });
    await expect(readJson(request({}, { "content-type": "text/plain" }))).rejects.toMatchObject({ status: 415 });
    await expect(readJson(new Request("https://example.test", { method: "POST", headers: { "content-type": "application/json" }, body: "{" }))).rejects.toMatchObject({ status: 400 });
  });
});

describe("message tools", () => {
  const reader = { ...context, scopes: ["campaigns:read", "messages:read"] };

  it("lists message tools only for keys with messages:read", () => {
    expect(listTools(context).map(tool => tool.name)).toEqual(["list_campaigns", "get_campaign", "get_campaign_stats"]);
    expect(listTools(reader).map(tool => tool.name)).toEqual(["list_campaigns", "get_campaign", "get_campaign_stats", "list_dm_logs", "list_ai_replies"]);
    expect(listTools({ ...context, scopes: ["messages:read"] }).map(tool => tool.name)).toEqual(["list_dm_logs", "list_ai_replies"]);
  });

  it("refuses DM logs without messages:read", async () => {
    await expect(callTool(context, "list_dm_logs", {})).rejects.toMatchObject({ status: 403 });
    expect(state.dmLogs.findMany).not.toHaveBeenCalled();
  });

  it("reads DM logs scoped to the workspace with filters", async () => {
    state.dmLogs.findMany.mockResolvedValue([]);
    await callTool(reader, "list_dm_logs", { status: "sent", since: "2026-12-18T00:00:00Z", campaignId: "c1", limit: 5 });
    const query = state.dmLogs.findMany.mock.calls[0][0];
    expect(query.where).toEqual({ workspaceId: "workspace", automationId: "c1", createdAt: { gte: new Date("2026-12-18T00:00:00Z") }, status: "SENT" });
    expect(query.take).toBe(5);
    await callTool(reader, "list_dm_logs", {});
    expect(state.dmLogs.findMany.mock.calls[1][0].take).toBe(50);
  });

  it("rejects bad arguments", async () => {
    await expect(callTool(reader, "list_dm_logs", { status: "nope" })).rejects.toThrow(/status must be/);
    await expect(callTool(reader, "list_dm_logs", { limit: 500 })).rejects.toThrow(/Invalid tool arguments/);
    await expect(callTool(reader, "list_ai_replies", { extra: 1 })).rejects.toThrow(/Invalid tool arguments/);
  });

  it("names the account on AI replies", async () => {
    state.aiReplies.findMany.mockResolvedValue([{ id: "m1", instagramAccountId: "a1", messageText: "hi", replyText: null, status: "SKIPPED", reason: "No reply needed", createdAt: new Date() }]);
    state.accounts.findMany.mockResolvedValue([{ id: "a1", username: "shop" }]);
    const rows = await callTool(reader, "list_ai_replies", { status: "skipped" }) as Array<Record<string, unknown>>;
    expect(state.aiReplies.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "workspace", status: "SKIPPED" });
    expect(state.accounts.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "workspace", id: { in: ["a1"] } });
    expect(rows[0]).toMatchObject({ id: "m1", account: "shop" });
    expect(rows[0]).not.toHaveProperty("instagramAccountId");
  });

  it("creates keys with both scopes", async () => {
    const response = await createKey(new Request("https://example.test/api/integrations/keys", { method: "POST", headers: { "content-type": "application/json", origin: "https://example.test" }, body: JSON.stringify({ name: "Reader", scopes: ["campaigns:read", "messages:read"] }) }));
    expect(response.status).toBe(201);
    expect(state.keys.create.mock.calls[0][0].data.scopes).toEqual(["campaigns:read", "messages:read"]);
  });
});

describe("keys limited to chosen accounts", () => {
  const reader = { workspaceId: "workspace", keyId: "key", scopes: ["campaigns:read", "messages:read", "insights:read"], instagramAccountIds: ["a1"] };
  const only = { instagramAccountId: { in: ["a1"] } };
  const send = (method: string, body: object) => new Request("https://example.test/api/integrations/keys?id=key", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("carries the limit from the key", async () => {
    state.keys.findUnique.mockResolvedValue({ ...key, scopes: reader.scopes, instagramAccountIds: ["a1"] });
    expect(await authenticateService(request({}))).toEqual(reader);
    state.keys.findUnique.mockResolvedValue({ ...key, instagramAccountIds: [] });
    expect(await authenticateService(request({}))).toEqual(context);
  });

  it("limits every campaign and message query", async () => {
    state.campaigns.findMany.mockResolvedValue([]);
    state.campaigns.findFirst.mockResolvedValue(null);
    state.dmLogs.findMany.mockResolvedValue([]);
    state.aiReplies.findMany.mockResolvedValue([]);
    state.accounts.findMany.mockResolvedValue([]);
    await callTool(reader, "list_campaigns", {});
    await expect(callTool(reader, "get_campaign", { id: "c" })).rejects.toMatchObject({ status: 404 });
    await expect(callTool(reader, "get_campaign_stats", { id: "c" })).rejects.toMatchObject({ status: 404 });
    await callTool(reader, "list_dm_logs", {});
    await callTool(reader, "list_ai_replies", {});
    for (const mock of [state.campaigns.findMany, state.campaigns.findFirst, state.dmLogs.findMany, state.aiReplies.findMany])
      for (const [query] of mock.mock.calls) expect(query.where).toMatchObject(only);
  });

  it("returns live reel insights, cached, without failing on one bad reel", async () => {
    await expect(callTool(context, "list_reel_insights", {})).rejects.toMatchObject({ status: 403 });
    state.accounts.findMany.mockResolvedValue([{ id: "a1", username: "shop" }]);
    state.accounts.findFirst.mockResolvedValue({ id: "a1", username: "shop", accessToken: "secret" });
    state.insights.mockImplementation(async ({ mediaId }: { mediaId: string }) => {
      if (mediaId === "r2") throw new Error("too few viewers");
      return { views: 300, reach: 200, saved: 5, shares: 1, ig_reels_avg_watch_time: 23049 };
    });
    const reports = await callTool(reader, "list_reel_insights", { account: "@Shop" });
    expect(state.accounts.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "workspace", id: { in: ["a1"] }, username: "shop" });
    expect(reports).toMatchObject([{ account: "shop", followers: 55, reels: [
      { permalink: "https://ig/r1", metrics: { views: 300, saves: 5, avgWatchSeconds: 23, savesPerReachPercent: 2.5, skipRatePercent: null } },
      { permalink: "https://ig/r2", metrics: null },
    ] }]);
    expect(JSON.stringify(reports)).not.toContain("secret");
    await callTool(reader, "list_reel_insights", { limit: 1 });
    expect(state.insights).toHaveBeenCalledTimes(2);
    state.accounts.findMany.mockResolvedValue([]);
    await expect(callTool(reader, "list_reel_insights", { account: "other" })).rejects.toMatchObject({ status: 404 });
  });

  it("accepts only accounts of the workspace, and never an empty list", async () => {
    state.accounts.findMany.mockResolvedValue([{ id: "a1" }]);
    const body = { name: "Friend", scopes: ["insights:read"], instagramAccountIds: ["a1"] };
    expect((await createKey(send("POST", body))).status).toBe(201);
    expect(state.keys.create.mock.calls[0][0].data.instagramAccountIds).toEqual(["a1"]);
    expect((await createKey(send("POST", { ...body, instagramAccountIds: ["a1", "foreign"] }))).status).toBe(404);
    expect((await createKey(send("POST", { ...body, instagramAccountIds: [] }))).status).toBe(400);
    expect((await updateKey(send("PATCH", { instagramAccountIds: [] }))).status).toBe(400);
    expect((await updateKey(send("PATCH", { instagramAccountIds: ["foreign", "a1"] }))).status).toBe(404);
    expect(state.keys.updateMany).not.toHaveBeenCalled();
    expect((await updateKey(send("PATCH", { instagramAccountIds: ["a1"] }))).status).toBe(200);
    expect(state.keys.updateMany.mock.calls[0][0]).toEqual({ where: { id: "key", workspaceId: "workspace", revokedAt: null }, data: { instagramAccountIds: ["a1"] } });
    state.context.mockResolvedValue({ workspaceId: "workspace", role: "MEMBER" });
    expect((await updateKey(send("PATCH", { instagramAccountIds: ["a1"] }))).status).toBe(403);
  });
});

describe("competitor reels", () => {
  const reader = { workspaceId: "workspace", keyId: "key", scopes: ["insights:read"] };
  const calls: URL[] = [];
  beforeEach(() => {
    calls.length = 0;
    state.pages.findMany.mockResolvedValue([{ pageId: "page", accessToken: "page-token" }]);
    vi.stubGlobal("fetch", vi.fn(async (input: URL) => {
      const url = new URL(input);
      calls.push(url);
      const fields = url.searchParams.get("fields") ?? "";
      if (url.pathname.endsWith("/page")) return Response.json({ instagram_business_account: { id: "ig" } });
      if (fields.includes("(private)")) return Response.json({ error: { code: 110, error_subcode: 2207013, message: "no user" } }, { status: 400 });
      if (fields.includes("(denied)")) return Response.json({ error: { code: 10, message: "no permission" } }, { status: 400 });
      return Response.json({ business_discovery: { username: "rival", followers_count: 900, media_count: 3, media: { data: [
        { timestamp: "2026-12-20", permalink: "https://ig/c1", caption: "Hook", media_product_type: "REELS", view_count: 5000, like_count: 40, comments_count: 3 },
        { timestamp: "2026-12-19", media_product_type: "FEED", like_count: 9 },
        { timestamp: "2026-12-18", media_product_type: "REELS" },
      ] } } });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("returns public reel numbers, cached, without failing on one bad account", async () => {
    const reports = await callTool(reader, "competitor_reels", { accounts: ["@Rival", "private", "denied"], limit: 1 });
    expect(reports).toMatchObject([
      { account: "rival", followers: 900, reels: [{ permalink: "https://ig/c1", views: 5000, likes: 40, comments: 3 }] },
      { account: "private", error: expect.stringContaining("business and creator") },
      { account: "denied", error: expect.stringContaining("instagram_manage_insights") },
    ]);
    expect(calls.every((url) => !url.search.includes("page-token"))).toBe(true);
    const before = calls.length;
    const again = await callTool(reader, "competitor_reels", { accounts: ["rival"] }) as { reels: unknown[] }[];
    expect(again[0].reels).toHaveLength(2);
    expect(calls).toHaveLength(before);
  });

  it("needs insights:read and refuses names that would add Graph fields", async () => {
    await expect(callTool(context, "competitor_reels", { accounts: ["rival"] })).rejects.toMatchObject({ status: 403 });
    for (const accounts of [["a){id}"], ["a b"], [], Array(11).fill("a")])
      await expect(callTool(reader, "competitor_reels", { accounts })).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("explains when no linked Facebook Page is connected", async () => {
    state.pages.findMany.mockResolvedValue([]);
    expect(await callTool(reader, "competitor_reels", { accounts: ["nopage"] })).toMatchObject([
      { account: "nopage", error: expect.stringContaining("Facebook Page") },
    ]);
  });
});
