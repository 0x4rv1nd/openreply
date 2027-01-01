import { apiError, ApiError } from "@/lib/integrations/http";
import { requirePhone } from "@/lib/phone/access";
import { refreshInsights } from "@/lib/phone/record";

/** The Refresh button: reads every account and reel from Instagram now. */
export async function POST(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const failed = await refreshInsights(await requirePhone((await params).slug));
    return Response.json({ failed }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (!(error instanceof ApiError)) console.error("[Phone] Refresh failed:", error instanceof Error ? error.message : "unknown");
    return apiError(error);
  }
}
