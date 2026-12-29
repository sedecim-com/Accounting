import { describe, it, expect, vi } from 'vitest';
import { correlationIdMiddleware, enrichLogContextMiddleware } from '../../../src/api/rest/middleware/correlation.js';
import { logContext } from '../../../src/utils/logger.js';

const SENT = 'ABCDEF00-1111-4111-8111-111111111111';
const ONE_UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function mockReqRes(headers: Record<string, string> = {}) {
  const req = { headers, originalUrl: '/v1/test', method: 'GET' } as any;
  const res = {
    _headers: {} as Record<string, string>,
    setHeader(key: string, val: string) { this._headers[key] = val; },
    on: vi.fn(),
    statusCode: 200,
  } as any;
  const next = vi.fn();
  return { req, res, next };
}

describe('correlationIdMiddleware', () => {
  it('generates a request id when none is provided', () => {
    const { req, res, next } = mockReqRes();
    correlationIdMiddleware(req, res, next);
    expect(typeof req.headers['x-request-id']).toBe('string');
    expect(req.headers['x-request-id']).toMatch(/[0-9a-f-]{36}/);
    expect(res._headers['X-Request-Id']).toBe(req.headers['x-request-id']);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('honors an inbound x-request-id that is a UUID, as it was sent', () => {
    const { req, res, next } = mockReqRes({ 'x-request-id': SENT });
    correlationIdMiddleware(req, res, next);
    expect(req.headers['x-request-id']).toBe(SENT);
    expect(res._headers['X-Request-Id']).toBe(SENT);
    expect(next).toHaveBeenCalledTimes(1);
  });

  // MNE-001-288: the audit row keeps the id in a UUID column, so no other text gets that far.
  it.each([
    ['a text', 'req-abc'],
    ['an empty header', ''],
    ['the header sent twice, joined by a comma', `${SENT}, ${SENT}`],
    ['a UUID with something after it', `${SENT}x`],
    ['a UUID and a line break', `${SENT}\n`],
  ])('replaces %s with a new uuid, and the answer says which', (_what, sent) => {
    const { req, res, next } = mockReqRes({ 'x-request-id': sent });
    correlationIdMiddleware(req, res, next);
    expect(req.headers['x-request-id']).toMatch(ONE_UUID);
    expect(req.headers['x-request-id']).not.toBe(SENT);
    expect(res._headers['X-Request-Id']).toBe(req.headers['x-request-id']);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('makes request_id available via logContext within the request scope', () => {
    const { req, res } = mockReqRes({ 'x-request-id': SENT });
    let captured: string | undefined;
    correlationIdMiddleware(req, res, () => {
      captured = logContext.getStore()?.request_id;
    });
    expect(captured).toBe(SENT);
  });
});

describe('enrichLogContextMiddleware', () => {
  it('copies tenant/user/entity from req.user into logContext', () => {
    const req = { user: { tenant_id: 't1', user_id: 'u1' }, entityId: 'e1' } as any;
    const res = {} as any;
    let captured: any;

    logContext.run({ request_id: 'r1' }, () => {
      enrichLogContextMiddleware(req, res, () => {
        captured = logContext.getStore();
      });
    });

    expect(captured.request_id).toBe('r1');
    expect(captured.tenant_id).toBe('t1');
    expect(captured.user_id).toBe('u1');
    expect(captured.entity_id).toBe('e1');
  });

  it('is a no-op when req.user is absent', () => {
    const req = {} as any;
    const res = {} as any;
    const next = vi.fn();

    logContext.run({ request_id: 'r1' }, () => {
      enrichLogContextMiddleware(req, res, next);
      const ctx = logContext.getStore();
      expect(ctx?.tenant_id).toBeUndefined();
    });
    expect(next).toHaveBeenCalled();
  });
});
