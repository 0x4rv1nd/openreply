import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { prisma } from "@/lib/db/client";
import { isMediaId, mediaFilePath } from "@/lib/publishing/storage";

// Public on purpose: Instagram and Facebook download post media from here
// when they publish. The random id is the only key, as with a share link.

const notFound = () => new Response("Not found", { status: 404 });

async function serve(request: Request, file: string, withBody: boolean) {
  const id = file.replace(/\.(jpg|mp4|mov)$/, "");
  if (!isMediaId(id)) return notFound();
  const media = await prisma.postMedia.findUnique({
    where: { id },
    select: { mimeType: true },
  });
  if (!media) return notFound();

  const filePath = mediaFilePath(id);
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat) return notFound();

  const headers = new Headers({
    "Content-Type": media.mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  });

  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = request.headers.get("range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), end);
    } else {
      start = Math.max(stat.size - Number(range[2]), 0);
    }
    if (start > end || start >= stat.size) {
      headers.set("Content-Range", `bytes */${stat.size}`);
      return new Response(null, { status: 416, headers });
    }
    status = 206;
    headers.set("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  }
  headers.set("Content-Length", String(end - start + 1));

  if (!withBody) return new Response(null, { status, headers });
  const stream = Readable.toWeb(createReadStream(filePath, { start, end }));
  return new Response(stream as ReadableStream, { status, headers });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ file: string }> }
) {
  return serve(request, (await params).file, true);
}

export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ file: string }> }
) {
  return serve(request, (await params).file, false);
}
