import { facebookGraphBase, handleResponse } from "@/lib/meta/client";
import type { PublishItem, PublishKind, PublishResult } from "./types";

// Facebook Page publishing with a Page access token. Like Instagram, Facebook
// fetches each photo and video from its public URL.

type Fetch = typeof fetch;

export interface FacebookTarget {
  pageId: string;
  accessToken: string;
}

async function call<T>(
  fetchImpl: Fetch,
  url: string,
  token: string,
  params: Record<string, string>
): Promise<T> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Bearer ${token}`,
    },
    body: new URLSearchParams(params).toString(),
  });
  return handleResponse<T>(response);
}

async function permalinkOf(
  fetchImpl: Fetch,
  id: string,
  token: string
): Promise<string | null> {
  try {
    const response = await fetchImpl(
      `${facebookGraphBase()}/${id}?fields=permalink_url`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const { permalink_url } = await handleResponse<{ permalink_url?: string }>(response);
    if (!permalink_url) return null;
    return permalink_url.startsWith("http")
      ? permalink_url
      : `https://www.facebook.com${permalink_url}`;
  } catch {
    return null;
  }
}

/** Reels and video stories: start an upload, hand Facebook the file URL, finish. */
async function hostedVideoUpload(
  fetchImpl: Fetch,
  edge: string,
  token: string,
  videoUrl: string,
  finish: Record<string, string>
) {
  const { video_id, upload_url } = await call<{ video_id: string; upload_url: string }>(
    fetchImpl,
    edge,
    token,
    { upload_phase: "start" }
  );
  const uploaded = await fetchImpl(upload_url, {
    method: "POST",
    headers: { Authorization: `OAuth ${token}`, file_url: videoUrl },
  });
  await handleResponse(uploaded);
  const done = await call<{ success?: boolean; post_id?: string }>(fetchImpl, edge, token, {
    upload_phase: "finish",
    video_id,
    ...finish,
  });
  return { videoId: video_id, postId: done.post_id };
}

export async function publishToFacebook(
  target: FacebookTarget,
  kind: PublishKind,
  items: PublishItem[],
  caption: string,
  fetchImpl: Fetch = fetch
): Promise<PublishResult> {
  const base = `${facebookGraphBase()}/${target.pageId}`;
  const token = target.accessToken;
  const video = items.find((item) => item.kind === "VIDEO");

  if (kind === "STORY") {
    const [item] = items;
    if (!item) throw new Error("A story needs a photo or a video.");
    if (item.kind === "VIDEO") {
      const { videoId, postId } = await hostedVideoUpload(
        fetchImpl,
        `${base}/video_stories`,
        token,
        item.url,
        {}
      );
      return { externalId: postId ?? videoId, permalink: null };
    }
    const photo = await call<{ id: string }>(fetchImpl, `${base}/photos`, token, {
      url: item.url,
      published: "false",
    });
    const story = await call<{ post_id?: string }>(fetchImpl, `${base}/photo_stories`, token, {
      photo_id: photo.id,
    });
    return { externalId: story.post_id ?? photo.id, permalink: null };
  }

  if (kind === "REEL") {
    if (!video) throw new Error("A reel needs a video.");
    const { videoId } = await hostedVideoUpload(
      fetchImpl,
      `${base}/video_reels`,
      token,
      video.url,
      { video_state: "PUBLISHED", description: caption }
    );
    return { externalId: videoId, permalink: `https://www.facebook.com/reel/${videoId}` };
  }

  if (video) {
    if (items.length > 1)
      throw new Error("A Facebook post with a video can only have that one video.");
    const { id } = await call<{ id: string }>(fetchImpl, `${base}/videos`, token, {
      file_url: video.url,
      description: caption,
    });
    return { externalId: id, permalink: await permalinkOf(fetchImpl, id, token) };
  }

  if (items.length === 0) {
    if (!caption.trim()) throw new Error("A Facebook post needs text, a photo or a video.");
    const { id } = await call<{ id: string }>(fetchImpl, `${base}/feed`, token, {
      message: caption,
    });
    return { externalId: id, permalink: await permalinkOf(fetchImpl, id, token) };
  }

  if (items.length === 1) {
    const photo = await call<{ id: string; post_id?: string }>(
      fetchImpl,
      `${base}/photos`,
      token,
      { url: items[0].url, caption }
    );
    const id = photo.post_id ?? photo.id;
    return { externalId: id, permalink: await permalinkOf(fetchImpl, id, token) };
  }

  const params: Record<string, string> = { message: caption };
  for (const [index, item] of items.entries()) {
    const photo = await call<{ id: string }>(fetchImpl, `${base}/photos`, token, {
      url: item.url,
      published: "false",
    });
    params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: photo.id });
  }
  const { id } = await call<{ id: string }>(fetchImpl, `${base}/feed`, token, params);
  return { externalId: id, permalink: await permalinkOf(fetchImpl, id, token) };
}
