import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { refreshYouTubeAccessToken, YouTubeAuthError } from "@/lib/youtube/oauth";
import type { PublishResult } from "./types";

// Uploads one video with YouTube's resumable upload: a first request sends the
// title and privacy and returns an upload URL, a second sends the file. The
// file is streamed from disk, so a 300 MB video is never held in memory.
// Vertical videos up to 3 minutes are shown as Shorts by YouTube itself.

type Fetch = typeof fetch;

const UPLOAD_URL =
  "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
const MAX_TITLE = 100;

export interface YouTubeVideoFile {
  path: string;
  mimeType: string;
  size: number;
}

export interface YouTubePublishOptions {
  fetchImpl?: Fetch;
  /** The request body for the file; streams from disk by default. */
  fileBody?: (file: YouTubeVideoFile) => BodyInit;
}

// YouTube rejects titles and descriptions containing angle brackets.
const clean = (text: string) => text.replace(/[<>]/g, "");

/** Title from the caption's first line; the whole caption is the description. */
export function youtubeMetadata(caption: string) {
  const description = clean(caption).trim();
  const firstLine = description.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  let title = firstLine.replace(/\s+/g, " ");
  if (title.length > MAX_TITLE) {
    const cut = title.slice(0, MAX_TITLE - 1);
    const space = cut.lastIndexOf(" ");
    title = `${space > 40 ? cut.slice(0, space) : cut}…`;
  }
  return {
    snippet: { title: title || "New video", description },
    status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
  };
}

async function youtubeError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as {
    error?: { message?: string; errors?: Array<{ reason?: string }> };
  };
  const reason = body.error?.errors?.[0]?.reason;
  if (response.status === 401) return new YouTubeAuthError();
  if (reason === "quotaExceeded" || reason === "uploadLimitExceeded" || reason === "rateLimitExceeded")
    return new Error("YouTube's upload limit was reached. Try again later or tomorrow.");
  if (reason === "youtubeSignupRequired")
    return new Error("This Google account has no YouTube channel. Create one, then connect again.");
  const detail = body.error?.message ? `: ${body.error.message}` : "";
  return new Error(`YouTube refused the upload (${response.status}${detail}).`.slice(0, 500));
}

const streamFromDisk = (file: YouTubeVideoFile) =>
  Readable.toWeb(createReadStream(file.path)) as unknown as BodyInit;

export async function publishToYouTube(
  channel: { refreshToken: string },
  video: YouTubeVideoFile,
  caption: string,
  options: YouTubePublishOptions = {}
): Promise<PublishResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const accessToken = await refreshYouTubeAccessToken(channel.refreshToken, fetchImpl);

  const start = await fetchImpl(UPLOAD_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": video.mimeType,
      "X-Upload-Content-Length": String(video.size),
    },
    body: JSON.stringify(youtubeMetadata(caption)),
  });
  if (!start.ok) throw await youtubeError(start);
  const uploadUrl = start.headers.get("location");
  if (!uploadUrl) throw new Error("YouTube did not return an upload address.");

  const upload = await fetchImpl(uploadUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": video.mimeType,
      "Content-Length": String(video.size),
    },
    body: (options.fileBody ?? streamFromDisk)(video),
    // Node needs this to send a streamed request body.
    duplex: "half",
  } as RequestInit);
  if (!upload.ok) throw await youtubeError(upload);
  const { id } = (await upload.json()) as { id?: string };
  if (!id) throw new Error("YouTube did not return the video id.");
  return { externalId: id, permalink: `https://www.youtube.com/watch?v=${id}` };
}
