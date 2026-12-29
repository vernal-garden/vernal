import { Router, type Response } from 'express';
import bcrypt from 'bcrypt';
import { db } from '../lib/db';
import { requireAdmin } from '../middleware/auth';
import { adminRoleChangeLimiter } from '../middleware/rateLimiters';
import { escapeLike, isNumericId, isValidEmail } from '../lib/validation';
import { betaProgramOnly, invalidateBetaSettings, readBetaSettings } from '../lib/beta';
import { listLifetimeRows } from '../lib/lifetime';
import { getServerConfig } from '../lib/serverConfig';
import { csvRow } from '../lib/csv';
import { logger } from '../lib/logger';
import { DEVICE_CLASSES } from './feedback';
import { recordAdminAction } from '../lib/adminAudit';
import { EVENT_KEYS, MICRO_FEEDBACK_TRIGGERS } from '../lib/eventKeys';
import { getRequestMetrics } from '../lib/requestMetrics';

const router = Router();
router.use(requireAdmin);

const ACCOUNT_LIST_COLUMNS = `
  id, email, display_name, role, subscription_tier, subscription_interval,
  subscription_period_end, last_active_at, created_at
`;

// ── GET /stats ───────────────────────────────────────────────────────────────

router.get('/stats', async (_req, res) => {
  try {
    const [accountsResult, subscriptionsResult] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*)::int                                                    AS total,
          COUNT(*) FILTER (WHERE created_at > now() - interval '30 days')::int
                                                                            AS new_last_30d,
          COUNT(*) FILTER (WHERE created_at > now() - interval '7 days')::int
                                                                            AS new_last_7d,
          COUNT(*) FILTER (WHERE last_active_at > now() - interval '30 days')::int
                                                                            AS active_last_30d
        FROM accounts
      `),
      db.query(`
        SELECT subscription_tier, COUNT(*)::int AS count
        FROM accounts
        GROUP BY subscription_tier
        ORDER BY count DESC
      `),
    ]);

    res.json({
      accounts: accountsResult.rows[0],
      subscriptions: subscriptionsResult.rows,
    });
  } catch (err) {
    logger.error('GET /admin/stats failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── GET /accounts ────────────────────────────────────────────────────────────

router.get('/accounts', async (req, res) => {
  try {
    if (req.query.email !== undefined && typeof req.query.email !== 'string') {
      res.status(400).json({ error: 'email must be given once' });
      return;
    }
    const email = queryString(req.query.email);

    if (email) {
      if (email.length > 100) {
        res.status(400).json({ error: 'email must be 100 characters or fewer' });
        return;
      }
      const result = await db.query(
        `SELECT ${ACCOUNT_LIST_COLUMNS} FROM accounts WHERE email ILIKE $1 ESCAPE '\\' ORDER BY created_at DESC LIMIT 20`,
        [`%${escapeLike(email)}%`],
      );
      res.json({ data: result.rows });
      return;
    }

    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = 50;
    const offset = (page - 1) * limit;

    const [dataResult, countResult] = await Promise.all([
      db.query(
        `SELECT ${ACCOUNT_LIST_COLUMNS} FROM accounts ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
        [limit, offset],
      ),
      db.query('SELECT COUNT(*)::int AS total FROM accounts'),
    ]);

    res.json({ data: dataResult.rows, page, total: countResult.rows[0].total });
  } catch (err) {
    logger.error('GET /admin/accounts failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── GET /accounts/:id ─────────────────────────────────────────────────────────

router.get('/accounts/:id', async (req, res) => {
  try {
    const rawId = req.params.id as string;
    if (!isNumericId(rawId)) {
      res.status(400).json({ error: 'Invalid id' });
      return;
    }
    const id = parseInt(rawId, 10);

    const [accountResult, gardenCountResult] = await Promise.all([
      db.query(
        `SELECT id, email, display_name, zone, zone_location_label, role,
                subscription_tier, stripe_customer_id, stripe_subscription_id,
                subscription_interval, subscription_period_end,
                subscription_cancelled_at, last_active_at, created_at, updated_at
         FROM accounts WHERE id = $1`,
        [id],
      ),
      db.query('SELECT COUNT(*)::int AS garden_count FROM gardens WHERE owner_id = $1', [id]),
    ]);

    if (accountResult.rows.length === 0) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    res.json({
      ...accountResult.rows[0],
      gardenCount: gardenCountResult.rows[0].garden_count,
    });
  } catch (err) {
    logger.error('GET /admin/accounts/:id failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ══ Phase 37 — admin dashboard API ═══════════════════════════════════════════

// Calendar boundaries (day / week / month buckets, "this month") are Pacific.
// A fixed constant — safe to inline into SQL.
// Owner-facing / program rule: stays Pacific (Phase 79).
const TZ = 'America/Los_Angeles';
const PAGE_SIZE = 50;
const MAX_PAGE = 100_000;
const PG_INT_MAX = 2_147_483_647;

// isNumericId plus an int4 range check, so an oversized id is a 400 rather
// than a Postgres "out of range" 500.
function parseIdParam(raw: unknown): number | null {
  if (!isNumericId(raw)) return null;
  const id = Number(raw);
  return id >= 1 && id <= PG_INT_MAX ? id : null;
}

// Query values can arrive as arrays (?a=1&a=2) — only plain strings count.
function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parsePage(value: unknown): number {
  const page = parseInt(queryString(value) ?? '', 10);
  return Number.isFinite(page) && page >= 1 ? Math.min(page, MAX_PAGE) : 1;
}

// Whitelist lookup that ignores inherited keys ('constructor', 'toString').
function lookup<T>(map: Record<string, T>, key: string | undefined): T | undefined {
  return key !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

function sendInvalidId(res: Response) {
  res.status(400).json({ error: 'Invalid id' });
}

function sendServerError(res: Response, label: string, err: unknown) {
  logger.error(`${label} failed`, err);
  res.status(500).json({ error: 'Internal server error' });
}

// ── PATCH /accounts/:id/tier ─────────────────────────────────────────────────

const TIERS = ['free', 'supporter'] as const;

router.patch('/accounts/:id/tier', async (req, res) => {
  const id = parseIdParam(req.params.id);
  if (id === null) return sendInvalidId(res);

  const { tier } = (req.body ?? {}) as { tier?: unknown };
  if (typeof tier !== 'string' || !(TIERS as readonly string[]).includes(tier)) {
    res.status(400).json({ error: 'tier must be one of: free, supporter' });
    return;
  }

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'PATCH /admin/accounts/:id/tier', err);
    return;
  }

  try {
    await client.query('BEGIN');
    const existing = await client.query<{ subscription_tier: string }>(
      'SELECT subscription_tier FROM accounts WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const oldTier = existing.rows[0].subscription_tier;
    if (oldTier === tier) {
      await client.query('ROLLBACK');
      res.json({ id, subscriptionTier: tier });
      return;
    }

    await client.query(
      'UPDATE accounts SET subscription_tier = $1, updated_at = NOW() WHERE id = $2',
      [tier, id],
    );
    await recordAdminAction(client, {
      adminId: req.session!.account!.id,
      action: 'account.tier',
      targetType: 'account',
      targetId: id,
      before: { tier: oldTier },
      after: { tier },
    });
    await client.query('COMMIT');

    logger.info('admin tier override', {
      targetAccountId: id,
      tier,
      adminId: req.session!.account!.id,
    });
    res.json({ id, subscriptionTier: tier });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'PATCH /admin/accounts/:id/tier', err);
  } finally {
    client.release();
  }
});

// ── PATCH /accounts/:id/role ─────────────────────────────────────────────────

const ROLES = ['user', 'admin'] as const;
const ADMIN_REAUTH_WINDOW_MS = 10 * 60 * 1000;

router.patch('/accounts/:id/role', adminRoleChangeLimiter, async (req, res) => {
  const id = parseIdParam(req.params.id);
  if (id === null) return sendInvalidId(res);

  const adminId = req.session!.account!.id;
  if (id === adminId) {
    res.status(403).json({ error: 'Cannot change your own role.' });
    return;
  }

  const { role } = (req.body ?? {}) as { role?: unknown };
  if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    res.status(400).json({ error: 'role must be one of: user, admin' });
    return;
  }

  const { currentPassword } = (req.body ?? {}) as { currentPassword?: unknown };

  let client;
  try {
    // Step-up: the admin's password, or a recent sign-in for OAuth-only admins.
    const me = await db.query<{ password_hash: string | null }>(
      'SELECT password_hash FROM accounts WHERE id = $1',
      [adminId],
    );
    const hash = me.rows[0]?.password_hash ?? null;
    if (hash) {
      if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
        res.status(400).json({ error: 'currentPassword is required' });
        return;
      }
      if (!(await bcrypt.compare(currentPassword, hash))) {
        res.status(403).json({ error: 'Current password is incorrect', code: 'password_incorrect' });
        return;
      }
    } else {
      const at = req.session!.authenticatedAt;
      if (!at || Date.now() - at.getTime() > ADMIN_REAUTH_WINDOW_MS) {
        res.status(403).json({ error: 'Sign in again to change roles', code: 'reauth_required' });
        return;
      }
    }
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'PATCH /admin/accounts/:id/role', err);
    return;
  }

  try {
    await client.query('BEGIN');
    // Lock every admin and the target in id order, so concurrent demotions
    // serialize and the count below can't go stale.
    const locked = await client.query<{ id: number; role: string; is_owner: boolean }>(
      `SELECT id, role, is_owner FROM accounts WHERE role = 'admin' OR id = $1 ORDER BY id FOR UPDATE`,
      [id],
    );
    const target = locked.rows.find((r) => Number(r.id) === id);
    const admins = locked.rows.filter((r) => r.role === 'admin');
    const actor = admins.find((r) => Number(r.id) === adminId);

    if (!target) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (target.is_owner) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: "The owner's role can't be changed here." });
      return;
    }
    if (target.role === role) {
      await client.query('ROLLBACK');
      res.json({ id, role });
      return;
    }
    if (target.role === 'admin' && admins.length <= 2 && !actor?.is_owner) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'At least two admins must remain.' });
      return;
    }
    // A concurrent request may have demoted the acting admin after
    // requireAdmin ran; re-check against the locked rows.
    if (!actor) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Admin access required' });
      return;
    }

    await client.query(
      'UPDATE accounts SET role = $1, updated_at = NOW() WHERE id = $2',
      [role, id],
    );
    await recordAdminAction(client, {
      adminId,
      action: 'account.role',
      targetType: 'account',
      targetId: id,
      before: { role: target.role },
      after: { role },
    });
    await client.query('COMMIT');

    logger.info('admin role change', { targetAccountId: id, role, adminId });
    res.json({ id, role });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'PATCH /admin/accounts/:id/role', err);
  } finally {
    client.release();
  }
});

