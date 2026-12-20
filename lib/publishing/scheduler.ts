import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/context";
import { PermissionError, TokenExpiredError } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { publishToFacebook } from "./facebook";
import { publishToInstagram } from "./instagram";
import { deleteMediaFile, mediaFilePath, publicMediaUrl } from "./storage";
import type { PublishItem, PublishResult, TrialGraduation } from "./types";
import { publishToYouTube } from "./youtube";

// Runs in the worker. Each due post is claimed by flipping SCHEDULED to
// PUBLISHING, so two workers can never publish the same post twice.

/** A post still PUBLISHING after this long was cut off by a restart. */
const STUCK_AFTER_MS = 60 * 60_000;
const ORPHAN_AFTER_MS = 24 * 60 * 60_000;
const POSTS_PER_RUN = 5;

type TargetStatus = "PENDING" | "PUBLISHED" | "FAILED";

export function finalStatus(statuses: TargetStatus[]) {
  const published = statuses.filter((status) => status === "PUBLISHED").length;
  if (published === statuses.length && published > 0) return "PUBLISHED" as const;
  return published > 0 ? ("PARTIAL" as const) : ("FAILED" as const);
}

type Platform = "INSTAGRAM" | "FACEBOOK" | "YOUTUBE";

export function describePublishError(error: unknown, platform: Platform) {
  const name = { INSTAGRAM: "Instagram", FACEBOOK: "Facebook", YOUTUBE: "YouTube" }[platform];
  if (error instanceof TokenExpiredError)
    return `The ${name} login expired. Reconnect the account, then post again.`;
  if (error instanceof PermissionError && (error.code === 10 || error.code === 200))
    return platform === "INSTAGRAM"
      ? "Instagram has not allowed OpenReply to publish. Reconnect the account in Settings and allow content publishing."
      : "Facebook has not allowed OpenReply to post on this Page. Connect the Page again and allow posting.";
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

interface MediaRow {
  id: string;
  kind: "IMAGE" | "VIDEO";
  mimeType: string;
  size: number;
}

async function publishTarget(
  post: { kind: "POST" | "REEL" | "STORY"; caption: string; trialGraduation: TrialGraduation | null },
  items: PublishItem[],
  media: MediaRow[],
  target: {
    platform: Platform;
    instagramAccount: Parameters<typeof createInstagramContext>[0] | null;
    facebookPage: { pageId: string; accessToken: string } | null;
    youtubeChannel: { refreshToken: string } | null;
  }
): Promise<PublishResult> {
  const { kind, caption } = post;
  if (target.platform === "YOUTUBE") {
    if (!target.youtubeChannel) throw new Error("The YouTube channel was disconnected.");
    const video = media.find((item) => item.kind === "VIDEO");
    if (!video) throw new Error("YouTube needs a video.");
    return publishToYouTube(
      { refreshToken: decryptToken(target.youtubeChannel.refreshToken) },
      { path: mediaFilePath(video.id), mimeType: video.mimeType, size: video.size },
      caption
    );
  }
  if (target.platform === "INSTAGRAM") {
    if (!target.instagramAccount) throw new Error("The Instagram account was disconnected.");
    const context = await createInstagramContext(target.instagramAccount);
    if (context.provider !== "META")
      throw new Error("Posting needs an account connected with Instagram login.");
    return publishToInstagram(
      {
        auth: { accessToken: context.accessToken, unifiedLogin: context.unifiedLogin },
        instagramId: context.instagramId,
      },
      kind,
      items,
      caption,
      { trialGraduation: post.trialGraduation }
    );
  }
  if (!target.facebookPage) throw new Error("The Facebook Page was disconnected.");
  return publishToFacebook(
    {
      pageId: target.facebookPage.pageId,
      accessToken: decryptToken(target.facebookPage.accessToken),
    },
    kind,
    items,
    caption
  );
}

export async function publishPost(postId: string) {
  const post = await prisma.scheduledPost.findUnique({
    where: { id: postId },
    include: {
      media: { orderBy: { position: "asc" } },
      targets: { include: { instagramAccount: true, facebookPage: true, youtubeChannel: true } },
    },
  });
  if (!post) return;

  const items: PublishItem[] = post.media.map((item) => ({
    kind: item.kind,
    url: publicMediaUrl(item),
  }));
  const statuses: TargetStatus[] = [];

  for (const target of post.targets) {
    if (target.status !== "PENDING") {
      statuses.push(target.status);
      continue;
    }
    try {
      const result = await publishTarget(post, items, post.media, target);
      await prisma.postTarget.update({
        where: { id: target.id },
        data: {
          status: "PUBLISHED",
          externalId: result.externalId,
          permalink: result.permalink,
          publishedAt: new Date(),
          error: null,
        },
      });
      statuses.push("PUBLISHED");
    } catch (error) {
      const message = describePublishError(error, target.platform);
      console.error(`[Posts] ${target.platform} publish failed for post ${post.id}: ${message}`);
      await prisma.postTarget.update({
        where: { id: target.id },
        data: { status: "FAILED", error: message },
      });
      statuses.push("FAILED");
    }
  }

  await prisma.scheduledPost.update({
    where: { id: post.id },
    data: { status: finalStatus(statuses), finishedAt: new Date() },
  });
}

async function recoverInterrupted(now: Date) {
  const stuck = await prisma.scheduledPost.findMany({
    where: { status: "PUBLISHING", startedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
    select: { id: true },
  });
  for (const { id } of stuck) {
    // Instagram, Facebook or YouTube may have published before the cut-off, so the
    // post is not retried automatically.
    await prisma.postTarget.updateMany({
      where: { postId: id, status: "PENDING" },
      data: {
        status: "FAILED",
        error: "Publishing was interrupted. Check the account before posting again.",
      },
    });
    const targets = await prisma.postTarget.findMany({
      where: { postId: id },
      select: { status: true },
    });
    await prisma.scheduledPost.update({
      where: { id },
      data: { status: finalStatus(targets.map((t) => t.status)), finishedAt: now },
    });
  }
}

async function deleteOrphanMedia(now: Date) {
  const orphans = await prisma.postMedia.findMany({
    where: { postId: null, createdAt: { lt: new Date(now.getTime() - ORPHAN_AFTER_MS) } },
    select: { id: true },
    take: 200,
  });
  for (const { id } of orphans) {
    await prisma.postMedia.delete({ where: { id } }).catch(() => undefined);
    await deleteMediaFile(id);
  }
}

export async function runPostScheduler(now = new Date()) {
  await recoverInterrupted(now);
  for (let published = 0; published < POSTS_PER_RUN; ) {
    const due = await prisma.scheduledPost.findFirst({
      where: { status: "SCHEDULED", scheduledAt: { lte: new Date() } },
      orderBy: { scheduledAt: "asc" },
      select: { id: true },
    });
    if (!due) break;
    const { count } = await prisma.scheduledPost.updateMany({
      where: { id: due.id, status: "SCHEDULED" },
      data: { status: "PUBLISHING", startedAt: new Date() },
    });
    if (count === 0) continue;
    published++;
    await publishPost(due.id);
  }
  await deleteOrphanMedia(now);
}
