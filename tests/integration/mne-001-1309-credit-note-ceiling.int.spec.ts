import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { textIn } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1309 (#1782) · TWO MONTHS OF NOTES UP TO THE VALUE OF THEIR ACTS
//
// RLIVA art. 24, by hand, every sale PUE at 16 % and still owed, so each note
// goes in its own month (MNE-001-1308):
//
//   Jun  sale 20,000.00 → 20,000.00 / 3,200.00
//   Jul  sale 10,000.00; notes on June's sale 9,000.00 and 6,000.00 = 15,000.00
//        → subtracts 10,000.00: 0.00 / 0.00, and 5,000.00 / 800.00 are left
//   Aug  sale 20,000.00 → subtracts 5,000.00: 15,000.00 / 2,400.00
//   Sep  sale 1,000.00 → 1,000.00 / 160.00: nothing is left
// Synthetic data only.
// ============================================================

let f: Fixture;
let customerId: string;
const CODE = 'IVA-WP-CREDIT-NOTE-REMAINDER';
const papers: Record<number, IvaWorkpaper> = {};

async function sale(date: string, price: string): Promise<string> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN', cfdi_metodo_pago: 'PUE', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: price, tax_rate: '16' }],
  });
  return (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice.id;
}

async function note(invoiceId: string, subtotal: string, date: string): Promise<void> {
  const cn = await createCreditNote({ entity_id: f.entityId, invoice_id: invoiceId, type: 'devolucion', credit_date: date, subtotal }, f.userId);
  await issueCreditNote(f.entityId, cn.id, f.userId);
}

const box = (wp: IvaWorkpaper) => [Number(wp.figures.charged.tasa16.base).toFixed(2), Number(wp.figures.charged.tasa16.iva).toFixed(2)];
const said = (wp: IvaWorkpaper, code: string, lang: 'en' | 'es' = 'en') => {
  const h = wp.findings.find((x) => x.codigo === code);
  return h && textIn(h.mensaje, lang);
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1309');
  await seedPolicies({ tenantId: f.tenantId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1, $2, 'C-1309', 'Cliente Sintetico SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  const june = await sale('2026-06-05', '20000');
  await sale('2026-07-02', '10000');
  await note(june, '9000.00', '2026-07-10');
  await note(june, '6000.00', '2026-07-20');
  await sale('2026-08-03', '20000');
  await sale('2026-09-01', '1000');
  for (const m of [7, 8, 9]) papers[m] = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: m });
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the credit notes of a month, up to the value of its taxed acts', () => {
  it('July subtracts 10,000.00 of 15,000.00: it causes 0.00 and not -800.00, and leaves 5,000.00 / 800.00', () => {
    expect(box(papers[7])).toEqual(['0.00', '0.00']);
    expect(papers[7].noteRemainders).toEqual([{ month: '2026-07', box: 'tasa16', base: '5000.0000', iva: '800.0000' }]);
    expect(papers[7].settlement?.resultCents).toBe('0.00');
    expect(said(papers[7], CODE)).toMatch(/2026-07, 16 %: 5000\.00 \+ 800\.00/);
    // 2120 moved the whole of both notes: the tie-out names what waits.
    expect(said(papers[7], 'IVA-WP-CHARGED-VS-LEDGER', 'es')).toMatch(/explican 800\.0000: .*2026-07/);
  });

  it('August subtracts the 5,000.00 and causes 2,400.00, naming the month it comes from and that the oldest goes first', () => {
    expect(box(papers[8])).toEqual(['15000.00', '2400.00']);
    expect(papers[8].noteRemainders).toEqual([]);
    expect(said(papers[8], CODE)).toMatch(/2026-07, 16 %: 5000\.00 \+ 800\.00.*oldest/s);
    expect(said(papers[8], CODE, 'es')).toMatch(/hasta por el valor de las actividades.*2026-07, 16 %: 5000\.00 \+ 800\.00.*más antiguo/s);
    expect(said(papers[8], 'IVA-WP-CHARGED-VS-LEDGER', 'es')).toMatch(/explican -800\.0000: .*2026-07/);
  });

  it('September finds nothing left', () => {
    expect(box(papers[9])).toEqual(['1000.00', '160.00']);
    expect(said(papers[9], CODE)).toBeUndefined();
  });

  it('the filing paper\'s lines still add up to their figure, the remainder on a line of its own', async () => {
    const wp = await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 8, forms: ['iva'] });
    const line = wp.sections[0].lines.find((l) => l.key === 'charged.tasa16.iva');
    const amounts = (line?.source.documents ?? []).map((d) => Number(d.amount));
    expect(amounts.sort((a, b) => a - b)).toEqual([-800, 3200]);
  });
});
