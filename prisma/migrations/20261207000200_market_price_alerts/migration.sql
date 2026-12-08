CREATE TABLE "MarketPriceAlert" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "assetName" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "thresholdUsd" DECIMAL(24,12) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRunAt" TIMESTAMP(3),
    "triggeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketPriceAlert_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MarketPriceAlert_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MarketPriceAlert_direction_check" CHECK ("direction" IN ('above','below')),
    CONSTRAINT "MarketPriceAlert_threshold_check" CHECK ("thresholdUsd" > 0),
    CONSTRAINT "MarketPriceAlert_status_check" CHECK ("status" IN ('ACTIVE','TRIGGERED','CANCELLED'))
);
CREATE INDEX "MarketPriceAlert_userId_status_idx" ON "MarketPriceAlert"("userId", "status");
CREATE INDEX "MarketPriceAlert_status_nextRunAt_idx" ON "MarketPriceAlert"("status", "nextRunAt");
