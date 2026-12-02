import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// ============================================================
// MNE-001-983 part 1 (#1084): POST /payroll/efw2 refuses by key while the
// record layout is not verified against SSA Pub 42-007.
//
// The file it used to write called itself «Simplified», put the RW amounts at
// column 145 and had no RS record: a file the SSA would reject. The refusal
// comes before the body is read and before any query, so no SSN is read or
// decrypted. The texts below are written by hand from the catalogue entry.
// ============================================================

const db = vi.hoisted(() => ({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }));
const crypto = vi.hoisted(() => ({ decrypt: vi.fn((s: string) => s) }));

vi.mock('../../../src/database/connection.js', () => ({
  query: db.query,
  withTransaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({ query: db.query })),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
  getClient: vi.fn(),
  setTenantSchema: vi.fn(),
  initDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  getPool: vi.fn(),
}));

vi.mock('../../../src/utils/encryption.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  decrypt: crypto.decrypt,
}));

import payrollRouter from '../../../src/api/rest/routes/payroll.js';
import { errorHandler } from '../../../src/api/rest/middleware/error-handler.js';
import { negotiateLocale } from '../../../src/api/rest/middleware/locale.js';

const EN =
  'The EFW2 file is not produced: its record layout has not been verified against SSA Publication 42-007 ' +
  '(Specifications for Filing Forms W-2 Electronically), and the simplified file this system used to write ' +
  'does not follow it, so the SSA could reject it. Nothing was read or written, and no SSN was read. ' +
  'Until the layout is verified, file the W-2s with the SSA by your own means.';
const ES =
  'El archivo EFW2 no se produce: su formato de registros no se ha verificado contra la Publicación 42-007 ' +
  'de la SSA (Specifications for Filing Forms W-2 Electronically), y el archivo simplificado que este sistema ' +
  'escribía no la sigue, así que la SSA podría rechazarlo. No se leyó ni se escribió nada, y no se leyó ningún SSN. ' +
  'Mientras el formato no se verifique, presenta las W-2 ante la SSA por tus propios medios.';

/** A synthetic submitter: the body the old route required. */
const FULL_BODY = {
  tax_year: 2026,
  submitter: {
    ein: '00-0000983',
    name: 'Synthetic Submitter 983',
    address: '1 Test Way',
    contact_name: 'Test Contact',
    contact_phone: '5550000983',
    contact_email: 'efw2@example.test',
  },
};

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(negotiateLocale);
  app.use((req, _res, next) => {
    req.user = { user_id: 'u-1', tenant_id: 't-1', entities: ['e-1'], permissions: ['*'] } as never;
    req.tenantId = 't-1';
    req.entityId = 'e-1';
    next();
  });
  app.use('/v1/payroll', payrollRouter);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db.query.mockClear();
  crypto.decrypt.mockClear();
});

interface Answer {
  errors?: Array<{ code: string; message: string }>;
  data?: unknown;
}

async function efw2(language: 'en' | 'es', body?: unknown): Promise<{ status: number; json: Answer }> {
  const res = await fetch(`${baseUrl}/v1/payroll/efw2`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept-language': language },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Answer };
}

describe('POST /payroll/efw2 refuses by key while the SSA layout is not verified (MNE-001-983)', () => {
  it('answers 422 EFW2_LAYOUT_NOT_VERIFIED in English, with no file', async () => {
    const { status, json } = await efw2('en', FULL_BODY);
    expect(status).toBe(422);
    expect(json.errors?.[0].code).toBe('EFW2_LAYOUT_NOT_VERIFIED');
    expect(json.errors?.[0].message).toBe(EN);
    expect(json.data).toBeUndefined();
  });

  it('answers the same refusal in Spanish', async () => {
    const { status, json } = await efw2('es', FULL_BODY);
    expect(status).toBe(422);
    expect(json.errors?.[0].code).toBe('EFW2_LAYOUT_NOT_VERIFIED');
    expect(json.errors?.[0].message).toBe(ES);
  });

  it('refuses before the body is read: an empty body gets the refusal, not «tax_year, submitter required»', async () => {
    const { status, json } = await efw2('en');
    expect(status).toBe(422);
    expect(json.errors?.[0].code).toBe('EFW2_LAYOUT_NOT_VERIFIED');
  });

  it('reads nothing: no query runs and no SSN is decrypted', async () => {
    await efw2('en', FULL_BODY);
    await efw2('es');
    expect(db.query).not.toHaveBeenCalled();
    expect(crypto.decrypt).not.toHaveBeenCalled();
  });

  it('the simplified writer is gone from the module', async () => {
    const mod = (await import('../../../src/services/payroll/usa/forms/w3-generator.js')) as Record<string, unknown>;
    expect(mod.generateEfw2File).toBeUndefined();
    expect(typeof mod.generateW3).toBe('function');
  });
});
