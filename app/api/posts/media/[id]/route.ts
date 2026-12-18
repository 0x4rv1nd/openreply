import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { deleteMediaFile } from "@/lib/publishing/storage";
import { isAllowedOrigin } from "@/lib/request-origin";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

// Removes an upload that has not been added to a post yet.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!isAllowedOrigin(request)) return fail("Invalid request origin.", 403);
  if (!canManageWorkspace(context.role))
    return fail("Only workspace owners and admins can create posts.", 403);

  const { id } = await params;
  const { count } = await prisma.postMedia.deleteMany({
    where: { id, workspaceId: context.workspaceId, postId: null },
  });
  if (count > 0) await deleteMediaFile(id);
  return NextResponse.json({ success: true });
}
