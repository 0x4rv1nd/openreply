import { NextRequest, NextResponse } from "next/server";
import { recordInsights } from "@/lib/phone/record";

/** Every 30 minutes: records view totals, which the phone dashboard turns into views per period. */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;
  if (!cronSecret || request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  const accounts = await recordInsights();
  return NextResponse.json({ success: accounts.every((a) => !("error" in a)), data: { accounts } });
}
