import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { publicMediaUrl } from "@/lib/publishing/storage";
import { MAX_POST_ITEMS, validatePost } from "@/lib/publishing/validate";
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

  const mediaIds = [...new Set(body.mediaIds)];
  const instagramAccountIds = [...new Set(body.instagramAccountIds)];
  const facebookPageIds = [...new Set(body.facebookPageIds)];
  const youtubeChannelIds = [...new Set(body.youtubeChannelIds)];

  const [media, instagram, facebook, youtube] = await Promise.all([
    prisma.postMedia.findMany({
      where: { id: { in: mediaIds }, workspaceId, postId: null },
    }),
    prisma.instagramAccount.findMany({
      where: { id: { in: instagramAccountIds }, workspaceId, provider: "META" },
      select: { id: true },
    }),
    prisma.facebookPage.findMany({
      where: { id: { in: facebookPageIds }, workspaceId },
      select: { id: true },
    }),
    prisma.youTubeChannel.findMany({
      where: { id: { in: youtubeChannelIds }, workspaceId },
      select: { id: true },
    }),
  ]);
  if (media.length !== mediaIds.length)
    return fail("A photo or video is missing. Upload it again.", 400);
  if (
    instagram.length !== instagramAccountIds.length ||
    facebook.length !== facebookPageIds.length ||
    youtube.length !== youtubeChannelIds.length
  )
    return fail("One of the chosen accounts is no longer connected.", 400);

  const byId = new Map(media.map((item) => [item.id, item]));
  const ordered = mediaIds.map((id) => byId.get(id)!);
  const now = new Date();
  const scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : now;
  const caption = body.kind === "STORY" ? "" : body.caption.trim();
  const trialGraduation = body.trialGraduation ?? null;

  const problem = validatePost(
    {
      kind: body.kind,
      caption,
      media: ordered,
      instagramTargets: instagram.length,
      facebookTargets: facebook.length,
      youtubeTargets: youtube.length,
      trialGraduation,
      scheduledAt,
    },
    now
  );
  if (problem) return fail(problem, 400);

  const post = await prisma.$transaction(async (tx) => {
    const created = await tx.scheduledPost.create({
      data: {
        workspaceId,
        kind: body.kind,
        caption,
        trialGraduation,
        scheduledAt,
        targets: {
          create: [
            ...instagram.map((account) => ({
              platform: "INSTAGRAM" as const,
              instagramAccountId: account.id,
            })),
            ...facebook.map((page) => ({
              platform: "FACEBOOK" as const,
              facebookPageId: page.id,
            })),
            ...youtube.map((channel) => ({
              platform: "YOUTUBE" as const,
              youtubeChannelId: channel.id,
            })),
          ],
        },
      },
    });
    for (const [position, item] of ordered.entries()) {
      const { count } = await tx.postMedia.updateMany({
        where: { id: item.id, workspaceId, postId: null },
        data: { postId: created.id, position },
      });
      // Two posts submitted at once with the same upload: the second loses.
      if (count !== 1) throw new Error("MEDIA_TAKEN");
    }
    return created;
  }).catch((error: unknown) => {
    if (error instanceof Error && error.message === "MEDIA_TAKEN") return null;
    throw error;
  });
  if (!post) return fail("A photo or video is already used in another post. Upload it again.", 409);

  return NextResponse.json({ success: true, data: { id: post.id } });
}
