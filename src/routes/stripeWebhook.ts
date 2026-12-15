import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import Stripe from 'stripe';
import { db } from '../lib/db';
import { getStripe } from '../lib/stripe';
import { logger } from '../lib/logger';
import { PAUSE_MARKER, cancelSubscriptionNow, retrieveSubscription } from '../lib/billing';
import { formatUsd, recordOwnerEvent, sendOwnerAlert } from '../lib/ownerAlerts';
import { checkoutAllowed, recordCountryCheck, type CheckKind, type CheckoutPlan } from '../lib/checkoutCountry';
import { sendMail } from '../lib/mailer';
import { buildRenewalCancelledEmail, buildRenewalEndingEmail, type RenewalEmail } from '../lib/renewalEmails';

// POST /api/webhooks/stripe — mounted directly in src/index.ts so it can use
// express.raw() ahead of the global express.json() middleware.
//
// Each event is applied exactly once. Stripe calls happen first (planEvent),
// then one transaction records the event id and applies the change. Any
// failure rolls both back and returns 500, so Stripe's retry runs it again.
// Owner alerts and customer emails an apply step queues are sent only once it
// has committed.

type OwnerAlert = Parameters<typeof sendOwnerAlert>[0];
// `kind` names the email in logs, which never hold the address.
type CustomerMail = RenewalEmail & { to: string; kind: string };
type Apply = (client: PoolClient, alerts: OwnerAlert[], mails: CustomerMail[]) => Promise<void>;
const noop: Apply = async () => {};

// Never throws: the change the email reports has already committed.
async function sendCustomerMail({ kind, ...mail }: CustomerMail): Promise<void> {
  try {
    await sendMail(mail);
  } catch (err) {
    logger.warn('Customer email failed', { kind, errName: err instanceof Error ? err.name : null });
  }
}

const USERS_LINK = { label: 'Open users', path: '/admin/users' };
const REVOKED = 'Lifetime access was revoked automatically.';

// Left out of the alert, rather than guessed, when the event doesn't carry it.
function amountOf(cents: number | null | undefined, currency: string | null | undefined): string | null {
  return typeof cents === 'number' && currency ? formatUsd(cents, currency) : null;
}

// "Supporter, monthly, $5.00." with any missing part left out.
function sentence(parts: (string | null | undefined)[]): string {
  return `${parts.filter(Boolean).join(', ')}.`;
}

const LIVE_STATUSES = new Set(['active', 'trialing']);
const FREE_STATUSES = new Set(['canceled', 'unpaid', 'incomplete_expired']);

function idOf(ref: string | { id: string } | null | undefined): string | null {
  if (!ref) return null;
  return typeof ref === 'string' ? ref : ref.id;
}

// Works from the subscription's live state, not the event payload (events
// can arrive late or out of order). Lifetime accounts are never touched, and
// a live subscription on one is cancelled so it stops billing. A live
// subscription is adopted even if another id is stored, so a lost `deleted`
// event can't lock out a paying user; anything else only applies to the
// stored subscription.
async function planSubscription(subId: string, deleted: boolean): Promise<Apply> {
  const retrieved = await retrieveSubscription(subId);
  if (!retrieved) return noop; // Not known to this Stripe account.
  const customerId = idOf(retrieved.customer);
  if (!customerId) return noop;

  const { rows: current } = await db.query<{ subscription_interval: string | null }>(
    'SELECT subscription_interval FROM accounts WHERE stripe_customer_id = $1',
    [customerId],
  );
  if (current[0]?.subscription_interval === 'lifetime' && !deleted && LIVE_STATUSES.has(retrieved.status)) {
    await cancelSubscriptionNow(retrieved.id);
    logger.warn('Cancelled a subscription on a lifetime account', { subscriptionId: retrieved.id });
    return noop;
  }

  // Before downgrading, check for a second live subscription (two checkouts
  // at once); it is adopted instead, so the user keeps what they pay for.
  let sub = retrieved;
  let isDeleted = deleted;
  if (deleted || !LIVE_STATUSES.has(sub.status)) {
    const { data } = await getStripe().subscriptions.list({ customer: customerId, status: 'all', limit: 10 });
    const other = data.find((s) => s.id !== sub.id && LIVE_STATUSES.has(s.status));
    if (other) {
      logger.warn('Customer has more than one subscription', { subscriptionId: other.id });
      sub = other;
      isDeleted = false;
    }
  }

  return async (client) => {
    const { rows } = await client.query<{
      id: number;
      subscription_tier: string;
      subscription_interval: string | null;
      stripe_subscription_id: string | null;
      subscription_cancelled_at: Date | null;
    }>(
      `SELECT id, subscription_tier, subscription_interval, stripe_subscription_id, subscription_cancelled_at
         FROM accounts WHERE stripe_customer_id = $1 FOR UPDATE`,
      [customerId],
    );
    const account = rows[0];
    if (!account || account.subscription_interval === 'lifetime') return;

    const live = !isDeleted && LIVE_STATUSES.has(sub.status);
    const isStored = account.stripe_subscription_id === null || account.stripe_subscription_id === sub.id;
    if (!live && !isStored) return;

    if (isDeleted) {
      await client.query(
        `UPDATE accounts
            SET subscription_tier = 'free', stripe_subscription_id = NULL,
                subscription_period_end = NULL, updated_at = NOW()
          WHERE id = $1`,
        [account.id],
      );
      // A cancel at period end was counted when it was set; this counts an immediate one.
      if (account.subscription_tier !== 'free' && account.subscription_cancelled_at === null) {
        await recordOwnerEvent('subscription_cancelled', client);
      }
      return;
    }

    let tier: 'supporter' | 'free' | undefined;
    if (LIVE_STATUSES.has(sub.status)) tier = 'supporter';
    else if (FREE_STATUSES.has(sub.status)) tier = 'free';

    const recurringInterval = sub.items.data[0]?.price.recurring?.interval;
    let interval: 'monthly' | 'annual' | undefined;
    if (recurringInterval === 'month') interval = 'monthly';
    else if (recurringInterval === 'year') interval = 'annual';

    const periodEnd = sub.items.data[0]?.current_period_end ?? null;
    const cancelledAt = sub.cancel_at_period_end ? (sub.cancel_at ?? null) : null;

    const updates: string[] = ['stripe_subscription_id = $1', 'updated_at = NOW()'];
    const values: unknown[] = [sub.id];
    let idx = 2;
    if (tier) {
      updates.push(`subscription_tier = $${idx++}`);
      values.push(tier);
    }
    if (interval) {
      updates.push(`subscription_interval = $${idx++}`);
      values.push(interval);
    }
    updates.push(`subscription_period_end = to_timestamp($${idx++}::double precision)`);
    values.push(periodEnd);
    updates.push(`subscription_cancelled_at = to_timestamp($${idx++}::double precision)`);
    values.push(cancelledAt);
    values.push(account.id);
    await client.query(`UPDATE accounts SET ${updates.join(', ')} WHERE id = $${idx}`, values);
    if (account.subscription_cancelled_at === null && cancelledAt !== null) {
      await recordOwnerEvent('subscription_cancelled', client);
    }
  };
}