// ── Seed DB ──────────────────────────────────────────────────────────────────

const UNRESOLVED = `('new', 'under_review')`;

router.get('/seeds/summary', async (_req, res) => {
  try {
    const [seedsResult, moderationResult] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*)::int                                           AS total_seeds,
          COUNT(*) FILTER (WHERE source = 'community')::int       AS community_seeds,
          COUNT(*) FILTER (
            WHERE date_trunc('month', created_at AT TIME ZONE '${TZ}')
                = date_trunc('month', now() AT TIME ZONE '${TZ}')
          )::int                                                  AS added_this_month
        FROM cambium.seeds
      `),
      db.query(
        `SELECT COUNT(*)::int AS pending FROM moderation_items WHERE status IN ${UNRESOLVED}`,
      ),
    ]);
    const s = seedsResult.rows[0];
    res.json({
      totalSeeds: s.total_seeds,
      communitySeeds: s.community_seeds,
      pendingModeration: moderationResult.rows[0].pending,
      addedThisMonth: s.added_this_month,
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/seeds/summary', err);
  }
});

const SEED_SOURCE_EXPR = `CASE WHEN s.source = 'community' THEN 'community' ELSE 'cambium' END`;

const SEED_SORTS: Record<string, string> = {
  common_name: 's.common_name',
  scientific_name: 's.scientific_name',
  plant_family: 's.plant_family',
  source: SEED_SOURCE_EXPR,
  open_corrections: 'COALESCE(oc.n, 0)',
  created_at: 's.created_at',
};

router.get('/seeds', async (req, res) => {
  try {
    if (req.query.q !== undefined && typeof req.query.q !== 'string') {
      res.status(400).json({ error: 'q must be given once' });
      return;
    }
    const q = queryString(req.query.q)?.trim();
    const source = queryString(req.query.source);
    const hasCorrections = queryString(req.query.hasCorrections) === 'true';
    const sortExpr = lookup(SEED_SORTS, queryString(req.query.sort)) ?? SEED_SORTS.common_name;
    const dir = queryString(req.query.dir) === 'desc' ? 'DESC' : 'ASC';
    const page = parsePage(req.query.page);

    const where: string[] = [];
    const params: unknown[] = [];
    if (q && q.length > 100) {
      res.status(400).json({ error: 'q must be 100 characters or fewer' });
      return;
    }
    if (q) {
      params.push(`%${escapeLike(q)}%`);
      where.push(
        `(s.common_name ILIKE $${params.length} ESCAPE '\\' OR s.scientific_name ILIKE $${params.length} ESCAPE '\\')`,
      );
    }
    if (source === 'community') where.push(`s.source = 'community'`);
    else if (source === 'cambium') where.push(`s.source IN ('openfarm', 'editorial')`);
    if (hasCorrections) where.push('COALESCE(oc.n, 0) > 0');

    const fromSql = `
      FROM cambium.seeds s
      LEFT JOIN (
        SELECT cambium_seed_id, COUNT(*)::int AS n
        FROM moderation_items
        WHERE type = 'correction' AND status IN ${UNRESOLVED} AND cambium_seed_id IS NOT NULL
        GROUP BY cambium_seed_id
      ) oc ON oc.cambium_seed_id = s.id
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    `;

    const [dataResult, countResult] = await Promise.all([
      db.query(
        `SELECT s.id, s.common_name, s.scientific_name, s.plant_family,
                ${SEED_SOURCE_EXPR} AS source, s.source AS raw_source,
                s.moderation_status, COALESCE(oc.n, 0)::int AS open_corrections, s.created_at
         ${fromSql}
         ORDER BY ${sortExpr} ${dir}, s.id ${dir}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, PAGE_SIZE, (page - 1) * PAGE_SIZE],
      ),
      db.query(`SELECT COUNT(*)::int AS total ${fromSql}`, params),
    ]);

    res.json({
      data: dataResult.rows.map((r) => ({
        id: r.id,
        commonName: r.common_name,
        scientificName: r.scientific_name,
        plantFamily: r.plant_family,
        source: r.source,
        rawSource: r.raw_source,
        moderationStatus: r.moderation_status,
        openCorrections: r.open_corrections,
        createdAt: r.created_at,
      })),
      page,
      total: countResult.rows[0].total,
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/seeds', err);
  }
});

// ── Moderation ───────────────────────────────────────────────────────────────

// Unresolved tabs aren't paged, but still get a server-side ceiling.
const MODERATION_UNRESOLVED_CAP = 500;

const MODERATION_TABS: Record<string, string> = {
  all: `m.status IN ${UNRESOLVED}`,
  corrections: `m.status IN ${UNRESOLVED} AND m.type = 'correction'`,
  new_seeds: `m.status IN ${UNRESOLVED} AND m.type = 'new_seed'`,
  resolved: `m.status IN ('approved', 'rejected')`,
};

const SUBMITTER_NAME_EXPR = `COALESCE(NULLIF(TRIM(a.display_name), ''), a.email)`;

