import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import type { KeyedText } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1507 · THE PTU PAID IN THE YEAR IS NOT TAKEN AS ZERO
//
// LISR art. 14 fr. II a) subtracts from the profit of the provisional payment
// «El monto de la participación de los trabajadores en las utilidades de las
// empresas pagada en el mismo ejercicio», «por partes iguales, en los pagos
// provisionales correspondientes a los meses de mayo a diciembre del
// ejercicio fiscal», «de manera acumulativa». The ledger does not say what
// was paid, so a person captures it (--ptu-paid). Omitted, the paper used to
// take it as 0.00 and settle a payment too high, with no word.
//
// THE ACCEPTANCE, BY HAND. Sales of the year 1,000,000.00 (4100), coefficient
// 0.1000 from the 2025 return, rate 30 %, no losses, nothing paid before:
//
//   May, PTU paid 80,000.00   profit 100,000.00 − 80,000.00 / 8 = 90,000.00
//                             × 30 % = 27,000.00
//   May, PTU captured as 0    100,000.00 × 30 % = 30,000.00 (what the
//                             omitted flag gave), 3,000.00 more
//   May, PTU not captured     blocks with ISR-WP-PTU-NOT-CAPTURED
//   April, not captured       settles: the eighths start in May
// ============================================================

let f: Fixture;

const paper = (month: number, ptuPaidInYear?: string) =>
  buildProvisionalIncomeTaxWorkpaper({
    tenantId: f.tenantId, entityId: f.entityId, year: 2026, month,
    ...(ptuPaidInYear === undefined ? {} : { ptuPaidInYear }),
  });

const line = (wp: Awaited<ReturnType<typeof paper>>, key: string) =>
  wp.settlement?.lines.find((l) => l.key === key);

beforeAll(async () => {
  f = await crearInquilino('Decision review 1507 ISR PTU paid', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.1000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
    sourceDocument: 'Synthetic annual return 2025',
  });
  await createJournalEntry(
    f.entityId, '2026-02-10', JournalEntryType.STANDARD, 'Decision review #1507',
    [
      { account_id: f.roles['cxc'], debit_amount: '1000000.00', credit_amount: null, description: 'x' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '1000000.00', description: 'x' },
    ],
    f.userId,
    { autoPost: true }
  );
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the PTU paid in the year on the provisional ISR (LISR art. 14 fr. II a))', () => {
  it.each([5, 12])('month %i without the PTU paid captured blocks naming it, and settles nothing', async (month) => {
    const wp = await paper(month);
    expect(wp.settlement).toBeNull();
    expect(wp.blockedBy).toEqual(['ISR-WP-PTU-NOT-CAPTURED']);
    const found = wp.findings.find((h) => h.codigo === 'ISR-WP-PTU-NOT-CAPTURED');
    expect(found?.severidad).toBe('bloqueante');
    expect((found?.mensaje as KeyedText).key).toBe('filing.workpaper.isr.finding_ptu_not_captured');
    expect((found?.mensaje as KeyedText).params).toMatchObject({ period: `2026-${String(month).padStart(2, '0')}` });
  });

  it('May with 80,000.00 deducts 10,000.00, and the tax is 3,000.00 lower than with the PTU taken as zero', async () => {
    const withPtu = await paper(5, '80000');
    const zero = await paper(5, '0');
    expect(withPtu.blockedBy).toEqual([]);
    expect(zero.blockedBy).toEqual([]);
    expect(withPtu.figures.ptuDeductible).toBe('10000.0000');
    expect(line(withPtu, 'ptu_deducted')).toMatchObject({ cents: '10000.00', whole: '10000' });
    expect(line(withPtu, 'taxable_base')).toMatchObject({ cents: '90000.00', whole: '90000' });
    expect(line(withPtu, 'tax_caused')).toMatchObject({ cents: '27000.00', whole: '27000' });
    expect(line(zero, 'tax_caused')).toMatchObject({ cents: '30000.00', whole: '30000' });
    expect(withPtu.settlement?.resultCents).toBe('27000.00');
    expect(zero.settlement?.resultCents).toBe('30000.00');
  });

  it('April, before the eighths start, settles without the PTU paid', async () => {
    const april = await paper(4);
    expect(april.blockedBy).toEqual([]);
    expect(april.figures.ptuDeductible).toBe('0.0000');
    expect(april.settlement?.resultCents).toBe('30000.00');
  });

  it('the filing workpaper says the PTU was not captured instead of printing 0.0000', async () => {
    const wp = await generateFilingWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 5, forms: ['isr'],
    });
    expect(wp.sections[0].blockedBy).toEqual(['ISR-WP-PTU-NOT-CAPTURED']);
    expect(wp.sections[0].inputs.ptu_paid).toMatchObject({ value: null, eighthsElapsed: 1 });
    const captured = await generateFilingWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 5, forms: ['isr'], ptuPaidInYear: '0',
    });
    expect(captured.sections[0].inputs.ptu_paid).toMatchObject({ value: '0.0000', deductible: '0.0000' });
  });
});