// The customer.subscription.* events update the account; this only counts the
// new subscription and alerts the owner.
async function planSubscriptionStart(session: Stripe.Checkout.Session): Promise<Apply> {
  const customerId = idOf(session.customer);
  if (!customerId) return noop;
  const subId = idOf(session.subscription);
  let interval: string | undefined;
  if (subId) {
    try {
      const recurring = (await retrieveSubscription(subId))?.items.data[0]?.price.recurring?.interval;
      if (recurring === 'month') interval = 'monthly';
      // Display wording for the alert; the account stores 'annual'.
      else if (recurring === 'year') interval = 'yearly';
    } catch {
      // Only the alert's wording needs it, so a Stripe error doesn't fail the event.
    }
  }
  const amount = amountOf(session.amount_total, session.currency);

  return async (client, alerts) => {
    const { rowCount } = await client.query(
      `SELECT 1 FROM accounts
        WHERE stripe_customer_id = $1 AND subscription_interval IS DISTINCT FROM 'lifetime'`,
      [customerId],
    );
    if (!rowCount) return;
    await recordOwnerEvent('subscription_started', client);
    alerts.push({
      kind: 'subscription_started',
      subject: 'New Supporter subscription',
      lines: [sentence(['Supporter', interval, amount])],
      link: USERS_LINK,
    });
  };
}

// A lifetime purchase replaces any subscription, which is cancelled at Stripe
// first so the customer stops being billed. Its later `deleted` event is then
// ignored, because the account is lifetime by the time it arrives.
async function planLifetimeGrant(session: Stripe.Checkout.Session): Promise<Apply> {
  const customerId = idOf(session.customer);
  if (!customerId) return noop;
  const { rows } = await db.query<{ stripe_subscription_id: string | null }>(
    'SELECT stripe_subscription_id FROM accounts WHERE stripe_customer_id = $1',
    [customerId],
  );
  const subId = rows[0]?.stripe_subscription_id;
  if (subId) await cancelSubscriptionNow(subId);
  const paymentIntent = idOf(session.payment_intent);
  const amount = amountOf(session.amount_total, session.currency);

  return async (client, alerts) => {
    const result = await client.query(
      `UPDATE accounts
          SET subscription_tier = 'supporter', subscription_interval = 'lifetime',
              stripe_lifetime_payment_intent = COALESCE($2, stripe_lifetime_payment_intent),
              stripe_subscription_id = NULL, subscription_period_end = NULL,
              subscription_cancelled_at = NULL, updated_at = NOW()
        WHERE stripe_customer_id = $1`,
      [customerId, paymentIntent],
    );
    if (!result.rowCount) return;
    await recordOwnerEvent('lifetime_purchased', client);
    alerts.push({
      kind: 'lifetime_purchased',
      subject: 'New lifetime purchase',
      lines: [sentence(['Lifetime', amount])],
      link: USERS_LINK,
    });
  };
}

function stripeErrorCode(err: unknown): string | undefined {
  return err instanceof Stripe.errors.StripeError ? err.code : undefined;
}

// The issuing country of the card behind a payment intent's latest charge;
// null when there is no card or Stripe doesn't report its country.
async function cardCountryOf(paymentIntentId: string): Promise<string | null> {
  const intent = await getStripe().paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
  const charge = intent.latest_charge;
  if (!charge || typeof charge === 'string') return null;
  return charge.payment_method_details?.card?.country ?? null;
}

// The payment intent that paid an invoice. `invoice.payments` is only there
// when expanded and is itself a paged list, so the invoice payments API is
// used instead.
async function invoicePaymentIntent(invoiceId: string): Promise<string | null> {
  const { data } = await getStripe().invoicePayments.list({ invoice: invoiceId, limit: 10 });
  const intents = data.filter((p) => p.payment.type === 'payment_intent');
  const chosen = intents.find((p) => p.status === 'paid') ?? intents[0];
  return idOf(chosen?.payment.payment_intent);
}

