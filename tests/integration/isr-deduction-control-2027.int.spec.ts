import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  lastFiledAnnualReturnYear,
  recordIncomeTaxInput,
  type IncomeTaxInputKind,
} from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import {
  buildProvisionalIncomeTaxWorkpaper,
  type ProvisionalIncomeTaxWorkpaper,
} from '../../src/services/fiscal/provisional-income-tax.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { textIn } from '../../src/utils/errors.js';

// ============================================================
// #1486 · THE PROVISIONAL ISR UNDER THE LISR REFORM OF DOF 13-11-2026, BY HAND
//
// Every company is of regime 601, with cumulative income of 10 000 000.00 in
// the month of the payment, a profit coefficient of 0.0500, the 30 % rate and
// pending losses of 400 000.00 updated through the previous December (so the
// January payment needs no INPC), no PTU and no prior payments. The year
// before was filed on 10 February, before the January payment is due (17 Feb).
//
//   art. 14 alone      10 000 000 × 0.0500 = 500 000 − 400 000 = 100 000
//                      × 30 % = 30 000
//   2027, deductions   57 000 000 ≤ 0.9667 × 60 000 000 = 58 002 000:
//   within the share   coefficient 0.05 × 1.0658 = 0.05329 → 532 900
//                      cap 0.5000 × 532 900 = 266 450 < 400 000
//                      base 266 450 × 30 % = 79 935
//   2027, deductions   59 000 000 > 58 002 000: 0.05 × 2.6162 = 0.13081
//   above the share    → 1 308 100, cap 654 050 > 400 000: all of it
//                      base 908 100 × 30 % = 272 430
//   2028, art. 78-D    500 000, cap 250 000, base 250 000 × 30 % = 75 000
// ============================================================

let within: ProvisionalIncomeTaxWorkpaper;
let above: ProvisionalIncomeTaxWorkpaper;
let art78d: ProvisionalIncomeTaxWorkpaper;
let under: ProvisionalIncomeTaxWorkpaper;
let excluded: ProvisionalIncomeTaxWorkpaper;
let missing: ProvisionalIncomeTaxWorkpaper;
let late: Fixture;
let withinCompany: Fixture;

const utc = (date: string): Date => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

/** The fixture opens 2026 only: a payment of 2027 or 2028 needs its year open. */
async function openYear(f: Fixture, year: number): Promise<void> {
  const fy = uuidv4();
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, $3, $4, $5, true, 'open')`,
    [fy, f.entityId, year, `${year}-01-01`, `${year}-12-31`]
  );
  for (let m = 1; m <= 12; m++) {
    const end = new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [uuidv4(), fy, f.entityId, m, `Periodo ${m}/${year}`, `${year}-${String(m).padStart(2, '0')}-01`, end]
    );
  }
}

/** A company of regime 601 with the January sales and the return of the year before, as `figures` says. */
async function company(
  name: string, year: number, figures: Partial<Record<IncomeTaxInputKind, string>>
): Promise<Fixture> {
  const f = await crearInquilino(`#1486 ${name}`);
  await seedPolicies({ tenantId: f.tenantId });
  await query(`UPDATE legal_entities SET tax_regime = '601' WHERE id = $1 AND tenant_id = $2`, [f.entityId, f.tenantId]);
  await openYear(f, year);
  await createJournalEntry(
    f.entityId, utc(`${year}-01-15`), JournalEntryType.STANDARD, '#1486',
    [{ account_id: f.roles['cxc'], debit_amount: '10000000.00', credit_amount: null, description: 'x' },
     { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '10000000.00', description: 'x' }],
    f.userId, { autoPost: true }
  );
  const scope = entityScope(f.tenantId, f.entityId);
  const source = { sourceFiscalYear: year - 1, sourceFiledOn: `${year}-02-10`, sourceDocument: `Declaración anual ${year - 1}` };
  for (const [kind, value] of Object.entries(figures) as Array<[IncomeTaxInputKind, string]>) {
    await recordIncomeTaxInput(scope, {
      kind, value, ...source, ...(kind === 'pending_tax_losses' ? { updatedThrough: `${year - 1}-12` } : {}),
    });
  }
  return f;
}

