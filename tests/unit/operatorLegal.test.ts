import { describe, it, expect } from 'vitest';
import { hasOperatorLinks, operatorLegalSegments } from '../../client/src/lib/operatorLegal';
import { LEGAL_RUN_BY, SIGNUP_OPERATOR, SIGNUP_OPERATOR_GOOGLE } from '../../client/src/lib/selfHostCopy';

const both = { name: 'Acme Garden', termsUrl: 'https://acme.test/t', privacyUrl: 'https://acme.test/p' };

const joined = (segs: { text: string }[]) => segs.map(s => s.text).join('');

describe('operatorLegalSegments', () => {
  it('links both phrases and keeps the wording', () => {
    const segs = operatorLegalSegments(SIGNUP_OPERATOR, both);
    expect(joined(segs)).toBe("By creating an account, you agree to Acme Garden's terms and privacy policy.");
    expect(segs.find(s => s.text === 'terms')?.href).toBe(both.termsUrl);
    expect(segs.find(s => s.text === 'privacy policy')?.href).toBe(both.privacyUrl);
    expect(segs.filter(s => s.href)).toHaveLength(2);
  });

  it('links only the terms phrase when only termsUrl is set', () => {
    const segs = operatorLegalSegments(SIGNUP_OPERATOR, { ...both, privacyUrl: null });
    expect(segs.filter(s => s.href).map(s => s.text)).toEqual(['terms']);
  });

  it('links only the privacy phrase when only privacyUrl is set', () => {
    const segs = operatorLegalSegments(SIGNUP_OPERATOR, { ...both, termsUrl: null });
    expect(segs.filter(s => s.href).map(s => s.text)).toEqual(['privacy policy']);
  });

  it('handles the Google and run-by templates', () => {
    expect(joined(operatorLegalSegments(SIGNUP_OPERATOR_GOOGLE, both))).toBe(
      "By creating an account or continuing with Google, you agree to Acme Garden's terms and privacy policy.",
    );
    const segs = operatorLegalSegments(LEGAL_RUN_BY, both);
    expect(joined(segs)).toBe('This copy of the app is run by Acme Garden. Their terms and privacy policy apply.');
    expect(segs[segs.length - 1].text).toBe(' apply.');
  });

  it('inserts the name literally, without replacement patterns', () => {
    const segs = operatorLegalSegments(SIGNUP_OPERATOR, { ...both, name: "A$&B$$C$'" });
    expect(joined(segs)).toBe("By creating an account, you agree to A$&B$$C$''s terms and privacy policy.");
  });
});

describe('hasOperatorLinks', () => {
  it('is true when either URL is set', () => {
    expect(hasOperatorLinks(both)).toBe(true);
    expect(hasOperatorLinks({ name: 'A', termsUrl: null, privacyUrl: 'https://x.test' })).toBe(true);
  });

  it('is false when the name is null, even with URLs', () => {
    expect(hasOperatorLinks({ ...both, name: null })).toBe(false);
  });

  it('is false with no URLs or no operator', () => {
    expect(hasOperatorLinks({ name: 'A', termsUrl: null, privacyUrl: null })).toBe(false);
    expect(hasOperatorLinks(null)).toBe(false);
  });
});