type CountryRefusal = { kind: CheckKind; country: string | null };

// The billing address is checked first, so it wins when both fail. A paid
// checkout must also show an allowed card country (unknown counts as not
// allowed). A no-payment checkout is judged on its billing address alone;
// its card is never looked at.
async function countryRefusalOf(
  session: Stripe.Checkout.Session,
  paymentIntent: string | null,
): Promise<CountryRefusal | null> {
  const address = session.customer_details?.address?.country ?? null;
  if (!checkoutAllowed(address)) return { kind: 'billing_address', country: address };
  if (session.payment_status === 'no_payment_required') return null;

  const card = paymentIntent ? await cardCountryOf(paymentIntent) : null;
  return checkoutAllowed(card) ? null : { kind: 'card_country', country: card };
}

const PLAN_LABELS: Record<CheckoutPlan, string> = { monthly: 'Monthly', annual: 'Annual', lifetime: 'Lifetime' };

async function checkoutPlanOf(session: Stripe.Checkout.Session): Promise<CheckoutPlan> {
  const plan = session.metadata?.plan;
  if (plan === 'monthly' || plan === 'annual' || plan === 'lifetime') return plan;
  if (session.mode === 'payment') return 'lifetime';
  const subId = idOf(session.subscription);
  const interval = (subId ? await retrieveSubscription(subId) : null)?.items.data[0]?.price.recurring?.interval;
  if (interval === 'month') return 'monthly';
  if (interval === 'year') return 'annual';
  logger.warn('Could not tell the plan of a refused checkout; counted as monthly');
  return 'monthly';
}

type RefundResult = 'refunded' | 'disputed' | 'no_payment';

// The idempotency key covers a retry after the transaction failed. A charge
// that is already refunded counts as done. A disputed charge can't be
// refunded; the owner handles it in Stripe. With no payment to refund, the
// owner is told to refund by hand. Any other error fails the event.
async function refundInFull(sessionId: string, eventId: string, paymentIntent: string | null): Promise<RefundResult> {
  if (!paymentIntent) {
    logger.error('No payment found to refund for a refused checkout; refund it by hand', undefined, { eventId });
    return 'no_payment';
  }
  try {
    await getStripe().refunds.create(
      { payment_intent: paymentIntent },
      { idempotencyKey: `country-refund-${sessionId}` },
    );
  } catch (err) {
    const code = stripeErrorCode(err);
    if (code === 'charge_disputed' || code === 'refund_disputed_payment') return 'disputed';
    if (code !== 'charge_already_refunded') throw err;
  }
  return 'refunded';
}

const REFUNDED_LINE = 'Refunded: paid plans are US-only at launch.';
const CANCELLED_LINE = 'Cancelled: paid plans are US-only at launch.';
const REFUND_NEEDED_LINE =
  'Refund needed: no payment was found to refund automatically. Refund it in the Stripe dashboard, then let the grower know. The app has shown them nothing.';
const DISPUTED_LINE = 'Refund blocked: the payment is disputed. Handle it in the Stripe Dashboard.';

type RefusedKind = 'refused_country' | 'refused_country_unpaid';

const REFUND_OUTCOMES: Record<RefundResult, { line: string; stamp: RefusedKind | null }> = {
  refunded: { line: REFUNDED_LINE, stamp: 'refused_country' },
  // Nothing was refunded, so "Your payment was refunded" would be untrue. The
  // grower sees no notice until Robert refunds by hand and tells them.
  no_payment: { line: REFUND_NEEDED_LINE, stamp: null },
  // Neither notice would be true, and the grower has already charged back.
  disputed: { line: DISPUTED_LINE, stamp: null },
};

const MAX_ACCOUNT_ID = 2147483647; // accounts.id is SERIAL (int4).

// The account the checkout was started from, as stored by POST /checkout.
// Null for a session made elsewhere (e.g. the Stripe Dashboard).
function accountIdOf(session: Stripe.Checkout.Session): number | null {
  const raw = session.metadata?.accountId;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,9}$/.test(raw)) return null;
  const id = Number(raw);
  return id <= MAX_ACCOUNT_ID ? id : null;
}

