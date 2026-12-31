import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ prisma: { dmLog: { findFirst: vi.fn() } } }));
vi.mock("@/lib/db/client", () => ({ prisma: m.prisma }));

import {
  CAMPAIGN_DM_WINDOW_MS,
  campaignDmSentRecently,
  detailsSentRecently,
  latestCustomerText,
  onceADayScope,
} from "@/lib/queue/campaign-dedup";

const NOW = Date.parse("2026-12-27T10:00:00Z");

describe("once a day per person", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.prisma.dmLog.findFirst.mockResolvedValue(null);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("looks back one day for details sent to this person from this account", async () => {
    expect(CAMPAIGN_DM_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    await expect(detailsSentRecently("acc", "user", NOW)).resolves.toBe(false);
    const where = m.prisma.dmLog.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ instagramAccountId: "acc", commenterId: "user" });
    const sent = where.AND[0].OR;
    expect(sent[0]).toEqual({ status: "SENT", dmSentAt: { gte: new Date(NOW - CAMPAIGN_DM_WINDOW_MS) } });
    expect(sent[1]).toMatchObject({ dmDeliveryUnconfirmed: true });
    // Details: a DM keyword reply, a reveal, or a comment DM with no opening DM.
    const kinds = where.AND[1].OR;
    expect(kinds[0]).toEqual({ commentId: { startsWith: "dm:" } });
    expect(kinds[1]).toEqual({ commentId: { startsWith: "reveal:" } });
    expect(kinds[2]).toMatchObject({ automation: { openingDmEnabled: false } });
    // A button message from before the opening DM was turned off is not the details.
    expect(kinds[2].OR).toEqual([
      { automation: { openingDmMessage: null } },
      { dmText: { contains: "http" } },
    ]);

    m.prisma.dmLog.findFirst.mockResolvedValue({ id: "log" });
    await expect(detailsSentRecently("acc", "user", NOW)).resolves.toBe(true);
  });

  it("counts any campaign DM except the one for this comment", async () => {
    m.prisma.dmLog.findFirst.mockResolvedValue({ id: "log" });
    await expect(campaignDmSentRecently("acc", "user", "c1", NOW)).resolves.toBe(true);
    expect(m.prisma.dmLog.findFirst.mock.calls[0][0].where).toMatchObject({
      instagramAccountId: "acc",
      commenterId: "user",
      commentId: { not: "c1" },
    });
  });

  it("counts each campaign on its own only where the AI is turned off", async () => {
    vi.stubEnv("AI_REPLIES_DISABLED_ACCOUNTS", "qrpress.in");
    expect(onceADayScope("qrpress.in", "price")).toBe("price");
    expect(onceADayScope("verticalhydrofarming", "price")).toBeUndefined();

    await detailsSentRecently("acc", "user", NOW, "price");
    await campaignDmSentRecently("acc", "user", "c1", NOW, "price");
    await detailsSentRecently("acc", "user", NOW);
    const wheres = m.prisma.dmLog.findFirst.mock.calls.map((c) => c[0].where);
    expect(wheres[0]).toMatchObject({ automationId: "price" });
    expect(wheres[1]).toMatchObject({ automationId: "price" });
    expect(wheres[2]).not.toHaveProperty("automationId");
  });

  it("reads what the person last wrote, never a button tap", async () => {
    m.prisma.dmLog.findFirst.mockResolvedValue({ commentText: "Farm" });
    await expect(latestCustomerText("auto", "user")).resolves.toBe("Farm");
    expect(m.prisma.dmLog.findFirst.mock.calls[0][0].where).toMatchObject({
      NOT: { commentId: { startsWith: "reveal:" } },
    });
  });
});
