import { isAiDisabledFor } from "@/lib/ai/disabled-accounts";
import { Prisma, type AiReplyStatus } from "@/app/generated/prisma/client";
import { GeminiError } from "@/lib/ai/gemini";
import { draftReply } from "@/lib/ai/reply";
import { fitsInstagram } from "@/lib/ai/reply-checks";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { prisma } from "@/lib/db/client";
import {
  classifySendError,
  isDeliveryUnconfirmed,
} from "@/lib/instagram/delivery-errors";
import {
  createInstagramContext,
  getConversationMessages,
  getConversations,
  hasInstagramCredentials,
  sendDirectMessage,
} from "@/lib/instagram/provider";
import { getUserUsername } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { isTelegramConfigured, sendHumanAlert, sendNumberAlert } from "@/lib/ops/telegram";
import { phoneIn } from "@/lib/phone-number";
import type { ProcessMessageJob } from "./client";
import { ownMessageTest } from "./own-messages";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long the AI stays quiet after someone from the team writes in a chat. */
const HUMAN_TAKEOVER_MS = 12 * 60 * 60 * 1000;
/** Stops two bots from talking to each other, and one person running up cost. */
const MAX_REPLIES_PER_PERSON_PER_DAY = 10;
const MAX_REPLIES_PER_WORKSPACE_PER_DAY = 300;

