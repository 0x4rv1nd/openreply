import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getBaseUrl } from "@/lib/env";

// Uploaded photos and videos live on local disk (a Docker volume in
// production). Meta downloads them from /api/media/<id>.<ext> when it
// publishes, so the id is random and long enough not to be guessed.

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const VIDEO_TYPES = ["video/mp4", "video/quicktime"] as const;
export const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;
// Instagram's limit for reels.
export const MAX_VIDEO_UPLOAD_BYTES = 300 * 1024 * 1024;

const ID = /^m[0-9a-f]{24}$/;

export class UploadTooLargeError extends Error {}

export function newMediaId() {
  return `m${randomBytes(12).toString("hex")}`;
}

export function isMediaId(id: string) {
  return ID.test(id);
}

export function uploadDir() {
  return process.env.UPLOAD_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), "uploads");
}

export function mediaFilePath(id: string) {
  if (!isMediaId(id)) throw new Error("Invalid media id");
  return path.join(/*turbopackIgnore: true*/ uploadDir(), id);
}

export function extensionFor(mimeType: string) {
  if (mimeType === "video/quicktime") return "mov";
  if (mimeType === "video/mp4") return "mp4";
  return "jpg";
}

export function publicMediaUrl(media: { id: string; mimeType: string }) {
  return `${getBaseUrl()}/api/media/${media.id}.${extensionFor(media.mimeType)}`;
}

/** Writes a request body to disk, stopping as soon as it passes maxBytes. */
export async function saveStream(
  body: ReadableStream<Uint8Array>,
  destination: string,
  maxBytes: number
): Promise<number> {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) done(new UploadTooLargeError("File is too large"));
      else done(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]),
      limit,
      createWriteStream(destination)
    );
  } catch (error) {
    await fs.rm(destination, { force: true });
    throw error;
  }
  return size;
}

export async function deleteMediaFile(id: string) {
  if (!isMediaId(id)) return;
  await fs.rm(mediaFilePath(id), { force: true });
}
