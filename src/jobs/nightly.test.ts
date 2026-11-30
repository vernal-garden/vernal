import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { EventEmitter } from 'node:events';

vi.mock('../lib/storage/s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/storage/s3')>()),
  uploadToR2: vi.fn(),
  getPresignedDownloadUrl: vi.fn(),
  deleteFromR2: vi.fn(),
  deletePrefixFromR2: vi.fn(),
  exportsBucket: vi.fn(() => 'test-exports'),
}));

vi.mock('../lib/billing', () => ({
  stopRenewal: vi.fn(),
  resumeRenewal: vi.fn(),
  teardownCustomer: vi.fn(),
}));

import { db as webDb, jobDb } from '../lib/db';
import { deleteFromR2, exportsBucket } from '../lib/storage/s3';
import { teardownCustomer } from '../lib/billing';
import { currentSeason } from '../lib/season';
import { getServerConfig, setServerConfigForTests } from '../lib/serverConfig';
import {
  deriveGrowth,
  refreshGardenBadges,
  purgeExpiredGuests,
  purgeReadNotifications,
  purgeOldSowingReminders,
  purgeStripeEvents,
  purgeOldOwnerEvents,
  purgeOldUsageEvents,
  purgeOldGuestFeedback,
  purgeBetaRecords,
  purgeScheduledAccounts,
  purgeStaleBetaInvites,
  checkSubscriptionDowngrades,
  purgeExpiredExports,
  runNightlyJob,
  NIGHTLY_LOCK_KEY,
} from './nightly';

const deleteFromR2Mock = vi.mocked(deleteFromR2);
const exportsBucketMock = vi.mocked(exportsBucket);
const teardownCustomerMock = vi.mocked(teardownCustomer);

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL must be set to run tests');

const pool = new Pool({ connectionString: url });

const CURRENT_YEAR = currentSeason();

async function resetDb() {
  await pool.query(
    `TRUNCATE accounts, guest_sessions, gardens, beds, plantings, seeds, seed_photos, harvest_entries,
       data_export_jobs, password_reset_tokens, job_runs, r2_deletions RESTART IDENTITY CASCADE`,
  );
  await pool.query('TRUNCATE cambium.seeds, cambium.companions RESTART IDENTITY CASCADE');
}

async function queued() {
  const { rows } = await pool.query<{ bucket: string; path: string; is_prefix: boolean }>(
    'SELECT bucket, path, is_prefix FROM r2_deletions ORDER BY id',
  );
  return rows;
}

let emailCounter = 0;

async function createAccount(
  overrides: {
    subscriptionTier?: string;
    stripeSubscriptionId?: string | null;
    subscriptionInterval?: string | null;
    subscriptionPeriodEndDaysAgo?: number;
    deletionScheduledAtDaysAgo?: number;
  } = {},
): Promise<number> {
  emailCounter += 1;
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO accounts
       (email, zone, zone_location_label, subscription_tier, stripe_subscription_id,
        subscription_interval, subscription_period_end, deletion_scheduled_at)
     VALUES (
       $1, '7b', 'Test City', $2, $3, $4,
       CASE WHEN $5::numeric IS NULL THEN NULL ELSE NOW() - ($5::text || ' days')::interval END,
       CASE WHEN $6::numeric IS NULL THEN NULL ELSE NOW() - ($6::text || ' days')::interval END
     )
     RETURNING id`,
    [
      `nightly-user-${emailCounter}@example.com`,
      overrides.subscriptionTier ?? 'free',
      overrides.stripeSubscriptionId ?? null,
      overrides.subscriptionInterval ?? null,
      overrides.subscriptionPeriodEndDaysAgo ?? null,
      overrides.deletionScheduledAtDaysAgo ?? null,
    ],
  );
  return rows[0].id;
}

async function createGarden(ownerId: number): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO gardens (owner_id, name, style, zone)
     VALUES ($1, 'Nightly Test Garden', 'grid', '7b')
     RETURNING id`,
    [ownerId],
  );
  return rows[0].id;
}

async function createBed(gardenId: number): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO beds (garden_id, season, type, grid_x, grid_y, grid_cols, grid_rows)
     VALUES ($1, $2, 'grid', 0, 0, 4, 4)
     RETURNING id`,
    [gardenId, CURRENT_YEAR],
  );
  return rows[0].id;
}

async function createCambiumSeed(): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO cambium.seeds (common_name, source)
     VALUES ('Nightly Test Plant', 'editorial')
     RETURNING id`,
  );
  return rows[0].id;
}

async function createPersonalSeed(
  ownerId: number,
  maturityDaysMax: number | null,
  maturityDaysMin: number | null = null,
): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO seeds
       (owner_id, common_name, origin, contribution_status, maturity_days_max, maturity_days_min)
     VALUES ($1, 'Nightly Test Plant', 'user_created', 'private', $2, $3)
     RETURNING id`,
    [ownerId, maturityDaysMax, maturityDaysMin],
  );
  return rows[0].id;
}

// "N days ago" is measured in Pacific time, matching the job's notion of today.
const PACIFIC_TODAY = `(NOW() AT TIME ZONE 'America/Los_Angeles')::date`;

async function createPlanting(
  bedId: number,
  gardenId: number,
  overrides: {
    seedId?: number | null;
    cambiumSeedId?: number | null;
    plantingDateDaysAgo?: number | null;
    plantingDate?: string; // YYYY-MM-DD; overrides plantingDateDaysAgo
    indicatorDismissed?: boolean;
    season?: number;
    startMethod?: 'sown' | 'transplanted';
    state?: 'planned' | 'growing'; // planned rows have no planting_date
  } = {},
): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO plantings
       (bed_id, garden_id, season, seed_id, cambium_seed_id, planting_date, indicator_dismissed_at,
        start_method, state, cell_x, cell_y)
     VALUES ($1, $2, $3, $4, $5,
             COALESCE($8::date,
               CASE WHEN $6::int IS NULL THEN NULL ELSE ${PACIFIC_TODAY} - $6::int END),
             CASE WHEN $7::bool THEN NOW() ELSE NULL END,
             $9, $10,
             -- COUNT-derived cell_x only satisfies the one-per-cell unique index
             -- (this suite never deletes plantings mid-test).
             (SELECT COUNT(*)::int FROM plantings WHERE bed_id = $1), 0)
     RETURNING id`,
    [
      bedId,
      gardenId,
      overrides.season ?? CURRENT_YEAR,
      overrides.seedId ?? null,
      overrides.cambiumSeedId ?? null,
      overrides.plantingDateDaysAgo ?? null,
      overrides.indicatorDismissed ?? false,
      overrides.plantingDate ?? null,
      overrides.startMethod ?? 'sown',
      overrides.state ?? 'growing',
    ],
  );
  return rows[0].id;
}

// markedDoneDaysAgo null leaves the event not done. A done event is stamped at
// noon Pacific on that day so it can't straddle a date boundary.
async function createSowingEvent(
  gardenId: number,
  overrides: {
    seedId?: number | null;
    cambiumSeedId?: number | null;
    season?: number;
    markedDoneDaysAgo?: number | null;
  } = {},
): Promise<void> {
  await pool.query(
    `INSERT INTO sowing_events (garden_id, seed_id, cambium_seed_id, season, marked_done_at)
     VALUES ($1, $2, $3, $4,
             CASE WHEN $5::int IS NULL THEN NULL
                  ELSE (${PACIFIC_TODAY} - $5::int + TIME '12:00') AT TIME ZONE 'America/Los_Angeles'
             END)`,
    [
      gardenId,
      overrides.seedId ?? null,
      overrides.cambiumSeedId ?? null,
      overrides.season ?? CURRENT_YEAR,
      overrides.markedDoneDaysAgo === undefined ? 0 : overrides.markedDoneDaysAgo,
    ],
  );
}

// YYYY-MM-DD for the Pacific date `offsetDays` from today.
async function pacificDateKey(offsetDays: number): Promise<string> {
  const { rows } = await pool.query<{ d: string }>(
    `SELECT (${PACIFIC_TODAY} + $1::int)::text AS d`,
    [offsetDays],
  );
  return rows[0].d;
}

async function readGrowth(plantingId: number) {
  const { rows } = await pool.query(
    `SELECT growth_stage_pct, growth_stage, displayed_growth_stage, harvest_ready,
            harvest_window_end::text AS harvest_window_end
     FROM plantings WHERE id = $1`,
    [plantingId],
  );
  const row = rows[0];
  return {
    pct: row.growth_stage_pct === null ? null : Number(row.growth_stage_pct),
    stage: row.growth_stage as number | null,
    displayedStage: row.displayed_growth_stage as number | null,
    harvestReady: row.harvest_ready as boolean,
    windowEnd: row.harvest_window_end as string | null,
  };
}

afterAll(() => pool.end());

