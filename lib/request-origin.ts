/** True when a browser request comes from this app, or sends no Origin at all. */
export function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  // Behind a TLS-terminating proxy request.url is http://, so also accept the public NEXTAUTH_URL origin.
  const allowed = [new URL(request.url).origin];
  if (process.env.NEXTAUTH_URL) allowed.push(new URL(process.env.NEXTAUTH_URL).origin);
  // Also accept the proxy's forwarded host, e.g. Coolify/Traefik behind Cloudflare.
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (forwardedHost)
    allowed.push(`${request.headers.get("x-forwarded-proto") ?? "https"}://${forwardedHost}`);
  return allowed.includes(origin);
}
