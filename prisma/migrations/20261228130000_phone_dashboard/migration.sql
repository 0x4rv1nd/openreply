ALTER TABLE "DmLog" ADD COLUMN "mediaId" TEXT;

CREATE TABLE "PhoneDashboard" (
    "workspaceId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "pinHash" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PhoneDashboard_pkey" PRIMARY KEY ("workspaceId")
);
CREATE UNIQUE INDEX "PhoneDashboard_slug_key" ON "PhoneDashboard"("slug");
ALTER TABLE "PhoneDashboard" ADD CONSTRAINT "PhoneDashboard_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
