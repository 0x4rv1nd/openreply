import { getMetaGraphApiVersion, requireEnv } from "@/lib/env";
import { facebookGraphBase, handleResponse } from "./client";

// Facebook Login for the Pages a workspace posts to. Page tokens obtained
// through a long-lived user token have no expiry, so there is nothing to
// refresh; they stop working only if the person loses their role on the Page
// or removes the app.

export const FACEBOOK_PAGE_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts",
  "business_management",
];

export function getFacebookPagesAuthUrl(redirectUri: string, state: string) {
  const params = new URLSearchParams({
    client_id: requireEnv("META_APP_ID"),
    redirect_uri: redirectUri,
    response_type: "code",
    state,
  });
  // Business apps with Facebook Login for Business take a login configuration
  // instead of a scope list.
  const configId = process.env.META_PAGES_CONFIG_ID;
  if (configId) params.set("config_id", configId);
  else params.set("scope", FACEBOOK_PAGE_SCOPES.join(","));
  return `https://www.facebook.com/${getMetaGraphApiVersion()}/dialog/oauth?${params}`;
}

export interface ManagedPage {
  id: string;
  name: string;
  accessToken: string;
}

export async function getManagedPages(
  code: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch
): Promise<ManagedPage[]> {
  const appId = requireEnv("META_APP_ID");
  const appSecret = requireEnv("FACEBOOK_APP_SECRET");

  const exchange = new URL(`${facebookGraphBase()}/oauth/access_token`);
  exchange.searchParams.set("client_id", appId);
  exchange.searchParams.set("client_secret", appSecret);
  exchange.searchParams.set("redirect_uri", redirectUri);
  exchange.searchParams.set("code", code);
  const { access_token: shortToken } = await handleResponse<{ access_token: string }>(
    await fetchImpl(exchange)
  );

  const longLived = new URL(`${facebookGraphBase()}/oauth/access_token`);
  longLived.searchParams.set("grant_type", "fb_exchange_token");
  longLived.searchParams.set("client_id", appId);
  longLived.searchParams.set("client_secret", appSecret);
  longLived.searchParams.set("fb_exchange_token", shortToken);
  const { access_token: userToken } = await handleResponse<{ access_token: string }>(
    await fetchImpl(longLived)
  );

  const pages: ManagedPage[] = [];
  let next: string | undefined =
    `${facebookGraphBase()}/me/accounts?fields=id,name,access_token,tasks&limit=100`;
  while (next) {
    const page: {
      data: Array<{ id: string; name: string; access_token?: string; tasks?: string[] }>;
      paging?: { next?: string };
    } = await handleResponse(
      await fetchImpl(next, { headers: { Authorization: `Bearer ${userToken}` } })
    );
    for (const item of page.data) {
      if (!item.access_token) continue;
      if (item.tasks && !item.tasks.includes("CREATE_CONTENT")) continue;
      pages.push({ id: item.id, name: item.name, accessToken: item.access_token });
    }
    next = page.paging?.next;
  }
  return pages;
}
