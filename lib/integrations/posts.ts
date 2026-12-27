import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { getBaseUrl, getEncryptionKeyHex } from "@/lib/env";
import { createPost, PostError } from "@/lib/publishing/create";
import { deleteMediaFile, newMediaId } from "@/lib/publishing/storage";
import { requireScope, type ServiceContext } from "./auth";
import { ApiError } from "./http";

const UPLOAD_MS = 30 * 60_000;

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const input = schema.safeParse(args);
  if (input.success) return input.data;
  const issue = input.error.issues[0];
  throw new ApiError(`Invalid tool arguments${issue ? `: ${[issue.path.join("."), issue.message].filter(Boolean).join(" ")}` : ""}`);
}

const ticketSchema = z.object({
  id: z.string(), workspaceId: z.string(), keyId: z.string(), name: z.string(),
  mimeType: z.enum(["video/mp4", "video/quicktime"]), expires: z.number(),
});
export type UploadTicket = z.infer<typeof ticketSchema>;

const sign = (body: string) =>
  createHmac("sha256", Buffer.from(getEncryptionKeyHex(), "hex")).update(`reel-upload:${body}`).digest("base64url");

export function signUploadTicket(ticket: UploadTicket) {
  const body = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  return `${body}.${sign(body)}`;
}

export function readUploadTicket(value: string, now = Date.now()): UploadTicket {
  const [body = "", signature = ""] = value.split(".");
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    throw new ApiError("Invalid upload link", 401);
  const ticket = ticketSchema.parse(JSON.parse(Buffer.from(body, "base64url").toString()));
  if (ticket.expires <= now) throw new ApiError("This upload link expired. Create a new one.", 401);
  return ticket;
}

async function targetsOf(context: ServiceContext) {
  const { workspaceId, instagramAccountIds, facebookPageIds } = context;
  const [instagram, facebook] = await Promise.all([
    prisma.instagramAccount.findMany({
      where: { workspaceId, provider: "META", id: { in: instagramAccountIds ?? [] } },
      select: { id: true, username: true }, orderBy: { username: "asc" },
    }),
    prisma.facebookPage.findMany({
      where: { workspaceId, id: { in: facebookPageIds ?? [] } },
      select: { id: true, name: true }, orderBy: { name: "asc" },
    }),
  ]);
  return { instagram, facebook };
}

/**
 * Posts that go only to this key's accounts and Pages. Nulls are named because
 * SQL's NOT IN never matches them, which would let another account's post through.
 */
const ownPosts = ({ workspaceId, instagramAccountIds = [], facebookPageIds = [] }: ServiceContext) => ({
  workspaceId,
  targets: {
    some: {},
    none: { OR: [
      { platform: "YOUTUBE" as const },
      { platform: "INSTAGRAM" as const, OR: [{ instagramAccountId: null }, { instagramAccountId: { notIn: instagramAccountIds } }] },
      { platform: "FACEBOOK" as const, OR: [{ facebookPageId: null }, { facebookPageId: { notIn: facebookPageIds } }] },
    ] },
  },
});

export async function listPublishTargets(context: ServiceContext, args: unknown) {
  requireScope(context, "posts:write");
  parse(z.object({}).strict(), args);
  const { instagram, facebook } = await targetsOf(context);
  return { instagramAccounts: instagram.map((a) => a.username), facebookPages: facebook.map((p) => p.name) };
}

export async function createReelUpload(context: ServiceContext, args: unknown) {
  requireScope(context, "posts:write");
  const { fileName } = parse(z.object({ fileName: z.string().max(200).regex(/\.(mp4|mov)$/i, "must end in .mp4 or .mov") }).strict(), args);
  const id = newMediaId();
  const expires = Date.now() + UPLOAD_MS;
  const ticket = signUploadTicket({
    id, workspaceId: context.workspaceId, keyId: context.keyId, name: fileName,
    mimeType: /\.mov$/i.test(fileName) ? "video/quicktime" : "video/mp4", expires,
  });
  const uploadUrl = `${getBaseUrl()}/api/v1/posts/media?ticket=${ticket}`;
  return {
    mediaId: id, uploadUrl, expiresAt: new Date(expires).toISOString(),
    command: `curl --fail-with-body -T "PATH_TO_VIDEO" "${uploadUrl}"`,
  };
}

