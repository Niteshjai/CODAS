-- 039: the land registry integration (Zoop) stores records with source = 'zoop', but the
-- land_records CHECK list predates it, so every registry fetch (user-initiated and the nightly
-- land sync) failed on insert. Allow 'zoop' alongside the existing sources.

ALTER TABLE land_records DROP CONSTRAINT IF EXISTS land_records_source_check;
ALTER TABLE land_records ADD CONSTRAINT land_records_source_check
  CHECK (source IN ('surepass', 'dilrmp', 'manual', 'ngdrs', 'state_portal', 'igr', 'zoop'));
