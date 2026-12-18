import { NextResponse } from "next/server";
import { getBaseUrl } from "@/lib/env";
import { getFacebookPagesAuthUrl } from "@/lib/meta/facebook-pages";
import { createOAuthState } from "@/lib/meta/oauth";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export async function GET() {
  const baseUrl = getBaseUrl();
  const context = await getCurrentWorkspaceContext();
  if (!context) return NextResponse.redirect(`${baseUrl}/login`);
  if (!canManageWorkspace(context.role))
    return NextResponse.redirect(`${baseUrl}/posts?facebook=forbidden`);
  if (!process.env.META_APP_ID || !process.env.FACEBOOK_APP_SECRET)
    return NextResponse.redirect(`${baseUrl}/posts?facebook=misconfigured`);

  const state = createOAuthState(context.workspaceId);
  return NextResponse.redirect(
    getFacebookPagesAuthUrl(`${baseUrl}/api/facebook/callback`, state)
  );
}
