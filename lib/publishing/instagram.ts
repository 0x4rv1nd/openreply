import { handleResponse, instagramGraphBase, type MetaAuth } from "@/lib/meta/client";
import type { PublishItem, PublishKind, PublishResult, TrialGraduation } from "./types";

// Instagram fetches every photo and video from a public URL, then prepares it
// in a "container" that is published once its status is FINISHED. Containers
// expire after 24 hours, so they are created at publish time, not when the
// post is scheduled.

type Fetch = typeof fetch;

export interface InstagramTarget {
  auth: MetaAuth;
  instagramId: string;
}

export interface InstagramPublishOptions {
  fetchImpl?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for Instagram to process one container. */
  timeoutMs?: number;
  /** Post a reel as a trial reel, shown to non-followers first. */
  trialGraduation?: TrialGraduation | null;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function tokenOf(auth: MetaAuth) {
  return typeof auth === "string" ? auth : auth.accessToken;
}

async function post<T>(
  fetchImpl: Fetch,
  url: string,
  auth: MetaAuth,
  params: Record<string, string>
): Promise<T> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Bearer ${tokenOf(auth)}`,
    },
    body: new URLSearchParams(params).toString(),
  });
  return handleResponse<T>(response);
}

async function get<T>(fetchImpl: Fetch, url: string, auth: MetaAuth): Promise<T> {
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${tokenOf(auth)}` },
  });
  return handleResponse<T>(response);
}

export function instagramContainerParams(
  kind: PublishKind,
  items: PublishItem[],
  caption: string,
  trialGraduation?: TrialGraduation | null
): { children?: Record<string, string>[]; container: Record<string, string> } {
  if (items.length === 0) throw new Error("Instagram needs a photo or a video.");

  if (kind === "STORY") {
    const [item] = items;
    return {
      container: {
        media_type: "STORIES",
        [item.kind === "VIDEO" ? "video_url" : "image_url"]: item.url,
      },
    };
  }

  if (kind === "REEL" || (items.length === 1 && items[0].kind === "VIDEO")) {
    const video = items[0];
    if (video.kind !== "VIDEO") throw new Error("A reel needs a video.");
    return {
      container: {
        media_type: "REELS",
        video_url: video.url,
        caption,
        // A trial reel goes to non-followers first, so it is not shared to
        // the profile grid until it graduates.
        ...(trialGraduation
          ? { trial_params: JSON.stringify({ graduation_strategy: trialGraduation }) }
          : { share_to_feed: "true" }),
      },
    };
  }

  if (items.length === 1)
    return { container: { image_url: items[0].url, caption } };

  return {
    children: items.map((item): Record<string, string> =>
      item.kind === "VIDEO"
        ? { media_type: "VIDEO", video_url: item.url, is_carousel_item: "true" }
        : { image_url: item.url, is_carousel_item: "true" }
    ),
    container: { media_type: "CAROUSEL", caption },
  };
}

async function waitUntilReady(
  fetchImpl: Fetch,
  base: string,
  auth: MetaAuth,
  containerId: string,
  sleep: (ms: number) => Promise<void>,
  timeoutMs: number
) {
  const started = Date.now();
  let delay = 3_000;
  for (;;) {
    const { status_code, status } = await get<{ status_code?: string; status?: string }>(
      fetchImpl,
      `${base}/${containerId}?fields=status_code,status`,
      auth
    );
    if (status_code === "FINISHED" || status_code === "PUBLISHED") return;
    if (status_code === "ERROR" || status_code === "EXPIRED")
      throw new Error(
        `Instagram could not process the media (${status_code}${status ? `: ${status}` : ""}). Check the file format and size.`
      );
    if (Date.now() - started > timeoutMs)
      throw new Error("Instagram took too long to process the media.");
    await sleep(delay);
    delay = Math.min(delay * 2, 30_000);
  }
}

export async function publishToInstagram(
  target: InstagramTarget,
  kind: PublishKind,
  items: PublishItem[],
  caption: string,
  options: InstagramPublishOptions = {}
): Promise<PublishResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const base = instagramGraphBase(target.auth);
  const mediaUrl = `${base}/${target.instagramId}/media`;
  const { children, container } = instagramContainerParams(
    kind,
    items,
    caption,
    options.trialGraduation
  );

  const params = { ...container };
  if (children) {
    const ids: string[] = [];
    for (const child of children) {
      const { id } = await post<{ id: string }>(fetchImpl, mediaUrl, target.auth, child);
      ids.push(id);
    }
    for (const id of ids)
      await waitUntilReady(fetchImpl, base, target.auth, id, sleep, timeoutMs);
    params.children = ids.join(",");
  }

  const { id: containerId } = await post<{ id: string }>(
    fetchImpl,
    mediaUrl,
    target.auth,
    params
  );
  await waitUntilReady(fetchImpl, base, target.auth, containerId, sleep, timeoutMs);

  const { id: mediaId } = await post<{ id: string }>(
    fetchImpl,
    `${base}/${target.instagramId}/media_publish`,
    target.auth,
    { creation_id: containerId }
  );

  let permalink: string | null = null;
  try {
    ({ permalink = null } = await get<{ permalink?: string }>(
      fetchImpl,
      `${base}/${mediaId}?fields=permalink`,
      target.auth
    ));
  } catch {
    // The post is live; a missing link is not a failure.
  }
  return { externalId: mediaId, permalink };
}
