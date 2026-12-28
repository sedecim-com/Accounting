import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import client from 'prom-client';
import { asyncHandler } from './async-handler.js';

// Default Node/process metrics (event loop lag, GC, heap, fd, …)
client.collectDefaultMetrics({ prefix: 'accounting_' });

// HTTP request duration in seconds — sliced by method/route/status.
// Buckets reflect a typical OLTP API: most p99 should land under 1s.
export const httpRequestDuration = new client.Histogram({
  name: 'accounting_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});

// Request counter for per-route QPS and error-rate alerting.
export const httpRequestsTotal = new client.Counter({
  name: 'accounting_http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status'] as const,
});

// Domain-level counter for payroll. Pay-run-service emits these at status
// transitions (calculated/approved/paid). Avoids adding a global hook on every
// DB write — only the meaningful state changes are observable.
export const payRunStateTransitions = new client.Counter({
  name: 'accounting_pay_run_transitions_total',
  help: 'Pay run state transitions',
  labelNames: ['from', 'to', 'country'] as const,
});

// CFDI stamping outcomes per PAC provider (drives the "switch primary PAC"
// runbook when one provider's failure rate spikes).
export const cfdiStampOutcomes = new client.Counter({
  name: 'accounting_cfdi_stamp_total',
  help: 'CFDI stamping outcomes',
  labelNames: ['provider', 'outcome'] as const, // outcome: success|fallback|failure
});

/**
 * The route label of a request no route matched.
 *
 * It used to be the literal `req.path`. prom-client keeps every label set it
 * has ever seen for the life of the process, and `/metrics` is served without
 * credentials, so anyone could mint one permanent series per random path
 * (`/v1/<uuid>`, `/wp-admin/…`) until the scrape and the heap grew without
 * bound. Unknown endpoints still show up — as one series per method and status.
 */
export const UNMATCHED_ROUTE_LABEL = 'unmatched';

/**
 * Express middleware that times every request and records both the histogram
 * (for percentiles) and the counter (for QPS and error budgets).
 *
 * The route label is the matched route pattern (`/v1/employees/:id` instead of
 * one label per UUID), and `UNMATCHED_ROUTE_LABEL` when no route matched.
 *
 * Cardinality stays bounded only while every label value comes from the code,
 * never from what the client sent. That is why the middleware reads nothing
 * of the request but its method and route, and the mount prefix lowercased:
 * `req.baseUrl` is the prefix as the client spelled it, Express matches mounts
 * case-insensitively, and `/V1/Ai/WebHooks` would otherwise mint its own series
 * next to `/v1/ai/webhooks`. Lowercasing is exact because every mount of this
 * API is a lowercase literal with no parameters (`src/api/rest/montajes.ts`;
 * `src/api/rest/risk.ts` relies on the same fact). Nothing enforces that yet:
 * a mount with a parameter would put the client's value back in the label.
 */
export const metricsMiddleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  const stop = httpRequestDuration.startTimer();
  res.on('finish', () => {
    const route = req.route?.path
      ? `${(req.baseUrl || '').toLowerCase()}${req.route.path}`
      : UNMATCHED_ROUTE_LABEL;
    const labels = {
      method: req.method,
      route,
      status: String(res.statusCode),
    };
    stop(labels);
    httpRequestsTotal.inc(labels);
  });
  next();
};

function sha256Bytes(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function bearerMatches(authorizationHeader: string | undefined, expectedToken: string): boolean {
  if (!authorizationHeader?.startsWith('Bearer ')) return false;
  const providedToken = authorizationHeader.slice(7).trim();
  if (!providedToken) return false;
  return timingSafeEqual(sha256Bytes(providedToken), sha256Bytes(expectedToken));
}

/**
 * SECURITY: Restricts access to GET /metrics so public deployments (such as
 * Cloud Run with `--allow-unauthenticated`) never expose process and traffic
 * metrics to anonymous internet callers.
 *
 * - `METRICS_ENABLED=false` disables `/metrics` unconditionally (404).
 * - `METRICS_AUTH_TOKEN` enforces `Authorization: Bearer <token>` in constant time (401 on mismatch).
 * - In `production` or Cloud Run (`K_SERVICE` set), `/metrics` fails closed (404)
 *   unless `METRICS_AUTH_TOKEN` is configured or `METRICS_PUBLIC=true` is explicitly opted in
 *   behind a private load-balancer IP allowlist.
 */
export function createMetricsAccessGuard(env: NodeJS.ProcessEnv = process.env): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (env.METRICS_ENABLED === 'false') {
      res.status(404).json({
        errors: [{ code: 'NOT_FOUND', message: 'Metrics endpoint is disabled' }],
      });
      return;
    }

    const configuredToken = env.METRICS_AUTH_TOKEN?.trim();
    if (configuredToken) {
      if (!bearerMatches(req.headers.authorization, configuredToken)) {
        res.set('WWW-Authenticate', 'Bearer realm="metrics"');
        res.status(401).json({
          errors: [{ code: 'UNAUTHORIZED', message: 'Valid metrics bearer token required' }],
        });
        return;
      }
      next();
      return;
    }

    const isRestrictedHost = env.NODE_ENV === 'production' || Boolean(env.K_SERVICE);
    if (isRestrictedHost && env.METRICS_PUBLIC !== 'true') {
      res.status(404).json({
        errors: [{ code: 'NOT_FOUND', message: 'Metrics endpoint is not publicly exposed' }],
      });
      return;
    }

    next();
  };
}

export const metricsAccessGuard: RequestHandler = (req, res, next) =>
  createMetricsAccessGuard(process.env)(req, res, next);

/**
 * Handler for GET /metrics. Exposes Prometheus text format behind
 * `metricsAccessGuard` so Cloud Run / production deployments fail closed
 * unless explicitly authenticated or opted in behind a private LB allowlist.
 */
export const metricsHandler: RequestHandler = asyncHandler(async (_req, res) => {
  res.set('Content-Type', client.register.contentType);
  res.end(await client.register.metrics());
});
