-- Empty means every account in the workspace, as existing keys already do.
ALTER TABLE "ServiceKey" ADD COLUMN "instagramAccountIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
