import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";
import { hashServiceToken, newServiceToken, SERVICE_SCOPES } from "@/lib/integrations/auth";
import { apiError, ApiError, checkOrigin, readJson } from "@/lib/integrations/http";

const safeFields = { id: true, name: true, scopes: true, createdAt: true, expiresAt: true, revokedAt: true, lastUsedAt: true, instagramAccountIds: true, facebookPageIds: true } as const;
// Never empty: an empty list on a key means every account.
const accountIds = z.array(z.string().min(1).max(100)).min(1).max(50);
async function ownedAccounts(workspaceId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const owned = await prisma.instagramAccount.findMany({ where: { workspaceId, id: { in: unique } }, select: { id: true } });
  if (owned.length !== unique.length) throw new ApiError("Instagram account not found", 404);
  return unique;
}
async function ownedPages(workspaceId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const owned = await prisma.facebookPage.findMany({ where: { workspaceId, id: { in: unique } }, select: { id: true } });
  if (owned.length !== unique.length) throw new ApiError("Facebook Page not found", 404);
  return unique;
}
export async function GET() {
  try {
    const context = await getCurrentWorkspaceContext();
    if (!context || !canManageWorkspace(context.role)) throw new ApiError("Admin role required", 403);
    return Response.json({ keys: await prisma.serviceKey.findMany({ where: { workspaceId: context.workspaceId }, select: safeFields }) },
      { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}
export async function POST(request: Request) {
  try {
    checkOrigin(request);
    const context = await getCurrentWorkspaceContext();
    if (!context || !canManageWorkspace(context.role)) throw new ApiError("Admin role required", 403);
    const input = z.object({ name: z.string().trim().min(1).max(100), scopes: z.array(z.enum(SERVICE_SCOPES)).min(1).max(SERVICE_SCOPES.length),
      days: z.number().int().min(1).max(90).default(30), instagramAccountIds: accountIds.optional(),
      facebookPageIds: z.array(z.string().min(1).max(100)).max(50).default([]) }).strict().safeParse(await readJson(request));
    if (!input.success) throw new ApiError("Invalid key configuration");
    const canPost = input.data.scopes.includes("posts:write");
    if (canPost && !input.data.instagramAccountIds) throw new ApiError("Choose the accounts this key can publish to");
    if (!canPost && input.data.facebookPageIds.length) throw new ApiError("Facebook Pages need posts:write");
    const facebookPageIds = canPost && input.data.facebookPageIds.length ? await ownedPages(context.workspaceId, input.data.facebookPageIds) : [];
    const instagramAccountIds = input.data.instagramAccountIds && await ownedAccounts(context.workspaceId, input.data.instagramAccountIds);
    const token = newServiceToken();
    const key = await prisma.serviceKey.create({ data: { name: input.data.name, scopes: [...new Set(input.data.scopes)], instagramAccountIds, facebookPageIds,
      workspaceId: context.workspaceId, tokenHash: hashServiceToken(token), expiresAt: new Date(Date.now() + input.data.days * 86400000) }, select: safeFields });
    return Response.json({ key, token }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}
/** Changes which accounts a key reads, so its holder keeps the same key. */
export async function PATCH(request: Request) {
  try {
    checkOrigin(request);
    const context = await getCurrentWorkspaceContext();
    if (!context || !canManageWorkspace(context.role)) throw new ApiError("Admin role required", 403);
    const id = new URL(request.url).searchParams.get("id");
    if (!id) throw new ApiError("Key id required");
    const input = z.object({ instagramAccountIds: accountIds }).strict().safeParse(await readJson(request));
    if (!input.success) throw new ApiError("Choose at least one Instagram account");
    const instagramAccountIds = await ownedAccounts(context.workspaceId, input.data.instagramAccountIds);
    const result = await prisma.serviceKey.updateMany({ where: { id, workspaceId: context.workspaceId, revokedAt: null }, data: { instagramAccountIds } });
    if (!result.count) throw new ApiError("Key not found or already revoked", 404);
    return Response.json({ success: true });
  } catch (error) { return apiError(error); }
}
export async function DELETE(request: Request) {
  try {
    checkOrigin(request);
    const context = await getCurrentWorkspaceContext();
    if (!context || !canManageWorkspace(context.role)) throw new ApiError("Admin role required", 403);
    const id = new URL(request.url).searchParams.get("id");
    if (!id) throw new ApiError("Key id required");
    const result = await prisma.serviceKey.updateMany({ where: { id, workspaceId: context.workspaceId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!result.count) throw new ApiError("Key not found or already revoked", 404);
    return Response.json({ success: true });
  } catch (error) { return apiError(error); }
}
