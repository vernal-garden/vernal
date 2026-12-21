import { PACIFIC, canonicalTimeZone } from './season';

// The two customer emails for a subscription stopped because its billing
// address or card is outside the US (paid plans are US-only at launch). Built
// here, sent by the Stripe webhook once its transaction has committed.
// Final wording: Vernal MD, cleared by General Counsel, approved by Robert.
// Any change goes back to them.

export type RenewalEmail = { subject: string; text: string; html: string };

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// "December 31, 2026" in the account's time zone (Pacific if the stored zone
// isn't one the runtime knows).
export function formatPeriodEnd(periodEnd: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: canonicalTimeZone(timeZone) ?? PACIFIC,
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date(periodEnd * 1000));
}

// "Hi Ada," from the first word of the display name; "Hi," when there is none.
export function greeting(displayName: string | null | undefined): string {
  const first = displayName?.trim().split(/\s+/)[0] ?? '';
  return first ? `Hi ${first},` : 'Hi,';
}

function build(subject: string, paragraphs: string[]): RenewalEmail {
  return {
    subject,
    text: paragraphs.join('\n\n'),
    html: paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n'),
  };
}

// Email A: set to end at the period's end. Access runs until `periodEnd` (unix seconds).
export function buildRenewalEndingEmail(
  periodEnd: number,
  timeZone: string,
  displayName: string | null,
): RenewalEmail {
  const date = formatPeriodEnd(periodEnd, timeZone);
  return build("Your Vernal™ Supporter plan won't renew", [
    greeting(displayName),
    `The billing details on your Vernal™ account now point outside the US. Paid plans are US-only at launch, so your Supporter plan won't renew. You keep Supporter access until ${date}, and then your account moves to the free plan.`,
    "Your garden and records stay as they are. On the free plan you can't add or edit amendments, upload photos or open the cross-season view, but the amendments and photos you already have still show.",
    `If this is a mistake, open the Subscription tab, choose Manage billing and update your billing address, or your card if that's what changed, before ${date}. Your plan then renews as usual.`,
    'Thanks for supporting Vernal™. Questions go to robert@vernal.garden.',
    'Robert',
  ]);
}

// Email B, the backstop: cancelled as the renewal invoice was created, before any charge.
export function buildRenewalCancelledEmail(displayName: string | null): RenewalEmail {
  return build('Your Vernal™ Supporter plan has ended', [
    greeting(displayName),
    "Your Vernal™ Supporter plan was due to renew today, but the billing address or card on your account is outside the US. Paid plans are US-only at launch, so the plan has ended and nothing was charged. Your account is now on the free plan. On the free plan you can't add or edit amendments, upload photos or open the cross-season view.",
    "Your garden and records are still there, including the amendments and photos you've already added.",
    'If your billing address and card are in the US, you can subscribe again from the Subscription tab.',
    'Questions go to robert@vernal.garden.',
    'Robert',
  ]);
}
