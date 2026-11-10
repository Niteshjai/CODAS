-- Consent renewal: a new consent created to replace a stale one records which consent it replaces.
-- The replaced consent is revoked only after the new one's first successful data fetch.
ALTER TABLE consents ADD COLUMN IF NOT EXISTS replaces_consent_id VARCHAR(255);
CREATE INDEX IF NOT EXISTS idx_consents_replaces ON consents(replaces_consent_id) WHERE replaces_consent_id IS NOT NULL;
