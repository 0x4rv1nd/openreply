import { prisma } from "@/lib/db/client";

const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Whether an outgoing message came from a campaign template. Placeholders are
 * filled in (or dropped) when sending, so compare the fixed text around them.
 */
function matchesTemplate(text: string, template: string | null) {
  const parts = (template ?? "")
    .split(/\{\w+\}|https?:\/\/\S+/i)
    .map(normalize)
    .filter((part) => /[\p{L}\p{N}]/u.test(part));
  if (parts.length === 0) return false;
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return true;
}

/**
 * A test for whether the app itself (a campaign or the AI) sent a message to
 * this person. Any other outgoing message was written by someone on the team.
 */
export async function ownMessageTest(
  instagramAccountId: string,
  personId: string
): Promise<(text: string) => boolean> {
  const [previous, campaignSends, campaigns] = await Promise.all([
    prisma.aiReply.findMany({
      // Not NEEDS_HUMAN: if the team sends that draft, a person is in the chat.
      where: { instagramAccountId, senderId: personId, status: { in: ["PENDING", "SENT", "FAILED"] } },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { replyText: true },
    }),
    // Campaign DMs written for this person by the AI match no template, so
    // they are recognised by the exact text that was sent.
    prisma.dmLog.findMany({
      where: { instagramAccountId, commenterId: personId, dmText: { not: null } },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { dmText: true },
    }),
    prisma.automation.findMany({
      where: { instagramAccountId },
      select: {
        dmMessage: true,
        commercialDmMessage: true,
        openingDmMessage: true,
        followPromptMessage: true,
        followUpMessage: true,
        commercialFollowUpMessage: true,
      },
    }),
  ]);
  const sent = new Set([
    ...previous.map((r) => normalize(r.replyText ?? "")),
    ...campaignSends.map((r) => normalize(r.dmText ?? "")),
  ]);
  const templates = campaigns.flatMap((c) => Object.values(c));
  return (raw) => {
    const text = normalize(raw);
    return sent.has(text) || templates.some((template) => matchesTemplate(text, template));
  };
}