const MODERATION_LIST_SELECT = `
  SELECT m.id, m.type, m.status, m.created_at, m.resolved_at, m.resolution_note,
         CASE WHEN m.type = 'correction'
              THEN COALESCE(cs.common_name, m.content->>'seedName')
              ELSE COALESCE(m.content->>'commonName', ps.common_name)
         END AS seed_name,
         ${SUBMITTER_NAME_EXPR} AS submitter_name
  FROM moderation_items m
  LEFT JOIN cambium.seeds cs ON m.type = 'correction' AND cs.id = m.cambium_seed_id
  LEFT JOIN seeds ps ON ps.id = m.seed_id
  LEFT JOIN accounts a ON a.id = m.submitted_by
`;

router.get('/moderation', async (req, res) => {
  try {
    const rawTab = queryString(req.query.tab);
    const tab = rawTab !== undefined && lookup(MODERATION_TABS, rawTab) ? rawTab : 'all';
    const isResolved = tab === 'resolved';
    const page = isResolved ? parsePage(req.query.page) : 1;

    const listQuery = isResolved
      ? db.query(
          `${MODERATION_LIST_SELECT}
           WHERE ${MODERATION_TABS.resolved}
           ORDER BY m.resolved_at DESC NULLS LAST, m.id DESC
           LIMIT $1 OFFSET $2`,
          [PAGE_SIZE, (page - 1) * PAGE_SIZE],
        )
      : db.query(
          `${MODERATION_LIST_SELECT}
           WHERE ${MODERATION_TABS[tab]}
           ORDER BY m.created_at DESC, m.id DESC
           LIMIT $1`,
          [MODERATION_UNRESOLVED_CAP],
        );

    const [listResult, countsResult] = await Promise.all([
      listQuery,
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE status IN ${UNRESOLVED})::int                          AS all_count,
          COUNT(*) FILTER (WHERE status IN ${UNRESOLVED} AND type = 'correction')::int  AS corrections,
          COUNT(*) FILTER (WHERE status IN ${UNRESOLVED} AND type = 'new_seed')::int    AS new_seeds,
          COUNT(*) FILTER (WHERE status IN ('approved', 'rejected'))::int               AS resolved
        FROM moderation_items
      `),
    ]);

    const c = countsResult.rows[0];
    const data = listResult.rows.map((r) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
      resolutionNote: r.resolution_note,
      seedName: r.seed_name,
      submitterName: r.submitter_name,
    }));

    res.json({
      tab,
      data,
      counts: { all: c.all_count, corrections: c.corrections, newSeeds: c.new_seeds, resolved: c.resolved },
      page,
      total: isResolved ? c.resolved : data.length,
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/moderation', err);
  }
});

router.get('/moderation/:id', async (req, res) => {
  const id = parseIdParam(req.params.id);
  if (id === null) return sendInvalidId(res);

  try {
    const result = await db.query(
      `SELECT m.id, m.type, m.status, m.content, m.resolution_note, m.created_at, m.resolved_at,
              cs.id AS cs_id, cs.common_name AS cs_common_name, cs.scientific_name AS cs_scientific_name,
              ps.id AS ps_id, ps.common_name AS ps_common_name, ps.scientific_name AS ps_scientific_name,
              ps.contribution_status AS ps_contribution_status,
              a.id AS a_id, a.display_name AS a_display_name, a.email AS a_email
       FROM moderation_items m
       LEFT JOIN cambium.seeds cs ON m.type = 'correction' AND cs.id = m.cambium_seed_id
       LEFT JOIN seeds ps ON m.type = 'new_seed' AND ps.id = m.seed_id
       LEFT JOIN accounts a ON a.id = m.submitted_by
       WHERE m.id = $1`,
      [id],
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const r = result.rows[0];

    let seed = null;
    if (r.type === 'correction' && r.cs_id !== null) {
      seed = { id: r.cs_id, commonName: r.cs_common_name, scientificName: r.cs_scientific_name };
    } else if (r.type === 'new_seed' && r.ps_id !== null) {
      seed = {
        id: r.ps_id,
        commonName: r.ps_common_name,
        scientificName: r.ps_scientific_name,
        contributionStatus: r.ps_contribution_status,
      };
    }

    const seedName =
      r.type === 'correction'
        ? (r.cs_common_name ?? r.content?.seedName ?? null)
        : (r.content?.commonName ?? r.ps_common_name ?? null);

    res.json({
      id: r.id,
      type: r.type,
      status: r.status,
      content: r.content,
      resolutionNote: r.resolution_note,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
      seedName,
      seed,
      submitter:
        r.a_id === null ? null : { id: r.a_id, displayName: r.a_display_name, email: r.a_email },
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/moderation/:id', err);
  }
});

const MODERATION_ACTIONS = ['approve', 'reject', 'defer'] as const;
type ModerationAction = (typeof MODERATION_ACTIONS)[number];

router.patch('/moderation/:id', async (req, res) => {
  const id = parseIdParam(req.params.id);
  if (id === null) return sendInvalidId(res);

  const body = (req.body ?? {}) as { action?: unknown; note?: unknown };
  const action = body.action;
  if (typeof action !== 'string' || !(MODERATION_ACTIONS as readonly string[]).includes(action)) {
    res.status(400).json({ error: 'action must be one of: approve, reject, defer' });
    return;
  }
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
    res.status(400).json({ error: 'note must be a string' });
    return;
  }
  const trimmed = typeof body.note === 'string' ? body.note.trim() : '';
  if (trimmed.length > 2000) {
    res.status(400).json({ error: 'note must be 2000 characters or fewer' });
    return;
  }
  const note = trimmed.length > 0 ? trimmed : null;

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'PATCH /admin/moderation/:id', err);
    return;
  }

  try {
    await client.query('BEGIN');
    const existing = await client.query<{
      type: string;
      status: string;
      seed_id: number | null;
      submitted_by: number | null;
      consent_version: string | null;
    }>(
      'SELECT type, status, seed_id, submitted_by, consent_version FROM moderation_items WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const item = existing.rows[0];
    if (item.status === 'approved' || item.status === 'rejected') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'This item is already resolved.' });
      return;
    }
    if (action === 'approve' && item.consent_version === null) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'Held: no consent on file for this submission.' });
      return;
    }

    const updated =
      (action as ModerationAction) === 'defer'
        ? await client.query(
            `UPDATE moderation_items SET status = 'under_review', resolved_at = NULL
             WHERE id = $1 RETURNING id, status, resolution_note, resolved_at`,
            [id],
          )
        : await client.query(
            `UPDATE moderation_items SET status = $1, resolution_note = $2, resolved_at = NOW()
             WHERE id = $3 RETURNING id, status, resolution_note, resolved_at`,
            [action === 'approve' ? 'approved' : 'rejected', note, id],
          );

    if (item.type === 'new_seed' && item.seed_id !== null && action !== 'defer') {
      await client.query(
        'UPDATE seeds SET contribution_status = $1, updated_at = NOW() WHERE id = $2',
        [action === 'approve' ? 'approved' : 'rejected', item.seed_id],
      );

      // Tell the contributor. The payload never carries the admin's note.
      if (item.submitted_by !== null) {
        await client.query(
          `INSERT INTO notifications (account_id, type, payload)
           SELECT $1, $2,
                  jsonb_build_object('seedId', mi.seed_id,
                                     'seedName', COALESCE(mi.content->>'commonName', s.common_name))
           FROM moderation_items mi
           LEFT JOIN seeds s ON s.id = mi.seed_id
           WHERE mi.id = $3`,
          [
            item.submitted_by,
            action === 'approve' ? 'contribution_approved' : 'contribution_rejected',
            id,
          ],
        );
      }
    }

    const u = updated.rows[0];
    await recordAdminAction(client, {
      adminId: req.session!.account!.id,
      action: 'moderation.resolve',
      targetType: 'moderation_item',
      targetId: id,
      before: { status: item.status },
      after:
        (action as ModerationAction) === 'defer'
          ? { status: u.status }
          : { status: u.status, note: u.resolution_note },
    });

    await client.query('COMMIT');

    logger.info('admin moderation action', {
      moderationItemId: id,
      action,
      adminId: req.session!.account!.id,
    });

    res.json({
      id: u.id,
      status: u.status,
      resolutionNote: u.resolution_note,
      resolvedAt: u.resolved_at,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'PATCH /admin/moderation/:id', err);
  } finally {
    client.release();
  }
});

// ── Users ────────────────────────────────────────────────────────────────────

router.get('/users/summary', async (_req, res) => {
  try {
    const [accountsResult, guestsResult] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*)::int AS total_users,
          COUNT(*) FILTER (WHERE last_active_at > now() - interval '30 days')::int AS active_30d,
          COUNT(*) FILTER (
            WHERE subscription_tier = 'free' AND last_active_at > now() - interval '30 days'
          )::int AS free_active_30d,
          COUNT(*) FILTER (
            WHERE subscription_tier = 'supporter' AND subscription_interval IN ('monthly', 'annual')
          )::int AS paid_subscribers,
          COUNT(*) FILTER (
            WHERE subscription_tier = 'supporter' AND subscription_interval = 'lifetime'
          )::int AS lifetime,
          COUNT(*) FILTER (WHERE subscription_tier = 'supporter')::int AS supporters,
          COUNT(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS new_signups_7d,
          COUNT(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS new_signups_30d,
          COUNT(*) FILTER (
            WHERE subscription_cancelled_at > now() - interval '30 days'
              AND subscription_cancelled_at <= now()
          )::int AS churned_30d,
          COUNT(*) FILTER (
            WHERE created_at > now() - interval '30 days'
              AND subscription_tier = 'supporter' AND subscription_interval IS NOT NULL
          )::int AS upgraded_30d
        FROM accounts
      `),
      db.query(`
        SELECT COUNT(DISTINCT session_id)::int AS n
        FROM usage_events
        WHERE user_id IS NULL AND created_at > now() - interval '7 days'
      `),
    ]);
    const a = accountsResult.rows[0];
    res.json({
      totalUsers: a.total_users,
      active30d: a.active_30d,
      freeActive30d: a.free_active_30d,
      paidSubscribers: a.paid_subscribers,
      lifetime: a.lifetime,
      supporters: a.supporters,
      newSignups7d: a.new_signups_7d,
      newSignups30d: a.new_signups_30d,
      churned30d: a.churned_30d,
      upgradeRate30d: a.new_signups_30d === 0 ? null : a.upgraded_30d / a.new_signups_30d,
      activeGuestSessions7d: guestsResult.rows[0].n,
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/users/summary', err);
  }
});

