import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { logContext, logger } from '../../../utils/logger.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * CONTRACT: the id of a request is the caller's `x-request-id` when it is one
 * UUID, as it was sent; anything else gets a new one (MNE-001-288). The column
 * `audit_log.request_id` is a UUID and decides the form: a write whose id is
 * another text would fail to insert its audit row, and that failure is only
 * logged. A header sent twice arrives joined by a comma, so it is replaced too.
 */
export function requestIdFrom(header: string | string[] | undefined): string {
  return typeof header === 'string' && UUID.test(header) ? header : uuidv4();
}

/**
 * Correlation ID middleware.
 *
 * Takes the request id from `requestIdFrom` above.
 *
 * The ID is:
 *   1. Set on `req.headers['x-request-id']` so downstream handlers see it: it
 *      is `meta.request_id` and, through the audit middleware, the audit row.
 *   2. Sent in the `X-Request-Id` response header, so a caller whose own id
 *      was replaced learns by which.
 *   3. Stored in the AsyncLocalStorage `logContext` so every log line within
 *      this request — including from deeply nested services — carries it.
 *
 * We enter the ALS scope with `logContext.run(...)` and call `next()` inside,
 * which makes the context flow through Express's async pipeline.
 */
export const correlationIdMiddleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  const requestId = requestIdFrom(req.headers['x-request-id']);
  req.headers['x-request-id'] = requestId;
  res.setHeader('X-Request-Id', requestId);

  // Tenant/user/entity are populated later by authenticate(); seed them lazily
  // so logs emitted before auth still carry the request_id.
  const ctx = { request_id: requestId };
  logContext.run(ctx, () => {
    // Once auth runs, enrich the store so subsequent logs pick up identity.
    res.on('finish', () => {
      // CONTRACT: the line names its own request (MNE-001-288). `finish` fires in the context
      // of whatever flushed the socket: on a connection with two requests in flight, an answer
      // that waited for the one before it was logged under that one's id.
      logContext.run(ctx, () => {
        logger.info('http_request', {
          method: req.method,
          path: req.originalUrl,
          status: res.statusCode,
          user_id: req.user?.user_id,
          tenant_id: req.user?.tenant_id,
        });
      });
    });
    next();
  });
};

/**
 * After authenticate() populates req.user, this middleware copies the identity
 * into the log context so downstream logs pick it up. Mount AFTER authenticate.
 */
export const enrichLogContextMiddleware: RequestHandler = (req: Request, _res: Response, next: NextFunction) => {
  const ctx = logContext.getStore();
  if (ctx && req.user) {
    ctx.tenant_id = req.user.tenant_id;
    ctx.user_id = req.user.user_id;
    ctx.entity_id = req.entityId;
  }
  next();
};
