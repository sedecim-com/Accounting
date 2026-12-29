import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill, createBill, setBillLineIvaCredit } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { draftIvaProrationClose, planIvaProrationClose } from '../../src/services/fiscal/iva-proration-close.js';
import { draftIvaSettlement, planIvaSettlement } from '../../src/services/fiscal/iva-settlement.js';
import { JournalEntryType } from '../../src/types/index.js';
import { approveDraft, resolveReviewer } from '../../src/ai/draft-service.js';
import { resolveEntity } from '../../src/ai/context.js';
import { textIn } from '../../src/utils/errors.js';

// ============================================================
// DECISION REVIEW #1516, PART 2 · A BILL LINE STATES ITS OWN DESTINATION, AND
// A CLOSE DRAFT TAKES THE NON-CREDITABLE VAT OUT OF 1130
//
// LIVA art. 5o. fr. V: VAT on what serves only taxed acts is credited whole
// (inc. a), on what serves only non-taxed acts never (inc. b), and only the
// rest by the proportion (inc. c).
//
//   2026-05  sale PUE 800 000.00 at 16 % · sale PUE 200 000.00 exempt: factor 0.80
//            bill 6100 100 000.00 + 16 000.00   account taxed_only
//            bill 6200  50 000.00 +  8 000.00   nobody said: mixed
//            bill 6300  50 000.00 +  8 000.00   account taxed_only, its LINE exempt_only
//
// The line wins over its account: the paper credits 16 000 + 0.80 × 8 000
// = 22 400.00 (with the account's answer alone it would be 30 400.00).
// The close draft, dated 2026-05-31: DR 6200 1 600.00 (0.20 × 8 000),
// DR 6300 8 000.00, CR 1130 9 600.00. Posted: 1130 moved 22 400.00 in May.
// ============================================================

let f: Fixture;
let customerId: string;
let vendorId: string;
let email: string;
const bills: Record<string, string> = {};
const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });

type Refusal = { messageKey?: { key: string; params?: Record<string, unknown> }; statusCode?: number };
const refused = (work: Promise<unknown>): Promise<Refusal> =>
  work.then(() => { throw new Error('it was not refused'); }, (e: unknown) => e as Refusal);

async function sale(date: string, price: string, rate: string | null): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN', terms: 'PUE',
    lines: [{
      revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: price,
      tax_rate: rate, tax_code: rate === null ? 'exento' : null,
    }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

const paidBill = (date: string, account: string, amount: string, iva: string): Promise<string> =>
  paidLines(date, [{ account_id: f.cuentas[account], unit_price: amount, tax_amount: iva }]);

type Line = { account_id: string; unit_price: string; tax_amount: string };
const paidLines = async (date: string, lines: Line[]): Promise<string> => (await partlyPaid(date, lines, 'PUE')).bill;

/** `paid`: what the payment covers of the bill, or all of it. */
async function partlyPaid(date: string, lines: Line[], terms: 'PUE' | 'PPD', paid?: string): Promise<{ bill: string; payment: string }> {
  const bill = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: date, due_date: date,
    currency_code: 'MXN', terms, lines,
  });
  // MNE-001-1325: its CFDI, or its VAT would wait in 1135.
  await query(`UPDATE bills SET cfdi_uuid = upper(gen_random_uuid()::text) WHERE id = $1`, [bill.id]);
  await approveBill(bill.id, f.userId, { entityId: f.entityId });
  const payment = await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: paid ?? bill.total_amount, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: bill.id, amountApplied: paid ?? bill.total_amount }],
    },
    f.userId
  );
  return { bill: bill.id, payment: payment.paymentId };
}

const may = () => buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 5 });

async function accountant(): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', 'Contador', 'Sintético', '["contador"]'::jsonb, '["bills:create","bills:update"]'::jsonb, $4::jsonb, true)`,
    [id, f.tenantId, `c-${id.slice(0, 8)}@example.test`, JSON.stringify([f.entityId])]
  );
  return id;
}