// Paid plans are US-only at launch. Runs before anything is granted: a
// checkout from elsewhere is refunded (when paid) and its subscription
// cancelled, then recorded, alerted, and stamped on the account so the
// Subscription tab can say what happened. Returns null when the checkout is allowed.
// Access to a subscription comes from the customer.subscription.* events; if
// `created` already landed, the account is set back to free here, and if it
// lands later it sees the cancelled subscription and leaves the account free.
async function planCountryRefusal(session: Stripe.Checkout.Session, eventId: string): Promise<Apply | null> {
  const paid = session.payment_status !== 'no_payment_required';
  const subId = session.mode === 'subscription' ? idOf(session.subscription) : null;

  let paymentIntent: string | null = null;
  if (paid && session.mode === 'payment') {
    paymentIntent = idOf(session.payment_intent);
  } else if (paid) {
    const invoiceId = idOf(session.invoice);
    paymentIntent = invoiceId ? await invoicePaymentIntent(invoiceId) : null;
  }

  const refusal = await countryRefusalOf(session, paymentIntent);
  if (!refusal) return null;
  if (refusal.kind === 'card_country' && refusal.country === null) {
    logger.warn('No card country on a paid checkout; refusing it', { eventId });
  }

  const plan = await checkoutPlanOf(session);
  if (subId) await cancelSubscriptionNow(subId);
  const { line: outcome, stamp } = paid
    ? REFUND_OUTCOMES[await refundInFull(session.id, eventId, paymentIntent)]
    : { line: CANCELLED_LINE, stamp: 'refused_country_unpaid' as const };
  const accountId = accountIdOf(session);
  const amount = amountOf(session.amount_total, session.currency);

  return async (client, alerts) => {
    await recordCountryCheck({ country: refusal.country, plan, kind: refusal.kind }, client);
    if (subId) {
      await client.query(
        `UPDATE accounts
            SET subscription_tier = 'free', stripe_subscription_id = NULL, subscription_period_end = NULL,
                subscription_cancelled_at = NULL, updated_at = NOW()
          WHERE stripe_subscription_id = $1 AND subscription_interval IS DISTINCT FROM 'lifetime'`,
        [subId],
      );
    }
    if (stamp && accountId !== null) {
      await client.query(
        'UPDATE accounts SET checkout_refused_at = NOW(), checkout_refused_kind = $2 WHERE id = $1',
        [accountId, stamp],
      );
    }
    alerts.push({
      kind: 'checkout_refused_country',
      subject: 'Checkout refused: outside the US',
      lines: [
        sentence([PLAN_LABELS[plan], refusal.country ?? 'country unknown', amount]),
        outcome,
      ],
      link: USERS_LINK,
    });
  };
}

// Renewals are US-only too (Phase 73's rule, applied to subscriptions that
// already exist). Three checks, each on live Stripe state:
//   1. customer.updated: a billing address now outside the US sets the
//      subscription to end at the period's end (marked us_only_end), and a
//      US address with a US card later clears our mark again;
//   2. invoice.upcoming: the address or the renewal card outside the US ends
//      it the same way;
//   3. invoice.created for a renewal: the backstop, cancelling now and
//      removing the renewal invoice before it is charged.
// Lifetime accounts and subscriptions that aren't active or trialing are never touched.

const US_ONLY_END = 'us_only_end';
// The event that set the mark. A retry of that event (its transaction failed
// after Stripe was updated) carries on to the apply step; any other event
// leaves an already-ending subscription alone.
const US_ONLY_EVENT = 'us_only_event';
// Step 3 cancels instead; the cancellation comment plays the same part.
const US_ONLY_CANCEL_PREFIX = 'us_only_cancel:';

const ENDING_LINE = "Set to end at the period's end: paid plans are US-only at launch.";

type RenewalAccount = {
  id: number;
  email: string;
  time_zone: string;
  subscription_interval: string | null;
  stripe_subscription_id: string | null;
  deletion_scheduled_at: Date | null;
};

// Null when the customer has no account here or the account is lifetime.
async function renewalAccountOf(customerId: string): Promise<RenewalAccount | null> {
  const { rows } = await db.query<RenewalAccount>(
    `SELECT id, email, time_zone, subscription_interval, stripe_subscription_id, deletion_scheduled_at
       FROM accounts WHERE stripe_customer_id = $1`,
    [customerId],
  );
  const account = rows[0];
  return account && account.subscription_interval !== 'lifetime' ? account : null;
}

// Null when Stripe no longer has the customer or it was deleted.
async function liveCustomer(customerId: string): Promise<Stripe.Customer | null> {
  try {
    const customer = await getStripe().customers.retrieve(customerId);
    return customer.deleted ? null : customer;
  } catch (err) {
    if (stripeErrorCode(err) === 'resource_missing') return null;
    throw err;
  }
}

// The issuing country of a payment method's card; null when it isn't a card
// or Stripe doesn't report its country. Undefined when Stripe no longer has it.
async function cardCountryOfMethod(methodId: string): Promise<string | null | undefined> {
  try {
    const method = await getStripe().paymentMethods.retrieve(methodId);
    return method.card?.country ?? null;
  } catch (err) {
    if (stripeErrorCode(err) === 'resource_missing') return undefined;
    throw err;
  }
}

// The issuing country of the card the renewal would charge: the
// subscription's default payment method, else (also when Stripe no longer has
// that one) the customer's. Null when there is none, it isn't a card, or
// Stripe doesn't report its country.
async function renewalCardCountry(sub: Stripe.Subscription, customer: Stripe.Customer): Promise<string | null> {
  const subMethod = idOf(sub.default_payment_method);
  const customerMethod = idOf(customer.invoice_settings?.default_payment_method);
  if (subMethod) {
    const country = await cardCountryOfMethod(subMethod);
    if (country !== undefined || !customerMethod || customerMethod === subMethod) return country ?? null;
  }
  return customerMethod ? ((await cardCountryOfMethod(customerMethod)) ?? null) : null;
}

// The address is checked first, so it wins when both fail; the refusal's
// country is the failing one (null = unknown, which isn't allowed). A renewal
// that charges nothing is judged on its address alone, as at checkout.
type RenewalRefusal = { country: string | null; source: 'address' | 'card' };

async function renewalRefusalOf(
  customer: Stripe.Customer,
  sub: Stripe.Subscription,
  checkCard: boolean,
): Promise<RenewalRefusal | null> {
  const address = customer.address?.country ?? null;
  if (!checkoutAllowed(address)) return { country: address, source: 'address' };
  if (!checkCard) return null;
  const card = await renewalCardCountry(sub, customer);
  return checkoutAllowed(card) ? null : { country: card, source: 'card' };
}

