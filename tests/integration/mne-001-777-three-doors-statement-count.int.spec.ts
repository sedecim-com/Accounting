import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { v4 as uuidv4 } from 'uuid';
import { Router } from 'express';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { generarBalanza, verificarBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';

// ============================================================
// MNE-001-777 (#692) · three doors that read again what they had just read.
//
// Counted against Postgres like MNE-001-771: every statement any pg client
// sends while the door runs. Under a tenant context each `query()` costs four
// (BEGIN, set_config, the statement, COMMIT).
//
// By hand, measured on develop 13f085c8 before the change:
//   · inbox, one received CFDI posted: 126; the trail re-read the entity's
//     tenant (4 statements) → 122.
//   · POST /v1/payroll/pay-runs, one run created: the route's period read (4)
//     + the creation's transaction (5) = 9 → 5.
//   · balance generate, one entity and one month: 23 reads × 4 = 92 dry, 96
//     archiving; the catalog fallback re-read the taxpayer and one policy (2)
//     and the trial balance read its closing criterion four times (3 extra):
//     18 × 4 = 72 dry, 76 archiving; `balance check` 92 → 72. MNE-001-1282
//     adds one read, the balances already archived for the month: 76, 80 and 76.
// ============================================================

const text = (c: unknown[]): string => (typeof c[0] === 'string' ? c[0] : String((c[0] as { text?: string }).text));

// Only the statements sent from inside the measured door count. The spy used
// to record every query the process sent while the door ran, so work started
// earlier and still running in the background (an attestation, four statements
// under the tenant) could land inside a count when the runner was loaded: CI
// once saw 80 instead of 76. The door runs inside an AsyncLocalStorage scope,
// and a query is recorded only when it is sent from that scope; anything the
// door itself starts inherits the scope and still counts. A door reached over
// HTTP runs in the server's own context, so the test server enters the scope
// for the requests sent while a count is open.
const door = new AsyncLocalStorage<true>();
let measuring = false;

async function counted<T>(fn: () => Promise<T>): Promise<{ sql: string[]; value: T }> {
  const original = pg.Client.prototype.query;
  const sql: string[] = [];
  function recording(this: pg.Client, ...args: unknown[]): unknown {
    if (door.getStore()) sql.push(text(args).replace(/\s+/g, ' ').trim());
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  }
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(recording as never);
  measuring = true;
  try {
    const value = await door.run(true, fn);
    return { sql, value };
  } finally {
    measuring = false;
    spy.mockRestore();
  }
}

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-777 · the inbox writes the trail with the tenant it already read', () => {
  const BILL = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
  const svc = new PreRegistrationService();
  let f: Fixture;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-777 inbox');
    const ctx = { tenantId: f.tenantId, entityId: f.entityId };
    const [{ email }] = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows;
    await seedPolicies(ctx);
    await resolvePolicy(ctx, 'lineas_factura_desde', 'conceptos_cfdi', email);
    await query(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
       VALUES ($1, $2, 'V-777', 'Servicios Integrales SA', 'SIN060101AB1', 'rfc', 'MXN', $3, $4)`,
      [uuidv4(), f.entityId, f.userId, f.cuentas['6100']]
    );
  }, 240_000);

  it('a received CFDI posts in 111 statements, the trail carries the entity tenant, and the entry is the same', async () => {
    enterTenant(f.tenantId);
    const uuid = uuidv4().toUpperCase();
    const up = await svc.processXMLUpload(
      f.entityId,
      BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`),
      'manual_upload', f.userId
    );
    await drainAttestations(60_000);

    const { sql, value } = await counted(() => svc.processToAccounting(up.preRegistration, f.userId));
    const trail = sql.findIndex((s) => s.startsWith('INSERT INTO cfdi_classifications'));
    expect(trail).toBeGreaterThan(0);
    expect(sql.slice(0, trail).filter((s) => s === 'SELECT tenant_id FROM legal_entities WHERE id = $1')).toEqual([]);
    // 111 since MNE-001-527: the row, its XML and its trail are closed inside
    // the bill's transaction, so those three statements no longer open and
    // scope a connection of their own each.
    expect(sql).toHaveLength(111);

    const [row] = (await query<{ tenant_id: string; status: string; case_id: string }>(
      `SELECT tenant_id, status, case_id FROM cfdi_classifications WHERE entity_id = $1 AND cfdi_uuid = $2`,
      [f.entityId, uuid]
    )).rows;
    expect(row).toEqual({ tenant_id: f.tenantId, status: 'posted', case_id: 'ingreso_recibido_ppd' });
    const billId = (value.bill as { id: string }).id;
    const lines = (await query<{ lines: string[] }>(
      `SELECT array_agg(a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text
                        ORDER BY a.code COLLATE "C") AS lines
         FROM bills b
         JOIN journal_entry_lines l ON l.journal_entry_id = b.journal_entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE b.id = $1 AND b.entity_id = $2`,
      [billId, f.entityId]
    )).rows[0].lines;
    expect(lines).toEqual(['1135 1280.0000/0', '2110 0/9280.0000', '6100 8000.0000/0']);
  }, 120_000);
});

