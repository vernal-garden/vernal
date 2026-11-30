// Season helpers. A season is the calendar year in the gardener's time zone
// (spec Q35); change that rule here only. Zones default to Pacific.

export const PACIFIC = 'America/Los_Angeles';

// Legacy names ICU (Node, Chrome) still reports and lists, mapped to the
// current IANA name. PostgreSQL built against tzdata without the "backward"
// links rejects the legacy form in AT TIME ZONE, so only the current name is
// ever stored. Derived by diffing Intl.supportedValuesOf('timeZone') against
// pg_timezone_names (PostgreSQL 17, Node 24 / ICU 78). Duplicated in
// client/src/lib/timeZone.ts; tests/unit/timeZone.test.ts keeps them equal.
export const ZONE_ALIASES: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

// Zones the runtime knows. Intl returns canonical names, which can omit 'UTC';
// the current forms of the legacy names are accepted too.
const VALID_ZONES = new Set<string>([
  ...Intl.supportedValuesOf('timeZone'),
  'UTC',
  ...Object.values(ZONE_ALIASES),
]);

// The current IANA name for a zone the runtime knows, or null.
export function canonicalTimeZone(tz: unknown): string | null {
  if (typeof tz !== 'string' || !VALID_ZONES.has(tz)) return null;
  return ZONE_ALIASES[tz] ?? tz;
}

// Every zone the runtime knows, in its canonical form (the startup check).
export function canonicalTimeZones(): string[] {
  return [...new Set([...VALID_ZONES].map((tz) => ZONE_ALIASES[tz] ?? tz))];
}

export function isValidTimeZone(tz: unknown): tz is string {
  return canonicalTimeZone(tz) !== null;
}

// One formatter per zone. en-CA formats as YYYY-MM-DD.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

// The season a YYYY-MM-DD calendar date belongs to.
export function seasonOf(dateKey: string): number {
  return Number(dateKey.slice(0, 4));
}

// Today's calendar date (YYYY-MM-DD) in the given zone.
export function todayIn(tz: string, now: Date = new Date()): string {
  return formatterFor(tz).format(now);
}

// Today's calendar date (YYYY-MM-DD) in America/Los_Angeles.
export function todayPacific(now: Date = new Date()): string {
  return todayIn(PACIFIC, now);
}

// The current season is the calendar year in the given zone.
export function currentSeason(now: Date = new Date(), tz: string = PACIFIC): number {
  return seasonOf(todayIn(tz, now));
}

// The season after the current one: where planned plantings go.
export function nextSeason(now: Date = new Date(), tz: string = PACIFIC): number {
  return currentSeason(now, tz) + 1;
}

// Seasons up to and including next season accept new plantings; earlier
// seasons that are over still do, later ones do not.
export function isWritableSeason(
  season: number,
  now: Date = new Date(),
  tz: string = PACIFIC,
): boolean {
  return season <= nextSeason(now, tz);
}
