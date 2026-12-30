import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { Pool } from 'pg';
import app from '../index';
import { getStripe } from '../lib/stripe';
import { getServerConfig, setServerConfigForTests } from '../lib/serverConfig';

const appStripe = getStripe();

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL must be set to run tests');

const pool = new Pool({ connectionString: url });

async function resetDb() {
  await pool.query(
    'TRUNCATE accounts, guest_sessions, password_reset_tokens, checkout_country_checks RESTART IDENTITY CASCADE',
  );
}

async function createUser(
  email: string,
  { stripeCustomerId }: { stripeCustomerId?: string } = {},
): Promise<number> {
  const hash = await bcrypt.hash('Password123!', 4);
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO accounts
       (email, password_hash, zone, zone_location_label, email_verified, stripe_customer_id)
     VALUES ($1, $2, '7b', 'Test City', true, $3)
     RETURNING id`,
    [email, hash, stripeCustomerId ?? null],
  );
  return rows[0].id;
}

async function loginAgent(email: string, password = 'Password123!') {
  const agent = request.agent(app);
  await agent.post('/api/auth/guest');
  await agent.post('/api/auth/login').send({ email, password });
  return agent;
}

// Tests below swap the config; put the suite's config back after each.
const originalConfig = getServerConfig();
afterEach(() => setServerConfigForTests(originalConfig));

beforeAll(resetDb);
afterAll(() => pool.end());

// ── GET /api/subscription ──────────────────────────────────────────────────────

describe('GET /api/subscription', () => {
  it('returns free tier defaults for a new account', async () => {
    await createUser('sub-get@example.com');
    const agent = await loginAgent('sub-get@example.com');

    const res = await agent.get('/api/subscription');
    expect(res.status).toBe(200);
    expect(res.body.tier).toBe('free');
    expect(res.body.isSupporter).toBe(false);
    expect(res.body.interval).toBeNull();
    expect(res.body.periodEnd).toBeNull();
    expect(res.body.cancelledAt).toBeNull();
    expect(res.body.hasCustomer).toBe(false);
    expect(res.body.emailVerified).toBe(true);
  });

  it('reports an unverified email address', async () => {
    const id = await createUser('sub-get-unverified@example.com');
    await pool.query('UPDATE accounts SET email_verified = false WHERE id = $1', [id]);
    const agent = await loginAgent('sub-get-unverified@example.com');

    const res = await agent.get('/api/subscription');
    expect(res.status).toBe(200);
    expect(res.body.emailVerified).toBe(false);
  });

  describe('lastCheckout', () => {
    async function stamp(id: number, kind: string, ageSql: string) {
      await pool.query(
        `UPDATE accounts SET checkout_refused_at = NOW() - ${ageSql}::interval, checkout_refused_kind = $2 WHERE id = $1`,
        [id, kind],
      );
    }
    async function stampCols(id: number) {
      const { rows } = await pool.query(
        'SELECT checkout_refused_at, checkout_refused_kind FROM accounts WHERE id = $1',
        [id],
      );
      return rows[0];
    }

    it('lastCheckout is null when nothing was refused', async () => {
      await createUser('sub-lc-none@example.com');
      const agent = await loginAgent('sub-lc-none@example.com');
      const res = await agent.get('/api/subscription');
      expect(res.body.lastCheckout).toBeNull();
    });

    it('returns refused_country once, then null', async () => {
      const id = await createUser('sub-lc-once@example.com');
      const agent = await loginAgent('sub-lc-once@example.com');
      await stamp(id, 'refused_country', "'0 seconds'");
      const first = await agent.get('/api/subscription');
      expect(first.body.lastCheckout).toBe('refused_country');
      const second = await agent.get('/api/subscription');
      expect(second.body.lastCheckout).toBeNull();
      expect(await stampCols(id)).toEqual({ checkout_refused_at: null, checkout_refused_kind: null });
    });

    it('returns refused_country_unpaid once', async () => {
      const id = await createUser('sub-lc-unpaid@example.com');
      const agent = await loginAgent('sub-lc-unpaid@example.com');
      await stamp(id, 'refused_country_unpaid', "'0 seconds'");
      const first = await agent.get('/api/subscription');
      expect(first.body.lastCheckout).toBe('refused_country_unpaid');
      const second = await agent.get('/api/subscription');
      expect(second.body.lastCheckout).toBeNull();
    });

    it('ignores and clears a stamp older than 24 hours', async () => {
      const id = await createUser('sub-lc-old@example.com');
      const agent = await loginAgent('sub-lc-old@example.com');
      await stamp(id, 'refused_country', "'25 hours'");
      const res = await agent.get('/api/subscription');
      expect(res.body.lastCheckout).toBeNull();
      expect(await stampCols(id)).toEqual({ checkout_refused_at: null, checkout_refused_kind: null });
    });

    it('rejects a stamp time without a kind', async () => {
      const id = await createUser('sub-lc-pair@example.com');
      await expect(
        pool.query('UPDATE accounts SET checkout_refused_at = NOW() WHERE id = $1', [id]),
      ).rejects.toThrow(/accounts_checkout_refused_pair/);
    });
  });

  it('returns 401 with no session', async () => {
    const res = await request(app).get('/api/subscription');
    expect(res.status).toBe(401);
  });
});

describe('POST /api/subscription/checkout — scheduled deletion', () => {
  it('returns 409 before touching Stripe when deletion is scheduled', async () => {
    const id = await createUser('sub-checkout-deleting@example.com');
    await pool.query('UPDATE accounts SET deletion_scheduled_at = NOW() WHERE id = $1', [id]);
    const agent = await loginAgent('sub-checkout-deleting@example.com');

    const res = await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(res.status).toBe(409);
    const { rows } = await pool.query('SELECT stripe_customer_id FROM accounts WHERE id = $1', [id]);
    expect(rows[0].stripe_customer_id).toBeNull();
  });
});

describe('POST /api/subscription/checkout — guards', () => {
  const customersCreate = vi.spyOn(appStripe.customers, 'create');
  const sessionsCreate = vi.spyOn(appStripe.checkout.sessions, 'create');
  const listSubs = vi.spyOn(appStripe.subscriptions, 'list');

  beforeEach(() => {
    customersCreate.mockReset();
    sessionsCreate.mockReset();
    listSubs.mockReset();
    customersCreate.mockResolvedValue({ id: 'cus_created' } as never);
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.test/session' } as never);
    listSubs.mockResolvedValue({ data: [] } as never);
  });

  async function supporter(email: string, interval: 'monthly' | 'annual' | 'lifetime') {
    const id = await createUser(email, { stripeCustomerId: `cus_${email.split('@')[0]}` });
    await pool.query(
      `UPDATE accounts SET subscription_tier = 'supporter', subscription_interval = $1 WHERE id = $2`,
      [interval, id],
    );
    return loginAgent(email);
  }

  it('returns 409 already_supporter for a lifetime supporter', async () => {
    const agent = await supporter('co-lifetime@example.com', 'lifetime');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'lifetime', billingCountry: 'US' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "You're already a supporter.", code: 'already_supporter' });
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('returns 409 when a monthly supporter asks for annual', async () => {
    const agent = await supporter('co-monthly@example.com', 'monthly');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'annual', billingCountry: 'US' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_supporter');
  });

  it('lets a monthly supporter upgrade to lifetime', async () => {
    const agent = await supporter('co-upgrade@example.com', 'monthly');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'lifetime', billingCountry: 'US' });
    expect(res.status).toBe(200);
    expect(sessionsCreate.mock.calls[0][0]).toMatchObject({ mode: 'payment', customer: 'cus_co-upgrade' });
  });

  it('creates the customer with an idempotency key and stores it', async () => {
    const id = await createUser('co-new@example.com');
    const agent = await loginAgent('co-new@example.com');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(res.status).toBe(200);
    expect(customersCreate.mock.calls[0][1]).toEqual({
      idempotencyKey: expect.stringMatching(new RegExp(`^customer-create-[0-9a-f]{12}-${id}$`)),
    });
    const { rows } = await pool.query('SELECT stripe_customer_id FROM accounts WHERE id = $1', [id]);
    expect(rows[0].stripe_customer_id).toBe('cus_created');
  });

  it('reuses an existing customer', async () => {
    await createUser('co-existing@example.com', { stripeCustomerId: 'cus_existing' });
    const agent = await loginAgent('co-existing@example.com');
    await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(customersCreate).not.toHaveBeenCalled();
    expect(sessionsCreate.mock.calls[0][0]).toMatchObject({ customer: 'cus_existing' });
  });

  it('returns 409 when a free account already has a live subscription at Stripe', async () => {
    await createUser('co-live@example.com', { stripeCustomerId: 'cus_live' });
    const agent = await loginAgent('co-live@example.com');
    listSubs.mockResolvedValueOnce({ data: [{ id: 'sub_live', status: 'active' }] } as never);
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "You're already a supporter.", code: 'already_supporter' });
    expect(listSubs).toHaveBeenCalledWith({ customer: 'cus_live', status: 'all', limit: 10 });
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it.each(['monthly', 'annual', 'lifetime'] as const)(
    'returns 403 email_unverified for an unverified account (%s) before touching Stripe',
    async (interval) => {
      const email = `co-unverified-${interval}@example.com`;
      const id = await createUser(email);
      await pool.query('UPDATE accounts SET email_verified = false WHERE id = $1', [id]);
      const agent = await loginAgent(email);

      const res = await agent.post('/api/subscription/checkout').send({ interval, billingCountry: 'US' });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: 'Verify your email address before buying Supporter.',
        code: 'email_unverified',
      });
      expect(customersCreate).not.toHaveBeenCalled();
      expect(sessionsCreate).not.toHaveBeenCalled();
      const { rows } = await pool.query('SELECT stripe_customer_id FROM accounts WHERE id = $1', [id]);
      expect(rows[0].stripe_customer_id).toBeNull();
    },
  );

  it('lets a verified account start checkout', async () => {
    await createUser('co-verified@example.com', { stripeCustomerId: 'cus_verified' });
    const agent = await loginAgent('co-verified@example.com');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'annual', billingCountry: 'US' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: 'https://checkout.test/session' });
    expect(sessionsCreate).toHaveBeenCalledTimes(1);
  });

  it('turns on automatic tax and collects the billing address', async () => {
    await createUser('co-tax@example.com', { stripeCustomerId: 'cus_tax' });
    const agent = await loginAgent('co-tax@example.com');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(res.status).toBe(200);
    expect(sessionsCreate.mock.calls[0][0]).toMatchObject({
      automatic_tax: { enabled: true },
      billing_address_collection: 'required',
      customer_update: { address: 'auto', name: 'auto' },
    });
  });

  it('uses the stored customer when a concurrent request saved one first', async () => {
    const id = await createUser('co-race@example.com');
    const agent = await loginAgent('co-race@example.com');
    customersCreate.mockImplementationOnce((async () => {
      await pool.query("UPDATE accounts SET stripe_customer_id = 'cus_winner' WHERE id = $1", [id]);
      return { id: 'cus_loser' };
    }) as never);
    await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(sessionsCreate.mock.calls[0][0]).toMatchObject({ customer: 'cus_winner' });
    const { rows } = await pool.query('SELECT stripe_customer_id FROM accounts WHERE id = $1', [id]);
    expect(rows[0].stripe_customer_id).toBe('cus_winner');
  });

  it('returns 400 country_required when billingCountry is missing or not a 2-letter code', async () => {
    await createUser('co-nocountry@example.com');
    const agent = await loginAgent('co-nocountry@example.com');
    const expected = { error: 'Choose the country of your billing address.', code: 'country_required' };
    const missing = await agent.post('/api/subscription/checkout').send({ interval: 'monthly' });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual(expected);
    const three = await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'USA' });
    expect(three.status).toBe(400);
    expect(three.body).toEqual(expected);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('returns 403 country_not_supported for GB, records the check, and never calls Stripe', async () => {
    await pool.query('TRUNCATE checkout_country_checks');
    await createUser('co-gb@example.com');
    const agent = await loginAgent('co-gb@example.com');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'annual', billingCountry: 'GB' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: 'Paid plans are available in the US only for now.',
      code: 'country_not_supported',
    });
    const { rows } = await pool.query(
      'SELECT country, plan, check_kind, occurred_on FROM checkout_country_checks',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ country: 'GB', plan: 'annual', check_kind: 'before_checkout' });
    expect(rows[0].occurred_on).toBeTruthy();
    expect(customersCreate).not.toHaveBeenCalled();
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('allows a US territory (PR) through to session creation', async () => {
    await createUser('co-pr@example.com', { stripeCustomerId: 'cus_pr' });
    const agent = await loginAgent('co-pr@example.com');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'pr' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: 'https://checkout.test/session' });
  });

  it('creates the session with card payment methods and the plan in metadata', async () => {
    await createUser('co-card@example.com', { stripeCustomerId: 'cus_card' });
    const agent = await loginAgent('co-card@example.com');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'annual', billingCountry: 'US' });
    expect(res.status).toBe(200);
    expect(sessionsCreate.mock.calls[0][0]).toMatchObject({
      payment_method_types: ['card'],
      metadata: { plan: 'annual' },
    });
  });

  describe('rate limit', () => {
    beforeEach(() => {
      process.env.ENFORCE_RATE_LIMITS = 'true';
    });
    afterEach(() => {
      delete process.env.ENFORCE_RATE_LIMITS;
    });

    it('allows 10 attempts an hour per account, then 429', async () => {
      await createUser('co-limit@example.com');
      const agent = await loginAgent('co-limit@example.com');
      for (let i = 0; i < 10; i++) {
        expect((await agent.post('/api/subscription/checkout').send({ interval: 'bogus' })).status).toBe(400);
      }
      expect((await agent.post('/api/subscription/checkout').send({ interval: 'bogus' })).status).toBe(429);
    });
  });
});

describe('GET /api/subscription — checkoutOpen', () => {
  it('reports checkoutOpen both ways, and false when billing is off', async () => {
    await createUser('sub-open@example.com');
    const agent = await loginAgent('sub-open@example.com');

    setServerConfigForTests({ ...originalConfig, billing: 'stripe', checkout: 'open' });
    expect((await agent.get('/api/subscription')).body.checkoutOpen).toBe(true);

    setServerConfigForTests({ ...originalConfig, billing: 'stripe', checkout: 'closed' });
    expect((await agent.get('/api/subscription')).body.checkoutOpen).toBe(false);

    setServerConfigForTests({ ...originalConfig, billing: 'off', checkout: 'open' });
    expect((await agent.get('/api/subscription')).body.checkoutOpen).toBe(false);
  });
});

describe('POST /api/subscription/checkout — closed', () => {
  const customersCreate = vi.spyOn(appStripe.customers, 'create');
  const sessionsCreate = vi.spyOn(appStripe.checkout.sessions, 'create');
  const listSubs = vi.spyOn(appStripe.subscriptions, 'list');
  const portalCreate = vi.spyOn(appStripe.billingPortal.sessions, 'create');
  const CLOSED = { error: "Supporter plans aren't on sale yet.", code: 'checkout_closed' };

  beforeEach(() => {
    for (const m of [customersCreate, sessionsCreate, listSubs, portalCreate]) m.mockReset();
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.test/session' } as never);
    portalCreate.mockResolvedValue({ url: 'https://portal.test/session' } as never);
    setServerConfigForTests({ ...originalConfig, checkout: 'closed' });
  });

  it.each(['monthly', 'annual', 'lifetime'])('refuses %s with 403 and does no work', async (interval) => {
    await pool.query('TRUNCATE checkout_country_checks');
    const email = `co-closed-${interval}@example.com`;
    const id = await createUser(email);
    const agent = await loginAgent(email);
    // GB would be recorded as a country check if the request got past the switch.
    for (const billingCountry of ['US', 'GB']) {
      const res = await agent.post('/api/subscription/checkout').send({ interval, billingCountry });
      expect(res.status).toBe(403);
      expect(res.body).toEqual(CLOSED);
    }
    expect(customersCreate).not.toHaveBeenCalled();
    expect(sessionsCreate).not.toHaveBeenCalled();
    const { rows: checks } = await pool.query('SELECT 1 FROM checkout_country_checks');
    expect(checks).toHaveLength(0);
    const { rows } = await pool.query('SELECT stripe_customer_id FROM accounts WHERE id = $1', [id]);
    expect(rows[0].stripe_customer_id).toBeNull();
  });

  it('refuses a monthly supporter asking for lifetime too', async () => {
    const id = await createUser('co-closed-upgrade@example.com', { stripeCustomerId: 'cus_closed_upgrade' });
    await pool.query(
      `UPDATE accounts SET subscription_tier = 'supporter', subscription_interval = 'monthly' WHERE id = $1`,
      [id],
    );
    const agent = await loginAgent('co-closed-upgrade@example.com');
    const res = await agent.post('/api/subscription/checkout').send({ interval: 'lifetime', billingCountry: 'US' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual(CLOSED);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it('still opens the billing portal for an account with a customer', async () => {
    await createUser('co-closed-portal@example.com', { stripeCustomerId: 'cus_closed_portal' });
    const agent = await loginAgent('co-closed-portal@example.com');
    const res = await agent.post('/api/subscription/portal').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: 'https://portal.test/session' });
    expect(portalCreate.mock.calls[0][0]).toMatchObject({ customer: 'cus_closed_portal' });
  });

  describe('rate limit', () => {
    beforeEach(() => {
      process.env.ENFORCE_RATE_LIMITS = 'true';
    });
    afterEach(() => {
      delete process.env.ENFORCE_RATE_LIMITS;
    });

    it('answers 11 refused requests with 403, never 429', async () => {
      await createUser('co-closed-limit@example.com');
      const agent = await loginAgent('co-closed-limit@example.com');
      for (let i = 0; i < 11; i++) {
        const res = await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
        expect(res.status).toBe(403);
      }
    });
  });
});

describe('POST /api/subscription/checkout — promo codes', () => {
  const sessionsCreate = vi.spyOn(appStripe.checkout.sessions, 'create');
  const listSubs = vi.spyOn(appStripe.subscriptions, 'list');

  beforeEach(() => {
    sessionsCreate.mockReset();
    listSubs.mockReset();
    listSubs.mockResolvedValue({ data: [] } as never);
    sessionsCreate.mockResolvedValue({ url: 'https://checkout.test/session' } as never);
  });

  it('sets allow_promotion_codes false by default and true when promoCodes is true', async () => {
    await createUser('co-promo@example.com', { stripeCustomerId: 'cus_promo' });
    const agent = await loginAgent('co-promo@example.com');

    await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(sessionsCreate.mock.calls[0][0]).toMatchObject({ allow_promotion_codes: false });

    setServerConfigForTests({ ...originalConfig, promoCodes: true });
    await agent.post('/api/subscription/checkout').send({ interval: 'monthly', billingCountry: 'US' });
    expect(sessionsCreate.mock.calls[1][0]).toMatchObject({ allow_promotion_codes: true });
  });
});
