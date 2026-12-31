import { isAiDisabledFor } from "@/lib/ai/disabled-accounts";
import { prisma } from "@/lib/db/client";

// A person gets a campaign's contact details at most once a day per account.
// Before this, every keyword they typed (comment "Farm", then DM "Farm", then
// "How much does it cost?") sent the same template again, three in two minutes.
// After the first, their questions go to the AI, which answers them in person.

export const CAMPAIGN_DM_WINDOW_MS =
  Number(process.env.CAMPAIGN_DM_WINDOW_HOURS || 24) * 60 * 60 * 1000;

/**
 * Which campaign's messages the once-a-day rule counts. Normally every campaign
 * of the account (undefined), because the AI answers whatever is asked next.
 * Where the AI is turned off nobody would answer, so each campaign may message
 * a person once a day: "price?" after the shop details still gets its reply.
 */
export function onceADayScope(
  username: string,
  automationId: string
): string | undefined {
  return isAiDisabledFor(username) ? automationId : undefined;
}

function sentSince(since: Date) {
  return [
    { status: "SENT" as const, dmSentAt: { gte: since } },
    { dmDeliveryUnconfirmed: true, updatedAt: { gte: since } },
  ];
}

/**
 * Whether this person already received a campaign's details (the reveal) from
 * this account within the window: a reply to a DM keyword, a reveal after a
 * button tap, or a comment DM from a campaign without an opening DM, which is
 * itself the details. With an automationId, only that campaign's counts.
 */
export async function detailsSentRecently(
  instagramAccountId: string,
  userId: string,
  now = Date.now(),
  automationId?: string
): Promise<boolean> {
  const since = new Date(now - CAMPAIGN_DM_WINDOW_MS);
  const found = await prisma.dmLog.findFirst({
    where: {
      instagramAccountId,
      commenterId: userId,
      ...(automationId ? { automationId } : {}),
      AND: [
        { OR: sentSince(since) },
        {
          OR: [
            { commentId: { startsWith: "dm:" } },
            { commentId: { startsWith: "reveal:" } },
            {
              NOT: [{ commentId: { startsWith: "dm:" } }, { commentId: { startsWith: "reveal:" } }],
              automation: { openingDmEnabled: false },
              // Sent while the opening DM was still on: a button message whose
              // details have not gone out, so a tap on it must still work.
              OR: [
                { automation: { openingDmMessage: null } },
                { dmText: { contains: "http" } },
              ],
            },
          ],
        },
      ],
    },
    select: { id: true },
  });
  return Boolean(found);
}

/**
 * Whether this account already sent this person any campaign DM within the
 * window for another comment: a second comment the same day gets the public
 * reply only, not the whole conversation again. With an automationId, only
 * that campaign's DMs count.
 */
export async function campaignDmSentRecently(
  instagramAccountId: string,
  userId: string,
  exceptCommentId: string,
  now = Date.now(),
  automationId?: string
): Promise<boolean> {
  const since = new Date(now - CAMPAIGN_DM_WINDOW_MS);
  const found = await prisma.dmLog.findFirst({
    where: {
      instagramAccountId,
      commenterId: userId,
      commentId: { not: exceptCommentId },
      ...(automationId ? { automationId } : {}),
      OR: sentSince(since),
    },
    select: { id: true },
  });
  return Boolean(found);
}

/**
 * What this person last wrote to a campaign (their comment or DM keyword), for
 * writing the details message about it. Button taps carry no text.
 */
export async function latestCustomerText(
  automationId: string,
  userId: string
): Promise<string | null> {
  const log = await prisma.dmLog.findFirst({
    where: {
      automationId,
      commenterId: userId,
      NOT: { commentId: { startsWith: "reveal:" } },
    },
    orderBy: { createdAt: "desc" },
    select: { commentText: true },
  });
  return log?.commentText ?? null;
}