const january = (f: Fixture, year: number) =>
  buildProvisionalIncomeTaxWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year, month: 1 });

const BASE = { profit_coefficient: '0.0500', pending_tax_losses: '400000.00' };

beforeAll(async () => {
  withinCompany = await company('within', 2027,
    { ...BASE, accumulable_income: '60000000.00', authorized_deductions: '57000000.00' });
  within = await january(withinCompany, 2027);
  above = await january(await company('above', 2027,
    { ...BASE, accumulable_income: '60000000.00', authorized_deductions: '59000000.00' }), 2027);
  art78d = await january(await company('art. 78-D', 2028, { ...BASE, accumulable_income: '60000000.00' }), 2028);
  under = await january(await company('under', 2027, { ...BASE, accumulable_income: '50000000.00' }), 2027);
  const insurer = await company('insurer', 2027,
    { ...BASE, accumulable_income: '60000000.00', authorized_deductions: '57000000.00' });
  await resolvePolicy({ tenantId: insurer.tenantId, entityId: insurer.entityId },
    'isr_deduction_control_exclusion', 'fr_viii_insurer', insurer.userId);
  excluded = await january(insurer, 2027);
  missing = await january(await company('missing', 2027, BASE), 2027);
  late = await crearInquilino('#1486 late return');
}, 300_000);

afterAll(async () => {
  await closeDatabase();
});

const line = (wp: ProvisionalIncomeTaxWorkpaper, key: string) => wp.settlement?.lines.find((l) => l.key === key)?.cents;

describe('the 2027 payment of a company above 50 million pesos (decree of DOF 13-11-2026, Artículo Segundo fr. I)', () => {
  it('deductions within 0.9667 of the income: coefficient × 1.0658 and losses capped at half the profit', () => {
    expect(within.blockedBy).toEqual([]);
    expect(within.figures).toMatchObject({ profitCoefficient: '0.0500', coefficientFactor: '1.0658', lossShare: '0.5000' });
    expect(line(within, 'estimated_profit')).toBe('532900.00');
    expect(line(within, 'pending_losses_applied')).toBe('266450.00');
    expect(line(within, 'taxable_base')).toBe('266450.00');
    expect(line(within, 'tax_caused')).toBe('79935.00');
    expect(within.settlement?.resultWhole).toBe('79935');
    expect(within.deductionControl).toMatchObject({
      exclusion: 'none', incomeThreshold: '50000000.00', art78D: null, lossShare: '0.5000',
      decree2027: { returnYear: 2026, accumulableIncome: '60000000.0000', authorizedDeductions: '57000000.0000',
        testShare: '0.9667', coefficientFactor: '1.0658' },
    });
  });

  it('deductions above that share: coefficient × 2.6162, and the cap of 654 050 lets the 400 000 apply in full', () => {
    expect(above.blockedBy).toEqual([]);
    expect(above.figures.coefficientFactor).toBe('2.6162');
    expect(line(above, 'estimated_profit')).toBe('1308100.00');
    expect(line(above, 'pending_losses_applied')).toBe('400000.00');
    expect(line(above, 'taxable_base')).toBe('908100.00');
    expect(line(above, 'tax_caused')).toBe('272430.00');
  });

  it('a missing accumulable income blocks the paper by key, naming the command that captures it', () => {
    expect(missing.settlement).toBeNull();
    expect(missing.blockedBy).toEqual(['ISR-WP-NO-ACCUMULABLE-INCOME']);
    const finding = missing.findings.find((h) => h.codigo === 'ISR-WP-NO-ACCUMULABLE-INCOME');
    expect(finding?.mensaje).toMatchObject({ key: 'isr_workpaper.finding.no_accumulable_income_filed', params: { year: 2026 } });
    expect(textIn(finding!.mensaje, 'en')).toContain('`mnemosine annual figure record --kind accumulable_income --year 2026`');
    expect(textIn(finding!.mensaje, 'es')).toContain('No están capturados los ingresos acumulables de la declaración de 2026');
  });
});