// Fixed SQL fragments per range — the query-string value only selects a key.
const LOCAL_NOW = `(now() AT TIME ZONE '${TZ}')`;
const LOCAL_CREATED = `(created_at AT TIME ZONE '${TZ}')`;

const CHART_RANGES: Record<
  string,
  { unit: 'day' | 'week'; start: string; end: string; monthStart: string }
> = {
  '30d': {
    unit: 'day',
    start: `(${LOCAL_NOW}::date - 29)::timestamp`,
    end: `${LOCAL_NOW}::date::timestamp`,
    monthStart: `date_trunc('month', (${LOCAL_NOW}::date - 29)::timestamp)`,
  },
  '90d': {
    unit: 'day',
    start: `(${LOCAL_NOW}::date - 89)::timestamp`,
    end: `${LOCAL_NOW}::date::timestamp`,
    monthStart: `date_trunc('month', (${LOCAL_NOW}::date - 89)::timestamp)`,
  },
  all: {
    unit: 'week',
    start: `(SELECT date_trunc('week', MIN(${LOCAL_CREATED})) FROM accounts)`,
    end: `date_trunc('week', ${LOCAL_NOW})`,
    monthStart: `(SELECT date_trunc('month', MIN(${LOCAL_CREATED})) FROM accounts)`,
  },
};

