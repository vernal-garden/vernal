import crypto from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import Stripe from 'stripe';
import { db } from '../lib/db';
import { logger } from '../lib/logger';
import { getStripe } from '../lib/stripe';
import { getServerConfig } from '../lib/serverConfig';
import { effectiveTier } from '../lib/tier';
import { checkoutAllowed, recordCountryCheck } from '../lib/checkoutCountry';
import { getBetaSettings, betaAccessApplies } from '../lib/beta';
import { requireAuth } from '../middleware/auth';
import { checkoutLimiter } from '../middleware/rateLimiters';

type Interval = 'monthly' | 'annual' | 'lifetime';

const PRICE_IDS: Record<Interval, string> = {
  monthly: process.env.STRIPE_PRICE_MONTHLY!,
  annual: process.env.STRIPE_PRICE_ANNUAL!,
  lifetime: process.env.STRIPE_PRICE_LIFETIME!,
};

const LIVE_STATUSES = new Set(['active', 'trialing']);

// Account ids repeat across databases (dev, CI, local) that share one Stripe
// test key, so the idempotency key carries a short id of the database.
const DB_SCOPE = crypto
  .createHash('sha256')
  .update((process.env.NODE_ENV === 'test' ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL) ?? '')
  .digest('hex')
  .slice(0, 12);

const router = Router();
router.use(requireAuth);

const NO_BILLING = { error: "Billing isn't set up on this server." };

// Checkout and the billing portal exist only when billing is on.
function requireBilling(_req: Request, res: Response, next: NextFunction) {
  if (getServerConfig().billing === 'off') {
    return res.status(404).json(NO_BILLING);
  }
  next();
}

// New purchases only; existing plans and the portal work either way. Runs before the
// rate limiter so a refused request doesn't count toward it.
function requireCheckoutOpen(_req: Request, res: Response, next: NextFunction) {
  if (getServerConfig().checkout === 'closed') {
    return res.status(403).json({ error: "Supporter plans aren't on sale yet.", code: 'checkout_closed' });
  }
  next();
}

interface SubscriptionRow {
  subscription_tier: 'free' | 'supporter';
  beta_participant_at: Date | null;
  subscription_interval: string | null;
  subscription_period_end: string | null;
  subscription_cancelled_at: string | null;
  stripe_customer_id: string | null;
  email_verified: boolean;
  last_checkout: 'refused_country' | 'refused_country_unpaid' | null;
}

