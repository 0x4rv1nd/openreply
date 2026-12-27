import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { apiError, ApiError, checkOrigin, readJson } from "@/lib/integrations/http";
import { clearTries, hashPin, newSlug, pinProblem } from "@/lib/phone/access";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

async function admin() {
  const context = await getCurrentWorkspaceContext();
  if (!context || !canManageWorkspace(context.role)) throw new ApiError("Admin role required", 403);
  return context.workspaceId;
}
const reply = (slug: string | null) =>
  Response.json({ url: slug && `${getBaseUrl()}/p/${slug}` }, { headers: { "Cache-Control": "no-store" } });

export async function GET() {
  try {
    const workspaceId = await admin();
    const row = await prisma.phoneDashboard.findUnique({ where: { workspaceId }, select: { slug: true } });
    return reply(row?.slug ?? null);
  } catch (error) { return apiError(error); }
}

/** Turns the dashboard on, or changes its PIN and signs every phone out. */
export async function PUT(request: Request) {
  try {
    checkOrigin(request);
    const workspaceId = await admin();
    const input = z.object({ pin: z.string() }).strict().safeParse(await readJson(request));
    const problem = input.success ? pinProblem(input.data.pin) : "The PIN must be exactly 6 digits.";
    if (problem || !input.success) throw new ApiError(problem ?? "Invalid PIN");
    const pinHash = hashPin(input.data.pin);
    const row = await prisma.phoneDashboard.upsert({
      where: { workspaceId },
      create: { workspaceId, slug: newSlug(), pinHash },
      update: { pinHash, version: { increment: 1 } },
    });
    await clearTries(workspaceId);
    return reply(row.slug);
  } catch (error) { return apiError(error); }
}

export async function DELETE(request: Request) {
  try {
    checkOrigin(request);
    await prisma.phoneDashboard.deleteMany({ where: { workspaceId: await admin() } });
    return reply(null);
  } catch (error) { return apiError(error); }
}
