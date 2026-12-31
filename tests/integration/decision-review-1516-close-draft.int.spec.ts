import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import { query, closeDatabase, getPool, withTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill, createBill, setBillLineIvaCredit } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { setAccountGovernance } from '../../src/services/accounting/account-service.js';
import { createFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import {
  draftIvaProrationClose, IVA_PRORATION_CLOSE_PRODUCER, ivaProrationCloseReference, planIvaProrationClose,
} from '../../src/services/fiscal/iva-proration-close.js';
import { draftIvaSettlement, planIvaSettlement } from '../../src/services/fiscal/iva-settlement.js';
import { JournalEntryType } from '../../src/types/index.js';
import { approveDraft, createDraft, resolveReviewer } from '../../src/ai/draft-service.js';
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

/**
 * Runs `work` and, right after its `at`-th reading of the destinations that has `bill`, waits for `change`, which saves from
 * another connection of the pool. Says how many such readings there were.
 */
async function raced<T>(work: () => Promise<T>, bill: string, at: number, change: () => Promise<unknown>): Promise<{ result: T; readings: number }> {
  let readings = 0;
  const pool = getPool();
  const plain = new Map<pg.PoolClient, pg.PoolClient['query']>();
  const listen = (client: pg.PoolClient): void => {
    if (plain.has(client)) return;
    const own = client.query;
    plain.set(client, own);
    client.query = (async (...args: unknown[]) => {
      const answer = await (own as (...a: unknown[]) => Promise<unknown>).apply(client, args);
      const [text, params] = args as [unknown, unknown[] | undefined];
      if (typeof text === 'string' && /AS destination/.test(text) && (params?.[1] as string[]).includes(bill) && ++readings === at) await change();
      return answer;
    }) as unknown as pg.PoolClient['query'];
  };
  pool.on('acquire', listen);
  try {
    const result = await work();
    return { result, readings };
  } finally {
    pool.off('acquire', listen);
    for (const [client, own] of plain) client.query = own;
  }
}

async function newCompany(name: string): Promise<void> {
  f = await crearInquilino(name);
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
}

beforeAll(async () => {
  await newCompany('Decision review 1516 borrador de cierre');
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
  // share of 32.00, and 32.01 proposed for the first account. The plan is all of the first answers.
  it('a destination changed while the plan is calculated moves no cent of it: the plan is of the answers it began with', async () => {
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
    const planned = async () => (await planIvaProrationClose(scope(), '2026-12')).accounts.map((a) => [a.accountCode, a.amount]);
    // Right after the lines of December are read, the answer is saved from another connection.
    const changing = async (change: () => Promise<unknown>) => {
      const { result, readings } = await raced(planned, billsOfDecember[1], 1, change);
      expect(readings).toBe(1);
      return result;
    };

    expect(await changing(() => answer(billsOfDecember[1], 1, 'taxed_only'))).toEqual([['6110', '32.00'], ['6120', '32.00']]);
    expect(await planned()).toEqual([['6110', '32.00']]);

    // 7.29 of 1,458.00 paid, with 0.02 of its 201.00 of VAT for exempt acts. 1.01 is released, 1.0049 credited as 1.00:
    // the cent over goes with the 0.0001 that is not creditable. For taxed acts only, 1.0050 is credited as 1.01 and
    // nothing is over. The plan is of one answer or of the other.
    const { bill } = await partlyPaid('2026-12-11', [
      { account_id: f.cuentas['6130'], unit_price: '1256.87', tax_amount: '200.98' },
      { account_id: f.cuentas['6140'], unit_price: '0.13', tax_amount: '0.02' },
    ], 'PPD', '7.29');
    await answer(bill, 1, 'taxed_only');
    await answer(bill, 2, 'exempt_only');
    expect(await planned()).toEqual([['6110', '32.00'], ['6140', '0.01']]);
    expect(await changing(() => answer(bill, 2, 'taxed_only'))).toEqual([['6110', '32.00'], ['6140', '0.01']]);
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

// MNE-001-1431. A bill of 14.58 with 2.01 of VAT, paid in two halves: 1.01 and 1.00 released into 1130, 1.0050 each in
// the paper. The 0.0050 the first half is ahead is the second half's, whatever the month's proportion and the account.
describe('bills paid in two months leave no cent in 1130 once they are paid whole', () => {
  type Part = [account: string, destination: 'exempt_only' | 'taxed_only' | 'mixed'];
  const HALF = '7.29';
  beforeAll(() => newCompany('Decision review 1516 facturas en dos pagos'), 300_000);
  // The file's first company holds the context of the tests: these are of the second.
  const inCompany = (work: () => Promise<void>) => () => withTenant(f.tenantId, work);

  const billOf = async (date: string, [account, destination]: Part): Promise<string> => {
    const { bill } = await partlyPaid(date, [{ account_id: f.cuentas[account], unit_price: '12.57', tax_amount: '2.01' }], 'PPD', HALF);
    if (destination !== 'mixed') await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, bill, 1, destination, 'Uso del gasto');
    return bill;
  };
  const payRest = (date: string, bill: string) => recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: HALF, paymentDate: date, paymentMethod: 'spei',
      applications: [{ documentId: bill, amountApplied: HALF }],
    },
    f.userId
  );
  /** Posts the two entries of the month and says what each account took. */
  const close = async (month: string): Promise<Record<string, string>> => {
    const reviewer = async () => [await resolveReviewer(f.tenantId, email), 'spec'] as const;
    const { draftId, plan } = await draftIvaProrationClose(scope(), { month, reason: `Cierre de ${month}` });
    await approveDraft(await resolveEntity(f.entityId), draftId, ...(await reviewer()));
    await approveDraft(await resolveEntity(f.entityId), (await draftIvaSettlement(scope(), month)).draftId, ...(await reviewer()));
    return Object.fromEntries(plan.accounts.map((a) => [a.accountCode, a.amount]));
  };
  const left = async (months: readonly string[]): Promise<string> =>
    (await Promise.all(months.map((m) => movedIn(m, '1130')))).reduce((sum, m) => sum + Number(m), 0).toFixed(2);
  const twoMonths = async (
    months: readonly [string, string], parts: Part[], exempt: readonly [string, string] = ['3000', '3000']
  ): Promise<Array<Record<string, string>>> => {
    const closes: Array<Record<string, string>> = [];
    const bills: string[] = [];
    for (const [i, month] of months.entries()) {
      await sale(`${month}-04`, '1500', '16');
      await sale(`${month}-05`, exempt[i], null);
      if (i === 0) for (const part of parts) bills.push(await billOf(`${month}-10`, part));
      else for (const bill of bills) await payRest(`${month}-10`, bill);
      closes.push(await close(month));
    }
    return closes;
  };

  // 2.02 and 2.00 released, 0.67 credited each month (1/3 cut to 0.3333): 2.68 are the expenses', not 2.69.
  it('on two accounts: 0.67 and 0.67 each month, 2.68 in all', inCompany(async () => {
    const months = ['2026-01', '2026-02'] as const;
    expect(await twoMonths(months, [['6110', 'mixed'], ['6120', 'mixed']])).toEqual([{ 6110: '0.67', 6120: '0.67' }, { 6110: '0.67', 6120: '0.67' }]);
    expect(await movedIn('2026-01', '1130')).toBe('0.01'); // The second half's.
    expect(await left(months)).toBe('0.00');
  }));

  it('on one account: 1.34 each month, 2.68 in all', inCompany(async () => {
    const months = ['2026-03', '2026-04'] as const;
    expect(await twoMonths(months, [['6110', 'mixed'], ['6110', 'mixed']])).toEqual([{ 6110: '1.34' }, { 6110: '1.34' }]);
    expect(await left(months)).toBe('0.00');
  }));

  it('with another proportion the second month, and one bill for taxed acts only', inCompany(async () => {
    const months = ['2026-05', '2026-06'] as const;
    await twoMonths(months, [['6110', 'mixed'], ['6120', 'mixed'], ['6130', 'taxed_only']], ['3000', '700']);
    expect(await left(months)).toBe('0.00');
  }));

  it('beside one for exempt acts only, which takes out the 1.01 and the 1.00 it put in', inCompany(async () => {
    const months = ['2026-07', '2026-08'] as const;
    const closes = await twoMonths(months, [['6110', 'mixed'], ['6120', 'mixed'], ['6140', 'exempt_only']]);
    expect(closes.map((c) => c['6140'])).toEqual(['1.01', '1.00']);
    expect(await left(months)).toBe('0.00');
  }));

  // The cent waits while nothing is paid, and the month that pays the rest takes it.
  it('with a month between the two payments that pays another bill', inCompany(async () => {
    await sale('2026-09-04', '1500', '16');
    await sale('2026-09-05', '3000', null);
    const bills = [await billOf('2026-09-10', ['6110', 'mixed']), await billOf('2026-09-10', ['6120', 'mixed'])];
    await close('2026-09');
    await sale('2026-10-04', '1500', '16');
    await sale('2026-10-05', '3000', null);
    await paidBill('2026-10-10', '6130', '100', '16');
    expect(await close('2026-10')).toEqual({ 6130: '10.67' });
    expect(await movedIn('2026-10', '1130')).toBe('0.00');
    await sale('2026-11-04', '1500', '16');
    await sale('2026-11-05', '3000', null);
    for (const bill of bills) await payRest('2026-11-10', bill);
    await close('2026-11');
    expect(await left(['2026-09', '2026-10', '2026-11'])).toBe('0.00');
  }));
});

// MNE-001-1431. One account can owe a fraction for each destination and none in all: half of 1.01 exempt-only is 0.5050, half
// of 2.02 mixed at 0.5000 is 0.5050, and the debit is 1.01. Rounded apart, one account took 1.02 and its twin 1.00.
describe('a debit made of two fractions that add up to whole cents is not rounded', () => {
  beforeAll(() => newCompany('Decision review 1516 dos destinos en una cuenta'), 300_000);

  it.each([
    ['the first account billed first', ['2026-01', '2026-02'], ['6110', '6120']],
    ['the second one billed first', ['2026-03', '2026-04'], ['6120', '6110']],
  ])('two equal purchases paid by halves take 1.01 each month on each account: %s', (_, months, order) => withTenant(f.tenantId, async () => {
    const by = { entityId: f.entityId, userId: f.userId };
    const post = async (draftId: string) => {
      await approveDraft(await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'spec');
    };
    const ids: string[] = [];
    const closes: Array<Record<string, string>> = [];
    for (const [i, month] of months.entries()) {
      await sale(`${month}-04`, '3000', '16');
      await sale(`${month}-05`, '3000', null);
      for (const [n, account] of order.entries()) {
        if (i > 0) {
          await recordVendorPayment(
            {
              entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '14.64', paymentDate: `${month}-10`, paymentMethod: 'spei',
              applications: [{ documentId: ids[n], amountApplied: '14.64' }],
            },
            f.userId
          );
          continue;
        }
        const line = (unit_price: string, tax_amount: string) => ({ account_id: f.cuentas[account], unit_price, tax_amount });
        const { bill } = await partlyPaid(`${month}-10`, [line('6.31', '1.01'), line('12.62', '2.02'), line('6.31', '1.01')], 'PPD', '14.64');
        await setBillLineIvaCredit(by, bill, 1, 'exempt_only', 'Uso del gasto');
        await setBillLineIvaCredit(by, bill, 3, 'taxed_only', 'Uso del gasto');
        ids.push(bill);
      }
      const { draftId, plan } = await draftIvaProrationClose(scope(), { month, reason: `Cierre de ${month}` });
      await post(draftId);
      await post((await draftIvaSettlement(scope(), month)).draftId);
      closes.push(Object.fromEntries(plan.accounts.map((a) => [a.accountCode, a.amount])));
    }
    expect(closes).toEqual([{ 6110: '1.01', 6120: '1.01' }, { 6110: '1.01', 6120: '1.01' }]);
    expect((Number(await movedIn(months[0], '1130')) + Number(await movedIn(months[1], '1130'))).toFixed(2)).toBe('0.00');
  }));
});

// MNE-001-1431. The same bill of 14.58 paid in three parts, at a proportion of 0.9950: 1.01, 0.49 and 0.51 released, and
// 1.00, 0.50 and 0.50 credited. The first month leaves 0.01, of which 0.0050 are the expense's and 0.0050 wait: the half
// cent stays, or the second month, which credits 0.50 of the 0.49 released, would end at -0.01. No expense of that month
// can give the cent back. The third month takes it. The expense takes 0.01 in all.
describe('a bill paid in three months leaves no cent in 1130 when the month between has nothing to take its rounding', () => {
  const PARTS = ['7.29', '3.61', '3.68'];
  /** 1130 after each month: never below zero. */
  const LEFT = ['0.01', '0.00', '0.00'];
  const reviewer = async () => [await resolveReviewer(f.tenantId, email), 'spec'] as const;
  const post = async (draftId: string) => { await approveDraft(await resolveEntity(f.entityId), draftId, ...(await reviewer())); };
  /** Pays the three parts and posts both entries of each month; a month with nothing to move is null. */
  const threeMonths = async (year: number, first: number, beside: (month: string, i: number) => Promise<void> = async () => {}) => {
    let bill = '';
    const closes: Array<Record<string, string> | null> = [];
    const months = PARTS.map((_, i) => `${year}-${String(first + i).padStart(2, '0')}`);
    for (const [i, month] of months.entries()) {
      await sale(`${month}-04`, '1990', '16');
      await sale(`${month}-05`, '10', null);
      if (i === 0) {
        bill = (await partlyPaid(`${month}-10`, [{ account_id: f.cuentas['6110'], unit_price: '12.57', tax_amount: '2.01' }], 'PPD', PARTS[0])).bill;
      } else {
        await recordVendorPayment(
          {
            entityId: f.entityId, counterpartyId: vendorId, paymentAmount: PARTS[i], paymentDate: `${month}-10`, paymentMethod: 'spei',
            applications: [{ documentId: bill, amountApplied: PARTS[i] }],
          },
          f.userId
        );
      }
      await beside(month, i);
      const plan = await planIvaProrationClose(scope(), month).catch((e: Refusal) => {
        expect(e.messageKey?.key).toBe('fiscal.iva_proration_close.nothing_to_move');
        return null;
      });
      if (plan) await post((await draftIvaProrationClose(scope(), { month, reason: `Cierre de ${month}` })).draftId);
      await post((await draftIvaSettlement(scope(), month)).draftId);
      closes.push(plan && Object.fromEntries(plan.accounts.map((a) => [a.accountCode, a.amount])));
    }
    let balance = 0;
    const left: string[] = [];
    for (const month of months) left.push((balance += Number(await movedIn(month, '1130'))).toFixed(2));
    return { closes, left };
  };
  const inCompany = (work: () => Promise<void>) => () => withTenant(f.tenantId, work);
  const purchase = async (month: string, account: string, amount: string, iva: string, destination?: 'exempt_only') => {
    const bill = await paidBill(`${month}-11`, account, amount, iva);
    if (destination) await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, bill, 1, destination, 'Uso del gasto');
  };
  beforeAll(() => newCompany('Decision review 1516 facturas en tres pagos'), 300_000);

  it('alone: nothing in the first two months and 0.01 in the third', inCompany(async () => {
    expect(await threeMonths(2026, 1)).toEqual({ closes: [null, null, { 6110: '0.01' }], left: LEFT });
  }));

  it('beside an exempt-only purchase of 32.00 on another account the second month: 32.00 whole, and the bill still takes 0.01', inCompany(async () => {
    const { closes, left } = await threeMonths(2026, 4, async (month, i) => { if (i === 1) await purchase(month, '6120', '200', '32', 'exempt_only'); });
    expect(closes).toEqual([null, { 6120: '32.00' }, { 6110: '0.01' }]);
    expect(left).toEqual(LEFT);
  }));

  it('beside it on the same account: its 32.00 are whole there too', inCompany(async () => {
    const { closes, left } = await threeMonths(2026, 7, async (month, i) => { if (i === 1) await purchase(month, '6110', '200', '32', 'exempt_only'); });
    expect(closes).toEqual([null, { 6110: '32.00' }, { 6110: '0.01' }]);
    expect(left).toEqual(LEFT);
  }));

  it('beside a mixed purchase the second month, whose 0.16 is whole: it stays 0.16', inCompany(async () => {
    const { closes, left } = await threeMonths(2026, 10, async (month, i) => { if (i === 1) await purchase(month, '6120', '200', '32'); });
    expect(closes).toEqual([null, { 6120: '0.16' }, { 6110: '0.01' }]);
    expect(left).toEqual(LEFT);
  }));

  // 32.01 × 0.0050 = 0.16005: rounded down it is 0.16, and it is not 0.15 for a cent the month cannot place.
  describe('beside a mixed purchase whose share has a fraction', () => {
    beforeAll(() => newCompany('Decision review 1516 cuota con fraccion'), 300_000);
    it('0.16005 stays at 0.16, and the bill takes 0.01 in all', inCompany(async () => {
      const { closes, left } = await threeMonths(2026, 1, async (month, i) => { if (i === 1) await purchase(month, '6120', '200.06', '32.01'); });
      expect(closes).toEqual([null, { 6120: '0.16' }, { 6110: '0.01' }]);
      expect(left).toEqual(LEFT);
    }));
  });
});

// MNE-001-1431. Two bills of 2.01 of VAT paid by halves, 2.02 and 2.00 released. The first month has no exempt act: its
// determination credits each RATE at its own cent. At two rates, 1.01 + 1.01, nothing is left in 1130; at one, 2.01, a cent is.
describe('a month without a proportion leaves in 1130 what its determination did not take, rate by rate', () => {
  const inCompany = (work: () => Promise<void>) => () => withTenant(f.tenantId, work);
  const borderCompany = async (name: string) => {
    await newCompany(name);
    await query(
      `UPDATE legal_entities SET border_region = 'northern', border_region_from = '2024-01-01', border_region_evidence = 'aviso' WHERE id = $1`,
      [f.entityId]
    );
  };
  beforeAll(() => borderCompany('Decision review 1516 dos tasas'), 300_000);

  type Bill = [account: string, amount: string, half: string];
  const halves = async (months: readonly [string, string], bills: readonly Bill[]) => {
    const reviewer = async () => [await resolveReviewer(f.tenantId, email), 'spec'] as const;
    const post = async (draftId: string) => { await approveDraft(await resolveEntity(f.entityId), draftId, ...(await reviewer())); };
    const [first, second] = months;
    await sale(`${first}-04`, '3000', '16');
    const ids: string[] = [];
    for (const [account, amount, half] of bills) {
      ids.push((await partlyPaid(`${first}-10`, [{ account_id: f.cuentas[account], unit_price: amount, tax_amount: '2.01' }], 'PPD', half)).bill);
    }
    expect((await refused(planIvaProrationClose(scope(), first))).messageKey?.key).toBe('fiscal.iva_proration_close.nothing_to_move');
    await post((await draftIvaSettlement(scope(), first)).draftId);
    const waiting = await movedIn(first, '1130');

    await sale(`${second}-04`, '3000', '16');
    await sale(`${second}-05`, '7000', null);
    for (const [i, [, , half]] of bills.entries()) {
      await recordVendorPayment(
        {
          entityId: f.entityId, counterpartyId: vendorId, paymentAmount: half, paymentDate: `${second}-10`, paymentMethod: 'spei',
          applications: [{ documentId: ids[i], amountApplied: half }],
        },
        f.userId
      );
    }
    const { draftId, plan } = await draftIvaProrationClose(scope(), { month: second, reason: `Cierre de ${second}` });
    await post(draftId);
    await post((await draftIvaSettlement(scope(), second)).draftId);
    return { waiting, total: plan.total, left: (Number(waiting) + Number(await movedIn(second, '1130'))).toFixed(2) };
  };

  it('one at 16 % and one at 8 %: 1130 is at zero after the first month, 1.40 the second, and zero again', inCompany(async () => {
    expect(await halves(['2026-01', '2026-02'], [['6110', '12.57', '7.29'], ['6120', '25.13', '13.57']]))
      .toEqual({ waiting: '0.00', total: '1.40', left: '0.00' });
  }));

  it('both at 16 %: a cent waits after the first month, 1.41 the second, and zero', inCompany(async () => {
    expect(await halves(['2026-03', '2026-04'], [['6110', '12.57', '7.29'], ['6120', '12.57', '7.29']]))
      .toEqual({ waiting: '0.01', total: '1.41', left: '0.00' });
  }));

  // The first payment is as old as it is: with the reading cut at the January before, the one of December 2024 was
  // taken as if its determination had left 0.01, and the close took 1.41.
  const TWO_RATES: Bill[] = [['6110', '12.57', '7.29'], ['6120', '25.13', '13.57']];
  const ONE_RATE: Bill[] = [['6110', '12.57', '7.29'], ['6120', '12.57', '7.29']];
  describe.each([
    ['2024-12', 'two rates', TWO_RATES, { waiting: '0.00', total: '1.40', left: '0.00' }],
    ['2025-01', 'two rates', TWO_RATES, { waiting: '0.00', total: '1.40', left: '0.00' }],
    ['2024-12', 'one rate', ONE_RATE, { waiting: '0.01', total: '1.41', left: '0.00' }],
  ] as const)('a first half paid in %s at %s and the rest in January 2026', (first, _, bills, expected) => {
    beforeAll(async () => {
      await borderCompany(`Decision review 1516 ${first}`);
      await withTenant(f.tenantId, async () => {
        for (const year of [2024, 2025]) await createFiscalYear(f.entityId, year, new Date(`${year}-12-15T12:00:00Z`));
      });
    }, 300_000);
    it(`waits ${expected.waiting}, takes ${expected.total} and leaves 1130 at zero`, inCompany(async () => {
      expect(await halves([first, '2026-01'], bills)).toEqual(expected);
    }));
  });
});

// MNE-001-1431. What a month starts with is what the entries in force left in 1130, not what the bills would leave with
// today's destinations and today's rounding. Two bills of 14.58 with 2.01 of VAT, half paid each month: 2.02 and 2.00.
describe('a month starts with what the entries in force left in 1130', () => {
  type Destination = 'exempt_only' | 'taxed_only' | 'mixed';
  const HALF = '7.29';
  const ACCOUNTS = ['6110', '6120'];
  beforeAll(() => newCompany('Decision review 1516 arranque de las polizas'), 300_000);
  const inCompany = (work: () => Promise<void>) => () => withTenant(f.tenantId, work);
  const post = async (draftId: string): Promise<string> =>
    (await approveDraft(await resolveEntity(f.entityId), draftId, await resolveReviewer(f.tenantId, email), 'spec')).entryNumber;
  const acts = async (month: string, taxed: string, exempt: string): Promise<void> => {
    await sale(`${month}-04`, taxed, '16');
    await sale(`${month}-05`, exempt, null);
  };
  const billsOf = async (month: string, paid = HALF): Promise<string[]> => {
    const ids: string[] = [];
    for (const account of ACCOUNTS) {
      ids.push((await partlyPaid(`${month}-10`, [{ account_id: f.cuentas[account], unit_price: '12.57', tax_amount: '2.01' }], 'PPD', paid)).bill);
    }
    return ids;
  };
  const payRest = async (month: string, ids: readonly string[], amount = HALF): Promise<void> => {
    for (const bill of ids) {
      await recordVendorPayment(
        {
          entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: `${month}-10`, paymentMethod: 'spei',
          applications: [{ documentId: bill, amountApplied: amount }],
        },
        f.userId
      );
    }
  };
  const answer = async (ids: readonly string[], destination: Destination): Promise<void> => {
    for (const bill of ids) await setBillLineIvaCredit({ entityId: f.entityId, userId: f.userId }, bill, 1, destination, 'Uso del gasto');
  };
  const amounts = (plan: { accounts: Array<{ accountCode: string; amount: string }> }) =>
    Object.fromEntries(plan.accounts.map((a) => [a.accountCode, a.amount]));
  const settle = async (month: string): Promise<string> => post((await draftIvaSettlement(scope(), month)).draftId);
  const close = async (month: string): Promise<{ took: Record<string, string>; entry: string }> => {
    const { draftId, plan } = await draftIvaProrationClose(scope(), { month, reason: `Cierre de ${month}` });
    return { took: amounts(plan), entry: await post(draftId) };
  };
  /** The close as a draft that names no rounding, with the amounts given: what the version before wrote. */
  const closeOfBefore = async (month: string, date: string, took: Record<string, number>): Promise<void> => {
    const total = Object.values(took).reduce((a, b) => a + b, 0);
    const draft = await createDraft(scope(), {
      payload: {
        entry_date: date, description: `Non-creditable VAT of ${month} to its expenses (LIVA art. 5o. fr. V inc. b and c)`,
        reference: ivaProrationCloseReference(f.entityId, month),
        lines: [
          ...Object.entries(took).map(([account_code, debit]) => ({ account_code, debit, description: 'Non-creditable VAT' })),
          { account_code: '1130', credit: Number(total.toFixed(2)), description: `Non-creditable VAT of ${month} out of iva_acreditable` },
        ],
      },
      confidence: 1, reasoning: 'Cierre de la version anterior', model: IVA_PRORATION_CLOSE_PRODUCER, userRequest: 'Cierre',
    });
    await post(draft.id);
  };
  const reverse = async (entry: string, day: string): Promise<void> => {
    const { rows } = await query<{ id: string }>('SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [f.entityId, entry]);
    await reverseJournalEntry(rows[0].id, f.userId, { reason: 'Se corrige el destino', reversalDate: day });
  };
  const left = async (...months: string[]): Promise<string> =>
    (await Promise.all(months.map((m) => movedIn(m, '1130')))).reduce((sum, m) => sum + Number(m), 0).toFixed(2);

  // 1,080 of 10,000: 0.22 are credited and the version before took 0.8965 of each, 0.90 and 0.90. Nothing is left.
  it('January closed by the version before took 1.80: February takes 1.40, not 1.41', inCompany(async () => {
    await acts('2026-01', '1080', '8920');
    const ids = await billsOf('2026-01');
    await closeOfBefore('2026-01', '2026-01-31', { 6110: 0.9, 6120: 0.9 });
    await settle('2026-01');
    expect(await left('2026-01')).toBe('0.00');
    await acts('2026-02', '3000', '7000');
    await payRest('2026-02', ids);
    expect((await close('2026-02')).took).toEqual({ 6110: '0.70', 6120: '0.70' });
    await settle('2026-02');
    expect(await left('2026-01', '2026-02')).toBe('0.00');
  }));

  // [the first month's destination, the second's, what waits, what each month takes]
  it.each([
    ['2026-03', '2026-04', 'exempt_only', 'mixed', '0.00', { 6110: '1.01', 6120: '1.01' }, { 6110: '0.70', 6120: '0.70' }],
    // May took a cent less to 6120, so June's goes there: each has 1.71 of the two months.
    ['2026-05', '2026-06', 'mixed', 'exempt_only', '0.01', { 6110: '0.71', 6120: '0.70' }, { 6110: '1.00', 6120: '1.01' }],
    // 2.01 are credited of the 2.00 released: the expenses took 2.02 of what was 2.01, and give the cent back.
    ['2026-07', '2026-08', 'exempt_only', 'taxed_only', '0.00', { 6110: '1.01', 6120: '1.01' }, { 6120: '-0.01' }],
  ] as const)('%s closed and %s after, from %s to %s: 1130 ends at zero', (first, second, was, is, waits, one, two) => withTenant(f.tenantId, async () => {
    await acts(first, '3000', '7000');
    const ids = await billsOf(first);
    await answer(ids, was);
    expect((await close(first)).took).toEqual(one);
    await settle(first);
    expect(await left(first)).toBe(waits);
    await answer(ids, is);
    await acts(second, '3000', '7000');
    await payRest(second, ids);
    expect((await close(second)).took).toEqual(two);
    await settle(second);
    expect(await left(first, second)).toBe('0.00');
  }));

  it('the first month reversed and closed again with another answer leaves what the second, in force, counted on', inCompany(async () => {
    await acts('2026-09', '3000', '7000');
    const ids = await billsOf('2026-09');
    const entries = [(await close('2026-09')).entry, await settle('2026-09')];
    await acts('2026-10', '3000', '7000');
    await payRest('2026-10', ids);
    expect((await close('2026-10')).took).toEqual({ 6110: '0.71', 6120: '0.70' });
    await settle('2026-10');
    expect(await left('2026-09', '2026-10')).toBe('0.00');

    await answer(ids, 'exempt_only');
    await reverse(entries[0], '2026-09-30');
    // The determination in force credits 0.60 and the paper nothing now: 2.02 out of 1.42 is not proposed.
    expect((await refused(planIvaProrationClose(scope(), '2026-09'))).messageKey).toMatchObject({
      key: 'fiscal.iva_proration_close.determination_differs', params: { month: '2026-09', entry: entries[1], posted: '0.60', paper: '0.00' },
    });
    await reverse(entries[1], '2026-09-30');
    expect((await close('2026-09')).took).toEqual({ 6110: '1.01', 6120: '1.00' });
    await settle('2026-09');
    expect(await left('2026-09', '2026-10')).toBe('0.00');
  }));

  // 4.88 of 14.58 is 0.67276 of VAT: 1.34 are released, 1.3456 is in the paper. 0.95 would leave 1130 at -0.01.
  it('payments that release less than the paper has of them take no cent that is not in 1130', inCompany(async () => {
    await acts('2026-11', '3000', '7000');
    const ids = await billsOf('2026-11', '4.88');
    expect((await close('2026-11')).took).toEqual({ 6110: '0.47', 6120: '0.47' });
    await settle('2026-11');
    expect(await left('2026-11')).toBe('0.00');
    await acts('2026-12', '3000', '7000');
    await payRest('2026-12', ids, '9.70');
    expect((await close('2026-12')).took).toEqual({ 6110: '0.94', 6120: '0.94' });
    await settle('2026-12');
    expect(await left('2026-11', '2026-12')).toBe('0.00');
  }));

  describe('where an entry took another figure', () => {
    beforeAll(() => newCompany('Decision review 1516 poliza con otra cifra'), 300_000);
    // 3.00 where the month had 1.41: that is no rounding, and the month after does not pay for it.
    it('by more than rounding, nothing of it is taken, and the draft names the month', inCompany(async () => {
      await acts('2026-01', '3000', '7000');
      const ids = await billsOf('2026-01');
      await closeOfBefore('2026-01', '2026-01-31', { 6110: 1.5, 6120: 1.5 });
      await settle('2026-01');
      await acts('2026-02', '3000', '7000');
      await payRest('2026-02', ids);
      const { draftId, plan } = await draftIvaProrationClose(scope(), { month: '2026-02', reason: 'Cierre de febrero' });
      expect(plan).toMatchObject({ total: '1.41', unexplained: [{ month: '2026-01', apart: '-1.59' }] });
      const { rows } = await query<{ why: string }>('SELECT ai_reasoning AS why FROM ai_drafts WHERE id = $1', [draftId]);
      expect(rows[0].why).toContain('the entries of 2026-01 (-1.59) part from their paper by more than rounding');
    }));
  });

  // Two bills on 6110 and 6120 stop being for exempt acts after January is closed; the others, all on 6130, never were.
  // The draft credited 0.02 to 6130, which had given nothing, and left 0.01 in 1130.
  describe.each([2, 4])('beside %i bills of an expense that never changed', (beside) => {
    beforeAll(() => newCompany(`Decision review 1516 ${beside} gastos que nunca cambiaron`), 300_000);
    it('the cent comes back from an account that took it', inCompany(async () => {
      const [first, second] = ['2026-01', '2026-02'];
      await acts(first, '3000', '7000');
      const ids = await billsOf(first);
      const others: string[] = [];
      for (let i = 0; i < beside; i++) {
        others.push((await partlyPaid(`${first}-10`, [{ account_id: f.cuentas['6130'], unit_price: '12.57', tax_amount: '2.01' }], 'PPD', HALF)).bill);
      }
      await answer(ids, 'exempt_only');
      await answer(others, 'taxed_only');
      expect((await close(first)).took).toEqual({ 6110: '1.01', 6120: '1.01' });
      await settle(first);
      await answer(ids, 'taxed_only');
      await acts(second, '3000', '7000');
      await payRest(second, [...ids, ...others]);
      const { took, entry } = await close(second);
      expect(took).toEqual({ 6120: '-0.01' });
      await settle(second);
      expect(await left(first, second)).toBe('0.00');
      // As posted: 6120 is credited the cent and 1130 debited, and no other account is in the entry.
      const { rows } = await query<{ line: string }>(
        `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(12,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(12,2) AS line
           FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
          WHERE je.entity_id = $1 AND je.entry_number = $2 ORDER BY 1`, [f.entityId, entry]
      );
      expect(rows.map((x) => x.line)).toEqual(['1130 0.01/0.00', '6120 0.00/0.01']);
    }));
  });

  /** A half-paid bill of 14.58 on one account. */
  const halfOn = async (month: string, account: string): Promise<string> =>
    (await partlyPaid(`${month}-10`, [{ account_id: f.cuentas[account], unit_price: '12.57', tax_amount: '2.01' }], 'PPD', HALF)).bill;
  const linesOf = async (entry: string): Promise<string[]> => {
    const { rows } = await query<{ line: string }>(
      `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(12,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(12,2) AS line
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
        WHERE je.entity_id = $1 AND je.entry_number = $2 ORDER BY a.code COLLATE "C"`, [f.entityId, entry]
    );
    return rows.map((x) => x.line);
  };

  // Four bills on 6110 stop being for exempt acts once the first month is closed; two on 6130 never were. The months before
  // are tied: 6130 owes 0.005 of a mixed purchase in each and is charged nothing. Added up, those two halves passed for a
  // cent of its own, and 6130 gave back what no close had taken to it.
  describe.each([0, 1, 2])('after %i months already tied', (tied) => {
    beforeAll(() => newCompany(`Decision review 1516 ${tied} meses cuadrados antes`), 300_000);
    it('the 0.02 comes back from the account that the close charged, and from no other', inCompany(async () => {
      const months = Array.from({ length: tied + 2 }, (_, i) => `2026-0${i + 1}`);
      const [first, second] = months.slice(tied);
      for (const month of months.slice(0, tied)) {
        await acts(month, '1990', '10');
        await paidBill(`${month}-10`, '6130', '6.25', '1');
        await answer([await paidBill(`${month}-10`, '6140', '200', '32')], 'exempt_only');
        expect((await close(month)).took).toEqual({ 6140: '32.00' });
        await settle(month);
        expect(await left(month)).toBe('0.00');
      }
      await acts(first, '1990', '10');
      const changing: string[] = [];
      const still: string[] = [];
      for (let i = 0; i < 4; i++) changing.push(await halfOn(first, '6110'));
      for (let i = 0; i < 2; i++) still.push(await halfOn(first, '6130'));
      await answer(changing, 'exempt_only');
      await answer(still, 'taxed_only');
      expect((await close(first)).took).toEqual({ 6110: '4.04' });
      await settle(first);
      expect(await left(first)).toBe('0.01');
      await answer(changing, 'taxed_only');
      await acts(second, '1990', '10');
      await payRest(second, [...changing, ...still]);
      const { took, entry } = await close(second);
      expect(took).toEqual({ 6110: '-0.02' });
      await settle(second);
      expect(await linesOf(entry)).toEqual(['1130 0.02/0.00', '6110 0.00/0.02']);
      expect(await left(...months)).toBe('0.00');
    }));
  });

  describe('one bill alone', () => {
    beforeAll(() => newCompany('Decision review 1516 una sola factura'), 300_000);
    // The close took the 1.01 released, and February's determination credits 1.01 of the 1.00 released then.
    it('from exempt to taxed gives back the cent its close took over, and 1130 ends at zero', inCompany(async () => {
      await acts('2026-01', '3000', '7000');
      const bill = await halfOn('2026-01', '6110');
      await answer([bill], 'exempt_only');
      expect((await close('2026-01')).took).toEqual({ 6110: '1.01' });
      await settle('2026-01');
      await answer([bill], 'taxed_only');
      await acts('2026-02', '3000', '7000');
      await payRest('2026-02', [bill]);
      expect((await close('2026-02')).took).toEqual({ 6110: '-0.01' });
      await settle('2026-02');
      expect(await left('2026-01', '2026-02')).toBe('0.00');
    }));
  });

  // January closed with both bills for exempt acts only: 2.02 out, nothing left. Mixed since, and February's determination
  // is posted: 0.60 of the 2.00 released, so 1130 holds 1.40. An answer saved between the reading of February and the one of
  // January had the draft take 1.41.
  describe('while another connection saves', () => {
    const SEVENTY = { 6110: '0.70', 6120: '0.70' };
    let ids: string[] = [];
    const prepare = async (name: string): Promise<void> => {
      await newCompany(name);
      await withTenant(f.tenantId, async () => {
        await acts('2026-01', '3000', '7000');
        ids = await billsOf('2026-01');
        await answer(ids, 'exempt_only');
        expect((await close('2026-01')).took).toEqual({ 6110: '1.01', 6120: '1.01' });
        await settle('2026-01');
        await answer(ids, 'mixed');
        await acts('2026-02', '3000', '7000');
        await payRest('2026-02', ids);
        await settle('2026-02');
        expect(await left('2026-01', '2026-02')).toBe('1.40');
      });
    };
    const plan = () => planIvaProrationClose(scope(), '2026-02');

    it('an answer changed after any of the readings moves no cent: 0.70 and 0.70, never 1.41', async () => {
      await prepare('Decision review 1516 destino cambiado entre meses');
      await withTenant(f.tenantId, async () => {
        for (let at = 1, last = 1; at <= last; at++) {
          const { result, readings } = await raced(plan, ids[0], at, () => answer(ids, 'exempt_only'));
          last = readings;
          expect(readings).toBeGreaterThanOrEqual(2);
          expect([at, amounts(result), result.unexplained]).toEqual([at, SEVENTY, []]);
          // The answer was saved, and a plan asked for now is of it: the determination in force credits another figure.
          expect((await refused(plan())).messageKey?.key).toBe('fiscal.iva_proration_close.determination_differs');
          await answer(ids, 'mixed');
        }
        // The door that writes, and at the same time a second request: one draft.
        const door = () => draftIvaProrationClose(scope(), { month: '2026-02', reason: 'Cierre de febrero' });
        const { result } = await raced(() => Promise.allSettled([door(), door()]), ids[0], 1, () => answer(ids, 'exempt_only'));
        const [made] = result.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
        const [not] = result.flatMap((r) => (r.status === 'rejected' ? [r.reason as Refusal] : []));
        expect(amounts(made.plan)).toEqual(SEVENTY);
        expect(['fiscal.iva_proration_close.draft_pending', 'fiscal.iva_proration_close.determination_differs']).toContain(not.messageKey?.key);
        await post(made.draftId);
        expect(await left('2026-01', '2026-02')).toBe('0.00');
      });
    }, 300_000);

    it('a payment dated in January and recorded meanwhile is as one recorded after', async () => {
      await prepare('Decision review 1516 pago registrado entre meses');
      await withTenant(f.tenantId, async () => {
        const { result } = await raced(plan, ids[0], 1, () => halfOn('2026-01', '6130'));
        expect([amounts(result), result.unexplained]).toEqual([SEVENTY, []]);
      });
    }, 300_000);
  });
});
