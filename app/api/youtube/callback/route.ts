import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { encryptToken, verifyOAuthState } from "@/lib/meta/oauth";
import { canManageWorkspace } from "@/lib/workspace-access";
import { exchangeYouTubeCode, getMyChannels } from "@/lib/youtube/oauth";

export async function GET(request: NextRequest) {
  const baseUrl = getBaseUrl();
  const done = (result: string, extra = "") =>
    NextResponse.redirect(`${baseUrl}/posts?youtube=${result}${extra}`);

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

  // Google lists the scopes the person actually allowed; uploading needs this one.
  if (!(params.get("scope") ?? "").includes("youtube.upload")) return done("scope");

  try {
    const { accessToken, refreshToken } = await exchangeYouTubeCode(
      code,
      `${baseUrl}/api/youtube/callback`
    );
    const channels = await getMyChannels(accessToken);
    if (channels.length === 0) return done("none");
    const encrypted = encryptToken(refreshToken);
    for (const channel of channels) {
      await prisma.youTubeChannel.upsert({
        where: { workspaceId_channelId: { workspaceId: state.workspaceId, channelId: channel.id } },
        create: {
          workspaceId: state.workspaceId,
          channelId: channel.id,
          title: channel.title,
          refreshToken: encrypted,
        },
        update: { title: channel.title, refreshToken: encrypted },
      });
    }
    return done("connected", `&count=${channels.length}`);
  } catch (error) {
    console.error(
      "[youtube] Channel connection failed:",
      error instanceof Error ? error.message : error
    );
    return done("error");
  }
}