describe('MNE-001-777 · POST /v1/payroll/pay-runs reads the period once', () => {
  let f: Fixture;
  let sibling: Fixture;
  let srv: Servidor;
  let schedule: string;
  let siblingSchedule: string;
  let months = 0;

  async function newSchedule(fx: Fixture): Promise<string> {
    const id = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, 'Monthly', 'monthly', 'MX', '2026-01-01', true)`,
      [id, fx.tenantId, fx.entityId]
    );
    return id;
  }

  async function newPeriod(fx: Fixture, onSchedule: string): Promise<string> {
    months += 1;
    const month = String(months).padStart(2, '0');
    const id = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [id, fx.tenantId, onSchedule, `2026-${month}-01`, `2026-${month}-28`]
    );
    return id;
  }

  const runsOf = async (period: string) =>
    (await query<{ run_type: string; status: string; tax_year_used: number; created_by: string }>(
      `SELECT run_type, status, tax_year_used, created_by FROM pay_runs WHERE pay_period_id = $1`,
      [period]
    )).rows;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-777 pay runs');
    sibling = await crearEntidadHermana(f, 'MNE-001-777 sibling');
    schedule = await newSchedule(f);
    siblingSchedule = await newSchedule(sibling);
    const payroll = Router();
    payroll.use((_req, _res, next) => (measuring ? door.run(true, next) : next()), negotiateLocale, payrollRouter);
    srv = await levantar([['/v1/payroll', payroll]], { ...sesionDe(f), permissions: ['payroll:read', 'payroll:create'] });
    await drainAttestations(60_000);
  }, 180_000);

  afterAll(async () => {
    await srv?.cerrar();
  });

  it('a run is created in 5 statements, with one read of its period', async () => {
    const period = await newPeriod(f, schedule);
    const { sql, value: made } = await counted(() => pedir(srv, 'POST', '/v1/payroll/pay-runs', { pay_period_id: period }));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(sql.filter((s) => s.includes('FROM pay_periods'))).toHaveLength(1);
    expect(sql).toHaveLength(5);
    expect([sql[0], sql[1], sql[4]]).toEqual(['BEGIN', 'SELECT set_config($1, $2, true)', 'COMMIT']);
    expect(await runsOf(period)).toEqual([{ run_type: 'regular', status: 'draft', tax_year_used: 2026, created_by: f.userId }]);
  });

  it.each([
    ['the sibling entity', true],
    ['nobody', false],
  ])('a period of %s is still 404 RESOURCE_NOT_FOUND, read once and rolled back, and no run is written', async (_who, theirs) => {
    const period = theirs ? await newPeriod(sibling, siblingSchedule) : uuidv4();
    const { sql, value: r } = await counted(() => pedir(srv, 'POST', '/v1/payroll/pay-runs', { pay_period_id: period }));
    expect(r.status, JSON.stringify(r.body)).toBe(404);
    expect((r.body as { errors: Array<{ code: string; message: string }> }).errors[0]).toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      message: `Pay period with id ${period} not found`,
    });
    expect(sql.filter((s) => s.includes('FROM pay_periods'))).toHaveLength(1);
    expect(sql).toEqual(['BEGIN', 'SELECT set_config($1, $2, true)', expect.stringContaining('FOR NO KEY UPDATE OF pay_periods'), 'ROLLBACK']);
    expect(await runsOf(period)).toEqual([]);
  });
});

describe('MNE-001-777 · balance generate and check read each value once', () => {
  let f: Fixture;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-777 balance');
    enterTenant(f.tenantId);
    await createJournalEntry(
      f.entityId, fechaEnPeriodo(1, 10), JournalEntryType.STANDARD, 'Venta de enero',
      [
        { account_id: f.cuentas['1140'], debit_amount: '7000.0000', credit_amount: null, description: 'Venta' },
        { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '7000.0000', description: 'Venta' },
      ],
      f.userId, { autoPost: true }
    );
    // February moves twelve accounts: the count must not grow with them.
    const debit = ['1111', '1120', '1140', '1210', '5100', '5200', '6100', '6200'];
    const credit: Array<[string, string]> = [['4100', '400.0000'], ['4200', '200.0000'], ['4400', '100.0000'], ['3100', '100.0000']];
    await createJournalEntry(
      f.entityId, fechaEnPeriodo(2, 10), JournalEntryType.STANDARD, 'Febrero de muchas cuentas',
      [
        ...debit.map((code) => ({ account_id: f.cuentas[code], debit_amount: '100.0000', credit_amount: null, description: code })),
        ...credit.map(([code, amount]) => ({ account_id: f.cuentas[code], debit_amount: null, credit_amount: amount, description: code })),
      ],
      f.userId, { autoPost: true }
    );
    await drainAttestations(3000);
  }, 180_000);

  it.each([
    [1, 2],
    [2, 12],
  ])('month %i, %i accounts moved: generate costs 76 statements in a dry run, check 76, and archiving 80', async (month, moved) => {
    enterTenant(f.tenantId);
    // The entries of beforeAll write their attestations in the background, four
    // statements each under the tenant. Wait for them before counting: a short
    // drain timed out on a loaded CI runner and one landed inside the dry run (76, when it cost 72).
    await drainAttestations(60_000);
    const period = f.periodos[month];
    const dry = await counted(() => generarBalanza(f.entityId, { periodo: period, dryRun: true }));
    const check = await counted(() => verificarBalanza(f.entityId, { periodo: period }));
    const kept = await counted(() => generarBalanza(f.entityId, { periodo: period, generadoPor: f.userId }));
    expect(dry.value.meta.cuentas).toBeGreaterThanOrEqual(moved);
    expect(dry.value.hallazgos.filter((h) => h.severity === 'blocking')).toEqual([]);
    expect({ dry: dry.sql.length, check: check.sql.length, kept: kept.sql.length }).toEqual({ dry: 76, check: 76, kept: 80 });
    // Each value is read once: the taxpayer, the levels policy, and the closing criterion.
    const reads = (needle: string) => dry.sql.filter((s) => s.includes(needle)).length;
    expect(reads('SELECT tenant_id, tax_id AS rfc')).toBe(1);
    expect(dry.sql.filter((s) => s.startsWith('INSERT INTO sat_anexo24_artefactos'))).toEqual([]);
    expect(kept.sql.filter((s) => s.startsWith('INSERT INTO sat_anexo24_artefactos'))).toHaveLength(1);
    // The same bytes either way, archived as generated.
    expect(kept.value.hash).toBe(dry.value.hash);
    expect(kept.value.artefacto?.hash_sha256).toBe(dry.value.hash);
    expect(check.value.conteo.blocking).toBe(0);
  });

  // MNE-001-941 seeds two more payroll accounts (6119 and 2137, the ISN): the
  // balance carries them at zero. Without those two the bytes are exactly the
  // ones develop 13f085c8 built (fc6b4d11… and 9153faf8…), measured. MNE-001-1003
  // seeds 1175 (cxc_terceros, 107.05), also at zero (bd62c4b4… and bf7d6a16…
  // without it; ec3295ce… and 2206684b… with it). MNE-001-915 seeds 1131, 1147
  // and 2122 (the month's IVA determination), also at zero: 92 accounts
  // (e953c0f1… and 8ae42d7a…). MNE-001-909 seeds 1137 (119.01), at zero too: 93,
  // and without its node the bytes are the ones before it, measured.
  it.each([
    [1, 'fb60b197cc146e31212e86ec47e43ddf199f4e8fcd177d7648b305470a473be4', null],
    [2, '4d40188c870d3a3e68cdc7f713c33ada1fe52055f6cc0ce0173acd1e0e12d541', { period_name: 'Periodo 1/2026', status: 'open' }],
  ])('month %i: the bytes, the opening balance and the findings are those develop 13f085c8 built, plus the ISN accounts, 1175, 1131, 1137, 1147 and 2122', async (month, hash, before) => {
    enterTenant(f.tenantId);
    const b = await generarBalanza(f.entityId, { periodo: f.periodos[month], dryRun: true });
    expect(b.hash).toBe(hash);
    expect(b.inicial).toMatchObject({ criterio: 'derivar_del_mayor', origen: 'mayor', firme: false, periodo_anterior: before, descuadres: [] });
    // The levels value the catalog fallback names is the one prepararBalanza read.
    expect(b.hallazgos.map((h) => [h.check, h.severity, h.detalle.includes("(niveles 'jerarquia_completa')")])).toEqual([
      ['cuentas-en-catalogo', 'warning', true],
      // MNE-001-1282: the test above archived this month's, and nobody sealed it.
      ['previous-submission', 'warning', false],
    ]);
    expect(b.meta).toMatchObject({ cuentas: 93, criterio_niveles: 'jerarquia_completa', criterio_sellado: 'nunca_sellar_en_el_sistema' });
  });

  it('a statement another task sends while a door runs is not counted', async () => {
    enterTenant(f.tenantId);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Started outside the door, like an attestation still in flight.
    const background = (async () => { await gate; await query(`SELECT 'outside the door'`); })();
    const c = await counted(async () => {
      release();
      await background;
      return query(`SELECT 'inside the door'`);
    });
    expect(c.sql.filter((s) => s.includes('outside the door'))).toEqual([]);
    expect(c.sql.filter((s) => s.includes('inside the door'))).toHaveLength(1);
  });
});
