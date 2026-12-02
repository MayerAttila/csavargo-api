CREATE TYPE "TripAttachmentLeg" AS ENUM ('arrival', 'departure');

ALTER TABLE "TripStopAttachment"
  ALTER COLUMN "stopDate" DROP NOT NULL,
  ALTER COLUMN "stopId" DROP NOT NULL,
  ADD COLUMN "travelLeg" "TripAttachmentLeg",
  ADD CONSTRAINT "TripStopAttachment_scope_check" CHECK (
    ("travelLeg" IS NULL AND "stopDate" IS NOT NULL AND "stopId" IS NOT NULL)
    OR ("travelLeg" IS NOT NULL AND "stopDate" IS NULL AND "stopId" IS NULL)
  );

CREATE INDEX "TripStopAttachment_userId_tripId_travelLeg_idx"
  ON "TripStopAttachment" ("userId", "tripId", "travelLeg");
