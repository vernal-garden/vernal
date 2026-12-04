import { PACIFIC, canonicalTimeZone } from './season';

// The two customer emails for a subscription stopped because its billing
// address or card is outside the US (paid plans are US-only at launch). Built
// here, sent by the Stripe webhook once its transaction has committed.
// Working text, for the Vernal MD.

export type RenewalEmail = { subject: string; text: string; html: string };

const SUBJECT = "Your Vernal Supporter subscription won't renew";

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

// Set to end at the period's end: access runs until `periodEnd` (unix seconds).
// `reason` is what failed: the billing address, or (with a US address) the
// card, issued elsewhere or of unknown country.
const ENDING_OPENINGS = {
  address: 'Paid plans are open to US billing addresses for now. Your billing address is now outside the US,',
  card: 'Paid plans are open to US billing addresses and US-issued cards for now. The card on your subscription was issued outside the US,',
  card_unknown:
    "Paid plans are open to US billing addresses and US-issued cards for now. We couldn't confirm that the card on your subscription was issued in the US,",
} as const;

export function buildRenewalEndingEmail(
  periodEnd: number,
  timeZone: string,
  reason: keyof typeof ENDING_OPENINGS = 'address',
): RenewalEmail {
  const date = formatPeriodEnd(periodEnd, timeZone);
  const body = `${ENDING_OPENINGS[reason]} so your subscription ends on ${date} and won't renew. You keep Supporter access until then. After that your account moves to the free plan, and your gardens and records stay.`;
  return { subject: SUBJECT, text: body, html: `<p>${escapeHtml(body)}</p>` };
}

// The backstop: cancelled as the renewal invoice was created, before any charge.
export function buildRenewalCancelledEmail(): RenewalEmail {
  const body =
    "Your Vernal Supporter subscription ended today and wasn't renewed, because your billing address or card is outside the US. Nothing was charged. Your account is on the free plan, and your gardens and records stay.";
  return { subject: SUBJECT, text: body, html: `<p>${escapeHtml(body)}</p>` };
}
