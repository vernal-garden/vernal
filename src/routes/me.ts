import { Router } from 'express';
import bcrypt from 'bcrypt';
import { db } from '../lib/db';
import { effectiveTier } from '../lib/tier';
import { BETA_TERMS_VERSION, TERMS_VERSION } from '../lib/legal';
import { getBetaSettings, betaAccessApplies, isUsStateCode, OUTSIDE_US, type BetaSettings } from '../lib/beta';
import { lifetimeStateAsk } from '../lib/lifetime';
import { requireAuth } from '../middleware/auth';
import { requireMail } from '../middleware/requireMail';
import { clearSessionCookie, makeSessionCookie, revokeAccountSessions, rotateLiveSessionToken } from '../lib/sessions';
import { generateRawToken, hashToken } from '../lib/tokens';
import { sendMail } from '../lib/mailer';
import { sendVerificationEmail } from '../lib/emailVerification';
import { sendEmailChangedNotice, sendPasswordChangedNotice } from '../lib/accountSecurity';
import { verificationResendLimiter, emailChangeLimiter, passwordChangeLimiter, writeLimiter, locationChangeLimiter } from '../middleware/rateLimiters';
import { logger } from '../lib/logger';
import { canonicalTimeZone, todayIn } from '../lib/season';
import { isValidEmail, textField } from '../lib/validation';
import { stopRenewal, resumeRenewal } from '../lib/billing';
import { processExportJob, exportKey } from '../lib/exportWorker';
import { storage, isStorageConfigError } from '../lib/storage';
import { invalidateMetrics } from '../lib/metricsCache';
import { queueSessionGardens, drainSoon } from '../lib/r2Cleanup';
import { recordOwnerEvent } from '../lib/ownerAlerts';
import { isOfficialOperator } from '../lib/serverConfig';

const router = Router();
router.use(requireAuth);

const BCRYPT_ROUNDS = parseInt(process.env.BCRYPT_ROUNDS ?? '12', 10);

// Fields that may never be updated via PATCH /api/me
const REJECTED_PATCH_FIELDS = new Set(['onboardingCompletedAt', 'email', 'role', 'subscriptionTier']);

interface AccountRow {
  id: string;
  email: string | null;
  pending_email: string | null;
  display_name: string | null;
  avatar_url: string | null;
  email_verified: boolean;
  zone: string;
  zone_location_label: string;
  last_spring_frost_date: string | null;
  first_fall_frost_date: string | null;
  role: string;
  subscription_tier: string;
  beta_participant_at: Date | null;
  residence_state: string | null;
  residence_state_confirmed_at: Date | null;
  preferences: Record<string, unknown>;
  time_zone: string;
  deletion_scheduled_at: string | null;
  supporter_prompt_shown: boolean;
  is_password_account: boolean;
  created_at: string;
  updated_at: string;
}

const ACCOUNT_SELECT = `
  id::text, email, pending_email, display_name, avatar_url, email_verified, zone,
  zone_location_label, last_spring_frost_date::text, first_fall_frost_date::text,
  role, subscription_tier, beta_participant_at, residence_state, residence_state_confirmed_at, preferences, time_zone, deletion_scheduled_at, supporter_prompt_shown,
  (password_hash IS NOT NULL) AS is_password_account, created_at, updated_at
`;

