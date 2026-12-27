-- Empty means no Page: existing keys cannot publish anywhere.
ALTER TABLE "ServiceKey" ADD COLUMN "facebookPageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