router.get('/users/charts', async (req, res) => {
  try {
    const rawRange = queryString(req.query.range);
    const range = rawRange !== undefined && lookup(CHART_RANGES, rawRange) ? rawRange : '30d';
    const cfg = CHART_RANGES[range];

    const [growthResult, tierResult] = await Promise.all([
      db.query(`
        WITH series AS (
          SELECT generate_series(${cfg.start}, ${cfg.end}, interval '1 ${cfg.unit}') AS bucket
        ),
        per_bucket AS (
          SELECT date_trunc('${cfg.unit}', ${LOCAL_CREATED}) AS bucket, COUNT(*)::int AS n
          FROM accounts
          GROUP BY 1
        ),
        before_series AS (
          SELECT COUNT(*)::int AS n
          FROM accounts
          WHERE ${LOCAL_CREATED} < (SELECT MIN(bucket) FROM series)
        )
        SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket,
               ((SELECT n FROM before_series)
                 + SUM(COALESCE(p.n, 0)) OVER (ORDER BY s.bucket))::int AS total_users
        FROM series s
        LEFT JOIN per_bucket p ON p.bucket = s.bucket
        ORDER BY s.bucket
      `),
      db.query(`
        WITH months AS (
          SELECT generate_series(${cfg.monthStart}, date_trunc('month', ${LOCAL_NOW}), interval '1 month')
                 AS month
        ),
        cohorts AS (
          SELECT date_trunc('month', ${LOCAL_CREATED}) AS month,
                 COUNT(*) FILTER (WHERE subscription_tier = 'free')::int AS free,
                 COUNT(*) FILTER (
                   WHERE subscription_tier = 'supporter' AND subscription_interval IN ('monthly', 'annual')
                 )::int AS paid,
                 COUNT(*) FILTER (
                   WHERE subscription_tier = 'supporter' AND subscription_interval = 'lifetime'
                 )::int AS lifetime,
                 COUNT(*) FILTER (
                   WHERE subscription_tier = 'supporter' AND subscription_interval IS NULL
                 )::int AS comped
          FROM accounts
          GROUP BY 1
        )
        SELECT to_char(m.month, 'YYYY-MM-DD') AS month,
               COALESCE(c.free, 0) AS free, COALESCE(c.paid, 0) AS paid,
               COALESCE(c.lifetime, 0) AS lifetime, COALESCE(c.comped, 0) AS comped
        FROM months m
        LEFT JOIN cohorts c ON c.month = m.month
        ORDER BY m.month
      `),
    ]);

    res.json({
      range,
      userGrowth: growthResult.rows.map((r) => ({ bucket: r.bucket, totalUsers: r.total_users })),
      tierBySignupMonth: tierResult.rows.map((r) => ({
        month: r.month,
        free: r.free,
        paid: r.paid,
        lifetime: r.lifetime,
        comped: r.comped,
      })),
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/users/charts', err);
  }
});

// ── Features ─────────────────────────────────────────────────────────────────

router.get('/features', async (_req, res) => {
  try {
    const mfFlagCounts = MICRO_FEEDBACK_TRIGGERS.map(
      (t) => `COUNT(*) FILTER (WHERE ${t.flag})::int AS ${t.flag}`,
    ).join(',\n');

    const [activeResult, eventsResult, headlineResult, mfFlagsResult, mfResponsesResult] =
      await Promise.all([
        db.query(
          `SELECT COUNT(*)::int AS n FROM accounts WHERE last_active_at > now() - interval '30 days'`,
        ),
        db.query(`
          SELECT event_key, COUNT(*)::int AS uses, COUNT(DISTINCT user_id)::int AS users
          FROM usage_events
          WHERE created_at > now() - interval '30 days'
          GROUP BY event_key
        `),
        db.query(`
          SELECT
            (SELECT COUNT(DISTINCT session_id)::int FROM usage_events
              WHERE event_key LIKE 'canvas\\_%' AND created_at > now() - interval '30 days')
              AS canvas_sessions,
            (SELECT COUNT(*)::int FROM harvest_entries
              WHERE created_at > now() - interval '30 days') AS harvest_entries,
            (SELECT COUNT(*)::int FROM sowing_events
              WHERE created_at > now() - interval '30 days') AS planting_guide_entries
        `),
        // Flag column names come from the MICRO_FEEDBACK_TRIGGERS constant.
        db.query(`SELECT ${mfFlagCounts} FROM accounts`),
        db.query(`
          SELECT trigger_key, COUNT(*)::int AS n
          FROM micro_feedback_responses
          GROUP BY trigger_key
        `),
      ]);

    const activeUsers30d: number = activeResult.rows[0].n;
    const byKey = new Map<string, { uses: number; users: number }>(
      eventsResult.rows.map((r) => [r.event_key, { uses: r.uses, users: r.users }]),
    );

    const features = EVENT_KEYS.map((e) => {
      const stats = byKey.get(e.key) ?? { uses: 0, users: 0 };
      return {
        key: e.key,
        label: e.label,
        tier: e.tier,
        uses: stats.uses,
        users: stats.users,
        pctOfActive: activeUsers30d === 0 ? 0 : Math.round((stats.users / activeUsers30d) * 100),
      };
    }).sort((a, b) => b.pctOfActive - a.pctOfActive || a.label.localeCompare(b.label));

    const h = headlineResult.rows[0];
    const flags = mfFlagsResult.rows[0];
    const responsesByTrigger = new Map<string, number>(
      mfResponsesResult.rows.map((r) => [r.trigger_key, r.n]),
    );

    const microFeedback = MICRO_FEEDBACK_TRIGGERS.map((t) => {
      const timesFired: number = flags[t.flag];
      const responses = responsesByTrigger.get(t.triggerKey) ?? 0;
      return {
        triggerKey: t.triggerKey,
        label: t.label,
        timesFired,
        responses,
        responseRate: timesFired === 0 ? null : responses / timesFired,
      };
    });

    res.json({
      activeUsers30d,
      headline: {
        canvasSessions: h.canvas_sessions,
        harvestEntries: h.harvest_entries,
        plantingGuideEntries: h.planting_guide_entries,
      },
      features,
      microFeedback,
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/features', err);
  }
});

// ── Feedback ─────────────────────────────────────────────────────────────────

const FEEDBACK_STATUS_FILTERS: Record<string, string | null> = {
  active: `f.status IN ('new', 'reviewed')`,
  new: `f.status = 'new'`,
  reviewed: `f.status = 'reviewed'`,
  closed: `f.status = 'closed'`,
  everything: null,
};
const FEEDBACK_CATEGORIES = ['bug', 'feature_request', 'general', 'data_quality'];
const FEEDBACK_TARGET_STATUSES = ['reviewed', 'closed'];

// Allowed status transitions (from → to). Same-status is a no-op handled
// separately.
const FEEDBACK_TRANSITIONS: Record<string, string[]> = {
  new: ['reviewed', 'closed'],
  reviewed: ['closed'],
  closed: ['reviewed'],
};

router.get('/feedback', async (req, res) => {
  const status = queryString(req.query.status) ?? 'active';
  if (lookup(FEEDBACK_STATUS_FILTERS, status) === undefined) {
    res.status(400).json({ error: 'Invalid status' });
    return;
  }
  const category = queryString(req.query.category);
  if (req.query.category !== undefined && (!category || !FEEDBACK_CATEGORIES.includes(category))) {
    res.status(400).json({ error: 'Invalid category' });
    return;
  }
  const device = queryString(req.query.device);
  if (
    req.query.device !== undefined &&
    (!device || (device !== 'unknown' && !(DEVICE_CLASSES as readonly string[]).includes(device)))
  ) {
    res.status(400).json({ error: 'Invalid device' });
    return;
  }
  const surface = queryString(req.query.surface);
  const page = parsePage(req.query.page);

  try {
    const where: string[] = [];
    const params: unknown[] = [];
    const statusFilter = FEEDBACK_STATUS_FILTERS[status];
    if (statusFilter) where.push(statusFilter);
    if (category) {
      params.push(category);
      where.push(`f.category = $${params.length}`);
    }
    if (surface) {
      params.push(surface);
      where.push(`f.source_surface = $${params.length}`);
    }
    if (device === 'unknown') {
      where.push('f.device_class IS NULL');
    } else if (device) {
      params.push(device);
      where.push(`f.device_class = $${params.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const [dataResult, totalResult, countsResult, surfacesResult] = await Promise.all([
      db.query(
        `SELECT f.id, f.category, LEFT(f.message, 120) AS preview, f.source_surface,
                f.app_version, f.device_class, f.touch_input, f.status, f.created_at,
                COALESCE(NULLIF(TRIM(a.display_name), ''), a.email) AS user_label
         FROM feedback_submissions f
         LEFT JOIN accounts a ON a.id = f.user_id
         ${whereSql}
         ORDER BY (f.status = 'new') DESC, f.created_at DESC, f.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, PAGE_SIZE, (page - 1) * PAGE_SIZE],
      ),
      db.query(`SELECT COUNT(*)::int AS total FROM feedback_submissions f ${whereSql}`, params),
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'new')::int      AS new_count,
          COUNT(*) FILTER (WHERE status = 'reviewed')::int AS reviewed_count,
          COUNT(*) FILTER (WHERE status = 'closed')::int   AS closed_count
        FROM feedback_submissions
      `),
      db.query(`
        SELECT DISTINCT source_surface FROM feedback_submissions
        WHERE source_surface IS NOT NULL
        ORDER BY source_surface
      `),
    ]);

    res.json({
      data: dataResult.rows.map((r) => ({
        id: r.id,
        category: r.category,
        preview: r.preview,
        sourceSurface: r.source_surface,
        appVersion: r.app_version,
        deviceClass: r.device_class,
        touchInput: r.touch_input,
        status: r.status,
        createdAt: r.created_at,
        userLabel: r.user_label,
      })),
      page,
      total: totalResult.rows[0].total,
      counts: {
        new: countsResult.rows[0].new_count,
        reviewed: countsResult.rows[0].reviewed_count,
        closed: countsResult.rows[0].closed_count,
      },
      surfaces: surfacesResult.rows.map((r) => r.source_surface),
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/feedback', err);
  }
});

router.get('/feedback/:id', async (req, res) => {
  const id = parseIdParam(req.params.id);
  if (id === null) return sendInvalidId(res);

  try {
    const result = await db.query(
      `SELECT f.id, f.user_id, f.category, f.message, f.source_surface, f.app_version,
              f.device_class, f.touch_input, f.status, f.created_at, f.updated_at,
              a.id AS a_id, a.display_name AS a_display_name, a.email AS a_email
       FROM feedback_submissions f
       LEFT JOIN accounts a ON a.id = f.user_id
       WHERE f.id = $1`,
      [id],
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const r = result.rows[0];
    res.json({
      id: r.id,
      userId: r.user_id,
      category: r.category,
      message: r.message,
      sourceSurface: r.source_surface,
      appVersion: r.app_version,
      deviceClass: r.device_class,
      touchInput: r.touch_input,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      user: r.a_id === null ? null : { id: r.a_id, displayName: r.a_display_name, email: r.a_email },
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/feedback/:id', err);
  }
});

// Registered before PATCH /feedback/:id so 'bulk' isn't taken as an id.
router.patch('/feedback/bulk', async (req, res) => {
  const { ids, status } = (req.body ?? {}) as { ids?: unknown; status?: unknown };
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > 100 ||
    !ids.every((v) => Number.isInteger(v) && v >= 1 && v <= PG_INT_MAX)
  ) {
    res.status(400).json({ error: 'ids must be an array of 1 to 100 positive integers' });
    return;
  }
  if (typeof status !== 'string' || !FEEDBACK_TARGET_STATUSES.includes(status)) {
    res.status(400).json({ error: 'status must be one of: reviewed, closed' });
    return;
  }

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'PATCH /admin/feedback/bulk', err);
    return;
  }

  try {
    await client.query('BEGIN');
    const locked = await client.query<{ id: number; status: string }>(
      'SELECT id, status FROM feedback_submissions WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
      [ids],
    );
    const result = await client.query<{ id: number }>(
      `UPDATE feedback_submissions SET status = $1, updated_at = NOW()
       WHERE id = ANY($2::int[]) RETURNING id`,
      [status, ids],
    );
    const adminId = req.session!.account!.id;
    for (const row of locked.rows) {
      if (row.status === status) continue;
      await recordAdminAction(client, {
        adminId,
        action: 'feedback.status',
        targetType: 'feedback',
        targetId: row.id,
        before: { status: row.status },
        after: { status },
      });
    }
    await client.query('COMMIT');
    res.json({ updated: result.rows.map((r) => r.id).sort((a, b) => a - b) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'PATCH /admin/feedback/bulk', err);
  } finally {
    client.release();
  }
});

router.patch('/feedback/:id', async (req, res) => {
  const id = parseIdParam(req.params.id);
  if (id === null) return sendInvalidId(res);

  const { status } = (req.body ?? {}) as { status?: unknown };
  if (typeof status !== 'string' || !FEEDBACK_TARGET_STATUSES.includes(status)) {
    res.status(400).json({ error: 'status must be one of: reviewed, closed' });
    return;
  }

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'PATCH /admin/feedback/:id', err);
    return;
  }

  try {
    await client.query('BEGIN');
    const existing = await client.query<{ status: string; updated_at: Date }>(
      'SELECT status, updated_at FROM feedback_submissions WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const current = existing.rows[0];
    if (current.status === status) {
      await client.query('ROLLBACK');
      res.json({ id, status, updatedAt: current.updated_at });
      return;
    }
    if (!lookup(FEEDBACK_TRANSITIONS, current.status)?.includes(status)) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Cannot change status from ${current.status} to ${status}.` });
      return;
    }

    const result = await client.query<{ id: number; status: string; updated_at: Date }>(
      `UPDATE feedback_submissions SET status = $1, updated_at = NOW()
       WHERE id = $2 RETURNING id, status, updated_at`,
      [status, id],
    );
    await recordAdminAction(client, {
      adminId: req.session!.account!.id,
      action: 'feedback.status',
      targetType: 'feedback',
      targetId: id,
      before: { status: current.status },
      after: { status },
    });
    await client.query('COMMIT');
    const u = result.rows[0];
    res.json({ id: u.id, status: u.status, updatedAt: u.updated_at });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'PATCH /admin/feedback/:id', err);
  } finally {
    client.release();
  }
});