describe('deriveGrowth', () => {
  beforeEach(resetDb);

  async function setup() {
    const ownerId = await createAccount();
    const gardenId = await createGarden(ownerId);
    const bedId = await createBed(gardenId);
    return { ownerId, gardenId, bedId };
  }

  it('marks a planting at 100% maturity harvest-ready with growth_stage 5', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 60 });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(100);
    expect(row.stage).toBe(5);
    expect(row.harvestReady).toBe(true);
    expect(row.windowEnd).toBe(await pacificDateKey(-60 + 60 + 14));
  });

  it('marks a planting at 50% maturity as growth_stage 3 and not harvest-ready', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 30 });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(50);
    expect(row.stage).toBe(3);
    expect(row.harvestReady).toBe(false);
  });

  it('grows a dated planting without any done sowing event', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 30 });
    await createSowingEvent(gardenId, { seedId, markedDoneDaysAgo: null });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(50);
    expect(row.stage).toBe(3);
    expect(row.windowEnd).toBe(await pacificDateKey(-30 + 60 + 14));
  });

  it('grows from planting_date and ignores the sowing event date', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 30 });
    await createSowingEvent(gardenId, { seedId, markedDoneDaysAgo: 3 });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(50);
    expect(row.windowEnd).toBe(await pacificDateKey(-30 + 60 + 14));
  });

  it('gives a future planting date stage 1 at 0%', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: -7 });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(0);
    expect(row.stage).toBe(1);
    expect(row.harvestReady).toBe(false);
  });

  it('starts a transplanted planting at stage 2 on the day it is planted', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const sown = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 0 });
    const transplanted = await createPlanting(bedId, gardenId, {
      seedId,
      plantingDateDaysAgo: 0,
      startMethod: 'transplanted',
    });

    await deriveGrowth();

    expect(await readGrowth(sown)).toMatchObject({ pct: 0, stage: 1 });
    expect(await readGrowth(transplanted)).toMatchObject({ pct: 0, stage: 2 });
  });

  it('adds weeks_to_transplant to maturity for sown plantings only', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, null, 65);
    await pool.query('UPDATE seeds SET weeks_to_transplant = 8 WHERE id = $1', [seedId]);
    const sown = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 100 });
    const transplanted = await createPlanting(bedId, gardenId, {
      seedId,
      plantingDateDaysAgo: 100,
      startMethod: 'transplanted',
    });

    await deriveGrowth();

    // Sown: 100 of 65 + 8 * 7 = 121 days.
    const sownRow = await readGrowth(sown);
    expect(sownRow.pct).toBe(82.64);
    expect(sownRow.stage).toBe(4);
    expect(sownRow.harvestReady).toBe(false);
    expect(sownRow.windowEnd).toBe(await pacificDateKey(-100 + 121 + 14));
    // Transplanted: 100 of 65 days.
    const transplantedRow = await readGrowth(transplanted);
    expect(transplantedRow.pct).toBe(100);
    expect(transplantedRow.stage).toBe(5);
    expect(transplantedRow.harvestReady).toBe(true);
    expect(transplantedRow.windowEnd).toBe(await pacificDateKey(-100 + 65 + 14));
  });

  it('takes weeks_to_transplant from the Cambium seed when the planting has no personal seed', async () => {
    const { gardenId, bedId } = await setup();
    const cambiumSeedId = await createCambiumSeed();
    await pool.query(
      'UPDATE cambium.seeds SET maturity_days_min = 65, weeks_to_transplant = 8 WHERE id = $1',
      [cambiumSeedId],
    );
    const plantingId = await createPlanting(bedId, gardenId, {
      cambiumSeedId,
      plantingDateDaysAgo: 100,
    });

    await deriveGrowth();

    expect(await readGrowth(plantingId)).toMatchObject({ pct: 82.64, stage: 4 });
  });

  it('falls back to the Pacific date of created_at when planting_date is null', async () => {
    const { gardenId, bedId } = await setup();
    const cambiumSeedId = await createCambiumSeed();
    await pool.query(`UPDATE cambium.seeds SET maturity_days_max = 60 WHERE id = $1`, [
      cambiumSeedId,
    ]);
    const plantingId = await createPlanting(bedId, gardenId, {
      cambiumSeedId,
      plantingDateDaysAgo: null,
    });
    // 23:30 Pacific: the UTC date is already the next day.
    await pool.query(
      `UPDATE plantings
          SET created_at = (${PACIFIC_TODAY} - 30 + TIME '23:30') AT TIME ZONE 'America/Los_Angeles'
        WHERE id = $1`,
      [plantingId],
    );
    // A done event on another date no longer anchors it.
    await createSowingEvent(gardenId, { cambiumSeedId, markedDoneDaysAgo: 10 });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(50);
    expect(row.stage).toBe(3);
    expect(row.windowEnd).toBe(await pacificDateKey(-30 + 60 + 14));
  });

  it("derives growth on each owner's calendar date, not Pacific's", async () => {
    // 05:00Z on 06-15: 01:00 in New York (06-15) but 22:00 in Los Angeles (06-14).
    const now = new Date('2027-06-15T05:00:00Z');
    const ownerNy = await createAccount();
    const ownerLa = await createAccount();
    await pool.query(`UPDATE accounts SET time_zone = 'America/New_York' WHERE id = $1`, [ownerNy]);
    const gardenNy = await createGarden(ownerNy);
    const gardenLa = await createGarden(ownerLa);
    const seedNy = await createPersonalSeed(ownerNy, 10, 10);
    const seedLa = await createPersonalSeed(ownerLa, 10, 10);
    const plantNy = await createPlanting(await createBed(gardenNy), gardenNy, {
      seedId: seedNy, plantingDate: '2027-06-05', season: 2027,
    });
    const plantLa = await createPlanting(await createBed(gardenLa), gardenLa, {
      seedId: seedLa, plantingDate: '2027-06-05', season: 2027,
    });

    await deriveGrowth({ now });

    // New York: 10 days in, stage 5 and harvest-ready. Pacific: still on day 9.
    expect(await readGrowth(plantNy)).toMatchObject({ pct: 100, stage: 5, harvestReady: true });
    expect(await readGrowth(plantLa)).toMatchObject({ pct: 90, stage: 4, harvestReady: false });
  });

  it('reads a stored zone Postgres does not know as Pacific instead of failing the run', async () => {
    // Same instant as above: New York is on 06-15, Pacific still on 06-14.
    const now = new Date('2027-06-15T05:00:00Z');
    const ownerBad = await createAccount();
    const ownerNy = await createAccount();
    await pool.query(`UPDATE accounts SET time_zone = 'Mars/Base' WHERE id = $1`, [ownerBad]);
    await pool.query(`UPDATE accounts SET time_zone = 'America/New_York' WHERE id = $1`, [ownerNy]);
    const gardenBad = await createGarden(ownerBad);
    const gardenNy = await createGarden(ownerNy);
    const seedBad = await createPersonalSeed(ownerBad, 10, 10);
    const seedNy = await createPersonalSeed(ownerNy, 10, 10);
    const plantBad = await createPlanting(await createBed(gardenBad), gardenBad, {
      seedId: seedBad, plantingDate: '2027-06-05', season: 2027,
    });
    const plantNy = await createPlanting(await createBed(gardenNy), gardenNy, {
      seedId: seedNy, plantingDate: '2027-06-05', season: 2027,
    });

    await deriveGrowth({ now });
    await refreshGardenBadges({ now });
    await purgeOldSowingReminders({ now });

    expect(await readGrowth(plantBad)).toMatchObject({ pct: 90, stage: 4, harvestReady: false });
    expect(await readGrowth(plantNy)).toMatchObject({ pct: 100, stage: 5, harvestReady: true });
  });

  it('uses maturity_days_min for progress and maturity_days_max for the harvest window', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 70, 50);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 50 });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(100);
    expect(row.stage).toBe(5);
    expect(row.harvestReady).toBe(true);
    expect(row.windowEnd).toBe(await pacificDateKey(-50 + 70 + 14));
  });

  it('maps 30% to stage 3 and 70% to stage 4', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, null, 100);
    const at30 = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 30 });
    const at70 = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 70 });

    await deriveGrowth();

    const row30 = await readGrowth(at30);
    expect(row30.pct).toBe(30);
    expect(row30.stage).toBe(3);
    const row70 = await readGrowth(at70);
    expect(row70.pct).toBe(70);
    expect(row70.stage).toBe(4);
    expect(row70.harvestReady).toBe(false);
  });

  it('gives stage 1 and null pct when the seed has no maturity days', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, null);
    // weeks_to_transplant alone must not make maturity non-null.
    await pool.query('UPDATE seeds SET weeks_to_transplant = 6 WHERE id = $1', [seedId]);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 10 });
    const transplanted = await createPlanting(bedId, gardenId, {
      seedId,
      plantingDateDaysAgo: 10,
      startMethod: 'transplanted',
    });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBeNull();
    expect(row.stage).toBe(1);
    expect(row.harvestReady).toBe(false);
    expect(row.windowEnd).toBeNull();
    expect(await readGrowth(transplanted)).toMatchObject({ pct: null, stage: 2, windowEnd: null });
  });

  it('keeps stage 5 but harvest_ready false when indicator_dismissed_at is set', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, {
      seedId,
      plantingDateDaysAgo: 60,
      indicatorDismissed: true,
    });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.stage).toBe(5);
    expect(row.harvestReady).toBe(false);
  });

  it('never marks a previous-season planting harvest-ready', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    // Mid-June of last season: inside CURRENT_YEAR - 1 and well past 60 days ago.
    const plantingId = await createPlanting(bedId, gardenId, {
      seedId,
      plantingDate: `${CURRENT_YEAR - 1}-06-15`,
      season: CURRENT_YEAR - 1,
    });

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.pct).toBe(100);
    expect(row.stage).toBe(5);
    expect(row.harvestReady).toBe(false);
  });

  it('gives a planned planting no stage and never harvest-ready', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, state: 'planned' });

    await deriveGrowth();

    expect(await readGrowth(plantingId)).toMatchObject({
      pct: null,
      stage: null,
      harvestReady: false,
      windowEnd: null,
    });
  });

  it('clears the growth of a row that has become planned', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 60 });
    await deriveGrowth();
    expect(await readGrowth(plantingId)).toMatchObject({ stage: 5, harvestReady: true });

    await pool.query(
      `UPDATE plantings SET state = 'planned', planting_date = NULL WHERE id = $1`,
      [plantingId],
    );
    const result = await deriveGrowth({ plantingIds: [plantingId], db: pool });

    expect(result.affected).toBe(1);
    expect(await readGrowth(plantingId)).toMatchObject({
      pct: null,
      stage: null,
      harvestReady: false,
      windowEnd: null,
    });
  });

  it('derives only the listed plantings when given plantingIds', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const listed = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 30 });
    const other = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 30 });

    const result = await deriveGrowth({ plantingIds: [listed], db: pool });

    expect(result.affected).toBe(1);
    expect(await readGrowth(listed)).toMatchObject({ pct: 50, stage: 3 });
    expect(await readGrowth(other)).toMatchObject({ pct: null, stage: null, windowEnd: null });
  });

  it('leaves unchanged plantings untouched on a second run', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const first = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 30 });
    const second = await createPlanting(bedId, gardenId, {
      seedId: await createPersonalSeed(ownerId, 60),
      plantingDateDaysAgo: 30,
    });

    const firstRun = await deriveGrowth();
    expect(firstRun.affected).toBe(2);
    const readUpdatedAt = async () => {
      const { rows } = await pool.query<{ id: number; updated_at: Date }>(
        `SELECT id, updated_at FROM plantings WHERE id = ANY($1::int[]) ORDER BY id`,
        [[first, second]],
      );
      return rows.map((r) => r.updated_at.toISOString());
    };
    const before = await readUpdatedAt();

    const secondRun = await deriveGrowth();

    expect(secondRun.affected).toBe(0);
    expect(await readUpdatedAt()).toEqual(before);
  });

  it('does not write displayed_growth_stage', async () => {
    const { ownerId, gardenId, bedId } = await setup();
    const seedId = await createPersonalSeed(ownerId, 60);
    const plantingId = await createPlanting(bedId, gardenId, { seedId, plantingDateDaysAgo: 60 });
    await pool.query(`UPDATE plantings SET displayed_growth_stage = 2 WHERE id = $1`, [plantingId]);

    await deriveGrowth();

    const row = await readGrowth(plantingId);
    expect(row.stage).toBe(5);
    expect(row.displayedStage).toBe(2);
  });
});

