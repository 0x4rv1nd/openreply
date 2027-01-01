import { z } from "zod";
import { apiError, ApiError } from "@/lib/integrations/http";
import { requirePhone } from "@/lib/phone/access";
import { getPerformance } from "@/lib/phone/performance";
import { getMessages, getOverview, getReels } from "@/lib/phone/data";

const validZone = (zone: string) => { try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; } };
const query = z.discriminatedUnion("view", [
  z.object({ view: z.literal("views"), business: z.enum(["hydro", "qrpress"]).default("hydro"), period: z.enum(["24h", "3d", "7d", "30d"]).default("24h") }),
  z.object({ view: z.literal("overview"), days: z.coerce.number().int().min(1).max(30).default(7), zone: z.string().max(60).refine(validZone).default("Asia/Kolkata") }),
  z.object({ view: z.literal("reels"), account: z.string().min(1).max(100) }),
  z.object({
    view: z.literal("messages"), kind: z.enum(["campaign", "ai"]).default("campaign"),
    show: z.enum(["all", "problems", "untapped"]).default("all"),
    account: z.string().max(100).optional(), search: z.string().trim().max(60).optional(),
    before: z.string().datetime().optional(),
  }),
]);

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const workspaceId = await requirePhone((await params).slug);
    const input = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!input.success) throw new ApiError("Invalid request");
    const data = input.data.view === "views" ? await getPerformance(workspaceId, input.data)
      : input.data.view === "overview" ? await getOverview(workspaceId, input.data)
      : input.data.view === "reels" ? await getReels(workspaceId, input.data.account)
      : await getMessages(workspaceId, input.data);
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (!(error instanceof ApiError)) console.error("[Phone] Request failed:", error instanceof Error ? error.message : "unknown");
    return apiError(error);
  }
}
