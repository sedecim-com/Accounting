import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { generarAuxiliar, generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { validateAgainstOfficialXsd } from '../../src/services/sat/anexo24/official-xsd.js';

// ============================================================
// #1506 (decision review, item 3) · TipCamb fits the schema's five decimals.
//
// PolizasPeriodo_1_3.xsd:62-70 (and AuxiliarFolios_1_3.xsd:61-68) types
// TipCamb as xs:decimal with fractionDigits 5. A bill carries its rate in a
// DECIMAL(19,10) column, so a received CFDI with a six-decimal TipoCambio, or
// a rate stored as the inverse of a quote, used to be written as it stands and
// the official XSD refused the whole month. The attribute is now rounded half
// up to five decimals; the bill keeps its full rate.
//
//   January   a bill of USD 116.00 at 17.123456, with its CFDI
//   February  a bill of JPY 116.00 at 1 / 8.9012 = 0.1123444030, with its CFDI
//
// Postgres and the real xmllint, offline. Synthetic data.
// ============================================================

let f: Fixture;

const AUDIT = { tipo: 'AF', numOrden: 'ABC1234567/26' } as const;
const VENDOR_RFC = 'CCC030303CC3';
const USD_UUID = uuidv4().toUpperCase();
const JPY_UUID = uuidv4().toUpperCase();
const bills: Record<string, string> = {};

type File = 'vouchers' | 'folios';

async function generate(file: File, month: number) {
  const opts = { periodo: f.periodos[month], solicitud: AUDIT, dryRun: true };
  if (file === 'vouchers') {
    const p = await generarPolizas(f.entityId, opts);
    return { findings: p.hallazgos.map((h) => h.check), deliverable: p.puedeEntregarse, xml: p.xml };
  }
  const a = await generarAuxiliar(f.entityId, 'folios', opts);
  return { findings: a.findings.map((h) => h.check), deliverable: a.deliverable, xml: a.xml };
}

const SCHEMA = { vouchers: 'journal', folios: 'voucherAuxiliary' } as const;

const node = (uuid: string, extra: string) =>
  `Nal UUID_CFDI="${uuid}" RFC="${VENDOR_RFC}" MontoTotal="116.00"${extra}/>`;

const day = (month: number) => fechaEnPeriodo(month, 10).toISOString().slice(0, 10);

async function bill(month: number, vendorId: string, currency: string, rate: string, uuid: string, mxn: string) {
  const id = uuidv4();
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1,$2,$3,$4,$3,100,16,116,116,0,$5,$6,$7,$7,'posted',$8,$9)`,
    [id, f.entityId, `BILL-1506-${month}`, vendorId, currency, rate, day(month), f.userId, uuid]
  );
  await createJournalEntry(
    f.entityId,
    fechaEnPeriodo(month, 12),
    JournalEntryType.STANDARD,
    'Origen bill',
    [
      { account_id: f.cuentas['6100'], debit_amount: mxn, credit_amount: null, description: 'Cargo' },
      { account_id: f.roles.cxp, debit_amount: null, credit_amount: mxn, description: 'Abono' },
    ],
    f.userId,
    { sourceType: 'bill', sourceId: id, autoPost: true }
  );
  return id;
}

beforeAll(async () => {
  f = await crearInquilino('#1506 TipCamb five decimals');
  const vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-1506','Aceros del Norte',$3,'rfc','MXN',$4)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId]
  );
  // 116.00 × 17.123456 = 1,986.320896 → 1,986.32; 116.00 × 0.1123444030 = 13.0319507 → 13.03.
  bills.usd = await bill(1, vendorId, 'USD', '17.123456', USD_UUID, '1986.3200');
  bills.jpy = await bill(2, vendorId, 'JPY', '0.1123444030', JPY_UUID, '13.0300');
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a rate finer than five decimals goes out rounded half up, and the official XSD accepts the file', () => {
  it.each(['vouchers', 'folios'] as const)('%s, January: the bill at 17.123456 declares TipCamb="17.12346"', async (file) => {
    const r = await generate(file, 1);
    expect(r.xml).toContain(node(USD_UUID, ' Moneda="USD" TipCamb="17.12346"'));
    expect([r.findings, r.deliverable]).toEqual([[], true]);
    expect(validateAgainstOfficialXsd(r.xml, SCHEMA[file]).valid).toBe(true);
  });

  it.each(['vouchers', 'folios'] as const)('%s, February: an inverse rate, 0.1123444030, declares TipCamb="0.11234"', async (file) => {
    const r = await generate(file, 2);
    expect(r.xml).toContain(node(JPY_UUID, ' Moneda="JPY" TipCamb="0.11234"'));
    expect([r.findings, r.deliverable]).toEqual([[], true]);
    expect(validateAgainstOfficialXsd(r.xml, SCHEMA[file]).valid).toBe(true);
  });

  it('the bills keep their full rate: only the attribute is rounded', async () => {
    const r = await query<{ id: string; rate: string }>(
      `SELECT id::text, exchange_rate::text AS rate FROM bills WHERE id = ANY($1::uuid[])`,
      [[bills.usd, bills.jpy]]
    );
    const byId = new Map(r.rows.map((row) => [row.id, row.rate]));
    expect([byId.get(bills.usd), byId.get(bills.jpy)]).toEqual(['17.1234560000', '0.1123444030']);
  });
});
