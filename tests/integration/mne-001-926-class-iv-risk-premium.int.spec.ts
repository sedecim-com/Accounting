import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';
import Decimal from 'decimal.js';

// ============================================================
// MNE-001-926 (#1076) · THE MEAN WORK-RISK PREMIUM OF CLASS IV IS 4.65325 %
//
// LSS art. 73, the table of mean premiums in per cent: «Clase I 0.54355»,
// «Clase II 1.13065», «Clase III 2.59840», «Clase IV 4.65325», «Clase V
// 7.58875». Migration 009 seeded class IV as 0.046325.
//
// THE CORRECTION IS TESTED BY RUNNING IT, as migration 070's is: on a database
// of its own, migrated with every file but the correction, so the seeded value
// is the one migration 009 leaves on any deployed installation. The census
// reads that same database, after rows written here by hand.
//
// THE FIGURES ARE WORKED BY HAND. SBC 874.42, class IV:
//   15 days, base 13 116.30:  × 0.046325  = 607.6126  → 607.61 (seeded)
//                             × 0.0465325 = 610.3342  → 610.33 (the law)
//     left unpaid: 13 116.30 × 0.0002075 = 2.7216     → 2.72
//   16 days, base 13 990.72:  × 0.0002075 = 2.9031    → 2.90
//   two receipts of 15 days and one of 16: base 40 223.32, unpaid 2.72 + 2.72 + 2.90 = 8.34.
// ============================================================

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const BASE = `mnem_926_${randomBytes(4).toString('hex')}`;
const DIR = path.join(__dirname, '..', '..', 'src', 'database', 'migrations');

let db: pg.Client;

/** The employer calculator reads its yearly parameters from the database under test, not from the shared one. */
vi.mock('../../src/services/payroll/tax-engine/tax-tables.js', async (original) => ({
  ...(await original<typeof import('../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: async (_jurisdiction: string, _year: number, day: string) => {
    const r = await db.query<{ params: Record<string, unknown> }>(
      `SELECT params FROM tax_parameters
        WHERE jurisdiction = 'MX' AND effective_from <= $1::date AND (effective_to IS NULL OR effective_to >= $1::date)
        ORDER BY effective_from DESC LIMIT 1`,
      [day]
    );
    return r.rows[0].params;
  },
}));

import { MexicoImssEmployerCalculator } from '../../src/services/payroll/mx/imss-calculator.js';
import { classMeanPercent } from '../../src/services/payroll/mx/risk-premium.js';
import {
  CORRECTION_FILE_SUFFIX,
  SEEDED_CLASS_IV_PREMIUM,
  censusClassFourRiskPremium,
} from '../../src/services/payroll/mx/risk-premium-census.js';

/** The correction, by what its name says: its number is given when its pull request goes up. */
const CORRECTION = fs.readdirSync(DIR).filter((f) => f.endsWith(CORRECTION_FILE_SUFFIX));
const earlier = (): string[] =>
  fs.readdirSync(DIR).filter((f) => f.endsWith('.sql') && !f.endsWith(CORRECTION_FILE_SUFFIX)).sort();
const correctionSql = (): string => fs.readFileSync(path.join(DIR, CORRECTION[0]), 'utf-8');

const withDatabase = (url: string, name: string): string => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

interface Notice { severity: string; message: string }
let admin: pg.Client;
let notices: Notice[] = [];

/** Runs the correction as `migrate.ts` does: the file and its row of `public.migrations` in one transaction. */
async function runCorrection(): Promise<Error | undefined> {
  await db.query('BEGIN');
  try {
    await db.query(correctionSql());
    await db.query('INSERT INTO public.migrations (filename) VALUES ($1)', [CORRECTION[0]]);
    await db.query('COMMIT');
    return undefined;
  } catch (e) {
    await db.query('ROLLBACK');
    return e as Error;
  }
}

/** The class IV premium of each Mexican window, oldest first, as numbers. */
async function classFour(): Promise<string[]> {
  const r = await db.query<{ row: string }>(
    `SELECT tax_year || ' ' || effective_from::text || ' ' ||
            (params #>> '{imss_employer,riesgo_trabajo_clase_4}')::numeric::text AS row
       FROM tax_parameters WHERE jurisdiction = 'MX' ORDER BY effective_from`
  );
  return r.rows.map((x) => x.row);
}

const recorded = async (): Promise<number> =>
  Number((await db.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM public.migrations WHERE filename = $1', [CORRECTION[0]]
  )).rows[0].n);

