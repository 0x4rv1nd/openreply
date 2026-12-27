// Its own manifest, so the home screen icon opens this page and not the login.
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const path = `/p/${encodeURIComponent((await params).slug)}`;
  return Response.json({
    name: "OpenReply Reports", short_name: "Reports", id: path, start_url: path, scope: path, display: "standalone",
    background_color: "#ffffff", theme_color: "#18181b",
    icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }],
  }, { headers: { "Content-Type": "application/manifest+json" } });
}
