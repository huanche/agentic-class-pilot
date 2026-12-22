-- Stop this release first. Preserve data for investigation and forward repair.
BEGIN;
ALTER SCHEMA pilot RENAME TO pilot_suspended;
COMMIT;
