import { NextResponse } from "next/server";
import { z } from "zod";
import { aiDisabledUsernames, isAiDisabledFor } from "@/lib/ai/disabled-accounts";
import { GeminiError } from "@/lib/ai/gemini";
import { draftReply, type ReplyMessage } from "@/lib/ai/reply";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import {
  createInstagramContext,
  getConversationMessages,
  MetaApiError,
} from "@/lib/instagram/provider";
import { decryptToken } from "@/lib/meta/oauth";
import { isAllowedOrigin } from "@/lib/request-origin";

// Either an open Inbox conversation, or a made-up message from Settings.
const bodySchema = z.union([
  z.object({
    instagramAccountId: z.string().min(1),
    conversationId: z.string().min(1),
  }),
  z.object({ sampleMessage: z.string().trim().min(1).max(1000) }),
]);

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

// Writes a reply and returns it. Nothing is sent from here.
export async function POST(request: Request) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) return fail("Unauthorized", 401);
  if (!isAllowedOrigin(request)) return fail("Invalid request origin.", 403);
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Invalid request body", 400);
  const body = parsed.data;

  const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
  if (!settings) return fail("Add your Gemini API key in Settings first.", 400);
  if (settings.mode === "OFF" && "conversationId" in body)
    return fail("AI replies are turned off in Settings.", 400);

  // The Settings preview speaks for an account the AI is allowed to answer from.
  const account =
    "conversationId" in body
      ? await getWorkspaceInstagramAccount(workspaceId, body.instagramAccountId)
      : await prisma.instagramAccount.findFirst({
          where: { workspaceId, aiBusinessInfo: null, username: { notIn: aiDisabledUsernames() } },
          orderBy: { connectedAt: "desc" },
        });
  if (!account) return fail("Instagram account not connected.", 400);
  if (isAiDisabledFor(account.username))
    return fail("AI replies are turned off for this account.", 400);

  try {
    let messages: ReplyMessage[];
    if ("conversationId" in body) {
      const thread = await getConversationMessages({
        context: await createInstagramContext(account),
        conversationId: body.conversationId,
      });
      messages = thread
        .map((m) => ({
          text: m.message ?? "",
          fromMe: m.from?.id === account.instagramId,
        }))
        .reverse();
      if (!messages.some((m) => !m.fromMe && m.text.trim()))
        return fail("There is no customer message to answer yet.", 400);
    } else {
      messages = [{ text: body.sampleMessage, fromMe: false }];
    }

    const draft = await draftReply({
      apiKey: decryptToken(settings.apiKey),
      accountName: account.username,
      businessInfo: account.aiBusinessInfo?.trim() || settings.businessInfo,
      ownBusiness: Boolean(account.aiBusinessInfo?.trim()),
      messages,
    });
    return NextResponse.json({ success: true, data: draft });
  } catch (error) {
    if (error instanceof GeminiError || error instanceof MetaApiError)
      return fail(error.message, 502);
    console.error(
      "[AI Draft] Error:",
      error instanceof Error ? error.message : "unknown"
    );
    return fail("Could not write a draft. Please try again.", 500);
  }
}
