import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { isAllowedOrigin } from "@/lib/request-origin";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

// Disconnects a YouTube channel. Its scheduled posts fail with "disconnected" rather
// than vanish, so nobody is left wondering why a post never went out.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!isAllowedOrigin(request)) return fail("Invalid request origin.", 403);
  if (!canManageWorkspace(context.role))
    return fail("Only workspace owners and admins can disconnect channels.", 403);
  const { id } = await params;
  const { count } = await prisma.youTubeChannel.deleteMany({
    where: { id, workspaceId: context.workspaceId },
  });
  if (count === 0) return fail("Channel not found", 404);
  return NextResponse.json({ success: true });
}