// ── Beta access ──────────────────────────────────────────────────────────────

// Every /beta route below, including /beta/lifetime, 404s on an independent server.
router.use('/beta', betaProgramOnly);

// Request key → column. Request text never reaches the SQL.
const BETA_SETTING_COLUMNS: Record<string, string> = {
  gateOn: 'gate_on',
  guestModeOn: 'guest_mode_on',
  supporterAccessOn: 'supporter_access_on',
};

// The GET /beta shape, read straight from the table (not the 30s cache) so the
// admin sees the truth. PATCH returns the same shape.
async function readBetaOverview() {
  const [settings, counts] = await Promise.all([
    readBetaSettings(db),
    db.query<{ invited: number; have_accounts: number; participants: number }>(`
      SELECT
        (SELECT COUNT(*)::int FROM beta_invites) AS invited,
        (SELECT COUNT(*)::int FROM beta_invites i
          WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.email = i.email)) AS have_accounts,
        (SELECT COUNT(*)::int FROM accounts WHERE beta_participant_at IS NOT NULL) AS participants
    `),
  ]);
  const c = counts.rows[0];
  return {
    gateOn: settings.gateOn,
    gateFirstOnAt: settings.gateFirstOnAt,
    guestModeOn: settings.guestModeOn,
    supporterAccessOn: settings.supporterAccessOn,
    counts: { invited: c.invited, haveAccounts: c.have_accounts, participants: c.participants },
  };
}

router.get('/beta', async (_req, res) => {
  try {
    res.json(await readBetaOverview());
  } catch (err) {
    sendServerError(res, 'GET /admin/beta', err);
  }
});

router.patch('/beta/settings', async (req, res) => {
  const body = req.body;
  const keys =
    body !== null && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
  const key = keys[0];
  if (
    keys.length !== 1 ||
    lookup(BETA_SETTING_COLUMNS, key) === undefined ||
    typeof (body as Record<string, unknown>)[key] !== 'boolean'
  ) {
    res
      .status(400)
      .json({ error: 'Send exactly one of gateOn, guestModeOn, supporterAccessOn as a boolean' });
    return;
  }
  const column = BETA_SETTING_COLUMNS[key];
  const value = (body as Record<string, boolean>)[key];

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'PATCH /admin/beta/settings', err);
    return;
  }

  // The response is read after the client is released, so a failed read can't
  // 500 a committed change while holding a connection.
  let changed = false;
  try {
    await client.query('BEGIN');
    const existing = await client.query<Record<string, boolean>>(
      `SELECT ${column} FROM beta_settings WHERE id = 1 FOR UPDATE`,
    );
    const before = existing.rows[0][column];
    if (before === value) {
      await client.query('ROLLBACK');
    } else {

      // Turning the gate on records when it first went on; later toggles keep it.
      const firstOn =
        column === 'gate_on' && value ? ', gate_first_on_at = COALESCE(gate_first_on_at, now())' : '';
      await client.query(
        `UPDATE beta_settings SET ${column} = $1${firstOn}, updated_at = now() WHERE id = 1`,
        [value],
      );
      await recordAdminAction(client, {
        adminId: req.session!.account!.id,
        action: 'beta.setting',
        targetType: 'beta_settings',
        targetId: 1,
        before: { [key]: before },
        after: { [key]: value },
      });
      await client.query('COMMIT');
      invalidateBetaSettings();
      changed = true;
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'PATCH /admin/beta/settings', err);
    return;
  } finally {
    client.release();
  }

  if (changed) {
    logger.info('admin beta setting', { setting: key, value, adminId: req.session!.account!.id });
  }
  try {
    res.json(await readBetaOverview());
  } catch (err) {
    sendServerError(res, 'PATCH /admin/beta/settings', err);
  }
});

