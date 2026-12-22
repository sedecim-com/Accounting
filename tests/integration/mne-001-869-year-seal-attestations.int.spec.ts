import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import {
  acceptSealOverUnsealedMonths,
  closeOverEarlierOpenPeriods,
  crearInquilino,
  type Fixture,
} from './helpers/tenant-fixture.js';
import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { getPeriodCloseStatus, hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { signYearCloseAttestation } from '../../src/services/accounting/year-close-attestations.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-869 (#1068) · THE SEAL OF THE FISCAL YEAR WAITS FOR ITS MONTHS'
// REVALUATION AND ACCRUAL, AND FOR THE THREE SIGNED ATTESTATIONS.
//
// Each tenant seals 2026 by its December (the fixture keeps twelve periods)
// over the eleven months it never closed, which is not what this spec tests
// (acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods). Hand figures:
// USD 1,000.00 into the bank on 10 November 2026 at 17.5000, book 17,500.00;
// November closes at 18.0000, so its revaluation owes a gain of 500.00 (NIF
// B-15); the dollars leave on 5 December at 17.5000, so December holds none.
// ============================================================

const DECEMBER = 12;
const NOVEMBER = 11;

async function refusal(act: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await act;
  } catch (err) {
    return err as { code?: string; message: string };
  }
  throw new Error('expected the act to be refused');
}

async function newYear(name: string, answers: Record<string, string> = {}): Promise<Fixture> {
  const f = await crearInquilino(name);
  await acceptSealOverUnsealedMonths(f);
  await closeOverEarlierOpenPeriods(f);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  for (const [key, value] of Object.entries(answers)) {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, value, f.userId);
  }
  return f;
}

const box = async (f: Fixture, code: string) =>
  (await getPeriodCloseStatus(f.periodos[DECEMBER], f.entityId)).checklist.find((c) => c.codigo === code);

const sign = (f: Fixture, kind: string, year = 2026) =>
  signYearCloseAttestation(
    { tenantId: f.tenantId, entityId: f.entityId },
    { year, kind, statement: `${kind}: reviewed for 2026 by the controller.`, signedBy: f.userId }
  );

async function usd(f: Fixture, day: string, side: 'in' | 'out'): Promise<void> {
  const bank = { account_id: f.roles.banco, description: 'USD 1000', currency_code: 'USD', exchange_rate: '17.5000' };
  const lines =
    side === 'in'
      ? [
          { ...bank, debit_amount: '17500.0000', credit_amount: null, foreign_debit: '1000.0000' },
          { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '17500.0000', description: 'export sale' },
        ]
      : [
          { account_id: f.cuentas['5100'], debit_amount: '17500.0000', credit_amount: null, description: 'import' },
          { ...bank, debit_amount: null, credit_amount: '17500.0000', foreign_credit: '1000.0000' },
        ];
  await createJournalEntry(f.entityId, day, JournalEntryType.STANDARD, `USD 1000 ${side}`, lines, f.userId, { autoPost: true });
}