/**
 * The work-risk branch of the employer quota for an SBC of 874.42, 1 to 15 November 2026, of a registration
 * on the class IV mean. Since MNE-001-927 the premium is the registration's: a class-mean row carries the
 * value of the table on its first day, the one `entity risk-premium add --class IV` reads (`classMeanPercent`).
 */
async function riskOfTheFortnight(): Promise<string> {
  const premiumPercent = await classMeanPercent(4, '2026-11-01');
  const out = await new MexicoImssEmployerCalculator().calculate({
    taxable_wages: 0, pay_frequency: 'quincenal', tax_year: 2026, sbc_daily: 874.42, riesgo_puesto: '04',
    days_in_period: 15, period_start: '2026-11-01', period_end: '2026-11-15', pay_date: '2026-11-15',
    imss_old_age_band_edge: 'above_upper_edge', imss_quota_rounding: 'total_to_the_cent',
    imss_minimum_wage_area: { zone: 'general', rule: 'general_zone', declared: false },
    imss_risk_premiums: {
      registration: 'A1234567890',
      windows: [{ seq: 1, kind: 'class_mean', riskClass: 4, premiumPercent, from: '2026-11-01', to: '2027-02-28', source: 'class IV mean' }],
    },
  });
  return new Decimal(out.breakdown?.riesgo_trabajo ?? 0).toFixed(2);
}

// ── The rows the census reads, written by hand: one tenant, two entities. ──
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TENANT = id(1);
const ENTITY = id(10);
const SIBLING = id(11);
const RUN = { october: id(40), novemberDraft: id(41), octoberSecondHalf: id(42), sibling: id(43), december: id(44) };
const scope = { tenantId: TENANT, entityId: ENTITY };

async function entity(entityId: string, organizationId: string, name: string): Promise<void> {
  await db.query(`INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, $3, 'holding')`, [
    organizationId, TENANT, name,
  ]);
  await db.query(
    `INSERT INTO legal_entities (id, organization_id, tenant_id, name, entity_type, tax_id, tax_id_type, incorporation_country)
     VALUES ($1, $2, $3, $4, 'sa', 'XAXX010101000', 'rfc', 'MX')`,
    [entityId, organizationId, TENANT, name]
  );
}

async function employee(employeeId: string, entityId: string, number: string, riskClass: string): Promise<void> {
  await db.query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date,
       country_code, rfc, sbc, riesgo_puesto)
     VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba', '2024-01-01', 'MX', 'XAXX010101000', 874.42, $5)`,
    [employeeId, TENANT, entityId, number, riskClass]
  );
}

