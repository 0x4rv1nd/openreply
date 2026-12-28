import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/provider";
import { cachedReels } from "@/lib/integrations/insights";
import { ApiError } from "@/lib/integrations/http";
import { getUserUsername, handleResponse, instagramGraphBase } from "@/lib/meta/client";
import { getWorkerHealth } from "@/lib/ops/worker-health";

const TAP = "(button tap)";
const DAY = 86_400_000;
const PAGE = 30;
const STUCK_MS = 15 * 60_000;
/** Repeat messages were fixed at this moment (0ef325f). Older ones need no action, so they are not listed. */
export const REPEATS_FIXED_AT = new Date("2026-12-27T04:22:00Z");

/** Plain words for a stored error, which may be Meta's own, in any language. */
export function explainError(error: string | null) {
  if (!error) return "Instagram gave no reason.";
  if (/sub=2534023/.test(error)) return "This comment had already been answered, so Instagram refused a second DM.";
  if (/sub=2534022|code=10\b/.test(error)) return "Instagram's reply window had closed. Message them yourself from the app.";
  if (/unconfirmed/i.test(error)) return "Instagram did not confirm the DM, so it was not tried again. Check the inbox.";
  if (/code=190|expired/i.test(error)) return "The Instagram login expired. Reconnect the account in OpenReply.";
  if (/code=(4|17|613|80002)\b|rate limit/i.test(error)) return "Instagram's sending limit was reached.";
  return error.replace(/\s*\(\/v[\d.]+\/.*$/, "").slice(0, 200);
}

export function explainStatus(status: string, error: string | null) {
  switch (status) {
    case "SENT": return null;
    case "PENDING": return "Waiting to send.";
    case "FAILED": return explainError(error);
    case "SKIPPED_DEDUP": return error && !/code=/.test(error) ? error : "Skipped so this person did not get the same DM twice.";
    case "SKIPPED_RATE_LIMIT": return "Skipped: the hourly DM limit was reached.";
    default: return "Skipped.";
  }
}

type LogRow = {
  id: string; automationId: string; instagramAccountId: string; commenterId: string; commenterName: string | null;
  commentText: string; commentId: string; status: string; createdAt: Date; publicReplySentAt: Date | null;
};

/** The same comment answered twice, or one person sent a campaign's DM again within a day. */
export function findDuplicates(rows: LogRow[]) {
  const sorted = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const found: { row: LogRow; what: string }[] = [];
  const dms = new Set<string>(), replies = new Set<string>(), last = new Map<string, number>();
  for (const row of sorted) {
    if (row.commentText === TAP) continue;
    if (row.publicReplySentAt) {
      if (replies.has(row.commentId)) found.push({ row, what: "Got two public replies on one comment" });
      replies.add(row.commentId);
    }
    if (row.status !== "SENT") continue;
    const person = `${row.automationId}:${row.commenterId}`;
    const before = last.get(person);
    if (dms.has(row.commentId)) found.push({ row, what: "Got two DMs for one comment" });
    else if (before !== undefined && row.createdAt.getTime() - before < DAY) found.push({ row, what: "Got the same campaign's DM twice within a day" });
    dms.add(row.commentId);
    last.set(person, row.createdAt.getTime());
  }
  return found;
}

const logFields = {
  id: true, automationId: true, instagramAccountId: true, commenterId: true, commenterName: true, commentText: true,
  commentId: true, status: true, createdAt: true, publicReplySentAt: true, publicReplyError: true, errorMessage: true,
} as const;

// AI replies store only Instagram's id for the sender.
const names = new Map<string, string | null>();
async function senderNames(senders: { senderId: string; instagramAccountId: string }[]) {
  const ids = [...new Set(senders.map((s) => s.senderId))];
  const known = await prisma.dmLog.findMany({
    where: { commenterId: { in: ids }, commenterName: { not: null } },
    distinct: ["commenterId"], select: { commenterId: true, commenterName: true },
  });
  const result = new Map(known.map((k) => [k.commenterId, k.commenterName]));
  const missing = ids.filter((id) => !result.has(id));
  const fresh = missing.filter((id) => !names.has(id)).slice(0, 15);
  if (names.size > 2000) names.clear();
  if (fresh.length) {
    const accounts = new Map((await prisma.instagramAccount.findMany({
      where: { id: { in: [...new Set(senders.map((s) => s.instagramAccountId))] }, provider: "META" },
    })).map((a) => [a.id, a]));
    await Promise.all(fresh.map(async (id) => {
      const account = accounts.get(senders.find((s) => s.senderId === id)!.instagramAccountId);
      if (!account) return;
      const name = await createInstagramContext(account).then((c) => c.provider === "META" ? getUserUsername(c, id) : null).catch(() => null);
      names.set(id, name);
    }));
  }
  for (const id of missing) result.set(id, names.get(id) ?? null);
  return result;
}

export interface Issue { id: string; at: string; account: string; user: string | null; title: string; detail: string }

export async function getOverview(workspaceId: string, { days, zone }: { days: number; zone: string }) {
  const now = new Date();
  const dayOf = (date: Date) => date.toLocaleDateString("en-CA", { timeZone: zone });
  const labels = Array.from({ length: days }, (_, i) => dayOf(new Date(now.getTime() - (days - 1 - i) * DAY)));
  const since = new Date(now.getTime() - (days + 1) * DAY);
  const inRange = <T extends { createdAt: Date }>(rows: T[]) => rows.filter((r) => labels.includes(dayOf(r.createdAt)));

  const [accounts, allLogs, allAi, failedPosts, health] = await Promise.all([
    prisma.instagramAccount.findMany({
      where: { workspaceId }, orderBy: { username: "asc" },
      select: { id: true, username: true, tokenExpiresAt: true, followerSnapshots: { orderBy: { date: "desc" }, take: 32, select: { date: true, followersCount: true } } },
    }),
    // One extra day so a repeat DM just after midnight is still seen.
    prisma.dmLog.findMany({ where: { workspaceId, createdAt: { gte: since } }, select: logFields, orderBy: { createdAt: "desc" }, take: 10_000 }),
    prisma.aiReply.findMany({ where: { workspaceId, createdAt: { gte: since }, status: { in: ["FAILED", "NEEDS_HUMAN"] } }, orderBy: { createdAt: "desc" }, take: 100 }),
    prisma.postTarget.findMany({
      where: { status: "FAILED", post: { workspaceId, scheduledAt: { gte: since } } },
      include: { post: { select: { scheduledAt: true } }, instagramAccount: { select: { username: true } }, facebookPage: { select: { name: true } } },
    }),
    getWorkerHealth().catch(() => null),
  ]);
  const username = new Map(accounts.map((a) => [a.id, a.username]));
  const logs = inRange(allLogs), ai = inRange(allAi);
  const people = await senderNames(ai);

  const issues: Issue[] = [];
  const logIssue = (row: LogRow, title: string, detail: string, suffix = "") => issues.push({
    id: row.id + suffix, at: row.createdAt.toISOString(), account: username.get(row.instagramAccountId) ?? "", user: row.commenterName, title, detail,
  });
  for (const row of logs) {
    if (row.status === "FAILED") logIssue(row, "DM not sent", explainError(row.errorMessage));
    if (row.status === "SKIPPED_RATE_LIMIT") logIssue(row, "DM not sent", "The hourly DM limit was reached.");
    if (row.status === "PENDING" && now.getTime() - row.createdAt.getTime() > STUCK_MS) logIssue(row, "DM is stuck", "It has been waiting for more than 15 minutes.");
    if (row.publicReplyError && !row.publicReplySentAt) logIssue(row, "Public reply not posted", explainError(row.publicReplyError), "r");
  }
  for (const { row, what } of findDuplicates(allLogs)) if (row.createdAt >= REPEATS_FIXED_AT && labels.includes(dayOf(row.createdAt))) logIssue(row, "Duplicate message", what, "d");
  for (const row of ai) issues.push({
    id: row.id, at: row.createdAt.toISOString(), account: username.get(row.instagramAccountId) ?? "", user: people.get(row.senderId) ?? null,
    title: row.status === "FAILED" ? "AI could not reply" : "Needs your reply", detail: `They wrote: “${row.messageText.slice(0, 200)}”`,
  });
  for (const t of failedPosts) issues.push({
    id: t.id, at: t.post.scheduledAt.toISOString(), account: t.instagramAccount?.username ?? t.facebookPage?.name ?? "", user: null,
    title: "Post not published", detail: t.error ?? "No reason was given.",
  });
  issues.sort((a, b) => b.at.localeCompare(a.at));

  const alerts: string[] = [];
  if (!health?.healthy) alerts.push("Automatic DMs may have stopped: the OpenReply worker is not responding.");
  for (const a of accounts) if (a.tokenExpiresAt && a.tokenExpiresAt.getTime() - now.getTime() < 7 * DAY)
    alerts.push(a.tokenExpiresAt <= now ? `@${a.username}'s login expired. Reconnect it in OpenReply.` : `@${a.username}'s login expires within 7 days.`);

  const summary = (rows: typeof logs) => {
    const key = (r: LogRow) => `${r.instagramAccountId}:${r.commenterId}`;
    const messaged = new Set(rows.filter((r) => r.status === "SENT" && r.commentText !== TAP).map(key));
    const tapped = new Set(rows.filter((r) => r.status === "SENT" && r.commentText === TAP).map(key));
    return { people: messaged.size, tapped: [...messaged].filter((k) => tapped.has(k)).length };
  };
  const perDay = new Map(labels.map((label) => [label, 0]));
  for (const r of logs) if (r.status === "SENT" && r.commentText !== TAP) perDay.set(dayOf(r.createdAt), (perDay.get(dayOf(r.createdAt)) ?? 0) + 1);

  return {
    checkedAt: now.toISOString(), alerts, issues: issues.slice(0, 100), issueCount: issues.length,
    ...summary(logs),
    daily: [...perDay].map(([date, count]) => ({ date, count })),
    accounts: accounts.map((a) => {
      const [latest] = a.followerSnapshots;
      const start = a.followerSnapshots.find((s) => s.date.toISOString().slice(0, 10) < labels[0]);
      return {
        username: a.username, ...summary(logs.filter((r) => r.instagramAccountId === a.id)),
        followers: latest?.followersCount ?? null,
        followersGained: latest && start ? latest.followersCount - start.followersCount : null,
      };
    }),
  };
}

/** Finds which post each logged comment is on. One Instagram request per comment, once. */
async function linkComments(account: Parameters<typeof createInstagramContext>[0] & { id: string }) {
  const rows = await prisma.dmLog.findMany({
    where: { instagramAccountId: account.id, mediaId: null, NOT: [{ commentId: { startsWith: "dm:" } }, { commentId: { startsWith: "reveal:" } }] },
    distinct: ["commentId"], select: { commentId: true }, orderBy: { createdAt: "desc" }, take: 120,
  });
  const ids = rows.map((r) => r.commentId).filter((id) => /^\d+$/.test(id));
  if (!ids.length) return;
  const context = await createInstagramContext(account);
  if (context.provider !== "META") return;
  for (let i = 0; i < ids.length; i += 15) await Promise.all(ids.slice(i, i + 15).map(async (id) => {
    let mediaId: string;
    try {
      const url = new URL(`${instagramGraphBase(context)}/${id}`);
      url.searchParams.set("fields", "media{id}");
      const response = await fetch(url, { headers: { Authorization: `Bearer ${context.accessToken}` }, signal: AbortSignal.timeout(10_000) });
      mediaId = (await handleResponse<{ media?: { id: string } }>(response)).media?.id ?? "";
    } catch (error) {
      // 33: the comment is gone. Anything else may work next time.
      if ((error as { subcode?: number }).subcode !== 33) return;
      mediaId = "";
    }
    // Raw, so updatedAt stays put: campaign dedup reads it.
    await prisma.$executeRaw`UPDATE "DmLog" SET "mediaId" = ${mediaId} WHERE "instagramAccountId" = ${account.id} AND "commentId" = ${id}`;
  }));
}

export const median = (values: number[]) => {
  const v = [...values].sort((a, b) => a - b), mid = v.length >> 1;
  return v.length ? (v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2) : null;
};

export async function getReels(workspaceId: string, username: string) {
  const account = await prisma.instagramAccount.findFirst({ where: { workspaceId, username } });
  if (!account) throw new ApiError("Instagram account not found", 404);
  const [report] = await Promise.all([
    cachedReels(account.id, workspaceId),
    linkComments(account).catch((error) => console.error("[Phone] Comment lookup failed:", error instanceof Error ? error.message : "unknown")),
  ]);
  const ids = report.reels.map((r) => r.id);
  const [leads, taps, trials] = await Promise.all([
    prisma.dmLog.findMany({ where: { instagramAccountId: account.id, mediaId: { in: ids }, status: "SENT" }, distinct: ["mediaId", "commenterId"], select: { mediaId: true, commenterId: true } }),
    prisma.dmLog.findMany({ where: { instagramAccountId: account.id, commentText: TAP, status: "SENT" }, distinct: ["commenterId"], select: { commenterId: true } }),
    prisma.postTarget.findMany({ where: { instagramAccountId: account.id, externalId: { in: ids }, post: { trialGraduation: { not: null } } }, select: { externalId: true } }),
  ]);
  const tapped = new Set(taps.map((t) => t.commenterId)), trial = new Set(trials.map((t) => t.externalId));
  const usual = median(report.reels.flatMap((r) => (r.metrics?.views == null ? [] : [r.metrics.views])));
  return {
    account: report.account, followers: report.followers, fetchedAt: report.fetchedAt, usualViews: usual,
    reels: report.reels.map((r) => {
      const mine = leads.filter((l) => l.mediaId === r.id);
      return { ...r, caption: r.caption.slice(0, 300), trial: trial.has(r.id), leads: mine.length, tapped: mine.filter((l) => tapped.has(l.commenterId)).length };
    }),
  };
}

export async function getMessages(workspaceId: string, input: { kind: "campaign" | "ai"; show: "all" | "problems" | "untapped"; account?: string; search?: string; before?: string }) {
  const accounts = await prisma.instagramAccount.findMany({ where: { workspaceId, ...(input.account ? { username: input.account } : {}) }, select: { id: true, username: true } });
  const username = new Map(accounts.map((a) => [a.id, a.username]));
  const scope = { workspaceId, instagramAccountId: { in: accounts.map((a) => a.id) }, ...(input.before ? { createdAt: { lt: new Date(input.before) } } : {}) };
  const has = input.search ? { contains: input.search.replace(/^@/, ""), mode: "insensitive" as const } : null;

  if (input.kind === "ai") {
    const senders = has ? await prisma.dmLog.findMany({ where: { workspaceId, commenterName: has }, distinct: ["commenterId"], select: { commenterId: true }, take: 200 }) : [];
    const rows = await prisma.aiReply.findMany({
      where: { ...scope, ...(input.show === "problems" ? { status: { in: ["FAILED", "NEEDS_HUMAN"] } } : {}),
        ...(has ? { OR: [{ messageText: has }, { senderId: { in: senders.map((s) => s.commenterId) } }] } : {}) },
      orderBy: { createdAt: "desc" }, take: PAGE + 1,
    });
    const page = rows.slice(0, PAGE), people = await senderNames(page);
    return {
      next: rows.length > PAGE ? page[PAGE - 1].createdAt.toISOString() : null,
      rows: page.map((r) => ({
        id: r.id, at: r.createdAt.toISOString(), account: username.get(r.instagramAccountId) ?? "", user: people.get(r.senderId) ?? null,
        wrote: r.messageText, status: r.status, note: r.status === "SENT" ? null : r.reason, dm: r.replyText, publicReply: null, tapped: null,
      })),
    };
  }

  const where: Prisma.DmLogWhereInput[] = [scope];
  if (has) where.push({ OR: [{ commenterName: has }, { commentText: has }] });
  if (input.show === "problems") where.push({ OR: [
    { status: { in: ["FAILED", "SKIPPED_RATE_LIMIT"] } }, { publicReplyError: { not: null }, publicReplySentAt: null },
    { status: "PENDING", createdAt: { lt: new Date(Date.now() - STUCK_MS) } },
  ] });
  else where.push({ NOT: { commentText: TAP, status: "SENT" } });
  if (input.show === "untapped") {
    const taps = await prisma.dmLog.findMany({ where: { workspaceId, instagramAccountId: scope.instagramAccountId, commentText: TAP, status: "SENT" }, distinct: ["commenterId"], select: { commenterId: true } });
    where.push({ status: "SENT", commenterId: { notIn: taps.map((t) => t.commenterId) } });
  }
  const rows = await prisma.dmLog.findMany({ where: { AND: where }, orderBy: { createdAt: "desc" }, take: PAGE + 1 });
  const page = rows.slice(0, PAGE);
  const taps = await prisma.dmLog.findMany({
    where: { workspaceId, commentText: TAP, status: "SENT", commenterId: { in: page.map((r) => r.commenterId) } },
    select: { automationId: true, commenterId: true, createdAt: true },
  });
  return {
    next: rows.length > PAGE ? page[PAGE - 1].createdAt.toISOString() : null,
    rows: page.map((r) => ({
      id: r.id, at: r.createdAt.toISOString(), account: username.get(r.instagramAccountId) ?? "", user: r.commenterName,
      wrote: r.commentText === TAP ? "Tapped the button for details" : r.commentText, status: r.status as string,
      note: [explainStatus(r.status, r.errorMessage), r.publicReplyError && !r.publicReplySentAt ? `Public reply not posted: ${explainError(r.publicReplyError)}` : null].filter(Boolean).join(" ") || null,
      dm: r.dmText, publicReply: r.publicReplyText ?? (r.publicReplySentAt ? "Sent (text not recorded)" : null),
      tapped: r.status === "SENT" ? taps.some((t) => t.automationId === r.automationId && t.commenterId === r.commenterId && t.createdAt >= r.createdAt) : null,
    })),
  };
}
