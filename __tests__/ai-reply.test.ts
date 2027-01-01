import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    instagramAccount: { findFirst: vi.fn() },
    aiSettings: { findUnique: vi.fn() },
    aiReply: { create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(), findMany: vi.fn() },
    automation: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn(), findFirst: vi.fn() },
  },
  getConversations: vi.fn(),
  getConversationMessages: vi.fn(),
  sendDirectMessage: vi.fn(),
  draftReply: vi.fn(),
  reserve: vi.fn(),
  release: vi.fn(),
}));

vi.mock("@/app/generated/prisma/client", () => ({
  Prisma: {
    PrismaClientKnownRequestError: class extends Error {
      constructor(public code: string) {
        super(code);
      }
    },
  },
}));
vi.mock("@/lib/db/client", () => ({ prisma: m.prisma }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (v: string) => v }));
vi.mock("@/lib/ai/reply", () => ({ draftReply: m.draftReply }));
vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: m.reserve,
  releaseWorkspaceDMReservation: m.release,
}));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => ({ provider: "META" }),
  hasInstagramCredentials: () => true,
  getConversations: m.getConversations,
  getConversationMessages: m.getConversationMessages,
  sendDirectMessage: m.sendDirectMessage,
}));

import { Prisma } from "@/app/generated/prisma/client";
import { GeminiError } from "@/lib/ai/gemini";
import { MetaApiError } from "@/lib/meta/client";
import { processAiReply } from "@/lib/queue/ai-reply";

const job = {
  instagramAccountId: "ig_1",
  accountConnectionId: "row_1",
  messageId: "mid_1",
  messageText: "Do you ship to Goa?",
  senderId: "customer",
};
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const customer = (id: string, message: string, minutes: number) => ({
  id, message, from: { id: "customer" }, created_time: ago(minutes),
});
const business = (id: string, message: string, minutes: number) => ({
  id, message, from: { id: "ig_1" }, created_time: ago(minutes),
});
const inbound = customer("mid_1", job.messageText, 0);
/** Instagram returns newest first. */
const thread = (...oldestFirst: unknown[]) =>
  m.getConversationMessages.mockResolvedValue([...oldestFirst].reverse());
const outcome = () => m.prisma.aiReply.update.mock.calls.at(-1)?.[0].data;

