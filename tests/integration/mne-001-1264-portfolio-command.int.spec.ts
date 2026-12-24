import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Command } from 'commander';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { query, closeDatabase } from '../../src/database/connection.js';
import * as connection from '../../src/database/connection.js';
import { config } from '../../src/config/index.js';
import { authenticate } from '../../src/api/rest/middleware/auth.js';
import { preAuthRateLimiter } from '../../src/api/rest/middleware/rate-limiter.js';
import { tenantContext } from '../../src/api/rest/middleware/tenant-context.js';
import { errorHandler } from '../../src/api/rest/middleware/error-handler.js';
import portfolioRouter from '../../src/api/rest/routes/portfolio.js';
import { registerPortfolioCommand } from '../../src/cli/portfolio-command.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1264 (#1348) · `mnemosine portfolio`: ONE ROW PER CLIENT
//
// The firm of the test. A person is granted three entities of their tenant:
//   · A: 2 drafts and 1 question wait, and its 2026 months that ended are open;
//   · B: nothing waits and no ended month is open;
//   · C: archived, with a draft that waits: nobody can work on it until it is
//     restored, so it does not ask for attention.
// S is an entity of the same tenant they were not granted, and T one of
// another tenant that their grants name, because `accessible_entities` has no
// foreign key. Both carry work, and neither may give a row or a count.
//
// The suite runs as superuser, where RLS is inert: what holds here is the
// condition inside the statement.
// ============================================================

// The spy counts the statements; the queries still reach Postgres.
vi.mock('../../src/database/connection.js', { spy: true });

