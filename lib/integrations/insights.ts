import { z } from "zod";
import { prisma } from "@/lib/db/client";
import {
  createInstagramContext,
  getAllUserMedia,
  getMediaInsights,
  getUserInfo,
} from "@/lib/instagram/provider";
import { requireScope, type ServiceContext } from "./auth";
import { ApiError } from "./http";

const METRICS = [
  "views", "reach", "likes", "comments", "shares", "saved", "total_interactions",
  "ig_reels_avg_watch_time", "ig_reels_video_view_total_time", "reels_skip_rate",
];
const MEDIA_SCAN = 100;
const BATCH = 10;
// Every reel costs one Instagram request, from a quota shared with sending DMs.
const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { at: number; data: Promise<ReelReport> }>();

const reelArgs = z.object({
  account: z.string().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(50).default(25),
}).strict();

type Reel = {
  id: string;
  thumbnailUrl: string | null;
  postedAt: string;
  permalink: string | null;
  caption: string;
  metrics: Record<string, number | null> | null;
};
type ReelReport = {
  account: string;
  followers: number | null;
  fetchedAt: string;
  reels: Reel[];
};

const round = (value: number, digits = 1) => Number(value.toFixed(digits));

async function loadReels(accountId: string, workspaceId: string): Promise<ReelReport> {
  const account = await prisma.instagramAccount.findFirst({ where: { id: accountId, workspaceId } });
  if (!account) throw new ApiError("Instagram account not connected", 404);
  try {
    const context = await createInstagramContext(account);
    const [info, media] = await Promise.all([
      getUserInfo({ context }),
      getAllUserMedia({ context, max: MEDIA_SCAN }),
    ]);
    const posts = media.filter((m) => m.media_product_type === "REELS").slice(0, 50);
    const reels: Reel[] = [];
    for (let i = 0; i < posts.length; i += BATCH) {
      reels.push(...(await Promise.all(posts.slice(i, i + BATCH).map(async (post) => {
        const raw = (await getMediaInsights({ context, mediaId: post.id, metrics: METRICS }).catch(
          () => null
        )) as Record<string, number | undefined> | null;
        const { reach, saved, shares } = raw ?? {};
        const perReach = (n?: number) => (reach && n !== undefined ? round((n / reach) * 100, 2) : null);
        return {
          id: post.id,
          thumbnailUrl: post.thumbnail_url ?? null,
          postedAt: post.timestamp,
          permalink: post.permalink ?? null,
          caption: post.caption ?? "",
          metrics: raw && {
            views: raw.views ?? null,
            reach: reach ?? null,
            likes: raw.likes ?? null,
            comments: raw.comments ?? null,
            shares: shares ?? null,
            saves: saved ?? null,
            totalInteractions: raw.total_interactions ?? null,
            avgWatchSeconds: raw.ig_reels_avg_watch_time === undefined ? null : round(raw.ig_reels_avg_watch_time / 1000),
            totalWatchMinutes: raw.ig_reels_video_view_total_time === undefined ? null : round(raw.ig_reels_video_view_total_time / 60_000),
            skipRatePercent: raw.reels_skip_rate ?? null,
            savesPerReachPercent: perReach(saved),
            sharesPerReachPercent: perReach(shares),
          },
        };
      }))));
    }
    return {
      account: account.username,
      followers: info.followers_count ?? null,
      fetchedAt: new Date().toISOString(),
      reels,
    };
  } catch (error) {
    console.error("[Insights] Instagram read failed:", error instanceof Error ? error.message : "unknown");
    throw new ApiError("Instagram did not return the insights. Try again in a few minutes.", 502);
  }
}

export function cachedReels(accountId: string, workspaceId: string) {
  let entry = cache.get(accountId);
  if (!entry || Date.now() - entry.at > CACHE_MS) {
    entry = { at: Date.now(), data: loadReels(accountId, workspaceId) };
    cache.set(accountId, entry);
    entry.data.catch(() => cache.delete(accountId));
  }
  return entry.data;
}

/** Reels of each account the key may read, newest first. */
export async function listReelInsights(context: ServiceContext, args: unknown) {
  requireScope(context, "insights:read");
  const input = reelArgs.safeParse(args);
  if (!input.success) throw new ApiError("Invalid tool arguments");
  const username = input.data.account?.replace(/^@/, "").toLowerCase();
  const accounts = await prisma.instagramAccount.findMany({
    where: {
      workspaceId: context.workspaceId,
      ...(context.instagramAccountIds ? { id: { in: context.instagramAccountIds } } : {}),
      ...(username ? { username } : {}),
    },
    select: { id: true, username: true },
    orderBy: { username: "asc" },
  });
  if (!accounts.length) throw new ApiError("Instagram account not found", 404);
  return Promise.all(accounts.map(async ({ id, username: account }) => {
    try {
      const report = await cachedReels(id, context.workspaceId);
      return { ...report, reels: report.reels.slice(0, input.data.limit).map(({ postedAt, permalink, caption, metrics }) => ({ postedAt, permalink, caption, metrics })) };
    } catch (error) {
      // One broken account must not hide the others.
      return { account, error: error instanceof ApiError ? error.message : "Unknown error" };
    }
  }));
}
