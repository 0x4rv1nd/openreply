import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    automation: { findMany: vi.fn(), findFirst: vi.fn() },
    postbackDelivery: { findUnique: vi.fn(), create: vi.fn() },
    aiReply: { findFirst: vi.fn() },
    aiSettings: { findUnique: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  add: vi.fn(),
  getConversations: vi.fn(),
  getConversationMessages: vi.fn(),
  sendDirectMessage: vi.fn(),
  judge: vi.fn(),
  isOurs: vi.fn(),
  reserve: vi.fn(),
  release: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: m.prisma }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (v: string) => v }));
vi.mock("@/lib/ai/follow-up", () => ({ judgeFollowUp: m.judge }));
vi.mock("@/lib/queue/own-messages", () => ({ ownMessageTest: async () => m.isOurs }));
vi.mock("@/lib/queue/client", () => ({ FOLLOWUP_JOB_NAME: "process-followup", getDMQueue: () => ({ add: m.add }) }));
vi.mock("@/lib/billing/usage", () => ({ reserveWorkspaceDMSend: m.reserve, releaseWorkspaceDMReservation: m.release }));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => ({ provider: "META" }),
  hasInstagramCredentials: () => true,
  getConversations: m.getConversations,
  getConversationMessages: m.getConversationMessages,
  sendDirectMessage: m.sendDirectMessage,
}));

import { isReminder, processReminder, reminderTime, scheduleReminders } from "@/lib/queue/follow-up";

const ist = (time: string) => Date.parse(`2027-01-05T${time}:00+05:30`);
const NOW = ist("15:00");
const LAST = ist("12:00");
const reminder = { followUpEnabled: true, followUpMessage: "Still thinking? 🌱", followUpDelayMinutes: 180 };
const data = { instagramAccountId: "ig", accountConnectionId: "row", userId: "u", automationId: "a", lastMessageAt: LAST };
const msg = (text: string, fromMe: boolean, at: number) => ({
  id: String(at), message: text, from: { id: fromMe ? "ig" : "u" }, created_time: new Date(at).toISOString(),
});
/** Instagram returns newest first. */
const thread = (...oldestFirst: unknown[]) => m.getConversationMessages.mockResolvedValue([...oldestFirst].reverse());

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ now: NOW });
  m.prisma.automation.findFirst.mockResolvedValue({
    id: "a", workspaceId: "ws", ...reminder, instagramAccount: { id: "row", instagramId: "ig", username: "towers" },
  });
  m.prisma.automation.findMany.mockResolvedValue([{ id: "a", ...reminder }]);
  m.prisma.postbackDelivery.findUnique.mockResolvedValue(null);
  m.prisma.aiReply.findFirst.mockResolvedValue(null);
  m.prisma.aiSettings.findUnique.mockResolvedValue({ mode: "AUTO", apiKey: "key", businessInfo: "info" });
  m.prisma.dmLog.findMany.mockResolvedValue([{ commentText: "Price" }]);
  m.prisma.operationalEvent.create.mockResolvedValue({});
  m.getConversations.mockResolvedValue([{ id: "c", participants: { data: [{ id: "u" }] } }]);
  thread(msg("Prices…", true, LAST - 60_000), msg("2 Pune", false, LAST - 1000), msg("Which size?", true, LAST + 5000));
  m.isOurs.mockReturnValue(true);
  m.judge.mockResolvedValue("undecided");
  m.reserve.mockResolvedValue({ allowed: true, periodStart: new Date() });
});

afterEach(() => vi.useRealTimers());

describe("when a reminder is due", () => {
  it("waits three hours, or until 09:00 IST when that falls in the night", () => {
    expect(reminderTime(ist("12:00"), 180)).toBe(ist("15:00"));
    expect(reminderTime(ist("17:59"), 180)).toBe(ist("20:59"));
    expect(reminderTime(ist("18:00"), 180)).toBe(ist("09:00") + 86_400_000);
    expect(reminderTime(ist("23:00"), 180)).toBe(ist("09:00") + 86_400_000);
    expect(reminderTime(ist("02:00"), 180)).toBe(ist("09:00"));
  });

  it("goes out at night when the morning would be past the 24-hour window", () => {
    expect(reminderTime(ist("08:00"), 14 * 60)).toBe(ist("22:00"));
  });

  it("leaves short follow-ups as the thank-you note they were", () => {
    expect(isReminder(reminder)).toBe(true);
    expect(isReminder({ ...reminder, followUpDelayMinutes: 5 })).toBe(false);
    expect(isReminder({ ...reminder, followUpEnabled: false })).toBe(false);
  });
});

