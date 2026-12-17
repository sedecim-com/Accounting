import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import {
  incomeTaxInputForPayment,
  recordIncomeTaxInput,
  recordNoProfitCoefficient,
} from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { textIn, type KeyedText } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1507 · THE PROVISIONAL ISR DOES NOT USE A STALE COEFFICIENT
//
// LISR art. 14 fr. I takes the coefficient «correspondiente al último
// ejercicio de doce meses por el que se hubiera o debió haberse presentado
// declaración», and an older one only «Cuando en el último ejercicio de doce
// meses no resulte coeficiente de utilidad». The annual return is due within
// the three months after the year ends (art. 76 fr. V): the 2026 return, on
// 31 March 2027.
//
// THE ACCEPTANCE, BY HAND. Sales of 2027 1,000,000.00 (4100), coefficient
// 0.1000 from the 2025 return, rate 30 %, no losses, no PTU, nothing paid
// before; the 2025 return's accumulable income of 1,000,000.00 keeps the
// decree of DOF 13-11-2026 out (threshold 50 million).
//
//   January (due 17 Feb)   the 2026 return is not due yet: 2025 is the law's,
//   February (due 17 Mar)  1,000,000.00 × 0.1000 = 100,000.00, no finding
//   March (due 17 Apr)     the 2026 return was due on 31 Mar and is not
//   April (due 17 May)     captured: ISR-WP-COEFFICIENT-STALE names 2026.
//                          Before, April settled 100,000.00 × 30 % = 30,000.00
//                          with no word.
//   April, 2026 captured   «no coefficient» (a loss year): 2025's coefficient
//   as giving none         is the law's, 100,000.00 of profit again.
// ============================================================

let stale: Fixture;
let lossYear: Fixture;

const utc = (date: string): Date => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

