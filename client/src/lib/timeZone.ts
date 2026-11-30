import { useSyncExternalStore } from 'react';
import * as api from './api';

// ── Canonical names ──────────────────────────────────────────────────────────

// Legacy names the browser (ICU/CLDR) can report or list, mapped to the current
// IANA name the server stores. A copy of ZONE_ALIASES in src/lib/season.ts;
// tests/unit/timeZone.test.ts keeps the two equal.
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

export function canonicalZone(tz: string): string {
  return ZONE_ALIASES[tz] ?? tz;
}

// ── Store ────────────────────────────────────────────────────────────────────

// The zone the server holds for this session, once loaded (session/me responses).
let storedZone: string | null = null;
const listeners = new Set<() => void>();

// The device's zone in the form the server stores, so the two compare equal.
export function browserTimeZone(): string {
  try {
    return canonicalZone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  } catch {
    return 'UTC';
  }
}

export function setTimeZone(tz: string | null | undefined): void {
  if (typeof tz !== 'string' || !tz || tz === storedZone) return;
  storedZone = tz;
  listeners.forEach((l) => l());
}

// The zone "today" and the growing season are read in: the server's, else the device's.
export function getTimeZone(): string {
  return storedZone ?? browserTimeZone();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Re-renders the caller when the zone changes. A component that shows today's
// date or the season calls it, since only context consumers and callers of this
// hook re-render on the change.
export function useTimeZone(): string {
  return useSyncExternalStore(subscribe, getTimeZone);
}

// ── Load-time sync ───────────────────────────────────────────────────────────

// Holds the identity ('guest' or 'account:<id>') the zone was last sent for, so
// signing in from a guest tab (login, register, OAuth return) sends it again.
const SYNC_KEY = 'vernal.timeZoneSynced';
// The identity a sync has started or finished for in this page.
let syncedFor: string | null = null;
// Bumped by a reset or a new identity so a sync still in flight for the old
// session writes nothing.
let syncGeneration = 0;

function markSynced(identity: string): void {
  try {
    sessionStorage.setItem(SYNC_KEY, identity);
  } catch {
    // storage unavailable; the in-memory flag still holds
  }
}

// A fresh guest session starts at the server default, so it must be told again.
export function resetTimeZoneSync(): void {
  syncedFor = null;
  syncGeneration++;
  try {
    sessionStorage.removeItem(SYNC_KEY);
  } catch {
    // storage unavailable; the in-memory flag still holds
  }
}

// Posts the device's zone once per session identity per browser session, after
// a session exists. The server keeps a zone the user chose themselves and
// answers with what it stored.
export async function syncBrowserTimeZone(identity: string): Promise<void> {
  if (syncedFor === identity) return;
  try {
    if (sessionStorage.getItem(SYNC_KEY) === identity) {
      syncedFor = identity;
      return;
    }
  } catch {
    // storage unavailable; fall through to the in-memory flag
  }
  syncedFor = identity;
  // The caller has already applied the session's zone. When the device agrees
  // there's nothing to send, and the request would only spend the write limit.
  if (storedZone !== null && storedZone === browserTimeZone()) {
    markSynced(identity);
    return;
  }
  const generation = ++syncGeneration;
  try {
    const res = await api.post<{ data: { timeZone: string } }>('/api/auth/session/time-zone', {
      timeZone: browserTimeZone(),
    });
    if (generation !== syncGeneration) return;
    setTimeZone(res?.data.timeZone);
    markSynced(identity);
  } catch (err) {
    if (generation !== syncGeneration) return;
    // A 4xx answer won't change on a retry, so it counts as done. Network and
    // 5xx errors are best-effort: the next page load tries again.
    if (err instanceof api.ApiError && err.status >= 400 && err.status < 500) {
      markSynced(identity);
    } else {
      syncedFor = null;
    }
  }
}

// ── Labels and groups ────────────────────────────────────────────────────────

export const US_TIME_ZONES: ReadonlyArray<{ label: string; value: string }> = [
  { label: 'Eastern Time', value: 'America/New_York' },
  { label: 'Central Time', value: 'America/Chicago' },
  { label: 'Mountain Time', value: 'America/Denver' },
  { label: 'Mountain Time, Arizona', value: 'America/Phoenix' },
  { label: 'Pacific Time', value: 'America/Los_Angeles' },
  { label: 'Alaska Time', value: 'America/Anchorage' },
  { label: 'Hawaii Time', value: 'Pacific/Honolulu' },
  { label: 'Atlantic Time, Puerto Rico and US Virgin Islands', value: 'America/Puerto_Rico' },
  { label: 'Chamorro Time, Guam and Northern Mariana Islands', value: 'Pacific/Guam' },
  { label: 'Samoa Time, American Samoa', value: 'Pacific/Pago_Pago' },
];

// US zones the list folds into a neighbour; a device on one keeps its own zone.
const OTHER_US_ZONES = new Set([
  'America/Detroit', 'America/Boise', 'America/Juneau', 'America/Sitka', 'America/Yakutat',
  'America/Nome', 'America/Metlakatla', 'America/Adak', 'America/Menominee',
  'America/Indiana/Indianapolis', 'America/Indiana/Knox', 'America/Indiana/Marengo',
  'America/Indiana/Petersburg', 'America/Indiana/Tell_City', 'America/Indiana/Vevay',
  'America/Indiana/Vincennes', 'America/Indiana/Winamac', 'America/Kentucky/Louisville',
  'America/Indianapolis', 'America/Louisville', 'America/Fort_Wayne', 'America/Knox_IN',
  'Pacific/Saipan', 'America/St_Thomas', 'Pacific/Midway', 'Pacific/Wake', 'Pacific/Johnston',
  'US/Michigan', 'US/Indiana-Starke', 'US/East-Indiana', 'US/Alaska', 'US/Aleutian',
  'America/Kentucky/Monticello', 'America/North_Dakota/Center', 'America/North_Dakota/New_Salem',
  'America/North_Dakota/Beulah',
]);

const THIS_DEVICE = ' (this device)';

// "Detroit" for America/Detroit, "London (Europe)", "Buenos Aires (America/Argentina)".
function cityRegionLabel(tz: string): string {
  const i = tz.lastIndexOf('/');
  if (i < 0) return tz;
  const city = tz.slice(i + 1).replace(/_/g, ' ');
  const region = tz.slice(0, i).replace(/_/g, ' ');
  return `${city} (${region})`;
}

function cityOnly(tz: string): string {
  return tz.slice(tz.lastIndexOf('/') + 1).replace(/_/g, ' ');
}

// The label without any "(this device)" marker.
export function zoneLabel(tz: string): string {
  return US_TIME_ZONES.find((z) => z.value === tz)?.label ?? cityRegionLabel(tz);
}

// The label as an option or the closed select shows it.
// Both zones are compared in canonical form.
export function optionLabel(zone: string, device: string): string {
  const tz = canonicalZone(zone);
  const deviceZone = canonicalZone(device);
  const us = US_TIME_ZONES.find((z) => z.value === tz);
  if (us) return tz === deviceZone ? us.label + THIS_DEVICE : us.label;
  if (tz === deviceZone && OTHER_US_ZONES.has(tz)) return cityOnly(tz) + THIS_DEVICE;
  return tz === deviceZone ? zoneLabel(tz) + THIS_DEVICE : zoneLabel(tz);
}

export interface TimeZoneOption {
  value: string;
  label: string;
}

export interface TimeZoneGroups {
  us: TimeZoneOption[];
  other: TimeZoneOption[];
}

function supportedZones(): string[] {
  try {
    const list = (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf('timeZone');
    return list.includes('UTC') ? list : [...list, 'UTC'];
  } catch {
    return ['UTC'];
  }
}

// stored: the account's zone, kept as an option even if no list holds it. Every
// zone is listed by its canonical name, once (a browser may list either form).
export function timeZoneGroups(
  device: string,
  zones: readonly string[] = supportedZones(),
  storedChoice?: string,
): TimeZoneGroups {
  const deviceZone = canonicalZone(device);
  const allZones = [...new Set(zones.map(canonicalZone))];
  const stored = storedChoice === undefined ? undefined : canonicalZone(storedChoice);
  const usValues = new Set(US_TIME_ZONES.map((z) => z.value));
  const us: TimeZoneOption[] = US_TIME_ZONES.map((z) => ({ value: z.value, label: optionLabel(z.value, deviceZone) }));

  // A US-region device zone outside the list (Detroit, Boise) leads the group, as is.
  const deviceExtra = !usValues.has(deviceZone) && OTHER_US_ZONES.has(deviceZone);
  if (deviceExtra) us.unshift({ value: deviceZone, label: optionLabel(deviceZone, deviceZone) });

  const placed = new Set<string>([...usValues, ...(deviceExtra ? [deviceZone] : [])]);
  const others = new Set(allZones.filter((tz) => !placed.has(tz)));
  if (stored && !placed.has(stored)) others.add(stored);

  const other = [...others]
    .sort()
    .map((tz) => ({ value: tz, label: optionLabel(tz, deviceZone) }));
  return { us, other };
}