describe("planning a reminder", () => {
  const event = { instagramAccountId: "ig", accountConnectionId: "row", userId: "u", messageKey: "mid:1", messageAt: NOW };

  it("counts from the customer's message, for campaigns that messaged them", async () => {
    await scheduleReminders(event);
    expect(m.prisma.automation.findMany.mock.calls[0][0].where).toMatchObject({
      followUpEnabled: true,
      dmLogs: { some: { commenterId: "u", status: "SENT" } },
    });
    const [, job, options] = m.add.mock.calls[0];
    expect(job).toMatchObject({ automationId: "a", userId: "u", lastMessageAt: NOW });
    expect(options.delay).toBe(3 * 60 * 60_000);
    expect(options.jobId).not.toContain(":");
  });

  it("plans none for someone who already had one", async () => {
    m.prisma.postbackDelivery.findUnique.mockResolvedValue({ id: "x" });
    await scheduleReminders(event);
    expect(m.add).not.toHaveBeenCalled();
  });
});

describe("sending a reminder", () => {
  it("sends the campaign's text once, claimed before the send", async () => {
    await expect(processReminder(data)).resolves.toBe("sent");
    expect(m.sendDirectMessage.mock.calls[0][0]).toMatchObject({ userId: "u", message: reminder.followUpMessage });
    expect(m.prisma.postbackDelivery.create.mock.invocationCallOrder[0]).toBeLessThan(
      m.sendDirectMessage.mock.invocationCallOrder[0]
    );
  });

  const cases: [string, () => void, RegExp][] = [
    ["the window closed", () => vi.setSystemTime(LAST + 24 * 60 * 60_000), /window is closed/],
    ["it was turned off", () => m.prisma.automation.findFirst.mockResolvedValue(null), /turned off/],
    ["one was sent before", () => m.prisma.postbackDelivery.findUnique.mockResolvedValue({ id: "x" }), /already sent/],
    ["another job claims it first", () => m.prisma.postbackDelivery.create.mockRejectedValue(new Error("P2002")), /already sent/],
    ["the chat went to a person", () => m.prisma.aiReply.findFirst.mockResolvedValue({ id: "r" }), /a person/],
    ["the team typed in the chat", () => m.isOurs.mockReturnValue(false), /team is in this chat/],
    ["the customer wrote again", () => thread(msg("ok", false, LAST + 60_000)), /wrote again/],
    ["they gave a phone number", () => thread(msg("call 98450 12345", false, LAST - 1000)), /phone number/],
    ["they want a farm", () => thread(msg("for my farm", false, LAST - 1000)), /farm or business/],
    ["their comment was about a farm", () => m.prisma.dmLog.findMany.mockResolvedValue([{ commentText: "1000 sq ft" }]), /farm or business/],
    ["the chat cannot be read", () => m.getConversations.mockResolvedValue([]), /could not be read/],
    ["they ordered", () => m.judge.mockResolvedValue("ordered"), /ordered/],
    ["they said no", () => m.judge.mockResolvedValue("declined"), /declined/],
  ];
  it.each(cases)("sends nothing when %s", async (_name, arrange, reason) => {
    arrange();
    await expect(processReminder(data)).resolves.toMatch(reason);
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
  });

  describe("farm and business enquiries", () => {
    const FARM = "Have you talked to our farm team yet?";
    beforeEach(() =>
      m.prisma.automation.findFirst.mockResolvedValue({
        id: "a", workspaceId: "ws", ...reminder, commercialFollowUpMessage: FARM,
        instagramAccount: { id: "row", instagramId: "ig", username: "towers" },
      })
    );

    it.each([
      ["they wrote about a farm and gave a number", () => thread(msg("for my farm, 98450 12345", false, LAST - 1000)), "gave_contact"],
      ["their comment was about a farm", () => m.prisma.dmLog.findMany.mockResolvedValue([{ commentText: "1000 sq ft" }]), "undecided"],
      ["they answered 3", () => thread(msg("3", false, LAST - 1000)), "commercial"],
    ])("sends the farm message when %s", async (_name, arrange, verdict) => {
      arrange();
      m.judge.mockResolvedValue(verdict);
      await expect(processReminder(data)).resolves.toBe("sent");
      expect(m.sendDirectMessage.mock.calls[0][0].message).toBe(FARM);
    });

    it.each(["ordered", "declined", "complaint"])("stays quiet when they %s", async (verdict) => {
      thread(msg("for my farm", false, LAST - 1000));
      m.judge.mockResolvedValue(verdict);
      await processReminder(data);
      expect(m.sendDirectMessage).not.toHaveBeenCalled();
    });

    it("keeps the home message for home customers", async () => {
      await processReminder(data);
      expect(m.sendDirectMessage.mock.calls[0][0].message).toBe(reminder.followUpMessage);
    });
  });

  it("tries again later when Gemini fails, with nothing claimed", async () => {
    m.judge.mockRejectedValue(new Error("limit"));
    await expect(processReminder(data)).rejects.toThrow("limit");
    expect(m.prisma.postbackDelivery.create).not.toHaveBeenCalled();
  });

  it("never retries a failed send", async () => {
    m.sendDirectMessage.mockRejectedValue(new Error("network"));
    await expect(processReminder(data)).resolves.toMatch(/sending failed/);
  });
});