async function movedIn(month: string, code: string): Promise<string> {
  const { rows } = await query<{ moved: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS moved
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = $2 AND to_char(je.entry_date, 'YYYY-MM') = $3`,
    [f.entityId, code, month]
  );
  return rows[0].moved;
}
const movedInMay = (code: string) => movedIn('2026-05', code);

beforeAll(async () => {
  f = await crearInquilino('Decision review 1516 borrador de cierre');
  await seedPolicies({ tenantId: f.tenantId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1516b', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1516b', 'Proveedor Sintético SA', 'PSI010101AA1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  await sale('2026-05-04', '800000', '16');
  await sale('2026-05-05', '200000', null);
  bills['6100'] = await paidBill('2026-05-10', '6100', '100000', '16000');
  bills['6200'] = await paidBill('2026-05-11', '6200', '50000', '8000');
  bills['6300'] = await paidBill('2026-05-12', '6300', '50000', '8000');
  await setAccountGovernance(f.cuentas['6100'], { iva_credit_destination: 'taxed_only' }, f.userId, 'Gasto exclusivo de actos gravados');
  await setAccountGovernance(f.cuentas['6300'], { iva_credit_destination: 'taxed_only' }, f.userId, 'Gasto de actos gravados');
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a bill line states its own destination, over its account (LIVA art. 5o. fr. V)', () => {
  it('a user without settings:manage cannot answer it, and the line keeps following its account', async () => {
    const e = await refused(setBillLineIvaCredit({ entityId: f.entityId, userId: await accountant() }, bills['6300'], 1, 'exempt_only', 'x'));
    expect(e.statusCode).toBe(403);
    expect((await may()).figures.proration?.creditable).toBe('30400.0000');
  });

  it('the administrator answers it on the posted and paid bill, audited with its reason', async () => {
    const line = await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, bills['6300'], 1, 'exempt_only', 'Renta de la casa habitacion');
    expect(line.iva_credit_destination).toBe('exempt_only');
    const { rows } = await query<{ old_values: unknown; new_values: unknown; reason: string }>(
      `SELECT old_values, new_values, reason FROM audit_log WHERE entity_type = 'bill_lines' AND entity_id = $1`, [line.id]
    );
    expect(rows).toEqual([{
      old_values: { iva_credit_destination: null }, new_values: { iva_credit_destination: 'exempt_only' }, reason: 'Renta de la casa habitacion',
    }]);
  });

  it('the paper credits 16 000.00 + 0.80 × 8 000.00 = 22 400.00: the line wins over its account', async () => {
    expect((await may()).figures.proration).toMatchObject({
      factor: '0.800000', paid: '32000.0000', creditable: '22400.0000',
      destinations: { taxedOnly: '16000.0000', exemptOnly: '8000.0000', mixed: '8000.0000' },
    });
  });

  it('bill create writes a line destination for the administrator only, and refuses an unknown one', async () => {
    const input = (createdBy: string, destination: string) => ({
      entity_id: f.entityId, vendor_id: vendorId, created_by: createdBy, bill_date: '2026-06-01', due_date: '2026-06-01',
      currency_code: 'MXN', lines: [{ account_id: f.cuentas['6200'], unit_price: '100', tax_amount: '16', iva_credit_destination: destination as 'mixed' }],
    });
    expect((await refused(createBill(input(await accountant(), 'exempt_only')))).statusCode).toBe(403);
    expect((await refused(createBill(input(f.userId, 'exempt')))).messageKey?.key).toBe('error.VALIDATION_ERROR.account_iva_credit_destination_unknown');
    const bill = await createBill(input(f.userId, 'exempt_only'));
    const { rows } = await query<{ d: string }>('SELECT iva_credit_destination AS d FROM bill_lines WHERE bill_id = $1', [bill.id]);
    expect(rows).toEqual([{ d: 'exempt_only' }]);
  });
});

describe('the close draft takes the non-creditable VAT out of 1130, to the expense it belongs to', () => {
  it('plans DR 6200 1 600.00 · DR 6300 8 000.00 · CR 1130 9 600.00, dated 2026-05-31, and writes nothing', async () => {
    const plan = await planIvaProrationClose(scope(), '2026-05');
    expect(plan).toMatchObject({
      notCreditable: '9600.0000', notAllocated: '0.0000', total: '9600.00',
      accounts: [
        { accountCode: '6200', exemptOnly: '0.0000', mixed: '1600.0000', amount: '1600.00' },
        { accountCode: '6300', exemptOnly: '8000.0000', mixed: '0.0000', amount: '8000.00' },
      ],
    });
    expect(plan.payload.entry_date).toBe('2026-05-31');
    expect(plan.payload.lines.map((l) => [l.account_code, l.debit ?? 0, l.credit ?? 0]))
      .toEqual([['6200', 1600, 0], ['6300', 8000, 0], ['1130', 0, 9600]]);
    const { rows } = await query('SELECT id FROM ai_drafts WHERE entity_id = $1', [f.entityId]);
    expect(rows).toEqual([]);
  });

  it('writes one draft for review, refuses a second, and a person posts it: 1130 moved 22 400.00 in May', async () => {
    const { draftId } = await draftIvaProrationClose(scope(), { month: '2026-05', reason: 'Cierre de mayo' });
    expect((await refused(draftIvaProrationClose(scope(), { month: '2026-05', reason: 'otra vez' }))).messageKey?.key)
      .toBe('fiscal.iva_proration_close.draft_pending');
    expect(await movedInMay('1130')).toBe('32000.00');

    const { entryNumber } = await approveDraft(await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'spec');
    expect(await movedInMay('1130')).toBe('22400.00');
    expect(await movedInMay('6200')).toBe('51600.00');
    expect(await movedInMay('6300')).toBe('58000.00');

    const after = await may();
    expect(after.figures.proration?.creditable).toBe('22400.0000');
    expect(after.ledger.iva_acreditable).toBe('22400.0000');
    const tie = after.findings.find((h) => h.codigo === 'IVA-WP-CREDITABLE-VS-LEDGER');
    expect(textIn(tie!.mensaje, 'en')).toContain(`moved to its expenses by ${entryNumber} (decision review #1516) (9600.0000)`);
    expect((await refused(planIvaProrationClose(scope(), '2026-05'))).messageKey).toMatchObject({
      key: 'fiscal.iva_proration_close.already_posted', params: { entry: entryNumber },
    });
  });

  it('a month the paper credits whole has nothing to move', async () => {
    expect((await refused(planIvaProrationClose(scope(), '2026-04'))).messageKey?.key).toBe('fiscal.iva_proration_close.nothing_to_move');
    expect((await refused(planIvaProrationClose(scope(), '2026-5'))).messageKey?.key).toBe('fiscal.iva_proration_close.month_unreadable');
  });
});

