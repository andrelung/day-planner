import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { env } from './lib/env.js';
import { attachSession } from './lib/auth.js';
import { prisma } from './lib/prisma.js';
import { authRouter } from './routes/auth.js';
import { meRouter } from './routes/me.js';
import { settingsRouter } from './routes/settings.js';
import { tasksRouter } from './routes/tasks.js';
import { calendarRouter } from './routes/calendar.js';
import { workloadRouter } from './routes/workload.js';
import { pendingActionsRouter } from './routes/pendingActions.js';
import { diagnosticsRouter } from './routes/diagnostics.js';
import { ProviderNotConfiguredError } from './providers/asana.js';
import { ProviderNotConnectedError } from './lib/tokens.js';
import { ProviderApiError } from './lib/providerApiError.js';
import { startPendingActionWorker } from './lib/pendingActionQueue.js';
import { log, serializeError } from './lib/serverLog.js';

// Anything that still slips through as an unhandled rejection or exception
// is recorded in the server log before the process exits, so the cause of a
// restart is still on disk after Docker has restarted the container. The
// exit itself is kept deliberately: after an unknown failure the process
// state can't be trusted, and `restart: unless-stopped` brings it back.
process.on('unhandledRejection', (reason) => {
  log.error('unhandledRejection, exiting', { error: serializeError(reason) });
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  log.error('uncaughtException, exiting', { error: serializeError(err) });
  process.exit(1);
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.disable('x-powered-by');
app.use(express.json());
app.use(cookieParser());
app.use(attachSession);

app.get('/healthz', (_req, res) => res.status(200).send('ok'));

// One log line per API/auth request once it ends. Static assets, /healthz
// and the /api/version poll are left out — they'd be most of the volume
// and say nothing about how the app is being used. Only the path is
// logged, never the query string: OAuth callbacks carry the authorization
// code there. `close` covers the SSE task stream and aborted requests,
// which never emit `finish`.
app.use((req, res, next) => {
  const urlPath = req.originalUrl.split('?')[0];
  if (!(urlPath.startsWith('/api/') || urlPath.startsWith('/auth/')) || urlPath === '/api/version') {
    next();
    return;
  }
  const start = process.hrtime.bigint();
  let logged = false;
  const done = () => {
    if (logged) return;
    logged = true;
    log.info('request', {
      method: req.method,
      path: urlPath,
      status: res.statusCode,
      durationMs: Math.round(Number(process.hrtime.bigint() - start) / 1e6),
      userId: req.userId,
      aborted: !res.writableFinished || undefined,
    });
  };
  res.on('finish', done);
  res.on('close', done);
  next();
});

// Every /api/* response is a live read (tasks, calendar, workload, ...) that
// must reflect what actually changed server-side since the last call — none
// of it is meant to be cached at any layer. Without this, an iOS standalone
// PWA in particular is known to serve a GET response straight from
// WKWebView's in-memory cache with no real network round-trip when nothing
// tells it not to, which previously meant e.g. a task deleted in Asana
// while the app was backgrounded (to open the task there) could still show
// its stale Triage card after coming back — refreshTasks()'s GET /api/tasks
// would silently return the same pre-deletion snapshot. Set once here for
// every API route rather than per-route, matching the client's blanket
// `cache: 'no-store'` in api.ts.
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Unauthenticated and cheap on purpose — the client polls this (see
// store.svelte's checkForUpdate) to notice a long-open session is running
// against an older build than what's actually deployed now, and prompt for
// a reload. No auth gate needed since a git commit hash isn't sensitive.
app.get('/api/version', (_req, res) => {
  res.json({ commit: env.GIT_COMMIT, dirty: env.GIT_DIRTY, buildId: env.BUILD_ID });
});

app.use('/auth', authRouter);
app.use('/api/me', meRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/tasks', tasksRouter);
app.use('/api/calendar', calendarRouter);
app.use('/api/workload', workloadRouter);
app.use('/api/pending-actions', pendingActionsRouter);
app.use('/api/diagnostics', diagnosticsRouter);

// Serve the built Svelte app and fall back to index.html for any
// non-API route (single-page app, no server-side routing needed).
const clientDist = path.join(__dirname, '../public');
app.use(express.static(clientDist));
app.get(/^(?!\/api|\/auth|\/healthz).*/, (_req, res) => {
  res.sendFile(path.join(clientDist, 'index.html'));
});

app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const where = { method: req.method, path: req.originalUrl.split('?')[0], userId: req.userId };
  if (err instanceof ProviderNotConnectedError) {
    res.status(409).json({ error: err.message });
    return;
  }
  if (err instanceof ProviderNotConfiguredError) {
    res.status(503).json({ error: err.message });
    return;
  }
  // A provider said no — pass on *what* it said rather than a blanket
  // 500. The full response body is still logged here; only the readable
  // part reaches the client (see ProviderApiError.userMessage).
  if (err instanceof ProviderApiError) {
    log.warn('provider API error', { ...where, status: err.httpStatus, error: err.message });
    res.status(err.httpStatus).json({ error: err.userMessage });
    return;
  }
  log.error('unhandled route error', { ...where, error: serializeError(err) });
  res.status(500).json({ error: 'Internal server error' });
});

startPendingActionWorker();

// Prisma otherwise connects lazily, on whichever query happens to run
// first — meaning that cost lands on a real user's first request instead
// of here. Confirmed live: a boot's first-ever request (three routes
// hitting the DB concurrently — see settings.ts's own comment) took
// several seconds longer than every one after it, consistent with paying
// for connection setup right then. Non-fatal if it fails — Postgres not
// being up yet just means every future query fails until the DB comes up
// on its own, exactly as it would have without this.
prisma
  .$connect()
  .catch((err) => log.warn('Prisma eager connect failed (will retry lazily per-query)', { error: serializeError(err) }));

app.listen(env.PORT, () => {
  log.info('day-planner server listening', { port: env.PORT, commit: env.GIT_COMMIT, dirty: env.GIT_DIRTY, buildId: env.BUILD_ID });
});
