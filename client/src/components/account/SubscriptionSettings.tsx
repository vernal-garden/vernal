// client/src/components/account/SubscriptionSettings.tsx
import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { post, ApiError } from '../../lib/api';
import { useMicroFeedback } from '../../lib/microFeedback';
import { useSubscription, type SubscriptionData } from '../../hooks/useSubscription';
import { useResendVerification } from '../../hooks/useResendVerification';
import { PRICING, PRICING_ORDER, type Interval } from '../../config/pricing';
import { LIFETIME_STATE_COPY, SUBSCRIPTION_BETA_COPY } from '../../lib/betaCopy';
import { useAuth } from '../../context/AuthContext';
import { useIsMobile } from '../../hooks/useIsMobile';
import { OUTSIDE_US, residenceName } from '../../lib/usStates';
import ResidenceStateForm from '../lifetime/ResidenceStateForm';
import { useConfig } from '../../context/ConfigContext';
import { ALL_FEATURES_ON } from '../../lib/selfHostCopy';
import { US_BILLING_COUNTRIES, OTHER_BILLING_COUNTRIES } from '../../lib/billingCountries';

// Final wording (Vernal MD, cleared by General Counsel). Any change goes back to them.
const COUNTRY_LABEL = 'Where is your billing address?';
const COUNTRY_ERROR = 'Choose a country to continue.';
const COUNTRY_REFUSAL = "Paid plans are US-only at launch. Your garden and the free plan aren't affected.";
const CHECKOUT_CLOSED =
  "Supporter plans aren't on sale yet. Everything on the free plan works in the meantime, and the buy button will be here when they open.";
const CHECKOUT_NOTICES = {
  refused_country:
    'Your payment was refunded. Paid plans need a US billing address and a US-issued card at launch. Your garden and the free plan are unchanged.',
  refused_country_unpaid: "Checkout didn't go through. Paid plans are US-only at launch. Nothing was charged.",
} as const;

const SUPPORTER_FEATURES = [
  'Soil readings — track pH and nutrients per bed over time',
  'Amendment log — record fertilizer and amendment applications per bed',
  'Weather — local conditions plus your personal weather station',
];

const cardSt: React.CSSProperties = {
  border: '1px solid var(--c-border)',
  borderRadius: 'var(--r-lg)',
  background: 'var(--c-surface)',
  boxShadow: 'var(--shadow-sm)',
  padding: 'var(--sp-5)',
};

const cardTitleSt: React.CSSProperties = {
  margin: '0 0 var(--sp-2)',
  fontFamily: 'var(--font-display)',
  fontSize: 18,
  color: 'var(--c-text)',
};

const bodyTextSt: React.CSSProperties = {
  margin: 0,
  fontFamily: 'var(--font-ui)',
  fontSize: 14,
  color: 'var(--c-text-2)',
  lineHeight: 1.6,
};

const featureListSt: React.CSSProperties = {
  margin: 'var(--sp-3) 0 0',
  padding: 0,
  listStyle: 'none',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--sp-2)',
};

const featureItemSt: React.CSSProperties = {
  ...bodyTextSt,
  display: 'flex',
  gap: 'var(--sp-2)',
};

const primaryButtonSt: React.CSSProperties = {
  padding: '10px 24px',
  fontSize: 14,
  fontFamily: 'var(--font-ui)',
  fontWeight: 600,
  border: 'none',
  borderRadius: 'var(--r-md)',
  background: 'var(--c-primary)',
  color: 'var(--c-text-on-primary)',
  cursor: 'pointer',
};

const secondaryButtonSt: React.CSSProperties = {
  padding: '10px 24px',
  fontSize: 14,
  fontFamily: 'var(--font-ui)',
  border: '1px solid var(--c-border)',
  borderRadius: 'var(--r-md)',
  background: 'transparent',
  color: 'var(--c-text-2)',
  cursor: 'pointer',
};

