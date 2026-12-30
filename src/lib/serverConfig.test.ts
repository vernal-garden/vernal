import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ConfigError,
  getServerConfig,
  isLocalEnv,
  isOfficialOperator,
  secureCookies,
  loadServerConfig,
  parseSentryDsn,
  setServerConfigForTests,
  type ServerConfig,
} from './serverConfig';

// Config loaded by test setup; loadServerConfig/set below replace it, so put it back.
const original = getServerConfig();
afterAll(() => setServerConfigForTests(original));

// development so the SMTP_HOST rule (production-strict otherwise) stays out of the way.
const base = { STRIPE_SECRET_KEY: 'sk_test_x', NODE_ENV: 'development' };
// Official, so the independent-only SMTP_FROM rule stays out of the way of tests about other rules.
const official = { OPERATOR: 'official' };
// Outside development and test the two public URLs are required.
const siteUrls = { FRONTEND_URL: 'https://app.example.com', APP_URL: 'https://app.example.com' };

describe('loadServerConfig', () => {
  it('defaults to today\'s behaviour', () => {
    expect(loadServerConfig(base)).toEqual({
      billing: 'stripe',
      mail: 'smtp',
      media: 's3',
      googleSignIn: false,
      weather: false,
      operator: 'independent',
      operatorName: null,
      operatorTermsUrl: null,
      operatorPrivacyUrl: null,
      checkout: 'open',
      promoCodes: false,
      sowingReminders: false,
      betaApplicationsCloseAt: new Date('2027-01-01T08:00:00Z'),
      betaEndsAt: new Date('2027-01-30T08:00:00Z'),
      betaRecordsRetentionDays: null,
      lifetimeStateAskFrom: new Date('2027-01-11T08:00:00Z'),
      lifetimeGrantAppliedAt: null,
    });
  });

  it('turns everything off when asked', () => {
    expect(loadServerConfig({ ...siteUrls, BILLING: 'off', MAIL_MODE: 'off' })).toMatchObject({ billing: 'off', mail: 'off' });
  });

  // Linux login shells set MAIL to the mail spool path; it must not be read as the mail mode.
  it('ignores the shell MAIL variable', () => {
    expect(() => loadServerConfig({ ...base, MAIL: '/var/mail/deploy' })).not.toThrow();
    expect(loadServerConfig({ ...base, MAIL: '/var/mail/deploy' }).mail).toBe('smtp');
  });

  it('reads Google sign-in and weather from their settings', () => {
    const c = loadServerConfig({
      ...base,
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      VISUAL_CROSSING_API_KEY: 'key',
    });
    expect(c.googleSignIn).toBe(true);
    expect(c.weather).toBe(true);
  });

  it('treats blank values as not set', () => {
    const c = loadServerConfig({ ...base, GOOGLE_CLIENT_ID: '  ', GOOGLE_CLIENT_SECRET: '', VISUAL_CROSSING_API_KEY: ' ' });
    expect(c.googleSignIn).toBe(false);
    expect(c.weather).toBe(false);
    expect(() => loadServerConfig({ STRIPE_SECRET_KEY: '  ' })).toThrow(ConfigError);
  });

  it('turns sowing reminders on only with SOWING_REMINDERS_ENABLED=true', () => {
    expect(loadServerConfig({ ...base, SOWING_REMINDERS_ENABLED: 'true' }).sowingReminders).toBe(true);
    expect(loadServerConfig({ ...base, SOWING_REMINDERS_ENABLED: 'false' }).sowingReminders).toBe(false);
    expect(loadServerConfig({ ...base, SOWING_REMINDERS_ENABLED: ' ' }).sowingReminders).toBe(false);
  });

  it.each([
    ['BILLING', 'bogus', 'stripe, off'],
    ['SOWING_REMINDERS_ENABLED', 'yes', 'true, false'],
    ['MAIL_MODE', 'bogus', 'smtp, off'],
    ['MEDIA_STORAGE', 'bogus', 's3, local'],
  ])('rejects an invalid %s', (key, value, allowed) => {
    const run = () => loadServerConfig({ ...base, [key]: value });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(key);
    expect(run).toThrow(allowed);
  });

  it('requires STRIPE_SECRET_KEY when billing is stripe', () => {
    expect(() => loadServerConfig({})).toThrow(
      'STRIPE_SECRET_KEY is not set. Set it, or set BILLING=off to run without payments (every account then gets every feature).',
    );
  });

  describe('SMTP_HOST rule', () => {
    const smtpMessage =
      'SMTP_HOST is not set. Set it, set MAIL_MODE=off to run without email, or set NODE_ENV=development to print mail to the console on a local machine.';
    const noEnv = { STRIPE_SECRET_KEY: 'sk_test_x', ...siteUrls, ...official };

    it('is required in production', () => {
      expect(() => loadServerConfig({ ...noEnv, NODE_ENV: 'production' })).toThrow(smtpMessage);
      expect(() => loadServerConfig({ ...noEnv, NODE_ENV: 'production', SMTP_HOST: 'smtp.example.com' })).not.toThrow();
    });

    it('is required when NODE_ENV is unset', () => {
      expect(() => loadServerConfig(noEnv)).toThrow(smtpMessage);
      expect(() => loadServerConfig({ ...noEnv, SMTP_HOST: 'smtp.example.com' })).not.toThrow();
    });

    it('is optional in development', () => {
      expect(() => loadServerConfig({ ...noEnv, NODE_ENV: 'development' })).not.toThrow();
    });

    it.each([undefined, 'production', 'development'])('is not needed with MAIL_MODE=off (NODE_ENV=%s)', (nodeEnv) => {
      expect(() => loadServerConfig({ ...noEnv, NODE_ENV: nodeEnv, MAIL_MODE: 'off' })).not.toThrow();
    });
  });

  describe('NODE_ENV', () => {
    it('rejects an unknown value', () => {
      const run = () => loadServerConfig({ ...base, NODE_ENV: 'staging' });
      expect(run).toThrow(ConfigError);
      expect(run).toThrow('NODE_ENV must be one of: production, development, test (got "staging").');
    });

    it('refuses test outside the test suites', () => {
      const run = () => loadServerConfig({ ...base, NODE_ENV: 'test' });
      expect(run).toThrow(ConfigError);
      expect(run).toThrow(/NODE_ENV=test is only for the test suites and turns off rate limits/);
    });

    it('allows test under Vitest or the E2E server', () => {
      expect(() => loadServerConfig({ ...base, NODE_ENV: 'test', VITEST: 'true' })).not.toThrow();
      expect(() => loadServerConfig({ ...base, NODE_ENV: 'test', E2E_LISTEN: 'true' })).not.toThrow();
      expect(() => loadServerConfig({ ...base, NODE_ENV: 'test', E2E_LISTEN: 'false' })).toThrow(ConfigError);
    });

    it('allows production and development', () => {
      expect(() => loadServerConfig({ ...base, ...siteUrls, ...official, NODE_ENV: 'production', SMTP_HOST: 'h' })).not.toThrow();
      expect(() => loadServerConfig({ ...base, NODE_ENV: 'development' })).not.toThrow();
    });
  });

  it('requires an absolute MEDIA_DIR for local media', () => {
    expect(() => loadServerConfig({ ...base, MEDIA_STORAGE: 'local' })).toThrow(/MEDIA_DIR is not set/);
    expect(() => loadServerConfig({ ...base, MEDIA_STORAGE: 'local', MEDIA_DIR: 'relative/media' })).toThrow(
      /MEDIA_DIR must be an absolute path/,
    );
    const dir = path.resolve('media-test');
    expect(loadServerConfig({ ...base, MEDIA_STORAGE: 'local', MEDIA_DIR: dir }).media).toBe('local');
  });

  it('rejects a half-set Google pair', () => {
    expect(() => loadServerConfig({ ...base, GOOGLE_CLIENT_ID: 'id' })).toThrow(/GOOGLE_CLIENT_SECRET is not set/);
    expect(() => loadServerConfig({ ...base, GOOGLE_CLIENT_SECRET: 's' })).toThrow(/GOOGLE_CLIENT_ID is not set/);
  });

  it('rejects DATABASE_SSL=false together with DATABASE_SSL_CA', () => {
    expect(() =>
      loadServerConfig({ ...base, DATABASE_SSL: 'false', DATABASE_SSL_CA: '/etc/ssl/ca.pem' }),
    ).toThrow(ConfigError);
  });

  it('stores the result for getServerConfig', () => {
    const c = loadServerConfig({ ...siteUrls, BILLING: 'off', MAIL_MODE: 'off' });
    expect(getServerConfig()).toBe(c);
  });
});

