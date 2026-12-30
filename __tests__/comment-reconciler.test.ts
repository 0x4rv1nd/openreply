/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readComments, reply } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
    instagramAccount: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
    processedComment: { createMany: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
  reply: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
  getUserMedia: async () => [{ id: "media" }],
  sendCommentReply: reply,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  reconcileComments,
} from "../lib/polling/comment-reconciler";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("returns the ad media ids seen for the post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ mediaId: AD }]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("never returns the post itself, so it is not swept twice", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: AD },
      { mediaId: POST },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("drops rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: null },
      { mediaId: AD },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("returns nothing when the post was never boosted", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });

  it("swallows a query failure, leaving the post itself still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, dmDeliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, dmDeliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );
});

const at = new Date().toISOString();
const comment = (id: string, text: string, from = "reader", parent_id?: string) => ({
  id, text, from: { id: from }, timestamp: at, parent_id,
});

describe("replies already posted by the owner", () => {
  it("skips a comment answered by hand, seen only through parent_id", async () => {
    queueAdd.mockReset();
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    readComments.mockResolvedValue([
      comment("answered", "AI"),
      comment("manual", "visit our site", "owner", "answered"),
      comment("open", "AI"),
    ]);
    await reconcileComments();
    expect(queueAdd.mock.calls.map(([, d]) => d.commentId)).toEqual(["open"]);
  });
});

describe("any-comment campaigns", () => {
  it("picks up every comment, but only keyword replies inside a thread", async () => {
    queueAdd.mockReset();
    const [campaign] = await mockPrisma.automation.findMany();
    mockPrisma.automation.findMany.mockResolvedValueOnce([
      { ...campaign, matchAnyWord: true, wholeWordMatch: true },
    ]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    readComments.mockResolvedValue([
      comment("emoji", "🔥"),
      comment("thanks", "thanks", "reader", "emoji"),
      comment("asks", "AI please", "reader", "emoji"),
    ]);
    await reconcileComments();
    expect(queueAdd.mock.calls.map(([, d]) => [d.commentId, d.isThreadReply])).toEqual([
      ["emoji", undefined],
      ["asks", true],
    ]);
  });
});

describe("fallback comment reply", () => {
  beforeEach(() => {
    reply.mockReset();
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.processedComment.createMany.mockReset().mockResolvedValue({ count: 1 });
    mockPrisma.instagramAccount.findMany.mockResolvedValue([
      {
        id: "row", instagramId: "owner", username: "shop",
        fallbackCommentReply: "Click the link in our bio",
        automations: [
          { postId: null, matchAnyPost: true, matchAnyWord: false, keywords: ["SHOP"], wholeWordMatch: true },
          { postId: "other", matchAnyPost: false, matchAnyWord: true, keywords: [], wholeWordMatch: true },
        ],
      },
    ]);
  });

  it("answers only new top-level comments that match no campaign", async () => {
    readComments.mockResolvedValue([
      comment("plain", "Useful!"),
      comment("keyword", "Shop"),
      comment("own", "New post", "owner"),
      comment("nested", "thanks", "reader", "x"),
      comment("done", "Nice"),
      comment("manual", "Thank you", "owner", "done"),
    ]);
    await reconcileComments();
    expect(reply.mock.calls.map(([a]) => a.commentId)).toEqual(["plain"]);
    expect(reply.mock.calls[0][0].message).toBe("Click the link in our bio");
  });

  it("never answers the same comment twice", async () => {
    mockPrisma.processedComment.createMany.mockResolvedValue({ count: 0 });
    readComments.mockResolvedValue([comment("plain", "Useful!")]);
    await reconcileComments();
    expect(reply).not.toHaveBeenCalled();
  });

  it("stops the sweep when Instagram refuses a reply", async () => {
    reply.mockRejectedValue(new Error("limit"));
    readComments.mockResolvedValue([comment("a", "Nice"), comment("b", "Wow")]);
    await reconcileComments();
    expect(reply).toHaveBeenCalledOnce();
  });
});