function formatAccount(row: AccountRow, beta: BetaSettings) {
  // The state record is for beta testers only; a stored value is hidden from anyone else.
  const participant = row.beta_participant_at !== null;
  return {
    id: row.id,
    email: row.email,
    pendingEmail: row.pending_email,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    emailVerified: row.email_verified,
    zone: row.zone,
    zoneLocationLabel: row.zone_location_label,
    lastSpringFrostDate: row.last_spring_frost_date,
    firstFallFrostDate: row.first_fall_frost_date,
    role: row.role,
    subscriptionTier: effectiveTier(
      row.subscription_tier as 'free' | 'supporter',
      betaAccessApplies(row.beta_participant_at, beta),
    ),
    residenceState: participant ? row.residence_state : null,
    residenceStateConfirmedAt: participant ? row.residence_state_confirmed_at : null,
    preferences: row.preferences ?? {},
    timeZone: row.time_zone,
    deletionScheduledAt: row.deletion_scheduled_at,
    supporterPromptShown: row.supporter_prompt_shown,
    isPasswordAccount: row.is_password_account,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// The account as GET and PATCH return it, so the two responses can't drift.
async function accountResponse(row: AccountRow) {
  // The ask is extra: if its query fails, /me still answers, without the ask.
  let ask = false;
  try {
    ask = await lifetimeStateAsk(Number(row.id), row.beta_participant_at);
  } catch (err) {
    logger.error('lifetimeStateAsk failed', err, { accountId: row.id });
  }
  return {
    ...formatAccount(row, await getBetaSettings()),
    lifetimeStateAsk: ask,
  };
}

// GET /api/me
router.get('/', async (req, res) => {
  try {
    const accountId = req.session!.account!.id;
    const { rows } = await db.query<AccountRow>(
      `SELECT ${ACCOUNT_SELECT} FROM accounts WHERE id = $1`,
      [accountId],
    );
    if (rows.length === 0) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Account not found' });
    }
    res.json({ data: await accountResponse(rows[0]) });
  } catch (err) {
    logger.error('GET /me failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /api/me
// Updatable: displayName, zone, zoneLocationLabel, lastSpringFrostDate, firstFallFrostDate, timeZone.
// Sending onboardingCompletedAt, email, role, or subscriptionTier yields 400.
// zone and zoneLocationLabel are NOT NULL — blank/empty values are rejected.
router.patch('/', writeLimiter, locationChangeLimiter, async (req, res) => {
  const body = req.body as Record<string, unknown>;

  for (const field of REJECTED_PATCH_FIELDS) {
    if (field in body) {
      return res.status(400).json({ error: `${field} is not updatable` });
    }
  }

  const { displayName, zone, zoneLocationLabel, lastSpringFrostDate, firstFallFrostDate, timeZone } = body;

  const updates: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (displayName !== undefined) {
    const trimmedName = typeof displayName === 'string' ? displayName.trim() : '';
    if (trimmedName.length === 0) {
      return res.status(400).json({ error: 'displayName cannot be blank' });
    }
    if (trimmedName.length > 60) {
      return res.status(400).json({ error: 'displayName must be 60 characters or fewer' });
    }
    updates.push(`display_name = $${idx++}`);
    values.push(trimmedName);
  }

  if (zone !== undefined) {
    const zoneRes = textField(zone, { field: 'zone', max: 10, required: true });
    if (!zoneRes.ok) {
      return res.status(400).json({
        error: zoneRes.error.endsWith('is required') ? 'zone cannot be blank' : zoneRes.error,
      });
    }
    updates.push(`zone = $${idx++}`);
    values.push(zoneRes.value);
  }

  if (zoneLocationLabel !== undefined) {
    if (typeof zoneLocationLabel !== 'string' || zoneLocationLabel.trim().length === 0) {
      return res.status(400).json({ error: 'zoneLocationLabel cannot be blank' });
    }
    if (zoneLocationLabel.trim().length > 80) {
      return res.status(400).json({ error: 'zoneLocationLabel must be 80 characters or fewer' });
    }
    updates.push(`zone_location_label = $${idx++}`);
    values.push(zoneLocationLabel.trim());
  }

  if (lastSpringFrostDate !== undefined) {
    if (lastSpringFrostDate !== null) {
      if (
        typeof lastSpringFrostDate !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(lastSpringFrostDate)
      ) {
        return res
          .status(400)
          .json({ error: 'lastSpringFrostDate must be YYYY-MM-DD or null' });
      }
    }
    updates.push(`last_spring_frost_date = $${idx++}`);
    values.push(lastSpringFrostDate);
  }

  if (firstFallFrostDate !== undefined) {
    if (firstFallFrostDate !== null) {
      if (
        typeof firstFallFrostDate !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(firstFallFrostDate)
      ) {
        return res
          .status(400)
          .json({ error: 'firstFallFrostDate must be YYYY-MM-DD or null' });
      }
    }
    updates.push(`first_fall_frost_date = $${idx++}`);
    values.push(firstFallFrostDate);
  }

  if (timeZone !== undefined) {
    // Stored in its current IANA form: Postgres may not know a legacy name.
    const canonical = canonicalTimeZone(timeZone);
    if (canonical === null) {
      return res.status(400).json({ error: 'timeZone must be a valid IANA time zone' });
    }
    // A zone the user picked is never overwritten by the browser's automatic one.
    updates.push(`time_zone = $${idx++}`, `time_zone_set_by_user = true`);
    values.push(canonical);
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'No fields to update' });
  }

  updates.push(`updated_at = NOW()`);
  values.push(req.session!.account!.id);

  try {
    const { rows } = await db.query<AccountRow>(
      `UPDATE accounts SET ${updates.join(', ')} WHERE id = $${idx} RETURNING ${ACCOUNT_SELECT}`,
      values,
    );
    if (rows.length === 0) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Account not found' });
    }
    // Location and frost dates feed the metrics dashboard.
    invalidateMetrics(req.session!.account!.id);
    res.json({ data: await accountResponse(rows[0]) });
  } catch (err) {
    logger.error('PATCH /me failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Preferences the client may set, with a validator each. Unknown keys are
// rejected so the column can't be used as free-form storage.
const PREFERENCE_VALIDATORS: Record<string, (v: unknown) => boolean> = {
  units: (v) => v === 'imperial' || v === 'metric',
};

// PATCH /api/me/preferences
// Merges the body object into the stored preferences JSONB using jsonb_strip_nulls + ||.
// A null value for a key removes that key from the stored object.
router.patch('/preferences', writeLimiter, async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Body must be a JSON object' });
  }
  const entries = Object.entries(body as Record<string, unknown>);
  if (entries.length === 0) {
    return res.status(400).json({ error: 'No preferences to update' });
  }
  for (const [key, value] of entries) {
    const validate = Object.hasOwn(PREFERENCE_VALIDATORS, key) ? PREFERENCE_VALIDATORS[key] : undefined;
    if (!validate) return res.status(400).json({ error: `Unknown preference: ${key}` });
    if (value !== null && !validate(value)) {
      return res.status(400).json({ error: `Invalid value for ${key}` });
    }
  }

  try {
    const { rows } = await db.query<{ preferences: Record<string, unknown> }>(
      `UPDATE accounts
       SET preferences = jsonb_strip_nulls(COALESCE(preferences, '{}') || $1::jsonb),
           updated_at = NOW()
       WHERE id = $2
       RETURNING preferences`,
      [JSON.stringify(body), req.session!.account!.id],
    );
    if (rows.length === 0) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Account not found' });
    }
    // preferences.units feeds the metrics dashboard's weather block.
    invalidateMetrics(req.session!.account!.id);
    res.json({ data: { preferences: rows[0].preferences } });
  } catch (err) {
    logger.error('PATCH /me/preferences failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /api/me/password
router.patch('/password', passwordChangeLimiter, async (req, res) => {
  const { currentPassword, newPassword } = req.body as {
    currentPassword?: unknown;
    newPassword?: unknown;
  };

  if (!currentPassword || typeof currentPassword !== 'string') {
    return res.status(400).json({ error: 'currentPassword is required' });
  }
  if (!newPassword || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'newPassword is required' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'newPassword must be at least 8 characters' });
  }

  const accountId = req.session!.account!.id;
  const sessionToken = req.session!.token;

  try {
    const { rows } = await db.query<{ email: string | null; password_hash: string | null }>(
      'SELECT email, password_hash FROM accounts WHERE id = $1',
      [accountId],
    );

    if (rows.length === 0) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Account not found' });
    }

    if (!rows[0].password_hash) {
      return res
        .status(400)
        .json({ error: 'This account uses OAuth login and does not have a password' });
    }

    const match = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!match) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const newHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    let rotated: { signedToken: string; expiresAt: Date } | null;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Re-check under a lock: a reset or another change may have committed
      // while bcrypt ran, and this request must not overwrite it.
      const { rows: current } = await client.query<{ password_hash: string | null }>(
        'SELECT password_hash FROM accounts WHERE id = $1 FOR UPDATE',
        [accountId],
      );
      if (current[0]?.password_hash !== rows[0].password_hash) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Current password is incorrect' });
      }
      await client.query(
        'UPDATE accounts SET password_hash = $1, updated_at = NOW() WHERE id = $2',
        [newHash, accountId],
      );
      // End every other session, then give this one a new token so a copied
      // cookie stops working too. Only a still-live session is rotated: one
      // revoked mid-request (e.g. by a reset) must not come back.
      await revokeAccountSessions(client, accountId, sessionToken);
      rotated = await rotateLiveSessionToken(client, sessionToken, accountId);
      if (!rotated) {
        await client.query('ROLLBACK');
        clearSessionCookie(res);
        return res.status(401).json({ error: 'Session expired' });
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    makeSessionCookie(rotated.signedToken, rotated.expiresAt, res);
    res.json({ data: { message: 'Password updated' } });
    if (rows[0].email) await sendPasswordChangedNotice(rows[0].email);
  } catch (err) {
    logger.error('PATCH /me/password failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /api/me/email
// Starts an email change: stores a hashed confirmation token and emails the
// raw token to the new address. The account's email column is untouched
// until GET /email/confirm succeeds. Requires the current password.
router.patch('/email', requireMail, emailChangeLimiter, async (req, res) => {
  const { newEmail, currentPassword } = req.body as { newEmail?: unknown; currentPassword?: unknown };
  const accountId = req.session!.account!.id;

  if (!isValidEmail(newEmail)) {
    return res.status(400).json({ error: 'Invalid email address.' });
  }
  if (!currentPassword || typeof currentPassword !== 'string') {
    return res.status(400).json({ error: 'currentPassword is required' });
  }
  const normalizedEmail = newEmail.toLowerCase();

  try {
    const { rows } = await db.query<{ email: string; password_hash: string | null }>(
      'SELECT email, password_hash FROM accounts WHERE id = $1',
      [accountId],
    );
    if (rows.length === 0) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Account not found' });
    }

    if (!rows[0].password_hash) {
      return res
        .status(400)
        .json({ error: 'Email change is not available for accounts using OAuth sign-in.' });
    }

    // Checked before the in-use test below, so a stolen session cookie alone
    // can't probe which addresses have accounts.
    const match = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!match) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    if (normalizedEmail === rows[0].email.toLowerCase()) {
      return res.status(400).json({ error: 'New email is the same as your current email.' });
    }

    const { rows: conflicting } = await db.query(
      'SELECT id FROM accounts WHERE (email = $1 OR pending_email = $1) AND id <> $2',
      [normalizedEmail, accountId],
    );
    if (conflicting.length > 0) {
      return res.status(409).json({ error: 'That email address is already in use.' });
    }

    // Per-recipient cooldown across all accounts, so many accounts can't be
    // used to flood one inbox. Tokens are never deleted here (only marked
    // used), so created_at keeps the full history.
    const { rows: recent } = await db.query<{ last10m: number; last24h: number }>(
      `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '10 minutes')::int AS last10m,
              COUNT(*)::int AS last24h
         FROM email_change_tokens
        WHERE new_email = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
      [normalizedEmail],
    );
    if (recent[0].last10m > 0 || recent[0].last24h >= 3) {
      return res.status(429).json({ error: 'Too many requests for that address — please try again later' });
    }

    const rawToken = generateRawToken();
    const tokenHash = hashToken(rawToken);

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Invalidate earlier links by marking them used; keeping the rows
      // preserves the history the cooldown above counts.
      await client.query(
        'UPDATE email_change_tokens SET used_at = NOW() WHERE account_id = $1 AND used_at IS NULL',
        [accountId],
      );
      await client.query(
        `INSERT INTO email_change_tokens (account_id, token_hash, new_email, expires_at)
         VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')`,
        [accountId, tokenHash, normalizedEmail],
      );
      await client.query(
        'UPDATE accounts SET pending_email = $1, updated_at = NOW() WHERE id = $2',
        [normalizedEmail, accountId],
      );
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    const confirmUrl = `${process.env.FRONTEND_URL ?? 'http://localhost:5173'}/account/email/confirm?token=${rawToken}`;
    await sendMail({
      to: normalizedEmail,
      subject: 'Confirm your new email address',
      text: `Someone requested a change to the email address on your Vernal account.\n\nClick the link below to confirm. It expires in 24 hours.\n\n${confirmUrl}\n\nIf you did not request this, you can safely ignore this email.`,
      html: `<p>Someone requested a change to the email address on your Vernal account.</p><p>Click the link below to confirm. It expires in 24 hours.</p><p><a href="${confirmUrl}">${confirmUrl}</a></p><p>If you did not request this, you can safely ignore this email.</p>`,
    });

    res.json({ data: { pendingEmail: normalizedEmail } });
  } catch (err) {
    logger.error('PATCH /me/email failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/me/email
// Cancels an in-flight email change.
router.delete('/email', writeLimiter, async (req, res) => {
  const accountId = req.session!.account!.id;

  try {
    await db.query(
      'UPDATE accounts SET pending_email = NULL, updated_at = NOW() WHERE id = $1',
      [accountId],
    );
    await db.query(
      'UPDATE email_change_tokens SET used_at = NOW() WHERE account_id = $1 AND used_at IS NULL',
      [accountId],
    );
    res.json({ data: { pendingEmail: null } });
  } catch (err) {
    logger.error('DELETE /me/email failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/me/verify-email/resend
// Sends a fresh verification link. No-op once verified.
router.post('/verify-email/resend', requireMail, verificationResendLimiter, async (req, res) => {
  const accountId = req.session!.account!.id;

  try {
    const { rows } = await db.query<{ email: string | null; email_verified: boolean }>(
      'SELECT email, email_verified FROM accounts WHERE id = $1',
      [accountId],
    );
    if (rows.length === 0) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Account not found' });
    }
    if (rows[0].email_verified || !rows[0].email) {
      return res.json({ data: { sent: false } });
    }
    await sendVerificationEmail(accountId, rows[0].email);
    res.json({ data: { sent: true } });
  } catch (err) {
    logger.error('POST /me/verify-email/resend failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/me/email/confirm
// Completes an email change. The token must belong to the currently
// authenticated account — this prevents a leaked/shared confirmation link
// from being redeemed onto a different, attacker-controlled account.
router.get('/email/confirm', async (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : undefined;
  const accountId = req.session!.account!.id;

  if (!token) {
    return res.status(400).json({ error: 'Token is required.' });
  }

  const invalidError = { error: 'This confirmation link is invalid or has expired.' };

  try {
    const tokenHash = hashToken(token);
    const { rows } = await db.query<{
      id: number;
      account_id: number;
      new_email: string;
    }>(
      `SELECT id, account_id, new_email FROM email_change_tokens
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()`,
      [tokenHash],
    );

    if (rows.length === 0 || rows[0].account_id !== accountId) {
      return res.status(400).json(invalidError);
    }
    const matchedToken = rows[0];

    const { rows: conflicting } = await db.query(
      'SELECT id FROM accounts WHERE email = $1 AND id <> $2',
      [matchedToken.new_email, accountId],
    );
    if (conflicting.length > 0) {
      return res.status(409).json({ error: 'That email address was taken before you could confirm.' });
    }

    const revertToken = generateRawToken();
    let oldEmail = '';

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Claim the token first so two concurrent confirmations can't both succeed.
      const claimed = await client.query(
        'UPDATE email_change_tokens SET used_at = NOW() WHERE id = $1 AND used_at IS NULL',
        [matchedToken.id],
      );
      if (claimed.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json(invalidError);
      }
      const { rows: before } = await client.query<{ email: string }>(
        'SELECT email FROM accounts WHERE id = $1 FOR UPDATE',
        [accountId],
      );
      oldEmail = before[0].email;
      // Clicking the link proves control of the new inbox.
      await client.query(
        `UPDATE accounts SET email = $1, pending_email = NULL, email_verified = true, updated_at = NOW()
         WHERE id = $2`,
        [matchedToken.new_email, accountId],
      );
      // Reset links sent to the old inbox must die when the email changes.
      await client.query(
        'DELETE FROM password_reset_tokens WHERE account_id = $1 AND used_at IS NULL',
        [accountId],
      );
      await revokeAccountSessions(client, accountId, req.session!.token);
      // The replaced address gets an undo link, in case whoever confirmed
      // this change wasn't the owner.
      await client.query(
        `INSERT INTO email_revert_tokens (account_id, token_hash, old_email, new_email, expires_at)
         VALUES ($1, $2, $3, $4, NOW() + INTERVAL '7 days')`,
        [accountId, hashToken(revertToken), oldEmail, matchedToken.new_email],
      );
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    res.json({ data: { email: matchedToken.new_email } });
    await sendEmailChangedNotice({ to: oldEmail, newEmail: matchedToken.new_email, rawToken: revertToken });
  } catch (err) {
    logger.error('GET /me/email/confirm failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/me
// Schedules account deletion by setting deletion_scheduled_at.
// Only an unscheduled account gets a date, so re-requesting does NOT reset the 30-day clock.
// The current session row is deleted and every other session is revoked; the
// data purge runs via the nightly job 30 days after deletion_scheduled_at.
router.delete('/', writeLimiter, async (req, res) => {
  const accountId = req.session!.account!.id;
  const sessionToken = req.session!.token;
  const sessionId = req.session!.id;

  try {
    // Stop renewal before scheduling anything: if Stripe can't be reached we
    // refuse, rather than leave a deleted account still being billed.
    const { rows: billingRows } = await db.query<{ stripe_subscription_id: string | null }>(
      'SELECT stripe_subscription_id FROM accounts WHERE id = $1',
      [accountId],
    );
    const subId = billingRows[0]?.stripe_subscription_id ?? null;
    if (subId) {
      try {
        // If the DB transaction below fails, renewal stays stopped with no
        // deletion scheduled. Accepted: a retry makes it consistent, and the
        // webhook surfaces "cancels on X" meanwhile.
        await stopRenewal(subId, accountId);
      } catch (err) {
        logger.error('Could not stop renewal for account deletion', err, { accountId });
        return res
          .status(502)
          .json({ error: "We couldn't stop your billing, so nothing was changed. Please try again." });
      }
    }

    const client = await db.connect();
    let queuedIds: number[] = [];
    try {
      await client.query('BEGIN');
      // Only the call that sets the date counts; a repeat keeps the clock and just touches updated_at.
      const scheduled = await client.query(
        `UPDATE accounts
         SET deletion_scheduled_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND deletion_scheduled_at IS NULL`,
        [accountId],
      );
      if (scheduled.rowCount === 1) {
        await recordOwnerEvent('deletion_scheduled', client);
      } else {
        await client.query('UPDATE accounts SET updated_at = NOW() WHERE id = $1', [accountId]);
      }
      // Every other device is signed out. Their rows are expired, not deleted,
      // so their unmerged guest gardens survive until the purge.
      await revokeAccountSessions(client, accountId, sessionToken);
      // The session's unmerged guest gardens would cascade away with its row.
      queuedIds = await queueSessionGardens(client, [sessionId]);
      await client.query('DELETE FROM guest_sessions WHERE token_hash = $1', [sessionToken]);
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
    drainSoon(queuedIds);
    clearSessionCookie(res);

    res.status(204).send();
  } catch (err) {
    logger.error('DELETE /me failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/me/cancel-deletion
// Clears deletion_scheduled_at. Idempotent — safe to call when nothing is scheduled.
router.post('/cancel-deletion', writeLimiter, async (req, res) => {
  const accountId = req.session!.account!.id;

  try {
    const { rows } = await db.query<{
      stripe_subscription_id: string | null;
      deletion_scheduled_at: string | null;
    }>('SELECT stripe_subscription_id, deletion_scheduled_at FROM accounts WHERE id = $1', [accountId]);
    const subId = rows[0]?.stripe_subscription_id ?? null;

    // Only resume renewal we turned off for a pending deletion; otherwise this
    // idempotent endpoint could undo a cancellation made in the Stripe portal.
    if (subId && rows[0]?.deletion_scheduled_at) {
      try {
        await resumeRenewal(subId, accountId);
      } catch (err) {
        logger.error('Could not resume renewal when cancelling deletion', err, { accountId });
        return res.status(502).json({
          error: "We couldn't restart your billing, so your account is still scheduled for deletion. Please try again.",
        });
      }
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const cleared = await client.query(
        'UPDATE accounts SET deletion_scheduled_at = NULL, updated_at = NOW() WHERE id = $1 AND deletion_scheduled_at IS NOT NULL',
        [accountId],
      );
      if (cleared.rowCount === 1) {
        await recordOwnerEvent('deletion_cancelled', client);
      } else {
        await client.query('UPDATE accounts SET updated_at = NOW() WHERE id = $1', [accountId]);
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
    res.json({ data: { deletionScheduledAt: null } });
  } catch (err) {
    logger.error('POST /me/cancel-deletion failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/me/terms
// Records acceptance of the current Terms, which lifts the hold after a claim.
// The body names the version shown (from GET /api/auth/session), so a screen
// left open across a Terms change can't accept text it never showed.
router.post('/terms', writeLimiter, async (req, res) => {
  // Accepting vernal.garden's Terms applies only on the official server.
  if (!isOfficialOperator()) return res.status(404).json({ error: 'Not found' });
  if (req.body?.accept !== true) {
    return res.status(400).json({ error: 'Accept the Terms to continue.', code: 'terms_required' });
  }
  if (req.body?.version !== TERMS_VERSION) {
    return res.status(409).json({ error: 'The Terms have changed. Please review them and try again.', code: 'terms_version_changed' });
  }
  const accountId = req.session!.account!.id;

  try {
    await db.query(
      'UPDATE accounts SET terms_version = $2, terms_accepted_at = NOW(), updated_at = NOW() WHERE id = $1',
      [accountId, TERMS_VERSION],
    );
    res.status(204).end();
  } catch (err) {
    logger.error('POST /me/terms failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/me/beta-terms
// Records acceptance of the current beta terms version. Idempotent.
router.post('/beta-terms', writeLimiter, async (req, res) => {
  if (req.body?.accept !== true) {
    return res.status(400).json({ error: 'Accept the beta terms to continue.', code: 'beta_terms_required' });
  }
  const accountId = req.session!.account!.id;

  try {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Lock the row so the "was it unset" read matches the update.
      const { rows: prev } = await client.query<{ beta_terms_accepted_at: Date | null }>(
        'SELECT beta_terms_accepted_at FROM accounts WHERE id = $1 FOR UPDATE',
        [accountId],
      );
      const updated = await client.query(
        'UPDATE accounts SET beta_terms_version = $2, beta_terms_accepted_at = NOW(), updated_at = NOW() WHERE id = $1 AND beta_terms_version IS DISTINCT FROM $2',
        [accountId, BETA_TERMS_VERSION],
      );
      // A re-acceptance after a terms change doesn't count; only the first set does.
      if (updated.rowCount === 1 && prev[0]?.beta_terms_accepted_at == null) {
        await recordOwnerEvent('beta_terms_accepted', client);
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
    res.status(204).end();
  } catch (err) {
    logger.error('POST /me/beta-terms failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/me/residence-state
// A beta tester's US state (or OUTSIDE_US), confirmed now. A later call replaces both.
router.put('/residence-state', writeLimiter, async (req, res) => {
  if (!req.session!.account!.betaParticipant) {
    return res.status(403).json({ error: 'Only beta testers can set this.' });
  }
  const state = req.body?.state;
  if (!isUsStateCode(state) && state !== OUTSIDE_US) {
    return res.status(400).json({ error: `state must be a two-letter US state code or ${OUTSIDE_US}` });
  }
  const accountId = req.session!.account!.id;

  try {
    await db.query(
      `UPDATE accounts SET residence_state = $2, residence_state_confirmed_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [accountId, state],
    );
    res.status(204).end();
  } catch (err) {
    logger.error('PUT /me/residence-state failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/me/supporter-prompt/shown
// Marks the one-time Supporter prompt as shown. One-way — idempotent, no unset endpoint.
router.post('/supporter-prompt/shown', writeLimiter, async (req, res) => {
  const accountId = req.session!.account!.id;

  try {
    await db.query(
      'UPDATE accounts SET supporter_prompt_shown = true, updated_at = NOW() WHERE id = $1',
      [accountId],
    );
    res.json({ data: { supporterPromptShown: true } });
  } catch (err) {
    logger.error('POST /me/supporter-prompt/shown failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// A pending/processing export older than this is assumed dead (server restart
// mid-job, or a crash before processExportJob ran) and is marked failed.
const EXPORT_STALE_MINUTES = 15;

// Where the client downloads a finished export. With S3 storage the route
// signs a fresh link on each request; no working link is ever stored or returned.
const EXPORT_DOWNLOAD_PATH = '/api/me/export/download';
const EXPORT_LINK_TTL_SECONDS = 300;

async function failStaleExportJobs(
  q: { query: typeof db.query },
  accountId: number,
): Promise<void> {
  const { rows } = await q.query<{ id: number }>(
    `UPDATE data_export_jobs SET status = 'failed'
     WHERE account_id = $1
       AND status IN ('pending', 'processing')
       AND requested_at < now() - make_interval(mins => $2)
     RETURNING id`,
    [accountId, EXPORT_STALE_MINUTES],
  );
  for (const { id } of rows) {
    logger.warn('Marked stale export job failed', { jobId: id, accountId });
  }
}

// POST /api/me/export
// Starts a data export. Returns the existing download while an unexpired
// export exists; otherwise queues a job and processes it in the background.
router.post('/export', writeLimiter, async (req, res) => {
  const accountId = req.session!.account!.id;

  try {
    let jobId: number;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Serialises concurrent requests from the same account so only one job is queued.
      await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
      await failStaleExportJobs(client, accountId);

      const { rows: active } = await client.query(
        `SELECT 1 FROM data_export_jobs
         WHERE account_id = $1 AND status IN ('pending', 'processing')
         LIMIT 1`,
        [accountId],
      );
      if (active.length > 0) {
        await client.query('COMMIT');
        return res.status(409).json({ error: 'An export is already in progress.' });
      }

      const { rows: ready } = await client.query<{ expires_at: Date }>(
        `SELECT expires_at FROM data_export_jobs
         WHERE account_id = $1 AND status = 'complete' AND expires_at > now()
         ORDER BY expires_at DESC
         LIMIT 1`,
        [accountId],
      );
      if (ready.length > 0) {
        await client.query('COMMIT');
        return res.status(200).json({
          data: {
            status: 'complete',
            downloadUrl: EXPORT_DOWNLOAD_PATH,
            expiresAt: ready[0].expires_at,
          },
        });
      }

      const { rows: inserted } = await client.query<{ id: number }>(
        `INSERT INTO data_export_jobs (account_id, status) VALUES ($1, 'pending') RETURNING id`,
        [accountId],
      );
      jobId = inserted[0].id;
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    // Deliberately not awaited — processExportJob never throws.
    void processExportJob(jobId);

    res.status(202).json({ data: { jobId, status: 'pending' } });
  } catch (err) {
    logger.error('POST /me/export failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/me/export
// The account's most recent export job.
router.get('/export', async (req, res) => {
  const accountId = req.session!.account!.id;

  try {
    await failStaleExportJobs(db, accountId);
    const { rows } = await db.query<{
      id: number;
      status: string;
      requested_at: Date;
      completed_at: Date | null;
      expires_at: Date | null;
      expired: boolean;
    }>(
      `SELECT id, status, requested_at, completed_at, expires_at,
              COALESCE(status = 'complete' AND expires_at <= now(), false) AS expired
       FROM data_export_jobs
       WHERE account_id = $1
       ORDER BY requested_at DESC, id DESC
       LIMIT 1`,
      [accountId],
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'No export requested.' });
    }

    const job = rows[0];
    res.json({
      data: {
        jobId: job.id,
        status: job.status,
        requestedAt: job.requested_at,
        completedAt: job.completed_at,
        downloadUrl: job.status === 'complete' && !job.expired ? EXPORT_DOWNLOAD_PATH : null,
        expiresAt: job.expires_at,
        expired: job.expired,
      },
    });
  } catch (err) {
    logger.error('GET /me/export failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/me/export/download
// The account's latest unexpired export: a redirect to a short-lived signed
// link (s3) or the ZIP itself (local), so it only ever reaches the signed-in owner.
router.get('/export/download', async (req, res) => {
  const accountId = req.session!.account!.id;
  res.set('Cache-Control', 'no-store');

  try {
    const { rows } = await db.query<{ id: number; completed_at: Date | null }>(
      `SELECT id, completed_at FROM data_export_jobs
       WHERE account_id = $1 AND status = 'complete' AND expires_at > now()
       ORDER BY expires_at DESC
       LIMIT 1`,
      [accountId],
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'No export available.' });
    }

    const filename = `vernal-export-${todayIn(req.timeZone, rows[0].completed_at ?? new Date())}.zip`;
    try {
      await storage().sendDownload(
        res,
        'exports',
        exportKey(accountId, rows[0].id),
        filename,
        EXPORT_LINK_TTL_SECONDS,
      );
    } catch (err) {
      if (isStorageConfigError(err) && !res.headersSent) {
        return res.status(503).json({ error: 'Export storage is not configured.' });
      }
      throw err;
    }
  } catch (err) {
    // A file that fails mid-stream has already sent its headers.
    if (res.headersSent) {
      logger.error('GET /me/export/download failed mid-response', err);
      return;
    }
    logger.error('GET /me/export/download failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