describe('OPERATOR', () => {
  const independentProd = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    NODE_ENV: 'production',
    SMTP_HOST: 'smtp.example.com',
    ...siteUrls,
  };

  it('is independent when unset or blank', () => {
    expect(loadServerConfig(base).operator).toBe('independent');
    expect(loadServerConfig({ ...base, OPERATOR: ' ' }).operator).toBe('independent');
    expect(loadServerConfig({ ...base, OPERATOR: 'official' }).operator).toBe('official');
  });

  it('rejects an unknown value', () => {
    const run = () => loadServerConfig({ ...base, OPERATOR: 'bogus' });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow('OPERATOR must be one of: official, independent (got "bogus").');
  });

  it('reads the name and links when independent', () => {
    const c = loadServerConfig({
      ...base,
      OPERATOR_NAME: ' Example Garden Club ',
      OPERATOR_TERMS_URL: 'https://example.com/terms',
      OPERATOR_PRIVACY_URL: 'http://example.com/privacy',
    });
    expect(c).toMatchObject({
      operatorName: 'Example Garden Club',
      operatorTermsUrl: 'https://example.com/terms',
      operatorPrivacyUrl: 'http://example.com/privacy',
    });
    expect(loadServerConfig({ ...base, OPERATOR_NAME: 'Example' })).toMatchObject({
      operatorName: 'Example',
      operatorTermsUrl: null,
      operatorPrivacyUrl: null,
    });
  });

  it.each(['OPERATOR_TERMS_URL', 'OPERATOR_PRIVACY_URL'])('requires OPERATOR_NAME when %s is set', (key) => {
    expect(() => loadServerConfig({ ...base, [key]: 'https://example.com/x' })).toThrow(
      'OPERATOR_NAME is not set. Set it to the name shown with your terms and privacy links, or leave OPERATOR_TERMS_URL and OPERATOR_PRIVACY_URL blank.',
    );
  });

  it.each(['OPERATOR_TERMS_URL', 'OPERATOR_PRIVACY_URL'])('rejects a non-http %s without echoing it', (key) => {
    const run = () => loadServerConfig({ ...base, OPERATOR_NAME: 'Example', [key]: 'ftp://secret-looking-value' });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(`${key} must be an http(s) URL.`);
    expect(run).toThrow(expect.objectContaining({ message: expect.not.stringContaining('secret-looking-value') }));
  });

  it('ignores the operator fields when official', () => {
    const c = loadServerConfig({
      ...base,
      OPERATOR: 'official',
      OPERATOR_NAME: 'Example',
      OPERATOR_TERMS_URL: 'https://example.com/terms',
      OPERATOR_PRIVACY_URL: 'https://example.com/privacy',
    });
    expect(c).toMatchObject({ operatorName: null, operatorTermsUrl: null, operatorPrivacyUrl: null });
    expect(() => loadServerConfig({ ...base, OPERATOR: 'official', OPERATOR_TERMS_URL: 'not a url' })).not.toThrow();
    expect(loadServerConfig({ ...base, OPERATOR: 'official', OPERATOR_TERMS_URL: 'not a url' }).operatorTermsUrl).toBeNull();
  });

  describe('vernal.garden URLs', () => {
    const message =
      "OPERATOR is not official, but this server's URL is on vernal.garden. Set OPERATOR=official in vernal.garden's production config.";

    it.each([
      ['FRONTEND_URL', 'https://vernal.garden'],
      ['APP_URL', 'https://app.vernal.garden'],
      ['FRONTEND_URL', 'https://staging.app.vernal.garden/'],
    ])('rejects %s=%s without official, in every NODE_ENV', (key, value) => {
      for (const nodeEnv of ['production', 'development']) {
        expect(() =>
          loadServerConfig({ ...independentProd, NODE_ENV: nodeEnv, SMTP_FROM: 'A <a@example.com>', [key]: value }),
        ).toThrow(message);
      }
    });

    it('accepts them when official', () => {
      expect(() =>
        loadServerConfig({ ...independentProd, ...official, FRONTEND_URL: 'https://vernal.garden', APP_URL: 'https://app.vernal.garden' }),
      ).not.toThrow();
    });

    it('does not mistake look-alike hosts for vernal.garden', () => {
      expect(() =>
        loadServerConfig({
          ...independentProd,
          SMTP_FROM: 'A <a@example.com>',
          FRONTEND_URL: 'https://notvernal.garden',
          APP_URL: 'https://vernal.garden.example.com',
        }),
      ).not.toThrow();
    });
  });

  describe('SMTP_FROM rule', () => {
    const message =
      'SMTP_FROM is not set. Set it to the sender your email goes out as, for example: Your Garden <noreply@example.com>.';

    it('is required in production when independent and mail is smtp', () => {
      expect(() => loadServerConfig(independentProd)).toThrow(message);
      expect(() => loadServerConfig({ ...independentProd, SMTP_FROM: '  ' })).toThrow(message);
      expect(() => loadServerConfig({ ...independentProd, SMTP_FROM: 'Garden <a@example.com>' })).not.toThrow();
    });

    it('is not required in development', () => {
      expect(() => loadServerConfig({ ...independentProd, NODE_ENV: 'development' })).not.toThrow();
    });

    it('is not required when official or with MAIL_MODE=off', () => {
      expect(() => loadServerConfig({ ...independentProd, ...official })).not.toThrow();
      expect(() => loadServerConfig({ ...independentProd, MAIL_MODE: 'off' })).not.toThrow();
    });
  });

  it('isOfficialOperator reflects the loaded config', () => {
    loadServerConfig({ ...base, OPERATOR: 'official' });
    expect(isOfficialOperator()).toBe(true);
    loadServerConfig(base);
    expect(isOfficialOperator()).toBe(false);
  });
});

