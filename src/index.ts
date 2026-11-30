import './instrument';
import './loadConfig';
import express, { Application } from 'express';
import * as Sentry from '@sentry/node';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import cron from 'node-cron';
import { logger } from './lib/logger';
import { runNightlyJob } from './jobs/nightly';
import { startOwnerDigestCron } from './lib/ownerDigest';
import { healthRouter } from './routes/health';
import { authRouter } from './routes/auth';
import catalogueRouter from './routes/catalogue';
import gardensRouter from './routes/gardens';
import { plantingsNestedRouter, gardenPlantingsRouter, plantingsFlatRouter } from './routes/plantings';
import { soilNestedRouter, soilFlatRouter } from './routes/soil';
import { amendmentsNestedRouter, amendmentsFlatRouter } from './routes/amendments';
import meRouter from './routes/me';
import seedsRouter from './routes/seeds';
import correctionsRouter from './routes/corrections';
import weatherRouter from './routes/weather';
import subscriptionRouter from './routes/subscription';
import { handleStripeWebhook } from './routes/stripeWebhook';
import adminRouter from './routes/admin';
import eventsRouter from './routes/events';
import feedbackRouter from './routes/feedback';
import plantingGuideRouter from './routes/plantingGuide';
import harvestsRouter from './routes/harvests';
import mediaRouter from './routes/media';
import microFeedbackRouter from './routes/microFeedback';
import metricsRouter from './routes/metrics';
import notificationsRouter from './routes/notifications';
import configRouter from './routes/config';
import { ConfigError, getServerConfig } from './lib/serverConfig';
import { dbSslMode } from './lib/dbSsl';
import { storage } from './lib/storage';
import { db } from './lib/db';
import { canonicalTimeZones } from './lib/season';
import { sessionMiddleware } from './middleware/session';
import { timeZoneMiddleware } from './middleware/timeZone';
import { makeSameOriginGuard } from './middleware/sameOrigin';
import { blockWhilePendingDeletion } from './middleware/pendingDeletion';
import { termsGate } from './middleware/betaTerms';
import { trackBetaActivity } from './middleware/betaActivity';
import { dbBackpressure } from './middleware/dbBackpressure';
import { apiLimiters } from './middleware/rateLimiters';
import { sentryRelayRouter } from './routes/sentryRelay';
import { requestMetricsMiddleware } from './lib/requestMetrics';
import { initPassport, passport } from './lib/oauth/index';

// ── App setup ─────────────────────────────────────────────────────────────────

const app: Application = express();

// Behind Nginx (Phase 04). Nginx appends the client IP via
// $proxy_add_x_forwarded_for; trust exactly one hop so req.ip is the real
// client and rate limiters key per-IP. Port 3000 is firewalled (ufw) —
// the header cannot reach Express except through Nginx. (VULN-5 pattern.)
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;
const FRONTEND_URL = process.env.FRONTEND_URL ?? 'http://localhost:5173';
// The browser origins this API serves: CORS and the cross-site guard share it.
const ALLOWED_ORIGINS = [FRONTEND_URL];

// ── Security ─────────────────────────────────────────────────────────────────
// This server returns JSON only — it never serves HTML, so there's nothing for
// a CSP to allow. Deny every fetch directive; this also blocks XSS payloads
// from doing anything useful if one ever gets reflected into an error body.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'none'"],
        styleSrc: ["'none'"],
        imgSrc: ["'none'"],
        connectSrc: ["'self'"],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
  }),
);
app.use(
  cors({
    origin: ALLOWED_ORIGINS,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }),
);

// Request timing for the admin System page — ahead of the Stripe webhook so
// every /api route is covered.
app.use(requestMetricsMiddleware);

// Refuses cross-site state-changing requests (login CSRF). Ahead of everything
// that reads a body or a session; the Stripe webhook is exempt by path.
app.use('/api', makeSameOriginGuard(ALLOWED_ORIGINS));

// ── Stripe webhook ───────────────────────────────────────────────────────────
// Must be mounted before express.json() — Stripe signature verification
// requires the raw, unparsed request body.
// Mounted only when billing is on. The check runs per request so the server
// config stays the single source of truth (and tests can flip it); with billing
// off the request falls through to the /api 404 backstop.
app.post(
  '/api/webhooks/stripe',
  (_req, _res, next) => (getServerConfig().billing === 'stripe' ? next() : next('route')),
  // inflate: false — Stripe sends plain bodies; this route is unauthenticated and
  // mounted ahead of the /api limiters (GHSA-27r3-jxmh-p828).
  express.raw({ type: 'application/json', inflate: false }),
  handleStripeWebhook,
);

// ── Body parsing ─────────────────────────────────────────────────────────────
// 64kb covers every real payload — the largest is a 2,000-point freeform bed
// (~38kb worst case) — and keeps one request from making the server parse
// megabytes of JSON.
// inflate: false — no client sends compressed bodies, and body-parser < 2.4.0
// has a DoS in its decompression path (GHSA-27r3-jxmh-p828). Revisit after the
// 2026-11-05 upgrade.
app.use(express.json({ limit: '64kb', inflate: false }));
app.use(express.urlencoded({ extended: false, limit: '64kb', inflate: false }));
app.use(cookieParser());
// Before the session lookup: /health never touches sessions, and its own DB
// check is cached (see routes/health.ts).
app.use('/health', healthRouter);
// Global limits and load shedding run before the session lookup so a flood
// never reaches the database. /health (mounted outside /api) and the Stripe
// webhook (registered above) are not affected.
app.use('/api', apiLimiters);
// The browser's Sentry envelopes. Behind the global per-IP limit, but ahead of
// load shedding and the session lookup: no database, and errors happen before
// anyone logs in.
app.use('/api/relay', sentryRelayRouter);
app.use('/api', dbBackpressure);
app.use(sessionMiddleware);
app.use(timeZoneMiddleware);
app.use('/api', blockWhilePendingDeletion);
app.use('/api', termsGate);
// After both gates, so a refused write is never counted.
app.use('/api', trackBetaActivity);
initPassport();
app.use(passport.initialize());

// ── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/auth', authRouter);
app.use('/api/catalogue', catalogueRouter);
app.use('/api/gardens/:gardenId/beds/:bedId/plantings', plantingsNestedRouter);
app.use('/api/gardens/:gardenId/plantings', gardenPlantingsRouter);
app.use('/api/gardens/:gardenId/soil-readings', soilNestedRouter);
app.use('/api/gardens/:gardenId/amendments', amendmentsNestedRouter);
app.use('/api/gardens', gardensRouter);
app.use('/api/plantings', plantingsFlatRouter);
app.use('/api/soil-readings', soilFlatRouter);
app.use('/api/amendments', amendmentsFlatRouter);
app.use('/api/me', meRouter);
app.use('/api/seeds', seedsRouter);
app.use('/api/corrections', correctionsRouter);
app.use('/api/weather', weatherRouter);
app.use('/api/subscription', subscriptionRouter);
app.use('/api/admin', adminRouter);
app.use('/api/events', eventsRouter);
app.use('/api/feedback', feedbackRouter);
app.use('/api/planting-guide', plantingGuideRouter);
app.use('/api/harvests', harvestsRouter);
app.use('/api/media', mediaRouter);
app.use('/api/micro-feedback', microFeedbackRouter);
app.use('/api/metrics', metricsRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/config', configRouter);
// JSON 404 backstop for any unmatched /api path:
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// The only error handler. logger.error reports to Sentry, so Sentry's own
// Express handler is not installed (it would report every error twice).
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // body-parser tags an over-limit body with type 'entity.too.large'; that is a
  // client error, not a server fault.
  if ((err as Error & { type?: string }).type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large.' });
  }
  // Other client errors body-parser raises (malformed JSON, bad charset) carry
  // a 4xx status and expose: true; answer with it and keep them out of Sentry.
  const { status, expose } = err as Error & { status?: number; expose?: boolean };
  if (expose === true && typeof status === 'number' && status >= 400 && status < 500) {
    return res.status(status).json({ error: 'Bad request' });
  }
  logger.error('Unhandled error', err);
  res.status(500).json({ error: 'Internal server error' });
});

// Warns about zones a user can store that this database's AT TIME ZONE rejects
// (its tzdata may differ from the runtime's). Such a zone needs an entry in
// ZONE_ALIASES; until then the nightly job reads it as Pacific.
async function checkTimeZones(): Promise<void> {
  try {
    const { rows } = await db.query<{ name: string }>(
      `SELECT z.name FROM unnest($1::text[]) AS z(name)
       WHERE NOT EXISTS (SELECT 1 FROM pg_timezone_names t WHERE t.name = z.name)
       ORDER BY z.name`,
      [canonicalTimeZones()],
    );
    if (rows.length > 0) {
      logger.warn('Time zones unknown to the database', { zones: rows.map((r) => r.name) });
    }
  } catch (err) {
    logger.warn('Time zone startup check failed', { error: String(err) });
  }
}

// ── Start ────────────────────────────────────────────────────────────────────
// E2E_LISTEN is the one exception to "never listen under NODE_ENV=test": the
// Playwright suite needs a real bound server (unlike Vitest/supertest, which
// import `app` in-process) while still getting test-mode DB/rate-limit behavior.
if (process.env.NODE_ENV !== 'test' || process.env.E2E_LISTEN === 'true') {
  // Storage is checked before listening: an unusable MEDIA_DIR stops the process.
  storage()
    .checkReady()
    .then(() => {
      const cfg = getServerConfig();
      console.log(
        `[config] billing=${cfg.billing} mail=${cfg.mail} media=${cfg.media} ` +
          `google=${cfg.googleSignIn ? 'on' : 'off'} weather=${cfg.weather ? 'on' : 'off'} ` +
          `relay=${cfg.sentryRelay ? 'on' : 'off'} reminders=${cfg.sowingReminders ? 'on' : 'off'} ` +
          `db_tls=${dbSslMode()}`,
      );

      app.listen(PORT, () => {
        logger.info(`API running → http://localhost:${PORT}`);
        logger.info(`Environment: ${process.env.NODE_ENV ?? 'production (NODE_ENV unset)'}`);
        // Only once storage is ready and the server is listening.
        startOwnerDigestCron();
        void checkTimeZones();
      });
    })
    .catch((err: unknown) => {
      if (err instanceof ConfigError) {
        console.error(err.message);
        process.exit(1);
      }
      logger.error('Storage startup check failed', err);
      void Sentry.flush(2000).finally(() => process.exit(1));
    });

  cron.schedule('0 3 * * *', () => {
    console.log('[nightly] job starting');
    // Task failures are recorded and reported inside the run; this catches crashes.
    runNightlyJob().catch((err) => logger.error('[nightly] job crashed', err));
  });
  console.log('[vernal] Nightly job scheduled at 03:00 UTC');

  // logger.error captures to Sentry; flush before exiting so the event is sent.
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', err);
    void Sentry.flush(2000).finally(() => process.exit(1));
  });

  process.on('unhandledRejection', (reason) => {
    // Passed through as is: Sentry's own rejection handler captures it too, and
    // only the same value is recognised as a duplicate (a wrapped copy is not).
    logger.error('Unhandled promise rejection', reason);
    void Sentry.flush(2000).finally(() => process.exit(1));
  });
}

export default app;