describe('refreshGardenBadges', () => {
  beforeEach(resetDb);

  it('counts harvest-ready, non-dismissed plantings per garden', async () => {
    const ownerId = await createAccount();
    const gardenA = await createGarden(ownerId);
    const gardenB = await createGarden(ownerId);
    const bedA = await createBed(gardenA);
    const bedB = await createBed(gardenB);
    const cambiumSeedId = await createCambiumSeed();

    const pA1 = await createPlanting(bedA, gardenA, { cambiumSeedId });
    const pA2 = await createPlanting(bedA, gardenA, { cambiumSeedId });
    await createPlanting(bedA, gardenA, { cambiumSeedId }); // control: stays not harvest-ready
    const pB1 = await createPlanting(bedB, gardenB, { cambiumSeedId });

    await pool.query(`UPDATE plantings SET harvest_ready = true WHERE id = ANY($1::int[])`, [
      [pA1, pA2, pB1],
    ]);

    await refreshGardenBadges();

    const { rows } = await pool.query<{ id: number; harvestable_count: number }>(
      `SELECT id, harvestable_count FROM gardens WHERE id = ANY($1::int[])`,
      [[gardenA, gardenB]],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.harvestable_count]));
    expect(byId[gardenA]).toBe(2);
    expect(byId[gardenB]).toBe(1);
  });

  it('flags has_companion_warnings only for antagonistic pairs at or above the confidence threshold', async () => {
    const ownerId = await createAccount();

    async function insertCompanion(
      seedId: number,
      companionSeedId: number,
      relationship: 'beneficial' | 'antagonistic' | 'neutral',
      confidence: number,
    ) {
      await pool.query(
        `INSERT INTO cambium.companions (seed_id, companion_seed_id, relationship, confidence)
         VALUES ($1, $2, $3, $4)`,
        [seedId, companionSeedId, relationship, confidence],
      );
    }

    async function gardenWith(first: number, second: number): Promise<number> {
      const gardenId = await createGarden(ownerId);
      const bedId = await createBed(gardenId);
      await createPlanting(bedId, gardenId, { cambiumSeedId: first });
      await createPlanting(bedId, gardenId, { cambiumSeedId: second });
      return gardenId;
    }

    // Forward: row stored as (p1 seed -> p2 seed), at exactly the threshold.
    const fwdA = await createCambiumSeed();
    const fwdB = await createCambiumSeed();
    await insertCompanion(fwdA, fwdB, 'antagonistic', 40);
    const gardenForward = await gardenWith(fwdA, fwdB);

    // Reverse: row stored as (p2 seed -> p1 seed).
    const revA = await createCambiumSeed();
    const revB = await createCambiumSeed();
    await insertCompanion(revB, revA, 'antagonistic', 80);
    const gardenReverse = await gardenWith(revA, revB);

    // Antagonistic but below threshold.
    const lowA = await createCambiumSeed();
    const lowB = await createCambiumSeed();
    await insertCompanion(lowA, lowB, 'antagonistic', 39);
    const gardenLowConfidence = await gardenWith(lowA, lowB);

    // Beneficial at high confidence.
    const benA = await createCambiumSeed();
    const benB = await createCambiumSeed();
    await insertCompanion(benA, benB, 'beneficial', 90);
    const gardenBeneficial = await gardenWith(benA, benB);

    await refreshGardenBadges();

    const { rows } = await pool.query<{ id: number; has_companion_warnings: boolean }>(
      `SELECT id, has_companion_warnings FROM gardens WHERE id = ANY($1::int[])`,
      [[gardenForward, gardenReverse, gardenLowConfidence, gardenBeneficial]],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.has_companion_warnings]));
    expect(byId[gardenForward]).toBe(true);
    expect(byId[gardenReverse]).toBe(true);
    expect(byId[gardenLowConfidence]).toBe(false);
    expect(byId[gardenBeneficial]).toBe(false);
  });

  it('ignores held companion rows for has_companion_warnings and keeps active ones', async () => {
    const ownerId = await createAccount();

    async function gardenWith(first: number, second: number): Promise<number> {
      const gardenId = await createGarden(ownerId);
      const bedId = await createBed(gardenId);
      await createPlanting(bedId, gardenId, { cambiumSeedId: first });
      await createPlanting(bedId, gardenId, { cambiumSeedId: second });
      return gardenId;
    }

    const heldA = await createCambiumSeed();
    const heldB = await createCambiumSeed();
    await pool.query(
      `INSERT INTO cambium.companions (seed_id, companion_seed_id, relationship, confidence, status)
       VALUES ($1, $2, 'antagonistic', 90, 'held')`,
      [heldA, heldB],
    );
    const gardenHeld = await gardenWith(heldA, heldB);

    const activeA = await createCambiumSeed();
    const activeB = await createCambiumSeed();
    await pool.query(
      `INSERT INTO cambium.companions (seed_id, companion_seed_id, relationship, confidence, status)
       VALUES ($1, $2, 'antagonistic', 90, 'active')`,
      [activeA, activeB],
    );
    const gardenActive = await gardenWith(activeA, activeB);

    await refreshGardenBadges();

    const { rows } = await pool.query<{ id: number; has_companion_warnings: boolean }>(
      `SELECT id, has_companion_warnings FROM gardens WHERE id = ANY($1::int[])`,
      [[gardenHeld, gardenActive]],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.has_companion_warnings]));
    expect(byId[gardenHeld]).toBe(false);
    expect(byId[gardenActive]).toBe(true);
  });
});

