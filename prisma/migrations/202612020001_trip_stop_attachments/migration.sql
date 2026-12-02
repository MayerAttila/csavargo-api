CREATE TABLE "TripStopAttachment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "stopDate" TEXT NOT NULL,
    "stopId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TripStopAttachment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TripStopAttachment_userId_tripId_fkey"
        FOREIGN KEY ("userId", "tripId") REFERENCES "TripPlan"("userId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "TripStopAttachment_userId_tripId_stopDate_stopId_idx"
    ON "TripStopAttachment"("userId", "tripId", "stopDate", "stopId");
