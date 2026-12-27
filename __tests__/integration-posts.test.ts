import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  serviceKey: { findUnique: vi.fn(), create: vi.fn() },
  instagramAccount: { findMany: vi.fn() }, facebookPage: { findMany: vi.fn() }, youTubeChannel: { findMany: vi.fn() },
  postMedia: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  scheduledPost: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/instagram/provider", () => ({}));
vi.mock("@/lib/workspace-access", () => ({ getCurrentWorkspaceContext: async () => ({ workspaceId: "w", role: "ADMIN" }), canManageWorkspace: () => true }));

import { POST as createKey } from "../app/api/integrations/keys/route";
import { PUT as upload } from "../app/api/v1/posts/media/route";
import { callTool, listTools } from "../lib/integrations/mcp";
import { readUploadTicket, signUploadTicket } from "../lib/integrations/posts";

const writer = { workspaceId: "w", keyId: "k", scopes: ["posts:write"], instagramAccountIds: ["ig1"], facebookPageIds: ["fb1"] };
const key = { id: "k", workspaceId: "w", scopes: ["posts:write"], revokedAt: null, expiresAt: new Date("2099-01-01") };
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40)]);
const dir = path.join(os.tmpdir(), `orp-upload-${process.pid}`);
const put = (url: string, body: Buffer) => upload(new Request(url, { method: "PUT", body: new Uint8Array(body) }));
const reel = { mediaId: "m1", caption: "Hi", instagramAccounts: ["@Farm"], facebookPages: ["Farm Page"], instagramMode: "TRIAL" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  vi.stubEnv("UPLOAD_DIR", dir);
  db.serviceKey.findUnique.mockResolvedValue(key);
  db.instagramAccount.findMany.mockResolvedValue([{ id: "ig1", username: "farm" }]);
  db.facebookPage.findMany.mockResolvedValue([{ id: "fb1", name: "Farm Page" }]);
  db.youTubeChannel.findMany.mockResolvedValue([]);
  db.postMedia.findUnique.mockResolvedValue(null);
  db.postMedia.findMany.mockResolvedValue([{ id: "m1", kind: "VIDEO", width: null, height: null }]);
  db.postMedia.create.mockResolvedValue({});
  db.postMedia.updateMany.mockResolvedValue({ count: 1 });
  db.scheduledPost.create.mockResolvedValue({ id: "p1" });
  db.$transaction.mockImplementation(async (run: (tx: typeof db) => unknown) => run(db));
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

describe("posts:write", () => {
  it("offers and runs publishing tools only with the scope", async () => {
    expect(listTools({ ...writer, scopes: ["insights:read"] }).some((t) => t.name === "publish_reel")).toBe(false);
    expect(listTools(writer).find((t) => t.name === "publish_reel")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const name of ["list_publish_targets", "create_reel_upload", "publish_reel", "list_posts", "cancel_post"])
      await expect(callTool({ ...writer, scopes: ["campaigns:read"] }, name, {})).rejects.toMatchObject({ status: 403 });
  });

  it("publishes a trial reel to the named account and Page", async () => {
    await expect(callTool(writer, "publish_reel", reel)).resolves.toMatchObject({ id: "p1" });
    expect(db.scheduledPost.create.mock.calls[0][0].data).toMatchObject({
      workspaceId: "w", kind: "REEL", trialGraduation: "MANUAL",
      targets: { create: [{ platform: "INSTAGRAM", instagramAccountId: "ig1" }, { platform: "FACEBOOK", facebookPageId: "fb1" }] },
    });
  });

  it("refuses other accounts, a missing mode and past times", async () => {
    await expect(callTool(writer, "publish_reel", { ...reel, instagramAccounts: ["qrpress"] })).rejects.toMatchObject({ status: 403 });
    await expect(callTool(writer, "publish_reel", { ...reel, facebookPages: ["Other"] })).rejects.toMatchObject({ status: 403 });
    await expect(callTool(writer, "publish_reel", { ...reel, instagramMode: undefined })).rejects.toMatchObject({ status: 400 });
    await expect(callTool(writer, "publish_reel", { ...reel, scheduledAt: "2020-01-01T00:00:00Z" })).rejects.toMatchObject({ status: 400 });
    expect(db.scheduledPost.create).not.toHaveBeenCalled();
  });

  it("asks the database only for the key's own targets, and none without a list", async () => {
    await callTool(writer, "list_publish_targets", {});
    expect(db.instagramAccount.findMany.mock.calls[0][0].where.id).toEqual({ in: ["ig1"] });
    await callTool({ workspaceId: "w", keyId: "k", scopes: ["posts:write"] }, "list_publish_targets", {});
    expect(db.instagramAccount.findMany.mock.calls[1][0].where.id).toEqual({ in: [] });
    expect(db.facebookPage.findMany.mock.calls[1][0].where.id).toEqual({ in: [] });
  });

  it("will not post one upload twice", async () => {
    db.postMedia.findMany.mockResolvedValue([]);
    await expect(callTool(writer, "publish_reel", reel)).rejects.toMatchObject({ status: 400 });
    db.postMedia.findMany.mockResolvedValue([{ id: "m1", kind: "VIDEO", width: null, height: null }]);
    db.postMedia.updateMany.mockResolvedValue({ count: 0 });
    await expect(callTool(writer, "publish_reel", reel)).rejects.toMatchObject({ status: 409 });
  });

  it("cancels only a post that is still scheduled", async () => {
    db.scheduledPost.findFirst.mockResolvedValue({ media: [] });
    db.scheduledPost.deleteMany.mockResolvedValue({ count: 0 });
    await expect(callTool(writer, "cancel_post", { id: "p1" })).rejects.toMatchObject({ status: 409 });
    expect(db.scheduledPost.deleteMany.mock.calls[0][0].where).toMatchObject({ status: "SCHEDULED" });
    db.scheduledPost.findFirst.mockResolvedValue(null);
    await expect(callTool(writer, "cancel_post", { id: "p1" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("reel upload link", () => {
  const link = async () => (await callTool(writer, "create_reel_upload", { fileName: "farm.mp4" })) as { mediaId: string; uploadUrl: string };

  it("stores a video under the promised id", async () => {
    const { mediaId, uploadUrl } = await link();
    expect((await put(uploadUrl, mp4)).status).toBe(201);
    expect(db.postMedia.create.mock.calls[0][0].data).toMatchObject({ id: mediaId, workspaceId: "w", kind: "VIDEO", size: mp4.length });
    expect(await fs.readdir(dir)).toEqual([mediaId]);
  });

  it("refuses reuse, forged or expired links, revoked keys and files that are not videos", async () => {
    const { uploadUrl } = await link();
    expect((await put(uploadUrl, Buffer.from("this is not a video"))).status).toBe(415);
    expect((await put(`${uploadUrl}x`, mp4)).status).toBe(401);
    db.postMedia.findUnique.mockResolvedValue({ id: "m" });
    expect((await put(uploadUrl, mp4)).status).toBe(409);
    db.postMedia.findUnique.mockResolvedValue(null);
    db.postMedia.create.mockRejectedValueOnce({ code: "P2002" });
    expect((await put(uploadUrl, mp4)).status).toBe(409);
    db.serviceKey.findUnique.mockResolvedValue({ ...key, revokedAt: new Date() });
    expect((await put(uploadUrl, mp4)).status).toBe(401);
    const old = signUploadTicket({ id: "m", workspaceId: "w", keyId: "k", name: "a.mp4", mimeType: "video/mp4", expires: 1 });
    expect(() => readUploadTicket(old)).toThrow("expired");
    await expect(callTool(writer, "create_reel_upload", { fileName: "a.avi" })).rejects.toMatchObject({ status: 400 });
  });
});

describe("creating a publishing key", () => {
  const create = (body: object) => createKey(new Request("https://example.test/api/integrations/keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Editor", ...body }) }));
  it("needs chosen accounts and this workspace's Pages", async () => {
    db.serviceKey.create.mockResolvedValue({ id: "k" });
    const body = { scopes: ["insights:read", "posts:write"], instagramAccountIds: ["ig1"], facebookPageIds: ["fb1"] };
    expect((await create({ ...body, instagramAccountIds: undefined })).status).toBe(400);
    expect((await create({ ...body, facebookPageIds: ["fb1", "foreign"] })).status).toBe(404);
    expect((await create({ ...body, scopes: ["insights:read"] })).status).toBe(400);
    expect((await create(body)).status).toBe(201);
    expect(db.serviceKey.create.mock.calls[0][0].data).toMatchObject({ facebookPageIds: ["fb1"], instagramAccountIds: ["ig1"] });
  });
});
