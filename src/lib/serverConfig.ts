import path from 'path';
import { ConfigError } from './configError';
import { dbSslConfig } from './dbSsl';

export { ConfigError };

// Where /api/relay may forward the browser's Sentry envelopes: the one project
// named by SENTRY_CLIENT_DSN.
export interface SentryRelayTarget {
  host: string;
  projectId: string;
  publicKey: string;
}

// Deployment switches, read once at startup. Every default matches how
// vernal.garden runs today; self-hosters change them via environment variables.
export interface ServerConfig {
  billing: 'stripe' | 'off';
  mail: 'smtp' | 'off';
  media: 's3' | 'local';
  googleSignIn: boolean;
  weather: boolean;
  // Who runs this server. Only vernal.garden's production config sets OPERATOR=official.
  operator: 'official' | 'independent';
  // Shown with the terms and privacy links. Always null when official.
  operatorName: string | null;
  operatorTermsUrl: string | null;
  operatorPrivacyUrl: string | null;
  // Whether new Supporter purchases are on sale (CHECKOUT). Existing plans and
  // billing management work either way.
  checkout: 'open' | 'closed';
  // Whether Stripe Checkout takes promo codes (CHECKOUT_PROMO_CODES). Off unless set to on.
  promoCodes: boolean;
  // Nightly sowing reminders (SOWING_REMINDERS_ENABLED). Off unless set to true.
  sowingReminders: boolean;
  // From this instant the private beta page stops taking applications.
  betaApplicationsCloseAt: Date;
  // The private beta ends at this instant; activity after it is not tracked.
  betaEndsAt: Date;
  // Days after betaEndsAt to keep beta_active_weeks and
  // beta_survey_credits. null: never deleted (General Counsel sets this).
  betaRecordsRetentionDays: number | null;
  // From this instant, testers who qualify are asked their state.
  lifetimeStateAskFrom: Date;
  // When the lifetime grant was applied. null: not yet. From this
  // instant the state question stops.
  lifetimeGrantAppliedAt: Date | null;
  // Set only when SENTRY_CLIENT_DSN is set; absent means the relay is off.
  sentryRelay?: SentryRelayTarget;
}

let loaded: ServerConfig | null = null;

