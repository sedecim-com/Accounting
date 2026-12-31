import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill, createBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { draftIvaSettlement, planIvaSettlement, TAX_SETTLEMENT_ENTRY_DATE_KEY } from '../../src/services/fiscal/iva-settlement.js';
import { IVA_SETTLEMENT_SOURCE } from '../../src/services/fiscal/iva-settlement-link.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-915 (#308, #1321 part 1) · THE MONTH'S IVA DETERMINATION AS A
// DRAFT, AGAINST POSTGRES. All data synthetic; every figure by hand.
//
//   2026-03  sale PUE 100 000.00 + 16 000.00 · bill PUE 60 000.00 + 9 600.00, paid
//            paper: 16 000.00 − 9 600.00 = 6 400.00 payable (LIVA art. 5o.-D)
//            draft, dated 2026-03-31: DR 2120 16 000.00 · CR 1130 9 600.00 · CR 2122 6 400.00
//
// Posted by a person, its entry is sourced `iva_settlement` and the paper of
// March keeps both tie-outs silent; the same lines typed by hand make both warn.
//
//   2026-04  sale PUE 10 000.00 + 1 600.00, under tax_settlement_entry_date = filing_date:
//            refused until the return is recorded, then dated the day it was filed.
// ============================================================

let f: Fixture;
let customerId: string;
let vendorId: string;
let email: string;
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

type Refusal = { messageKey?: { key: string; params?: Record<string, unknown> } };
const refused = (work: Promise<unknown>): Promise<Refusal> =>
  work.then(() => { throw new Error('it was not refused'); }, (e: unknown) => e as Refusal);

const paper = (month: number) => buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
const tieOuts = async (month: number): Promise<string[]> =>
  (await paper(month)).findings.map((h) => h.codigo).filter((c) => c.endsWith('-VS-LEDGER')).sort();

async function sale(date: string, price: string): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN', terms: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: price, tax_rate: '16' }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

async function paidBill(date: string, amount: string, iva: string): Promise<void> {
  const bill = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: date, due_date: date,
    currency_code: 'MXN', terms: 'PUE', lines: [{ account_id: f.cuentas['6100'], unit_price: amount, tax_amount: iva }],
  });
  // MNE-001-1325: its CFDI, or its VAT would wait in 1135.
  await query(`UPDATE bills SET cfdi_uuid = upper(gen_random_uuid()::text) WHERE id = $1`, [bill.id]);
  await approveBill(bill.id, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: bill.total_amount, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: bill.id, amountApplied: bill.total_amount }],
    },
    f.userId
  );
}

