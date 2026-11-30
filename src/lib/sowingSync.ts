import type { PoolClient } from 'pg';
import { PACIFIC, canonicalTimeZone } from './season';

// A planting, preference or sowing event is keyed by its personal seed when it
// has one, otherwise by its Cambium seed.
export type SeedKey = { kind: 'seed'; id: number } | { kind: 'cambium'; id: number };

export function seedKeyString(key: SeedKey): string {
  return `${key.kind}:${key.id}`;
}

// SQL predicate matching a SeedKey against seed_id / cambium_seed_id columns.
// `param` is the placeholder holding key.id; `alias` prefixes the columns
// (e.g. 'p.') when the query joins other tables.
export function seedKeyWhere(key: SeedKey, param: string, alias = ''): string {
  return key.kind === 'seed'
    ? `${alias}seed_id = ${param}`
    : `${alias}seed_id IS NULL AND ${alias}cambium_seed_id = ${param}`;
}

// Takes the transaction-scoped advisory lock that serialises writes to a
// (garden, seed, season) sowing event. Re-entrant within a transaction, so a
// caller may take it before syncSowingEvent takes it again.
export async function lockSowingKey(
  client: PoolClient,
  gardenId: number,
  seedKey: SeedKey,
  season: number,
): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `sow:${gardenId}:${seedKeyString(seedKey)}:${season}`,
  ]);
}

// Keeps a (garden, seed, season) sowing event in step with its plantings:
// placing a plant sows it. Planned plantings (state 'planned', no date yet)
// are not placed and don't count. While growing plantings remain, the event (the lowest-id
// one for the key, as the guide reads it) is done at noon in the garden
// owner's time zone on the earliest planting date, falling back to the Pacific
// date a planting was created while planting_date is still nullable. With none left (or only
// planned ones), the event is un-done but kept, since harvest entries may reference it.
//
// Must run inside a transaction the caller opened: the advisory lock is
// transaction-scoped and serialises against other syncs for the same key.
export async function syncSowingEvent(
  client: PoolClient,
  gardenId: number,
  seedKey: SeedKey,
  season: number,
): Promise<void> {
  await lockSowingKey(client, gardenId, seedKey, season);

  // The owner's zone, mapped in JS so a stored zone Postgres or Intl doesn't
  // know (stored zones are canonical, so only by accident) is read as Pacific
  // rather than failing the caller's write. Cheaper than checking it against
  // pg_timezone_names on every sync.
  const { rows: owner } = await client.query<{ time_zone: string | null }>(
    `SELECT COALESCE(oa.time_zone, og.time_zone) AS time_zone
     FROM gardens g
     LEFT JOIN accounts oa ON oa.id = g.owner_id
     LEFT JOIN guest_sessions og ON og.id = g.guest_session_id
     WHERE g.id = $1`,
    [gardenId],
  );
  const ownerZone = canonicalTimeZone(owner[0]?.time_zone) ?? PACIFIC;

  const { rows: plantings } = await client.query<{ first_id: number | null; done_at: Date | null }>(
    // The created_at fallback for a null planting_date stays Pacific (as in plantings.ts).
    // done_at: noon in the owner's zone at write time, read back in the viewer's zone. Known limitation: a day
    // off when read 12+ hours from the writing zone (pre-Phase-79 noon-Pacific rows seen from UTC+4 or later,
    // e.g. Guam; users who move their zone 12+ hours). Real fix: a DATE column, planned after the beta.
    `SELECT MIN(p.id) AS first_id,
            (MIN(COALESCE(p.planting_date, (p.created_at AT TIME ZONE 'America/Los_Angeles')::date))
              + time '12:00')
              AT TIME ZONE $4::text AS done_at
     FROM plantings p
     WHERE p.garden_id = $1 AND ${seedKeyWhere(seedKey, '$2', 'p.')} AND p.season = $3
       AND p.state = 'growing'`,
    [gardenId, seedKey.id, season, ownerZone],
  );
  const { first_id: firstPlantingId, done_at: doneAt } = plantings[0];

  const { rows: existing } = await client.query<{ id: number }>(
    `SELECT id FROM sowing_events
     WHERE garden_id = $1 AND ${seedKeyWhere(seedKey, '$2')} AND season = $3
     ORDER BY id LIMIT 1`,
    [gardenId, seedKey.id, season],
  );
  const eventId = existing[0]?.id ?? null;

  if (eventId !== null) {
    await client.query(
      `UPDATE sowing_events SET marked_done_at = $2
       WHERE id = $1 AND marked_done_at IS DISTINCT FROM $2`,
      [eventId, doneAt],
    );
  } else if (firstPlantingId !== null) {
    // Shaped like the guide's done insert: a personal-seed key never carries
    // a Cambium id, so it can't match a Cambium-only key.
    await client.query(
      `INSERT INTO sowing_events
         (planting_id, garden_id, seed_id, cambium_seed_id, season, marked_done_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        firstPlantingId,
        gardenId,
        seedKey.kind === 'seed' ? seedKey.id : null,
        seedKey.kind === 'cambium' ? seedKey.id : null,
        season,
        doneAt,
      ],
    );
  }
}
