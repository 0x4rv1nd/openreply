import { judgeFollowUp, type FollowUpVerdict } from "@/lib/ai/follow-up";
import { isCommercialEnquiry } from "@/lib/ai/campaign-message";
import { isAiDisabledFor } from "@/lib/ai/disabled-accounts";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { prisma } from "@/lib/db/client";
import {
  classifySendError,
  isConfirmedSendRejection,
} from "@/lib/instagram/delivery-errors";
import {
  createInstagramContext,
  getConversationMessages,
  getConversations,
  hasInstagramCredentials,
  sendDirectMessage,
} from "@/lib/instagram/provider";
import { decryptToken } from "@/lib/meta/oauth";
import { renderMessageWithoutLink } from "@/lib/tracking/message";
import { FOLLOWUP_JOB_NAME, getDMQueue, type ProcessFollowUpJob } from "./client";
import { ownMessageTest } from "./own-messages";

// A reminder for customers who wrote to us and then went quiet. A follow-up
// with a delay of an hour or more works this way; a shorter one stays the
// thank-you note sent right after the details.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REMINDER_MIN_DELAY_MINUTES = 60;
/** Instagram closes the chat 24 hours after their last message; stop a little before. */
const WINDOW_MS = DAY - 15 * MINUTE;

// India has no daylight saving, so a fixed offset is exact.
const IST_OFFSET_MS = 5.5 * HOUR;
const QUIET_FROM_HOUR = 21;
const QUIET_UNTIL_HOUR = 9;

/** A farm customer hears from us unless they ordered, said no or complained. */
const NO_FARM_REMINDER: FollowUpVerdict[] = ["ordered", "declined", "complaint"];

const PHONE = /\+?\d[\d\s-]{8,}\d/;

interface FollowUpSettings {
  followUpEnabled?: boolean;
  followUpMessage?: string | null;
  followUpDelayMinutes?: number | null;
}

/** Whether a campaign's follow-up is a reminder rather than a thank-you note. */
export function isReminder(automation: FollowUpSettings): boolean {
  return Boolean(
    automation.followUpEnabled &&
      automation.followUpMessage?.trim() &&
      (automation.followUpDelayMinutes ?? 0) >= REMINDER_MIN_DELAY_MINUTES
  );
}

/**
 * When to send a reminder: the delay after their last message, moved to 09:00
 * IST when that falls in the night, unless the chat would be closed by then.
 */
export function reminderTime(lastMessageAt: number, delayMinutes: number): number {
  const due = lastMessageAt + delayMinutes * MINUTE;
  const ist = new Date(due + IST_OFFSET_MS);
  const hour = ist.getUTCHours();
  if (hour >= QUIET_UNTIL_HOUR && hour < QUIET_FROM_HOUR) return due;
  if (hour >= QUIET_FROM_HOUR) ist.setUTCDate(ist.getUTCDate() + 1);
  ist.setUTCHours(QUIET_UNTIL_HOUR, 0, 0, 0);
  const morning = ist.getTime() - IST_OFFSET_MS;
  return morning < lastMessageAt + WINDOW_MS ? morning : due;
}

const claimId = (automationId: string, userId: string) => `reminder:${automationId}:${userId}`;

/**
 * Plans reminders after a customer's message or button tap. Each message plans
 * its own; when one comes due, it only goes out if that was their last message.
 */
export async function scheduleReminders({
  instagramAccountId,
  accountConnectionId,
  userId,
  messageKey,
  messageAt,
}: {
  instagramAccountId: string;
  accountConnectionId?: string;
  userId: string;
  /** Identifies the message, so a retried job does not plan a second reminder. */
  messageKey: string;
  messageAt: number;
}): Promise<void> {
  const campaigns = (
    await prisma.automation.findMany({
      where: {
        ...(accountConnectionId ? { instagramAccountId: accountConnectionId } : {}),
        isActive: true,
        followUpEnabled: true,
        instagramAccount: { instagramId: instagramAccountId },
        // Only people this campaign has already messaged.
        dmLogs: { some: { commenterId: userId, status: "SENT" } },
      },
      select: { id: true, followUpEnabled: true, followUpMessage: true, followUpDelayMinutes: true },
    })
  ).filter(isReminder);

  for (const campaign of campaigns) {
    const done = await prisma.postbackDelivery.findUnique({
      where: { id: claimId(campaign.id, userId) },
    });
    if (done) continue;
    await getDMQueue().add(
      FOLLOWUP_JOB_NAME,
      { instagramAccountId, accountConnectionId, userId, automationId: campaign.id, lastMessageAt: messageAt },
      {
        delay: Math.max(0, reminderTime(messageAt, campaign.followUpDelayMinutes) - Date.now()),
        jobId: `reminder_${campaign.id}_${Buffer.from(messageKey).toString("base64url")}`,
      }
    );
  }
}

