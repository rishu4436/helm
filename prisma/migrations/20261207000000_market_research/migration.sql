ALTER TABLE "AiConversation" ADD COLUMN "deviceId" TEXT;
CREATE INDEX "AiConversation_userId_deviceId_updatedAt_idx" ON "AiConversation"("userId", "deviceId", "updatedAt");

CREATE TABLE "MarketUsageCounter" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MarketUsageCounter_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "MarketUsageCounter_expiresAt_idx" ON "MarketUsageCounter"("expiresAt");