describe('purgeExpiredGuests', () => {
  // Old rows stored full URLs under this base; kept as fixtures only.
  const BASE = 'https://cdn.example.com';

  beforeEach(async () => {
    await resetDb();
    deleteFromR2Mock.mockReset().mockResolvedValue(undefined);
  });

  async function createGuestWithThumbnail(
    token: string,
    opts: { migratedToAccountId?: number; thumbnail?: boolean } = {},
  ): Promise<{ sessionId: string; gardenId: number }> {
    const { rows: sessions } = await pool.query<{ id: string }>(
      `INSERT INTO guest_sessions (token_hash, expires_at, migrated_at, account_id)
       VALUES ($1, NOW() - INTERVAL '1 day',
               CASE WHEN $2::int IS NULL THEN NULL ELSE NOW() END, $2::int)
       RETURNING id`,
      [token, opts.migratedToAccountId ?? null],
    );
    const sessionId = sessions[0].id;
    const { rows: gardens } = await pool.query<{ id: number }>(
      `INSERT INTO gardens (guest_session_id, name, style, zone)
       VALUES ($1, 'Guest garden', 'grid', '7a') RETURNING id`,
      [sessionId],
    );
    const gardenId = gardens[0].id;
    if (opts.thumbnail !== false) {
      await pool.query(`UPDATE gardens SET thumbnail_url = $1 WHERE id = $2`, [
        `${BASE}/garden-thumbnails/${gardenId}/x.png`,
        gardenId,
      ]);
    }
    return { sessionId, gardenId };
  }

  async function sessionIds(): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM guest_sessions');
    return rows.map((r) => r.id);
  }

  async function gardenIds(): Promise<number[]> {
    const { rows } = await pool.query<{ id: number }>('SELECT id FROM gardens');
    return rows.map((r) => r.id);
  }

  it('queues the thumbnail folder of an expired guest and deletes the session', async () => {
    const { sessionId, gardenId } = await createGuestWithThumbnail('nightly-guest-thumb');

    const { affected } = await purgeExpiredGuests();

    expect(affected).toBe(1);
    expect(await queued()).toEqual([
      { bucket: 'public', path: `garden-thumbnails/${gardenId}/`, is_prefix: true },
    ]);
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
    expect(await sessionIds()).not.toContain(sessionId);
    expect(await gardenIds()).not.toContain(gardenId);
  });

  it('queues nothing for an expired guest garden without a thumbnail', async () => {
    const { sessionId, gardenId } = await createGuestWithThumbnail('nightly-guest-nothumb', {
      thumbnail: false,
    });

    const { affected } = await purgeExpiredGuests();

    expect(affected).toBe(1);
    expect(await queued()).toEqual([]);
    expect(await sessionIds()).not.toContain(sessionId);
    expect(await gardenIds()).not.toContain(gardenId);
  });

  it('does not touch a migrated guest session or its thumbnail', async () => {
    const ownerId = await createAccount();
    const { sessionId, gardenId } = await createGuestWithThumbnail('nightly-guest-migrated', {
      migratedToAccountId: ownerId,
    });

    await purgeExpiredGuests();

    expect(await queued()).toEqual([]);
    expect(await sessionIds()).toContain(sessionId);
    expect(await gardenIds()).toContain(gardenId);
  });

  it('deletes expired non-migrated sessions but keeps expired migrated sessions', async () => {
    const ownerId = await createAccount();
    await pool.query(
      `INSERT INTO guest_sessions (token_hash, expires_at, migrated_at)
       VALUES ('nightly-expired-not-migrated', NOW() - INTERVAL '1 day', NULL)`,
    );
    await pool.query(
      `INSERT INTO guest_sessions (token_hash, expires_at, migrated_at, account_id)
       VALUES ('nightly-expired-migrated', NOW() - INTERVAL '1 day', NOW(), $1)`,
      [ownerId],
    );

    await purgeExpiredGuests();

    const { rows } = await pool.query<{ token_hash: string }>('SELECT token_hash FROM guest_sessions');
    const tokens = rows.map((r) => r.token_hash);
    expect(tokens).not.toContain('nightly-expired-not-migrated');
    expect(tokens).toContain('nightly-expired-migrated');
  });

  it('deletes expired email verification tokens and keeps live ones', async () => {
    const ownerId = await createAccount();
    await pool.query(
      `INSERT INTO email_verification_tokens (account_id, email, token_hash, expires_at)
       VALUES ($1, 'v@example.com', 'nightly-vt-expired', NOW() - INTERVAL '1 hour'),
              ($1, 'v@example.com', 'nightly-vt-live', NOW() + INTERVAL '1 hour')`,
      [ownerId],
    );

    const { affected } = await purgeExpiredGuests();

    expect(affected).toBe(1);
    const { rows } = await pool.query<{ token_hash: string }>(
      'SELECT token_hash FROM email_verification_tokens',
    );
    expect(rows.map((r) => r.token_hash)).toEqual(['nightly-vt-live']);
  });

  it('deletes expired pending Google takeovers and keeps live ones', async () => {
    const ownerId = await createAccount();
    await pool.query(
      `INSERT INTO pending_takeovers (token_hash, account_id, provider, provider_user_id, email, display_name,
                                      access_token_encrypted, expires_at)
       VALUES ('nightly-pt-expired', $1, 'google', 'g-1', 'p@example.com', 'P', '\\x00', NOW() - INTERVAL '1 minute'),
              ('nightly-pt-live', $1, 'google', 'g-2', 'p@example.com', 'P', '\\x00', NOW() + INTERVAL '10 minutes')`,
      [ownerId],
    );

    const { affected } = await purgeExpiredGuests();

    expect(affected).toBe(1);
    const { rows } = await pool.query<{ token_hash: string }>('SELECT token_hash FROM pending_takeovers');
    expect(rows.map((r) => r.token_hash)).toEqual(['nightly-pt-live']);
  });
});

describe('purgeExpiredGuests — empty guests and batching', () => {
  beforeEach(async () => {
    await resetDb();
    await pool.query('TRUNCATE email_change_tokens');
    deleteFromR2Mock.mockReset().mockResolvedValue(undefined);
  });

  let tokenCounter = 0;
  async function insertGuest(createdAgo: string, opts: { expired?: boolean; migratedTo?: number } = {}) {
    tokenCounter += 1;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO guest_sessions (token_hash, created_at, expires_at, migrated_at, account_id)
       VALUES ($1, NOW() - $2::interval,
               CASE WHEN $3::boolean THEN NOW() - INTERVAL '1 hour' ELSE NOW() + INTERVAL '20 days' END,
               CASE WHEN $4::int IS NULL THEN NULL ELSE NOW() END, $4::int)
       RETURNING id`,
      [`empty-guest-${tokenCounter}`, createdAgo, opts.expired ?? false, opts.migratedTo ?? null],
    );
    return rows[0].id;
  }

  async function existingIds(): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM guest_sessions');
    return rows.map((r) => r.id);
  }

  it('deletes a guest older than 2 days that owns nothing', async () => {
    const id = await insertGuest('3 days');
    const { affected } = await purgeExpiredGuests();
    expect(affected).toBe(1);
    expect(await existingIds()).not.toContain(id);
  });

  it('keeps an old guest that has a garden', async () => {
    const id = await insertGuest('3 days');
    await pool.query(
      `INSERT INTO gardens (guest_session_id, name, style, zone) VALUES ($1, 'Kept', 'grid', '7a')`,
      [id],
    );
    await purgeExpiredGuests();
    expect(await existingIds()).toContain(id);
  });

  it('keeps an old guest that has a seed', async () => {
    const id = await insertGuest('3 days');
    await pool.query(
      `INSERT INTO seeds (guest_session_id, common_name, origin) VALUES ($1, 'Tomato', 'user_created')`,
      [id],
    );
    await purgeExpiredGuests();
    expect(await existingIds()).toContain(id);
  });

  it('keeps an empty guest younger than 2 days', async () => {
    const id = await insertGuest('1 day');
    await purgeExpiredGuests();
    expect(await existingIds()).toContain(id);
  });

  it('keeps an old session that belongs to an account', async () => {
    const accountId = await createAccount();
    const id = await insertGuest('3 days', { migratedTo: accountId });
    await purgeExpiredGuests();
    expect(await existingIds()).toContain(id);
  });

  it('works through more empty guests than one batch', async () => {
    for (let i = 0; i < 5; i++) await insertGuest('3 days');
    const { affected } = await purgeExpiredGuests({ batchSize: 2 });
    expect(affected).toBe(5);
    expect(await existingIds()).toHaveLength(0);
  });

  it('works through more expired guests than one batch', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await insertGuest('1 hour', { expired: true });
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO gardens (guest_session_id, name, style, zone) VALUES ($1, 'G', 'grid', '7a') RETURNING id`,
        [id],
      );
      await pool.query('UPDATE gardens SET thumbnail_url = $1 WHERE id = $2', [
        `https://cdn.example.com/garden-thumbnails/${rows[0].id}/x.png`,
        rows[0].id,
      ]);
      ids.push(id);
    }

    const { affected } = await purgeExpiredGuests({ batchSize: 1 });

    expect(affected).toBe(3);
    expect(await existingIds()).toHaveLength(0);
    expect(await queued()).toHaveLength(3);
  });

  it('drops email-change tokens older than 30 days and keeps newer ones', async () => {
    const accountId = await createAccount();
    await pool.query(
      `INSERT INTO email_change_tokens (account_id, token_hash, new_email, expires_at, created_at, used_at)
       VALUES ($1, 'old-hash', 'old@example.com', NOW() - INTERVAL '30 days', NOW() - INTERVAL '31 days', NOW()),
              ($1, 'new-hash', 'new@example.com', NOW() + INTERVAL '1 day', NOW() - INTERVAL '1 day', NULL)`,
      [accountId],
    );
    await purgeExpiredGuests();
    const { rows } = await pool.query<{ token_hash: string }>('SELECT token_hash FROM email_change_tokens');
    expect(rows.map((r) => r.token_hash)).toEqual(['new-hash']);
  });

  async function insertAccountSession(accountId: number, expiredAgo: string): Promise<string> {
    tokenCounter += 1;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO guest_sessions (token_hash, created_at, expires_at, migrated_at, account_id)
       VALUES ($1, NOW() - INTERVAL '60 days', NOW() - $2::interval, NOW() - INTERVAL '60 days', $3)
       RETURNING id`,
      [`account-session-${tokenCounter}`, expiredAgo, accountId],
    );
    return rows[0].id;
  }

  it('deletes account sessions expired over 30 days ago and keeps newer ones', async () => {
    const accountId = await createAccount();
    const old = await insertAccountSession(accountId, '31 days');
    const recent = await insertAccountSession(accountId, '29 days');

    await purgeExpiredGuests();

    const ids = await existingIds();
    expect(ids).not.toContain(old);
    expect(ids).toContain(recent);
  });

  it('keeps an old expired account session that still owns a guest garden', async () => {
    const accountId = await createAccount();
    const id = await insertAccountSession(accountId, '31 days');
    await pool.query(
      `INSERT INTO gardens (guest_session_id, name, style, zone) VALUES ($1, 'Unmerged', 'grid', '7a')`,
      [id],
    );

    await purgeExpiredGuests();

    expect(await existingIds()).toContain(id);
  });

  it('keeps an old expired account session that still owns a guest seed', async () => {
    const accountId = await createAccount();
    const id = await insertAccountSession(accountId, '31 days');
    await pool.query(
      `INSERT INTO seeds (guest_session_id, common_name, origin) VALUES ($1, 'Tomato', 'user_created')`,
      [id],
    );

    await purgeExpiredGuests();

    expect(await existingIds()).toContain(id);
  });

  it('sweeps expired account sessions in batches', async () => {
    const accountId = await createAccount();
    for (let i = 0; i < 5; i += 1) await insertAccountSession(accountId, '40 days');

    const { affected } = await purgeExpiredGuests({ batchSize: 2 });

    expect(affected).toBe(5);
    expect(await existingIds()).toEqual([]);
  });
});

describe('purgeReadNotifications', () => {
  beforeEach(resetDb);

  it('deletes notifications read over 90 days ago, keeping unread and recently read ones', async () => {
    const accountId = await createAccount();
    const insert = async (readDaysAgo: number | null, createdDaysAgo: number) => {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO notifications (account_id, type, read_at, created_at)
         VALUES ($1, 'contribution_approved',
                 CASE WHEN $2::int IS NULL THEN NULL ELSE NOW() - make_interval(days => $2::int) END,
                 NOW() - make_interval(days => $3::int))
         RETURNING id`,
        [accountId, readDaysAgo, createdDaysAgo],
      );
      return rows[0].id;
    };
    const oldRead = await insert(91, 100);
    const oldUnread = await insert(null, 100);
    const recentRead = await insert(10, 20);

    const { affected } = await purgeReadNotifications();

    expect(affected).toBe(1);
    const { rows } = await pool.query<{ id: number }>('SELECT id FROM notifications');
    const ids = rows.map((r) => r.id);
    expect(ids).not.toContain(oldRead);
    expect(ids).toContain(oldUnread);
    expect(ids).toContain(recentRead);
  });
});

