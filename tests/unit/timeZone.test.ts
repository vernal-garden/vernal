import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as api from '../../client/src/lib/api';
import {
  US_TIME_ZONES, ZONE_ALIASES as CLIENT_ALIASES, browserTimeZone, canonicalZone, getTimeZone, optionLabel,
  resetTimeZoneSync, setTimeZone, syncBrowserTimeZone, timeZoneGroups, zoneLabel,
} from '../../client/src/lib/timeZone';
import { ZONE_ALIASES as SERVER_ALIASES } from '../../src/lib/season';

describe('time zone labels', () => {
  it('keeps the US list in order', () => {
    expect(US_TIME_ZONES.map((z) => [z.label, z.value])).toEqual([
      ['Eastern Time', 'America/New_York'],
      ['Central Time', 'America/Chicago'],
      ['Mountain Time', 'America/Denver'],
      ['Mountain Time, Arizona', 'America/Phoenix'],
      ['Pacific Time', 'America/Los_Angeles'],
      ['Alaska Time', 'America/Anchorage'],
      ['Hawaii Time', 'Pacific/Honolulu'],
      ['Atlantic Time, Puerto Rico and US Virgin Islands', 'America/Puerto_Rico'],
      ['Chamorro Time, Guam and Northern Mariana Islands', 'Pacific/Guam'],
      ['Samoa Time, American Samoa', 'Pacific/Pago_Pago'],
    ]);
  });

  it('labels other zones as city then region', () => {
    expect(zoneLabel('Europe/London')).toBe('London (Europe)');
    expect(zoneLabel('America/Argentina/Buenos_Aires')).toBe('Buenos Aires (America/Argentina)');
    expect(zoneLabel('UTC')).toBe('UTC');
  });

  it('lists other zones by label and leaves US values out', () => {
    const { us, other } = timeZoneGroups('Europe/London', ['Europe/London', 'UTC', 'America/New_York']);
    expect(us).toHaveLength(10);
    expect(other.map((o) => o.label)).toEqual(['London (Europe) (this device)', 'UTC']);
    expect(other.some((o) => o.value === 'America/New_York')).toBe(false);
  });

  it('puts a non-listed US device zone first in the US group, as is', () => {
    const { us, other } = timeZoneGroups('America/Detroit', ['America/Detroit', 'Europe/London']);
    expect(us[0]).toEqual({ value: 'America/Detroit', label: 'Detroit (this device)' });
    expect(us).toHaveLength(11);
    expect(other.map((o) => o.value)).toEqual(['Europe/London']);
  });

  it('treats a CLDR-named US device zone by its canonical name', () => {
    const { us, other } = timeZoneGroups('America/Indianapolis', ['America/Indianapolis', 'Europe/London']);
    expect(us[0]).toEqual({ value: 'America/Indiana/Indianapolis', label: 'Indianapolis (this device)' });
    expect(us).toHaveLength(11);
    expect(other.map((o) => o.value)).toEqual(['Europe/London']);
  });

  it('lists each zone once, by its canonical name', () => {
    const { other } = timeZoneGroups('Asia/Calcutta', ['Asia/Calcutta', 'Asia/Kolkata', 'Europe/Kiev'], 'Europe/Kyiv');
    expect(other).toEqual([
      { value: 'Asia/Kolkata', label: 'Kolkata (Asia) (this device)' },
      { value: 'Europe/Kyiv', label: 'Kyiv (Europe)' },
    ]);
    expect(optionLabel('Asia/Kolkata', 'Asia/Calcutta')).toBe('Kolkata (Asia) (this device)');
  });

  it('maps legacy names exactly as the server does', () => {
    expect(CLIENT_ALIASES).toEqual(SERVER_ALIASES);
    expect(canonicalZone('America/Louisville')).toBe('America/Kentucky/Louisville');
    expect(canonicalZone('America/Chicago')).toBe('America/Chicago');
  });

  it('marks a listed US device zone in place', () => {
    const { us } = timeZoneGroups('America/Chicago', []);
    expect(us[1].label).toBe('Central Time (this device)');
    expect(us).toHaveLength(10);
  });

  it('shows (this device) only when stored equals the browser zone', () => {
    expect(optionLabel('America/Denver', 'America/Chicago')).toBe('Mountain Time');
    expect(optionLabel('America/Denver', 'America/Denver')).toBe('Mountain Time (this device)');
    expect(optionLabel('Europe/Paris', 'America/Denver')).toBe('Paris (Europe)');
  });

  it('keeps a stored zone that is in neither list as an option', () => {
    const { other } = timeZoneGroups('America/Chicago', ['Europe/London'], 'Etc/Weird_Zone');
    expect(other.find((o) => o.value === 'Etc/Weird_Zone')?.label).toBe('Weird Zone (Etc)');
  });
});

describe('syncBrowserTimeZone', () => {
  // A session zone no test machine is in, so every sync has something to send.
  const SESSION_ZONE = 'Pacific/Kiritimati';

  beforeEach(() => {
    resetTimeZoneSync();
    vi.restoreAllMocks();
    setTimeZone(SESSION_ZONE);
  });

  it('sends nothing when the device is already in the session zone', async () => {
    const post = vi.spyOn(api, 'post');
    setTimeZone(browserTimeZone());
    await syncBrowserTimeZone('guest');
    expect(post).not.toHaveBeenCalled();
  });

  it('sends the zone once per session identity, again after signing in from a guest tab', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ data: { timeZone: SESSION_ZONE } });
    await syncBrowserTimeZone('guest');
    await syncBrowserTimeZone('guest');
    expect(post).toHaveBeenCalledTimes(1);
    await syncBrowserTimeZone('account:7');
    await syncBrowserTimeZone('account:7');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('treats a 4xx answer as done and retries after a network or 5xx error', async () => {
    const post = vi.spyOn(api, 'post').mockRejectedValue(new api.ApiError(400, { error: 'bad zone' }));
    await syncBrowserTimeZone('guest');
    await syncBrowserTimeZone('guest');
    expect(post).toHaveBeenCalledTimes(1);

    resetTimeZoneSync();
    post.mockReset();
    post.mockRejectedValueOnce(new api.ApiError(503, null)).mockRejectedValueOnce(new TypeError('offline'));
    await syncBrowserTimeZone('guest');
    await syncBrowserTimeZone('guest');
    await syncBrowserTimeZone('guest');
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('a sync still in flight for the guest writes nothing once the account sync starts', async () => {
    let resolveGuest: (v: unknown) => void = () => {};
    vi.spyOn(api, 'post')
      .mockImplementationOnce(() => new Promise((r) => { resolveGuest = r; }))
      .mockResolvedValueOnce({ data: { timeZone: 'Europe/Paris' } });
    const guest = syncBrowserTimeZone('guest');
    await syncBrowserTimeZone('account:7');
    resolveGuest({ data: { timeZone: 'Asia/Tokyo' } });
    await guest;
    expect(getTimeZone()).toBe('Europe/Paris');
  });
});