let a: Fixture;
let b: Fixture;
let c: Fixture;
let sibling: Fixture;
let foreign: Fixture;
let email: string;
let server: Server;
let baseUrl: string;

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], who = email, tenant = a.tenantId): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((x: string | Uint8Array) => { r.out += String(x); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((x: string | Uint8Array) => { r.err += String(x); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerPortfolioCommand(p, {
      palette: plain,
      shutdown: (code: number) => { r.exitCode = code; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', 'portfolio', ...argv, '-t', tenant, '-u', who]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

interface PrintedRow {
  entity_id: string; name: string; is_active: boolean;
  period: string; period_status: string; period_end: string;
  ended_open_periods: number; pending_drafts: number; pending_questions: number;
}
const rowsOf = (r: CliResult): PrintedRow[] => (JSON.parse(r.out) as { rows: PrintedRow[] }).rows;

async function person(entities: string[], permissions = ['accounts:read', 'journal_entries:read']): Promise<string> {
  const address = `firm-${randomUUID().slice(0, 8)}@example.test`;
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', '[]'::jsonb, $4::jsonb, $5::jsonb, true)`,
    [randomUUID(), a.tenantId, address, JSON.stringify(permissions), JSON.stringify(entities)]
  );
  return address;
}

async function waiting(f: Pick<Fixture, 'tenantId' | 'entityId'>, drafts: number, questions: number): Promise<void> {
  for (let i = 0; i < drafts; i++) {
    await query(
      `INSERT INTO ai_drafts (id, tenant_id, entity_id, draft_type, status, payload, ai_confidence, ai_reasoning, ai_model)
       VALUES ($1, $2, $3, 'journal_entry', 'pending_review', '{"lines":[]}'::jsonb, 0.90, 'portfolio seed', 'test-model')`,
      [randomUUID(), f.tenantId, f.entityId]
    );
  }
  for (let i = 0; i < questions; i++) {
    await query(
      `INSERT INTO ai_questions (id, tenant_id, entity_id, status, question) VALUES ($1, $2, $3, 'pending', 'portfolio seed')`,
      [randomUUID(), f.tenantId, f.entityId]
    );
  }
}

const closeEveryPeriod = (f: Fixture) =>
  query(`UPDATE fiscal_periods SET status = 'soft_close' WHERE entity_id = $1`, [f.entityId]);

beforeAll(async () => {
  a = await crearInquilino('Firm board A');
  b = await crearEntidadHermana(a, 'Firm board B');
  c = await crearEntidadHermana(a, 'Firm board C');
  sibling = await crearEntidadHermana(a, 'Firm board sibling');
  foreign = await crearInquilino('Firm board foreign');
  // An ended month still open, on any date the suite runs.
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
     VALUES ($1, $2, $3, 13, 'Ended yesterday', CURRENT_DATE - 1, CURRENT_DATE - 1, 'open')`,
    [randomUUID(), a.fiscalYearId, a.entityId]
  );
  await waiting(a, 2, 1);
  await waiting(c, 1, 0);
  await waiting(sibling, 3, 2);
  await waiting(foreign, 4, 2);
  await closeEveryPeriod(b);
  await closeEveryPeriod(c);
  await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [c.entityId]);
  email = await person([a.entityId, b.entityId, c.entityId, foreign.entityId]);

  const app = express();
  app.use(preAuthRateLimiter);
  app.use(authenticate);
  app.use(tenantContext);
  app.use('/v1/portfolio', portfolioRouter);
  app.use(errorHandler);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await closeDatabase();
});

beforeEach(() => { vi.mocked(connection.query).mockClear(); });

describe('mnemosine portfolio', () => {
  it('prints one row per granted entity, with the figures GET /v1/portfolio gives the same person', async () => {
    const r = await cli(['--json']);
    expect(r.exitCode, r.err).toBe(0);
    const rows = rowsOf(r);
    expect(rows.map((x) => x.name)).toEqual(['Firm board A', 'Firm board B', 'Firm board C']);
    expect(rows[0]).toMatchObject({ is_active: true, period: 'Ended yesterday', period_status: 'open', pending_drafts: 2, pending_questions: 1 });
    expect(rows[0].ended_open_periods).toBeGreaterThan(0);
    expect(rows[1]).toMatchObject({ ended_open_periods: 0, pending_drafts: 0, pending_questions: 0 });
    expect(rows[2]).toMatchObject({ is_active: false, pending_drafts: 1 });

    const token = jwt.sign(
      {
        user_id: a.userId, tenant_id: a.tenantId, email, roles: [], session_id: randomUUID(),
        permissions: ['accounts:read', 'journal_entries:read'],
        entities: [a.entityId, b.entityId, c.entityId, foreign.entityId],
      },
      config.jwt.secret, { expiresIn: '5m' }
    );
    const response = await fetch(`${baseUrl}/v1/portfolio`, { headers: { authorization: `Bearer ${token}` } });
    const { data } = (await response.json()) as {
      data: Array<Omit<PrintedRow, 'period' | 'period_status' | 'period_end'> & { current_period: { name: string; status: string; end_date: string } | null }>;
    };
    expect(rows).toEqual(data.map(({ current_period: p, ...rest }) => ({
      ...rest, period: p?.name ?? '', period_status: p?.status ?? '', period_end: p?.end_date ?? '',
    })));
  });

  it('gives no row and no count of an entity not granted, nor of another tenant that the grants name', async () => {
    for (const argv of [['--json'], [], ['--attention']]) {
      const r = await cli(argv);
      expect(r.exitCode, r.err).toBe(0);
      for (const hidden of [sibling, foreign]) expect(r.out + r.err).not.toContain(hidden.entityId);
      expect(r.out + r.err).not.toMatch(/Firm board (sibling|foreign)/);
    }
    // Asked for the other firm, the same person has no login there.
    const elsewhere = await cli([], email, foreign.tenantId);
    expect(elsewhere.exitCode).not.toBe(0);
    expect(elsewhere.out).toBe('');
  });

  it('--attention keeps the clients that need work; with --check it ends 4 if there is one and 0 if there is none', async () => {
    const all = await cli(['--attention', '--json']);
    expect(all.exitCode).toBe(0);
    expect(rowsOf(all).map((x) => x.entity_id)).toEqual([a.entityId]);

    const checked = await cli(['--attention', '--check', '--json']);
    expect(checked.exitCode).toBe(4);
    expect(rowsOf(checked).map((x) => x.entity_id)).toEqual([a.entityId]);

    const quiet = await person([b.entityId, c.entityId]);
    const none = await cli(['--attention', '--check', '--json'], quiet);
    expect(none.exitCode, none.err).toBe(0);
    expect(rowsOf(none)).toEqual([]);
  });

  it('shows neither the tax id nor the expiry of a credential', async () => {
    const taxId = 'AAA010101AAA';
    await query('UPDATE legal_entities SET tax_id = $2 WHERE id = $1', [b.entityId, taxId]);
    for (const argv of [['--json'], ['--format', 'csv'], []]) {
      const r = await cli(argv);
      expect(r.out + r.err).not.toContain(taxId);
    }
    expect(Object.keys(rowsOf(await cli(['--json']))[0])).toEqual([
      'entity_id', 'name', 'is_active', 'period', 'period_status', 'period_end',
      'ended_open_periods', 'pending_drafts', 'pending_questions',
    ]);
  });

  it('prints a name with its control characters shown, not sent to the terminal', async () => {
    await query('UPDATE legal_entities SET name = $2 WHERE id = $1', [b.entityId, 'Firm board \u001b[2J B']);
    try {
      const r = await cli([]);
      expect(r.exitCode, r.err).toBe(0);
      expect(r.out).toContain('Firm board');
      expect(r.out + r.err).not.toContain('\u001b');
    } finally {
      await query('UPDATE legal_entities SET name = $2 WHERE id = $1', [b.entityId, 'Firm board B']);
    }
  });

  it('refuses the person the route refuses, and says when no entity is granted', async () => {
    const reader = await person([a.entityId], ['accounts:read']);
    const refused = await cli(['--json'], reader);
    expect(refused.exitCode).toBe(7);
    expect(refused.out).toBe('');
    const nobody = await cli([], await person([]));
    expect(nobody.exitCode).toBe(0);
    expect(nobody.err).toContain('no entity');
  });

  it('runs the same number of statements for 50 entities as for one', async () => {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type,
         incorporation_country, functional_currency, accounting_standard, fiscal_year_start_month, is_active)
       SELECT gen_random_uuid(), e.tenant_id, e.organization_id, 'Client ' || to_char(n, 'FM00'), e.entity_type, e.tax_id,
              e.tax_id_type, e.incorporation_country, e.functional_currency, e.accounting_standard, 1, true
         FROM legal_entities e, generate_series(1, 50) n WHERE e.id = $1
       RETURNING id`,
      [a.entityId]
    );
    const one = await person([a.entityId]);
    const fifty = await person(rows.map((x) => x.id));
    const statements = async (who: string): Promise<{ rows: number; statements: number }> => {
      vi.mocked(connection.query).mockClear();
      const r = await cli(['--json'], who);
      expect(r.exitCode, r.err).toBe(0);
      return { rows: rowsOf(r).length, statements: vi.mocked(connection.query).mock.calls.length };
    };
    const small = await statements(one);
    const large = await statements(fifty);
    expect([small.rows, large.rows]).toEqual([1, 50]);
    expect(large.statements).toBe(small.statements);
    expect(large.statements).toBeGreaterThan(0);
  });
});
