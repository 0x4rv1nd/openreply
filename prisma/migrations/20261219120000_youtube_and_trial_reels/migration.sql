-- CreateEnum
CREATE TYPE "TrialGraduation" AS ENUM ('MANUAL', 'SS_PERFORMANCE');

-- AlterEnum
ALTER TYPE "PostPlatform" ADD VALUE 'YOUTUBE';

-- AlterTable
ALTER TABLE "ScheduledPost" ADD COLUMN     "trialGraduation" "TrialGraduation";

-- AlterTable
ALTER TABLE "PostTarget" ADD COLUMN     "youtubeChannelId" TEXT;

-- CreateTable
CREATE TABLE "YouTubeChannel" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "YouTubeChannel_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "YouTubeChannel_workspaceId_channelId_key" ON "YouTubeChannel"("workspaceId", "channelId");

-- AddForeignKey
ALTER TABLE "YouTubeChannel" ADD CONSTRAINT "YouTubeChannel_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PostTarget" ADD CONSTRAINT "PostTarget_youtubeChannelId_fkey" FOREIGN KEY ("youtubeChannelId") REFERENCES "YouTubeChannel"("id") ON DELETE SET NULL ON UPDATE CASCADE;

