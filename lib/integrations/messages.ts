import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { ApiError } from "./http";
import { accountFilter, requireScope, type ServiceContext } from "./auth";

const filters = z.object({
  since: z.string().datetime({ offset: true }).optional(),
  status: z.string().min(1).max(20).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const dmLogArgs = filters.extend({ campaignId: z.string().min(1).max(100).optional() }).strict();
export const aiReplyArgs = filters.strict();

const dmStatuses = ["PENDING", "SENT", "FAILED", "SKIPPED_DEDUP", "SKIPPED_RATE_LIMIT", "SKIPPED_PLAN_LIMIT", "SKIPPED_NO_MATCH"] as const;
const aiStatuses = ["PENDING", "SENT", "SKIPPED", "NEEDS_HUMAN", "FAILED"] as const;

function statusFilter<T extends string>(status: string | undefined, allowed: readonly T[]) {
  if (status === undefined) return undefined;
  const upper = status.toUpperCase() as T;
  if (!allowed.includes(upper)) throw new ApiError(`status must be one of ${allowed.join(", ")}`);
  return upper;
}

/** Campaign DM outcomes, newest first. Customer text is returned as sent to the account. */
export async function listDmLogs(context: ServiceContext, args: unknown) {
  requireScope(context, "messages:read");
  const input = dmLogArgs.safeParse(args);
  if (!input.success) throw new ApiError("Invalid tool arguments");
  const { since, status, limit, campaignId } = input.data;
  return prisma.dmLog.findMany({
    where: {
      workspaceId: context.workspaceId,
      ...accountFilter(context),
      ...(campaignId ? { automationId: campaignId } : {}),
      ...(since ? { createdAt: { gte: new Date(since) } } : {}),
      ...(status ? { status: statusFilter(status, dmStatuses) } : {}),
    },
    select: {
      id: true, createdAt: true, status: true, matchedKeyword: true, commentText: true,
      commenterName: true, dmSentAt: true, errorMessage: true, dmDeliveryUnconfirmed: true,
      publicReplySentAt: true, publicReplyError: true, dmText: true, publicReplyText: true,
      automation: { select: { id: true, name: true } },
      instagramAccount: { select: { username: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: limit,
  });
}

/** Messages the AI considered, with what it wrote and why it did or did not send. */
export async function listAiReplies(context: ServiceContext, args: unknown) {
  requireScope(context, "messages:read");
  const input = aiReplyArgs.safeParse(args);
  if (!input.success) throw new ApiError("Invalid tool arguments");
  const { since, status, limit } = input.data;
  const rows = await prisma.aiReply.findMany({
    where: {
      workspaceId: context.workspaceId,
      ...accountFilter(context),
      ...(since ? { createdAt: { gte: new Date(since) } } : {}),
      ...(status ? { status: statusFilter(status, aiStatuses) } : {}),
    },
    select: {
      id: true, createdAt: true, instagramAccountId: true, messageText: true,
      replyText: true, status: true, reason: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: limit,
  });
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId: context.workspaceId, id: { in: [...new Set(rows.map(r => r.instagramAccountId))] } },
    select: { id: true, username: true },
  });
  const names = new Map(accounts.map(a => [a.id, a.username]));
  return rows.map(({ instagramAccountId, ...row }) => ({ ...row, account: names.get(instagramAccountId) ?? null }));
}