beforeEach(() => {
  vi.resetAllMocks();
  m.prisma.instagramAccount.findFirst.mockResolvedValue({
    id: "row_1", workspaceId: "ws", instagramId: "ig_1", username: "towers",
  });
  m.prisma.aiSettings.findUnique.mockResolvedValue({ mode: "AUTO", apiKey: "key", businessInfo: "We ship across India." });
  m.prisma.aiReply.count.mockResolvedValue(0);
  m.prisma.aiReply.findMany.mockResolvedValue([]);
  m.prisma.automation.findMany.mockResolvedValue([]);
  m.prisma.dmLog.findMany.mockResolvedValue([]);
  m.getConversations.mockResolvedValue([{ id: "c1", participants: { data: [{ id: "ig_1" }, { id: "customer" }] } }]);
  thread(inbound);
  m.draftReply.mockResolvedValue({ reply: "Yes, we do!", action: "reply", unsupported: [], tooLong: false });
  m.reserve.mockResolvedValue({ allowed: true, periodStart: new Date() });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("automatic AI replies", () => {
  it("answers once with the reply alone, without an automated-reply note", async () => {
    await processAiReply(job);
    expect(m.sendDirectMessage).toHaveBeenCalledOnce();
    expect(m.sendDirectMessage.mock.calls[0][0]).toMatchObject({
      userId: "customer",
      message: "Yes, we do!",
    });
    expect(outcome()).toMatchObject({ status: "SENT" });
  });

  it("uses an account's own business info instead of the workspace's", async () => {
    m.prisma.instagramAccount.findFirst.mockResolvedValue({
      id: "row_1", workspaceId: "ws", instagramId: "ig_1", username: "printshop", aiBusinessInfo: "We make print software.",
    });
    await processAiReply(job);
    expect(m.draftReply.mock.calls[0][0]).toMatchObject({
      businessInfo: "We make print software.",
      ownBusiness: true,
    });
  });

  it.each(["OFF", "DRAFT"])("sends nothing in %s mode", async (mode) => {
    m.prisma.aiSettings.findUnique.mockResolvedValue({ mode, apiKey: "key", businessInfo: "info" });
    await processAiReply(job);
    expect(m.prisma.aiReply.create).not.toHaveBeenCalled();
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
  });

  it.each([["towers", 0], ["@Towers , other", 0], ["other", 1]])(
    "respects disabled accounts: %s",
    async (list, sends) => {
      vi.stubEnv("AI_REPLIES_DISABLED_ACCOUNTS", list);
      await processAiReply(job);
      expect(m.prisma.aiReply.create).toHaveBeenCalledTimes(sends);
      expect(m.sendDirectMessage).toHaveBeenCalledTimes(sends);
    }
  );

  it("never answers the same message twice", async () => {
    const Known = Prisma.PrismaClientKnownRequestError as unknown as new (code: string) => Error;
    m.prisma.aiReply.create.mockRejectedValue(new Known("P2002"));
    await processAiReply(job);
    expect(m.draftReply).not.toHaveBeenCalled();
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("stays out of a chat the team is writing in", async () => {
    thread(business("b1", "Hi, this is Ravi. Which city?", 60), inbound);
    await processAiReply(job);
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status: "SKIPPED", reason: "Your team is in this chat" });
  });

  it("does not mistake campaign messages or its own replies for the team", async () => {
    m.prisma.automation.findMany.mockResolvedValue([
      { dmMessage: "Hey {username}! Chat: {link} Bye", openingDmMessage: null, followPromptMessage: null, followUpMessage: null },
    ]);
    m.prisma.aiReply.findMany.mockResolvedValue([{ replyText: "Hello\n\nthere" }]);
    thread(business("b1", "Hey ravi! Chat: https://x.co/1 Bye", 60), business("b2", "Hello there", 30), inbound);
    await processAiReply(job);
    expect(m.sendDirectMessage).toHaveBeenCalledOnce();
  });

  it("does not mistake a campaign DM the AI wrote for this person for the team", async () => {
    m.prisma.dmLog.findMany.mockResolvedValue([
      { dmText: "Kiran, the 400 sq ft farm fits 28 towers.\nChat with us: https://wa.me/1" },
    ]);
    thread(business("b1", "Kiran, the 400 sq ft farm fits 28 towers.\nChat with us: https://wa.me/1", 5), inbound);
    await processAiReply(job);
    expect(m.sendDirectMessage).toHaveBeenCalledOnce();
  });

  it("skips a message that was answered or followed by a newer one", async () => {
    thread(inbound, business("b1", "Yes", 0));
    await processAiReply(job);
    thread(inbound, customer("mid_2", "And the price?", 0));
    await processAiReply(job);
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
  });

  it.each([
    { action: "human", unsupported: [] },
    { action: "reply", unsupported: ["₹500"] },
  ])("hands %o to a person and keeps the draft", async (draft) => {
    m.draftReply.mockResolvedValue({ reply: "Draft", tooLong: false, ...draft });
    await processAiReply(job);
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status: "NEEDS_HUMAN", replyText: "Draft" });
  });

  it("stops at the daily limit for one person", async () => {
    m.prisma.aiReply.count.mockResolvedValue(10);
    await processAiReply(job);
    expect(m.draftReply).not.toHaveBeenCalled();
  });

  it("respects auto-reply being turned off while Gemini was writing", async () => {
    m.prisma.aiSettings.findUnique
      .mockResolvedValueOnce({ mode: "AUTO", apiKey: "key", businessInfo: "info" })
      .mockResolvedValueOnce({ mode: "OFF" });
    await processAiReply(job);
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("gives the claim back for a temporary Gemini failure, so the job can retry", async () => {
    m.draftReply.mockRejectedValue(new GeminiError("busy", true));
    await expect(processAiReply(job)).rejects.toThrow("busy");
    expect(m.prisma.aiReply.delete).toHaveBeenCalledWith({ where: { id: "mid_1" } });
  });

  it("does not retry a failed send, and returns the quota only when it surely failed", async () => {
    m.sendDirectMessage.mockRejectedValueOnce(new Error("socket hang up"));
    await processAiReply(job);
    expect(m.release).not.toHaveBeenCalled();
    m.sendDirectMessage.mockRejectedValueOnce(new MetaApiError(10, undefined, undefined, "window closed"));
    await processAiReply(job);
    expect(m.release).toHaveBeenCalledOnce();
    expect(m.prisma.aiReply.delete).not.toHaveBeenCalled();
  });
});

describe("Telegram alerts", () => {
  const fetchMock = vi.fn();
  const alertText = () => JSON.parse(fetchMock.mock.calls[0][1].body).text as string;

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:secret");
    vi.stubEnv("TELEGRAM_CHAT_ID", "42");
    m.getConversations.mockResolvedValue([
      { id: "c1", participants: { data: [{ id: "ig_1", username: "towers" }, { id: "customer", username: "ravi" }] } },
    ]);
    m.draftReply.mockResolvedValue({ reply: "Draft", action: "human", unsupported: [], tooLong: false });
  });

  it("names the customer, the account and the message", async () => {
    await processAiReply(job);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).chat_id).toBe("42");
    for (const part of ["@towers", "@ravi", job.messageText, "Draft"]) expect(alertText()).toContain(part);
  });

  it("uses a name from an earlier campaign DM when the chat cannot be read", async () => {
    m.getConversations.mockResolvedValue([]);
    m.prisma.dmLog.findFirst.mockResolvedValue({ commenterName: "ravi_old" });
    await processAiReply(job);
    expect(alertText()).toContain("@ravi_old");
  });

  it("alerts when the AI reply failed", async () => {
    m.draftReply.mockRejectedValue(new GeminiError("refused", false));
    await processAiReply(job);
    expect(alertText()).toContain("refused");
  });

  it("stays silent for answered chats and when it is not set up", async () => {
    m.draftReply.mockResolvedValue({ reply: "Yes", action: "reply", unsupported: [], tooLong: false });
    await processAiReply(job);
    vi.stubEnv("TELEGRAM_CHAT_ID", "");
    m.draftReply.mockResolvedValue({ reply: "Draft", action: "human", unsupported: [], tooLong: false });
    await processAiReply(job);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes on a customer's number even when the AI answered by itself", async () => {
    m.draftReply.mockResolvedValue({ reply: "Thank you!", action: "reply", unsupported: [], tooLong: false });
    const text = "Pune, 98450 12345";
    thread({ ...inbound, text });
    await processAiReply({ ...job, messageText: text });
    expect(outcome()).toMatchObject({ status: "SENT" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(alertText()).toContain("https://wa.me/919845012345");
    expect(alertText()).toContain("@ravi");
  });

  it("keeps the outcome and hides the token when Telegram is down", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error("failed https://api.telegram.org/bot123:secret"));
    await processAiReply(job);
    expect(outcome()).toMatchObject({ status: "NEEDS_HUMAN" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
  });
});