describe('purgeExpiredGuests — time zone only', () => {
  beforeEach(async () => {
    await resetDb();
    deleteFromR2Mock.mockReset().mockResolvedValue(undefined);
  });

  it('purges a guest over 2 days old whose only stored value is its time zone', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO guest_sessions (token_hash, created_at, expires_at, time_zone, time_zone_set_by_user)
       VALUES ('tz-only-guest', NOW() - INTERVAL '3 days', NOW() + INTERVAL '20 days',
               'America/New_York', true)
       RETURNING id`,
    );

    const { affected } = await purgeExpiredGuests();

    expect(affected).toBe(1);
    const { rows: left } = await pool.query('SELECT 1 FROM guest_sessions WHERE id = $1', [rows[0].id]);
    expect(left).toEqual([]);
  });
});

describe('purgeOldSowingReminders', () => {
  beforeEach(resetDb);

  it('deletes reminder rows from past seasons and keeps the current and next season', async () => {
    const gardenId = await createGarden(await createAccount());
    for (const season of [CURRENT_YEAR - 2, CURRENT_YEAR - 1, CURRENT_YEAR, CURRENT_YEAR + 1]) {
      await pool.query(
        `INSERT INTO sowing_reminders_sent (garden_id, seed_key, season, window_kind, reminder)
         VALUES ($1, 'cambium:1', $2, 'indoor_start', 'open')`,
        [gardenId, season],
      );
    }

    const { affected } = await purgeOldSowingReminders();

    expect(affected).toBe(2);
    const { rows } = await pool.query<{ season: number }>(
      'SELECT season FROM sowing_reminders_sent ORDER BY season',
    );
    expect(rows.map((r) => r.season)).toEqual([CURRENT_YEAR, CURRENT_YEAR + 1]);
  });
});

describe('purgeScheduledAccounts', () => {
  // Old rows stored full URLs under this base; kept as fixtures only.
  const BASE = 'https://cdn.example.com';

  beforeEach(async () => {
    await resetDb();
    deleteFromR2Mock.mockReset().mockResolvedValue(undefined);
    exportsBucketMock.mockReset().mockReturnValue('test-exports');
    teardownCustomerMock.mockReset().mockResolvedValue(undefined);
  });

  it('tears down the Stripe customer before deleting the account', async () => {
    const id = await createAccount({ deletionScheduledAtDaysAgo: 31, stripeSubscriptionId: 'sub_purge' });
    await pool.query("UPDATE accounts SET stripe_customer_id = 'cus_purge' WHERE id = $1", [id]);

    const { affected } = await purgeScheduledAccounts();
    expect(affected).toBe(1);
    expect(teardownCustomerMock).toHaveBeenCalledWith({ subId: 'sub_purge', customerId: 'cus_purge', accountId: id });
  });

  it('purges a displaced account like any other, leaving the owner\'s invite alone', async () => {
    const id = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    await createGarden(id);
    await pool.query(
      `UPDATE accounts SET email = 'displaced-' || id || '@displaced.invalid', displaced_at = deletion_scheduled_at,
                           stripe_customer_id = 'cus_displaced'
        WHERE id = $1`,
      [id],
    );
    await pool.query("INSERT INTO beta_invites (email) VALUES ('owner@example.com')");

    const { affected } = await purgeScheduledAccounts();
    expect(affected).toBe(1);
    expect(teardownCustomerMock).toHaveBeenCalledWith({ subId: null, customerId: 'cus_displaced', accountId: id });
    expect(await accountIds()).not.toContain(id);
    expect((await pool.query('SELECT 1 FROM gardens WHERE owner_id = $1', [id])).rows).toHaveLength(0);
    expect((await pool.query("SELECT 1 FROM beta_invites WHERE email = 'owner@example.com'")).rows).toHaveLength(1);
    await pool.query('DELETE FROM beta_invites');
  });

  it('keeps the account when Stripe teardown fails', async () => {
    const id = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    await pool.query("UPDATE accounts SET stripe_customer_id = 'cus_keep' WHERE id = $1", [id]);
    teardownCustomerMock.mockRejectedValueOnce(new Error('stripe down'));

    const { affected, failed } = await purgeScheduledAccounts();
    expect(affected).toBe(0);
    expect(failed).toBe(1);
    expect(await accountIds()).toContain(id);
    expect(await queued()).toEqual([]);
  });

  it('keeps the account when its deletion is cancelled between the scan and the purge', async () => {
    const id = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    await createPersonalSeed(id, 60);
    teardownCustomerMock.mockImplementationOnce(async () => {
      await pool.query('UPDATE accounts SET deletion_scheduled_at = NULL WHERE id = $1', [id]);
    });

    const { affected, failed } = await purgeScheduledAccounts();
    expect(affected).toBe(0);
    // A cancelled deletion isn't a failure.
    expect(failed).toBe(0);
    expect(await accountIds()).toContain(id);
    expect(await queued()).toEqual([]);
  });

  it('counts a purge that rolls back as failed and keeps the account', async () => {
    const id = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const realConnect = jobDb.connect.bind(jobDb) as (cb?: unknown) => Promise<PoolClient>;
    const patched: Array<[PoolClient, PoolClient['query']]> = [];
    const spy = vi.spyOn(jobDb, 'connect').mockImplementation(((cb?: unknown) => {
      // Pool.query checks out its client via connect(callback); pass those through.
      if (typeof cb === 'function') return realConnect(cb);
      return (async () => {
        const client = await realConnect();
        const realQuery = client.query;
        patched.push([client, realQuery]);
        client.query = ((...args: unknown[]) =>
          typeof args[0] === 'string' && args[0].includes('DELETE FROM feedback_submissions')
            ? Promise.reject(new Error('boom'))
            : (realQuery as (...a: unknown[]) => unknown).apply(client, args)) as PoolClient['query'];
        return client;
      })();
    }) as never);
    try {
      const { affected, failed } = await purgeScheduledAccounts();
      expect(affected).toBe(0);
      expect(failed).toBe(1);
    } finally {
      spy.mockRestore();
      // Pooled clients are reused, so restore their real query method.
      for (const [client, realQuery] of patched) client.query = realQuery;
    }
    expect(await accountIds()).toContain(id);
  });

  it('purges the other accounts in a batch when one teardown fails', async () => {
    const first = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const second = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    await pool.query("UPDATE accounts SET stripe_customer_id = 'cus_first' WHERE id = $1", [first]);
    await pool.query("UPDATE accounts SET stripe_customer_id = 'cus_second' WHERE id = $1", [second]);
    teardownCustomerMock.mockImplementation(async ({ customerId }) => {
      if (customerId === 'cus_first') throw new Error('stripe down');
    });

    const { affected, failed } = await purgeScheduledAccounts();
    expect(affected).toBe(1);
    expect(failed).toBe(1);
    const ids = await accountIds();
    expect(ids).toContain(first);
    expect(ids).not.toContain(second);
  });

  async function createSeedPhoto(seedId: number, key: string): Promise<void> {
    await pool.query(
      `INSERT INTO seed_photos (seed_id, storage_url, r2_key) VALUES ($1, $2, $3)`,
      [seedId, `${BASE}/${key}`, key],
    );
  }

  async function createHarvestEntry(gardenId: number, keys: string[]): Promise<number> {
    const photos = keys.map((key) => ({ key, url: `${BASE}/${key}` }));
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO harvest_entries (garden_id, photos) VALUES ($1, $2::jsonb) RETURNING id`,
      [gardenId, JSON.stringify(photos)],
    );
    return rows[0].id;
  }

  async function createExportJob(accountId: number, status = 'complete'): Promise<number> {
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO data_export_jobs (account_id, status) VALUES ($1, $2) RETURNING id`,
      [accountId, status],
    );
    return rows[0].id;
  }

  async function accountIds(): Promise<number[]> {
    const { rows } = await pool.query<{ id: number }>('SELECT id FROM accounts');
    return rows.map((r) => r.id);
  }

  it('deletes accounts 31 days past their scheduled deletion but keeps ones 29 days past', async () => {
    const idPastGrace = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const idWithinGrace = await createAccount({ deletionScheduledAtDaysAgo: 29 });

    await purgeScheduledAccounts();

    const ids = await accountIds();
    expect(ids).not.toContain(idPastGrace);
    expect(ids).toContain(idWithinGrace);
  });

  it("deletes the purged account's beta invite, whatever the case of its stored email", async () => {
    await pool.query('DELETE FROM beta_invites');
    const purged = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const mixed = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const kept = await createAccount({ deletionScheduledAtDaysAgo: 29 });
    await pool.query(`UPDATE accounts SET email = 'Mixed-Case@Example.com' WHERE id = $1`, [mixed]);
    await pool.query(
      `INSERT INTO beta_invites (email)
         SELECT lower(email) FROM accounts WHERE id = ANY($1::int[])
         UNION ALL SELECT 'no-account@example.com'`,
      [[purged, mixed, kept]],
    );

    const { affected } = await purgeScheduledAccounts();

    expect(affected).toBe(2);
    const { rows } = await pool.query<{ email: string }>('SELECT email FROM beta_invites ORDER BY email');
    const { rows: keptRows } = await pool.query<{ email: string }>(
      'SELECT email FROM accounts WHERE id = $1',
      [kept],
    );
    expect(rows.map((r) => r.email)).toEqual(['no-account@example.com', keptRows[0].email].sort());
  });

  it('queues every folder the account owns in the same transaction as the delete', async () => {
    const accountId = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const seedId = await createPersonalSeed(accountId, 60);
    await createSeedPhoto(seedId, `seed-photos/${seedId}/a.jpg`);
    const gardenId = await createGarden(accountId);
    const harvestId = await createHarvestEntry(gardenId, ['harvest-photos/1/x.jpg']);
    await createExportJob(accountId);

    const { affected } = await purgeScheduledAccounts();

    expect(affected).toBe(1);
    expect(await accountIds()).not.toContain(accountId);
    const rows = await queued();
    expect(rows).toEqual(
      expect.arrayContaining([
        { bucket: 'public', path: `seed-photos/${seedId}/`, is_prefix: true },
        { bucket: 'public', path: `garden-thumbnails/${gardenId}/`, is_prefix: true },
        { bucket: 'public', path: `harvest-photos/${harvestId}/`, is_prefix: true },
        { bucket: 'exports', path: `exports/${accountId}/`, is_prefix: true },
      ]),
    );
    expect(rows).toHaveLength(4);
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
  });

  it("deletes the account's sessions and queues their pending guest gardens", async () => {
    const accountId = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const { rows: sessions } = await pool.query<{ id: string }>(
      `INSERT INTO guest_sessions (token_hash, expires_at, account_id, migrated_at)
       VALUES ('purge-linked', NOW() + INTERVAL '1 day', $1, NOW()) RETURNING id`,
      [accountId],
    );
    const sessionId = sessions[0].id;
    const { rows: gardens } = await pool.query<{ id: number }>(
      `INSERT INTO gardens (guest_session_id, name, style, zone)
       VALUES ($1, 'Pending guest garden', 'grid', '7a') RETURNING id`,
      [sessionId],
    );
    const gardenId = gardens[0].id;
    const harvestId = await createHarvestEntry(gardenId, ['harvest-photos/1/x.jpg']);

    const { affected } = await purgeScheduledAccounts();

    expect(affected).toBe(1);
    expect((await pool.query('SELECT id FROM gardens WHERE id = $1', [gardenId])).rows).toHaveLength(0);
    expect((await pool.query('SELECT id FROM guest_sessions WHERE id = $1', [sessionId])).rows).toHaveLength(0);
    expect(await queued()).toEqual(
      expect.arrayContaining([
        { bucket: 'public', path: `garden-thumbnails/${gardenId}/`, is_prefix: true },
        { bucket: 'public', path: `harvest-photos/${harvestId}/`, is_prefix: true },
      ]),
    );
  });

  it('does not touch the files of an account still within its grace period', async () => {
    const accountId = await createAccount({ deletionScheduledAtDaysAgo: 29 });
    const seedId = await createPersonalSeed(accountId, 60);
    await createSeedPhoto(seedId, 'seed-photos/keep.jpg');
    const gardenId = await createGarden(accountId);
    await createHarvestEntry(gardenId, ['harvest-photos/keep.jpg']);

    const { affected } = await purgeScheduledAccounts();

    expect(affected).toBe(0);
    expect(await queued()).toEqual([]);
    expect(await accountIds()).toContain(accountId);
  });

  async function rate(seedId: number, accountId: number, rating: number): Promise<void> {
    await pool.query(
      'INSERT INTO cambium.seed_ratings (seed_id, account_id, rating) VALUES ($1, $2, $3)',
      [seedId, accountId, rating],
    );
  }

  async function seedAggregate(seedId: number) {
    const { rows } = await pool.query<{ rating_count: number; aggregate_rating: string | null }>(
      'SELECT rating_count, aggregate_rating FROM cambium.seeds WHERE id = $1',
      [seedId],
    );
    return { count: rows[0].rating_count, avg: rows[0].aggregate_rating === null ? null : Number(rows[0].aggregate_rating) };
  }

  it("deletes the account's feedback and usage events", async () => {
    const purged = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const kept = await createAccount();
    await pool.query('TRUNCATE feedback_submissions, usage_events');
    for (const id of [purged, kept]) {
      await pool.query(
        "INSERT INTO feedback_submissions (user_id, category, message) VALUES ($1, 'general', 'hello')",
        [id],
      );
      await pool.query(
        "INSERT INTO usage_events (user_id, session_id, event_key) VALUES ($1, 'sess', 'garden_opened')",
        [id],
      );
    }

    await purgeScheduledAccounts();

    const { rows: feedback } = await pool.query<{ user_id: number | null }>('SELECT user_id FROM feedback_submissions');
    expect(feedback).toEqual([{ user_id: kept }]);
    const { rows: events } = await pool.query<{ user_id: number | null }>('SELECT user_id FROM usage_events');
    expect(events).toEqual([{ user_id: kept }]);
  });

  it("deletes the account's ratings and recomputes the seeds' aggregates", async () => {
    const purged = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    const other = await createAccount();
    const shared = await createCambiumSeed();
    const solo = await createCambiumSeed();
    await rate(shared, purged, 1);
    await rate(shared, other, 4);
    await rate(solo, purged, 5);
    await pool.query(
      `UPDATE cambium.seeds s SET rating_count = r.n, aggregate_rating = r.avg
         FROM (SELECT seed_id, COUNT(*)::int AS n, ROUND(AVG(rating)::numeric, 2) AS avg
                 FROM cambium.seed_ratings GROUP BY seed_id) r
        WHERE s.id = r.seed_id`,
    );

    await purgeScheduledAccounts();

    const { rows } = await pool.query('SELECT 1 FROM cambium.seed_ratings WHERE account_id = $1', [purged]);
    expect(rows).toHaveLength(0);
    expect(await seedAggregate(shared)).toEqual({ count: 1, avg: 4 });
    expect(await seedAggregate(solo)).toEqual({ count: 0, avg: null });
  });
});

describe('purgeStaleBetaInvites', () => {
  beforeEach(async () => {
    await resetDb();
    await pool.query('DELETE FROM beta_invites');
  });

  async function invite(email: string, daysAgo: number): Promise<void> {
    await pool.query(
      `INSERT INTO beta_invites (email, added_at) VALUES ($1, NOW() - ($2::text || ' days')::interval)`,
      [email, daysAgo],
    );
  }

  it('deletes unused invites over 180 days old and keeps young ones and ones with accounts', async () => {
    const accountId = await createAccount();
    const { rows } = await pool.query<{ email: string }>('SELECT email FROM accounts WHERE id = $1', [
      accountId,
    ]);
    await invite('stale@example.com', 181);
    await invite('young@example.com', 179);
    await invite(rows[0].email, 400);

    const { affected } = await purgeStaleBetaInvites();

    expect(affected).toBe(1);
    const { rows: left } = await pool.query<{ email: string }>(
      'SELECT email FROM beta_invites ORDER BY email',
    );
    expect(left.map((r) => r.email)).toEqual([rows[0].email, 'young@example.com'].sort());
  });

  it('keeps an old invite whose account email differs only in case', async () => {
    const accountId = await createAccount();
    await pool.query(`UPDATE accounts SET email = 'Old-Mixed@Example.com' WHERE id = $1`, [accountId]);
    await invite('old-mixed@example.com', 400);

    expect((await purgeStaleBetaInvites()).affected).toBe(0);
    expect((await pool.query('SELECT 1 FROM beta_invites')).rowCount).toBe(1);
  });
});

describe('checkSubscriptionDowngrades', () => {
  beforeEach(resetDb);

  it('skips the task when billing is off', async () => {
    const original = getServerConfig();
    const id = await createAccount({
      subscriptionTier: 'supporter',
      stripeSubscriptionId: 'sub_off_test',
      subscriptionInterval: 'monthly',
      subscriptionPeriodEndDaysAgo: 1,
    });
    setServerConfigForTests({ ...original, billing: 'off' });
    try {
      expect(await checkSubscriptionDowngrades()).toEqual({ affected: 0 });
    } finally {
      setServerConfigForTests(original);
    }
    const { rows } = await pool.query('SELECT subscription_tier FROM accounts WHERE id = $1', [id]);
    expect(rows[0].subscription_tier).toBe('supporter');
  });

  it('downgrades expired monthly supporters but leaves lifetime accounts untouched', async () => {
    const monthlyId = await createAccount({
      subscriptionTier: 'supporter',
      stripeSubscriptionId: 'sub_monthly_test',
      subscriptionInterval: 'monthly',
      subscriptionPeriodEndDaysAgo: 1,
    });
    const lifetimeId = await createAccount({
      subscriptionTier: 'supporter',
      stripeSubscriptionId: 'sub_lifetime_test',
      subscriptionInterval: 'lifetime',
      subscriptionPeriodEndDaysAgo: 1,
    });

    await checkSubscriptionDowngrades();

    const { rows } = await pool.query<{
      id: number;
      subscription_tier: string;
      stripe_subscription_id: string | null;
      subscription_interval: string | null;
    }>(
      `SELECT id, subscription_tier, stripe_subscription_id, subscription_interval
       FROM accounts WHERE id = ANY($1::int[])`,
      [[monthlyId, lifetimeId]],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

    expect(byId[monthlyId].subscription_tier).toBe('free');
    expect(byId[monthlyId].stripe_subscription_id).toBeNull();
    expect(byId[monthlyId].subscription_interval).toBeNull();

    expect(byId[lifetimeId].subscription_tier).toBe('supporter');
    expect(byId[lifetimeId].stripe_subscription_id).toBe('sub_lifetime_test');
    expect(byId[lifetimeId].subscription_interval).toBe('lifetime');
  });
});

describe('purgeExpiredExports', () => {
  beforeEach(async () => {
    await resetDb();
    deleteFromR2Mock.mockReset().mockResolvedValue(undefined);
    exportsBucketMock.mockReset().mockReturnValue('test-exports');
  });

  async function insertJob(
    accountId: number,
    status: string,
    { requestedAgo = '0 seconds', expiresIn = null }: { requestedAgo?: string; expiresIn?: string | null } = {},
  ): Promise<number> {
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO data_export_jobs (account_id, status, requested_at, expires_at)
       VALUES ($1, $2, NOW() - $3::interval,
               CASE WHEN $4::text IS NULL THEN NULL ELSE NOW() + $4::interval END)
       RETURNING id`,
      [accountId, status, requestedAgo, expiresIn],
    );
    return rows[0].id;
  }

  async function jobIds(): Promise<number[]> {
    const { rows } = await pool.query<{ id: number }>('SELECT id FROM data_export_jobs ORDER BY id');
    return rows.map((r) => r.id);
  }

  it('deletes an expired complete job and queues its ZIP', async () => {
    const accountId = await createAccount();
    const jobId = await insertJob(accountId, 'complete', { expiresIn: '-1 day' });

    const { affected } = await purgeExpiredExports();

    expect(affected).toBe(1);
    expect(await jobIds()).toEqual([]);
    expect(await queued()).toEqual([
      { bucket: 'exports', path: `exports/${accountId}/${jobId}.zip`, is_prefix: false },
    ]);
    expect(deleteFromR2Mock).not.toHaveBeenCalled();
  });

  it('keeps an unexpired complete job and queues nothing', async () => {
    const accountId = await createAccount();
    const jobId = await insertJob(accountId, 'complete', { expiresIn: '3 days' });

    const { affected } = await purgeExpiredExports();

    expect(affected).toBe(0);
    expect(await jobIds()).toEqual([jobId]);
    expect(await queued()).toEqual([]);
  });

  it('deletes a failed job requested over a day ago and queues its key', async () => {
    const accountId = await createAccount();
    const jobId = await insertJob(accountId, 'failed', { requestedAgo: '2 days' });

    const { affected } = await purgeExpiredExports();

    expect(affected).toBe(1);
    expect(await jobIds()).toEqual([]);
    expect(await queued()).toEqual([
      { bucket: 'exports', path: `exports/${accountId}/${jobId}.zip`, is_prefix: false },
    ]);
  });

  it('keeps a failed job requested an hour ago', async () => {
    const accountId = await createAccount();
    const jobId = await insertJob(accountId, 'failed', { requestedAgo: '1 hour' });

    const { affected } = await purgeExpiredExports();

    expect(affected).toBe(0);
    expect(await jobIds()).toEqual([jobId]);
    expect(await queued()).toEqual([]);
  });

  it('deletes a processing job stuck for over a day and queues its key', async () => {
    const accountId = await createAccount();
    const jobId = await insertJob(accountId, 'processing', { requestedAgo: '2 days' });

    const { affected } = await purgeExpiredExports();

    expect(affected).toBe(1);
    expect(await jobIds()).toEqual([]);
    expect(await queued()).toEqual([
      { bucket: 'exports', path: `exports/${accountId}/${jobId}.zip`, is_prefix: false },
    ]);
  });
});

