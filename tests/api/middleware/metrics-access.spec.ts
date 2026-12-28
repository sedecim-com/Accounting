import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMetricsAccessGuard, metricsHandler } from '../../../src/api/rest/middleware/metrics.js';

let activeServer: Server | null = null;

async function startMetricsApp(env: NodeJS.ProcessEnv): Promise<string> {
  const app = express();
  app.get('/metrics', createMetricsAccessGuard(env), metricsHandler);
  app.get('/health', (_req, res) => {
    res.json({ status: 'healthy' });
  });
  await new Promise<void>((resolve) => {
    activeServer = app.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (activeServer!.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  if (activeServer) {
    const server = activeServer;
    activeServer = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('createMetricsAccessGuard', () => {
  it('fails closed (404) on Cloud Run when no token or public opt-in is configured', async () => {
    const baseUrl = await startMetricsApp({ NODE_ENV: 'production', K_SERVICE: 'mnemosine-api' });

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    expect(metricsRes.status).toBe(404);

    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
  });

  it('fails closed (404) in production without METRICS_AUTH_TOKEN or METRICS_PUBLIC=true', async () => {
    const baseUrl = await startMetricsApp({ NODE_ENV: 'production' });
    const res = await fetch(`${baseUrl}/metrics`);
    expect(res.status).toBe(404);
  });

  it('returns 404 when METRICS_ENABLED=false even if a bearer token is configured', async () => {
    const baseUrl = await startMetricsApp({
      NODE_ENV: 'development',
      METRICS_ENABLED: 'false',
      METRICS_AUTH_TOKEN: 'scrape-secret-token',
    });
    const res = await fetch(`${baseUrl}/metrics`, {
      headers: { Authorization: 'Bearer scrape-secret-token' },
    });
    expect(res.status).toBe(404);
  });

  it('requires matching Bearer token when METRICS_AUTH_TOKEN is set on Cloud Run', async () => {
    const baseUrl = await startMetricsApp({
      NODE_ENV: 'production',
      K_SERVICE: 'mnemosine-api',
      METRICS_AUTH_TOKEN: 'super-secret-scrape-token',
    });

    const unauthRes = await fetch(`${baseUrl}/metrics`);
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('Bearer');

    const wrongRes = await fetch(`${baseUrl}/metrics`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrongRes.status).toBe(401);

    const okRes = await fetch(`${baseUrl}/metrics`, {
      headers: { Authorization: 'Bearer super-secret-scrape-token' },
    });
    expect(okRes.status).toBe(200);
    const body = await okRes.text();
    expect(body).toContain('accounting_');
  });

  it('allows scraping in production only when METRICS_PUBLIC=true is explicitly set', async () => {
    const baseUrl = await startMetricsApp({
      NODE_ENV: 'production',
      METRICS_PUBLIC: 'true',
    });
    const res = await fetch(`${baseUrl}/metrics`);
    expect(res.status).toBe(200);
  });

  it('remains accessible in local development when not disabled', async () => {
    const baseUrl = await startMetricsApp({ NODE_ENV: 'development' });
    const res = await fetch(`${baseUrl}/metrics`);
    expect(res.status).toBe(200);
  });
});
