import { cookies } from "next/headers";
import { z } from "zod";
import { apiError, ApiError, checkOrigin, readJson } from "@/lib/integrations/http";
import { checkPin, findDashboard, SESSION_COOKIE, SESSION_SECONDS, signSession } from "@/lib/phone/access";

type Params = { params: Promise<{ slug: string }> };
const options = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/" } as const;

export async function POST(request: Request, { params }: Params) {
  try {
    checkOrigin(request);
    const dashboard = await findDashboard((await params).slug);
    if (!dashboard) throw new ApiError("Not found", 404);
    const input = z.object({ pin: z.string().regex(/^\d{6}$/) }).strict().safeParse(await readJson(request, 1024));
    if (!input.success) throw new ApiError("Enter all 6 digits.");
    await checkPin(dashboard, input.data.pin);
    (await cookies()).set(SESSION_COOKIE, signSession(dashboard), { ...options, maxAge: SESSION_SECONDS });
    return Response.json({ success: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}

export async function DELETE(request: Request) {
  try {
    checkOrigin(request);
    (await cookies()).set(SESSION_COOKIE, "", { ...options, maxAge: 0 });
    return Response.json({ success: true });
  } catch (error) { return apiError(error); }
}