// A blank or whitespace-only value counts as not set.
function read(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function choice<T extends string>(env: NodeJS.ProcessEnv, key: string, allowed: readonly T[], fallback: T): T {
  const value = read(env, key);
  if (value === undefined) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new ConfigError(`${key} must be one of: ${allowed.join(', ')} (got "${value}").`);
}

// An ISO 8601 instant with a UTC offset and a real calendar day. Names the
// variable, never echoes the value.
function readOffsetInstant(env: NodeJS.ProcessEnv, key: string, fallback: string, example: string): Date {
  const value = read(env, key) ?? fallback;
  const instant = new Date(value);
  const day = value.slice(0, 10);
  const dayCheck = new Date(`${day}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value) ||
    Number.isNaN(instant.getTime()) ||
    Number.isNaN(dayCheck.getTime()) ||
    dayCheck.toISOString().slice(0, 10) !== day
  ) {
    throw new ConfigError(`${key} must be an ISO 8601 date and time with a UTC offset (for example ${example}).`);
  }
  return instant;
}

// Like readOffsetInstant, but blank or unset means null.
function readOptionalOffsetInstant(env: NodeJS.ProcessEnv, key: string, example: string): Date | null {
  if (read(env, key) === undefined) return null;
  return readOffsetInstant(env, key, example, example);
}

// Relaxes security defaults for console mail only; unset counts as production.
export function isLocalEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = read(env, 'NODE_ENV');
  return nodeEnv === 'development' || nodeEnv === 'test';
}

// Cookies are secure iff the frontend is https; with no FRONTEND_URL, secure unless local env. Unparseable fails closed.
export function secureCookies(env: NodeJS.ProcessEnv = process.env): boolean {
  const frontend = read(env, 'FRONTEND_URL');
  if (frontend === undefined) return !isLocalEnv(env);
  try {
    return new URL(frontend).protocol === 'https:';
  } catch {
    return true;
  }
}

// Links in emails and the OAuth redirects are built from these. Names the
// variable, never echoes the value.
function requireHttpUrl(env: NodeJS.ProcessEnv, key: string): void {
  const value = read(env, key);
  if (value === undefined) {
    throw new ConfigError(`${key} is not set. Set it to the site's public URL (https://…).`);
  }
  let protocol = '';
  try {
    protocol = new URL(value).protocol;
  } catch {
    // reported below
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new ConfigError(`${key} must be an http(s) URL.`);
  }
}

// An optional http(s) URL; unset means null. Names the variable, never echoes the value.
function optionalHttpUrl(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = read(env, key);
  if (value === undefined) return null;
  let protocol = '';
  try {
    protocol = new URL(value).protocol;
  } catch {
    // reported below
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new ConfigError(`${key} must be an http(s) URL.`);
  }
  return value;
}

// True when the URL's host is vernal.garden or one of its subdomains. Unparseable counts as no.
function isVernalGardenUrl(value: string | undefined): boolean {
  if (value === undefined) return false;
  try {
    const host = new URL(value).hostname;
    return host === 'vernal.garden' || host.endsWith('.vernal.garden');
  } catch {
    return false;
  }
}

// https://<public key>@<host>/<project id>, the shape of every Sentry DSN.
// Also used by the relay to read the dsn in each envelope's header.
export function parseSentryDsn(value: string): SentryRelayTarget | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const match = /^\/(\d+)\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || !url.username || !match) return null;
  return { host: url.host, projectId: match[1], publicKey: url.username };
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const nodeEnv = read(env, 'NODE_ENV');
  if (nodeEnv !== undefined) {
    if (!(['production', 'development', 'test'] as readonly string[]).includes(nodeEnv)) {
      throw new ConfigError(`NODE_ENV must be one of: production, development, test (got "${nodeEnv}").`);
    }
    if (nodeEnv === 'test' && !env.VITEST && env.E2E_LISTEN !== 'true') {
      throw new ConfigError(
        'NODE_ENV=test is only for the test suites and turns off rate limits. Set NODE_ENV=production (or development on a local machine).',
      );
    }
  }

  const billing = choice(env, 'BILLING', ['stripe', 'off'] as const, 'stripe');
  const mail = choice(env, 'MAIL_MODE', ['smtp', 'off'] as const, 'smtp');
  const media = choice(env, 'MEDIA_STORAGE', ['s3', 'local'] as const, 's3');
  const operator = choice(env, 'OPERATOR', ['official', 'independent'] as const, 'independent');
  // Unset is closed on vernal.garden, so it can never open by accident, and open on your own
  // server, so a copy that already sells plans doesn't close on update.
  const checkout = choice(env, 'CHECKOUT', ['open', 'closed'] as const, operator === 'official' ? 'closed' : 'open');
  const promoCodes = choice(env, 'CHECKOUT_PROMO_CODES', ['on', 'off'] as const, 'off') === 'on';
  const sowingReminders = choice(env, 'SOWING_REMINDERS_ENABLED', ['true', 'false'] as const, 'false') === 'true';

  if (billing === 'stripe' && !read(env, 'STRIPE_SECRET_KEY')) {
    throw new ConfigError(
      'STRIPE_SECRET_KEY is not set. Set it, or set BILLING=off to run without payments (every account then gets every feature).',
    );
  }

  // Only a local env (development/test) may run without SMTP_HOST, and then mail
  // is printed to the console. Unset NODE_ENV counts as production.
  if (mail === 'smtp' && !isLocalEnv(env) && !read(env, 'SMTP_HOST')) {
    throw new ConfigError(
      'SMTP_HOST is not set. Set it, set MAIL_MODE=off to run without email, or set NODE_ENV=development to print mail to the console on a local machine.',
    );
  }

  // Your own server's mail must not go out as Vernal; the mailer's fallback sender is for vernal.garden
  // and local development only.
  if (operator === 'independent' && mail === 'smtp' && !isLocalEnv(env) && !read(env, 'SMTP_FROM')) {
    throw new ConfigError(
      'SMTP_FROM is not set. Set it to the sender your email goes out as, for example: Your Garden <noreply@example.com>.',
    );
  }

  // Unset NODE_ENV counts as production, as for SMTP_HOST above.
  if (!isLocalEnv(env)) {
    requireHttpUrl(env, 'FRONTEND_URL');
    requireHttpUrl(env, 'APP_URL');
  }

  // Applies in every NODE_ENV, so a staging copy on a vernal.garden host must say what it is.
  if (operator !== 'official' && (isVernalGardenUrl(read(env, 'FRONTEND_URL')) || isVernalGardenUrl(read(env, 'APP_URL')))) {
    throw new ConfigError(
      "OPERATOR is not official, but this server's URL is on vernal.garden. Set OPERATOR=official in vernal.garden's production config.",
    );
  }

  // Ignored, and stored as null, when official.
  let operatorName: string | null = null;
  let operatorTermsUrl: string | null = null;
  let operatorPrivacyUrl: string | null = null;
  if (operator === 'independent') {
    operatorName = read(env, 'OPERATOR_NAME') ?? null;
    operatorTermsUrl = optionalHttpUrl(env, 'OPERATOR_TERMS_URL');
    operatorPrivacyUrl = optionalHttpUrl(env, 'OPERATOR_PRIVACY_URL');
    if ((operatorTermsUrl !== null || operatorPrivacyUrl !== null) && operatorName === null) {
      throw new ConfigError(
        'OPERATOR_NAME is not set. Set it to the name shown with your terms and privacy links, or leave OPERATOR_TERMS_URL and OPERATOR_PRIVACY_URL blank.',
      );
    }
  }

  if (media === 'local') {
    const dir = read(env, 'MEDIA_DIR');
    if (!dir) {
      throw new ConfigError('MEDIA_DIR is not set. It is required when MEDIA_STORAGE=local and must be an absolute path.');
    }
    if (!path.isAbsolute(dir)) {
      throw new ConfigError(`MEDIA_DIR must be an absolute path (got "${dir}").`);
    }
  }

  const googleId = read(env, 'GOOGLE_CLIENT_ID');
  const googleSecret = read(env, 'GOOGLE_CLIENT_SECRET');
  if (Boolean(googleId) !== Boolean(googleSecret)) {
    const missing = googleId ? 'GOOGLE_CLIENT_SECRET' : 'GOOGLE_CLIENT_ID';
    throw new ConfigError(
      `${missing} is not set. Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to enable Google sign-in, or leave both blank to turn it off.`,
    );
  }

  // Validated here so a bad DB TLS setting stops startup with one line (via
  // loadConfig) instead of a stack trace from db.ts.
  dbSslConfig(env);

  // The browser's DSN, for /api/relay. Names the variable, never echoes the value.
  const clientDsn = read(env, 'SENTRY_CLIENT_DSN');
  const sentryRelay = clientDsn === undefined ? undefined : parseSentryDsn(clientDsn);
  if (sentryRelay === null) {
    throw new ConfigError('SENTRY_CLIENT_DSN must be a Sentry DSN (https://<key>@<host>/<project id>).');
  }

  const closeAt = readOffsetInstant(env, 'BETA_APPLICATIONS_CLOSE_AT', '2027-01-01T00:00:00-08:00', '2027-01-01T00:00:00-08:00');
  const endsAt = readOffsetInstant(env, 'BETA_ENDS_AT', '2027-01-30T00:00:00-08:00', '2027-01-30T00:00:00-08:00');

  // Names the variable, never echoes the value.
  const retentionRaw = read(env, 'BETA_RECORDS_RETENTION_DAYS');
  let betaRecordsRetentionDays: number | null = null;
  if (retentionRaw !== undefined) {
    if (!/^\d+$/.test(retentionRaw) || Number(retentionRaw) < 1) {
      throw new ConfigError('BETA_RECORDS_RETENTION_DAYS must be a whole number of days, 1 or more, or left blank.');
    }
    betaRecordsRetentionDays = Number(retentionRaw);
  }

  const lifetimeStateAskFrom = readOffsetInstant(
    env,
    'LIFETIME_STATE_ASK_FROM',
    '2027-01-11T00:00:00-08:00',
    '2027-01-11T00:00:00-08:00',
  );
  const lifetimeGrantAppliedAt = readOptionalOffsetInstant(env, 'LIFETIME_GRANT_APPLIED_AT', '2027-02-01T00:00:00-08:00');

  loaded = {
    billing,
    mail,
    media,
    googleSignIn: Boolean(googleId && googleSecret),
    weather: Boolean(read(env, 'VISUAL_CROSSING_API_KEY')),
    operator,
    operatorName,
    operatorTermsUrl,
    operatorPrivacyUrl,
    checkout,
    promoCodes,
    sowingReminders,
    betaApplicationsCloseAt: closeAt,
    betaEndsAt: endsAt,
    betaRecordsRetentionDays,
    lifetimeStateAskFrom,
    lifetimeGrantAppliedAt,
    ...(sentryRelay ? { sentryRelay } : {}),
  };
  return loaded;
}

export function getServerConfig(): ServerConfig {
  if (!loaded) throw new Error('Server config has not been loaded. Call loadServerConfig() at startup.');
  return loaded;
}

// Lives here (not in mailer.ts) so routes can check it without importing the
// mailer, which several test suites replace wholesale.
export function isMailEnabled(): boolean {
  return getServerConfig().mail === 'smtp';
}

// True only on vernal.garden's own server (OPERATOR=official).
export function isOfficialOperator(): boolean {
  return getServerConfig().operator === 'official';
}

export function setServerConfigForTests(c: ServerConfig): void {
  loaded = c;
}
