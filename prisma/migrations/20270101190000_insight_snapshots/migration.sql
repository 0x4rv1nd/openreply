CREATE TABLE "Reel" (
    "id" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "postedAt" TIMESTAMP(3) NOT NULL,
    "caption" TEXT NOT NULL DEFAULT '',
    "permalink" TEXT,
    "thumbnailUrl" TEXT,
    CONSTRAINT "Reel_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Reel_instagramAccountId_idx" ON "Reel"("instagramAccountId");
ALTER TABLE "Reel" ADD CONSTRAINT "Reel_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ReelSnapshot" (
    "reelId" TEXT NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL,
    "views" INTEGER NOT NULL,
    "interactions" INTEGER NOT NULL,
    "comments" INTEGER NOT NULL,
    "likes" INTEGER NOT NULL,
    "shares" INTEGER NOT NULL,
    "saves" INTEGER NOT NULL,
    CONSTRAINT "ReelSnapshot_pkey" PRIMARY KEY ("reelId", "takenAt")
);
CREATE INDEX "ReelSnapshot_takenAt_idx" ON "ReelSnapshot"("takenAt");
ALTER TABLE "ReelSnapshot" ADD CONSTRAINT "ReelSnapshot_reelId_fkey" FOREIGN KEY ("reelId") REFERENCES "Reel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AccountDaySnapshot" (
    "instagramAccountId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL,
    "views" INTEGER NOT NULL,
    "interactions" INTEGER NOT NULL,
    "comments" INTEGER NOT NULL,
    "likes" INTEGER NOT NULL,
    "shares" INTEGER NOT NULL,
    "saves" INTEGER NOT NULL,
    "profileVisits" INTEGER NOT NULL,
    "bioTaps" INTEGER NOT NULL,
    CONSTRAINT "AccountDaySnapshot_pkey" PRIMARY KEY ("instagramAccountId", "day", "takenAt")
);
ALTER TABLE "AccountDaySnapshot" ADD CONSTRAINT "AccountDaySnapshot_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
