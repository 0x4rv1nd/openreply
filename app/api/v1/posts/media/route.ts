import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { prisma } from "@/lib/db/client";
import { apiError, ApiError, checkOrigin } from "@/lib/integrations/http";
import { readUploadTicket } from "@/lib/integrations/posts";
import { MAX_VIDEO_UPLOAD_BYTES, mediaFilePath, saveStream, UploadTooLargeError } from "@/lib/publishing/storage";

const tooLarge = () => new ApiError("Videos can be up to 300 MB.", 413);

// The one-time link from create_reel_upload. The signed ticket stands in for
// the service key, so the key never has to reach a shell. PUT suits `curl -T`.
export async function PUT(request: Request) {
  try {
    checkOrigin(request);
    const ticket = readUploadTicket(new URL(request.url).searchParams.get("ticket") ?? "");
    const key = await prisma.serviceKey.findUnique({ where: { id: ticket.keyId } });
    if (!key || key.workspaceId !== ticket.workspaceId || key.revokedAt || key.expiresAt <= new Date() || !key.scopes.includes("posts:write"))
      throw new ApiError("Invalid or expired service key", 401);
    if (!request.body) throw new ApiError("No file was sent.");
    if (Number(request.headers.get("content-length") ?? 0) > MAX_VIDEO_UPLOAD_BYTES) throw tooLarge();
    const used = () => new ApiError("This upload link was already used. Create a new one.", 409);
    if (await prisma.postMedia.findUnique({ where: { id: ticket.id }, select: { id: true } })) throw used();

    // Saved under its own name first: two uploads on one link cannot mix.
    const destination = mediaFilePath(ticket.id);
    const partial = `${destination}.${randomBytes(6).toString("hex")}.upload`;
    try {
      const size = await saveStream(request.body, partial, MAX_VIDEO_UPLOAD_BYTES).catch((error: unknown) => {
        throw error instanceof UploadTooLargeError ? tooLarge() : error;
      });
      const head = Buffer.alloc(12);
      const file = await fs.open(partial);
      try { await file.read(head, 0, 12, 0); } finally { await file.close(); }
      if (head.toString("latin1", 4, 8) !== "ftyp") throw new ApiError("This file is not an MP4 or MOV video.", 415);
      await prisma.postMedia.create({
        data: { id: ticket.id, workspaceId: ticket.workspaceId, kind: "VIDEO", mimeType: ticket.mimeType, size, originalName: ticket.name },
      }).catch((error: { code?: string }) => { throw error?.code === "P2002" ? used() : error; });
      await fs.rename(partial, destination);
      return Response.json({ data: { mediaId: ticket.id, size } }, { status: 201, headers: { "Cache-Control": "no-store" } });
    } finally {
      await fs.rm(partial, { force: true });
    }
  } catch (error) { return apiError(error); }
}
