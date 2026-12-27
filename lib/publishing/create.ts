import { prisma } from "@/lib/db/client";
import type { PublishKind, TrialGraduation } from "./types";
import { validatePost } from "./validate";

/** Why a post was refused, in words for the person posting. */
export class PostError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export interface NewPost {
  kind: PublishKind;
  caption: string;
  mediaIds: string[];
  instagramAccountIds: string[];
  facebookPageIds: string[];
  youtubeChannelIds: string[];
  trialGraduation: TrialGraduation | null;
  /** Null publishes on the worker's next run. */
  scheduledAt: Date | null;
}

/** Queues a post for the worker. Each upload can be used in one post only. */
export async function createPost(workspaceId: string, body: NewPost) {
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
    throw new PostError("A photo or video is missing. Upload it again.", 400);
  if (
    instagram.length !== instagramAccountIds.length ||
    facebook.length !== facebookPageIds.length ||
    youtube.length !== youtubeChannelIds.length
  )
    throw new PostError("One of the chosen accounts is no longer connected.", 400);

  const byId = new Map(media.map((item) => [item.id, item]));
  const ordered = mediaIds.map((id) => byId.get(id)!);
  const now = new Date();
  const scheduledAt = body.scheduledAt ?? now;
  const caption = body.kind === "STORY" ? "" : body.caption.trim();
  const { trialGraduation } = body;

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
  if (problem) throw new PostError(problem, 400);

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
  if (!post) throw new PostError("A photo or video is already used in another post. Upload it again.", 409);
  return post;
}
