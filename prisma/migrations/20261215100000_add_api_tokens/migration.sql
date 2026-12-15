-- CreateTable
CREATE TABLE "api_tokens" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "scopes" TEXT[],
    "allowedIps" TEXT[],
    "createdById" TEXT,
    "createdByLabel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "lastUsedIp" TEXT,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "api_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "api_tokens_prefix_key" ON "api_tokens"("prefix");

-- CreateIndex
CREATE UNIQUE INDEX "api_tokens_tokenHash_key" ON "api_tokens"("tokenHash");

-- AddForeignKey
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A token must carry a scope and expire after it was made.
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_scopes_check" CHECK (cardinality("scopes") > 0);
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_expiry_check" CHECK ("expiresAt" > "createdAt");

-- Revocation is final: a revoked token is never revived, and what a token may do
-- is fixed when it is issued (to change it, revoke and issue another).
CREATE FUNCTION api_tokens_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" THEN
    RAISE EXCEPTION 'a revoked API token cannot be changed back';
  END IF;
  IF NEW."tokenHash" IS DISTINCT FROM OLD."tokenHash"
     OR NEW."prefix" IS DISTINCT FROM OLD."prefix"
     OR NEW."scopes" IS DISTINCT FROM OLD."scopes"
     OR NEW."allowedIps" IS DISTINCT FROM OLD."allowedIps"
     OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    RAISE EXCEPTION 'an API token''s secret, scopes, addresses and expiry cannot be changed';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER api_tokens_guard BEFORE UPDATE ON "api_tokens"
  FOR EACH ROW EXECUTE FUNCTION api_tokens_guard();