router.get('/beta/invites', async (_req, res) => {
  try {
    const result = await db.query<{
      id: number;
      email: string;
      added_at: Date;
      account_created_at: Date | null;
    }>(`
      SELECT i.id, i.email, i.added_at, a.created_at AS account_created_at
      FROM beta_invites i
      LEFT JOIN accounts a ON a.email = i.email
      ORDER BY i.added_at DESC, i.id DESC
    `);
    res.json({
      data: result.rows.map((r) => ({
        id: r.id,
        email: r.email,
        addedAt: r.added_at,
        accountCreatedAt: r.account_created_at,
      })),
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/beta/invites', err);
  }
});

const MAX_BETA_INVITES_PER_REQUEST = 500;

// Split on commas and whitespace. Valid addresses are lowercased; invalid
// ones are echoed back as typed. Both are de-duplicated, in input order.
// Sends the 400 itself and returns null when emails is unusable.
function parseBetaEmails(
  emails: unknown,
  res: Response,
): { valid: string[]; invalid: string[] } | null {
  if (typeof emails !== 'string') {
    res.status(400).json({ error: 'emails must be a string' });
    return null;
  }
  const tokens = emails.split(/[\s,]+/).filter((t) => t !== '');
  if (tokens.length > MAX_BETA_INVITES_PER_REQUEST) {
    res
      .status(400)
      .json({ error: `emails must contain ${MAX_BETA_INVITES_PER_REQUEST} addresses or fewer` });
    return null;
  }
  const validSet = new Set<string>();
  const invalidSet = new Set<string>();
  for (const token of tokens) {
    const email = token.toLowerCase();
    if (isValidEmail(email)) validSet.add(email);
    else invalidSet.add(token);
  }
  return { valid: [...validSet], invalid: [...invalidSet] };
}

router.post('/beta/invites', async (req, res) => {
  const { emails } = (req.body ?? {}) as { emails?: unknown };
  const parsed = parseBetaEmails(emails, res);
  if (!parsed) return;
  const { valid, invalid } = parsed;

  if (valid.length === 0) {
    res.json({ added: [], alreadyListed: [], newParticipants: [], invalid });
    return;
  }

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'POST /admin/beta/invites', err);
    return;
  }

  try {
    const adminId = req.session!.account!.id;
    await client.query('BEGIN');
    const inserted = await client.query<{ id: number; email: string }>(
      `INSERT INTO beta_invites (email, added_by)
       SELECT e, $2 FROM unnest($1::text[]) AS e
       ON CONFLICT (email) DO NOTHING
       RETURNING id, email`,
      // Sorted so overlapping requests take unique-index locks in the same order.
      [[...valid].sort(), adminId],
    );
    // Every valid email with an account, listed already or not: this heals an
    // invite whose account appeared later.
    const promoted = await client.query<{ email: string }>(
      `UPDATE accounts SET beta_participant_at = COALESCE(beta_participant_at, now()),
                           beta_joined_via = COALESCE(beta_joined_via, 'invite'), updated_at = now()
       WHERE email = ANY($1::text[]) AND beta_participant_at IS NULL
       RETURNING email`,
      [valid],
    );
    // The audit row keeps who, what and when, never the address: it would
    // outlive the invite (see the Privacy page).
    for (const row of inserted.rows) {
      await recordAdminAction(client, {
        adminId,
        action: 'beta.invite.add',
        targetType: 'beta_invite',
        targetId: row.id,
        before: null,
        after: null,
      });
    }
    await client.query('COMMIT');

    const addedSet = new Set(inserted.rows.map((r) => r.email));
    const promotedSet = new Set(promoted.rows.map((r) => r.email));
    const added = valid.filter((e) => addedSet.has(e));
    const newParticipants = valid.filter((e) => promotedSet.has(e));
    logger.info('admin beta invites added', {
      adminId,
      added: added.length,
      newParticipants: newParticipants.length,
    });
    res.json({
      added,
      alreadyListed: valid.filter((e) => !addedSet.has(e)),
      newParticipants,
      invalid,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'POST /admin/beta/invites', err);
  } finally {
    client.release();
  }
});

// "Beta ended" cleanup: deletes every invite no account uses. One audit row
// records the count only. The nightly purgeStaleBetaInvites is the backstop.
router.post('/beta/invites/cleanup', async (req, res) => {
  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'POST /admin/beta/invites/cleanup', err);
    return;
  }

  try {
    const adminId = req.session!.account!.id;
    await client.query('BEGIN');
    const deleted = await client.query(
      `DELETE FROM beta_invites i
        WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE lower(a.email) = i.email)`,
    );
    const removed = deleted.rowCount ?? 0;
    await recordAdminAction(client, {
      adminId,
      action: 'beta.invite.cleanup',
      targetType: 'beta_settings',
      targetId: 1,
      before: null,
      after: { removed },
    });
    await client.query('COMMIT');
    logger.info('admin beta invites cleaned up', { adminId, removed });
    res.json({ removed });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'POST /admin/beta/invites/cleanup', err);
  } finally {
    client.release();
  }
});

// Removes the invite row only; accounts are never touched.
router.delete('/beta/invites/:id', async (req, res) => {
  const id = parseIdParam(req.params.id);
  if (id === null) return sendInvalidId(res);

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'DELETE /admin/beta/invites/:id', err);
    return;
  }

  try {
    await client.query('BEGIN');
    const deleted = await client.query('DELETE FROM beta_invites WHERE id = $1', [id]);
    if (deleted.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    // No address in the audit row, as for beta.invite.add.
    await recordAdminAction(client, {
      adminId: req.session!.account!.id,
      action: 'beta.invite.remove',
      targetType: 'beta_invite',
      targetId: id,
      before: null,
      after: null,
    });
    await client.query('COMMIT');
    res.status(204).end();
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'DELETE /admin/beta/invites/:id', err);
  } finally {
    client.release();
  }
});

// Survey credits: Robert records that a participant answered survey 1 or 2.

router.post('/beta/survey-credits', async (req, res) => {
  const body = (req.body ?? {}) as { accountId?: unknown; survey?: unknown };
  const accountId =
    typeof body.accountId === 'number' && Number.isInteger(body.accountId) &&
    body.accountId >= 1 && body.accountId <= PG_INT_MAX
      ? body.accountId
      : null;
  const survey = body.survey === 1 || body.survey === 2 ? body.survey : null;
  if (accountId === null || survey === null) {
    res.status(400).json({ error: 'Send accountId as a positive integer and survey as 1 or 2' });
    return;
  }

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'POST /admin/beta/survey-credits', err);
    return;
  }

  try {
    const adminId = req.session!.account!.id;
    await client.query('BEGIN');
    const participant = await client.query(
      'SELECT 1 FROM accounts WHERE id = $1 AND beta_participant_at IS NOT NULL',
      [accountId],
    );
    if (participant.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const inserted = await client.query<{ credited_at: Date }>(
      `INSERT INTO beta_survey_credits (account_id, survey, credited_by)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING credited_at`,
      [accountId, survey, adminId],
    );
    if (inserted.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'That survey is already credited' });
      return;
    }
    await recordAdminAction(client, {
      adminId,
      action: 'beta.survey_credit.add',
      targetType: 'account',
      targetId: accountId,
      before: null,
      after: { survey },
    });
    await client.query('COMMIT');
    res.status(201).json({ accountId, survey, creditedAt: inserted.rows[0].credited_at });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'POST /admin/beta/survey-credits', err);
  } finally {
    client.release();
  }
});

// Credit one survey to many testers by email. Only beta participants are
// credited; the response sorts every address into its group, in input order.
router.post('/beta/survey-credits/bulk', async (req, res) => {
  const body = (req.body ?? {}) as { survey?: unknown; emails?: unknown };
  const survey = body.survey === 1 || body.survey === 2 ? body.survey : null;
  if (survey === null) {
    res.status(400).json({ error: 'Send survey as 1 or 2' });
    return;
  }
  const parsed = parseBetaEmails(body.emails, res);
  if (!parsed) return;
  const { valid, invalid } = parsed;

  if (valid.length === 0) {
    res.json({ credited: [], alreadyCredited: [], notParticipants: [], invalid });
    return;
  }

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'POST /admin/beta/survey-credits/bulk', err);
    return;
  }

  try {
    const adminId = req.session!.account!.id;
    await client.query('BEGIN');
    const participants = await client.query<{ id: number; email: string }>(
      `SELECT id, lower(email) AS email FROM accounts
        WHERE lower(email) = ANY($1::text[]) AND beta_participant_at IS NOT NULL`,
      [valid],
    );
    const idByEmail = new Map(participants.rows.map((r) => [r.email, Number(r.id)]));
    const inserted = await client.query<{ account_id: number }>(
      `INSERT INTO beta_survey_credits (account_id, survey, credited_by)
       SELECT id, $2, $3 FROM unnest($1::bigint[]) AS id
       ON CONFLICT DO NOTHING
       RETURNING account_id`,
      [[...idByEmail.values()], survey, adminId],
    );
    const insertedIds = new Set(inserted.rows.map((r) => Number(r.account_id)));
    for (const accountId of insertedIds) {
      await recordAdminAction(client, {
        adminId,
        action: 'beta.survey_credit.add',
        targetType: 'account',
        targetId: accountId,
        before: null,
        after: { survey },
      });
    }
    await client.query('COMMIT');

    const credited: string[] = [];
    const alreadyCredited: string[] = [];
    const notParticipants: string[] = [];
    for (const email of valid) {
      const id = idByEmail.get(email);
      if (id === undefined) notParticipants.push(email);
      else if (insertedIds.has(id)) credited.push(email);
      else alreadyCredited.push(email);
    }
    res.json({ credited, alreadyCredited, notParticipants, invalid });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'POST /admin/beta/survey-credits/bulk', err);
  } finally {
    client.release();
  }
});

