import fs from "node:fs/promises";
import { NextResponse, type NextRequest } from "next/server";
import sharp from "sharp";
import { prisma } from "@/lib/db/client";
import { isAllowedOrigin } from "@/lib/request-origin";
import {
  IMAGE_TYPES,
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  UploadTooLargeError,
  VIDEO_TYPES,
  mediaFilePath,
  newMediaId,
  publicMediaUrl,
  saveStream,
} from "@/lib/publishing/storage";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

// The file is the raw request body, so a 300 MB video streams to disk
// instead of being held in memory as form data.
export async function POST(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!isAllowedOrigin(request)) return fail("Invalid request origin.", 403);
  if (!canManageWorkspace(context.role))
    return fail("Only workspace owners and admins can create posts.", 403);
  if (!request.body) return fail("No file was sent.", 400);

  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const isImage = (IMAGE_TYPES as readonly string[]).includes(type);
  const isVideo = (VIDEO_TYPES as readonly string[]).includes(type);
  if (!isImage && !isVideo)
    return fail("Use a JPEG, PNG or WebP photo, or an MP4 or MOV video.", 415);

  const maxBytes = isImage ? MAX_IMAGE_UPLOAD_BYTES : MAX_VIDEO_UPLOAD_BYTES;
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maxBytes)
    return fail(isImage ? "Photos can be up to 20 MB." : "Videos can be up to 300 MB.", 413);

  const id = newMediaId();
  const destination = mediaFilePath(id);
  const originalName = (request.nextUrl.searchParams.get("name") ?? "").slice(0, 200);

  try {
    if (isVideo) {
      const size = await saveStream(request.body, destination, maxBytes);
      const media = await prisma.postMedia.create({
        data: {
          id,
          workspaceId: context.workspaceId,
          kind: "VIDEO",
          mimeType: type,
          size,
          originalName,
        },
      });
      return NextResponse.json({
        success: true,
        data: { id: media.id, kind: media.kind, url: publicMediaUrl(media), width: null, height: null },
      });
    }

    // Instagram only takes JPEG, so every photo becomes one: turned upright,
    // at most 1440 px wide (what Instagram shows) and well under its 8 MB cap.
    const raw = `${destination}.upload`;
    try {
      await saveStream(request.body, raw, maxBytes);
      const info = await sharp(raw)
        .rotate()
        .resize({ width: 1440, withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 88, mozjpeg: true })
        .toFile(destination);
      const media = await prisma.postMedia.create({
        data: {
          id,
          workspaceId: context.workspaceId,
          kind: "IMAGE",
          mimeType: "image/jpeg",
          size: info.size,
          width: info.width,
          height: info.height,
          originalName,
        },
      });
      return NextResponse.json({
        success: true,
        data: {
          id: media.id,
          kind: media.kind,
          url: publicMediaUrl(media),
          width: media.width,
          height: media.height,
        },
      });
    } finally {
      await fs.rm(raw, { force: true });
    }
  } catch (error) {
    await fs.rm(destination, { force: true });
    if (error instanceof UploadTooLargeError)
      return fail(isImage ? "Photos can be up to 20 MB." : "Videos can be up to 300 MB.", 413);
    if (isImage) return fail("This photo could not be read. Try a JPEG or PNG.", 400);
    console.error("[posts] Upload failed:", error instanceof Error ? error.message : error);
    return fail("The upload failed. Try again.", 500);
  }
}
