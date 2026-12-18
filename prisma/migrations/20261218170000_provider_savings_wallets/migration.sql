-- Savings wallets can be backed by a HePaid wallet; split allocations track the provider move.
ALTER TABLE "Wallet" ADD COLUMN "providerReference" TEXT;
ALTER TABLE "Wallet" ADD COLUMN "providerWalletId" TEXT;
ALTER TABLE "Wallet" ADD COLUMN "providerAccounts" JSONB;
CREATE UNIQUE INDEX "Wallet_providerReference_key" ON "Wallet"("providerReference");

ALTER TABLE "SplitAllocation" ADD COLUMN "providerReference" TEXT;
ALTER TABLE "SplitAllocation" ADD COLUMN "providerStatus" TEXT;
ALTER TABLE "SplitAllocation" ADD COLUMN "providerError" TEXT;
CREATE UNIQUE INDEX "SplitAllocation_providerReference_key" ON "SplitAllocation"("providerReference");