const linkButtonSt: React.CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'none',
  fontFamily: 'var(--font-ui)',
  fontSize: 13,
  color: 'var(--c-primary)',
  textDecoration: 'underline',
  cursor: 'pointer',
};

const errorTextSt: React.CSSProperties = {
  margin: 'var(--sp-2) 0 0',
  fontFamily: 'var(--font-ui)',
  fontSize: 13,
  color: 'var(--c-danger)',
};

const disabledSt: React.CSSProperties = {
  opacity: 0.5,
  cursor: 'not-allowed',
};

function intervalOptionSt(active: boolean, distinct: boolean): React.CSSProperties {
  return {
    flex: 1,
    padding: 'var(--sp-3)',
    border: `1px solid ${active ? 'var(--c-primary)' : 'var(--c-border)'}`,
    borderRadius: 'var(--r-md)',
    background: active ? 'var(--c-primary-subtle)' : distinct ? 'var(--c-secondary-light)' : 'transparent',
    cursor: 'pointer',
    textAlign: 'left',
    fontFamily: 'var(--font-ui)',
  };
}

function formatDate(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

// ── Interval selector ──────────────────────────────────────────────────────────

function IntervalSelector({
  selected,
  onSelect,
  disabled,
}: {
  selected: Interval;
  onSelect: (i: Interval) => void;
  disabled: boolean;
}) {
  return (
    <div style={{ display: 'flex', gap: 'var(--sp-2)', margin: 'var(--sp-3) 0' }}>
      {PRICING_ORDER.map((key) => {
        const opt = PRICING[key];
        const active = selected === key;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onSelect(key)}
            disabled={disabled}
            style={{ ...intervalOptionSt(active, key === 'lifetime'), ...(disabled ? disabledSt : {}) }}
          >
            {opt.badge && (
              <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--c-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>
                {opt.badge}
              </div>
            )}
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--c-text)' }}>{opt.label}</div>
            <div style={{ fontSize: 13, color: 'var(--c-text-2)' }}>{opt.priceLabel}</div>
            {opt.subLabel && (
              <div style={{ fontSize: 11, color: 'var(--c-text-3)', marginTop: 2 }}>{opt.subLabel}</div>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ── Free tier ─────────────────────────────────────────────────────────────────

function FreeView({
  checkoutOpen,
  emailVerified,
  onAlreadySupporter,
  onVerified,
}: {
  checkoutOpen: boolean;
  emailVerified: boolean;
  onAlreadySupporter: (message: string) => void;
  onVerified: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [interval, setInterval_] = useState<Interval>('annual');
  const [whyOpen, setWhyOpen] = useState(false);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  // Set when checkout comes back email_unverified although the loaded data said verified.
  const [refusedUnverified, setRefusedUnverified] = useState(false);
  const unverified = !emailVerified || refusedUnverified;
  const verification = useResendVerification(onVerified);
  // '' is "Choose…". Kept for the visit (not saved), so changing interval or a refusal doesn't re-ask.
  const [country, setCountry] = useState('');
  const [countryError, setCountryError] = useState(false);
  const [refusedCountry, setRefusedCountry] = useState(false);
  const countrySelectRef = useRef<HTMLSelectElement>(null);
  // Set when checkout comes back checkout_closed although the loaded data said open.
  const [refusedClosed, setRefusedClosed] = useState(false);
  const closed = !checkoutOpen || refusedClosed;
  const closedRef = useRef<HTMLParagraphElement>(null);
  // Only a refusal removes the button under the user, so only then does focus move.
  useEffect(() => {
    if (refusedClosed) closedRef.current?.focus();
  }, [refusedClosed]);

  function handleCountryChange(code: string) {
    setCountry(code);
    // Any change clears both lines; the client never needs the server's allow-list.
    setCountryError(false);
    setRefusedCountry(false);
  }

  async function handleBecomeSupporter() {
    if (!revealed) {
      setRevealed(true);
      return;
    }
    if (country === '') {
      setCountryError(true);
      countrySelectRef.current?.focus();
      return;
    }
    setCheckoutLoading(true);
    setCheckoutError(null);
    setRefusedCountry(false);
    try {
      const res = await post<{ url: string }>('/api/subscription/checkout', { interval, billingCountry: country });
      if (!res?.url) throw new Error('No checkout URL returned');
      window.location.href = res.url;
    } catch (e) {
      const body = e instanceof ApiError ? (e.body as { error?: string; code?: string } | null) : null;
      if (body?.code === 'already_supporter') {
        onAlreadySupporter(body.error ?? "You're already a supporter.");
        return;
      }
      if (body?.code === 'checkout_closed') {
        setRefusedClosed(true);
        setCheckoutLoading(false);
        return;
      }
      if (body?.code === 'email_unverified') {
        setRefusedUnverified(true);
        setCheckoutLoading(false);
        return;
      }
      if (body?.code === 'country_not_supported') {
        setRefusedCountry(true);
        setCheckoutLoading(false);
        return;
      }
      if (body?.code === 'country_required') {
        setCountryError(true);
        setCheckoutLoading(false);
        return;
      }
      setCheckoutError(body?.error ?? "Couldn't start checkout. Please try again.");
      setCheckoutLoading(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
      <div style={cardSt}>
        <h3 style={cardTitleSt}>Vernal Free</h3>
        <p style={bodyTextSt}>
          Unlimited gardens and beds, the seed catalogue, and planting guidance — free, forever.
        </p>
      </div>

      <div style={cardSt}>
        <h3 style={cardTitleSt}>Vernal Supporter</h3>
        <ul style={featureListSt}>
          {SUPPORTER_FEATURES.map((f) => (
            <li key={f} style={featureItemSt}>
              <span style={{ color: 'var(--c-primary)' }}>✓</span>
              <span>{f}</span>
            </li>
          ))}
        </ul>

        {!closed && revealed && <IntervalSelector selected={interval} onSelect={setInterval_} disabled={unverified} />}

        {!closed && revealed && (
          <div style={{ margin: 'var(--sp-3) 0 0' }}>
            <label
              htmlFor="billing-country"
              style={{
                display: 'block',
                marginBottom: 'var(--sp-2)',
                fontFamily: 'var(--font-ui)',
                fontSize: 14,
                fontWeight: 600,
                color: 'var(--c-text)',
              }}
            >
              {COUNTRY_LABEL}
            </label>
            <select
              id="billing-country"
              ref={countrySelectRef}
              value={country}
              onChange={(e) => handleCountryChange(e.target.value)}
              disabled={unverified}
              aria-describedby={
                [countryError ? 'billing-country-error' : null, refusedCountry ? 'billing-country-refusal' : null]
                  .filter(Boolean)
                  .join(' ') || undefined
              }
              style={{
                width: '100%',
                minHeight: 44,
                padding: '0 var(--sp-3)',
                fontFamily: 'var(--font-ui)',
                fontSize: 14,
                color: 'var(--c-text)',
                background: 'var(--c-surface)',
                border: `1px solid ${countryError ? 'var(--c-danger)' : 'var(--c-border)'}`,
                borderRadius: 'var(--r-md)',
                ...(unverified ? disabledSt : {}),
              }}
            >
              <option value="">Choose…</option>
              <optgroup label="United States and territories">
                {US_BILLING_COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Other countries">
                {OTHER_BILLING_COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </optgroup>
            </select>
            {countryError && (
              <p id="billing-country-error" style={errorTextSt}>
                {COUNTRY_ERROR}
              </p>
            )}
          </div>
        )}

        {closed && (
          <p ref={closedRef} tabIndex={-1} data-testid="checkout-closed" style={{ ...bodyTextSt, marginTop: 'var(--sp-4)', outline: 'none' }}>
            {CHECKOUT_CLOSED}
          </p>
        )}

        <div style={{ marginTop: 'var(--sp-4)', display: 'flex', alignItems: 'center', gap: 'var(--sp-4)' }}>
          {!closed && (
            <button
              type="button"
              onClick={handleBecomeSupporter}
              disabled={checkoutLoading || unverified}
              aria-describedby={unverified ? 'supporter-verify-note' : undefined}
              style={unverified ? { ...primaryButtonSt, ...disabledSt } : primaryButtonSt}
            >
              {checkoutLoading ? 'Redirecting…' : 'Become a Supporter'}
            </button>
          )}
          <button type="button" onClick={() => setWhyOpen((v) => !v)} style={linkButtonSt}>
            Why support Vernal?
          </button>
        </div>

        {!closed && revealed && (
          // Stays mounted so the text change is announced, including on a repeat refusal.
          <p
            id="billing-country-refusal"
            role="status"
            style={{ ...bodyTextSt, marginTop: refusedCountry ? 'var(--sp-3)' : 0 }}
          >
            {refusedCountry ? COUNTRY_REFUSAL : ''}
          </p>
        )}

        {!closed && unverified && (
          <div style={{ marginTop: 'var(--sp-3)' }}>
            <p id="supporter-verify-note" style={bodyTextSt}>
              Verify your email address to buy Supporter.
            </p>
            {verification.state === 'sent' ? (
              <p role="status" style={bodyTextSt}>Sent. Check your inbox for the link.</p>
            ) : (
              <button
                type="button"
                onClick={verification.resend}
                disabled={verification.state === 'sending'}
                style={{ ...secondaryButtonSt, marginTop: 'var(--sp-2)' }}
              >
                {verification.state === 'sending' ? 'Sending…' : 'Send verification link'}
              </button>
            )}
            {verification.error && (
              <p role="status" style={errorTextSt}>
                {verification.error}
              </p>
            )}
          </div>
        )}

        {!closed && checkoutError && <p style={errorTextSt}>{checkoutError}</p>}

        {whyOpen && (
          <div
            style={{
              marginTop: 'var(--sp-4)',
              padding: 'var(--sp-4)',
              background: 'var(--c-surface-inset)',
              borderRadius: 'var(--r-md)',
            }}
          >
            <p style={bodyTextSt}>
              Vernal is open-core. Garden planning, the seed catalogue, and planting guidance stay free for
              everyone, always. Supporter subscriptions fund hosting and ongoing development, including
              features like weather integration and soil tracking. No ads, and we never sell your data.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Supporter tier ────────────────────────────────────────────────────────────

function SupporterView({ data }: { data: SubscriptionData }) {
  const [portalLoading, setPortalLoading] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);

  const isLifetime = data.interval === 'lifetime';
  const intervalLabel = data.interval ? PRICING[data.interval].label : 'Supporter';

  async function handleManageBilling() {
    setPortalLoading(true);
    setPortalError(null);
    try {
      const res = await post<{ url: string }>('/api/subscription/portal');
      if (!res?.url) throw new Error('No portal URL returned');
      window.location.href = res.url;
    } catch (e) {
      const message =
        e instanceof ApiError && e.status === 400
          ? 'No billing account found. Please subscribe first.'
          : "Couldn't open billing. Please try again.";
      setPortalError(message);
      setPortalLoading(false);
    }
  }

  return (
    <div style={cardSt}>
      <h3 style={cardTitleSt}>Vernal Supporter</h3>
      <p style={{ ...bodyTextSt, fontWeight: 600, color: 'var(--c-text)' }}>{intervalLabel}</p>

      {isLifetime ? (
        <p style={bodyTextSt}>Lifetime access.</p>
      ) : (
        <p style={bodyTextSt}>
          {data.cancelledAt
            ? `Active until ${formatDate(data.periodEnd)}. Your subscription won't renew.`
            : data.hasCustomer
              ? `Next billing date: ${formatDate(data.periodEnd)}`
              : 'No billing on this account.'}
        </p>
      )}

      {data.hasCustomer && (
        <div style={{ marginTop: 'var(--sp-4)' }}>
          <button type="button" onClick={handleManageBilling} disabled={portalLoading} style={secondaryButtonSt}>
            {portalLoading ? 'Redirecting…' : isLifetime ? 'View payment history' : 'Manage billing'}
          </button>
        </div>
      )}

      {portalError && <p style={errorTextSt}>{portalError}</p>}
    </div>
  );
}

// ── Beta participant ──────────────────────────────────────────────────────────

const SAVED_CLEAR_MS = 5000;
const RELOAD_BACKOFF_MS = [0, 2000, 5000, 10000, 20000];

// The tester's state for the lifetime tier: the form until answered, then the
// answer with a Change button.
function ResidenceStateRow() {
  const { account, refetch } = useAuth();
  const isMobile = useIsMobile();
  const [editing, setEditing] = useState(false);
  // The just-saved answer, shown until refetch() brings the account up to date.
  const [savedAnswer, setSavedAnswer] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<number | undefined>(undefined);

  const current = account?.residenceState ?? null;
  useEffect(() => setSavedAnswer(null), [current]);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  const answer = savedAnswer ?? current;

  function onSaved(state: string) {
    setSavedAnswer(state);
    setEditing(false);
    setSaved(true);
    window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => setSaved(false), SAVED_CLEAR_MS);
    refetch().catch(() => {});
  }

  return (
    <div style={{ marginTop: 'var(--sp-4)' }}>
      {answer === null || editing ? (
        <>
          <p style={{ ...bodyTextSt, fontSize: 14, fontWeight: 600, color: 'var(--c-text)', marginBottom: 'var(--sp-2)' }}>
            {LIFETIME_STATE_COPY.rowLabel}
          </p>
          <ResidenceStateForm
            initial={answer}
            onSaved={onSaved}
            layout="row"
            isMobile={isMobile}
            secondary={
              // Only when changing an answer: back to it, nothing saved.
              answer !== null ? (
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  style={{
                    ...linkButtonSt,
                    minHeight: 44,
                    minWidth: 44,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: '0 var(--sp-3)',
                    ...(isMobile ? { flex: 1 } : {}),
                  }}
                >
                  {LIFETIME_STATE_COPY.cancel}
                </button>
              ) : undefined
            }
          />
        </>
      ) : (
        <p style={bodyTextSt}>
          {answer === OUTSIDE_US ? LIFETIME_STATE_COPY.answeredOutside : LIFETIME_STATE_COPY.answered(residenceName(answer) ?? answer)}{' '}
          <button type="button" onClick={() => setEditing(true)} style={{ ...linkButtonSt, marginLeft: 'var(--sp-2)' }}>
            {LIFETIME_STATE_COPY.change}
          </button>
        </p>
      )}
      <p role="status" style={{ ...bodyTextSt, marginTop: saved ? 'var(--sp-2)' : 0 }}>
        {saved ? LIFETIME_STATE_COPY.saved : ''}
      </p>
    </div>
  );
}

function BetaView() {
  const { account } = useAuth();
  return (
    <div style={cardSt}>
      <h3 style={cardTitleSt}>{SUBSCRIPTION_BETA_COPY.title}</h3>
      <p style={bodyTextSt}>{SUBSCRIPTION_BETA_COPY.line}</p>
      {account?.lifetimeStateAsk && <ResidenceStateRow />}
    </div>
  );
}

// ── Root ──────────────────────────────────────────────────────────────────────

function SubscriptionHeading() {
  return (
    <h2
      style={{
        margin: '0 0 var(--sp-4)',
        fontFamily: 'var(--font-display)',
        fontSize: 20,
        color: 'var(--c-text)',
      }}
    >
      Subscription
    </h2>
  );
}

// With billing off there is nothing to load or buy, so the body below (and its
// GET /api/subscription) is never mounted.
export default function SubscriptionSettings() {
  const { billing } = useConfig();
  if (!billing) {
    return (
      <section>
        <SubscriptionHeading />
        <p style={bodyTextSt}>{ALL_FEATURES_ON}</p>
      </section>
    );
  }
  return <BillingSubscription />;
}

function BillingSubscription() {
  const { data, loading, error, reload } = useSubscription();
  const [searchParams] = useSearchParams();
  const subscribed = searchParams.get('subscribed') === 'true';
  const [notice, setNotice] = useState<string | null>(null);
  // The server returns lastCheckout once and clears it, but this tab reloads more than once
  // after Stripe. Latch the first non-null value and never clear it on a later reload.
  const [checkoutRefusal, setCheckoutRefusal] = useState<keyof typeof CHECKOUT_NOTICES | null>(null);
  useEffect(() => {
    const kind = data?.lastCheckout;
    if (kind) setCheckoutRefusal((prev) => prev ?? kind);
  }, [data]);

  // The webhook can take several seconds (a refusal makes sequential Stripe calls), so keep
  // reloading on a backoff until the grant or a refusal notice shows up.
  const settled = data?.isSupporter === true || checkoutRefusal !== null;
  const settledRef = useRef(settled);
  settledRef.current = settled;
  useEffect(() => {
    if (!subscribed) return;
    const timers = RELOAD_BACKOFF_MS.map((ms) =>
      setTimeout(() => {
        if (!settledRef.current) reload();
      }, ms),
    );
    return () => timers.forEach(clearTimeout);
  }, [subscribed, reload]);

  // Ask once per page load, when the upgrade confirmation is showing.
  const requestFeedback = useMicroFeedback();
  const upgradeAsked = useRef(false);
  const confirmedSupporter = subscribed && data?.isSupporter === true;
  useEffect(() => {
    if (!confirmedSupporter || upgradeAsked.current) return;
    upgradeAsked.current = true;
    requestFeedback('upgrade');
  }, [confirmedSupporter, requestFeedback]);

  return (
    <section>
      <SubscriptionHeading />

      {checkoutRefusal ? (
        // Takes the welcome's spot and style, replacing the welcome and "Changes may take a moment".
        <div
          role="status"
          style={{
            marginBottom: 'var(--sp-4)',
            padding: 'var(--sp-3) var(--sp-4)',
            background: 'var(--c-info-bg)',
            color: 'var(--c-info)',
            borderRadius: 'var(--r-md)',
            fontFamily: 'var(--font-ui)',
            fontSize: 14,
          }}
        >
          {CHECKOUT_NOTICES[checkoutRefusal]}
        </div>
      ) : (
        subscribed &&
        data && (
          <div
            style={{
              marginBottom: 'var(--sp-4)',
              padding: 'var(--sp-3) var(--sp-4)',
              background: data.isSupporter ? 'var(--c-success-bg)' : 'var(--c-info-bg)',
              color: data.isSupporter ? 'var(--c-success)' : 'var(--c-info)',
              borderRadius: 'var(--r-md)',
              fontFamily: 'var(--font-ui)',
              fontSize: 14,
            }}
          >
            {data.isSupporter
              ? 'Welcome to Vernal Supporter. Thanks for supporting the project.'
              : 'Changes may take a moment to reflect.'}
          </div>
        )
      )}

      {notice && (
        <p role="status" style={{ ...bodyTextSt, marginBottom: 'var(--sp-4)' }}>
          {notice}
        </p>
      )}

      {loading && <p style={bodyTextSt}>Loading…</p>}

      {!loading && error && (
        <div>
          <p style={errorTextSt}>Couldn't load your subscription.</p>
          <button type="button" onClick={reload} style={secondaryButtonSt}>
            Retry
          </button>
        </div>
      )}

      {!loading &&
        !error &&
        data &&
        (data.isSupporter ? (
          <SupporterView data={data} />
        ) : data.betaAccess ? (
          <BetaView />
        ) : (
          <FreeView
            checkoutOpen={data.checkoutOpen}
            emailVerified={data.emailVerified}
            onVerified={reload}
            onAlreadySupporter={(message) => {
              // The page was stale: reload shows the supporter view and its billing button.
              setNotice(message);
              reload();
            }}
          />
        ))}
    </section>
  );
}