/** Sends a planned reminder, or returns why it was not sent. */
export async function processReminder(data: ProcessFollowUpJob): Promise<string> {
  const { userId, automationId } = data;
  const lastMessageAt = data.lastMessageAt ?? 0;
  if (Date.now() > lastMessageAt + WINDOW_MS) return "the 24-hour window is closed";

  const automation = await prisma.automation.findFirst({
    where: {
      id: automationId,
      isActive: true,
      ...(data.accountConnectionId ? { instagramAccountId: data.accountConnectionId } : {}),
    },
    include: { instagramAccount: true },
  });
  if (!automation || !isReminder(automation)) return "the follow-up is turned off";
  const account = automation.instagramAccount;
  if (account.instagramId !== data.instagramAccountId || !hasInstagramCredentials(account))
    return "the account is not connected";

  const id = claimId(automationId, userId);
  if (await prisma.postbackDelivery.findUnique({ where: { id } })) return "already sent once";

  const handedOver = await prisma.aiReply.findFirst({
    where: { instagramAccountId: account.id, senderId: userId, status: { in: ["NEEDS_HUMAN", "FAILED"] } },
    select: { id: true },
  });
  if (handedOver) return "a person is handling this chat";

  const settings = await prisma.aiSettings.findUnique({ where: { workspaceId: automation.workspaceId } });
  if (settings?.mode !== "AUTO" || isAiDisabledFor(account.username)) return "the AI is turned off";

  // The chat itself decides: it also has what the team typed by hand.
  const context = await createInstagramContext(account, `reminder:${automationId}:${userId}`);
  const conversation = (await getConversations({ context, igUserId: account.instagramId })).find((c) =>
    c.participants?.data?.some((p) => p.id === userId)
  );
  if (!conversation) return "the conversation could not be read";
  const thread = (await getConversationMessages({ context, conversationId: conversation.id }))
    .map((m) => ({
      text: m.message ?? "",
      fromMe: m.from?.id === account.instagramId,
      at: m.created_time ? new Date(m.created_time).getTime() : 0,
    }))
    .reverse();
  const theirs = thread.filter((m) => !m.fromMe);
  if (theirs.some((m) => m.at > lastMessageAt)) return "the customer wrote again";

  const isOurs = await ownMessageTest(account.id, userId);
  if (thread.some((m) => m.fromMe && m.text.trim() && Date.now() - m.at < DAY && !isOurs(m.text)))
    return "the team is in this chat";

  // What they wrote under the post is not in the chat, but can say "farm" too.
  const comments = await prisma.dmLog.findMany({
    where: { instagramAccountId: account.id, commenterId: userId },
    select: { commentText: true },
    take: 20,
    orderBy: { createdAt: "desc" },
  });
  let farm =
    theirs.some((m) => isCommercialEnquiry(m.text)) || comments.some((c) => isCommercialEnquiry(c.commentText));
  const farmMessage = automation.commercialFollowUpMessage?.trim();
  if (farm && !farmMessage) return "a farm or business enquiry";
  // Farm projects take a few talks, so those customers also hear from us after
  // giving a number. A home customer who gave one is waiting for the team.
  if (!farm && theirs.some((m) => PHONE.test(m.text))) return "the customer gave a phone number";

  // A Gemini failure throws here, so the job tries again later.
  const verdict = await judgeFollowUp({ apiKey: decryptToken(settings.apiKey), messages: thread });
  farm ||= verdict === "commercial" && Boolean(farmMessage);
  if (farm ? NO_FARM_REMINDER.includes(verdict) : verdict !== "undecided")
    return `the customer is not waiting for a reminder (${verdict})`;

  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) return "the monthly DM limit is reached";
  // Claimed before sending: a crash or a second job must not send it twice.
  try {
    await prisma.postbackDelivery.create({ data: { id } });
  } catch {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
    return "already sent once";
  }
  try {
    await sendDirectMessage({
      context,
      instagramAccountId: account.instagramId,
      userId,
      message: renderMessageWithoutLink({
        message: (farm ? farmMessage : automation.followUpMessage) as string,
        commenterName: data.commenterName ?? null,
      }),
    });
  } catch (error) {
    // Not retried: a late reminder is worth less than the risk of two.
    const classified = classifySendError(error);
    if (isConfirmedSendRejection(classified))
      await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
    return `sending failed (${classified instanceof Error ? classified.message : "error"})`;
  }
  await prisma.operationalEvent
    .create({
      data: {
        workspaceId: automation.workspaceId,
        source: "WORKER",
        level: "INFO",
        message: `Reminder sent from @${account.username}`,
        payload: { automationId, userId },
      },
    })
    .catch(() => {});
  return "sent";
}
