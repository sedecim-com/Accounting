import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { applyCustomerPayment, recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import type { KeyedText } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-914 (#308) · THE PROVISIONAL ISR ADDS THE CUSTOMER ADVANCES
// COLLECTED, AT THEIR BASE AND WITH THEIR TRACE
//
// LISR art. 17 fr. I (Cámara de Diputados, «Última Reforma DOF 13-11-2026»,
// read 2026-12-17): income from a sale or a service is obtained at the first
// of a), b) or c), «c) Se cobre o sea exigible total o parcialmente el precio
// o la contraprestación pactada, aun cuando provenga de anticipos». The paper
// only warned (ISR-WP-ADVANCES). The panel key
// provisional_isr_customer_advances decides: `add` (default) puts in the
// nominal income the net credit of the year to anticipo_clientes of the
// advances recorded with their IVA treatment, at their base; `warn_only`
// warns as before. Cash on account with no treatment still carries its IVA
// and stays in the warning, with its amount.
//
// THE ACCEPTANCE, BY HAND. Sales 800,000.00 (4100, February); coefficient
// 0.1000; rate 30 %; March, so no PTU eighths; nothing paid before.
//   an advance of 116,000.00 at 16 % on 03-05: base 100,000.00 in 2150,
//   IVA 16,000.00 in 2120; and 11,600.00 on account with no treatment.
//
//   warn_only  800,000.00 × 0.1000 = 80,000.00 × 30 % = 24,000.00,
//              and the warning lists 2150 with 111,600.00 credited
//   add        900,000.00 × 0.1000 = 90,000.00 × 30 % = 27,000.00,
//              and the warning lists only the 11,600.00 with no treatment
//
// APRIL: an invoice of base 100,000.00 (4100) takes the advance whole on
// 04-10. The application debits 2150 by the base, so the advance's net is
// 0.00 and the sale counts once, in 4100: 900,000.00 → 27,000.00 either way.
// ============================================================

const KEY = 'provisional_isr_customer_advances';

let f: Fixture;
let customer: string;
let advanceId: string;

const paper = (month: number) =>
  buildProvisionalIncomeTaxWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });

const line = (wp: Awaited<ReturnType<typeof paper>>, key: string) => wp.settlement?.lines.find((l) => l.key === key);

