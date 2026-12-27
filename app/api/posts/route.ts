import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { publicMediaUrl } from "@/lib/publishing/storage";
import { createPost, PostError } from "@/lib/publishing/create";
import { MAX_POST_ITEMS } from "@/lib/publishing/validate";
import { isAllowedOrigin } from "@/lib/request-origin";
import { youtubeConfigured } from "@/lib/youtube/oauth";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

const bodySchema = z.object({
  kind: z.enum(["POST", "REEL", "STORY"]),
  caption: z.string().max(5000).default(""),
  mediaIds: z.array(z.string().max(40)).max(MAX_POST_ITEMS + 1).default([]),
  instagramAccountIds: z.array(z.string().max(40)).max(20).default([]),
  facebookPageIds: z.array(z.string().max(40)).max(20).default([]),
  youtubeChannelIds: z.array(z.string().max(40)).max(20).default([]),
  /** Instagram reels only: show to non-followers first. */
  trialGraduation: z.enum(["MANUAL", "SS_PERFORMANCE"]).nullish(),
  /** ISO time; leave out to publish now. */
  scheduledAt: z.string().datetime({ offset: true }).nullish(),
});

export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  const { workspaceId } = context;

  const [posts, instagram, facebook, youtube] = await Promise.all([
    prisma.scheduledPost.findMany({
      where: { workspaceId },
      orderBy: { scheduledAt: "desc" },
      take: 50,
      include: {
        media: { orderBy: { position: "asc" } },
        targets: {
          include: {
            instagramAccount: { select: { username: true } },
            facebookPage: { select: { name: true } },
            youtubeChannel: { select: { title: true } },
          },
        },
      },
    }),
    prisma.instagramAccount.findMany({
      where: { workspaceId, provider: "META" },
      select: { id: true, username: true },
      orderBy: { connectedAt: "asc" },
    }),
    prisma.facebookPage.findMany({
      where: { workspaceId },
      select: { id: true, name: true },
      orderBy: { connectedAt: "asc" },
    }),
    prisma.youTubeChannel.findMany({
      where: { workspaceId },
      select: { id: true, title: true },
      orderBy: { connectedAt: "asc" },
    }),
  ]);

  return NextResponse.json({
    success: true,
    data: {
      canManage: canManageWorkspace(context.role),
      facebookAvailable: Boolean(process.env.META_APP_ID && process.env.FACEBOOK_APP_SECRET),
      instagramAccounts: instagram,
      facebookPages: facebook,
      youtubeAvailable: youtubeConfigured(),
      youtubeChannels: youtube,
      posts: posts.map((post) => ({
        id: post.id,
        kind: post.kind,
        caption: post.caption,
        trialGraduation: post.trialGraduation,
        status: post.status,
        scheduledAt: post.scheduledAt,
        finishedAt: post.finishedAt,
        media: post.media.map((item) => ({
          id: item.id,
          kind: item.kind,
          url: publicMediaUrl(item),
        })),
        targets: post.targets.map((target) => ({
          id: target.id,
          platform: target.platform,
          name:
            target.platform === "INSTAGRAM"
              ? target.instagramAccount
                ? `@${target.instagramAccount.username}`
                : null
              : target.platform === "YOUTUBE"
                ? target.youtubeChannel?.title ?? null
                : target.facebookPage?.name ?? null,
          status: target.status,
          permalink: target.permalink,
          error: target.error,
        })),
      })),
    },
  });
}

export async function POST(request: Request) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!isAllowedOrigin(request)) return fail("Invalid request origin.", 403);
  if (!canManageWorkspace(context.role))
    return fail("Only workspace owners and admins can create posts.", 403);
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Invalid request body", 400);
  const body = parsed.data;
  const { workspaceId } = context;

  try {
    const post = await createPost(workspaceId, {
      ...body,
      trialGraduation: body.trialGraduation ?? null,
      scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null,
    });
    return NextResponse.json({ success: true, data: { id: post.id } });
  } catch (error) {
    if (error instanceof PostError) return fail(error.message, error.status);
    throw error;
  }
}
