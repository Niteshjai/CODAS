-- 036: Document vault. Uploaded files (death certificates, IDs, wills) are encrypted by the
-- application before storage; this table holds only metadata and the opaque storage key.
-- Idempotent.

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'UPLOAD_DOCUMENT';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'DOCUMENT_DOWNLOADED';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'DOCUMENT_DELETED';

CREATE TABLE IF NOT EXISTS user_documents (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category            VARCHAR(20) NOT NULL
                      CHECK (category IN ('will','estate','recovery','identity','property','insurance','other')),
  linked_entity_type  VARCHAR(50),
  linked_entity_id    UUID,
  file_name_enc       TEXT NOT NULL,
  mime_type           VARCHAR(100),
  size_bytes          INTEGER,
  sha256              CHAR(64),
  storage_key         TEXT NOT NULL UNIQUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_user_documents_user_created
  ON user_documents (user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_documents_linked
  ON user_documents (linked_entity_type, linked_entity_id) WHERE deleted_at IS NULL;
