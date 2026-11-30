import { describe, it, expect } from 'vitest';
import {
  canonicalTimeZone, canonicalTimeZones, currentSeason, isValidTimeZone, isWritableSeason, nextSeason,
  seasonOf, todayIn, todayPacific, ZONE_ALIASES,
} from './season';

describe('todayPacific', () => {
  it('gives the previous Pacific day just after midnight UTC', () => {
    expect(todayPacific(new Date('2026-03-15T00:30:00Z'))).toBe('2026-03-14');
  });

  it('gives the same day in the Pacific afternoon', () => {
    expect(todayPacific(new Date('2026-07-04T20:00:00Z'))).toBe('2026-07-04');
  });

  it('pads month and day', () => {
    expect(todayPacific(new Date('2026-02-03T18:00:00Z'))).toBe('2026-02-03');
  });
});

describe('currentSeason', () => {
  it('is still last year on New Year morning UTC', () => {
    expect(currentSeason(new Date('2027-01-01T05:00:00Z'))).toBe(2026);
  });
});

describe('seasonOf', () => {
  it('is the year of the date', () => {
    expect(seasonOf('2026-11-17')).toBe(2026);
  });
});

describe('nextSeason', () => {
  it('is the year after the Pacific year', () => {
    expect(nextSeason(new Date('2026-11-21T20:00:00Z'))).toBe(2027);
  });

  it('is still next year on New Year morning UTC', () => {
    expect(nextSeason(new Date('2027-01-01T05:00:00Z'))).toBe(2027);
  });
});

describe('isWritableSeason', () => {
  const now = new Date('2026-11-21T20:00:00Z');

  it('allows the current and next season', () => {
    expect(isWritableSeason(2026, now)).toBe(true);
    expect(isWritableSeason(2027, now)).toBe(true);
  });

  it('allows past seasons', () => {
    expect(isWritableSeason(2025, now)).toBe(true);
  });

  it('rejects seasons beyond next', () => {
    expect(isWritableSeason(2028, now)).toBe(false);
  });
});

describe('time zones', () => {
  const newYear = new Date('2027-01-01T07:30:00Z'); // 2026-12-31 23:30 Pacific

  it('currentSeason follows the zone', () => {
    expect(currentSeason(newYear)).toBe(2026);
    expect(currentSeason(newYear, 'America/New_York')).toBe(2027);
    expect(currentSeason(newYear, 'Pacific/Honolulu')).toBe(2026);
  });

  it('todayIn rolls over at local midnight', () => {
    expect(todayIn('America/New_York', new Date('2026-03-10T03:59:00Z'))).toBe('2026-03-09');
    expect(todayIn('America/New_York', new Date('2026-03-10T04:01:00Z'))).toBe('2026-03-10');
  });

  it('nextSeason and isWritableSeason honour the zone', () => {
    expect(nextSeason(newYear, 'America/New_York')).toBe(2028);
    expect(isWritableSeason(2028, newYear, 'America/New_York')).toBe(true);
    expect(isWritableSeason(2028, newYear)).toBe(false);
  });

  it('isValidTimeZone accepts real zones only', () => {
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone(5)).toBe(false);
    expect(isValidTimeZone(null)).toBe(false);
  });

  it('canonicalTimeZone maps legacy names to their current form', () => {
    expect(canonicalTimeZone('America/Indianapolis')).toBe('America/Indiana/Indianapolis');
    expect(canonicalTimeZone('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(canonicalTimeZone('Europe/Kiev')).toBe('Europe/Kyiv');
    // Current names pass through, even where Intl lists only the legacy form.
    expect(canonicalTimeZone('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(canonicalTimeZone('America/Indiana/Indianapolis')).toBe('America/Indiana/Indianapolis');
    expect(canonicalTimeZone('America/New_York')).toBe('America/New_York');
    expect(canonicalTimeZone('UTC')).toBe('UTC');
    expect(canonicalTimeZone('Mars/Base')).toBeNull();
    expect(canonicalTimeZone(undefined)).toBeNull();
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
  });

  it('every alias maps a zone Intl accepts to one with the same offset', () => {
    const offset = (tz: string) => new Intl.DateTimeFormat('en-US', {
      timeZone: tz, timeZoneName: 'longOffset',
    }).format(new Date('2027-01-15T12:00:00Z'));
    for (const [legacy, current] of Object.entries(ZONE_ALIASES)) {
      expect(offset(current)).toBe(offset(legacy));
      expect(canonicalTimeZones()).toContain(current);
      expect(canonicalTimeZones()).not.toContain(legacy);
    }
  });
});
