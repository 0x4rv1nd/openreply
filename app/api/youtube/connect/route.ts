import { NextResponse } from "next/server";
import { getBaseUrl } from "@/lib/env";
import { createOAuthState } from "@/lib/meta/oauth";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";
import { getYouTubeAuthUrl, youtubeConfigured } from "@/lib/youtube/oauth";

export async function GET() {
  const baseUrl = getBaseUrl();
  const context = await getCurrentWorkspaceContext();
  if (!context) return NextResponse.redirect(`${baseUrl}/login`);
  if (!canManageWorkspace(context.role))
    return NextResponse.redirect(`${baseUrl}/posts?youtube=forbidden`);
  if (!youtubeConfigured()) return NextResponse.redirect(`${baseUrl}/posts?youtube=misconfigured`);

  const state = createOAuthState(context.workspaceId);
  return NextResponse.redirect(getYouTubeAuthUrl(`${baseUrl}/api/youtube/callback`, state));
}