// Set to end, by anyone: at the period's end, or on a scheduled date.
function isEnding(sub: Stripe.Subscription): boolean {
  return sub.cancel_at_period_end || sub.cancel_at !== null;
}

// Our own ending carries our mark and is at the period's end (Stripe also
// fills in cancel_at then). A cancel_at without cancel_at_period_end is never ours.
function isOurEnding(sub: Stripe.Subscription): boolean {
  return sub.cancel_at_period_end && sub.metadata?.[US_ONLY_END] === 'true';
}

// Our mark on a subscription that is renewing again (the customer turned
// renewal back on, or a correction raced). Cleared, so a stale mark can't
// later let Step 1b undo a cancellation the customer chooses themselves.
async function clearStaleMark(sub: Stripe.Subscription): Promise<void> {
  if (isEnding(sub)) return;
  if (!sub.metadata?.[US_ONLY_END] && !sub.metadata?.[US_ONLY_EVENT]) return;
  // An empty string unsets a Stripe metadata key.
  await getStripe().subscriptions.update(sub.id, { metadata: { [US_ONLY_END]: '', [US_ONLY_EVENT]: '' } });
}

// Already ending, but by our own earlier attempt at this same event (its
// transaction failed after Stripe was updated).
function isOurRetry(sub: Stripe.Subscription, eventId: string): boolean {
  return sub.cancel_at_period_end && sub.metadata?.[US_ONLY_EVENT] === eventId;
}

function renewalPlanOf(sub: Stripe.Subscription, account: RenewalAccount): CheckoutPlan {
  const interval = sub.items.data[0]?.price.recurring?.interval;
  if (interval === 'month') return 'monthly';
  if (interval === 'year') return 'annual';
  if (account.subscription_interval === 'monthly' || account.subscription_interval === 'annual') {
    return account.subscription_interval;
  }
  logger.warn('Could not tell the plan of a stopped renewal; counted as monthly', { subscriptionId: sub.id });
  return 'monthly';
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  return idOf(invoice.parent?.subscription_details?.subscription);
}

// Steps 1 and 2: set the subscription to end at the period's end, marked as
// ours, then record the check, email the customer and alert the owner.
async function planRenewalEnding(
  sub: Stripe.Subscription,
  account: RenewalAccount,
  refusal: RenewalRefusal,
  kind: 'address_change' | 'renewal',
  eventId: string,
): Promise<Apply> {
  if (isEnding(sub)) {
    // Already ending: only our own earlier attempt at this same event goes on.
    if (!isOurRetry(sub, eventId)) return noop;
  } else {
    await getStripe().subscriptions.update(sub.id, {
      cancel_at_period_end: true,
      metadata: { [US_ONLY_END]: 'true', [US_ONLY_EVENT]: eventId },
    });
  }

  const plan = renewalPlanOf(sub, account);
  const periodEnd = sub.items.data[0]?.current_period_end ?? sub.cancel_at;
  if (!periodEnd) throw new Error(`Subscription ${sub.id} has no period end`);
  let reason: 'address' | 'card' | 'card_unknown' = refusal.source;
  if (refusal.source === 'card' && refusal.country === null) reason = 'card_unknown';
  const email = buildRenewalEndingEmail(periodEnd, account.time_zone, reason);

  return async (client, alerts, mails) => {
    await recordCountryCheck({ country: refusal.country, plan, kind }, client);
    mails.push({ to: account.email, kind: 'renewal_country_ending', ...email });
    alerts.push({
      kind: 'renewal_country_ending',
      subject: 'Renewal stopped: outside the US',
      lines: [sentence([PLAN_LABELS[plan], refusal.country ?? 'country unknown']), ENDING_LINE],
      link: USERS_LINK,
    });
  };
}

// Step 1b: the address is back in the US. Renewal is turned back on only when
// we turned it off (the mark) and the renewal card is known to be US too. A
// subscription the customer chose to cancel has no mark and is left alone, and
// so is one whose account is being deleted.
async function clearRenewalEnding(
  sub: Stripe.Subscription,
  customer: Stripe.Customer,
  account: RenewalAccount,
): Promise<void> {
  if (!isEnding(sub)) return clearStaleMark(sub);
  if (!isOurEnding(sub)) return;
  if (sub.metadata?.[PAUSE_MARKER] === '1' || account.deletion_scheduled_at !== null) return;
  if (!checkoutAllowed(await renewalCardCountry(sub, customer))) return;
  // An empty string unsets a Stripe metadata key.
  await getStripe().subscriptions.update(sub.id, {
    cancel_at_period_end: false,
    metadata: { [US_ONLY_END]: '', [US_ONLY_EVENT]: '' },
  });
}

// The undo shared by customer.updated and customer.subscription.updated: only
// an allowed address gets it (a refused one is Step 1's to end, not to undo).
async function undoEndingIfAddressAllowed(
  sub: Stripe.Subscription,
  customer: Stripe.Customer,
  account: RenewalAccount,
): Promise<boolean> {
  if (!checkoutAllowed(customer.address?.country ?? null)) return false;
  await clearRenewalEnding(sub, customer, account);
  return true;
}

// Step 1. Only the account's stored subscription is checked.
async function planAddressChange(customerId: string, eventId: string): Promise<Apply> {
  const account = await renewalAccountOf(customerId);
  if (!account?.stripe_subscription_id) return noop;
  const customer = await liveCustomer(customerId);
  if (!customer) return noop;
  const sub = await retrieveSubscription(account.stripe_subscription_id);
  if (!sub || !LIVE_STATUSES.has(sub.status)) return noop;

  if (await undoEndingIfAddressAllowed(sub, customer, account)) return noop;
  return planRenewalEnding(
    sub,
    account,
    { country: customer.address?.country ?? null, source: 'address' },
    'address_change',
    eventId,
  );
}

