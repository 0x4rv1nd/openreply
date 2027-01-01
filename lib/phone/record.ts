import type { InstagramAccount } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { createInstagramContext, getAllUserMedia, getMediaInsights } from "@/lib/instagram/provider";
import { getAccountDayInsights } from "@/lib/meta/client";
import { dayStart, instagramDay, shiftDay } from "./gains";

// Two 30-day periods, so the latest can be compared with the one before.
const HISTORY_DAYS = 61;
const MAX_REELS = 100;
const BATCH = 10;

async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += BATCH) results.push(...(await Promise.all(items.slice(i, i + BATCH).map(run))));
  return results;
}

async function recordAccount(account: InstagramAccount, takenAt: Date) {
  const context = await createInstagramContext(account);
  if (context.provider !== "META") return null;

  const last = await prisma.accountDaySnapshot.findFirst({ where: { instagramAccountId: account.id }, orderBy: { day: "desc" }, select: { day: true } });
  const today = instagramDay(takenAt), oldest = shiftDay(today, 1 - HISTORY_DAYS);
  // Yesterday again too: Instagram still adds to a day after it has ended.
  let day = last ? shiftDay([last.day.toISOString().slice(0, 10), today].sort()[0], -1) : oldest;
  if (day < oldest) day = oldest;
  const days: string[] = [];
  for (; day <= today; day = shiftDay(day, 1)) days.push(day);
  // All or nothing: the next run continues from the last stored day, so a gap would stay.
  const rows = (await inBatches(days, async (d) => {
    const t = await getAccountDayInsights(context, account.instagramId, dayStart(d));
    return t && {
      instagramAccountId: account.id, day: new Date(`${d}T00:00:00Z`), takenAt, views: t.views, interactions: t.total_interactions ?? 0, comments: t.comments ?? 0,
      likes: t.likes ?? 0, shares: t.shares ?? 0, saves: t.saves ?? 0, profileVisits: t.profile_views ?? 0, bioTaps: t.website_clicks ?? 0,
    };
  })).filter((r) => r !== null);
  await prisma.accountDaySnapshot.createMany({ data: rows, skipDuplicates: true });

  const reels = (await getAllUserMedia({ context, max: MAX_REELS })).filter((m) => m.media_product_type === "REELS");
  let recorded = 0;
  await inBatches(reels, async (reel) => {
    const raw = (await getMediaInsights({ context, mediaId: reel.id, metrics: ["views", "total_interactions", "comments", "likes", "shares", "saved"] })
      .catch(() => null)) as Record<string, number | undefined> | null;
    if (raw?.views === undefined) return;
    const info = { caption: (reel.caption ?? "").slice(0, 300), permalink: reel.permalink ?? null, thumbnailUrl: reel.thumbnail_url ?? null };
    await prisma.reel.upsert({ where: { id: reel.id }, update: info, create: { id: reel.id, instagramAccountId: account.id, postedAt: new Date(reel.timestamp), ...info } });
    await prisma.reelSnapshot.create({ data: {
      reelId: reel.id, takenAt, views: raw.views, interactions: raw.total_interactions ?? 0, comments: raw.comments ?? 0,
      likes: raw.likes ?? 0, shares: raw.shares ?? 0, saves: raw.saved ?? 0,
    } });
    recorded++;
  });
  return { days: rows.length, reels: recorded, reelsWithoutNumbers: reels.length - recorded };
}

/** Half-hourly rows are kept for 8 days, then the last one of each day, for 70 days. */
async function thinOut() {
  await prisma.$executeRaw`DELETE FROM "ReelSnapshot" WHERE "takenAt" < now() - interval '70 days'`;
  await prisma.$executeRaw`DELETE FROM "ReelSnapshot" s WHERE s."takenAt" < now() - interval '8 days' AND EXISTS (
    SELECT 1 FROM "ReelSnapshot" n WHERE n."reelId" = s."reelId" AND n."takenAt" > s."takenAt" AND n."takenAt"::date = s."takenAt"::date)`;
  await prisma.$executeRaw`DELETE FROM "AccountDaySnapshot" WHERE "day" < now() - interval '70 days'`;
  await prisma.$executeRaw`DELETE FROM "AccountDaySnapshot" s WHERE s."takenAt" < now() - interval '8 days' AND EXISTS (
    SELECT 1 FROM "AccountDaySnapshot" n WHERE n."instagramAccountId" = s."instagramAccountId" AND n."day" = s."day" AND n."takenAt" > s."takenAt")`;
}

/** Records every account's and reel's totals. One broken account does not stop the others. */
export async function recordInsights(takenAt = new Date()) {
  const accounts = await prisma.instagramAccount.findMany({ where: { provider: "META", accessToken: { not: "" } } });
  const results = [];
  for (const account of accounts) {
    try { results.push({ account: account.username, ...(await recordAccount(account, takenAt)) }); }
    catch (error) { results.push({ account: account.username, error: error instanceof Error ? error.message.slice(0, 300) : "unknown" }); }
  }
  await thinOut();
  return results;
}