function pick<T extends { id: string }>(wanted: string[], allowed: T[], label: (item: T) => string, what: string) {
  const plain = (value: string) => value.trim().replace(/^@/, "").toLowerCase();
  return wanted.map((name) => {
    const matches = allowed.filter((item) => plain(label(item)) === plain(name));
    if (matches.length !== 1)
      throw new ApiError(`This key cannot publish to the ${what} "${name}". Use list_publish_targets.`, 403);
    return matches[0].id;
  });
}

const publishArgs = z.object({
  mediaId: z.string().min(1).max(40),
  caption: z.string().max(2200),
  instagramAccounts: z.array(z.string().max(100)).max(20).default([]),
  facebookPages: z.array(z.string().max(100)).max(20).default([]),
  instagramMode: z.enum(["TRIAL", "TRIAL_AUTO", "NORMAL"]).optional(),
  scheduledAt: z.string().datetime({ offset: true }).optional(),
}).strict();

export async function publishReel(context: ServiceContext, args: unknown) {
  requireScope(context, "posts:write");
  const input = parse(publishArgs, args);
  if (input.instagramAccounts.length && !input.instagramMode)
    throw new ApiError("Choose instagramMode: TRIAL, TRIAL_AUTO or NORMAL");
  const allowed = await targetsOf(context);
  const instagramAccountIds = pick(input.instagramAccounts, allowed.instagram, (a) => a.username, "Instagram account");
  const facebookPageIds = pick(input.facebookPages, allowed.facebook, (p) => p.name, "Facebook Page");
  const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : null;
  try {
    const post = await createPost(context.workspaceId, {
      kind: "REEL", caption: input.caption, mediaIds: [input.mediaId],
      instagramAccountIds, facebookPageIds, youtubeChannelIds: [],
      trialGraduation: input.instagramMode === "TRIAL" ? "MANUAL" : input.instagramMode === "TRIAL_AUTO" ? "SS_PERFORMANCE" : null,
      scheduledAt,
    });
    return { id: post.id, status: "SCHEDULED", publishesAt: scheduledAt?.toISOString() ?? "within a few minutes" };
  } catch (error) {
    if (error instanceof PostError) throw new ApiError(error.message, error.status);
    throw error;
  }
}

export async function listPosts(context: ServiceContext, args: unknown) {
  requireScope(context, "posts:write");
  const { limit } = parse(z.object({ limit: z.number().int().min(1).max(50).optional() }).strict(), args);
  const posts = await prisma.scheduledPost.findMany({
    where: ownPosts(context), orderBy: { scheduledAt: "desc" }, take: limit ?? 20,
    include: { targets: { include: {
      instagramAccount: { select: { username: true } }, facebookPage: { select: { name: true } },
    } } },
  });
  return posts.map((post) => ({
    id: post.id, kind: post.kind, caption: post.caption, trial: post.trialGraduation,
    status: post.status, scheduledAt: post.scheduledAt, finishedAt: post.finishedAt,
    targets: post.targets.map((t) => ({
      platform: t.platform, name: t.instagramAccount?.username ?? t.facebookPage?.name ?? null,
      status: t.status, permalink: t.permalink, error: t.error,
    })),
  }));
}

export async function cancelPost(context: ServiceContext, args: unknown) {
  requireScope(context, "posts:write");
  const { id } = parse(z.object({ id: z.string().min(1).max(100) }).strict(), args);
  const post = await prisma.scheduledPost.findFirst({
    where: { id, ...ownPosts(context) }, select: { media: { select: { id: true } } },
  });
  if (!post) throw new ApiError("Post not found", 404);
  // Checked again here, so a post the worker just picked up is left alone.
  const { count } = await prisma.scheduledPost.deleteMany({
    where: { id, workspaceId: context.workspaceId, status: "SCHEDULED" },
  });
  if (!count) throw new ApiError("Only a post that is still SCHEDULED can be cancelled.", 409);
  const mediaIds = post.media.map((item) => item.id);
  await prisma.postMedia.deleteMany({ where: { id: { in: mediaIds }, workspaceId: context.workspaceId } });
  await Promise.all(mediaIds.map(deleteMediaFile));
  return { id, cancelled: true };
}
