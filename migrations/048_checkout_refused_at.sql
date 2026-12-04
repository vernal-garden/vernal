-- 048_checkout_refused_at.sql
-- Phase 73 (US-only checkout): when the Stripe webhook refunds a checkout
-- because of the billing country, it stamps the account with when and why.
-- GET /api/subscription returns the stamp once (as lastCheckout) and clears
-- it. The two columns are always written and cleared together.
--
-- Safe with the previous release's code: both columns are nullable and
-- the old code never reads or writes them.

BEGIN;

ALTER TABLE accounts
  ADD COLUMN checkout_refused_at TIMESTAMPTZ NULL;

ALTER TABLE accounts
  ADD COLUMN checkout_refused_kind TEXT NULL
    CHECK (checkout_refused_kind IN ('refused_country', 'refused_country_unpaid'));

ALTER TABLE accounts
  ADD CONSTRAINT accounts_checkout_refused_pair
    CHECK ((checkout_refused_at IS NULL) = (checkout_refused_kind IS NULL));

COMMIT;