describe('art. 78-D, from 2028 on alone', () => {
  it('the previous year above 50 million pesos: the coefficient as captured and the losses capped at half', () => {
    expect(art78d.blockedBy).toEqual([]);
    expect(art78d.figures.coefficientFactor).toBeUndefined();
    expect(art78d.figures.lossShare).toBe('0.5000');
    expect(line(art78d, 'estimated_profit')).toBe('500000.00');
    expect(line(art78d, 'pending_losses_applied')).toBe('250000.00');
    expect(line(art78d, 'tax_caused')).toBe('75000.00');
    expect(art78d.deductionControl).toMatchObject({ decree2027: null, art78D: { returnYear: 2027, accumulableIncome: '60000000.0000' } });
  });
});

describe('who the reform leaves as today (art. 14 alone: 500 000, base 100 000, tax 30 000)', () => {
  for (const [name, wp] of [['at the threshold, not above it', () => under], ['excluded by art. 78-E fr. VIII', () => excluded]] as const) {
    it(name, () => {
      const w = wp();
      expect(w.blockedBy).toEqual([]);
      expect(w.figures.coefficientFactor).toBeUndefined();
      expect(w.figures.lossShare).toBeUndefined();
      expect(line(w, 'estimated_profit')).toBe('500000.00');
      expect(line(w, 'taxable_base')).toBe('100000.00');
      expect(line(w, 'tax_caused')).toBe('30000.00');
    });
  }

  it('the exclusion is a warning that names its fraction', () => {
    expect(excluded.findings.find((h) => h.codigo === 'ISR-WP-DEDUCTION-CONTROL-EXCLUDED')).toMatchObject({
      severidad: 'aviso', politica: 'isr_deduction_control_exclusion',
      mensaje: { key: 'isr_workpaper.finding.deduction_control_excluded', params: { exclusion: 'fr_viii_insurer' } },
    });
  });
});

describe('the last annual return FILED, not only due', () => {
  it('a return filed after the payment is due does not count yet; once filed, it does', async () => {
    const scope = entityScope(late.tenantId, late.entityId);
    await recordIncomeTaxInput(scope, { kind: 'profit_coefficient', value: '0.0500', sourceFiscalYear: 2025,
      sourceFiledOn: '2026-03-20', sourceDocument: 'Declaración anual 2025' });
    await recordIncomeTaxInput(scope, { kind: 'accumulable_income', value: '60000000.00', sourceFiscalYear: 2026,
      sourceFiledOn: '2027-03-01', sourceDocument: 'Declaración anual 2026' });
    // January 2027 is due 17 Feb: the 2026 return was filed on 1 March.
    expect(await lastFiledAnnualReturnYear(scope, { fiscalYear: 2027, month: 1 })).toBe(2025);
    expect(await lastFiledAnnualReturnYear(scope, { fiscalYear: 2027, month: 2 })).toBe(2026);
  });
});

describe('the filing workpaper carries the deduction control as an input of the ISR section', () => {
  it('with the return, the test and the factor', async () => {
    const { tenantId, entityId } = withinCompany;
    enterTenant(tenantId);
    const paper = await generateFilingWorkpaper({ tenantId, entityId, year: 2027, month: 1, forms: ['isr'] });
    expect(paper.sections[0].inputs.deduction_control).toMatchObject({
      exclusion: 'none', decreeReturnYear: 2026, coefficientFactor: '1.0658', lossShare: '0.5000', art78DReturnYear: null,
    });
  });
});