export async function processAiReply(data: ProcessMessageJob): Promise<void> {
  const { messageId, messageText, senderId } = data;

  const account = await prisma.instagramAccount.findFirst({
    where: {
      instagramId: data.instagramAccountId,
      ...(data.accountConnectionId ? { id: data.accountConnectionId } : {}),
    },
  });
  if (!account || !hasInstagramCredentials(account)) return;
  if (isAiDisabledFor(account.username)) return;

  const { workspaceId } = account;
  const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
  const ownInfo = account.aiBusinessInfo?.trim();
  const businessInfo = ownInfo || settings?.businessInfo.trim();
  if (settings?.mode !== "AUTO" || !businessInfo) return;

  // Claim the message before doing anything else. A crash after this point
  // leaves it unanswered, which is better than answering it twice.
  try {
    await prisma.aiReply.create({
      data: {
        id: messageId,
        workspaceId,
        instagramAccountId: account.id,
        senderId,
        messageText,
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
      return;
    throw error;
  }

  let username: string | null = null;
  const findUsername = async () => {
    if (username) return username;
    try {
      const known = await prisma.dmLog.findFirst({
        where: { instagramAccountId: account.id, commenterId: senderId, commenterName: { not: null } },
        orderBy: { createdAt: "desc" },
        select: { commenterName: true },
      });
      if (known?.commenterName) return known.commenterName;
      const context = await createInstagramContext(account, `ai:${messageId}`);
      return context.provider === "META" ? await getUserUsername(context, senderId) : null;
    } catch {
      return null;
    }
  };

  const finish = async (
    status: AiReplyStatus,
    reason: string | null,
    replyText?: string
  ) => {
    await prisma.aiReply.update({
      where: { id: messageId },
      data: { status, reason, ...(replyText ? { replyText } : {}) },
    });
    if (!isTelegramConfigured()) return;
    // Whatever happened to the reply, the team promised to write to this number.
    const phone = phoneIn(messageText);
    if (phone)
      await sendNumberAlert({
        account: account.username,
        username: await findUsername(),
        phone,
        message: messageText,
      });
    if (status === "NEEDS_HUMAN" || status === "FAILED")
      await sendHumanAlert({
        account: account.username,
        username: await findUsername(),
        message: messageText,
        reason,
        draft: replyText,
      });
  };

  let reply: string;
  try {
    const since = new Date(Date.now() - DAY_MS);
    const [sentToPerson, sentByWorkspace] = await Promise.all([
      prisma.aiReply.count({
        where: { instagramAccountId: account.id, senderId, status: "SENT", createdAt: { gte: since } },
      }),
      prisma.aiReply.count({
        where: { workspaceId, status: "SENT", createdAt: { gte: since } },
      }),
    ]);
    if (sentToPerson >= MAX_REPLIES_PER_PERSON_PER_DAY)
      return await finish("NEEDS_HUMAN", "Daily AI reply limit for this person reached");
    if (sentByWorkspace >= MAX_REPLIES_PER_WORKSPACE_PER_DAY)
      return await finish("NEEDS_HUMAN", "Daily AI reply limit for this workspace reached");

    const context = await createInstagramContext(account, `ai:${messageId}`);
    const conversation = (
      await getConversations({ context, igUserId: account.instagramId })
    ).find((c) => c.participants?.data?.some((p) => p.id === senderId));
    // Without the thread we cannot tell whether the team already answered.
    if (!conversation)
      return await finish("NEEDS_HUMAN", "Could not read the conversation");
    username =
      conversation.participants?.data?.find((p) => p.id === senderId)?.username ?? null;

    const thread = (
      await getConversationMessages({ context, conversationId: conversation.id })
    )
      .map((m) => ({
        id: m.id,
        text: m.message ?? "",
        fromMe: m.from?.id === account.instagramId,
        at: m.created_time ? new Date(m.created_time).getTime() : 0,
      }))
      .reverse();

    let index = thread.findIndex((m) => m.id === messageId);
    if (index < 0)
      index = thread.findLastIndex((m) => !m.fromMe && m.text.trim() === messageText.trim());
    if (index < 0) {
      // Instagram's history can lag a few seconds behind the webhook.
      thread.push({ id: messageId, text: messageText, fromMe: false, at: Date.now() });
      index = thread.length - 1;
    }
    const later = thread.slice(index + 1);
    if (later.some((m) => m.fromMe)) return await finish("SKIPPED", "Already answered");
    if (later.some((m) => m.text.trim()))
      return await finish("SKIPPED", "The customer sent a newer message");

    const isOurs = await ownMessageTest(account.id, senderId);
    const humanWrote = thread.some(
      (m) => m.fromMe && m.text.trim() && Date.now() - m.at < HUMAN_TAKEOVER_MS && !isOurs(m.text)
    );
    if (humanWrote) return await finish("SKIPPED", "Your team is in this chat");

    const draft = await draftReply({
      apiKey: decryptToken(settings.apiKey),
      accountName: account.username,
      businessInfo,
      ownBusiness: Boolean(ownInfo),
      messages: thread,
    });
    reply = draft.reply;

    if (draft.action === "none") return await finish("SKIPPED", "No reply needed");
    if (draft.action === "human")
      return await finish("NEEDS_HUMAN", "The AI asked for a person", draft.reply);
    if (draft.unsupported.length)
      return await finish(
        "NEEDS_HUMAN",
        `Not in your business info: ${draft.unsupported.join(", ")}`,
        draft.reply
      );
    if (!fitsInstagram(reply))
      return await finish("NEEDS_HUMAN", "The reply was too long", draft.reply);

    // Someone may have switched auto-reply off while Gemini was writing.
    const current = await prisma.aiSettings.findUnique({
      where: { workspaceId },
      select: { mode: true },
    });
    if (current?.mode !== "AUTO") return await finish("SKIPPED", "Auto-reply was turned off");
  } catch (error) {
    // Nothing was sent yet. Give the claim back when a later try can work.
    if (!(error instanceof GeminiError) || error.retryable) {
      await prisma.aiReply.delete({ where: { id: messageId } });
      throw error;
    }
    return await finish("FAILED", error.message);
  }

  const usage = await reserveWorkspaceDMSend(workspaceId);
  if (!usage.allowed)
    return await finish("NEEDS_HUMAN", `Monthly DM limit reached (${usage.limit})`, reply);

  // Saved before sending so the next message recognises it as the AI's own.
  await prisma.aiReply.update({ where: { id: messageId }, data: { replyText: reply } });
  try {
    await sendDirectMessage({
      context: await createInstagramContext(account, `ai:${messageId}`),
      instagramAccountId: account.instagramId,
      userId: senderId,
      message: reply,
    });
  } catch (error) {
    const classified = classifySendError(error);
    if (!isDeliveryUnconfirmed(classified))
      await releaseWorkspaceDMReservation(workspaceId, usage.periodStart);
    // Never retried: the message may have arrived, and a person can still reply.
    return await finish(
      "FAILED",
      classified instanceof Error ? classified.message : "Failed to send message"
    );
  }
  await finish("SENT", null);
}