// GET /api/subscription
router.get('/', async (req, res) => {
  try {
    const accountId = req.session!.account!.id;
    // Read the row and clear the refusal stamp in one statement, so a stamp is
    // shown once. A stamp older than 24 hours is cleared but not returned.
    const { rows } = await db.query<SubscriptionRow>(
      `WITH old AS (
         SELECT id, subscription_tier, beta_participant_at, subscription_interval,
                subscription_period_end, subscription_cancelled_at, stripe_customer_id,
                email_verified, checkout_refused_at, checkout_refused_kind
         FROM accounts WHERE id = $1 FOR UPDATE
       ), cleared AS (
         UPDATE accounts a
         SET checkout_refused_at = NULL, checkout_refused_kind = NULL
         FROM old
         WHERE a.id = old.id AND old.checkout_refused_at IS NOT NULL
         RETURNING a.id
       )
       SELECT subscription_tier, beta_participant_at, subscription_interval, subscription_period_end,
              subscription_cancelled_at, stripe_customer_id, email_verified,
              CASE WHEN checkout_refused_at > NOW() - INTERVAL '24 hours'
                   THEN checkout_refused_kind END AS last_checkout
       FROM old`,
      [accountId],
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Account not found' });
    }
    const row = rows[0];
    const tier = effectiveTier(row.subscription_tier);
    const beta = await getBetaSettings();
    const config = getServerConfig();
    res.json({
      billing: config.billing === 'stripe',
      // Whether new purchases are on sale.
      checkoutOpen: config.billing === 'stripe' && config.checkout === 'open',
      tier,
      isSupporter: tier === 'supporter',
      // Supporter access granted by beta participation, not by payment.
      betaAccess: betaAccessApplies(row.beta_participant_at, beta) && row.subscription_tier === 'free',
      interval: row.subscription_interval,
      periodEnd: row.subscription_period_end,
      cancelledAt: row.subscription_cancelled_at,
      hasCustomer: !!row.stripe_customer_id,
      // Checkout needs a verified email address.
      emailVerified: row.email_verified,
      // A checkout refused for country, shown once (null when none or stale).
      lastCheckout: row.last_checkout,
    });
  } catch (err) {
    logger.error('GET /subscription failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/subscription/checkout
router.post('/checkout', requireBilling, requireCheckoutOpen, checkoutLimiter, async (req, res) => {
  const { interval, billingCountry } = req.body as { interval?: unknown; billingCountry?: unknown };
  if (interval !== 'monthly' && interval !== 'annual' && interval !== 'lifetime') {
    return res.status(400).json({ error: 'interval must be monthly, annual, or lifetime' });
  }
  const country = typeof billingCountry === 'string' ? billingCountry.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(country)) {
    return res
      .status(400)
      .json({ error: 'Choose the country of your billing address.', code: 'country_required' });
  }

  const mode: Stripe.Checkout.SessionCreateParams.Mode =
    interval === 'lifetime' ? 'payment' : 'subscription';
  const accountId = req.session!.account!.id;

  try {
    // Paid plans are US-only for now; refuse before any account or Stripe work.
    if (!checkoutAllowed(country)) {
      await recordCountryCheck({ country, plan: interval, kind: 'before_checkout' });
      return res
        .status(403)
        .json({ error: 'Paid plans are available in the US only for now.', code: 'country_not_supported' });
    }

    const { rows } = await db.query<{
      email: string;
      display_name: string | null;
      stripe_customer_id: string | null;
      deletion_scheduled_at: string | null;
      subscription_tier: 'free' | 'supporter';
      subscription_interval: string | null;
      email_verified: boolean;
    }>(
      `SELECT email, display_name, stripe_customer_id, deletion_scheduled_at,
              subscription_tier, subscription_interval, email_verified
       FROM accounts WHERE id = $1`,
      [accountId],
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'Account not found' });
    }
    if (rows[0].deletion_scheduled_at) {
      return res
        .status(409)
        .json({ error: 'Your account is scheduled for deletion. Cancel the deletion before subscribing.' });
    }

    // A supporter can only move up to lifetime; anything else is a duplicate
    // purchase (a second subscription, or a second lifetime payment).
    const current = rows[0];
    if (
      current.subscription_tier === 'supporter' &&
      (current.subscription_interval === 'lifetime' || interval !== 'lifetime')
    ) {
      return res.status(409).json({ error: "You're already a supporter.", code: 'already_supporter' });
    }

    // An unverified address can be claimed by its owner, which deletes this
    // account, so no payment until the address is verified.
    if (!current.email_verified) {
      return res
        .status(403)
        .json({ error: 'Verify your email address before buying Supporter.', code: 'email_unverified' });
    }

    let customerId = rows[0].stripe_customer_id;
    if (customerId && interval !== 'lifetime') {
      // The tier may lag Stripe (a second checkout before the first one's
      // webhook lands), so ask Stripe for a live subscription too.
      const { data } = await getStripe().subscriptions.list({ customer: customerId, status: 'all', limit: 10 });
      if (data.some((s) => LIVE_STATUSES.has(s.status))) {
        return res.status(409).json({ error: "You're already a supporter.", code: 'already_supporter' });
      }
    }
    if (!customerId) {
      // The idempotency key makes a double-click or retry return the same
      // Stripe customer instead of creating a second one.
      const customer = await getStripe().customers.create(
        {
          email: rows[0].email,
          name: rows[0].display_name ?? undefined,
          metadata: { accountId: String(accountId) },
        },
        { idempotencyKey: `customer-create-${DB_SCOPE}-${accountId}` },
      );
      await db.query(
        'UPDATE accounts SET stripe_customer_id = $1, updated_at = NOW() WHERE id = $2 AND stripe_customer_id IS NULL',
        [customer.id, accountId],
      );
      // A concurrent request may have stored its customer first; use that one.
      const { rows: stored } = await db.query<{ stripe_customer_id: string | null }>(
        'SELECT stripe_customer_id FROM accounts WHERE id = $1',
        [accountId],
      );
      customerId = stored[0]?.stripe_customer_id ?? customer.id;
    }

    const session = await getStripe().checkout.sessions.create({
      mode,
      customer: customerId,
      line_items: [{ price: PRICE_IDS[interval], quantity: 1 }],
      allow_promotion_codes: getServerConfig().promoCodes,
      automatic_tax: { enabled: true },
      billing_address_collection: 'required',
      customer_update: { address: 'auto', name: 'auto' },
      success_url: process.env.STRIPE_SUCCESS_URL!,
      cancel_url: process.env.STRIPE_CANCEL_URL!,
      payment_method_types: ['card'],
      metadata: { accountId: String(accountId), plan: interval },
      ...(mode === 'subscription'
        ? { subscription_data: { metadata: { accountId: String(accountId) } } }
        : {}),
    });

    res.json({ url: session.url });
  } catch (err) {
    logger.error('POST /subscription/checkout failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/subscription/portal
router.post('/portal', requireBilling, async (req, res) => {
  const accountId = req.session!.account!.id;

  try {
    const { rows } = await db.query<{ stripe_customer_id: string | null }>(
      'SELECT stripe_customer_id FROM accounts WHERE id = $1',
      [accountId],
    );

    const customerId = rows[0]?.stripe_customer_id;
    if (!customerId) {
      return res.status(400).json({ error: 'No billing account found. Please subscribe first.' });
    }

    const session = await getStripe().billingPortal.sessions.create({
      customer: customerId,
      return_url: process.env.STRIPE_CANCEL_URL!,
    });

    res.json({ url: session.url });
  } catch (err) {
    logger.error('POST /subscription/portal failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