apartarCatalogos('exchange_rates');

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-869 · the three attestations of 2026', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await newYear('MNE-001-869 attestations');
  });

  it('the soft close of December only warns; the seal is refused naming the three, and December stays soft-closed', async () => {
    await withTenant(f.tenantId, async () => {
      expect(await box(f, 'year-attestations-signed')).toMatchObject({ is_complete: false, severity: 'warning' });
      await softClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId);
      const refused = await refusal(hardClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId, 'year end'));
      expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
      expect(refused.message).toMatch(
        /Not signed for the fiscal year: going_concern \(NIF A-2, going concern uncertainties\), subsequent_events \(NIF B-13\), inflationary_environment \(NIF B-10\)/
      );
      const status = await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [f.periodos[DECEMBER]]);
      expect(status.rows[0].status).toBe('soft_close');
    });
  });

  it('a signature keeps who signed, when, the text and its norm, and is never edited or deleted', async () => {
    await withTenant(f.tenantId, async () => {
      const signed = await sign(f, 'going_concern');
      expect(signed).toMatchObject({
        kind: 'going_concern', year: 2026, source: 'NIF A-2, going concern uncertainties', signed_by: f.userId,
        statement: 'going_concern: reviewed for 2026 by the controller.',
      });
      expect(signed.signed_at).toMatch(/^2\d{3}-/);
      await expect(query('UPDATE year_close_attestations SET statement = $2 WHERE id = $1', [signed.id, 'edited'])).rejects.toThrow(/append-only/);
      await expect(query('DELETE FROM year_close_attestations WHERE id = $1', [signed.id])).rejects.toThrow(/append-only/);
    });
  });

  it('a year the entity does not have, or an entity of another tenant, is not found and nothing is written', async () => {
    await withTenant(f.tenantId, async () => {
      await expect(sign(f, 'going_concern', 2031)).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
      const other = { tenantId: uuidv4(), entityId: f.entityId };
      await expect(
        signYearCloseAttestation(other, { year: 2026, kind: 'going_concern', statement: 'x', signedBy: f.userId })
      ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
      const rows = await query<{ n: number }>('SELECT count(*)::int AS n FROM year_close_attestations WHERE entity_id = $1', [f.entityId]);
      expect(rows.rows[0].n).toBe(1);
    });
  });

  it('with two kinds signed the seal names only the third, and closing explain lists it', async () => {
    await withTenant(f.tenantId, async () => {
      await sign(f, 'subsequent_events');
      const refused = await refusal(hardClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId, 'year end'));
      expect(refused.message).toMatch(/Not signed for the fiscal year: inflationary_environment \(NIF B-10\) \(/);
      const e = await explainCloseCheck(f.entityId, f.periodos[DECEMBER], 'year-attestations-signed');
      expect(e.total).toBe(1);
      expect(e.renglones).toEqual([{ kind: 'inflationary_environment', source: 'NIF B-10' }]);
    });
  });

  it('with the three signed the year seals', async () => {
    await withTenant(f.tenantId, async () => {
      await sign(f, 'inflationary_environment');
      expect(await box(f, 'year-attestations-signed')).toMatchObject({ is_complete: true });
      const sealed = await hardClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId, 'year end');
      expect(sealed.status).toBe('hard_close');
    });
  });
});

describe('MNE-001-869 · under year_seal_attestations = warn', () => {
  it('the year seals with nothing signed, and the checklist warns', async () => {
    const g = await newYear('MNE-001-869 attestations warn', { year_seal_attestations: 'warn' });
    await withTenant(g.tenantId, async () => {
      await softClosePeriod(g.periodos[DECEMBER], g.entityId, g.userId);
      expect(await box(g, 'year-attestations-signed')).toMatchObject({ is_complete: false, severity: 'warning' });
      const sealed = await hardClosePeriod(g.periodos[DECEMBER], g.entityId, g.userId, 'year end');
      expect(sealed.status).toBe('hard_close');
    });
  });
});

describe('MNE-001-869 · a month of the year without its revaluation', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await newYear('MNE-001-869 November unrevalued', { year_seal_attestations: 'warn' });
    await withTenant(f.tenantId, async () => {
      await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-11-30', tasa: '18.0000', fuente: 'dof', creadoPor: f.userId });
      await usd(f, '2026-11-10', 'in');
      await usd(f, '2026-12-05', 'out');
    });
  });

  it('before the seal the box warns naming November; at the seal it is refused naming it', async () => {
    await withTenant(f.tenantId, async () => {
      const b = await box(f, 'year-months-revalued-accrued');
      expect(b).toMatchObject({ is_complete: false, severity: 'warning' });
      expect(b?.details).toBe('Months of the fiscal year without them: Periodo 11/2026 (revaluation)');
      const e = await explainCloseCheck(f.entityId, f.periodos[DECEMBER], 'year-months-revalued-accrued');
      expect(e.renglones).toEqual([{ period_name: 'Periodo 11/2026', revaluation: true, accrual: false }]);
      await softClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId);
      const refused = await refusal(hardClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId, 'year end'));
      expect(refused.code).toBe('CANNOT_CLOSE_PERIOD');
      expect(refused.message).toMatch(/Every month of the fiscal year has its revaluation and its benefit accrual: .*Periodo 11\/2026 \(revaluation\)/);
    });
  });

  it('under fx_revaluation_missing_at_close = warn the year seals and the box only warns', async () => {
    await withTenant(f.tenantId, async () => {
      await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'fx_revaluation_missing_at_close', 'warn', f.userId);
      expect(await box(f, 'year-months-revalued-accrued')).toMatchObject({ is_complete: false, severity: 'warning' });
      const sealed = await hardClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId, 'year end');
      expect(sealed.status).toBe('hard_close');
    });
  });
});

