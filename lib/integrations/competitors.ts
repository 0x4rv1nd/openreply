import { z } from "zod";
import { prisma } from "@/lib/db/client";
import {
  facebookGraphBase,
  handleResponse,
  MetaApiError,
  PermissionError,
  RateLimitError,
  TokenExpiredError,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { requireScope, type ServiceContext } from "./auth";
import { ApiError } from "./http";

// Meta answers Business Discovery only for Facebook Login tokens, so this goes
// through a connected Facebook Page that has an Instagram account linked.
const MEDIA_SCAN = 50;
// Lookups share the app's Graph API quota; competitor numbers move slowly.
const CACHE_MS = 15 * 60_000;
const cache = new Map<string, { at: number; data: Promise<CompetitorReport> }>();

// The username is placed inside a Graph field expression, so the pattern is
// what keeps a caller from adding fields of their own.
const username = z
  .string()
  .transform((value) => value.trim().replace(/^@/, "").toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9._]{1,30}$/));
const competitorArgs = z.object({
  accounts: z.array(username).min(1).max(10),
  limit: z.number().int().min(1).max(MEDIA_SCAN).default(25),
}).strict();

type Lookup = { igId: string; token: string };
type DiscoveredMedia = {
  caption?: string;
  permalink?: string;
  timestamp: string;
  media_product_type?: string;
  like_count?: number;
  comments_count?: number;
  view_count?: number;
};
type CompetitorReport = {
  account: string;
  followers: number | null;
  posts: number | null;
  fetchedAt: string;
  reels: {
    postedAt: string;
    permalink: string | null;
    caption: string;
    views: number | null;
    likes: number | null;
    comments: number | null;
  }[];
};

async function graphGet<T>(id: string, fields: string, token: string) {
  const url = new URL(`${facebookGraphBase()}/${id}`);
  url.searchParams.set("fields", fields);
  return handleResponse<T>(await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  }));
}

async function findLookup(workspaceId: string): Promise<Lookup> {
  const pages = await prisma.facebookPage.findMany({
    where: { workspaceId },
    orderBy: { connectedAt: "asc" },
  });
  for (const page of pages) {
    try {
      const token = decryptToken(page.accessToken);
      const { instagram_business_account: linked } = await graphGet<{
        instagram_business_account?: { id: string };
      }>(page.pageId, "instagram_business_account", token);
      if (linked) return { igId: linked.id, token };
    } catch (error) {
      console.error("[Competitors] Page lookup failed:", error instanceof Error ? error.message : "unknown");
    }
  }
  throw new ApiError("Competitor data needs a connected Facebook Page with an Instagram account linked to it. Connect one in OpenReply settings.", 409);
}

function explain(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  console.error("[Competitors] Instagram read failed:", error instanceof Error ? error.message : "unknown");
  if (error instanceof TokenExpiredError) return new ApiError("The Facebook Page login has expired. Connect the Page again in OpenReply settings.", 409);
  if (error instanceof RateLimitError) return new ApiError("Instagram's request limit was reached. Try again in an hour.", 429);
  if (error instanceof MetaApiError && (error.code === 110 || error.subcode === 2207013))
    return new ApiError("Not found. Only public business and creator accounts can be read, not personal ones.", 404);
  if (error instanceof PermissionError && error.code !== 100)
    return new ApiError("The Facebook Page login lacks the instagram_manage_insights permission. Add it to the login configuration and connect the Page again.", 409);
  return new ApiError("Instagram did not return this account. Try again in a few minutes.", 502);
}

async function loadCompetitor(name: string, { igId, token }: Lookup): Promise<CompetitorReport> {
  const { business_discovery: found } = await graphGet<{
    business_discovery: {
      username?: string;
      followers_count?: number;
      media_count?: number;
      media?: { data: DiscoveredMedia[] };
    };
  }>(
    igId,
    `business_discovery.username(${name}){username,followers_count,media_count,media.limit(${MEDIA_SCAN}){caption,permalink,timestamp,media_product_type,like_count,comments_count,view_count}}`,
    token
  );
  return {
    account: found.username ?? name,
    followers: found.followers_count ?? null,
    posts: found.media_count ?? null,
    fetchedAt: new Date().toISOString(),
    reels: (found.media?.data ?? [])
      .filter((post) => post.media_product_type === "REELS")
      .map((post) => ({
        postedAt: post.timestamp,
        permalink: post.permalink ?? null,
        caption: post.caption ?? "",
        views: post.view_count ?? null,
        likes: post.like_count ?? null,
        comments: post.comments_count ?? null,
      })),
  };
}

/** Public reel numbers of other business or creator accounts, newest first. */
export async function listCompetitorReels(context: ServiceContext, args: unknown) {
  requireScope(context, "insights:read");
  const input = competitorArgs.safeParse(args);
  if (!input.success) throw new ApiError("Pass accounts: 1 to 10 Instagram usernames");

  const now = Date.now();
  for (const [key, entry] of cache) if (now - entry.at > CACHE_MS) cache.delete(key);

  let lookup: Promise<Lookup> | undefined;
  return Promise.all([...new Set(input.data.accounts)].map(async (account) => {
    const key = `${context.workspaceId}:${account}`;
    let entry = cache.get(key);
    if (!entry) {
      lookup ??= findLookup(context.workspaceId);
      entry = { at: now, data: lookup.then((found) => loadCompetitor(account, found)) };
      cache.set(key, entry);
      entry.data.catch(() => cache.delete(key));
    }
    try {
      const report = await entry.data;
      return { ...report, reels: report.reels.slice(0, input.data.limit) };
    } catch (error) {
      // One unreadable account must not hide the others.
      return { account, error: explain(error).message };
    }
  }));
}
