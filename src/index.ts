import express from 'express';
import type { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { config } from './config/index.js';
import { closeDatabase, initDatabase, query } from './database/connection.js';
import { newerDatabaseText, newerMigrationsIfItSays } from './database/newer-database.js';
import { verificarRolSujetoARls } from './database/rls-guard.js';
import { drainAttestations } from './services/accounting/posting.js';
import { authenticate } from './api/rest/middleware/auth.js';
import { readyHandler } from './api/rest/readiness.js';
import { auditLogMiddleware } from './api/rest/middleware/audit.js';
import { tenantContext } from './api/rest/middleware/tenant-context.js';
import { errorHandler, routeNotFound } from './api/rest/middleware/error-handler.js';
import { emptyBodyAsObject } from './api/rest/middleware/async-handler.js';
import { rateLimiter, preAuthRateLimiter } from './api/rest/middleware/rate-limiter.js';
import { resolverTrustProxy } from './api/rest/trust-proxy.js';
import { metricsAccessGuard, metricsMiddleware, metricsHandler } from './api/rest/middleware/metrics.js';
import { correlationIdMiddleware, enrichLogContextMiddleware } from './api/rest/middleware/correlation.js';
import { negotiateLocale } from './api/rest/middleware/locale.js';
import { logger } from './utils/logger.js';
import { safeErrorLog } from './utils/safe-error-log.js';

// Route imports. La tabla del prefijo autenticado vive en montajes.ts para
// que la prueba del censo de riesgo monte EXACTAMENTE lo que monta esto.
import { MONTAJES_V1 } from './api/rest/montajes.js';
import { auditarRiesgoDeRutas } from './api/rest/risk.js';
import publicVerificationRouter from './api/rest/routes/public-verification.js';
import aiWebhooksRouter from './api/rest/routes/ai-webhooks.js';
import './services/integrations/index.js'; // Register all adapters

/**
 * Builds the API exactly as it is served — database init, the RLS role guard,
 * every middleware and every mount — and returns it WITHOUT listening.
 *
 * It is exported, and kept apart from `start()`, so that the plan's behaviour
 * criteria (src/plan/conducta.ts) can run this very function and measure what
 * a request does, instead of reading which words appear in this file.
 */
export async function bootstrap(): Promise<Express> {
  // Túnel y TLS resueltos antes de la primera consulta.
  const { tunneled, warning } = await initDatabase();
  if (tunneled) logger.info('db_tunnel_open');
  if (warning) logger.warn('db_tls_warning', { warning });

  // Before anything else is asked: this copy does not serve a database a newer
  // version migrated (MNE-001-1391). The log is for the platform and stderr for
  // whoever started it. When the database cannot say, the start goes on as always;
  // a copy without its own migrations does not start.
  const newer = await newerMigrationsIfItSays(query);
  if (newer) {
    logger.error('newer_database', { key: 'database.newer.refused', ...newer });
    console.error(newerDatabaseText(newer));
    throw new Error(newerDatabaseText(newer, 'en'));
  }

  // Falla cerrado en producción ante un rol que ignora RLS (S1); advierte en
  // desarrollo. `mnemosyne doctor` lo reporta también (checkTenantIsolation).
  await verificarRolSujetoARls();

  const app = express();

  // `trust proxy` EXPLÍCITO. Sin él Express deja `req.ip` en la dirección del
  // socket, que detrás de un balanceador es la del balanceador para todos: el
  // limitador previo a autenticar —único freno de /public/v1 y de los webhooks
  // de IA, que sirven sin JWT— reparte un solo cubo entre todos los que llaman.
  // El valor correcto depende del despliegue y no se adivina desde aquí; el por
  // qué de cada forma está en api/rest/trust-proxy.ts.
  const trustProxy = resolverTrustProxy(process.env.TRUST_PROXY, config.env);
  try {
    app.set('trust proxy', trustProxy.valor);
  } catch (err) {
    // Express compila la lista de confianza aquí mismo, así que un CIDR mal
    // escrito aborta el arranque. Se reescribe el error para que diga QUÉ
    // variable revisar: el de proxy-addr no la nombra.
    throw new Error(
      `TRUST_PROXY no es un valor válido (${JSON.stringify(process.env.TRUST_PROXY)}): ` +
        `${err instanceof Error ? err.message : String(err)}. Usa un número de saltos, ` +
        'una lista de IPs o redes CIDR separadas por comas, o false.'
    );
  }
  if (trustProxy.aviso) logger.warn('trust_proxy', { detail: trustProxy.aviso });

  // NOTE: Express 5 changed the default query parser from 'extended' (qs) to
  // 'simple' (node:querystring). The API keeps the parser it has always had,
  // so `?a[b]=c` and `?a[]=c` reach the handlers in the same shape as before.
  app.set('query parser', 'extended');

  // ============================================================
  // Middleware
  // ============================================================
  // CSP ENCENDIDO EN TODOS LOS ENTORNOS, y ya sin excepciones.
  //
  // Estaba apagado fuera de producción —`js/insecure-helmet-configuration`— y
  // la razón era el playground de GraphQL, cuya landing page cargaba scripts de
  // un CDN que CSP bloquea. Con la segunda puerta retirada (T14b) esa excepción
  // se queda sin motivo: desaparecen el CDN de `script-src`, `style-src` e
  // `img-src`, y con ellos el `'unsafe-inline'` que la landing exigía. La API
  // sirve JSON; CSP no le cuesta nada y ya no hay ninguna ruta de ejecución con
  // una política más floja que la que se despliega.
  // ============================================================
  app.use(helmet());
  // CORS explícito por entorno (S1): `cors()` a secas publica
  // Access-Control-Allow-Origin: * también en producción. La API la consumen
  // el CLI y agentes (sin navegador), así que producción sin ALLOWED_ORIGINS
  // no permite ningún origen cruzado; declarar orígenes es opt-in por env
  // (lista separada por comas). En desarrollo sólo se reflejan orígenes
  // locales — `true` reflejaba CUALQUIERA, y un navegador en la LAN contra
  // un dev server es exactamente el caso que CORS existe para parar. Cada
  // entrada de la lista debe ser un origen concreto con esquema: un '*'
  // colado en el env volvería público lo que el opt-in quiso enumerar, así
  // que se descarta en vez de honrarse.
  app.use(cors({
    origin: config.env === 'production'
      ? (process.env.ALLOWED_ORIGINS?.split(',').map((o) => o.trim())
          .filter((o) => /^https?:\/\/[^*\s/]+$/.test(o)) ?? false)
      : [/^https?:\/\/localhost(:\d+)?$/, /^https?:\/\/127\.0\.0\.1(:\d+)?$/],
  }));
  // Global JSON body parser — but the inbound AI webhook path parses its OWN
  // body with express.raw (exact-bytes idempotency fallback + a hard 1MB cap).
  // If the global json parser consumed those requests first, body-parser would
  // set req._body, the route's express.raw would skip, req.body would be a
  // parsed object instead of a Buffer, and every delivery would 415. So the
  // webhook path is excluded here and left for its own router to parse.
  const jsonParser = express.json({ limit: '10mb' });
  app.use((req, res, next) =>
    req.path.startsWith('/v1/ai/webhooks') ? next() : jsonParser(req, res, next)
  );
  // Express 5: a request with no parsed body keeps the `{}` it had under Express 4.
  app.use(emptyBodyAsObject);

  // Correlation ID — must come BEFORE anything that might log, so even
  // pre-auth errors surface with a request_id.
  app.use(correlationIdMiddleware);

  // Response language (I9) — negotiated from Accept-Language and recorded on
  // `res.locals`. It is mounted before the health probes, the public router, the
  // AI webhooks and `authenticate` so that an error raised by any of them, a 401
  // included, can be rendered in the language its caller asked for. The
  // middleware announces nothing by itself: the error handler adds
  // Content-Language and meta.language, and only to a message it actually
  // rendered from a catalog key. A request rejected before this point — a body
  // the JSON parser above refuses, or a CORS preflight — never reaches it, and
  // is answered in the default language.
  app.use(negotiateLocale);

  app.use(morgan(config.env === 'production' ? 'combined' : 'dev'));

  // Metrics — instrument every request, and guard GET /metrics so public hosts
  // (e.g. Cloud Run) fail closed unless METRICS_AUTH_TOKEN or METRICS_PUBLIC=true is set.
  app.use(metricsMiddleware);
  app.get('/metrics', preAuthRateLimiter, metricsAccessGuard, metricsHandler);

  // ─── Health probes (no auth) ───
  // /live  — process is up (does not touch dependencies). For k8s livenessProbe.
  // /ready — DB connectivity OK. For k8s readinessProbe (and load-balancer gate).
  // /health — legacy alias kept for back-compat.
  app.get('/live', (_req, res) => {
    res.json({ status: 'alive', timestamp: new Date().toISOString() });
  });
  app.get('/ready', readyHandler);
  app.get('/health', (_req, res) => {
    res.json({ status: 'healthy', version: '1.0.0', timestamp: new Date().toISOString() });
  });

  // PUBLIC verification endpoints (no auth) — APAGADOS POR OMISIÓN.
  //
  // Este router sirve, sin credenciales, atestaciones cuyo anclaje los
  // adaptadores de cadena FABRICAN: no hay transacción en ninguna red. Su
  // propósito es que un tercero se las crea, así que publicarlo por defecto
  // es la peor variante del acto que CLI-5 retiró. Se enciende cuando el
  // anclaje sea real, con PUBLIC_VERIFICATION_ENABLED=true.
  //
  // Encendido, cada endpoint se niega igualmente a servir una fila
  // simulada: la bandera decide si el router existe, no si miente.
  if (process.env.PUBLIC_VERIFICATION_ENABLED === 'true') {
    // El limitador por IP no va aquí: vive DENTRO del router, para que viaje
    // con él y se vea desde el archivo que sirve sin credenciales.
    app.use('/public/v1', publicVerificationRouter);
    logger.warn('public_verification_enabled', {
      detail:
        'La verificación pública está encendida. Sólo servirá atestaciones no simuladas; ' +
        'hoy todas lo son, porque ningún adaptador de cadena ancla de verdad.',
    });
  }

  // Inbound AI webhooks: authenticated by their own dedicated tokens
  // (Bearer, hashed at rest), NOT by JWT — mounted before `authenticate` so
  // it must not require a JWT. It IS still rate limited: the limiter runs
  // first (preAuthRateLimiter: keyed per-IP, since there is no JWT tenant) so the
  // unauthenticated token-guessing / flood surface is throttled instead of
  // being both unauthenticated AND unthrottled.
  app.use('/v1/ai/webhooks', preAuthRateLimiter, aiWebhooksRouter);

  // ============================================================
  // REST API Routes
  // ============================================================
  const apiPrefix = `/v1`;

  // Auth + rate limiting middleware for all API routes
  // El escudo va ANTES de authenticate: verificar una firma JWT es trabajo de
  // CPU, y sin esto salía gratis para quien no tiene credenciales — el
  // limitador de abajo, que reparte por inquilino, no llegaba a correr.
  app.use(apiPrefix, preAuthRateLimiter);
  app.use(apiPrefix, authenticate);
  // Right after authenticate, and before anything that touches the
  // database: it opens the tenant context that the RLS policies read.
  // Mounted here, once, so no router can forget it.
  app.use(apiPrefix, tenantContext);
  app.use(apiPrefix, enrichLogContextMiddleware);
  app.use(apiPrefix, rateLimiter);
  app.use(apiPrefix, auditLogMiddleware);

  // Mount routes — el orden es el de la tabla, y es significativo: dos
  // routers se montan dos veces cada uno y Express resuelve por orden.
  for (const [sufijo, router] of MONTAJES_V1) {
    app.use(`${apiPrefix}${sufijo}`, router);
  }

  // ============================================================
  // CENSO DE RIESGO DE RUTAS — la compuerta que hace que la API declare.
  //
  // El gemelo de esto en el CLI no hace falta llamarlo: `declareRisk` lanza
  // al REGISTRAR el comando, y registrar los comandos es construir el
  // programa. Montar un router de Express, en cambio, no comprueba nada, así
  // que aquí el equivalente se llama a mano — después de montar TODO
  // (incluidos /public/v1 y los webhooks de IA, que no van en la tabla) y
  // antes de escuchar.
  //
  // Si una ruta POST, PUT, PATCH o DELETE no declaró su clase, esto lanza y
  // bootstrap() sale con código 1. No avisa: rompe. Un censo que sólo avisa
  // es un censo que nadie mira, y la API llegó a postear al mayor saltándose
  // el control de cuatro ojos precisamente porque nadie miraba.
  // ============================================================
  const censo = auditarRiesgoDeRutas(app);
  logger.info('censo_riesgo_rutas', {
    total: censo.rutas.length,
    ...censo.porClase,
  });

  // A path or method no route serves: 404 ROUTE_NOT_FOUND in the envelope,
  // instead of Express's HTML page (MNE-001-150). Mounted here, after every
  // router has had its turn and right before the renderer. On /v1 an
  // unauthenticated request never gets this far: `authenticate` refuses it
  // with 401 before any route is looked at.
  app.use(routeNotFound);

  // ============================================================
  // Error Handler (must be last)
  // ============================================================
  app.use(errorHandler);

  return app;
}

async function start(): Promise<void> {
  const app = await bootstrap();

  // ============================================================
  // Start Server
  // ============================================================
  const server = app.listen(config.port, (err?: Error) => {
    // Express 5 hands a failed bind (EADDRINUSE, EACCES) to this callback
    // instead of leaving it as an unhandled 'error' event; rethrowing keeps the
    // process dying on it rather than announcing a server that never listened.
    if (err) throw err;
    logger.info('server_started', { port: config.port, env: config.env });
    console.log(`
╔══════════════════════════════════════════════════╗
║         Accounting Core API Server               ║
║══════════════════════════════════════════════════║
║  REST API:    http://localhost:${config.port}/v1          ║
║  Health:      http://localhost:${config.port}/health      ║
║  Live:        http://localhost:${config.port}/live        ║
║  Ready:       http://localhost:${config.port}/ready       ║
║  Environment: ${config.env.padEnd(34)}║
╚══════════════════════════════════════════════════╝
    `);
  });

  // ─── Graceful shutdown ───
  // Stop accepting new connections, finish in-flight requests, then drain the
  // PG pool. Hard exit after 30s if the loop never empties (zombie keep-alive).
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown_started', { signal });
    const forceExit = setTimeout(() => {
      logger.error('shutdown_timeout', { message: 'Shutdown took >30s — forcing exit' });
      process.exit(1);
    }, 30_000);
    forceExit.unref();
    try {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      // Las atestaciones en vuelo, antes de cerrar el pool.
      //
      // `attestEntryAsync` es dispara-y-olvida: la promesa vive fuera de la
      // petición. El CLI ya drenaba al apagarse (mnemosyne.ts); aquí no, así
      // que `closeDatabase()` mataba por debajo la atestación de un asiento
      // recién posteado y el `.catch` la degradaba a un warn. El asiento
      // quedaba posteado y sin hash — y, desde ATE-1, un periodo con un solo
      // asiento así ya no se puede sellar, que es como debe ser: mejor que se
      // note.
      await drainAttestations(5000).catch(() => undefined);
      await closeDatabase();
      logger.info('shutdown_complete');
      process.exit(0);
    } catch (err) {
      logger.error('shutdown_error', { error: err instanceof Error ? safeErrorLog(err).message : String(err) });
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

// Only as the entry point (`node dist/index.js`, `tsx src/index.ts`):
// importing this module to call bootstrap() must not open a port.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  start().catch((err) => {
    logger.error('bootstrap_failed', { error: err instanceof Error ? safeErrorLog(err).message : String(err), stack: err instanceof Error ? safeErrorLog(err).stack : undefined });
    process.exit(1);
  });
}
