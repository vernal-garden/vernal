import { describe, it, expect } from 'vitest';
import { buildRenewalCancelledEmail, buildRenewalEndingEmail, greeting } from './renewalEmails';

// 2027-01-15 12:00 PST, which is already Jan 16 in Tokyo.
const PERIOD_END = 1800043200;

describe('greeting', () => {
  it('uses the first word of the display name', () => {
    expect(greeting('Ada Lovelace')).toBe('Hi Ada,');
    expect(greeting('  Ada  ')).toBe('Hi Ada,');
  });
  it('falls back to "Hi," with no name', () => {
    expect(greeting(null)).toBe('Hi,');
    expect(greeting('')).toBe('Hi,');
    expect(greeting('   ')).toBe('Hi,');
  });
});

describe('Email A, plan set to end', () => {
  it('is the cleared text, word for word', () => {
    const mail = buildRenewalEndingEmail(PERIOD_END, 'America/Los_Angeles', 'Ada Lovelace');
    expect(mail.subject).toBe("Your Vernal™ Supporter plan won't renew");
    expect(mail.text).toBe(
      [
        'Hi Ada,',
        "The billing details on your Vernal™ account now point outside the US. Paid plans are US-only at launch, so your Supporter plan won't renew. You keep Supporter access until January 15, 2027, and then your account moves to the free plan.",
        "Your garden and records stay as they are. On the free plan you can't add or edit amendments, upload photos or open the cross-season view, but the amendments and photos you already have still show.",
        "If this is a mistake, open the Subscription tab, choose Manage billing and update your billing address, or your card if that's what changed, before January 15, 2027. Your plan then renews as usual.",
        'Thanks for supporting Vernal™. Questions go to robert@vernal.garden.',
        'Robert',
      ].join('\n\n'),
    );
  });

  it("dates the end in the grower's own time zone", () => {
    const mail = buildRenewalEndingEmail(PERIOD_END, 'Asia/Tokyo', null);
    expect(mail.text).toContain('until January 16, 2027,');
    expect(mail.text.startsWith('Hi,\n\n')).toBe(true);
  });

  it('escapes the name in the HTML version', () => {
    const mail = buildRenewalEndingEmail(PERIOD_END, 'America/Los_Angeles', '<b>Ada</b>');
    expect(mail.html).toContain('<p>Hi &lt;b&gt;Ada&lt;/b&gt;,</p>');
    expect(mail.html).not.toContain('<b>');
  });
});

describe('Email B, plan ended today', () => {
  it('is the cleared text, word for word', () => {
    const mail = buildRenewalCancelledEmail('Ada');
    expect(mail.subject).toBe('Your Vernal™ Supporter plan has ended');
    expect(mail.text).toBe(
      [
        'Hi Ada,',
        "Your Vernal™ Supporter plan was due to renew today, but the billing address or card on your account is outside the US. Paid plans are US-only at launch, so the plan has ended and nothing was charged. Your account is now on the free plan. On the free plan you can't add or edit amendments, upload photos or open the cross-season view.",
        "Your garden and records are still there, including the amendments and photos you've already added.",
        'If your billing address and card are in the US, you can subscribe again from the Subscription tab.',
        'Questions go to robert@vernal.garden.',
        'Robert',
      ].join('\n\n'),
    );
  });
});