/** A run of a fortnight of its own, in `status`, with one receipt per `[employee, base]`. */
async function run(
  runId: string, entityId: string, [start, end]: [string, string], status: string,
  receipts: Array<[string, string]>, writtenAt = '2026-01-01T00:00:00Z'
): Promise<void> {
  const scheduleId = runId.replace(/^0000/, '1111');
  const periodId = runId.replace(/^0000/, '2222');
  await db.query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01')`,
    [scheduleId, TENANT, entityId, `Quincenal ${runId.slice(-2)}`]
  );
  await db.query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
     VALUES ($1, $2, $3, $4, $5, $5, 2026)`,
    [periodId, TENANT, scheduleId, start, end]
  );
  await db.query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, tax_year_used, status) VALUES ($1, $2, $3, 2026, $4)`,
    [runId, TENANT, periodId, status]
  );
  for (const [employeeId, base] of receipts) {
    await db.query(
      `INSERT INTO paychecks (tenant_id, pay_run_id, employee_id, taxable_wages_imss, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [TENANT, runId, employeeId, base, writtenAt]
    );
  }
}

const EMPLOYEE = { classFour: id(20), otherClassFour: id(21), classOne: id(22), ofSibling: id(23) };

beforeAll(async () => {
  if (!ADMIN) throw new Error('TEST_ADMIN_DATABASE_URL, MIGRATION_DATABASE_URL or DATABASE_URL is needed');
  admin = new pg.Client({ connectionString: withDatabase(ADMIN, 'postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${BASE}`);
  db = new pg.Client({ connectionString: withDatabase(ADMIN, BASE) });
  await db.connect();
  // NOTICE and WARNING travel on libpq's asynchronous channel, not in the result.
  (db as unknown as { on(event: 'notice', cb: (n: { severity?: string; message?: string }) => void): void }).on(
    'notice', (n) => notices.push({ severity: n.severity ?? '', message: n.message ?? '' })
  );
  // The floor of the runner, at session level, as in production (migrate.ts).
  await db.query('SET row_security = off');
  await db.query(`
    CREATE TABLE IF NOT EXISTS public.migrations (
      id SERIAL PRIMARY KEY, filename VARCHAR(255) UNIQUE NOT NULL, executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  for (const file of earlier()) {
    await db.query('BEGIN');
    await db.query(fs.readFileSync(path.join(DIR, file), 'utf-8'));
    await db.query('INSERT INTO public.migrations (filename) VALUES ($1)', [file]);
    await db.query('COMMIT');
  }

  // Two windows a firm loaded itself: 2027 copied from the seed, and 2028 with a premium of its own.
  await db.query(
    `INSERT INTO tax_parameters (jurisdiction, tax_year, params, effective_from, effective_to)
     SELECT 'MX', 2027, params, '2027-01-01', '2027-12-31' FROM tax_parameters
      WHERE jurisdiction = 'MX' AND effective_from = '2026-02-01'`
  );
  await db.query(
    `INSERT INTO tax_parameters (jurisdiction, tax_year, params, effective_from, effective_to)
     SELECT 'MX', 2028, jsonb_set(params, '{imss_employer,riesgo_trabajo_clase_4}', '0.05'), '2028-01-01', NULL
       FROM tax_parameters WHERE jurisdiction = 'MX' AND effective_from = '2026-02-01'`
  );

  await entity(ENTITY, id(2), 'Entidad de prueba');
  await entity(SIBLING, id(3), 'Entidad hermana');
  await employee(EMPLOYEE.classFour, ENTITY, 'B-002', '04');
  await employee(EMPLOYEE.otherClassFour, ENTITY, 'A-001', '04');
  await employee(EMPLOYEE.classOne, ENTITY, 'C-003', '01');
  await employee(EMPLOYEE.ofSibling, SIBLING, 'S-001', '04');
  // Approved: two class IV receipts of 15 days, and one of class I that the census does not name.
  await run(RUN.october, ENTITY, ['2026-10-01', '2026-10-15'], 'approved', [
    [EMPLOYEE.classFour, '13116.30'], [EMPLOYEE.otherClassFour, '13116.30'], [EMPLOYEE.classOne, '13116.30'],
  ]);
  // Calculated and never approved: not a receipt anybody was paid with.
  await run(RUN.novemberDraft, ENTITY, ['2026-11-01', '2026-11-15'], 'calculated', [[EMPLOYEE.classFour, '13116.30']]);
  // Paid: 16 days, and a second receipt of the period with no base left (the days contribute once).
  await run(RUN.octoberSecondHalf, ENTITY, ['2026-10-16', '2026-10-31'], 'paid', [
    [EMPLOYEE.classFour, '13990.72'], [EMPLOYEE.otherClassFour, '0'],
  ]);
  await run(RUN.sibling, SIBLING, ['2026-10-01', '2026-10-15'], 'approved', [[EMPLOYEE.ofSibling, '13116.30']]);
}, 900_000);

afterAll(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${BASE}`);
  await admin?.end();
});

beforeEach(() => {
  notices = [];
});

