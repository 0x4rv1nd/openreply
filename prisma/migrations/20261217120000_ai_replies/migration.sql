-- Additive only: no campaign or sending state changes. AI stays off until a
-- workspace admin saves a Gemini key.
CREATE TYPE "AiReplyMode" AS ENUM ('OFF', 'DRAFT', 'AUTO');
CREATE TYPE "AiReplyStatus" AS ENUM ('PENDING', 'SENT', 'SKIPPED', 'NEEDS_HUMAN', 'FAILED');

CREATE TABLE "AiSettings" (
  "workspaceId" TEXT NOT NULL,
  "apiKey" TEXT NOT NULL,
  "mode" "AiReplyMode" NOT NULL DEFAULT 'DRAFT',
  "businessInfo" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AiSettings_pkey" PRIMARY KEY ("workspaceId"),
  CONSTRAINT "AiSettings_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "AiReply" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "instagramAccountId" TEXT NOT NULL,
  "senderId" TEXT NOT NULL,
  "messageText" TEXT NOT NULL,
  "replyText" TEXT,
  "status" "AiReplyStatus" NOT NULL DEFAULT 'PENDING',
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AiReply_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AiReply_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AiReply_workspaceId_createdAt_idx" ON "AiReply"("workspaceId", "createdAt");
CREATE INDEX "AiReply_instagramAccountId_senderId_createdAt_idx" ON "AiReply"("instagramAccountId", "senderId", "createdAt");
