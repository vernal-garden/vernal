import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { Pool } from 'pg';
import app from '../index';
import { hashToken } from '../lib/tokens';
import * as mailer from '../lib/mailer';
import * as exportWorker from '../lib/exportWorker';
import * as billing from '../lib/billing';
import * as r2 from '../lib/storage/s3';
import { getServerConfig, setServerConfigForTests } from '../lib/serverConfig';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('../lib/mailer', () => ({ sendMail: vi.fn().mockResolvedValue(undefined) }));
const sendMailMock = vi.mocked(mailer.sendMail);

vi.mock('../lib/exportWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/exportWorker')>()),
  processExportJob: vi.fn().mockResolvedValue(undefined),
}));
const processExportJobMock = vi.mocked(exportWorker.processExportJob);

vi.mock('../lib/storage/s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/storage/s3')>()),
  getPresignedDownloadUrl: vi.fn(),
  exportsBucket: vi.fn(() => 'test-exports'),
}));
const presignMock = vi.mocked(r2.getPresignedDownloadUrl);
const exportsBucketMock = vi.mocked(r2.exportsBucket);

vi.mock('../lib/billing', () => ({
  stopRenewal: vi.fn().mockResolvedValue(undefined),
  resumeRenewal: vi.fn().mockResolvedValue(undefined),
  teardownCustomer: vi.fn().mockResolvedValue(undefined),
}));
const stopRenewalMock = vi.mocked(billing.stopRenewal);
const resumeRenewalMock = vi.mocked(billing.resumeRenewal);

function extractToken(html: string): string {
  const match = html.match(/token=([a-f0-9]+)/);
  if (!match) throw new Error('No token found in mailer call');
  return match[1];
}

async function createOAuthUser(email: string): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO accounts (email, password_hash, zone, zone_location_label, email_verified)
     VALUES ($1, NULL, '7b', 'Test City', true)
     RETURNING id`,
    [email],
  );
  return rows[0].id;
}

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL must be set to run tests');

const pool = new Pool({ connectionString: url });

async function resetDb() {
  await pool.query(
    'TRUNCATE accounts, guest_sessions, password_reset_tokens RESTART IDENTITY CASCADE',
  );
}

async function createUser(
  email: string,
  password: string | null = 'Password123!',
): Promise<number> {
  const hash = password ? await bcrypt.hash(password, 4) : null;
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO accounts
       (email, password_hash, zone, zone_location_label, email_verified)
     VALUES ($1, $2, '7b', 'Test City', true)
     RETURNING id`,
    [email, hash],
  );
  return rows[0].id;
}

async function loginAgent(email: string, password = 'Password123!') {
  const agent = request.agent(app);
  await agent.post('/api/auth/guest');
  await agent.post('/api/auth/login').send({ email, password });
  return agent;
}

