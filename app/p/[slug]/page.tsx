import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { findDashboard, isUnlocked } from "@/lib/phone/access";
import { PhoneDashboard } from "./phone-dashboard";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return {
    title: "Reports", description: null, keywords: null, robots: { index: false, follow: false },
    // The link is half of the lock, so other sites must not receive it.
    referrer: "same-origin",
    manifest: `/p/${encodeURIComponent((await params).slug)}/manifest.webmanifest`,
    appleWebApp: { capable: true, title: "Reports", statusBarStyle: "default" },
  };
}

export default async function PhonePage({ params }: Props) {
  const { slug } = await params;
  const dashboard = await findDashboard(slug);
  if (!dashboard) notFound();
  return <PhoneDashboard slug={slug} unlocked={await isUnlocked(dashboard)} />;
}