// MNE-001-1431. 3 000 taxed of 4 500: the proportion is cut to 0.6666. Four mixed purchases paid, on four accounts,
// with VAT of 40, 140, 40 and 140: the paper credits 360 × 0.6666 = 239.976, which the determination takes out of
// 1130 as 239.98. The expenses must take the other 120.02; each rounded alone they took 13.34 + 46.68 + 13.34 +
// 46.68 = 120.04, and the two entries together left −0.02 in 1130.
describe('the close draft and the determination empty 1130 between them, to the cent', () => {
  const ACCOUNTS: Array<[string, string, string]> = [['6110', '250', '40'], ['6120', '875', '140'], ['6130', '250', '40'], ['6140', '875', '140']];
  const mixedMonth = async (month: string): Promise<void> => {
    await sale(`${month}-04`, '3000', '16');
    await sale(`${month}-05`, '1500', null);
    for (const [account, amount, iva] of ACCOUNTS) await paidBill(`${month}-10`, account, amount, iva);
  };
  const post = async (draftId: string) => approveDraft(await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'spec');

  const bankFee = async (day: string, iva: string): Promise<void> => {
    // Its VAT as `bank reconciliation post` leaves it: the adjustment and its entry.
    const [session, adjustment] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO bank_accounts (entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
       SELECT $1, 'Cuenta Sintetica', 'Banco Sintetico', $2, 'MXN', true
        WHERE NOT EXISTS (SELECT 1 FROM bank_accounts WHERE gl_account_id = $2)`, [f.entityId, f.roles.banco]
    );
    const bank = (await query<{ id: string }>('SELECT id FROM bank_accounts WHERE gl_account_id = $1', [f.roles.banco])).rows[0].id;
    await query(
      `INSERT INTO reconciliation_sessions (id, bank_account_id, entity_id, start_date, end_date, beginning_balance, ending_balance_per_bank)
       VALUES ($1, $2, $3, $4, $4, 0, 0)`, [session, bank, f.entityId, day]
    );
    const entry = await createJournalEntry(
      f.entityId, new Date(`${day}T00:00:00`), JournalEntryType.AUTO_RECONCILIATION, 'Synthetic bank fee IVA',
      [
        { account_id: f.roles.iva_acreditable, debit_amount: iva, credit_amount: null, description: 'fee IVA' },
        { account_id: f.roles.banco, debit_amount: null, credit_amount: iva, description: 'bank' },
      ],
      f.userId, { autoPost: true, sourceType: 'bank_reconciliation', sourceId: adjustment, reference: day }
    );
    await query(
      `INSERT INTO reconciliation_adjustments (id, entity_id, reconciliation_session_id, tipo, importe, created_by, journal_entry_id)
       VALUES ($1, $2, $3, 'iva-comision', -$4::numeric, $5, $6)`, [adjustment, f.entityId, session, iva, f.userId, entry.id]
    );
  };

  it('four accounts take 120.02 beside a credit of 239.98, and 1130 ends the month at zero', async () => {
    await mixedMonth('2026-07');
    const plan = await planIvaProrationClose(scope(), '2026-07');
    expect(plan).toMatchObject({ notCreditable: '120.0240', notAllocated: '0.0000', total: '120.02', proration: { factor: '0.666600' } });
    // No account is a cent or more away from its own share.
    expect(plan.accounts).toEqual([
      { accountCode: '6110', exemptOnly: '0.0000', mixed: '13.3360', amount: '13.33' },
      { accountCode: '6120', exemptOnly: '0.0000', mixed: '46.6760', amount: '46.68' },
      { accountCode: '6130', exemptOnly: '0.0000', mixed: '13.3360', amount: '13.33' },
      { accountCode: '6140', exemptOnly: '0.0000', mixed: '46.6760', amount: '46.68' },
    ]);
    const settlement = await planIvaSettlement(scope(), '2026-07');
    expect(settlement.lines.find((l) => l.role === 'iva_acreditable')).toMatchObject({ accountCode: '1130', credit: '239.98' });

    await post((await draftIvaProrationClose(scope(), { month: '2026-07', reason: 'Cierre de julio' })).draftId);
    await post((await draftIvaSettlement(scope(), '2026-07')).draftId);
    expect(await movedIn('2026-07', '1130')).toBe('0.00');
  });

  it("a bank fee's share stays in 1130, named, and no expense takes it", async () => {
    await mixedMonth('2026-08');
    await bankFee('2026-08-20', '32'); // 32 × 0.3334 = 10.6688

    const plan = await planIvaProrationClose(scope(), '2026-08');
    expect(plan).toMatchObject({ notCreditable: '130.6928', notAllocated: '10.6688', total: '120.02' });
    await post((await draftIvaProrationClose(scope(), { month: '2026-08', reason: 'Cierre de agosto' })).draftId);
    await post((await draftIvaSettlement(scope(), '2026-08')).draftId);
    expect(await movedIn('2026-08', '1130')).toBe('10.67');
  });

  // 17 625.66 of VAT: the paper credits 11 749.264956, which it writes 11 749.2650 and the determination 11 749.27. The
  // 5 876.39 left are all of the expenses, 49.800042 each: that last rounding is of the paper, not of a fee nobody paid.
  it('118 accounts, no fee and no note: 117 take 49.80, one 49.79, and 1130 ends at zero', async () => {
    const accounts = (await query<{ id: string }>(
      `INSERT INTO accounts (entity_id, code, name, account_type, normal_balance, currency_code, created_by)
       SELECT $1, '67' || lpad(n::text, 3, '0'), 'Gasto sintetico ' || n, account_type, normal_balance, currency_code, created_by
         FROM accounts, generate_series(1, 118) n WHERE id = $2 RETURNING id`, [f.entityId, f.cuentas['6110']]
    )).rows;
    await sale('2026-11-04', '3000', '16');
    await sale('2026-11-05', '1500', null);
    await paidLines('2026-11-10', accounts.map((a) => ({ account_id: a.id, unit_price: '933.56', tax_amount: '149.37' })));
    const plan = await planIvaProrationClose(scope(), '2026-11');
    expect(plan).toMatchObject({ notAllocated: '0.0000', total: '5876.39', proration: { paid: '17625.6600', creditable: '11749.2650' } });
    const amounts = plan.accounts.map((a) => a.amount).sort();
    expect(amounts).toEqual(['49.79', ...Array<string>(117).fill('49.80')]);
    await post((await draftIvaProrationClose(scope(), { month: '2026-11', reason: 'Cierre de noviembre' })).draftId);
    await post((await draftIvaSettlement(scope(), '2026-11')).draftId);
    expect(await movedIn('2026-11', '1130')).toBe('0.00');
  });

  // 57.00 of VAT, 25.00 of them mixed: 25 × 0.6666 = 16.665 is credited as 16.67 and 40.33 are left. The 32.00 of what
  // serves only exempt acts have no fraction to round, so the cent comes off the 8.335 that do.
  const exemptOnlyPurchase = async (month: string): Promise<void> => {
    await sale(`${month}-04`, '3000', '16');
    await sale(`${month}-05`, '1500', null);
    const bill = await paidBill(`${month}-10`, '6120', '200', '32');
    await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, bill, 1, 'exempt_only', 'Gasto exclusivo de actos exentos');
  };

  it('an exempt-only account goes out whole beside a mixed one: 32.00 and 8.33, and 1130 ends at zero', async () => {
    await exemptOnlyPurchase('2026-09');
    await paidBill('2026-09-11', '6110', '156.25', '25');
    const plan = await planIvaProrationClose(scope(), '2026-09');
    expect(plan).toMatchObject({ notCreditable: '40.3350', notAllocated: '0.0000', total: '40.33' });
    expect(plan.accounts.map((a) => [a.accountCode, a.amount])).toEqual([['6110', '8.33'], ['6120', '32.00']]);
    await post((await draftIvaProrationClose(scope(), { month: '2026-09', reason: 'Cierre de septiembre' })).draftId);
    await post((await draftIvaSettlement(scope(), '2026-09')).draftId);
    expect(await movedIn('2026-09', '1130')).toBe('0.00');
  });

  // Two accounts with 32.00 of VAT each, both for exempt acts only, and somebody answers that the second serves taxed acts
  // while the plan is calculated. The paper read the destinations and the plan read them again: 64.00 to share over one
  // share of 32.00, and 32.01 proposed for the first account. They are read once: the plan is all of the first answers.
  it('a destination changed while the plan is calculated moves no cent of it: the answers are read once', async () => {
    await sale('2026-12-04', '3000', '16');
    await sale('2026-12-05', '1500', null);
    const answer = (bill: string, line: number, destination: 'exempt_only' | 'taxed_only') =>
      setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, bill, line, destination, 'Uso del gasto');
    const billsOfDecember: string[] = [];
    for (const account of ['6110', '6120']) {
      const bill = await paidBill('2026-12-10', account, '200', '32');
      await answer(bill, 1, 'exempt_only');
      billsOfDecember.push(bill);
    }
    const planned = async (client?: pg.PoolClient) =>
      (await planIvaProrationClose(scope(), '2026-12', client)).accounts.map((a) => [a.accountCode, a.amount]);
    const raced = async (change: () => Promise<unknown>) => {
      let readings = 0;
      const accounts = await withTransaction((client) => planned(new Proxy(client, {
        get: (target, name) => name !== 'query' ? Reflect.get(target, name) : async (text: string, params: unknown[]) => {
          const result = await target.query(text, params);
          // Right after the lines are read, the answer is saved from another connection.
          if (/AS destination/.test(text) && ++readings === 1) await change();
          return result;
        },
      })));
      expect(readings).toBe(1);
      return accounts;
    };

    expect(await raced(() => answer(billsOfDecember[1], 1, 'taxed_only'))).toEqual([['6110', '32.00'], ['6120', '32.00']]);
    expect(await planned()).toEqual([['6110', '32.00']]);

    // The smallest change: 7.29 of 1,458.00 paid, with 0.02 of its 201.00 of VAT for exempt acts, moves 0.0001.
    const { bill } = await partlyPaid('2026-12-11', [
      { account_id: f.cuentas['6130'], unit_price: '1256.87', tax_amount: '200.98' },
      { account_id: f.cuentas['6140'], unit_price: '0.13', tax_amount: '0.02' },
    ], 'PPD', '7.29');
    await answer(bill, 1, 'taxed_only');
    await answer(bill, 2, 'exempt_only');
    expect(await planned()).toEqual([['6110', '32.00']]);
    expect(await raced(() => answer(bill, 2, 'taxed_only'))).toEqual([['6110', '32.00']]);
    expect(await planned()).toEqual([['6110', '32.00']]);
  });

  // Half of a bill of 14.58 with 2.01 of VAT: the paper accumulates 1.0050 and the payment releases 1.01 into 1130.
  const HALF = '7.29';
  const halfPaid = async (date: string, account: string, destination: 'exempt_only' | 'taxed_only') => {
    const made = await partlyPaid(date, [{ account_id: f.cuentas[account], unit_price: '12.57', tax_amount: '2.01' }], 'PPD', HALF);
    await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, made.bill, 1, destination, 'Uso del gasto');
    return made;
  };

  it('two half-paid exempt purchases take out the 1.01 each one put in, not 1.01 and 1.00, and 1130 ends at zero', async () => {
    await sale('2026-03-04', '3000', '16');
    await sale('2026-03-05', '1500', null);
    await halfPaid('2026-03-10', '6110', 'exempt_only');
    await halfPaid('2026-03-10', '6120', 'exempt_only');
    const taxed = await paidBill('2026-03-11', '6130', '100', '16');
    await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, taxed, 1, 'taxed_only', 'Uso del gasto');
    expect(await movedIn('2026-03', '1130')).toBe('18.02');

    const plan = await planIvaProrationClose(scope(), '2026-03');
    expect(plan).toMatchObject({ released: '18.0200', notCreditable: '2.0100', notAllocated: '0.0000', total: '2.02', proration: { paid: '18.0100', creditable: '16.0000' } });
    expect(plan.accounts).toEqual([
      { accountCode: '6110', exemptOnly: '1.0100', mixed: '0.0000', amount: '1.01' },
      { accountCode: '6120', exemptOnly: '1.0100', mixed: '0.0000', amount: '1.01' },
    ]);
    await post((await draftIvaProrationClose(scope(), { month: '2026-03', reason: 'Cierre de marzo' })).draftId);
    await post((await draftIvaSettlement(scope(), '2026-03')).draftId);
    expect(await movedIn('2026-03', '1130')).toBe('0.00');
    expect(await movedIn('2026-03', '6110')).toBe('13.58');
  });

  it('a half payment of a taxed purchase undone beside an exempt one adds no cent to its 32.00, and 1130 ends at zero', async () => {
    const { bill, payment } = await halfPaid('2026-01-10', '6110', 'taxed_only');
    await sale('2026-02-04', '3000', '16');
    await sale('2026-02-05', '1500', null);
    const exempt = await paidBill('2026-02-10', '6120', '200', '32');
    await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, exempt, 1, 'exempt_only', 'Uso del gasto');
    await unapplyVendorPayment(f.entityId, payment, { billId: bill, reason: 'Se aplico a otra factura', date: '2026-02-12' }, f.userId);
    expect(await movedIn('2026-02', '1130')).toBe('30.99');

    const plan = await planIvaProrationClose(scope(), '2026-02');
    expect(plan).toMatchObject({ released: '30.9900', total: '32.00', proration: { paid: '30.9950', creditable: '-1.0050' } });
    expect(plan.accounts.map((a) => [a.accountCode, a.amount])).toEqual([['6120', '32.00']]);
    await post((await draftIvaProrationClose(scope(), { month: '2026-02', reason: 'Cierre de febrero' })).draftId);
    await post((await draftIvaSettlement(scope(), '2026-02')).draftId);
    expect(await movedIn('2026-02', '1130')).toBe('0.00');
  });

  it("an exempt-only account goes out whole beside a bank fee, whose 8.33 stay in 1130", async () => {
    await exemptOnlyPurchase('2026-10');
    await bankFee('2026-10-20', '25');
    const plan = await planIvaProrationClose(scope(), '2026-10');
    expect(plan).toMatchObject({ notCreditable: '40.3350', notAllocated: '8.3350', total: '32.00' });
    expect(plan.accounts.map((a) => [a.accountCode, a.amount])).toEqual([['6120', '32.00']]);
    await post((await draftIvaProrationClose(scope(), { month: '2026-10', reason: 'Cierre de octubre' })).draftId);
    await post((await draftIvaSettlement(scope(), '2026-10')).draftId);
    expect(await movedIn('2026-10', '1130')).toBe('8.33');
  });
});