// A card-only ending (Step 2) can outlive the card swap that fixes it: the
// customer's new default arrives as customer.updated, possibly before Stripe
// drops the subscription's own old card. So a subscription update that still
// carries our mark runs the undo too. Updates without our mark cost nothing.
// No loop: Step 2 leaves a GB card ending (the undo checks the card), and the
// undo leaves the mark cleared, so the follow-up update carries no mark.
async function undoEndingOnSubscriptionUpdate(eventSub: Stripe.Subscription): Promise<void> {
  if (!eventSub.metadata?.[US_ONLY_END] && !eventSub.metadata?.[US_ONLY_EVENT]) return;
  const sub = await retrieveSubscription(eventSub.id);
  if (!sub || !LIVE_STATUSES.has(sub.status)) return;
  const customerId = idOf(sub.customer);
  if (!customerId) return;
  const account = await renewalAccountOf(customerId);
  if (!account || account.stripe_subscription_id !== sub.id) return;
  const customer = await liveCustomer(customerId);
  if (!customer) return;
  await undoEndingIfAddressAllowed(sub, customer, account);
}

// Step 2: a few days before the renewal is charged.
async function planUpcomingRenewal(invoice: Stripe.Invoice, eventId: string): Promise<Apply> {
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return noop;
  const sub = await retrieveSubscription(subId);
  if (!sub || !LIVE_STATUSES.has(sub.status)) return noop;
  // Already ending and not our own retry: nothing to check.
  if (isEnding(sub) && !isOurRetry(sub, eventId)) return noop;
  const customerId = idOf(sub.customer);
  if (!customerId) return noop;
  const account = await renewalAccountOf(customerId);
  if (!account) return noop;
  const customer = await liveCustomer(customerId);
  if (!customer) return noop;

  const refusal = await renewalRefusalOf(customer, sub, invoice.amount_due > 0);
  if (!refusal) {
    await clearStaleMark(sub);
    return noop;
  }
  return planRenewalEnding(sub, account, refusal, 'renewal', eventId);
}

type RenewalInvoiceOutcome = 'deleted' | 'voided' | 'nothing_due' | 'paid' | 'uncollectible' | 'unknown';

// Voids an open invoice. One that turns out to be void already (a concurrent
// or earlier attempt) counts as done.
async function voidRenewalInvoice(invoiceId: string): Promise<RenewalInvoiceOutcome> {
  const stripe = getStripe();
  try {
    await stripe.invoices.voidInvoice(invoiceId);
    return 'voided';
  } catch (err) {
    if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) throw err;
    const again = await stripe.invoices.retrieve(invoiceId);
    if (again.status === 'void') return 'voided';
    throw err;
  }
}

// What an invoice that can no longer be voided ended up as.
function settledOutcome(invoice: Stripe.Invoice): RenewalInvoiceOutcome {
  if (invoice.status === 'void') return 'voided';
  // Nothing due only when the invoice was for nothing; a total paid from the
  // customer's credit balance was still paid for.
  if (invoice.status === 'paid') return invoice.amount_paid > 0 || invoice.total > 0 ? 'paid' : 'nothing_due';
  if (invoice.status === 'uncollectible') return 'uncollectible';
  return 'unknown';
}

// The renewal invoice, once its subscription is cancelled, so nothing is
// charged. A subscription's invoice can't be deleted, only voided, and only
// once finalized: a draft is finalized (without auto-advance, so Stripe
// doesn't try to collect it) and then voided. A zero invoice finalizes
// straight to paid with nothing charged. An open one is voided. One Stripe no
// longer has, or already void (an earlier attempt), counts as done. A paid one
// is left for the owner to refund.
async function removeRenewalInvoice(invoiceId: string): Promise<RenewalInvoiceOutcome> {
  const stripe = getStripe();
  try {
    let invoice = await stripe.invoices.retrieve(invoiceId);
    if (invoice.status === 'draft') {
      invoice = await stripe.invoices.finalizeInvoice(invoiceId, { auto_advance: false });
    }
    if (invoice.status === 'open') return await voidRenewalInvoice(invoiceId);
    return settledOutcome(invoice);
  } catch (err) {
    if (stripeErrorCode(err) === 'resource_missing') return 'deleted';
    throw err;
  }
}

const RENEWAL_CANCELLED = 'Cancelled at renewal: paid plans are US-only at launch.';

function renewalOutcomeLine(outcome: RenewalInvoiceOutcome): string {
  switch (outcome) {
    case 'deleted':
      return `${RENEWAL_CANCELLED} The renewal invoice was deleted before it was charged.`;
    case 'voided':
      return `${RENEWAL_CANCELLED} The renewal invoice was voided before it was charged.`;
    case 'nothing_due':
      return `${RENEWAL_CANCELLED} The renewal invoice was for nothing, so nothing was charged.`;
    case 'paid':
      return `${RENEWAL_CANCELLED} The renewal invoice was already paid, by card or account credit. Refund it, or credit it back, in the Stripe dashboard.`;
    case 'uncollectible':
      return `${RENEWAL_CANCELLED} The renewal invoice is uncollectible. Check it in the Stripe dashboard.`;
    case 'unknown':
      return `${RENEWAL_CANCELLED} The renewal invoice's status is unclear. Check it in the Stripe dashboard.`;
  }
}

