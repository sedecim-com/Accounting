import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { createAccount } from '../../src/services/accounting/account-service.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import type { KeyedText } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1507 · NOMINAL INCOME IS THE ACCUMULABLE INCOME, NOT EVERY
// REVENUE ACCOUNT
//
// LISR art. 14: «Los ingresos nominales a que se refiere este artículo serán
// los ingresos acumulables, excepto el ajuste anual por inflación
// acumulable». Art. 16, last paragraph: «No serán acumulables para los
// contribuyentes de este Título, los ingresos por dividendos o utilidades que
// perciban de otras personas morales residentes en México». The paper summed
// every revenue account. Which account holds such revenue is the
// administrator's call: role ingreso_no_acumulable_isr, set with
// `account role set`, takes its accounts out and the paper lists them.
//
// THE ACCEPTANCE, BY HAND. Sales 500,000.00 (4100); a dividend from a Mexican
// company 50,000.00 (4340, a revenue account); coefficient 0.1000; rate 30 %;
// March, so no PTU eighths; nothing paid before:
//
//   without the role  550,000.00 × 0.1000 = 55,000.00 × 30 % = 16,500.00
//   with the role     500,000.00 × 0.1000 = 50,000.00 × 30 % = 15,000.00,
//                     and 4340 listed with its 50,000.00
// ============================================================

let f: Fixture;
let dividends: string;

const paper = (month: number) =>
  buildProvisionalIncomeTaxWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });

async function post(date: string, debit: string, credit: string, amount: string) {
  return createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, 'Decision review #1507',
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description: 'x' },
      { account_id: credit, debit_amount: null, credit_amount: amount, description: 'x' },
    ],
    f.userId,
    { autoPost: true }
  );
}

beforeAll(async () => {
  f = await crearInquilino('Decision review 1507 ISR non-accumulable revenue', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.1000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
    sourceDocument: 'Synthetic annual return 2025',
  });
  dividends = (await createAccount({
    code: '4340', name: 'Dividendos de personas morales residentes en México', account_type: 'revenue',
    normal_balance: 'credit', entity_id: f.entityId, created_by: f.userId,
  })).id;
  await post('2026-02-10', f.roles['cxc'], f.cuentas['4100'], '500000.00');
  await post('2026-03-12', f.roles['banco'], dividends, '50000.00');
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('non-accumulable revenue on the provisional ISR (LISR arts. 14 and 16)', () => {
  it('without the role, every revenue account is nominal income, as before', async () => {
    const march = await paper(3);
    expect(march.blockedBy).toEqual([]);
    expect(march.figures.nominalIncome).toBe('550000.0000');
    expect(march.nonAccumulableAccounts).toEqual([]);
    expect(march.findings.map((h) => h.codigo)).not.toContain('ISR-WP-NON-ACCUMULABLE');
    expect(march.settlement?.resultCents).toBe('16500.00');
  });

  it('with the role, the 50,000.00 is out of the nominal income and the paper lists the account', async () => {
    await setAccountRole(f.entityId, f.tenantId, 'ingreso_no_acumulable_isr', dividends, {
      qualifier: 'dividendos', userId: f.userId,
    });
    const march = await paper(3);
    expect(march.blockedBy).toEqual([]);
    expect(march.figures.nominalIncome).toBe('500000.0000');
    expect(march.incomeAccounts.map((a) => a.code)).toEqual(['4100']);
    expect(march.incomeTraceAccounts.map((a) => a.code)).toEqual(['4100']);
    expect(march.nonAccumulableAccounts).toEqual([
      { code: '4340', name: 'Dividendos de personas morales residentes en México', amount: '50000.0000' },
    ]);
    expect(march.settlement?.resultCents).toBe('15000.00');
    const found = march.findings.find((h) => h.codigo === 'ISR-WP-NON-ACCUMULABLE');
    expect(found?.severidad).toBe('aviso');
    expect((found?.mensaje as KeyedText).key).toBe('filing.workpaper.isr.finding_non_accumulable');
    expect((found?.mensaje as KeyedText).params).toMatchObject({
      accounts: '4340 Dividendos de personas morales residentes en México: 50000.0000',
    });
  });

  it('February, before the account moved, lists nothing', async () => {
    const february = await paper(2);
    expect(february.figures.nominalIncome).toBe('500000.0000');
    expect(february.nonAccumulableAccounts).toEqual([]);
    expect(february.findings.map((h) => h.codigo)).not.toContain('ISR-WP-NON-ACCUMULABLE');
  });

  it('the filing workpaper carries the listing and settles on the accumulable income only', async () => {
    const wp = await generateFilingWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 3, forms: ['isr'],
    });
    const isr = wp.sections[0];
    expect(isr.blockedBy).toEqual([]);
    expect(isr.lines.find((l) => l.key === 'nominal_income')).toMatchObject({ cents: '500000.00' });
    expect(isr.lines.find((l) => l.key === 'nominal_income')?.source.accounts).toEqual(['4100']);
    expect(isr.findings.map((h) => h.codigo)).toContain('ISR-WP-NON-ACCUMULABLE');
  });
});