async function underWarnOnly<T>(run: () => Promise<T>): Promise<T> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  await resolvePolicy(ctx, KEY, 'warn_only', 'MNE-001-914');
  try {
    return await run();
  } finally {
    await reopenPolicy(ctx, KEY, 'it@example.test');
  }
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-914 ISR customer advances', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.1000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
    sourceDocument: 'Synthetic annual return 2025',
  });
  await createJournalEntry(
    f.entityId, '2026-02-10', JournalEntryType.STANDARD, 'MNE-001-914 sales',
    [
      { account_id: f.roles['cxc'], debit_amount: '800000.00', credit_amount: null, description: 'x' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '800000.00', description: 'x' },
    ],
    f.userId,
    { autoPost: true }
  );
  customer = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-914', 'Synthetic customer 914', 'MXN', $3)`,
    [customer, f.entityId, f.userId]
  );
  advanceId = (await recordCustomerPayment(
    {
      entityId: f.entityId, counterpartyId: customer, paymentAmount: '116000.00', paymentDate: '2026-03-05',
      paymentMethod: 'spei', applications: [], onAccount: true, advanceTreatment: '16',
    },
    f.userId
  )).paymentId;
  await recordCustomerPayment(
    {
      entityId: f.entityId, counterpartyId: customer, paymentAmount: '11600.00', paymentDate: '2026-03-06',
      paymentMethod: 'spei', applications: [], onAccount: true,
    },
    f.userId
  );
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('customer advances on the provisional ISR (LISR art. 17 fr. I)', () => {
  it('the panel offers add, by default, and warn_only', async () => {
    const march = await paper(3);
    expect(march.customerAdvances).toMatchObject({ key: KEY, value: 'add', defined: false });
  });

  it('under warn_only the paper is today\'s: 80,000.00 and 24,000.00, and the warning lists every credit to 2150', async () => {
    const march = await underWarnOnly(() => paper(3));
    expect(march.blockedBy).toEqual([]);
    expect(march.figures.nominalIncome).toBe('800000.0000');
    expect(line(march, 'estimated_profit')).toMatchObject({ cents: '80000.00', whole: '80000' });
    expect(line(march, 'tax_caused')).toMatchObject({ cents: '24000.00', whole: '24000' });
    expect(march.customerAdvances.accounts).toEqual([]);
    expect(march.advancesCollected).toEqual([{ code: '2150', amount: '111600.0000' }]);
    expect(march.findings.map((h) => h.codigo)).toContain('ISR-WP-ADVANCES');
    expect(march.findings.map((h) => h.codigo)).not.toContain('ISR-WP-ADVANCES-ADDED');
  });

  it('under add the advance enters at its base: 90,000.00 and 27,000.00, to the cent', async () => {
    const march = await paper(3);
    expect(march.blockedBy).toEqual([]);
    expect(march.figures.nominalIncome).toBe('900000.0000');
    expect(line(march, 'nominal_income')).toMatchObject({ cents: '900000.00', whole: '900000' });
    expect(line(march, 'estimated_profit')).toMatchObject({ cents: '90000.00', whole: '90000' });
    expect(line(march, 'tax_caused')).toMatchObject({ cents: '27000.00', whole: '27000' });
    expect(march.settlement?.resultCents).toBe('27000.00');
    expect(march.customerAdvances.accounts).toEqual([{ code: '2150', amount: '100000.0000' }]);
    const added = march.findings.find((h) => h.codigo === 'ISR-WP-ADVANCES-ADDED');
    expect(added?.severidad).toBe('aviso');
    expect((added?.mensaje as KeyedText).key).toBe('filing.workpaper.isr.finding_advances_added');
    expect((added?.mensaje as KeyedText).params).toMatchObject({ accounts: '2150: 100000.0000' });
  });

  it('the cash on account with no treatment carries its IVA: it stays in the warning, with its amount', async () => {
    const march = await paper(3);
    expect(march.advancesCollected).toEqual([{ code: '2150', amount: '11600.0000' }]);
    const warned = march.findings.find((h) => h.codigo === 'ISR-WP-ADVANCES');
    expect(warned?.severidad).toBe('aviso');
    expect((warned?.mensaje as KeyedText).key).toBe('filing.workpaper.isr.finding_advances_not_added');
    expect((warned?.mensaje as KeyedText).params).toMatchObject({ accounts: '2150: 11600.0000' });
  });

  it('the filing workpaper traces the nominal income to 2150 and the advance\'s own entry', async () => {
    const wp = await generateFilingWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 3, forms: ['isr'],
    });
    const income = wp.sections[0].lines.find((l) => l.key === 'nominal_income');
    expect(income).toMatchObject({ cents: '900000.00' });
    expect(income?.source.accounts).toEqual(['4100', '2150']);
    const { rows } = await query<{ id: string }>(
      `SELECT je.id FROM journal_entries je JOIN customer_payments cp ON cp.journal_entry_id = je.id
        WHERE cp.id = $1 AND cp.entity_id = $2`,
      [advanceId, f.entityId]
    );
    const traced = income?.source.entries.find((e) => e.entryId === rows[0].id);
    expect(traced?.net).toBe('-100000.0000');
    expect(wp.sections[0].inputs['customer_advances']).toMatchObject({ policy: KEY, value: 'add', added: '100000.0000' });
  });

  it('applied to its invoice in April, the advance does not count twice: 900,000.00 and 27,000.00', async () => {
    const draft = await createInvoice({
      entity_id: f.entityId, customer_id: customer, invoice_date: '2026-04-10', due_date: '2026-04-10',
      currency_code: 'MXN', cfdi_metodo_pago: 'PUE',
      lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Synthetic service', quantity: '1', unit_price: '100000.00', tax_rate: '16.0000' }],
      created_by: f.userId,
    });
    const invoice = (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice;
    await applyCustomerPayment(f.entityId, advanceId, [{ documentId: invoice.id, amountApplied: '116000.00' }], f.userId, { date: '2026-04-10' });

    const april = await paper(4);
    expect(april.blockedBy).toEqual([]);
    expect(april.figures.nominalIncome).toBe('900000.0000');
    expect(line(april, 'tax_caused')).toMatchObject({ cents: '27000.00', whole: '27000' });
    expect(april.customerAdvances.accounts).toEqual([]);
    expect(april.findings.map((h) => h.codigo)).not.toContain('ISR-WP-ADVANCES-ADDED');

    const before = await underWarnOnly(() => paper(4));
    expect(before.figures.nominalIncome).toBe('900000.0000');
  });
});