describe('the mean work-risk premium of class IV, on an installation that carried the seeded value', () => {
  it('the bench: every migration but the correction is applied, and class IV holds 0.046325 where the other four hold the table of art. 73', async () => {
    expect(CORRECTION, 'one file, and only one, carries the correction').toHaveLength(1);
    const applied = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM public.migrations');
    expect(Number(applied.rows[0].n)).toBe(earlier().length);
    expect(await recorded()).toBe(0);
    expect(await classFour()).toEqual([
      `2026 2026-01-01 ${SEEDED_CLASS_IV_PREMIUM}`, `2026 2026-02-01 ${SEEDED_CLASS_IV_PREMIUM}`,
      `2027 2027-01-01 ${SEEDED_CLASS_IV_PREMIUM}`, '2028 2028-01-01 0.05',
    ]);
    const others = await db.query<{ classes: string }>(
      `SELECT DISTINCT concat_ws(' ', (params #>> '{imss_employer,riesgo_trabajo_clase_1}')::numeric,
              (params #>> '{imss_employer,riesgo_trabajo_clase_2}')::numeric,
              (params #>> '{imss_employer,riesgo_trabajo_clase_3}')::numeric,
              (params #>> '{imss_employer,riesgo_trabajo_clase_5}')::numeric) AS classes
         FROM tax_parameters WHERE jurisdiction = 'MX'`
    );
    // 0.54355 %, 1.13065 %, 2.59840 % and 7.58875 %.
    expect(others.rows.map((r) => r.classes)).toEqual(['0.0054355 0.0113065 0.025984 0.0758875']);
  });

  it('RED before the correction: an SBC of 874.42 for 15 days in class IV pays 607.61 of work risk', async () => {
    expect(await riskOfTheFortnight()).toBe('607.61');
  });

  it('the census before the correction names the receipts and states no difference: the value in force is still the seeded one', async () => {
    const census = await censusClassFourRiskPremium(scope, db);
    expect(census.correctedAt).toBeNull();
    expect(census.runs.map((r) => `${r.runId} ${r.status} ${r.premiumInForce} ${r.base} ${String(r.unpaid)}`)).toEqual([
      `${RUN.october} approved ${SEEDED_CLASS_IV_PREMIUM} 26232.60 null`,
      `${RUN.octoberSecondHalf} paid ${SEEDED_CLASS_IV_PREMIUM} 13990.72 null`,
    ]);
    expect({ base: census.base, unpaid: census.unpaid }).toEqual({ base: '40223.32', unpaid: null });
  });

  it('if something keeps the UPDATE from a row, the guard stops the upgrade and it is not recorded', async () => {
    // A deliberate artifice, as in migration 070's spec: by the real road the guard cannot be reached.
    await db.query(`
      CREATE FUNCTION block_tax_parameters() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER block_tax_parameters BEFORE UPDATE ON tax_parameters
        FOR EACH ROW EXECUTE FUNCTION block_tax_parameters();`);
    const error = await runCorrection();
    await db.query('DROP TRIGGER block_tax_parameters ON tax_parameters; DROP FUNCTION block_tax_parameters();');
    expect(error?.message).toBe('The mean work-risk premium of class IV is still 0.046325 in 3 row(s) of tax_parameters');
    expect(await recorded()).toBe(0);
    expect((await classFour())[0]).toBe(`2026 2026-01-01 ${SEEDED_CLASS_IV_PREMIUM}`);
  });

  it('the correction leaves 0.0465325 in every window that held the seeded value, names the one with another value and touches no other class', async () => {
    expect(await runCorrection()).toBeUndefined();
    expect(await recorded()).toBe(1);
    expect(await classFour()).toEqual([
      '2026 2026-01-01 0.0465325', '2026 2026-02-01 0.0465325', '2027 2027-01-01 0.0465325', '2028 2028-01-01 0.05',
    ]);
    expect(notices.filter((n) => n.severity === 'NOTICE').map((n) => n.message)).toEqual([
      'Mean work-risk premium of class IV corrected to 0.0465325 in 3 window(s) of tax_parameters',
    ]);
    expect(notices.filter((n) => n.severity === 'WARNING').map((n) => n.message)).toEqual([
      'tax_parameters MX/2028 from 2028-01-01 has the mean work-risk premium of class IV at 0.05 (LSS art. 73 says ' +
        '0.0465325): it is not touched, but it should be explained',
    ]);
    // Nothing else of the row moved: the rest of the employer block is what the seed left.
    const rest = await db.query<{ n: string }>(
      `SELECT count(DISTINCT (params #> '{imss_employer}') - 'riesgo_trabajo_clase_4')::text AS n
         FROM tax_parameters WHERE jurisdiction = 'MX'`
    );
    expect(rest.rows[0].n).toBe('1');
  });

  it('ACCEPTANCE: after the correction the same fortnight pays 610.33 of work risk', async () => {
    expect(await riskOfTheFortnight()).toBe('610.33');
  });

  it('the census after it: each receipt written before the correction, its base and the premium left unpaid, and nothing is written', async () => {
    // A receipt calculated after the correction paid the right premium: it is not in the census.
    await run(RUN.december, ENTITY, ['2026-12-01', '2026-12-15'], 'approved', [[EMPLOYEE.classFour, '13116.30']],
      '2099-01-01T00:00:00Z');
    await db.query('BEGIN TRANSACTION READ ONLY');
    const census = await censusClassFourRiskPremium(scope, db);
    await db.query('COMMIT');

    const appliedAt = await db.query<{ at: Date }>(
      'SELECT executed_at AS at FROM public.migrations WHERE filename = $1', [CORRECTION[0]]
    );
    expect(census.correctedAt).toBe(appliedAt.rows[0].at.toISOString());
    expect(census.runs).toEqual([
      {
        runId: RUN.october, status: 'approved', periodStart: '2026-10-01', periodEnd: '2026-10-15',
        payDate: '2026-10-15', premiumInForce: '0.0465325', base: '26232.60', unpaid: '5.44',
        receipts: [
          { paycheckId: expect.any(String) as string, employeeNumber: 'A-001', base: '13116.30', unpaid: '2.72' },
          { paycheckId: expect.any(String) as string, employeeNumber: 'B-002', base: '13116.30', unpaid: '2.72' },
        ],
      },
      {
        runId: RUN.octoberSecondHalf, status: 'paid', periodStart: '2026-10-16', periodEnd: '2026-10-31',
        payDate: '2026-10-31', premiumInForce: '0.0465325', base: '13990.72', unpaid: '2.90',
        receipts: [{ paycheckId: expect.any(String) as string, employeeNumber: 'B-002', base: '13990.72', unpaid: '2.90' }],
      },
    ]);
    expect({ base: census.base, unpaid: census.unpaid }).toEqual({ base: '40223.32', unpaid: '8.34' });
  });

  it('the census is of one entity: the sibling has its own receipt, and an entity with none has an empty census that still says when the correction ran', async () => {
    const sibling = await censusClassFourRiskPremium({ tenantId: TENANT, entityId: SIBLING }, db);
    expect(sibling.runs.map((r) => `${r.runId} ${String(r.unpaid)}`)).toEqual([`${RUN.sibling} 2.72`]);
    const nobody = await censusClassFourRiskPremium({ tenantId: TENANT, entityId: id(99) }, db);
    expect({ runs: nobody.runs, base: nobody.base, unpaid: nobody.unpaid }).toEqual({ runs: [], base: '0.00', unpaid: null });
    expect(nobody.correctedAt).not.toBeNull();
    // Another tenant reads nothing of this one.
    expect((await censusClassFourRiskPremium({ tenantId: id(98), entityId: ENTITY }, db)).runs).toEqual([]);
  });

  it('run again by hand, the correction finds nothing to correct and still names the window with another value', async () => {
    await db.query(correctionSql());
    expect(notices.filter((n) => n.severity === 'NOTICE').map((n) => n.message)).toEqual([
      'Mean work-risk premium of class IV corrected to 0.0465325 in 0 window(s) of tax_parameters',
    ]);
    expect(notices.filter((n) => n.severity === 'WARNING')).toHaveLength(1);
  });
});
