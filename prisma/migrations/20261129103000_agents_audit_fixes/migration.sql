-- HELM agents/AI audit fixes (additive only)
ALTER TABLE "OrderProposal" ADD COLUMN "agentProposalId" TEXT;
CREATE INDEX "OrderProposal_agentProposalId_idx" ON "OrderProposal"("agentProposalId");
ALTER TABLE "AiProviderConfig" ADD COLUMN "keyOrigin" TEXT;
ALTER TABLE "AiProviderConfig" ADD COLUMN "portfolioAccess" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AiProviderConfig" ADD COLUMN "fallbackOrder" INTEGER;
ALTER TABLE "AiProviderConfig" ADD COLUMN "capabilities" JSONB;
ALTER TABLE "AiProviderConfig" ADD COLUMN "capabilityLevel" TEXT NOT NULL DEFAULT 'UNTESTED';
ALTER TABLE "AiUsage" ADD COLUMN "reservedTokens" INTEGER NOT NULL DEFAULT 0;
UPDATE "AiProviderConfig" SET "portfolioAccess" = "isDefault";