describe('public URLs', () => {
  const prod = { STRIPE_SECRET_KEY: 'sk_test_x', NODE_ENV: 'production', SMTP_HOST: 'smtp.example.com', ...siteUrls, ...official };

  it.each(['FRONTEND_URL', 'APP_URL'])('requires %s outside development and test', (key) => {
    expect(() => loadServerConfig({ ...prod, [key]: undefined })).toThrow(`${key} is not set`);
    expect(() => loadServerConfig({ ...prod, [key]: '  ' })).toThrow(`${key} is not set`);
    expect(() => loadServerConfig({ ...prod, [key]: 'ftp://app.example.com' })).toThrow(`${key} must be an http(s) URL`);
    expect(() => loadServerConfig({ ...prod, [key]: 'not a url' })).toThrow(`${key} must be an http(s) URL`);
  });

  it('never echoes the value', () => {
    expect(() => loadServerConfig({ ...prod, APP_URL: 'secret-looking-value' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret-looking-value') }),
    );
  });

  it('accepts http and https URLs', () => {
    expect(() => loadServerConfig(prod)).not.toThrow();
    expect(() => loadServerConfig({ ...prod, APP_URL: 'http://localhost:3000' })).not.toThrow();
  });

  it('counts unset NODE_ENV as production', () => {
    expect(() => loadServerConfig({ ...prod, NODE_ENV: undefined, FRONTEND_URL: undefined })).toThrow('FRONTEND_URL is not set');
  });

  it('does not require them in development', () => {
    expect(() => loadServerConfig(base)).not.toThrow();
  });
});

describe('isLocalEnv', () => {
  it('is true only for development and test', () => {
    expect(isLocalEnv({ NODE_ENV: 'development' })).toBe(true);
    expect(isLocalEnv({ NODE_ENV: 'test' })).toBe(true);
    expect(isLocalEnv({ NODE_ENV: ' development ' })).toBe(true);
  });

  it('is false for production, unset, blank and unknown values', () => {
    expect(isLocalEnv({ NODE_ENV: 'production' })).toBe(false);
    expect(isLocalEnv({})).toBe(false);
    expect(isLocalEnv({ NODE_ENV: '  ' })).toBe(false);
    expect(isLocalEnv({ NODE_ENV: 'staging' })).toBe(false);
    expect(isLocalEnv({ NODE_ENV: 'Development' })).toBe(false);
  });

  it('reads process.env by default', () => {
    expect(isLocalEnv()).toBe(true); // Vitest runs with NODE_ENV=test
  });
});

describe('secureCookies', () => {
  it('follows the FRONTEND_URL scheme', () => {
    expect(secureCookies({ FRONTEND_URL: 'https://vernal.garden' })).toBe(true);
    expect(secureCookies({ FRONTEND_URL: 'http://192.168.1.5', NODE_ENV: 'production' })).toBe(false);
    expect(secureCookies({ FRONTEND_URL: 'http://localhost:5173' })).toBe(false);
  });

  it('fails closed on an unparseable FRONTEND_URL', () => {
    expect(secureCookies({ FRONTEND_URL: 'not a url', NODE_ENV: 'development' })).toBe(true);
  });

  it('without FRONTEND_URL, secure unless NODE_ENV is development or test', () => {
    expect(secureCookies({ NODE_ENV: 'production' })).toBe(true);
    expect(secureCookies({})).toBe(true);
    expect(secureCookies({ NODE_ENV: 'development' })).toBe(false);
  });
});

describe('BETA_APPLICATIONS_CLOSE_AT', () => {
  it('defaults to 2027-01-01 Pacific, and treats blank as unset', () => {
    expect(loadServerConfig(base).betaApplicationsCloseAt.toISOString()).toBe('2027-01-01T08:00:00.000Z');
    expect(loadServerConfig({ ...base, BETA_APPLICATIONS_CLOSE_AT: '  ' }).betaApplicationsCloseAt.toISOString()).toBe(
      '2027-01-01T08:00:00.000Z',
    );
  });

  it('reads a date with an offset', () => {
    const cfg = loadServerConfig({ ...base, BETA_APPLICATIONS_CLOSE_AT: '2026-12-01T00:00:00Z' });
    expect(cfg.betaApplicationsCloseAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it.each(['1', 'soonish 12', 'Dec 1', '2027-01-01T00:00:00', '2027-01-01', '2026-02-31T00:00:00Z'])(
    'rejects %s',
    (value) => {
      const run = () => loadServerConfig({ ...base, BETA_APPLICATIONS_CLOSE_AT: value });
      expect(run).toThrow(ConfigError);
      expect(run).toThrow('BETA_APPLICATIONS_CLOSE_AT must be an ISO 8601');
    },
  );

  it('rejects an unparseable value, naming the variable but not echoing it', () => {
    const run = () => loadServerConfig({ ...base, BETA_APPLICATIONS_CLOSE_AT: 'soonish' });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow('BETA_APPLICATIONS_CLOSE_AT');
    expect(run).not.toThrow(/soonish/);
  });
});

describe('BETA_ENDS_AT', () => {
  it('defaults to the end of 2027-01-29 Pacific, and treats blank as unset', () => {
    expect(loadServerConfig(base).betaEndsAt.toISOString()).toBe('2027-01-30T08:00:00.000Z');
    expect(loadServerConfig({ ...base, BETA_ENDS_AT: '  ' }).betaEndsAt.toISOString()).toBe('2027-01-30T08:00:00.000Z');
  });

  it('reads a date with an offset', () => {
    const cfg = loadServerConfig({ ...base, BETA_ENDS_AT: '2027-02-01T00:00:00Z' });
    expect(cfg.betaEndsAt.toISOString()).toBe('2027-02-01T00:00:00.000Z');
  });

  it.each(['1', 'Jan 30', '2027-01-30T00:00:00', '2027-01-30', '2026-02-31T00:00:00Z'])('rejects %s', (value) => {
    const run = () => loadServerConfig({ ...base, BETA_ENDS_AT: value });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow('BETA_ENDS_AT must be an ISO 8601');
  });

  it('rejects an unparseable value, naming the variable but not echoing it', () => {
    const run = () => loadServerConfig({ ...base, BETA_ENDS_AT: 'soonish' });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow('BETA_ENDS_AT');
    expect(run).not.toThrow(/soonish/);
  });
});

describe('BETA_RECORDS_RETENTION_DAYS', () => {
  it('is null when unset or blank', () => {
    expect(loadServerConfig(base).betaRecordsRetentionDays).toBeNull();
    expect(loadServerConfig({ ...base, BETA_RECORDS_RETENTION_DAYS: '' }).betaRecordsRetentionDays).toBeNull();
    expect(loadServerConfig({ ...base, BETA_RECORDS_RETENTION_DAYS: '  ' }).betaRecordsRetentionDays).toBeNull();
  });

  it('reads a whole number of days', () => {
    expect(loadServerConfig({ ...base, BETA_RECORDS_RETENTION_DAYS: '30' }).betaRecordsRetentionDays).toBe(30);
  });

  it.each(['0', '-1', '3.5', 'thirty', '1e2'])('rejects %s without echoing it', (value) => {
    const run = () => loadServerConfig({ ...base, BETA_RECORDS_RETENTION_DAYS: value });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow('BETA_RECORDS_RETENTION_DAYS must be a whole number');
  });
});

describe('LIFETIME_STATE_ASK_FROM', () => {
  it('reads a date with an offset', () => {
    const cfg = loadServerConfig({ ...base, LIFETIME_STATE_ASK_FROM: '2027-01-20T00:00:00Z' });
    expect(cfg.lifetimeStateAskFrom.toISOString()).toBe('2027-01-20T00:00:00.000Z');
  });

  it.each(['tomorrow', '2027-02-30T00:00:00-08:00'])('rejects %s, naming the variable but not echoing it', (value) => {
    const run = () => loadServerConfig({ ...base, LIFETIME_STATE_ASK_FROM: value });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow('LIFETIME_STATE_ASK_FROM must be an ISO 8601');
    expect(run).not.toThrow(value);
  });
});

describe('LIFETIME_GRANT_APPLIED_AT', () => {
  it('is null when unset or blank', () => {
    expect(loadServerConfig(base).lifetimeGrantAppliedAt).toBeNull();
    expect(loadServerConfig({ ...base, LIFETIME_GRANT_APPLIED_AT: '  ' }).lifetimeGrantAppliedAt).toBeNull();
  });

  it('reads a date with an offset', () => {
    const cfg = loadServerConfig({ ...base, LIFETIME_GRANT_APPLIED_AT: '2027-02-01T00:00:00-08:00' });
    expect(cfg.lifetimeGrantAppliedAt?.toISOString()).toBe('2027-02-01T08:00:00.000Z');
  });

  it.each(['tomorrow', '2027-02-30T00:00:00-08:00'])('rejects %s, naming the variable but not echoing it', (value) => {
    const run = () => loadServerConfig({ ...base, LIFETIME_GRANT_APPLIED_AT: value });
    expect(run).toThrow(ConfigError);
    expect(run).toThrow('LIFETIME_GRANT_APPLIED_AT must be an ISO 8601');
    expect(run).not.toThrow(value);
  });
});

describe('CHECKOUT', () => {
  it('is closed when unset and official, open when unset and independent', () => {
    expect(loadServerConfig({ ...base, OPERATOR: 'official' }).checkout).toBe('closed');
    expect(loadServerConfig({ ...base, OPERATOR: 'independent' }).checkout).toBe('open');
  });

  it.each(['official', 'independent'])('open and closed override the default for %s', (operator) => {
    const env = { ...base, OPERATOR: operator };
    expect(loadServerConfig({ ...env, CHECKOUT: 'open' }).checkout).toBe('open');
    expect(loadServerConfig({ ...env, CHECKOUT: 'closed' }).checkout).toBe('closed');
  });

  it('throws on a bad value and names the variable', () => {
    expect(() => loadServerConfig({ ...base, CHECKOUT: 'yes' })).toThrow('CHECKOUT must be one of: open, closed');
  });
});

describe('CHECKOUT_PROMO_CODES', () => {
  it('is off when unset and on when set to on', () => {
    expect(loadServerConfig(base).promoCodes).toBe(false);
    expect(loadServerConfig({ ...base, CHECKOUT_PROMO_CODES: 'on' }).promoCodes).toBe(true);
    expect(loadServerConfig({ ...base, CHECKOUT_PROMO_CODES: 'off' }).promoCodes).toBe(false);
  });

  it('throws on a bad value and names the variable', () => {
    expect(() => loadServerConfig({ ...base, CHECKOUT_PROMO_CODES: 'true' })).toThrow(
      'CHECKOUT_PROMO_CODES must be one of: on, off',
    );
  });
});

describe('setServerConfigForTests', () => {
  it('replaces the loaded config', () => {
    const custom: ServerConfig = {
      billing: 'off',
      mail: 'off',
      media: 'local',
      googleSignIn: true,
      weather: true,
      operator: 'official',
      operatorName: null,
      operatorTermsUrl: null,
      operatorPrivacyUrl: null,
      checkout: 'closed',
      promoCodes: true,
      sowingReminders: true,
      betaApplicationsCloseAt: new Date(0),
      betaEndsAt: new Date(0),
      betaRecordsRetentionDays: null,
      lifetimeStateAskFrom: new Date(0),
      lifetimeGrantAppliedAt: null,
    };
    setServerConfigForTests(custom);
    expect(getServerConfig()).toBe(custom);
  });
});

describe('SENTRY_CLIENT_DSN', () => {
  const dsn = 'https://abc123@o1.ingest.us.sentry.io/4511';

  it('leaves the relay off when unset or blank', () => {
    expect(loadServerConfig(base).sentryRelay).toBeUndefined();
    expect(loadServerConfig({ ...base, SENTRY_CLIENT_DSN: '  ' }).sentryRelay).toBeUndefined();
  });

  it('parses host, project id and public key', () => {
    expect(loadServerConfig({ ...base, SENTRY_CLIENT_DSN: dsn }).sentryRelay).toEqual({
      host: 'o1.ingest.us.sentry.io',
      projectId: '4511',
      publicKey: 'abc123',
    });
  });

  it.each([
    ['http scheme', 'http://abc123@o1.ingest.us.sentry.io/4511'],
    ['no public key', 'https://o1.ingest.us.sentry.io/4511'],
    ['no project id', 'https://abc123@o1.ingest.us.sentry.io/'],
    ['non-numeric project id', 'https://abc123@o1.ingest.us.sentry.io/abc'],
    ['not a URL', 'abc123-not-a-dsn'],
  ])('refuses a DSN with %s, without echoing it', (_label, value) => {
    expect(() => loadServerConfig({ ...base, SENTRY_CLIENT_DSN: value })).toThrow(ConfigError);
    try {
      loadServerConfig({ ...base, SENTRY_CLIENT_DSN: value });
    } catch (err) {
      expect((err as Error).message).toContain('SENTRY_CLIENT_DSN');
      expect((err as Error).message).not.toContain(value);
    }
  });
});

describe('parseSentryDsn', () => {
  it('accepts a trailing slash after the project id', () => {
    expect(parseSentryDsn('https://k@sentry.example.com/12/')).toEqual({
      host: 'sentry.example.com',
      projectId: '12',
      publicKey: 'k',
    });
  });

  it('returns null for anything else', () => {
    expect(parseSentryDsn('https://k@sentry.example.com/12/extra')).toBeNull();
    expect(parseSentryDsn('')).toBeNull();
  });
});