describe('runNightlyJob', () => {
  beforeEach(async () => {
    await resetDb();
    deleteFromR2Mock.mockReset().mockResolvedValue(undefined);
    exportsBucketMock.mockReset().mockReturnValue('test-exports');
  });

  it('runs to completion and records an ok job_runs row', async () => {
    await runNightlyJob();

    const { rows } = await pool.query<{ status: string; finished_at: Date | null }>(
      `SELECT status, finished_at FROM job_runs WHERE job_key = 'nightly' ORDER BY id DESC LIMIT 1`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('ok');
    expect(rows[0].finished_at).not.toBeNull();
  });

  it('drains what the purges queued in the same run, as the last task', async () => {
    const accountId = await createAccount();
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO data_export_jobs (account_id, status, expires_at)
       VALUES ($1, 'complete', NOW() - INTERVAL '1 day') RETURNING id`,
      [accountId],
    );

    await runNightlyJob();

    expect(deleteFromR2Mock).toHaveBeenCalledWith(
      `exports/${accountId}/${rows[0].id}.zip`,
      'test-exports',
    );
    expect(await queued()).toEqual([]);
  });

  it('skips without a job_runs row while another run holds the lock', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [NIGHTLY_LOCK_KEY]);
      await runNightlyJob();
      const { rows } = await pool.query("SELECT 1 FROM job_runs WHERE job_key = 'nightly'");
      expect(rows).toHaveLength(0);
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [NIGHTLY_LOCK_KEY]);
      holder.release();
    }

    await runNightlyJob();
    const { rows } = await pool.query("SELECT 1 FROM job_runs WHERE job_key = 'nightly'");
    expect(rows).toHaveLength(1);
  });

  it('records a failed run, resolves, and releases the lock when a task throws', async () => {
    const realQuery = jobDb.query.bind(jobDb) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(jobDb, 'query').mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].includes('DELETE FROM stripe_events')) {
        return Promise.reject(new Error('boom'));
      }
      return realQuery(...args);
    }) as never);
    try {
      await runNightlyJob();
    } finally {
      spy.mockRestore();
    }

    const { rows: runs } = await pool.query<{ status: string; error_msg: string | null }>(
      "SELECT status, error_msg FROM job_runs WHERE job_key = 'nightly' ORDER BY id DESC LIMIT 1",
    );
    expect(runs[0].status).toBe('failed');
    expect(runs[0].error_msg).toMatch(/purgeStripeEvents: boom/);

    const probe = await pool.connect();
    try {
      const { rows } = await probe.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [NIGHTLY_LOCK_KEY],
      );
      expect(rows[0].locked).toBe(true);
    } finally {
      await probe.query('SELECT pg_advisory_unlock($1)', [NIGHTLY_LOCK_KEY]);
      probe.release();
    }
  });

  it('marks the run failed when a task reports failed items', async () => {
    const id = await createAccount({ deletionScheduledAtDaysAgo: 31 });
    await pool.query("UPDATE accounts SET stripe_customer_id = 'cus_fail' WHERE id = $1", [id]);
    teardownCustomerMock.mockReset().mockRejectedValue(new Error('stripe down'));
    try {
      await runNightlyJob();
    } finally {
      teardownCustomerMock.mockReset().mockResolvedValue(undefined);
    }
    const { rows } = await pool.query<{ status: string; error_msg: string | null }>(
      "SELECT status, error_msg FROM job_runs WHERE job_key = 'nightly' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0].status).toBe('failed');
    expect(rows[0].error_msg).toContain('purgeScheduledAccounts: 1 item(s) failed');
  });

  it('handles an error on the lock connection and detaches its listener afterwards', async () => {
    const fake = Object.assign(new EventEmitter(), {
      query: vi.fn(),
      release: vi.fn(),
    });
    let listenersDuringRun = -1;
    fake.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) {
        listenersDuringRun = fake.listenerCount('error');
        // With no listener this emit would throw, as it would in production.
        fake.emit('error', new Error('connection terminated'));
      }
      return { rows: [] };
    });
    const connectSpy = vi.spyOn(webDb, 'connect').mockResolvedValueOnce(fake as never);
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Tasks run against the real job pool; only the listener bookkeeping
      // matters here.
      await runNightlyJob().catch(() => {});
      expect(listenersDuringRun).toBe(1);
      expect(fake.listenerCount('error')).toBe(0);
      expect(fake.release).toHaveBeenCalledOnce();
    } finally {
      connectSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

describe('purgeExpiredGuests — email revert tokens', () => {
  beforeEach(resetDb);

  it('deletes revert tokens created over 30 days ago and keeps newer ones', async () => {
    await pool.query('TRUNCATE email_revert_tokens');
    const accountId = await createAccount();
    await pool.query(
      `INSERT INTO email_revert_tokens (account_id, token_hash, old_email, new_email, expires_at, created_at)
       VALUES ($1, 'old-hash', 'a@example.com', 'b@example.com', NOW() - INTERVAL '24 days', NOW() - INTERVAL '31 days'),
              ($1, 'new-hash', 'a@example.com', 'b@example.com', NOW() + INTERVAL '6 days', NOW() - INTERVAL '1 day')`,
      [accountId],
    );

    await purgeExpiredGuests();

    const { rows } = await pool.query<{ token_hash: string }>('SELECT token_hash FROM email_revert_tokens');
    expect(rows.map((r) => r.token_hash)).toEqual(['new-hash']);
  });
});

describe('purgeOldUsageEvents', () => {
  it('deletes usage events older than 180 days and keeps newer ones', async () => {
    await pool.query('TRUNCATE usage_events');
    await pool.query(
      `INSERT INTO usage_events (session_id, event_key, created_at)
       VALUES ('s-old', 'evt_old', NOW() - INTERVAL '181 days'),
              ('s-new', 'evt_new', NOW() - INTERVAL '179 days')`,
    );

    const { affected } = await purgeOldUsageEvents();

    expect(affected).toBe(1);
    const { rows } = await pool.query<{ event_key: string }>('SELECT event_key FROM usage_events');
    expect(rows.map((r) => r.event_key)).toEqual(['evt_new']);
  });
});

describe('purgeOldOwnerEvents', () => {
  it('deletes owner events older than 90 days and keeps newer ones', async () => {
    await pool.query('TRUNCATE owner_events');
    await pool.query(
      `INSERT INTO owner_events (kind, occurred_at)
       VALUES ('account_created', NOW() - INTERVAL '91 days'),
              ('refund', NOW() - INTERVAL '89 days'),
              ('takeover', NOW())`,
    );

    const { affected } = await purgeOldOwnerEvents();

    expect(affected).toBe(1);
    const { rows } = await pool.query<{ kind: string }>('SELECT kind FROM owner_events ORDER BY id');
    expect(rows.map((r) => r.kind)).toEqual(['refund', 'takeover']);
  });
});

describe('purgeOldGuestFeedback', () => {
  beforeEach(resetDb);

  it('deletes guest feedback older than 12 months, keeping newer guest feedback and account feedback', async () => {
    const accountId = await createAccount();
    const insert = async (userId: number | null, months: number) => {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO feedback_submissions (user_id, category, message, created_at)
         VALUES ($1, 'general', 'msg', NOW() - make_interval(months => $2::int))
         RETURNING id`,
        [userId, months],
      );
      return rows[0].id;
    };
    const oldGuest = await insert(null, 13);
    const recentGuest = await insert(null, 11);
    const oldAccount = await insert(accountId, 13);

    const { affected } = await purgeOldGuestFeedback();

    expect(affected).toBe(1);
    const { rows } = await pool.query<{ id: number }>('SELECT id FROM feedback_submissions');
    const ids = rows.map((r) => r.id);
    expect(ids).not.toContain(oldGuest);
    expect(ids).toContain(recentGuest);
    expect(ids).toContain(oldAccount);
  });
});

