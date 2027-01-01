import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, bankAccountIn, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import {
  applyCustomerPayment,
  recordCustomerPayment,
  reverseCustomerPayment,
} from '../../src/services/payments/payment-service.js';
import { arReconcile } from '../../src/services/ar/ar-controls.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-955 (#1295), part 3 of 3 · CASH LEFT ON ACCOUNT BY A FOREIGN-CURRENCY
// COLLECTION STAYS ON ACCOUNT IN ITS CURRENCY, AT ITS RATE.
//
// Until now `receipt record --on-account` refused it (FX_AR_ON_ACCOUNT_NOT_WIRED):
// applying it later did not convert. The cash is recognized at the rate of the
// day it was collected (NIF B-15), and the customer's advance keeps that rate
// (NIF D-1 para. 42.4.42: non-monetary, at the historical rate), so 2150 holds
// the dollars at the receipt's rate. Applying it later settles each invoice at
// its own rate, the PPD VAT is caused at the receipt's rate (the day the money
// was collected, LIVA art. 1-B), and the gap is realized FX. Hand figures:
// invoices issued on 1 June at a published 17.50; receipts on 25 June at
// 18.30 and on 26 June at 18.3333; applications on 6 July, when 18.60 was
// published (the rate they do NOT take). Every party is synthetic.
// ============================================================

const INVOICE_DAY = '2026-06-01';
const RECEIPT_DAY = '2026-06-25';
const CENT_DAY = '2026-06-26';
const APPLY_DAY = '2026-07-06';
const NOT_WIRED = 'FX_AR_ON_ACCOUNT_NOT_WIRED';

let f: Fixture;
let customerId: string;

apartarCatalogos('exchange_rates');

/** A USD invoice of `subtotal` + `vat` with method `terms`, issued on INVOICE_DAY at 17.50. */
async function usdInvoice(subtotal: string, vat: string, terms: 'PUE' | 'PPD'): Promise<{ id: string; number: string }> {
  const id = uuidv4();
  const number = `INV-955C-${id.slice(0, 8)}`;
  const total = (Number(subtotal) + Number(vat)).toFixed(2);
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
       total_amount, amount_due, currency_code, exchange_rate, invoice_date, due_date, status, terms, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'USD','1.0000000000',$8,$8,'draft',$9,$10)`,
    [id, f.entityId, number, customerId, subtotal, vat, total, INVOICE_DAY, terms, f.userId]
  );
  await query(
    `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price,
       revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
     VALUES ($1,$2,1,'Servicio exportado',1,$3,$4,$5,$3,$6, 'tasa', CASE WHEN $5::numeric > 0 THEN 16 ELSE 0 END)`,
    [uuidv4(), id, subtotal, f.cuentas['4100'], vat, total]
  );
  await issueInvoice(id, f.userId, { entityId: f.entityId });
  return { id, number };
}

/** `amount` received on `day`, `applied` of it to `invoiceId`, the rest left on account. */
const receive = async (invoiceId: string, amount: string, applied: string, day = RECEIPT_DAY, extra: Record<string, unknown> = {}) =>
  recordCustomerPayment(
    {
      entityId: f.entityId, paymentAmount: amount, paymentDate: day, paymentMethod: 'spei',
      bankAccountId: await bankAccountIn(f), onAccount: true, counterpartyId: customerId,
      applications: [{ documentId: invoiceId, amountApplied: applied }],
      ...extra,
    },
    f.userId
  );

/** Every line of an entry: `code DR|CR amount` and, when it keeps one, `currency foreign @ rate`. */
async function linesOf(entryId: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' ||
            CASE WHEN COALESCE(l.debit_amount, 0) > 0 THEN 'DR ' || l.debit_amount::numeric(19,2)
                 ELSE 'CR ' || l.credit_amount::numeric(19,2) END ||
            COALESCE(' ' || l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2)
                     || ' @ ' || trim(trailing '.' from trim(trailing '0' from l.exchange_rate::text)), '') AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1
      ORDER BY a.code COLLATE "C", l.debit_amount NULLS LAST, l.credit_amount DESC`,
    [entryId]
  );
  return rows.map((r) => r.line);
}