async function balance(code: string, until: string): Promise<string> {
  const { rows } = await query<{ b: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS b
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = $2 AND je.entry_date <= $3::date`,
    [f.entityId, code, until]
  );
  return rows[0].b;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-915 determinación del IVA');
  await seedPolicies({ tenantId: f.tenantId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-915', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-915', 'Proveedor Sintético SA', 'PSI010101AA1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  await sale('2026-03-05', '100000');
  await paidBill('2026-03-10', '60000', '9600');
  await sale('2026-04-06', '10000');
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the roles of the determination are seeded with their accounts', () => {
  it('iva_por_pagar on 2122, iva_a_favor on 1131 and isr_pagos_provisionales on 1147', () => {
    expect([f.roles.iva_por_pagar, f.roles.iva_a_favor, f.roles.isr_pagos_provisionales])
      .toEqual([f.cuentas['2122'], f.cuentas['1131'], f.cuentas['1147']]);
  });
});

describe('filing post --form iva proposes March as a draft, and a person posts it', () => {
  it('plans DR 2120 16 000.00 · CR 1130 9 600.00 · CR 2122 6 400.00 on 2026-03-31, and writes nothing', async () => {
    const plan = await planIvaSettlement(scope(), '2026-03');
    expect(plan).toMatchObject({
      date: '2026-03-31', resultCents: '6400.00', resultWhole: '6400', filedReturn: null,
      entryDate: { key: TAX_SETTLEMENT_ENTRY_DATE_KEY, value: 'month_end', defined: false },
    });
    expect(plan.payload.lines.map((l) => [l.account_code, l.debit ?? 0, l.credit ?? 0]))
      .toEqual([['2120', 16000, 0], ['1130', 0, 9600], ['2122', 0, 6400]]);
    expect((await query('SELECT id FROM ai_drafts WHERE entity_id = $1', [f.entityId])).rows).toEqual([]);
  });

  it('writes one draft for review and refuses a second; nothing posts until a person approves it', async () => {
    const { draftId } = await draftIvaSettlement(scope(), '2026-03');
    expect((await refused(draftIvaSettlement(scope(), '2026-03'))).messageKey)
      .toMatchObject({ key: 'fiscal.iva_settlement.draft_pending', params: { draft: draftId } });
    expect(await balance('2120', '2026-03-31')).toBe('-16000.00');
    expect(await balance('2122', '2026-03-31')).toBe('0.00');

    const { entryId, entryNumber } = await approveDraft(
      await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'determinación de marzo'
    );
    const { rows } = await query<{ source_type: string; entry_date: string }>(
      `SELECT source_type, entry_date::text AS entry_date FROM journal_entries WHERE id = $1`, [entryId]
    );
    expect(rows).toEqual([{ source_type: IVA_SETTLEMENT_SOURCE, entry_date: '2026-03-31' }]);
    expect([await balance('2120', '2026-03-31'), await balance('1130', '2026-03-31'), await balance('2122', '2026-03-31')])
      .toEqual(['0.00', '0.00', '-6400.00']);
    expect((await refused(planIvaSettlement(scope(), '2026-03'))).messageKey)
      .toMatchObject({ key: 'fiscal.iva_settlement.already_posted', params: { entry: entryNumber } });
  });

  it('the paper of March leaves the posted determination out: same result, both tie-outs silent', async () => {
    const march = await paper(3);
    expect(march.settlement?.resultCents).toBe('6400.00');
    expect([march.ledger.iva_trasladado, march.ledger.iva_acreditable]).toEqual(['-16000.0000', '9600.0000']);
    expect(await tieOuts(3)).toEqual([]);
  });

  it('the same lines typed by hand are not the determination: both tie-outs warn', async () => {
    const lines = [
      { account_id: f.cuentas['2120'], debit_amount: '16000.00', credit_amount: null, description: 'IVA trasladado' },
      { account_id: f.cuentas['1130'], debit_amount: null, credit_amount: '9600.00', description: 'IVA acreditable' },
      { account_id: f.cuentas['2122'], debit_amount: null, credit_amount: '6400.00', description: 'IVA por pagar' },
    ];
    const typed = await createJournalEntry(f.entityId, '2026-03-31', JournalEntryType.STANDARD, 'A mano', lines, f.userId, { autoPost: true });
    expect(await tieOuts(3)).toEqual(['IVA-WP-CHARGED-VS-LEDGER', 'IVA-WP-CREDITABLE-VS-LEDGER']);
    await reverseJournalEntry(typed.id, f.userId, { reason: 'spec', reversalDate: '2026-03-31' });
    expect(await tieOuts(3)).toEqual([]);
  });

  it('reversed, the determination and its mirror both stay out, and the month can be proposed again', async () => {
    const { rows } = await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND source_type = $2`, [f.entityId, IVA_SETTLEMENT_SOURCE]
    );
    let last = rows[0].id;
    // MNE-001-1433: with 1 and 3 reversals the month is owed; with 2 it is in the ledger, and is not proposed a second time.
    for (const reversals of [1, 2, 3]) {
      last = (await reverseJournalEntry(last, f.userId, { reason: 'spec', reversalDate: '2026-03-31' })).id;
      expect(await tieOuts(3), `${reversals} reversals`).toEqual([]);
      expect(await balance('2122', '2026-03-31')).toBe(reversals === 2 ? '-6400.00' : '0.00');
      if (reversals === 2) {
        expect((await refused(planIvaSettlement(scope(), '2026-03'))).messageKey?.key).toBe('fiscal.iva_settlement.already_posted');
      } else {
        expect((await planIvaSettlement(scope(), '2026-03')).resultCents).toBe('6400.00');
      }
    }
  });

  it('proposed again and its first entry put back before the approval, the month is not settled twice (MNE-001-1433)', async () => {
    const { draftId } = await draftIvaSettlement(scope(), '2026-03');
    const { rows: [{ id: last }] } = await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_date = '2026-03-31' AND reverses_entry_id IS NOT NULL AND reversed_by_entry_id IS NULL
        ORDER BY entry_number COLLATE "C" DESC LIMIT 1`, [f.entityId]
    );
    const back = await reverseJournalEntry(last, f.userId, { reason: 'spec', reversalDate: '2026-03-31' });
    const approve = async () => approveDraft(await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'spec');
    expect((await refused(approve())).messageKey).toMatchObject({ key: 'fiscal.iva_settlement.already_posted', params: { month: '2026-03' } });
    expect(await balance('2122', '2026-03-31')).toBe('-6400.00');
    // Taken out again, the same draft settles it once.
    await reverseJournalEntry(back.id, f.userId, { reason: 'spec', reversalDate: '2026-03-31' });
    await approve();
    expect([await balance('2120', '2026-03-31'), await balance('1130', '2026-03-31'), await balance('2122', '2026-03-31')]).toEqual(['0.00', '0.00', '-6400.00']);
  });
});

describe('tax_settlement_entry_date = filing_date dates it the day the return was filed', () => {
  it('refuses while no April return is recorded, then takes its day', async () => {
    await resolvePolicy(scope(), TAX_SETTLEMENT_ENTRY_DATE_KEY, 'filing_date', 'it@example.test');
    expect((await refused(planIvaSettlement(scope(), '2026-04'))).messageKey)
      .toMatchObject({ key: 'fiscal.iva_settlement.not_filed', params: { month: '2026-04', key: TAX_SETTLEMENT_ENTRY_DATE_KEY } });
    await recordFiledReturn(entityScope(f.tenantId, f.entityId), {
      obligation: 'iva_monthly', period: '2026-04', filedOn: '2026-05-15', acknowledgementNumber: 'OP-SYN-915-04',
      amountPayable: '1600.00', recordedBy: f.userId,
    });
    const plan = await planIvaSettlement(scope(), '2026-04');
    expect(plan).toMatchObject({
      date: '2026-05-15', filedReturn: { acknowledgement: 'OP-SYN-915-04', filedOn: '2026-05-15' },
      entryDate: { value: 'filing_date', defined: true },
    });
    expect(plan.payload.lines.map((l) => [l.account_code, l.debit ?? 0, l.credit ?? 0])).toEqual([['2120', 1600, 0], ['2122', 0, 1600]]);
  });

  it('a month that is not a month is refused before any query', async () => {
    expect((await refused(planIvaSettlement(scope(), '2026-4'))).messageKey?.key).toBe('fiscal.iva_settlement.month_unreadable');
  });
});