describe('purgeBetaRecords', () => {
  beforeEach(resetDb);

  const ENDS_AT = new Date('2027-01-30T08:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;
  const original = getServerConfig();
  afterEach(() => setServerConfigForTests(original));

  async function seedParticipant(): Promise<number> {
    const id = await createAccount();
    await pool.query("UPDATE accounts SET residence_state = 'WA' WHERE id = $1", [id]);
    await pool.query("INSERT INTO beta_active_weeks (account_id, week_start) VALUES ($1, '2027-01-04')", [id]);
    await pool.query('INSERT INTO beta_survey_credits (account_id, survey) VALUES ($1, 1)', [id]);
    return id;
  }

  async function counts(): Promise<[number, number]> {
    const weeks = await pool.query('SELECT 1 FROM beta_active_weeks');
    const credits = await pool.query('SELECT 1 FROM beta_survey_credits');
    return [weeks.rowCount ?? 0, credits.rowCount ?? 0];
  }

  it('deletes nothing while the retention setting is blank, whatever the date', async () => {
    await seedParticipant();
    setServerConfigForTests({ ...original, betaEndsAt: ENDS_AT, betaRecordsRetentionDays: null });
    const { affected } = await purgeBetaRecords(new Date(ENDS_AT.getTime() + 5 * 365 * DAY));
    expect(affected).toBe(0);
    expect(await counts()).toEqual([1, 1]);
  });

  it('deletes nothing before the retention period is over', async () => {
    await seedParticipant();
    setServerConfigForTests({ ...original, betaEndsAt: ENDS_AT, betaRecordsRetentionDays: 30 });
    const { affected } = await purgeBetaRecords(new Date(ENDS_AT.getTime() + 29 * DAY));
    expect(affected).toBe(0);
    expect(await counts()).toEqual([1, 1]);
  });

  it('deletes both tables once the period is over, leaving the account and its state', async () => {
    const id = await seedParticipant();
    setServerConfigForTests({ ...original, betaEndsAt: ENDS_AT, betaRecordsRetentionDays: 30 });
    const { affected } = await purgeBetaRecords(new Date(ENDS_AT.getTime() + 30 * DAY));
    expect(affected).toBe(2);
    expect(await counts()).toEqual([0, 0]);
    const { rows } = await pool.query('SELECT residence_state FROM accounts WHERE id = $1', [id]);
    expect(rows[0].residence_state).toBe('WA');
  });
});

describe('purgeStripeEvents', () => {
  it('deletes event ids processed over 90 days ago', async () => {
    await pool.query('TRUNCATE stripe_events');
    await pool.query(
      `INSERT INTO stripe_events (event_id, processed_at)
       VALUES ('evt_old', NOW() - INTERVAL '91 days'), ('evt_new', NOW() - INTERVAL '1 day')`,
    );

    const { affected } = await purgeStripeEvents();

    expect(affected).toBe(1);
    const { rows } = await pool.query<{ event_id: string }>('SELECT event_id FROM stripe_events');
    expect(rows.map((r) => r.event_id)).toEqual(['evt_new']);
  });
});
