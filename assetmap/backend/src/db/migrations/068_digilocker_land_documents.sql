-- 068: DigiLocker consent from the property page, and land-record documents matched to parcels.
-- Rollback: rollback/068_digilocker_land_documents_rollback.sql
--
-- legacy.digilocker_connections (legacy service): the user's latest DigiLocker consent through Setu.
--   * one row per user, replaced on every new consent;
--   * session_id_enc: the Setu request id (it authorises document fetches), encrypted with the
--     shared ENCRYPTION_KEY;
--   * documents: the issued-document list at consent time, [{docType, name, issuer, issuedDate,
--     uriEnc}]. A DigiLocker URI embeds the document number, so it is stored encrypted (as in 035).
--   * no foreign key to identity.users (a service must not reference another service's schema);
--     the legacy eraser deletes the row on account deletion.
--
-- accounts.land_records.digilocker_doc_uri_enc (accounts service): the URI of the DigiLocker
-- document matched to the parcel, encrypted. The old plaintext digilocker_doc_uri column is no
-- longer written; it is left in place because public.land_records (the 056 compatibility view)
-- still selects it.

CREATE TABLE IF NOT EXISTS legacy.digilocker_connections (
  user_id         UUID        PRIMARY KEY,
  session_id_enc  TEXT        NOT NULL,
  documents       JSONB       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(documents) = 'array'),
  connected_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE accounts.land_records ADD COLUMN IF NOT EXISTS digilocker_doc_uri_enc TEXT;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_legacy') THEN
    GRANT USAGE ON SCHEMA legacy TO svc_legacy;
    GRANT ALL ON legacy.digilocker_connections TO svc_legacy;
  END IF;
END $$;