// A session row (stored by token hash) and a cookie signed from the raw token.
async function insertLegacySession(accountId: number): Promise<string> {
  const raw = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO guest_sessions (token_hash, expires_at, account_id, migrated_at)
     VALUES ($1, now() + interval '1 day', $2, now())`,
    [hashToken(raw), accountId],
  );
  const sig = crypto.createHmac('sha256', process.env.SESSION_SECRET!).update(raw).digest('hex');
  return `_vernal_sid=${encodeURIComponent(`${raw}.${sig}`)}`;
}

beforeAll(resetDb);
afterAll(() => pool.end());

// ── Test 1: GET / ─────────────────────────────────────────────────────────────

describe('GET /api/me', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-get@example.com');
    agent = await loginAgent('me-get@example.com');
  });

  it('returns full profile with expected fields', async () => {
    const res = await agent.get('/api/me');
    expect(res.status).toBe(200);
    const p = res.body.data;
    expect(p.email).toBe('me-get@example.com');
    expect(p.zone).toBe('7b');
    expect(p.zoneLocationLabel).toBe('Test City');
    expect(p.lastSpringFrostDate).toBeNull();
    expect(p.firstFallFrostDate).toBeNull();
    expect(p.preferences).toEqual({});
    expect(p.deletionScheduledAt).toBeNull();
    expect(p.emailVerified).toBe(true);
    expect(p.createdAt).toBeDefined();
    expect(p.updatedAt).toBeDefined();
  });

  it('returns 401 with no session', async () => {
    const res = await request(app).get('/api/me');
    expect(res.status).toBe(401);
  });

  it('includes supporterPromptShown: false on a fresh account', async () => {
    const res = await agent.get('/api/me');
    expect(res.status).toBe(200);
    expect(res.body.data.supporterPromptShown).toBe(false);
  });

  it('includes pendingEmail: null on a fresh account', async () => {
    const res = await agent.get('/api/me');
    expect(res.status).toBe(200);
    expect(res.body.data.pendingEmail).toBeNull();
  });
});

// ── Test 2: PATCH / — displayName validation ──────────────────────────────────

describe('PATCH /api/me — displayName', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-displayname@example.com');
    agent = await loginAgent('me-displayname@example.com');
  });

  it('accepts a displayName of exactly 60 characters', async () => {
    const res = await agent.patch('/api/me').send({ displayName: 'A'.repeat(60) });
    expect(res.status).toBe(200);
    expect(res.body.data.displayName).toBe('A'.repeat(60));
  });

  it('rejects displayName of 61 characters', async () => {
    const res = await agent.patch('/api/me').send({ displayName: 'A'.repeat(61) });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/displayName/);
  });

  it('rejects blank displayName', async () => {
    const res = await agent.patch('/api/me').send({ displayName: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/displayName/);
  });
});

// ── Test 3: PATCH / — zone and zoneLocationLabel ──────────────────────────────

describe('PATCH /api/me — zone', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-zone@example.com');
    agent = await loginAgent('me-zone@example.com');
  });

  it('rejects blank zone', async () => {
    const res = await agent.patch('/api/me').send({ zone: '' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/zone/);
  });

  it('accepts a new zone and zoneLocationLabel and echoes them back', async () => {
    const res = await agent
      .patch('/api/me')
      .send({ zone: '8a', zoneLocationLabel: 'Seattle, WA' });
    expect(res.status).toBe(200);
    expect(res.body.data.zone).toBe('8a');
    expect(res.body.data.zoneLocationLabel).toBe('Seattle, WA');
  });
});

// ── Test 4: PATCH / — frost dates ─────────────────────────────────────────────

describe('time zone', () => {
  let agent: ReturnType<typeof request.agent>;
  let accountId: number;

  beforeAll(async () => {
    accountId = await createUser('me-tz@example.com');
    agent = await loginAgent('me-tz@example.com');
  });

  const stored = async () => (await pool.query<{ time_zone: string; time_zone_set_by_user: boolean }>(
    'SELECT time_zone, time_zone_set_by_user FROM accounts WHERE id = $1', [accountId],
  )).rows[0];

  it('GET /api/me and GET /api/auth/session return the default zone', async () => {
    expect((await agent.get('/api/me')).body.data.timeZone).toBe('America/Los_Angeles');
    expect((await agent.get('/api/auth/session')).body.data.timeZone).toBe('America/Los_Angeles');
  });

  it('an automatic zone is stored without marking it user-set', async () => {
    const res = await agent.post('/api/auth/session/time-zone').send({ timeZone: 'America/Chicago' });
    expect(res.status).toBe(200);
    expect(res.body.data.timeZone).toBe('America/Chicago');
    expect(await stored()).toEqual({ time_zone: 'America/Chicago', time_zone_set_by_user: false });
  });

  it('PATCH sets the zone and marks it user-set; a later automatic zone does not overwrite it', async () => {
    const patch = await agent.patch('/api/me').send({ timeZone: 'Europe/Paris' });
    expect(patch.status).toBe(200);
    expect(patch.body.data.timeZone).toBe('Europe/Paris');
    expect(await stored()).toEqual({ time_zone: 'Europe/Paris', time_zone_set_by_user: true });

    const post = await agent.post('/api/auth/session/time-zone').send({ timeZone: 'Asia/Tokyo' });
    expect(post.status).toBe(200);
    expect(post.body.data.timeZone).toBe('Europe/Paris');
    expect((await stored()).time_zone).toBe('Europe/Paris');
    expect((await agent.get('/api/me')).body.data.timeZone).toBe('Europe/Paris');
    expect((await agent.get('/api/auth/session')).body.data.timeZone).toBe('Europe/Paris');
  });

  it('rejects an invalid zone on both endpoints', async () => {
    expect((await agent.patch('/api/me').send({ timeZone: 'Mars/Base' })).status).toBe(400);
    expect((await agent.post('/api/auth/session/time-zone').send({ timeZone: 'Mars/Base' })).status).toBe(400);
    expect((await agent.post('/api/auth/session/time-zone').send({})).status).toBe(400);
  });

  it('stores and returns a legacy zone name in its current form', async () => {
    const patch = await agent.patch('/api/me').send({ timeZone: 'Asia/Calcutta' });
    expect(patch.status).toBe(200);
    expect(patch.body.data.timeZone).toBe('Asia/Kolkata');
    expect((await stored()).time_zone).toBe('Asia/Kolkata');

    const guest = request.agent(app);
    await guest.post('/api/auth/guest');
    const post = await guest.post('/api/auth/session/time-zone').send({ timeZone: 'America/Indianapolis' });
    expect(post.status).toBe(200);
    expect(post.body.data.timeZone).toBe('America/Indiana/Indianapolis');
    expect((await guest.get('/api/auth/session')).body.data.timeZone).toBe('America/Indiana/Indianapolis');

    // The current name is accepted as is.
    const current = await guest.post('/api/auth/session/time-zone').send({ timeZone: 'Asia/Kolkata' });
    expect(current.body.data.timeZone).toBe('Asia/Kolkata');
  });

  it('a guest zone is stored on the guest row', async () => {
    const guest = request.agent(app);
    await guest.post('/api/auth/guest');
    const res = await guest.post('/api/auth/session/time-zone').send({ timeZone: 'Pacific/Auckland' });
    expect(res.status).toBe(200);
    expect(res.body.data.timeZone).toBe('Pacific/Auckland');
    expect((await guest.get('/api/auth/session')).body.data.timeZone).toBe('Pacific/Auckland');
    const { rows } = await pool.query(
      `SELECT time_zone, time_zone_set_by_user FROM guest_sessions WHERE account_id IS NULL AND time_zone = 'Pacific/Auckland'`,
    );
    expect(rows).toEqual([{ time_zone: 'Pacific/Auckland', time_zone_set_by_user: false }]);
  });

  it('POST without a session is 401', async () => {
    expect((await request(app).post('/api/auth/session/time-zone').send({ timeZone: 'Asia/Tokyo' })).status).toBe(401);
  });
});

describe('PATCH /api/me — frost dates', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-frost@example.com');
    agent = await loginAgent('me-frost@example.com');
  });

  it('accepts YYYY-MM-DD for lastSpringFrostDate', async () => {
    const res = await agent.patch('/api/me').send({ lastSpringFrostDate: '2026-04-15' });
    expect(res.status).toBe(200);
    expect(res.body.data.lastSpringFrostDate).toBe('2026-04-15');
  });

  it('clears lastSpringFrostDate when null is sent', async () => {
    const res = await agent.patch('/api/me').send({ lastSpringFrostDate: null });
    expect(res.status).toBe(200);
    expect(res.body.data.lastSpringFrostDate).toBeNull();
  });

  it('rejects MM/DD/YYYY format', async () => {
    const res = await agent.patch('/api/me').send({ lastSpringFrostDate: '04/15/2026' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/lastSpringFrostDate/);
  });
});

// ── Test 5: PATCH / — forbidden fields ───────────────────────────────────────

describe('PATCH /api/me — forbidden fields', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-forbidden@example.com');
    agent = await loginAgent('me-forbidden@example.com');
  });

  it('rejects onboardingCompletedAt with 400', async () => {
    const res = await agent
      .patch('/api/me')
      .send({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/onboardingCompletedAt/);
  });

  it('rejects email with 400', async () => {
    const res = await agent.patch('/api/me').send({ email: 'new@example.com' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/);
  });
});

// ── Test 6: PATCH / — empty body ──────────────────────────────────────────────

describe('PATCH /api/me — empty body', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-empty@example.com');
    agent = await loginAgent('me-empty@example.com');
  });

  it('returns 400 when body has no updatable fields', async () => {
    const res = await agent.patch('/api/me').send({});
    expect(res.status).toBe(400);
  });
});

// ── Test 7: PATCH /preferences ────────────────────────────────────────────────

describe('PATCH /api/me/preferences', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-prefs@example.com');
    agent = await loginAgent('me-prefs@example.com');
  });

  it('sets {units: metric}', async () => {
    const res = await agent.patch('/api/me/preferences').send({ units: 'metric' });
    expect(res.status).toBe(200);
    expect(res.body.data.preferences.units).toBe('metric');
  });

  it('removes a key when its value is null', async () => {
    const res = await agent.patch('/api/me/preferences').send({ units: null });
    expect(res.status).toBe(200);
    expect(res.body.data.preferences).not.toHaveProperty('units');
  });

  it('rejects an invalid value for units', async () => {
    const res = await agent.patch('/api/me/preferences').send({ units: 'kelvin' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid value for units');
  });

  it('rejects an unknown preference', async () => {
    const res = await agent.patch('/api/me/preferences').send({ theme: 'dark' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Unknown preference: theme');
  });

  it('rejects an empty object with 400', async () => {
    const res = await agent.patch('/api/me/preferences').send({});
    expect(res.status).toBe(400);
  });

  it('rejects an array body with 400', async () => {
    const res = await agent.patch('/api/me/preferences').send([{ theme: 'light' }]);
    expect(res.status).toBe(400);
  });
});

// ── Tests 8-9: PATCH /password ────────────────────────────────────────────────

// NOTE: Tests in this block are intentionally sequential — the first it() changes
// the password from 'OldPass1!' to 'NewPass2@', and subsequent tests depend on
// that change. Do not run individual tests in isolation or reorder them.
describe('PATCH /api/me/password', () => {
  let agent: ReturnType<typeof request.agent>;
  let agent2: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-pw@example.com', 'OldPass1!');
    agent = await loginAgent('me-pw@example.com', 'OldPass1!');
    // Second independent session for the same account
    agent2 = await loginAgent('me-pw@example.com', 'OldPass1!');
  });

  it('changes password with correct current password', async () => {
    const res = await agent
      .patch('/api/me/password')
      .send({ currentPassword: 'OldPass1!', newPassword: 'NewPass2@' });
    expect(res.status).toBe(200);
    expect(res.body.data.message).toMatch(/updated/i);
  });

  it('can log in with the new password after change', async () => {
    const freshAgent = request.agent(app);
    await freshAgent.post('/api/auth/guest');
    const login = await freshAgent
      .post('/api/auth/login')
      .send({ email: 'me-pw@example.com', password: 'NewPass2@' });
    expect(login.status).toBe(200);
  });

  it('the changing session still authenticates after the change', async () => {
    const res = await agent.get('/api/me');
    expect(res.status).toBe(200);
  });

  it('a pre-existing second session gets 401 after the password change', async () => {
    const res = await agent2.get('/api/me');
    expect(res.status).toBe(401);
  });

  it('rejects wrong current password with 400', async () => {
    const a = await loginAgent('me-pw@example.com', 'NewPass2@');
    const res = await a
      .patch('/api/me/password')
      .send({ currentPassword: 'WrongPass!', newPassword: 'AnotherPass3#' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/incorrect/i);
  });

  it('rejects password change on OAuth-only account with 400 mentioning OAuth', async () => {
    // Create an account with null password_hash (OAuth-only)
    const { rows: [acct] } = await pool.query<{ id: number }>(
      `INSERT INTO accounts (email, password_hash, zone, zone_location_label, email_verified)
       VALUES ('me-oauth@example.com', NULL, '7b', 'Test City', true)
       RETURNING id`,
    );
    // Create a session directly via SQL, then compute the HMAC signature for the cookie
    const crypto = await import('crypto');
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await pool.query(
      `INSERT INTO guest_sessions (token_hash, expires_at, account_id, migrated_at)
       VALUES ($1, $2, $3, now())`,
      [hashToken(token), expiresAt, acct.id],
    );
    const secret = process.env.SESSION_SECRET!;
    const sig = crypto.createHmac('sha256', secret).update(token).digest('hex');
    const signedToken = `${token}.${sig}`;

    const res = await request(app)
      .patch('/api/me/password')
      .set('Cookie', `_vernal_sid=${encodeURIComponent(signedToken)}`)
      .send({ currentPassword: 'anything', newPassword: 'anything123' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/oauth/i);
  });
});

describe('PATCH /api/me/password — notice', () => {
  it('emails the account after a change', async () => {
    await createUser('pw-notice@example.com');
    const a = await loginAgent('pw-notice@example.com');
    sendMailMock.mockClear();
    const res = await a
      .patch('/api/me/password')
      .send({ currentPassword: 'Password123!', newPassword: 'Changed123!' });
    expect(res.status).toBe(200);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const mail = sendMailMock.mock.calls[0][0];
    expect(mail.to).toBe('pw-notice@example.com');
    expect(mail.subject).toMatch(/password was changed/i);
    expect(mail.text).toContain('/login');
  });

  it('sends nothing when the current password is wrong', async () => {
    await createUser('pw-notice-wrong@example.com');
    const a = await loginAgent('pw-notice-wrong@example.com');
    sendMailMock.mockClear();
    await a.patch('/api/me/password').send({ currentPassword: 'WrongPass!', newPassword: 'Changed123!' });
    expect(sendMailMock).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/me/password — rotation and limits', () => {
  function sidCookie(res: request.Response): string {
    const cookies = res.headers['set-cookie'] as unknown as string[] | undefined;
    const sid = cookies?.find((c) => c.startsWith('_vernal_sid='));
    if (!sid) throw new Error('No session cookie set');
    return sid.split(';')[0];
  }

  it('issues a new session cookie; the old one stops working', async () => {
    await createUser('me-pw-rotate@example.com', 'OldPass1!');
    const login = await request(app).post('/api/auth/login').send({ email: 'me-pw-rotate@example.com', password: 'OldPass1!' });
    const oldCookie = sidCookie(login);

    const change = await request(app)
      .patch('/api/me/password')
      .set('Cookie', oldCookie)
      .send({ currentPassword: 'OldPass1!', newPassword: 'NewPass2@' });
    expect(change.status).toBe(200);
    const newCookie = sidCookie(change);
    expect(newCookie).not.toBe(oldCookie);

    expect((await request(app).get('/api/me').set('Cookie', oldCookie)).status).toBe(401);
    expect((await request(app).get('/api/me').set('Cookie', newCookie)).status).toBe(200);
  });

  it('refuses the change when the password hash changed while bcrypt ran', async () => {
    const id = await createUser('me-pw-race@example.com', 'OldPass1!');
    const agent = await loginAgent('me-pw-race@example.com', 'OldPass1!');
    const otherHash = await bcrypt.hash('ResetPass9!', 4);
    const spy = vi.spyOn(bcrypt, 'compare').mockImplementationOnce((async () => {
      // Simulates a password reset committing mid-compare.
      await pool.query('UPDATE accounts SET password_hash = $1 WHERE id = $2', [otherHash, id]);
      return true;
    }) as unknown as typeof bcrypt.compare);
    const res = await agent.patch('/api/me/password').send({ currentPassword: 'OldPass1!', newPassword: 'NewPass2@' });
    spy.mockRestore();
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Current password is incorrect');
    const { rows } = await pool.query<{ password_hash: string }>('SELECT password_hash FROM accounts WHERE id = $1', [id]);
    expect(rows[0].password_hash).toBe(otherHash);
  });

  it('does not revive a session revoked while bcrypt ran', async () => {
    const id = await createUser('me-pw-revoked@example.com', 'OldPass1!');
    const login = await request(app).post('/api/auth/login').send({ email: 'me-pw-revoked@example.com', password: 'OldPass1!' });
    const cookie = sidCookie(login);
    const spy = vi.spyOn(bcrypt, 'compare').mockImplementationOnce((async () => {
      // Simulates this session being revoked mid-compare.
      await pool.query('UPDATE guest_sessions SET expires_at = now() WHERE account_id = $1', [id]);
      return true;
    }) as unknown as typeof bcrypt.compare);
    const res = await request(app)
      .patch('/api/me/password')
      .set('Cookie', cookie)
      .send({ currentPassword: 'OldPass1!', newPassword: 'NewPass2@' });
    spy.mockRestore();
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Session expired');
    const { rows } = await pool.query<{ live: boolean }>(
      'SELECT expires_at > now() AS live FROM guest_sessions WHERE account_id = $1',
      [id],
    );
    expect(rows).toEqual([{ live: false }]);
    expect(await bcrypt.compare('OldPass1!', (await pool.query('SELECT password_hash FROM accounts WHERE id = $1', [id])).rows[0].password_hash)).toBe(true);
  });

  it('revokes a legacy raw-token session on another device', async () => {
    const id = await createUser('me-pw-legacy@example.com', 'OldPass1!');
    const legacy = await insertLegacySession(id);
    expect((await request(app).get('/api/me').set('Cookie', legacy)).status).toBe(200);
    const agent = await loginAgent('me-pw-legacy@example.com', 'OldPass1!');
    const change = await agent.patch('/api/me/password').send({ currentPassword: 'OldPass1!', newPassword: 'NewPass2@' });
    expect(change.status).toBe(200);
    expect((await request(app).get('/api/me').set('Cookie', legacy)).status).toBe(401);
  });

  describe('per-account limiter', () => {
    beforeEach(() => {
      process.env.ENFORCE_RATE_LIMITS = 'true';
    });
    afterEach(() => {
      delete process.env.ENFORCE_RATE_LIMITS;
    });

    it('allows 5 wrong current passwords per hour, then 429', async () => {
      await createUser('me-pw-limit@example.com', 'OldPass1!');
      const agent = await loginAgent('me-pw-limit@example.com', 'OldPass1!');
      for (let i = 0; i < 5; i++) {
        const res = await agent.patch('/api/me/password').send({ currentPassword: 'Wrong!', newPassword: 'NewPass2@' });
        expect(res.status).toBe(400);
      }
      const res = await agent.patch('/api/me/password').send({ currentPassword: 'OldPass1!', newPassword: 'NewPass2@' });
      expect(res.status).toBe(429);
    });

    it('successful changes do not count', async () => {
      await createUser('me-pw-ok@example.com', 'Pass0000!');
      const agent = await loginAgent('me-pw-ok@example.com', 'Pass0000!');
      for (let i = 0; i < 6; i++) {
        const res = await agent
          .patch('/api/me/password')
          .send({ currentPassword: `Pass000${i}!`, newPassword: `Pass000${i + 1}!` });
        expect(res.status).toBe(200);
      }
    });
  });
});

// ── Tests 10-11: DELETE / ─────────────────────────────────────────────────────

describe('DELETE /api/me', () => {
  let agent: ReturnType<typeof request.agent>;
  let accountId: number;
  let firstDeletionTimestamp: string;

  beforeAll(async () => {
    accountId = await createUser('me-delete@example.com');
    agent = await loginAgent('me-delete@example.com');
  });

  it('returns 204 and sets deletion_scheduled_at (test 10)', async () => {
    const res = await agent.delete('/api/me');
    expect(res.status).toBe(204);

    const { rows } = await pool.query<{ deletion_scheduled_at: Date }>(
      'SELECT deletion_scheduled_at FROM accounts WHERE id = $1',
      [accountId],
    );
    expect(rows[0].deletion_scheduled_at).not.toBeNull();
    firstDeletionTimestamp = rows[0].deletion_scheduled_at.toISOString();
  });

  it('old session cookie no longer authenticates after DELETE', async () => {
    const res = await agent.get('/api/me');
    expect(res.status).toBe(401);
  });

  it('re-login succeeds and GET /session shows deletionScheduledAt', async () => {
    const freshAgent = await loginAgent('me-delete@example.com');
    const sessionRes = await freshAgent.get('/api/auth/session');
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.data.account.deletionScheduledAt).not.toBeNull();

    // Test 11: a second DELETE does not reset the original timestamp
    const del2 = await freshAgent.delete('/api/me');
    expect(del2.status).toBe(204);

    const { rows } = await pool.query<{ deletion_scheduled_at: Date }>(
      'SELECT deletion_scheduled_at FROM accounts WHERE id = $1',
      [accountId],
    );
    expect(rows[0].deletion_scheduled_at.toISOString()).toBe(firstDeletionTimestamp);
  });

  it('deletes a legacy raw-token session row', async () => {
    const id = await createUser('me-delete-legacy@example.com');
    const legacy = await insertLegacySession(id);
    const res = await request(app).delete('/api/me').set('Cookie', legacy);
    expect(res.status).toBe(204);
    const { rows } = await pool.query('SELECT 1 FROM guest_sessions WHERE account_id = $1', [id]);
    expect(rows).toHaveLength(0);
  });

  it('signs out the account on every other device', async () => {
    const id = await createUser('me-delete-devices@example.com');
    const deviceA = await loginAgent('me-delete-devices@example.com');
    const deviceB = await loginAgent('me-delete-devices@example.com');
    expect((await deviceB.get('/api/me')).status).toBe(200);

    expect((await deviceA.delete('/api/me')).status).toBe(204);

    expect((await deviceB.get('/api/me')).status).toBe(401);
    // B's row is expired, not deleted, so its guest data isn't cascaded away.
    const { rows } = await pool.query('SELECT 1 FROM guest_sessions WHERE account_id = $1', [id]);
    expect(rows).toHaveLength(1);
  });
});

// ── Test 12: POST /cancel-deletion ────────────────────────────────────────────

describe('POST /api/me/cancel-deletion', () => {
  let agent: ReturnType<typeof request.agent>;
  let accountId: number;

  beforeAll(async () => {
    accountId = await createUser('me-cancel@example.com');
    // Schedule deletion first
    await pool.query(
      `UPDATE accounts SET deletion_scheduled_at = NOW() WHERE id = $1`,
      [accountId],
    );
    agent = await loginAgent('me-cancel@example.com');
  });

  it('cancels deletion and returns { deletionScheduledAt: null }', async () => {
    const res = await agent.post('/api/me/cancel-deletion');
    expect(res.status).toBe(200);
    expect(res.body.data.deletionScheduledAt).toBeNull();

    const { rows } = await pool.query(
      'SELECT deletion_scheduled_at FROM accounts WHERE id = $1',
      [accountId],
    );
    expect(rows[0].deletion_scheduled_at).toBeNull();
  });

  it('is idempotent — calling again returns 200 with null', async () => {
    const res = await agent.post('/api/me/cancel-deletion');
    expect(res.status).toBe(200);
    expect(res.body.data.deletionScheduledAt).toBeNull();
  });
});

describe('Pending deletion freezes the account', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    const id = await createUser('me-frozen@example.com');
    await pool.query('UPDATE accounts SET deletion_scheduled_at = NOW() WHERE id = $1', [id]);
    agent = await loginAgent('me-frozen@example.com');
  });

  it('blocks a write with 409 and the deletion_scheduled code', async () => {
    const res = await agent.patch('/api/me').send({ displayName: 'Frozen' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('deletion_scheduled');
  });

  it('still allows reads', async () => {
    expect((await agent.get('/api/me')).status).toBe(200);
  });

  it('allows writes again after cancelling', async () => {
    expect((await agent.post('/api/me/cancel-deletion')).status).toBe(200);
    const res = await agent.patch('/api/me').send({ displayName: 'Thawed' });
    expect(res.status).toBe(200);
  });
});

// ── Test 12.5: POST /supporter-prompt/shown ──────────────────────────────────

describe('POST /api/me/supporter-prompt/shown', () => {
  let agent: ReturnType<typeof request.agent>;
  let accountId: number;

  beforeAll(async () => {
    accountId = await createUser('me-supporter-prompt@example.com');
    agent = await loginAgent('me-supporter-prompt@example.com');
  });

  it('sets supporter_prompt_shown to true', async () => {
    const res = await agent.post('/api/me/supporter-prompt/shown');
    expect(res.status).toBe(200);
    expect(res.body.data.supporterPromptShown).toBe(true);

    const { rows } = await pool.query<{ supporter_prompt_shown: boolean }>(
      'SELECT supporter_prompt_shown FROM accounts WHERE id = $1',
      [accountId],
    );
    expect(rows[0].supporter_prompt_shown).toBe(true);
  });

  it('is idempotent — calling again still returns 200 with true', async () => {
    const res = await agent.post('/api/me/supporter-prompt/shown');
    expect(res.status).toBe(200);
    expect(res.body.data.supporterPromptShown).toBe(true);
  });

  it('returns 401 with no session', async () => {
    const res = await request(app).post('/api/me/supporter-prompt/shown');
    expect(res.status).toBe(401);
  });
});

// ── Test 13: All routes require authentication ─────────────────────────────────

describe('All /api/me routes require a session', () => {
  const unauthed = () => request(app);

  it('GET / returns 401', async () => {
    expect((await unauthed().get('/api/me')).status).toBe(401);
  });

  it('PATCH / returns 401', async () => {
    expect((await unauthed().patch('/api/me').send({ displayName: 'x' })).status).toBe(401);
  });

  it('PATCH /preferences returns 401', async () => {
    expect((await unauthed().patch('/api/me/preferences').send({ x: 1 })).status).toBe(401);
  });

  it('PATCH /password returns 401', async () => {
    expect(
      (
        await unauthed()
          .patch('/api/me/password')
          .send({ currentPassword: 'a', newPassword: 'b' })
      ).status,
    ).toBe(401);
  });

  it('DELETE / returns 401', async () => {
    expect((await unauthed().delete('/api/me')).status).toBe(401);
  });

  it('POST /cancel-deletion returns 401', async () => {
    expect((await unauthed().post('/api/me/cancel-deletion')).status).toBe(401);
  });
});

// ── Tests 14-24: Email change flow ───────────────────────────────────────────

describe('PATCH /api/me/email', () => {
  let agent: ReturnType<typeof request.agent>;
  let accountId: number;

  beforeAll(async () => {
    accountId = await createUser('me-email-change@example.com');
    agent = await loginAgent('me-email-change@example.com');
  });

  it('sets pending_email, sends a confirmation email, and returns pendingEmail (test 14)', async () => {
    sendMailMock.mockClear();
    const res = await agent
      .patch('/api/me/email')
      .send({ newEmail: 'new-address@example.com', currentPassword: 'Password123!' });

    expect(res.status).toBe(200);
    expect(res.body.data.pendingEmail).toBe('new-address@example.com');

    const { rows } = await pool.query<{ pending_email: string | null }>(
      'SELECT pending_email FROM accounts WHERE id = $1',
      [accountId],
    );
    expect(rows[0].pending_email).toBe('new-address@example.com');

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock.mock.calls[0][0].to).toBe('new-address@example.com');
  });

  it('rejects the same email as the current one with 400 (test 15)', async () => {
    const res = await agent
      .patch('/api/me/email')
      .send({ newEmail: 'me-email-change@example.com', currentPassword: 'Password123!' });
    expect(res.status).toBe(400);
  });

  it('rejects an email already in use with 409 (test 16)', async () => {
    await createUser('me-email-taken@example.com');
    const res = await agent.patch('/api/me/email').send({ newEmail: 'me-email-taken@example.com', currentPassword: 'Password123!' });
    expect(res.status).toBe(409);
  });

  it('rejects email change for OAuth accounts with 400 (test 17)', async () => {
    const oauthId = await createOAuthUser('me-email-oauth@example.com');
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await pool.query(
      `INSERT INTO guest_sessions (token_hash, expires_at, account_id, migrated_at) VALUES ($1, $2, $3, now())`,
      [hashToken(token), expiresAt, oauthId],
    );
    const secret = process.env.SESSION_SECRET!;
    const sig = crypto.createHmac('sha256', secret).update(token).digest('hex');
    const signedToken = `${token}.${sig}`;

    const res = await request(app)
      .patch('/api/me/email')
      .set('Cookie', `_vernal_sid=${encodeURIComponent(signedToken)}`)
      .send({ newEmail: 'wont-work@example.com', currentPassword: 'Password123!' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/oauth/i);
  });

  it('replaces an existing unused token on a second request (test 18)', async () => {
    const first = await pool.query<{ id: number; token_hash: string }>(
      'SELECT id, token_hash FROM email_change_tokens WHERE account_id = $1 AND used_at IS NULL',
      [accountId],
    );
    expect(first.rows).toHaveLength(1);

    const res = await agent
      .patch('/api/me/email')
      .send({ newEmail: 'second-address@example.com', currentPassword: 'Password123!' });
    expect(res.status).toBe(200);

    const second = await pool.query<{ id: number; token_hash: string }>(
      'SELECT id, token_hash FROM email_change_tokens WHERE account_id = $1 AND used_at IS NULL',
      [accountId],
    );
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0].id).not.toBe(first.rows[0].id);
    expect(second.rows[0].token_hash).not.toBe(first.rows[0].token_hash);
  });

  it('rejects a missing currentPassword with 400 and issues no token', async () => {
    const id = await createUser('reauth-missing@example.com');
    const a = await loginAgent('reauth-missing@example.com');
    const res = await a.patch('/api/me/email').send({ newEmail: 'reauth-missing-new@example.com' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('currentPassword is required');
    const { rowCount } = await pool.query('SELECT 1 FROM email_change_tokens WHERE account_id = $1', [id]);
    expect(rowCount).toBe(0);
  });

  it('rejects a wrong currentPassword with 400 and issues no token', async () => {
    const id = await createUser('reauth-wrong@example.com');
    const a = await loginAgent('reauth-wrong@example.com');
    const res = await a
      .patch('/api/me/email')
      .send({ newEmail: 'reauth-wrong-new@example.com', currentPassword: 'WrongPass!' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/incorrect/i);
    const { rowCount } = await pool.query('SELECT 1 FROM email_change_tokens WHERE account_id = $1', [id]);
    expect(rowCount).toBe(0);
  });

  it('checks the password before revealing that an address is in use', async () => {
    await createUser('reauth-probe@example.com');
    await createUser('reauth-probe-taken@example.com');
    const a = await loginAgent('reauth-probe@example.com');
    const res = await a
      .patch('/api/me/email')
      .send({ newEmail: 'reauth-probe-taken@example.com', currentPassword: 'WrongPass!' });
    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/me/email', () => {
  let agent: ReturnType<typeof request.agent>;
  let accountId: number;

  beforeAll(async () => {
    accountId = await createUser('me-email-cancel@example.com');
    agent = await loginAgent('me-email-cancel@example.com');
    await agent.patch('/api/me/email').send({ newEmail: 'cancel-target@example.com', currentPassword: 'Password123!' });
  });

  it('clears pending_email and deletes the unused token (test 19)', async () => {
    const res = await agent.delete('/api/me/email');
    expect(res.status).toBe(200);
    expect(res.body.data.pendingEmail).toBeNull();

    const { rows } = await pool.query<{ pending_email: string | null }>(
      'SELECT pending_email FROM accounts WHERE id = $1',
      [accountId],
    );
    expect(rows[0].pending_email).toBeNull();

    const tokens = await pool.query(
      'SELECT id FROM email_change_tokens WHERE account_id = $1 AND used_at IS NULL',
      [accountId],
    );
    expect(tokens.rows).toHaveLength(0);
  });
});

describe('GET /api/me/email/confirm', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-email-confirm@example.com');
    agent = await loginAgent('me-email-confirm@example.com');
  });

  it('confirms a valid token: updates email, marks token used, clears pending_email (test 20)', async () => {
    sendMailMock.mockClear();
    const patchRes = await agent
      .patch('/api/me/email')
      .send({ newEmail: 'confirmed-address@example.com', currentPassword: 'Password123!' });
    expect(patchRes.status).toBe(200);
    const rawToken = extractToken(sendMailMock.mock.calls[0][0].html);

    const res = await agent.get(`/api/me/email/confirm?token=${rawToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.email).toBe('confirmed-address@example.com');

    const meRes = await agent.get('/api/me');
    expect(meRes.body.data.email).toBe('confirmed-address@example.com');
    expect(meRes.body.data.pendingEmail).toBeNull();

    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const { rows } = await pool.query<{ used_at: Date | null }>(
      'SELECT used_at FROM email_change_tokens WHERE token_hash = $1',
      [tokenHash],
    );
    expect(rows[0].used_at).not.toBeNull();
  });

  it('kills outstanding password reset tokens when the email changes', async () => {
    const accountId = await createUser('me-email-resetkill@example.com');
    const otherAgent = await loginAgent('me-email-resetkill@example.com');
    const resetHash = crypto.createHash('sha256').update('old-inbox-reset-token').digest('hex');
    await pool.query(
      `INSERT INTO password_reset_tokens (account_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '1 hour')`,
      [accountId, resetHash],
    );

    sendMailMock.mockClear();
    const patchRes = await otherAgent
      .patch('/api/me/email')
      .send({ newEmail: 'resetkill-new@example.com', currentPassword: 'Password123!' });
    expect(patchRes.status).toBe(200);
    const rawToken = extractToken(sendMailMock.mock.calls[0][0].html);

    const res = await otherAgent.get(`/api/me/email/confirm?token=${rawToken}`);
    expect(res.status).toBe(200);

    const { rowCount } = await pool.query(
      'SELECT 1 FROM password_reset_tokens WHERE account_id = $1',
      [accountId],
    );
    expect(rowCount).toBe(0);
  });

  it('rejects an expired token with 400 (test 21)', async () => {
    const accountId = await createUser('me-email-expired@example.com');
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await pool.query(
      `INSERT INTO email_change_tokens (account_id, token_hash, new_email, expires_at)
       VALUES ($1, $2, 'expired-target@example.com', NOW() - INTERVAL '1 hour')`,
      [accountId, tokenHash],
    );

    const res = await agent.get(`/api/me/email/confirm?token=${rawToken}`);
    expect(res.status).toBe(400);
  });

  it('rejects an already-used token with 400 (test 22)', async () => {
    const accountId = await createUser('me-email-used@example.com');
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await pool.query(
      `INSERT INTO email_change_tokens (account_id, token_hash, new_email, expires_at, used_at)
       VALUES ($1, $2, 'used-target@example.com', NOW() + INTERVAL '1 hour', NOW())`,
      [accountId, tokenHash],
    );

    const res = await agent.get(`/api/me/email/confirm?token=${rawToken}`);
    expect(res.status).toBe(400);
  });

  it('rejects with 409 when the new email was taken before confirmation (test 23)', async () => {
    const raceAgentEmail = 'me-email-race@example.com';
    const raceAccountId = await createUser(raceAgentEmail);
    const raceAgent = await loginAgent(raceAgentEmail);

    const patchRes = await raceAgent
      .patch('/api/me/email')
      .send({ newEmail: 'raced-address@example.com', currentPassword: 'Password123!' });
    expect(patchRes.status).toBe(200);
    const rawToken = extractToken(
      sendMailMock.mock.calls[sendMailMock.mock.calls.length - 1][0].html,
    );

    // Simulate another account taking the target address before confirmation.
    const otherAccountId = await createUser('me-email-race-other@example.com');
    await pool.query('UPDATE accounts SET email = $1 WHERE id = $2', [
      'raced-address@example.com',
      otherAccountId,
    ]);

    const res = await raceAgent.get(`/api/me/email/confirm?token=${rawToken}`);
    expect(res.status).toBe(409);

    // The original account's email must remain unchanged.
    const { rows } = await pool.query<{ email: string }>(
      'SELECT email FROM accounts WHERE id = $1',
      [raceAccountId],
    );
    expect(rows[0].email).toBe(raceAgentEmail);
  });

  it('returns 400 when token is missing', async () => {
    const res = await agent.get('/api/me/email/confirm');
    expect(res.status).toBe(400);
  });

  it('revokes other sessions, keeps the current one, and marks the email verified', async () => {
    const email = 'confirm-revoke@example.com';
    const accountId = await createUser(email);
    await pool.query('UPDATE accounts SET email_verified = false WHERE id = $1', [accountId]);
    const current = await loginAgent(email);
    const other = await loginAgent(email);

    sendMailMock.mockClear();
    const start = await current.patch('/api/me/email').send({ newEmail: 'confirm-revoke-new@example.com', currentPassword: 'Password123!' });
    expect(start.status).toBe(200);
    const token = extractToken(sendMailMock.mock.calls[0][0].html);

    const confirm = await current.get(`/api/me/email/confirm?token=${token}`);
    expect(confirm.status).toBe(200);

    expect((await current.get('/api/me')).status).toBe(200);
    expect((await other.get('/api/me')).status).toBe(401);

    const { rows } = await pool.query<{ email_verified: boolean }>(
      'SELECT email_verified FROM accounts WHERE id = $1',
      [accountId],
    );
    expect(rows[0].email_verified).toBe(true);
  });

  it('issues a 7-day revert token and emails the old address with the new one masked', async () => {
    const accountId = await createUser('revert-src@example.com');
    const a = await loginAgent('revert-src@example.com');

    sendMailMock.mockClear();
    await a.patch('/api/me/email').send({ newEmail: 'zed-new@example.com', currentPassword: 'Password123!' });
    const confirmToken = extractToken(sendMailMock.mock.calls[0][0].html);

    sendMailMock.mockClear();
    const res = await a.get(`/api/me/email/confirm?token=${confirmToken}`);
    expect(res.status).toBe(200);

    const { rows } = await pool.query<{ old_email: string; new_email: string; used_at: Date | null; days: number }>(
      `SELECT old_email, new_email, used_at,
              EXTRACT(EPOCH FROM (expires_at - NOW())) / 86400 AS days
         FROM email_revert_tokens WHERE account_id = $1`,
      [accountId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].old_email).toBe('revert-src@example.com');
    expect(rows[0].new_email).toBe('zed-new@example.com');
    expect(rows[0].used_at).toBeNull();
    expect(Number(rows[0].days)).toBeGreaterThan(6.9);
    expect(Number(rows[0].days)).toBeLessThanOrEqual(7);

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const mail = sendMailMock.mock.calls[0][0];
    expect(mail.to).toBe('revert-src@example.com');
    expect(mail.subject).toMatch(/email address was changed/i);
    expect(mail.text).toContain('z•••@example.com');
    expect(mail.text).not.toContain('zed-new');
    expect(mail.text).toMatch(/\/account\/email\/revert\?token=[a-f0-9]{64}/);
  });

  it('still confirms when the old-address notice fails to send', async () => {
    await createUser('revert-mailfail@example.com');
    const a = await loginAgent('revert-mailfail@example.com');
    sendMailMock.mockClear();
    await a.patch('/api/me/email').send({ newEmail: 'revert-mailfail-new@example.com', currentPassword: 'Password123!' });
    const confirmToken = extractToken(sendMailMock.mock.calls[0][0].html);

    sendMailMock.mockRejectedValueOnce(new Error('SMTP down'));
    const res = await a.get(`/api/me/email/confirm?token=${confirmToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.email).toBe('revert-mailfail-new@example.com');
  });
});

// ── Data export ───────────────────────────────────────────────────────────────

describe('/api/me/export', () => {
  let agent: ReturnType<typeof request.agent>;
  let accountId: number;

  async function insertJob(
    status: string,
    opts: { expiresInDays?: number; requestedMinutesAgo?: number; account?: number } = {},
  ): Promise<number> {
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO data_export_jobs (account_id, status, requested_at, expires_at)
       VALUES ($1, $2, NOW() - ($3::text || ' minutes')::interval,
               CASE WHEN $4::int IS NULL THEN NULL ELSE NOW() + ($4::text || ' days')::interval END)
       RETURNING id`,
      [opts.account ?? accountId, status, opts.requestedMinutesAgo ?? 0, opts.expiresInDays ?? null],
    );
    return rows[0].id;
  }

  beforeAll(async () => {
    accountId = await createUser('me-export@example.com');
    agent = await loginAgent('me-export@example.com');
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM data_export_jobs WHERE account_id = $1', [accountId]);
    processExportJobMock.mockClear();
    presignMock.mockReset().mockResolvedValue('https://signed.example.com/export.zip?sig=abc');
    exportsBucketMock.mockReset().mockReturnValue('test-exports');
  });

  it('POST inserts a pending job and returns 202 with its id', async () => {
    const res = await agent.post('/api/me/export');
    expect(res.status).toBe(202);
    expect(res.body.data.status).toBe('pending');
    expect(typeof res.body.data.jobId).toBe('number');

    const { rows } = await pool.query(
      'SELECT account_id, status FROM data_export_jobs WHERE id = $1',
      [res.body.data.jobId],
    );
    expect(rows[0]).toEqual({ account_id: accountId, status: 'pending' });
    expect(processExportJobMock).toHaveBeenCalledWith(res.body.data.jobId);
  });

  it('a free account can request an export', async () => {
    await pool.query("UPDATE accounts SET subscription_tier = 'free' WHERE id = $1", [accountId]);
    const { rows } = await pool.query('SELECT subscription_tier FROM accounts WHERE id = $1', [accountId]);
    expect(rows[0].subscription_tier).toBe('free');

    const res = await agent.post('/api/me/export');
    expect(res.status).toBe(202);
    expect(processExportJobMock).toHaveBeenCalledWith(res.body.data.jobId);
  });

  it('POST returns 409 while a job is pending', async () => {
    await insertJob('pending');
    const res = await agent.post('/api/me/export');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('An export is already in progress.');
    expect(processExportJobMock).not.toHaveBeenCalled();
  });

  it('POST returns 409 while a job is processing', async () => {
    await insertJob('processing');
    const res = await agent.post('/api/me/export');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('An export is already in progress.');
  });

  it('POST returns the existing download for an unexpired complete job', async () => {
    await insertJob('complete', { expiresInDays: 3 });
    const res = await agent.post('/api/me/export');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('complete');
    expect(res.body.data.downloadUrl).toBe('/api/me/export/download');
    expect(res.body.data.expiresAt).toBeTruthy();
    expect(processExportJobMock).not.toHaveBeenCalled();

    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM data_export_jobs WHERE account_id = $1',
      [accountId],
    );
    expect(rows[0].n).toBe(1);
  });

  it('POST creates a new job once the complete job has expired', async () => {
    const oldId = await insertJob('complete', { expiresInDays: -1 });
    const res = await agent.post('/api/me/export');
    expect(res.status).toBe(202);
    expect(res.body.data.jobId).not.toBe(oldId);
    expect(processExportJobMock).toHaveBeenCalledWith(res.body.data.jobId);
  });

  it('GET returns 404 when no export was requested', async () => {
    const res = await agent.get('/api/me/export');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('No export requested.');
  });

  it('GET returns the latest job', async () => {
    await insertJob('failed', { requestedMinutesAgo: 60 });
    const latestId = await insertJob('complete', { expiresInDays: 7 });

    const res = await agent.get('/api/me/export');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      jobId: latestId,
      status: 'complete',
      downloadUrl: '/api/me/export/download',
      expired: false,
    });
    expect(res.body.data.requestedAt).toBeTruthy();
    expect(res.body.data.expiresAt).toBeTruthy();
  });

  it('GET marks a complete job past expires_at as expired with no download URL', async () => {
    await insertJob('complete', { expiresInDays: -1 });
    const res = await agent.get('/api/me/export');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('complete');
    expect(res.body.data.expired).toBe(true);
    expect(res.body.data.downloadUrl).toBeNull();
  });

  async function jobStatus(id: number): Promise<string> {
    const { rows } = await pool.query<{ status: string }>(
      'SELECT status FROM data_export_jobs WHERE id = $1',
      [id],
    );
    return rows[0].status;
  }

  it.each(['processing', 'pending'])(
    'POST fails a %s job older than 15 minutes and queues a new one',
    async (status) => {
      const staleId = await insertJob(status, { requestedMinutesAgo: 16 });

      const res = await agent.post('/api/me/export');
      expect(res.status).toBe(202);
      expect(res.body.data.jobId).not.toBe(staleId);

      expect(await jobStatus(staleId)).toBe('failed');
      expect(await jobStatus(res.body.data.jobId)).toBe('pending');
    },
  );

  it('POST still returns 409 for a processing job younger than 15 minutes', async () => {
    const jobId = await insertJob('processing', { requestedMinutesAgo: 14 });

    const res = await agent.post('/api/me/export');
    expect(res.status).toBe(409);
    expect(await jobStatus(jobId)).toBe('processing');
  });

  it('GET reports a stale processing job as failed', async () => {
    const jobId = await insertJob('processing', { requestedMinutesAgo: 16 });

    const res = await agent.get('/api/me/export');
    expect(res.status).toBe(200);
    expect(res.body.data.jobId).toBe(jobId);
    expect(res.body.data.status).toBe('failed');
  });

  it("does not touch another account's stale job", async () => {
    const otherId = await createUser('me-export-other@example.com');
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO data_export_jobs (account_id, status, requested_at)
       VALUES ($1, 'processing', NOW() - INTERVAL '16 minutes')
       RETURNING id`,
      [otherId],
    );
    const otherJobId = rows[0].id;

    expect((await agent.get('/api/me/export')).status).toBe(404);
    expect((await agent.post('/api/me/export')).status).toBe(202);
    expect(await jobStatus(otherJobId)).toBe('processing');

    await pool.query('DELETE FROM accounts WHERE id = $1', [otherId]);
  });

  it('requires an account session', async () => {
    const guest = request.agent(app);
    await guest.post('/api/auth/guest');
    expect((await guest.post('/api/me/export')).status).toBe(401);
    expect((await guest.get('/api/me/export')).status).toBe(401);
    expect((await guest.get('/api/me/export/download')).status).toBe(401);
  });

  it.each(['pending', 'processing', 'failed'])('GET returns no download link for a %s job', async (status) => {
    await insertJob(status);
    const res = await agent.get('/api/me/export');
    expect(res.status).toBe(200);
    expect(res.body.data.downloadUrl).toBeNull();
  });

  describe('GET /api/me/export/download', () => {
    it('redirects to a 5-minute signed link for the latest unexpired export', async () => {
      await insertJob('complete', { expiresInDays: 1, requestedMinutesAgo: 60 });
      const jobId = await insertJob('complete', { expiresInDays: 6 });

      const res = await agent.get('/api/me/export/download');
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('https://signed.example.com/export.zip?sig=abc');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(presignMock).toHaveBeenCalledWith(`exports/${accountId}/${jobId}.zip`, 300, 'test-exports');
    });

    it('returns 404 with no export', async () => {
      const res = await agent.get('/api/me/export/download');
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('No export available.');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(presignMock).not.toHaveBeenCalled();
    });

    it('returns 404 for an expired export', async () => {
      await insertJob('complete', { expiresInDays: -1 });
      expect((await agent.get('/api/me/export/download')).status).toBe(404);
    });

    it.each(['pending', 'processing', 'failed'])('returns 404 for a %s job', async (status) => {
      await insertJob(status);
      expect((await agent.get('/api/me/export/download')).status).toBe(404);
    });

    it("never signs another account's export", async () => {
      const otherId = await createUser('me-export-download-other@example.com');
      await insertJob('complete', { expiresInDays: 3, account: otherId });

      expect((await agent.get('/api/me/export/download')).status).toBe(404);
      expect(presignMock).not.toHaveBeenCalled();

      await pool.query('DELETE FROM accounts WHERE id = $1', [otherId]);
    });

    it('returns 503 when export storage is not configured', async () => {
      await insertJob('complete', { expiresInDays: 3 });
      exportsBucketMock.mockImplementation(() => {
        throw new Error('R2_EXPORTS_BUCKET_NAME is not set.');
      });
      const res = await agent.get('/api/me/export/download');
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('Export storage is not configured.');
    });

    it('returns 500 when signing fails for another reason', async () => {
      await insertJob('complete', { expiresInDays: 3 });
      presignMock.mockRejectedValueOnce(new Error('boom'));
      expect((await agent.get('/api/me/export/download')).status).toBe(500);
    });

    describe('with local storage', () => {
      const s3Config = getServerConfig();
      let dir: string;

      beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vernal-me-export-'));
        vi.stubEnv('MEDIA_DIR', dir);
        setServerConfigForTests({ ...s3Config, media: 'local' });
      });

      afterEach(async () => {
        setServerConfigForTests(s3Config);
        vi.unstubAllEnvs();
        await fs.rm(dir, { recursive: true, force: true });
      });

      it('streams the ZIP named for its completion date in the account zone (Pacific by default)', async () => {
        const jobId = await insertJob('complete', { expiresInDays: 3 });
        // 05:00 UTC on the 28th is still the 27th in Los Angeles.
        await pool.query(`UPDATE data_export_jobs SET completed_at = '2026-10-28T05:00:00Z' WHERE id = $1`, [jobId]);
        const file = path.join(dir, 'exports', 'exports', String(accountId), `${jobId}.zip`);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, 'zip-bytes');

        const res = await agent
          .get('/api/me/export/download')
          .buffer(true)
          .parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
          });
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toBe('application/zip');
        expect(res.headers['content-disposition']).toBe('attachment; filename="vernal-export-2026-10-27.zip"');
        expect(res.headers['cache-control']).toBe('no-store');
        expect((res.body as Buffer).toString()).toBe('zip-bytes');
        expect(presignMock).not.toHaveBeenCalled();
      });

      it('names the ZIP in the account zone when it is not Pacific', async () => {
        const jobId = await insertJob('complete', { expiresInDays: 3 });
        await pool.query(`UPDATE data_export_jobs SET completed_at = '2026-10-28T05:00:00Z' WHERE id = $1`, [jobId]);
        await pool.query(`UPDATE accounts SET time_zone = 'Europe/Paris' WHERE id = $1`, [accountId]);
        const file = path.join(dir, 'exports', 'exports', String(accountId), `${jobId}.zip`);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, 'zip-bytes');
        try {
          const res = await agent.get('/api/me/export/download').buffer(true).parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
          });
          expect(res.headers['content-disposition']).toBe('attachment; filename="vernal-export-2026-10-28.zip"');
        } finally {
          await pool.query(`UPDATE accounts SET time_zone = 'America/Los_Angeles' WHERE id = $1`, [accountId]);
        }
      });
    });
  });
});

describe('POST /api/me/verify-email/resend', () => {
  it('sends a new link for an unverified account, then rate-limits after 3 per hour', async () => {
    const email = 'resend@example.com';
    const accountId = await createUser(email);
    await pool.query('UPDATE accounts SET email_verified = false WHERE id = $1', [accountId]);
    const agent = await loginAgent(email);

    for (let i = 0; i < 3; i++) {
      sendMailMock.mockClear();
      const res = await agent.post('/api/me/verify-email/resend');
      expect(res.status).toBe(200);
      expect(res.body.data.sent).toBe(true);
      expect(sendMailMock).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
    }
    // The email explains verifying and carries a "This wasn't me" link with the same token.
    const notice =
      "Verifying keeps this account tied to you. Didn't sign up for Vernal? Use the 'This wasn't me' link below and we'll remove the account.";
    const { text, html } = sendMailMock.mock.calls[0][0];
    expect(text).toContain(notice);
    expect(html).toContain(`<p>${notice}</p>`);
    const token = text.match(/verify-email\?token=([a-f0-9]+)/)![1];
    expect(text).toMatch(/This wasn't me: \S+\/not-me\?token=[a-f0-9]+$/);
    expect(text.endsWith(`/not-me?token=${token}`)).toBe(true);
    expect(html).toContain(`/verify-email?token=${token}">`);
    expect(html).toContain(`/not-me?token=${token}">This wasn't me</a>`);
    expect(text).not.toContain('you can ignore this email');
    const { rows } = await pool.query(
      'SELECT 1 FROM email_verification_tokens WHERE account_id = $1 AND used_at IS NULL',
      [accountId],
    );
    expect(rows).toHaveLength(1);

    expect((await agent.post('/api/me/verify-email/resend')).status).toBe(429);
  });

  it('is a no-op for an already verified account', async () => {
    await createUser('resend-verified@example.com');
    const agent = await loginAgent('resend-verified@example.com');
    sendMailMock.mockClear();
    const res = await agent.post('/api/me/verify-email/resend');
    expect(res.status).toBe(200);
    expect(res.body.data.sent).toBe(false);
    expect(sendMailMock).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/me and cancel-deletion — Stripe renewal', () => {
  it('stops renewal before scheduling deletion', async () => {
    const id = await createUser('billing-delete@example.com');
    await pool.query("UPDATE accounts SET stripe_subscription_id = 'sub_del' WHERE id = $1", [id]);
    const agent = await loginAgent('billing-delete@example.com');
    stopRenewalMock.mockClear();

    const res = await agent.delete('/api/me');
    expect(res.status).toBe(204);
    expect(stopRenewalMock).toHaveBeenCalledWith('sub_del', id);
  });

  it('returns 502 and schedules nothing when Stripe fails', async () => {
    const id = await createUser('billing-delete-fail@example.com');
    await pool.query("UPDATE accounts SET stripe_subscription_id = 'sub_fail' WHERE id = $1", [id]);
    const agent = await loginAgent('billing-delete-fail@example.com');
    stopRenewalMock.mockRejectedValueOnce(new Error('stripe down'));

    const res = await agent.delete('/api/me');
    expect(res.status).toBe(502);
    const { rows } = await pool.query('SELECT deletion_scheduled_at FROM accounts WHERE id = $1', [id]);
    expect(rows[0].deletion_scheduled_at).toBeNull();
    expect((await agent.get('/api/me')).status).toBe(200);
  });

  it('does not call Stripe for accounts without a subscription', async () => {
    await createUser('billing-none@example.com');
    const agent = await loginAgent('billing-none@example.com');
    stopRenewalMock.mockClear();
    expect((await agent.delete('/api/me')).status).toBe(204);
    expect(stopRenewalMock).not.toHaveBeenCalled();
  });

  it('cancel-deletion resumes renewal; Stripe failure → 502 and deletion stays scheduled', async () => {
    const id = await createUser('billing-cancel@example.com');
    await pool.query(
      "UPDATE accounts SET stripe_subscription_id = 'sub_cancel', deletion_scheduled_at = NOW() WHERE id = $1",
      [id],
    );
    const agent = await loginAgent('billing-cancel@example.com');

    resumeRenewalMock.mockRejectedValueOnce(new Error('stripe down'));
    const failed = await agent.post('/api/me/cancel-deletion');
    expect(failed.status).toBe(502);
    const { rows: still } = await pool.query('SELECT deletion_scheduled_at FROM accounts WHERE id = $1', [id]);
    expect(still[0].deletion_scheduled_at).not.toBeNull();

    resumeRenewalMock.mockClear();
    const ok = await agent.post('/api/me/cancel-deletion');
    expect(ok.status).toBe(200);
    expect(resumeRenewalMock).toHaveBeenCalledWith('sub_cancel', id);
  });

  it('cancel-deletion does not touch Stripe when no deletion is scheduled', async () => {
    const id = await createUser('billing-cancel-idle@example.com');
    await pool.query("UPDATE accounts SET stripe_subscription_id = 'sub_idle' WHERE id = $1", [id]);
    const agent = await loginAgent('billing-cancel-idle@example.com');
    resumeRenewalMock.mockClear();
    expect((await agent.post('/api/me/cancel-deletion')).status).toBe(200);
    expect(resumeRenewalMock).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/me/email abuse limits', () => {
  it('rejects a second request to the same address within 10 minutes', async () => {
    await createUser('cooldown-a@example.com');
    const agent = await loginAgent('cooldown-a@example.com');
    expect((await agent.patch('/api/me/email').send({ newEmail: 'cooldown-target@example.com', currentPassword: 'Password123!' })).status).toBe(200);
    const res = await agent.patch('/api/me/email').send({ newEmail: 'cooldown-target@example.com', currentPassword: 'Password123!' });
    expect(res.status).toBe(429);
  });

  it('keeps the cooldown across accounts after a cancel', async () => {
    await createUser('cooldown-b1@example.com');
    await createUser('cooldown-b2@example.com');
    const a = await loginAgent('cooldown-b1@example.com');
    const b = await loginAgent('cooldown-b2@example.com');
    expect((await a.patch('/api/me/email').send({ newEmail: 'shared-target@example.com', currentPassword: 'Password123!' })).status).toBe(200);
    expect((await a.delete('/api/me/email')).status).toBe(200);
    expect((await b.patch('/api/me/email').send({ newEmail: 'shared-target@example.com', currentPassword: 'Password123!' })).status).toBe(429);
  });

  it('rejects a 4th request to one address within 24 hours', async () => {
    const accountId = await createUser('cooldown-c@example.com');
    await pool.query(
      `INSERT INTO email_change_tokens (account_id, token_hash, new_email, expires_at, created_at, used_at)
       SELECT $1, md5(random()::text || g::text), 'busy-target@example.com', NOW(), NOW() - INTERVAL '2 hours', NOW()
       FROM generate_series(1, 3) g`,
      [accountId],
    );
    const agent = await loginAgent('cooldown-c@example.com');
    expect((await agent.patch('/api/me/email').send({ newEmail: 'busy-target@example.com', currentPassword: 'Password123!' })).status).toBe(429);
  });

  it('a cancel marks the token used instead of deleting it', async () => {
    const accountId = await createUser('cooldown-d@example.com');
    const agent = await loginAgent('cooldown-d@example.com');
    await agent.patch('/api/me/email').send({ newEmail: 'kept-history@example.com', currentPassword: 'Password123!' });
    await agent.delete('/api/me/email');
    const { rows } = await pool.query<{ used_at: Date | null }>(
      'SELECT used_at FROM email_change_tokens WHERE account_id = $1',
      [accountId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].used_at).not.toBeNull();
  });

  describe('per-account limiter', () => {
    beforeEach(() => {
      process.env.ENFORCE_RATE_LIMITS = 'true';
    });
    afterEach(() => {
      delete process.env.ENFORCE_RATE_LIMITS;
    });

    it('allows 3 requests per hour, then 429', async () => {
      await createUser('limit-e@example.com');
      const agent = await loginAgent('limit-e@example.com');
      for (let i = 1; i <= 3; i++) {
        expect((await agent.patch('/api/me/email').send({ newEmail: `limit-e-${i}@example.com`, currentPassword: 'Password123!' })).status).toBe(200);
      }
      expect((await agent.patch('/api/me/email').send({ newEmail: 'limit-e-4@example.com', currentPassword: 'Password123!' })).status).toBe(429);
    });
  });
});

// ── Text caps ────────────────────────────────────────────────────────────────

describe('PATCH /api/me — zone length', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeAll(async () => {
    await createUser('me-zone-cap@example.com');
    agent = await loginAgent('me-zone-cap@example.com');
  });

  it('accepts a 10-character zone and rejects 11', async () => {
    const ok = await agent.patch('/api/me').send({ zone: 'a'.repeat(10) });
    expect(ok.status).toBe(200);
    const res = await agent.patch('/api/me').send({ zone: 'a'.repeat(11) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('zone must be 10 characters or fewer');
  });

  it('blank zone is still rejected', async () => {
    const res = await agent.patch('/api/me').send({ zone: '  ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/zone/);
  });
});

// ── Phase 64: owner events (digest only, no alert) ───────────────────────────

describe('owner events from /api/me', () => {
  const kinds = async () => {
    const { rows } = await pool.query<{ kind: string }>('SELECT kind FROM owner_events ORDER BY id');
    return rows.map((r) => r.kind);
  };

  beforeEach(async () => {
    await pool.query('TRUNCATE owner_events');
    sendMailMock.mockClear();
  });

  it('records deletion_scheduled once, however many times DELETE is called', async () => {
    const id = await createUser('oe-delete@example.com');
    const first = await loginAgent('oe-delete@example.com');
    expect((await first.delete('/api/me')).status).toBe(204);
    const touched = async () =>
      (await pool.query<{ t: Date }>('SELECT updated_at AS t FROM accounts WHERE id = $1', [id])).rows[0].t;
    const before = await touched();
    const second = await loginAgent('oe-delete@example.com');
    expect((await second.delete('/api/me')).status).toBe(204);
    expect(await kinds()).toEqual(['deletion_scheduled']);
    // The repeat still bumps updated_at.
    expect((await touched()).getTime()).toBeGreaterThan(before.getTime());
  });

  it('records deletion_cancelled once when a scheduled deletion is cleared', async () => {
    const id = await createUser('oe-cancel@example.com');
    await pool.query('UPDATE accounts SET deletion_scheduled_at = NOW() WHERE id = $1', [id]);
    const agent = await loginAgent('oe-cancel@example.com');
    expect((await agent.post('/api/me/cancel-deletion')).status).toBe(200);
    expect((await agent.post('/api/me/cancel-deletion')).status).toBe(200);
    expect(await kinds()).toEqual(['deletion_cancelled']);
  });

  it('records nothing when cancelling with nothing scheduled, and still answers 200', async () => {
    await createUser('oe-cancel-none@example.com');
    const agent = await loginAgent('oe-cancel-none@example.com');
    const res = await agent.post('/api/me/cancel-deletion');
    expect(res.status).toBe(200);
    expect(res.body.data.deletionScheduledAt).toBeNull();
    expect(await kinds()).toEqual([]);
  });

  it('records beta_terms_accepted once, and not for a re-acceptance after a version change', async () => {
    const id = await createUser('oe-beta@example.com');
    const agent = await loginAgent('oe-beta@example.com');
    expect((await agent.post('/api/me/beta-terms').send({ accept: true })).status).toBe(204);
    expect((await agent.post('/api/me/beta-terms').send({ accept: true })).status).toBe(204);
    expect(await kinds()).toEqual(['beta_terms_accepted']);

    await pool.query("UPDATE accounts SET beta_terms_version = 'old' WHERE id = $1", [id]);
    expect((await agent.post('/api/me/beta-terms').send({ accept: true })).status).toBe(204);
    expect(await kinds()).toEqual(['beta_terms_accepted']);
  });

  it('keeps personal data out of owner_events and sends no owner alert', async () => {
    const email = 'oe-privacy@example.com';
    await createUser(email);
    process.env.ALERT_EMAIL_TO = 'owner@example.com';
    try {
      const agent = await loginAgent(email);
      sendMailMock.mockClear();
      expect((await agent.post('/api/me/beta-terms').send({ accept: true })).status).toBe(204);
      expect((await agent.delete('/api/me')).status).toBe(204);
      expect(sendMailMock).not.toHaveBeenCalled();
      const again = await loginAgent(email);
      sendMailMock.mockClear();
      expect((await again.post('/api/me/cancel-deletion')).status).toBe(200);
    } finally {
      process.env.ALERT_EMAIL_TO = '';
    }

    const { rows } = await pool.query('SELECT * FROM owner_events');
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(['id', 'kind', 'occurred_at']);
    expect(JSON.stringify(rows)).not.toContain(email);
    expect(sendMailMock).not.toHaveBeenCalled();
    expect(JSON.stringify(sendMailMock.mock.calls)).not.toContain(email);
  });
});