// Step 3, the backstop: a renewal invoice was just created for a subscription
// that should not renew. The subscription is cancelled now, without
// proration, and the invoice removed before Stripe charges it (about an hour
// after creation). Then the account goes to free.
async function planRenewalCancel(invoice: Stripe.Invoice, eventId: string): Promise<Apply> {
  const subId = invoiceSubscriptionId(invoice);
  const customerId = idOf(invoice.customer);
  if (!subId || !customerId || !invoice.id) return noop;
  const sub = await retrieveSubscription(subId);
  if (!sub) return noop;
  // A cancelled subscription goes on only when this event cancelled it (a
  // retry after the transaction failed). The comment also carries the refused
  // country, so the retry records the same row without checking again.
  const prefix = `${US_ONLY_CANCEL_PREFIX}${eventId}:`;
  const comment = sub.cancellation_details?.comment;
  const ourRetry = sub.status === 'canceled' && typeof comment === 'string' && comment.startsWith(prefix);
  if (!LIVE_STATUSES.has(sub.status) && !ourRetry) return noop;
  const account = await renewalAccountOf(customerId);
  if (!account) return noop;

  let refusal: { country: string | null };
  if (ourRetry) {
    refusal = { country: comment.slice(prefix.length) || null };
  } else {
    const customer = await liveCustomer(customerId);
    if (!customer) return noop;
    const found = await renewalRefusalOf(customer, sub, invoice.amount_due > 0);
    if (!found) return noop;
    refusal = found;
    try {
      await getStripe().subscriptions.cancel(subId, {
        prorate: false,
        invoice_now: false,
        cancellation_details: { comment: `${prefix}${found.country ?? ''}` },
      });
    } catch (err) {
      // Already gone counts as done.
      if (stripeErrorCode(err) !== 'resource_missing') throw err;
    }
  }
  const outcome = await removeRenewalInvoice(invoice.id);
  const plan = renewalPlanOf(sub, account);
  // "Nothing was charged" is only true when the invoice was removed; otherwise
  // the owner sorts it out and tells the customer.
  const nothingCharged = outcome === 'deleted' || outcome === 'voided' || outcome === 'nothing_due';
  const email = nothingCharged ? buildRenewalCancelledEmail() : null;
  if (!email) logger.warn('Renewal invoice not removed after a US-only cancel', { eventId, outcome });

  return async (client, alerts, mails) => {
    await recordCountryCheck({ country: refusal.country, plan, kind: 'renewal' }, client);
    // Returns the values from before the update, for counting.
    const { rows: before } = await client.query<{
      subscription_tier: string;
      subscription_cancelled_at: Date | null;
    }>(
      `WITH prev AS (
         SELECT id, subscription_tier, subscription_cancelled_at FROM accounts
          WHERE stripe_subscription_id = $1 AND subscription_interval IS DISTINCT FROM 'lifetime'
            FOR UPDATE
       )
       UPDATE accounts a
          SET subscription_tier = 'free', stripe_subscription_id = NULL, subscription_period_end = NULL,
              subscription_cancelled_at = NULL, updated_at = NOW()
         FROM prev WHERE a.id = prev.id
       RETURNING prev.subscription_tier, prev.subscription_cancelled_at`,
      [subId],
    );
    // As in planSubscription: a cancel at period end was counted when it was
    // set; this counts an immediate one.
    if (before.some((r) => r.subscription_tier !== 'free' && r.subscription_cancelled_at === null)) {
      await recordOwnerEvent('subscription_cancelled', client);
    }
    if (email) mails.push({ to: account.email, kind: 'renewal_country_cancelled', ...email });
    alerts.push({
      kind: 'renewal_country_cancelled',
      subject: 'Renewal cancelled: outside the US',
      lines: [sentence([PLAN_LABELS[plan], refusal.country ?? 'country unknown']), renewalOutcomeLine(outcome)],
      link: USERS_LINK,
    });
  };
}

// Refunds and disputes only affect lifetime access; subscriptions follow
// Stripe's own lifecycle. The payment intent is kept so a won dispute can
// still find the account. Returns whether a lifetime account was revoked.
async function revokeLifetime(client: PoolClient, paymentIntent: string): Promise<boolean> {
  const result = await client.query(
    `UPDATE accounts SET subscription_tier = 'free', subscription_interval = NULL, updated_at = NOW()
      WHERE stripe_lifetime_payment_intent = $1 AND subscription_interval = 'lifetime'`,
    [paymentIntent],
  );
  if (result.rowCount) logger.warn('Lifetime access revoked after a refund or dispute', { paymentIntent });
  return Boolean(result.rowCount);
}

// Only a refund that revoked lifetime access is counted.
function planRefund(charge: Stripe.Charge): Apply {
  const paymentIntent = idOf(charge.payment_intent);
  if (!paymentIntent) return noop;
  const amount = amountOf(charge.amount_refunded, charge.currency);
  return async (client, alerts) => {
    if (!(await revokeLifetime(client, paymentIntent))) return;
    await recordOwnerEvent('refund', client);
    alerts.push({
      kind: 'refund',
      subject: 'A lifetime payment was refunded',
      lines: [`${amount ?? 'A payment was'} refunded. ${REVOKED}`],
      link: USERS_LINK,
    });
  };
}