router.delete('/beta/survey-credits/:accountId/:survey', async (req, res) => {
  const accountId = parseIdParam(req.params.accountId as string);
  const rawSurvey = req.params.survey as string;
  const survey = rawSurvey === '1' ? 1 : rawSurvey === '2' ? 2 : null;
  if (accountId === null || survey === null) {
    res.status(400).json({ error: 'Invalid account id or survey' });
    return;
  }

  let client;
  try {
    client = await db.connect();
  } catch (err) {
    sendServerError(res, 'DELETE /admin/beta/survey-credits/:accountId/:survey', err);
    return;
  }

  try {
    await client.query('BEGIN');
    const deleted = await client.query(
      'DELETE FROM beta_survey_credits WHERE account_id = $1 AND survey = $2 RETURNING survey',
      [accountId, survey],
    );
    if (deleted.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await recordAdminAction(client, {
      adminId: req.session!.account!.id,
      action: 'beta.survey_credit.remove',
      targetType: 'account',
      targetId: accountId,
      before: { survey },
      after: null,
    });
    await client.query('COMMIT');
    res.status(204).end();
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    sendServerError(res, 'DELETE /admin/beta/survey-credits/:accountId/:survey', err);
  } finally {
    client.release();
  }
});

// Cutover: who qualifies for the lifetime tier. Activity and feedback count
// only inside the window [beta_participant_at, BETA_ENDS_AT); survey credits
// count whenever they were entered.

const LIFETIME_CSV_HEADER = [
  'accountId',
  'email',
  'participantAt',
  'joinedVia',
  'activeWeeks',
  'activeWeekCount',
  'feedbackNotes',
  'feedbackQuickAnswers',
  'feedbackSurveys',
  'feedbackTotal',
  'qualifies',
  'borderline',
  'residenceState',
  'residenceStateConfirmedAt',
  'grantEligible',
];

const PACIFIC_DATE = new Intl.DateTimeFormat('en-CA', {
  // Owner-facing / program rule: stays Pacific (Phase 79).
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

router.get('/beta/lifetime', async (req, res) => {
  const format = req.query.format;
  if (format !== undefined && format !== 'csv' && format !== 'json') {
    res.status(400).json({ error: 'format must be csv or json' });
    return;
  }

  try {
    const endsAt = getServerConfig().betaEndsAt;
    const rows = await listLifetimeRows(endsAt);

    if (format !== 'csv') {
      res.json({ endsAt, rows });
      return;
    }

    const lines = [csvRow(LIFETIME_CSV_HEADER)];
    for (const r of rows) {
      lines.push(
        csvRow([
          r.accountId,
          r.email,
          r.participantAt.toISOString(),
          r.joinedVia,
          r.activeWeeks.join(';'),
          r.activeWeekCount,
          r.feedback.notes,
          r.feedback.quickAnswers,
          r.feedback.surveys,
          r.feedback.total,
          r.qualifies,
          r.borderline,
          r.residenceState,
          r.residenceStateConfirmedAt === null ? null : r.residenceStateConfirmedAt.toISOString(),
          r.grantEligible,
        ]),
      );
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="lifetime-tier-${PACIFIC_DATE.format(new Date())}.csv"`,
    );
    res.send(lines.join('\r\n') + '\r\n');
  } catch (err) {
    sendServerError(res, 'GET /admin/beta/lifetime', err);
  }
});

// ── System ───────────────────────────────────────────────────────────────────

const EXPECTED_JOBS = [{ key: 'nightly', label: 'Nightly maintenance', maxAgeHours: 26 }];

const DEGRADED_MIN_REQUESTS = 50;
const DEGRADED_ERROR_RATE = 0.02;
const DEGRADED_P95_MS = 2000;

router.get('/system', async (_req, res) => {
  const requestMetrics = getRequestMetrics();
  const sentry = {
    issuesUrl: process.env.ADMIN_SENTRY_ISSUES_URL || null,
    performanceUrl: process.env.ADMIN_SENTRY_PERFORMANCE_URL || null,
  };

  const dbStart = process.hrtime.bigint();
  try {
    await db.query('SELECT 1');
  } catch (err) {
    logger.error('GET /admin/system database check failed', err);
    res.json({
      status: 'outage',
      database: { ok: false, latencyMs: null },
      jobs: [],
      requestMetrics,
      sentry,
    });
    return;
  }
  const latencyMs = Math.round((Number(process.hrtime.bigint() - dbStart) / 1e6) * 100) / 100;

  try {
    const [lastRunResult, lastOkResult] = await Promise.all([
      db.query<{ job_key: string; status: string; started_at: Date; error_msg: string | null }>(`
        SELECT DISTINCT ON (job_key) job_key, status, started_at, error_msg
        FROM job_runs
        ORDER BY job_key, started_at DESC, id DESC
      `),
      db.query<{ job_key: string; last_ok_at: Date | null }>(`
        SELECT job_key, MAX(started_at) FILTER (WHERE status = 'ok') AS last_ok_at
        FROM job_runs
        GROUP BY job_key
      `),
    ]);

    const lastRunByKey = new Map(lastRunResult.rows.map((r) => [r.job_key, r]));
    const lastOkByKey = new Map(lastOkResult.rows.map((r) => [r.job_key, r.last_ok_at]));
    const expectedByKey = new Map(EXPECTED_JOBS.map((j) => [j.key, j]));
    const unexpectedKeys = [...lastRunByKey.keys()].filter((k) => !expectedByKey.has(k)).sort();
    const jobKeys = [...EXPECTED_JOBS.map((j) => j.key), ...unexpectedKeys];

    const now = Date.now();
    const jobs = jobKeys.map((jobKey) => {
      const expected = expectedByKey.get(jobKey);
      const lastRun = lastRunByKey.get(jobKey);
      const lastOkAt = lastOkByKey.get(jobKey) ?? null;

      let state: 'never' | 'failed' | 'stale' | 'ok';
      if (!lastRun) state = 'never';
      else if (lastRun.status === 'failed') state = 'failed';
      else if (
        expected &&
        (!lastOkAt || now - lastOkAt.getTime() > expected.maxAgeHours * 60 * 60 * 1000)
      )
        state = 'stale';
      else state = 'ok';

      return {
        jobKey,
        label: expected?.label ?? jobKey,
        state,
        lastRunAt: lastRun?.started_at ?? null,
        lastStatus: lastRun?.status ?? null,
        lastOkAt,
        errorMsg: lastRun?.error_msg ?? null,
      };
    });

    const lfh = requestMetrics.lastFullHour;
    const requestsDegraded =
      lfh !== null &&
      lfh.count >= DEGRADED_MIN_REQUESTS &&
      (lfh.errorRate > DEGRADED_ERROR_RATE || (lfh.p95Ms ?? 0) > DEGRADED_P95_MS);
    const jobsDegraded = jobs.some((j) => j.state === 'failed' || j.state === 'stale');

    res.json({
      status: jobsDegraded || requestsDegraded ? 'degraded' : 'operational',
      database: { ok: true, latencyMs },
      jobs,
      requestMetrics,
      sentry,
    });
  } catch (err) {
    sendServerError(res, 'GET /admin/system', err);
  }
});

export default router;