describe('MNE-001-869 · the same November, revalued before December closes', () => {
  it('the box is green and the year seals', async () => {
    const f = await newYear('MNE-001-869 November revalued', { year_seal_attestations: 'warn' });
    await withTenant(f.tenantId, async () => {
      await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-11-30', tasa: '18.0000', fuente: 'dof', creadoPor: f.userId });
      await usd(f, '2026-11-10', 'in');
      await usd(f, '2026-12-05', 'out');
      const run = await revalueForeignBalances({ tenantId: f.tenantId, entityId: f.entityId }, f.periodos[NOVEMBER], f.userId);
      expect(run.gain).toBe('500.0000');
      expect(await box(f, 'year-months-revalued-accrued')).toMatchObject({ is_complete: true, details: undefined });
      await softClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId);
      expect((await hardClosePeriod(f.periodos[DECEMBER], f.entityId, f.userId, 'year end')).status).toBe('hard_close');
    });
  });
});

describe('MNE-001-869 · a month sealed without its benefit accrual', () => {
  it('January, sealed under warn, is named from the checklist its seal kept', async () => {
    const f = await newYear('MNE-001-869 January not accrued', {
      year_seal_attestations: 'warn', benefit_accrual_missing_at_close: 'warn',
    });
    await withTenant(f.tenantId, async () => {
      const schedule = uuidv4();
      await query(
        `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
         VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
        [schedule, f.tenantId, f.entityId]
      );
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, status,
           country_code, rfc, curp, nss, sbc, annual_salary, riesgo_puesto, tipo_regimen_sat, pay_schedule_id, salary_type, currency_code)
         VALUES ($1, $2, $3, 'E-869', 'Trabajador', 'De Prueba', '2024-01-01', 'active', 'MX', 'XAXX010101000',
           'XAXX010101HDFXXX01', '12345678901', '1049.3200', '365000.00', '01', '02', $4, 'salary', 'MXN')`,
        [uuidv4(), f.tenantId, f.entityId, schedule]
      );
      await softClosePeriod(f.periodos[1], f.entityId, f.userId);
      await hardClosePeriod(f.periodos[1], f.entityId, f.userId);
      const b = await box(f, 'year-months-revalued-accrued');
      expect(b).toMatchObject({ is_complete: false, severity: 'warning' });
      // January can no longer be planned (it is sealed): what names it is the checklist its seal kept.
      expect(b?.details).toMatch(/^Months of the fiscal year without them: Periodo 1\/2026 \(benefit accrual\); Periodo 2\/2026 \(benefit accrual\);/);
      const kept = await query<{ box: { is_complete: boolean } }>(
        `SELECT b AS box FROM fiscal_periods, jsonb_array_elements(close_checklist) b
          WHERE id = $1 AND b->>'codigo' = 'benefits-accrued'`,
        [f.periodos[1]]
      );
      expect(kept.rows[0].box.is_complete).toBe(false);
    });
  });
});

describe('MNE-001-869 · an entity of the United States', () => {
  it('its year has no attestations box: NIF A-2 (going concern uncertainties), B-13 and B-10 are Mexican norms', async () => {
    const us = await crearInquilino('MNE-001-869 Delaware', { pais: 'US' });
    await withTenant(us.tenantId, async () => {
      const last = Math.max(...Object.keys(us.periodos).map(Number));
      const status = await getPeriodCloseStatus(us.periodos[last], us.entityId);
      expect(status.checklist.map((c) => c.codigo)).not.toContain('year-attestations-signed');
      expect(status.checklist.map((c) => c.codigo)).toContain('year-months-revalued-accrued');
    });
  });
});
