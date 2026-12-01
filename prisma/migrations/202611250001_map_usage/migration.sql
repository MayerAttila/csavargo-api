CREATE TABLE "MapSearchCounter" (
  "key" TEXT PRIMARY KEY,
  "count" INTEGER NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL
);
CREATE INDEX "MapSearchCounter_expiresAt_idx" ON "MapSearchCounter" ("expiresAt");

CREATE TABLE "MapSearchSession" (
  "id" UUID PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "suggestions" INTEGER NOT NULL,
  "completed" BOOLEAN NOT NULL DEFAULT false,
  "expiresAt" TIMESTAMPTZ NOT NULL
);
CREATE INDEX "MapSearchSession_expiresAt_idx" ON "MapSearchSession" ("expiresAt");
