import { describe, it, expect } from 'vitest';
import {
  US_BILLING_COUNTRIES,
  OTHER_BILLING_COUNTRIES,
} from '../../client/src/lib/billingCountries';

describe('billingCountries', () => {
  it('the US group is the six allowed answers, in order, with the spec names', () => {
    expect(US_BILLING_COUNTRIES.map((c) => c.code)).toEqual(['US', 'PR', 'GU', 'VI', 'AS', 'MP']);
    expect(US_BILLING_COUNTRIES.map((c) => c.name)).toEqual([
      'United States',
      'Puerto Rico',
      'Guam',
      'U.S. Virgin Islands',
      'American Samoa',
      'Northern Mariana Islands',
    ]);
  });

  it('the other group has no US-group code and includes FR, GB, CA, MX and UM', () => {
    const usCodes = new Set(US_BILLING_COUNTRIES.map((c) => c.code));
    const codes = OTHER_BILLING_COUNTRIES.map((c) => c.code);
    for (const code of codes) expect(usCodes.has(code)).toBe(false);
    for (const code of ['FR', 'GB', 'CA', 'MX', 'UM']) expect(codes).toContain(code);
  });

  it('the other group is sorted by English name', () => {
    const names = OTHER_BILLING_COUNTRIES.map((c) => c.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'en')));
  });

  it('codes are unique ISO-2 and the two groups hold all 249 ISO 3166-1 entries', () => {
    const all = [...US_BILLING_COUNTRIES, ...OTHER_BILLING_COUNTRIES];
    const codes = all.map((c) => c.code);
    for (const code of codes) expect(code).toMatch(/^[A-Z]{2}$/);
    expect(new Set(codes).size).toBe(codes.length);
    expect(all).toHaveLength(249);
  });
});
