import { requireEnv } from "@/lib/env";

// Google login for the YouTube channels a workspace uploads to. Access tokens
// last an hour, so the refresh token is stored and exchanged before each
// upload. Google stops issuing refresh tokens that work for more than 7 days
// while the OAuth app is in "Testing", so the app must be published.

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
];

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/youtube/v3";

type Fetch = typeof fetch;

/** The refresh token was revoked or expired; the channel must be connected again. */
export class YouTubeAuthError extends Error {
  constructor() {
    super("The YouTube login expired or was removed. Connect the channel again on the Posts page.");
    this.name = "YouTubeAuthError";
  }
}

export function youtubeConfigured() {
  return Boolean(process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET);
}

export function getYouTubeAuthUrl(redirectUri: string, state: string) {
  const params = new URLSearchParams({
    client_id: requireEnv("YOUTUBE_CLIENT_ID"),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: YOUTUBE_SCOPES.join(" "),
    // offline + consent: Google returns a refresh token every time, even when
    // the channel was connected before.
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_URL}?${params}`;
}

async function tokenRequest(params: Record<string, string>, fetchImpl: Fetch) {
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: requireEnv("YOUTUBE_CLIENT_ID"),
      client_secret: requireEnv("YOUTUBE_CLIENT_SECRET"),
      ...params,
    }),
  });
  const body = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    error?: string;
  };
  if (body.error === "invalid_grant") throw new YouTubeAuthError();
  if (!response.ok || !body.access_token)
    throw new Error(`Google sign-in failed (${body.error ?? response.status}).`);
  return body as { access_token: string; refresh_token?: string };
}

export async function exchangeYouTubeCode(
  code: string,
  redirectUri: string,
  fetchImpl: Fetch = fetch
) {
  const tokens = await tokenRequest(
    { code, redirect_uri: redirectUri, grant_type: "authorization_code" },
    fetchImpl
  );
  if (!tokens.refresh_token)
    throw new Error("Google did not return a refresh token. Remove OpenReply's access in your Google account and connect again.");
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

export async function refreshYouTubeAccessToken(refreshToken: string, fetchImpl: Fetch = fetch) {
  const tokens = await tokenRequest(
    { refresh_token: refreshToken, grant_type: "refresh_token" },
    fetchImpl
  );
  return tokens.access_token;
}

export interface YouTubeChannelInfo {
  id: string;
  title: string;
}

/** The channel(s) of the Google account or brand account that signed in. */
export async function getMyChannels(
  accessToken: string,
  fetchImpl: Fetch = fetch
): Promise<YouTubeChannelInfo[]> {
  const response = await fetchImpl(`${API}/channels?part=snippet&mine=true&maxResults=50`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const body = (await response.json().catch(() => ({}))) as {
    items?: Array<{ id: string; snippet?: { title?: string } }>;
    error?: { message?: string };
  };
  if (!response.ok) throw new Error(`YouTube refused the channel lookup (${response.status}).`);
  return (body.items ?? []).map((item) => ({ id: item.id, title: item.snippet?.title || item.id }));
}
