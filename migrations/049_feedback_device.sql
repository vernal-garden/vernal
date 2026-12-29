-- 049_feedback_device.sql
-- Phase 81 (feedback device): each in-app feedback submission records the
-- layout the sender was on (mobile, tablet or desktop) and whether they were
-- using touch input. Both are NULL for rows from before this release and for
-- clients that don't send them.
--
-- Safe with the previous release's code: both columns are nullable and
-- the old code never reads or writes them.

BEGIN;

ALTER TABLE feedback_submissions
  ADD COLUMN device_class TEXT NULL
    CHECK (device_class IN ('mobile', 'tablet', 'desktop'));

ALTER TABLE feedback_submissions
  ADD COLUMN touch_input BOOLEAN NULL;

COMMIT;
