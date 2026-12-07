-- 035: DigiLocker document URIs are identifiers (they embed the document / registration
-- number), so they move from plaintext columns to *_enc columns encrypted with the shared
-- ENCRYPTION_KEY, like every other identifier in canonical_assets and recovery_documents.
--
-- Existing plaintext values are dropped rather than migrated: SQL cannot encrypt them, the
-- agent re-populates canonical_assets.digilocker_uri_enc from raw_data_enc on the user's next
-- run, and recovery auto-fetch re-copies it from there.

ALTER TABLE canonical_assets    ADD COLUMN IF NOT EXISTS digilocker_uri_enc TEXT;
ALTER TABLE recovery_documents  ADD COLUMN IF NOT EXISTS digilocker_uri_enc TEXT;

ALTER TABLE canonical_assets    DROP COLUMN IF EXISTS digilocker_uri;
ALTER TABLE recovery_documents  DROP COLUMN IF EXISTS digilocker_uri;