// Every dispute is counted, lifetime or not, since each one needs an answer in Stripe.
function planDispute(dispute: Stripe.Dispute): Apply {
  const paymentIntent = idOf(dispute.payment_intent);
  const amount = amountOf(dispute.amount, dispute.currency);
  return async (client, alerts) => {
    const revoked = paymentIntent ? await revokeLifetime(client, paymentIntent) : false;
    await recordOwnerEvent('dispute', client);
    const disputed = `${amount ?? 'A payment was'} disputed.`;
    alerts.push({
      kind: 'dispute',
      subject: 'A payment was disputed',
      lines: [
        revoked ? `${disputed} ${REVOKED}` : disputed,
        'Stripe sets a deadline to respond. Answer it in the Stripe dashboard.',
      ],
      link: USERS_LINK,
    });
  };
}

function restoreLifetime(paymentIntent: string | null): Apply {
  if (!paymentIntent) return noop;
  return async (client) => {
    await client.query(
      `UPDATE accounts SET subscription_tier = 'supporter', subscription_interval = 'lifetime', updated_at = NOW()
        WHERE stripe_lifetime_payment_intent = $1 AND subscription_tier = 'free'`,
      [paymentIntent],
    );
  };
}

// Returns null for event types this handler doesn't act on; those aren't recorded.
async function planEvent(event: Stripe.Event): Promise<Apply | null> {
  switch (event.type) {
    case 'customer.subscription.created':
      return planSubscription(event.data.object.id, false);
    case 'customer.subscription.updated':
      await undoEndingOnSubscriptionUpdate(event.data.object);
      return planSubscription(event.data.object.id, false);
    case 'customer.subscription.deleted':
      return planSubscription(event.data.object.id, true);
    case 'checkout.session.completed': {
      const session = event.data.object;
      // Delayed methods (bank debits) complete unpaid; the async events decide.
      if (session.mode === 'subscription') {
        // 'no_payment_required' (full discounts, trials) counts too.
        if (session.payment_status === 'unpaid') return noop;
        return (await planCountryRefusal(session, event.id)) ?? planSubscriptionStart(session);
      }
      if (session.mode !== 'payment') return noop;
      // A no-payment lifetime checkout (a 100%-off code) is still refused on
      // its billing address. An allowed one isn't granted yet: only 'paid' is.
      if (session.payment_status === 'no_payment_required') return (await planCountryRefusal(session, event.id)) ?? noop;
      if (session.payment_status !== 'paid') return noop;
      // A refused lifetime purchase must not reach planLifetimeGrant, which
      // cancels the account's current subscription.
      return (await planCountryRefusal(session, event.id)) ?? planLifetimeGrant(session);
    }
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object;
      if (session.mode !== 'payment' && session.mode !== 'subscription') return noop;
      const refusal = await planCountryRefusal(session, event.id);
      if (refusal) return refusal;
      return session.mode === 'payment' ? planLifetimeGrant(session) : planSubscriptionStart(session);
    }
    case 'checkout.session.async_payment_failed':
      logger.warn('Stripe delayed payment failed', { eventId: event.id });
      return noop;
    case 'charge.refunded': {
      const charge = event.data.object;
      // `refunded` is true only once the full amount is refunded.
      return charge.refunded ? planRefund(charge) : noop;
    }
    case 'customer.updated':
      return planAddressChange(event.data.object.id, event.id);
    case 'invoice.upcoming':
      return planUpcomingRenewal(event.data.object, event.id);
    case 'invoice.created': {
      const invoice = event.data.object;
      // Only renewals are checked; other invoices aren't recorded.
      return invoice.billing_reason === 'subscription_cycle' ? planRenewalCancel(invoice, event.id) : null;
    }
    case 'charge.dispute.created':
      return planDispute(event.data.object);
    case 'charge.dispute.closed': {
      const dispute = event.data.object;
      // A won dispute, or an inquiry (early warning) that closed without a
      // chargeback; inquiries fire `charge.dispute.created` too.
      const cleared = dispute.status === 'won' || dispute.status === 'warning_closed';
      return cleared ? restoreLifetime(idOf(dispute.payment_intent)) : noop;
    }
    default:
      return null;
  }
}

export async function handleStripeWebhook(req: Request, res: Response) {
  const signature = req.headers['stripe-signature'] as string;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET as string;

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(req.body as Buffer, signature, webhookSecret);
  } catch (err) {
    // The SDK's message stays in our log; the caller only learns it failed.
    logger.warn('Stripe webhook signature check failed', {
      errMsg: err instanceof Error ? err.message : String(err),
    });
    return res.status(400).json({ error: 'Invalid signature' });
  }

  try {
    const seen = await db.query('SELECT 1 FROM stripe_events WHERE event_id = $1', [event.id]);
    if (seen.rowCount) return res.json({ received: true });

    const apply = await planEvent(event);
    if (!apply) return res.json({ received: true });

    const alerts: OwnerAlert[] = [];
    const mails: CustomerMail[] = [];
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // A concurrent delivery of the same event blocks here until the first
      // commits, then inserts nothing.
      const inserted = await client.query(
        'INSERT INTO stripe_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING',
        [event.id],
      );
      if (inserted.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.json({ received: true });
      }
      await apply(client, alerts, mails);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    for (const alert of alerts) void sendOwnerAlert(alert);
    for (const mail of mails) void sendCustomerMail(mail);
    res.json({ received: true });
  } catch (err) {
    logger.error('POST /webhooks/stripe failed', err, { eventType: event.type });
    res.status(500).json({ error: 'Internal server error' });
  }
}