/** A regime 601 company with 2027 open, its January sales and the 2025 return. */
async function company(name: string): Promise<Fixture> {
  const f = await crearInquilino(`Decision review 1507 coefficient ${name}`);
  await seedPolicies({ tenantId: f.tenantId });
  await query(`UPDATE legal_entities SET tax_regime = '601' WHERE id = $1 AND tenant_id = $2`, [f.entityId, f.tenantId]);
  const fy = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, 2027, '2027-01-01', '2027-12-31', true, 'open')`,
    [fy, f.entityId]
  );
  for (let m = 1; m <= 12; m++) {
    const end = new Date(Date.UTC(2027, m, 0)).toISOString().slice(0, 10);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [uuidv4(), fy, f.entityId, m, `Periodo ${m}/2027`, `2027-${String(m).padStart(2, '0')}-01`, end]
    );
  }
  await createJournalEntry(
    f.entityId, utc('2027-01-15'), JournalEntryType.STANDARD, 'Decision review #1507',
    [{ account_id: f.roles['cxc'], debit_amount: '1000000.00', credit_amount: null, description: 'x' },
     { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '1000000.00', description: 'x' }],
    f.userId, { autoPost: true }
  );
  const scope = entityScope(f.tenantId, f.entityId);
  const source = { sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20', sourceDocument: 'Synthetic annual return 2025' };
  await recordIncomeTaxInput(scope, { kind: 'profit_coefficient', value: '0.1000', ...source });
  await recordIncomeTaxInput(scope, { kind: 'accumulable_income', value: '1000000.00', ...source });
  return f;
}

const paper = (f: Fixture, month: number) =>
  buildProvisionalIncomeTaxWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2027, month });

const profit = (wp: Awaited<ReturnType<typeof paper>>) =>
  wp.settlement?.lines.find((l) => l.key === 'estimated_profit')?.cents;

beforeAll(async () => {
  stale = await company('stale');
  lossYear = await company('loss year');
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the coefficient of the last return filed or due (LISR art. 14 fr. I)', () => {
  it('April 2027, with the 2026 return due on 31 March and not captured, blocks naming 2026', async () => {
    const april = await paper(stale, 4);
    expect(april.settlement).toBeNull();
    expect(april.blockedBy).toEqual(['ISR-WP-COEFFICIENT-STALE']);
    expect(april.coefficient?.sourceFiscalYear).toBe(2025);
    const finding = april.findings.find((h) => h.codigo === 'ISR-WP-COEFFICIENT-STALE');
    expect(finding?.severidad).toBe('bloqueante');
    expect((finding?.mensaje as KeyedText).key).toBe('filing.workpaper.isr.finding_coefficient_stale');
    expect((finding?.mensaje as KeyedText).params).toMatchObject({ source: 2025, year: 2026, dueOn: '2027-05-17' });
    expect(textIn(finding!.mensaje, 'en')).toContain('`mnemosine annual figure record --kind profit_coefficient --year 2026`');
    expect(textIn(finding!.mensaje, 'en')).toContain('`--kind no_profit_coefficient --year 2026`');
    expect(textIn(finding!.mensaje, 'es')).toContain('la declaración de 2026');
  });

  it('March 2027 is due on 17 April, after the 2026 return was due: it blocks too', async () => {
    expect((await paper(stale, 3)).blockedBy).toEqual(['ISR-WP-COEFFICIENT-STALE']);
  });

  it.each([1, 2])('month %i of 2027 is due before 31 March: the 2025 coefficient is the law\'s, and it settles', async (month) => {
    const wp = await paper(stale, month);
    expect(wp.blockedBy).toEqual([]);
    expect(wp.findings.map((h) => h.codigo)).not.toContain('ISR-WP-COEFFICIENT-STALE');
    expect(profit(wp)).toBe('100000.00');
  });
});

describe('a return captured as giving no coefficient (LISR art. 14 fr. I, fourth paragraph)', () => {
  it('lets April use the 2025 coefficient; a later coefficient of 2026 takes over, and a later «none» takes it back', async () => {
    const scope = entityScope(lossYear.tenantId, lossYear.entityId);
    const filed = { sourceFiscalYear: 2026, sourceFiledOn: '2027-03-25', sourceDocument: 'Synthetic annual return 2026' };
    // The 2026 return is now the last FILED: the decree's test reads it.
    await recordIncomeTaxInput(scope, { kind: 'accumulable_income', value: '900000.00', ...filed });
    const none = await recordNoProfitCoefficient(scope, filed);
    expect(none).toMatchObject({ sourceFiscalYear: 2026, sourceFiledOn: '2027-03-25', sourceDocument: 'Synthetic annual return 2026' });

    const april = await paper(lossYear, 4);
    expect(april.blockedBy).toEqual([]);
    expect(april.coefficient?.sourceFiscalYear).toBe(2025);
    expect(profit(april)).toBe('100000.00');

    // An amended return that does give one: the newer capture is in force.
    await recordIncomeTaxInput(scope, { kind: 'profit_coefficient', value: '0.2000', ...filed, sourceFiledOn: '2027-04-10' });
    const amended = await paper(lossYear, 4);
    expect(amended.coefficient?.sourceFiscalYear).toBe(2026);
    expect(profit(amended)).toBe('200000.00');

    // And back: a «none» recorded after the coefficient sets it aside.
    await recordNoProfitCoefficient(scope, { ...filed, sourceFiledOn: '2027-04-20' });
    expect((await incomeTaxInputForPayment(scope, 'profit_coefficient', { fiscalYear: 2027, month: 4 }))?.sourceFiscalYear)
      .toBe(2025);
    expect(profit(await paper(lossYear, 4))).toBe('100000.00');
  });

  it('is append-only, as the coefficient is', async () => {
    await expect(query(`UPDATE income_tax_returns_without_coefficient SET source_document = 'x' WHERE entity_id = $1`,
      [lossYear.entityId])).rejects.toThrow(/append-only/);
    await expect(query(`DELETE FROM income_tax_returns_without_coefficient WHERE entity_id = $1`, [lossYear.entityId]))
      .rejects.toThrow(/append-only/);
  });
});
