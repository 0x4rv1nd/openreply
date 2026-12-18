import { NextResponse } from "next/server";
import { z } from "zod";
import { GeminiError, verifyGeminiKey } from "@/lib/ai/gemini";
import { prisma } from "@/lib/db/client";
import { encryptToken } from "@/lib/meta/oauth";
import { isAllowedOrigin } from "@/lib/request-origin";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

const bodySchema = z.object({
  apiKey: z.string().trim().min(10).max(512).optional(),
  mode: z.enum(["OFF", "DRAFT", "AUTO"]),
  businessInfo: z.string().trim().max(10_000),
});

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

async function authorize(request: Request) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return { error: fail("Unauthorized", 401) };
  if (!isAllowedOrigin(request)) return { error: fail("Invalid request origin.", 403) };
  if (!canManageWorkspace(context.role))
    return { error: fail("Only workspace owners and admins can change AI replies.", 403) };
  return { workspaceId: context.workspaceId };
}

// The key itself never leaves the server.
export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  const { workspaceId } = context;
  const [settings, recent] = await Promise.all([
    prisma.aiSettings.findUnique({ where: { workspaceId } }),
    prisma.aiReply.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        id: true,
        messageText: true,
        replyText: true,
        status: true,
        reason: true,
        createdAt: true,
      },
    }),
  ]);
  return NextResponse.json({
    success: true,
    data: {
      configured: Boolean(settings),
      mode: settings?.mode ?? "OFF",
      businessInfo: settings?.businessInfo ?? "",
      recent,
    },
  });
}

export async function PUT(request: Request) {
  const auth = await authorize(request);
  if (auth.error) return auth.error;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Invalid request body", 400);
  const { apiKey, mode, businessInfo } = parsed.data;
  const { workspaceId } = auth;

  if (mode === "AUTO" && !businessInfo)
    return fail("Add your business information before turning on automatic replies.", 400);

  if (apiKey) {
    try {
      await verifyGeminiKey(apiKey);
    } catch (error) {
      return fail(
        error instanceof GeminiError ? error.message : "Could not check the Gemini API key.",
        400
      );
    }
    const encrypted = encryptToken(apiKey);
    await prisma.aiSettings.upsert({
      where: { workspaceId },
      create: { workspaceId, apiKey: encrypted, mode, businessInfo },
      update: { apiKey: encrypted, mode, businessInfo },
    });
    return NextResponse.json({ success: true });
  }

  const updated = await prisma.aiSettings.updateMany({
    where: { workspaceId },
    data: { mode, businessInfo },
  });
  if (updated.count === 0) return fail("Add your Gemini API key first.", 400);
  return NextResponse.json({ success: true });
}

export async function DELETE(request: Request) {
  const auth = await authorize(request);
  if (auth.error) return auth.error;
  await prisma.aiSettings.deleteMany({ where: { workspaceId: auth.workspaceId } });
  return NextResponse.json({ success: true });
}
