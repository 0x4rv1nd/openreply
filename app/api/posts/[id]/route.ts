import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { deleteMediaFile } from "@/lib/publishing/storage";
import { isAllowedOrigin } from "@/lib/request-origin";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

// Cancels a scheduled post, or removes a finished one from the list. A post
// that is already on Instagram or Facebook stays there.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!isAllowedOrigin(request)) return fail("Invalid request origin.", 403);
  if (!canManageWorkspace(context.role))
    return fail("Only workspace owners and admins can delete posts.", 403);

  const { id } = await params;
  const { workspaceId } = context;
  const post = await prisma.scheduledPost.findFirst({
    where: { id, workspaceId },
    select: { id: true, media: { select: { id: true } } },
  });
  if (!post) return fail("Post not found", 404);

  // Only a post that is not being published right now can go.
  const { count } = await prisma.scheduledPost.deleteMany({
    where: { id, workspaceId, status: { not: "PUBLISHING" } },
  });
  if (count === 0) return fail("This post is being published right now. Try again in a minute.", 409);

  const mediaIds = post.media.map((item) => item.id);
  await prisma.postMedia.deleteMany({ where: { id: { in: mediaIds }, workspaceId } });
  await Promise.all(mediaIds.map((mediaId) => deleteMediaFile(mediaId)));
  return NextResponse.json({ success: true });
}
