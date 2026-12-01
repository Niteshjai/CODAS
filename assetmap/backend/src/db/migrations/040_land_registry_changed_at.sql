-- 040: the land-change alert ("a land record linked to your name was updated in the registry")
-- keyed on updated_at = last_synced_at, but the update_land_records_updated_at trigger bumps
-- updated_at on every UPDATE, so every routine re-sync (and every first fetch) looked like a
-- registry change and sent a critical SMS. A dedicated column, set only by the registry upsert
-- when title or mutation status actually changes, records real changes.

ALTER TABLE land_records ADD COLUMN IF NOT EXISTS registry_changed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_land_records_registry_changed
  ON land_records (registry_changed_at)
  WHERE registry_changed_at IS NOT NULL;
