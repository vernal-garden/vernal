-- 047_time_zones.sql
-- Phase 79 (time zones): each account and each guest session carries an IANA
-- time zone, so "today" and the season follow the gardener rather than
-- America/Los_Angeles. time_zone_set_by_user records an explicit choice, so
-- the browser's detected zone never overwrites it.
--
-- Safe with the previous release's code: both columns have defaults, so its
-- inserts still work, and it ignores them (everyone stays on Pacific).

BEGIN;

ALTER TABLE accounts
  ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'America/Los_Angeles',
  ADD COLUMN time_zone_set_by_user BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE guest_sessions
  ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'America/Los_Angeles',
  ADD COLUMN time_zone_set_by_user BOOLEAN NOT NULL DEFAULT false;

COMMIT;
