import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { getManagedPages } from "@/lib/meta/facebook-pages";
import { encryptToken, verifyOAuthState } from "@/lib/meta/oauth";
import { canManageWorkspace } from "@/lib/workspace-access";

export async function GET(request: NextRequest) {
  const baseUrl = getBaseUrl();
  const done = (result: string, extra = "") =>
    NextResponse.redirect(`${baseUrl}/posts?facebook=${result}${extra}`);

  const params = request.nextUrl.searchParams;
  if (params.get("error")) return done("denied");
  const code = params.get("code");
  const state = verifyOAuthState(params.get("state"));
  if (!code || !state) return done("invalid");

  const session = await auth();
  if (!session?.user?.id) return NextResponse.redirect(`${baseUrl}/login`);
  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId: state.workspaceId, userId: session.user.id },
  });
  if (!membership || !canManageWorkspace(membership.role)) return done("forbidden");

  try {
    const pages = await getManagedPages(code, `${baseUrl}/api/facebook/callback`);
    if (pages.length === 0) return done("none");
    for (const page of pages) {
      const data = { name: page.name, accessToken: encryptToken(page.accessToken) };
      await prisma.facebookPage.upsert({
        where: { workspaceId_pageId: { workspaceId: state.workspaceId, pageId: page.id } },
        create: { workspaceId: state.workspaceId, pageId: page.id, ...data },
        update: data,
      });
    }
    return done("connected", `&count=${pages.length}`);
  } catch (error) {
    console.error(
      "[facebook] Page connection failed:",
      error instanceof Error ? error.message : error
    );
    return done("error");
  }
}