/** What the customer-advance account holds of `entries`, in pesos and in dollars. */
async function advanceOf(entries: string[]): Promise<{ mxn: string; usd: string }> {
  const { rows: [r] } = await query<{ mxn: string; usd: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS mxn,
            COALESCE(SUM(COALESCE(l.foreign_debit, 0) - COALESCE(l.foreign_credit, 0)), 0)::numeric(19,2)::text AS usd
       FROM journal_entry_lines l
      WHERE l.journal_entry_id = ANY($1::uuid[]) AND l.account_id = $2`,
    [entries, f.roles.anticipo_clientes]
  );
  return r;
}

const owed = async (id: string): Promise<string> =>
  (await query<{ d: string }>('SELECT amount_due::numeric(19,2)::text AS d FROM invoices WHERE id = $1', [id])).rows[0].d;

/** A refusal that wrote nothing: the same receipts, allocations and entries before and after. */
async function refusedWithNothingWritten(run: () => Promise<unknown>): Promise<AppError> {
  const count = async () => (await query<{ n: string }>(
    `SELECT (SELECT count(*) FROM journal_entries WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM customer_payments WHERE entity_id = $1) || '/' ||
            (SELECT count(*) FROM payment_allocations pa JOIN customer_payments cp ON cp.id = pa.payment_id
              WHERE cp.entity_id = $1) AS n`,
    [f.entityId]
  )).rows[0].n;
  const before = await count();
  const e = await run().catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect(await count()).toBe(before);
  return e as AppError;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-955 part 3 · USD cash on account', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId });
  for (const [day, rate] of [[INVOICE_DAY, '17.5000'], [RECEIPT_DAY, '18.3000'], [CENT_DAY, '18.3333'], [APPLY_DAY, '18.6000']]) {
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: day, tasa: rate, fuente: 'dof', creadoPor: f.userId });
  }
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'C-955C','Cliente de exportación','XEXX010101000','rfc','USD',$3)`,
    [customerId, f.entityId, f.userId]
  );
});

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-955 part 3 · a USD receipt larger than its invoice leaves the rest on account, in USD at its rate', () => {
  it('records it: the bank at 18.30, the invoice at its 17.50, USD 340.00 in 2150 at 18.30, and the gap realized', async () => {
    // 1,500.00 × 18.30 = 27,450.00; 1,160.00 × 17.50 = 20,300.00; 340.00 × 18.30 = 6,222.00; gain 928.00.
    const invoice = await usdInvoice('1000.00', '160.00', 'PUE');
    const receipt = await receive(invoice.id, '1500.00', '1160.00');
    const entry = receipt.journalEntry!.id;
    expect(await linesOf(entry)).toEqual([
      '1111 DR 27450.00 USD 1500.00 @ 18.3',
      '1120 CR 20300.00 USD 1160.00 @ 17.5',
      '2150 CR 6222.00 USD 340.00 @ 18.3',
      '4320 CR 928.00',
    ]);
    expect(receipt.diferenciaCambiaria).toMatchObject({ tipo: 'utilidad', montoFuncional: '928.0000' });
    expect(await owed(invoice.id)).toBe('0.00');

    // Applied on 6 July to a PPD invoice of 200.00 + 32.00: 2150 gives up USD 232.00 at 18.30 (not 18.60),
    // the receivable leaves at 17.50, the VAT leaves 2125 at 17.50 and is caused at 18.30, and the gap
    // (232.00 × 0.80 − 32.00 × 0.80 = 160.00) is realized.
    const ppd = await usdInvoice('200.00', '32.00', 'PPD');
    const applied = await applyCustomerPayment(
      f.entityId, receipt.paymentId, [{ documentId: ppd.id, amountApplied: '232.00' }], f.userId, { date: APPLY_DAY }
    );
    expect(await linesOf(applied.journalEntry!.id)).toEqual([
      '1120 CR 4060.00 USD 232.00 @ 17.5',
      '2120 CR 585.60 USD 32.00 @ 18.3',
      '2125 DR 560.00 USD 32.00 @ 17.5',
      '2150 DR 4245.60 USD 232.00 @ 18.3',
      '4320 CR 160.00',
    ]);
    expect(applied.remanenteNuevo).toBe('108.00');
    expect(await owed(ppd.id)).toBe('0.00');
    const { rows: [stored] } = await query<{ iva: string }>(
      `SELECT iva_reclass_amount::numeric(19,2)::text AS iva FROM payment_allocations
        WHERE payment_id = $1 AND invoice_id = $2 AND unapplied_at IS NULL`,
      [receipt.paymentId, ppd.id]
    );
    expect(stored.iva).toBe('560.00');
    expect((await arReconcile(f.entityId)).balanced).toBe(true);

    // Reversed, every entry is mirrored: both invoices owe again and 2150 keeps nothing of the receipt.
    const reversed = await reverseCustomerPayment(f.entityId, receipt.paymentId, { reason: 'Prueba sintética' }, f.userId);
    expect(reversed.reversals).toHaveLength(2);
    expect(await owed(invoice.id)).toBe('1160.00');
    expect(await owed(ppd.id)).toBe('232.00');
    const { rows } = await query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE entity_id = $1
          AND (source_id = $2 OR reverses_entry_id IN (SELECT id FROM journal_entries WHERE source_id = $2))`,
      [f.entityId, receipt.paymentId]
    );
    expect(await advanceOf(rows.map((r) => r.id))).toEqual({ mxn: '0.00', usd: '0.00' });
  });

  it('applied in tranches, 2150 gives back exactly what it took: the cent the tranches miss is its own line', async () => {
    // 100.01 left at 18.3333 = 1,833.51. Applied 50.00 then 50.01: q(100.01 r) − q(50.01 r) = 916.66 against
    // a truthful 916.67 for USD 50.00, so a CR 2150 0.01 without dollars; then 916.85 for USD 50.01.
    const collected = await usdInvoice('100.00', '16.00', 'PUE');
    const receipt = await receive(collected.id, '216.01', '116.00', CENT_DAY);
    expect(await linesOf(receipt.journalEntry!.id)).toEqual([
      '1111 DR 3960.18 USD 216.01 @ 18.3333',
      '1120 CR 2030.00 USD 116.00 @ 17.5',
      '2150 CR 1833.51 USD 100.01 @ 18.3333',
      '4320 CR 96.67',
    ]);
    const target = await usdInvoice('100.00', '16.00', 'PUE');
    const first = await applyCustomerPayment(
      f.entityId, receipt.paymentId, [{ documentId: target.id, amountApplied: '50.00' }], f.userId, { date: APPLY_DAY }
    );
    expect(await linesOf(first.journalEntry!.id)).toEqual([
      '1120 CR 875.00 USD 50.00 @ 17.5',
      '2150 DR 916.67 USD 50.00 @ 18.3333',
      '2150 CR 0.01',
      '4320 CR 41.66',
    ]);
    const second = await applyCustomerPayment(
      f.entityId, receipt.paymentId, [{ documentId: target.id, amountApplied: '50.01' }], f.userId, { date: APPLY_DAY }
    );
    expect(await linesOf(second.journalEntry!.id)).toEqual([
      '1120 CR 875.18 USD 50.01 @ 17.5',
      '2150 DR 916.85 USD 50.01 @ 18.3333',
      '4320 CR 41.67',
    ]);
    expect(await advanceOf([receipt.journalEntry!.id, first.journalEntry!.id, second.journalEntry!.id]))
      .toEqual({ mxn: '0.00', usd: '0.00' });
  });

  it('an advance treatment that causes no VAT (0 %) records the rest in 2150 the same way', async () => {
    const invoice = await usdInvoice('100.00', '0.00', 'PUE');
    const receipt = await receive(invoice.id, '150.00', '100.00', RECEIPT_DAY, { advanceTreatment: '0' });
    expect(await linesOf(receipt.journalEntry!.id)).toEqual([
      '1111 DR 2745.00 USD 150.00 @ 18.3',
      '1120 CR 1750.00 USD 100.00 @ 17.5',
      '2150 CR 915.00 USD 50.00 @ 18.3',
      '4320 CR 80.00',
    ]);
  });
});

describe('MNE-001-955 part 3 · what still refuses, by key, writing nothing', () => {
  it('an advance whose VAT is caused when collected (16 %): the rate its cancellation takes is not wired', async () => {
    const invoice = await usdInvoice('100.00', '16.00', 'PUE');
    const e = await refusedWithNothingWritten(() => receive(invoice.id, '216.00', '116.00', RECEIPT_DAY, { advanceTreatment: '16' }));
    expect(e.code).toBe(NOT_WIRED);
    expect(e.messageKey?.key).toBe('error.FX_AR_ON_ACCOUNT_NOT_WIRED.advance_vat');
    expect(e.message).toContain('100.00 USD');
  });

  it('cash on account through a bank account in pesos: the rate of the cash left is the owner\'s open question', async () => {
    const invoice = await usdInvoice('100.00', '16.00', 'PUE');
    const e = await refusedWithNothingWritten(() => receive(invoice.id, '216.00', '116.00', RECEIPT_DAY, { bankAmount: '3960.00' }));
    expect(e.code).toBe(NOT_WIRED);
    expect(e.messageKey?.key).toBe('error.FX_AR_ON_ACCOUNT_NOT_WIRED.bank_amount');
  });

  it('a customer withholding on an application of USD cash on account', async () => {
    const collected = await usdInvoice('100.00', '16.00', 'PUE');
    const receipt = await receive(collected.id, '216.00', '116.00');
    const target = await usdInvoice('100.00', '16.00', 'PUE');
    const e = await refusedWithNothingWritten(() => applyCustomerPayment(
      f.entityId, receipt.paymentId, [{ documentId: target.id, amountApplied: '90.00', withholdingIva: '10.00' }], f.userId,
      { date: APPLY_DAY }
    ));
    expect(e.code).toBe(NOT_WIRED);
    expect(e.messageKey?.key).toBe('error.FX_AR_ON_ACCOUNT_NOT_WIRED.withholding');
    expect(await owed(target.id)).toBe('116.00');
  });
});
