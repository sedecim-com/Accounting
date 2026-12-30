import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query } from '../../src/database/connection.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';
import { createInvoice, issueInvoice, updateDraftInvoice, type InvoiceLineInput } from '../../src/services/ar/invoice-service.js';
import { buildInvoiceCfdiXml } from '../../src/services/sat/cfdi40/income-cfdi-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { ValidationError } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-1305 (#1531) · EACH LINE OF A SALE SAYS ITS VAT
//
// Measured on the parent: a line of 1,000.00 at 15 % was booked with 150.00 of
// VAT, one with no rate was accepted and left no trace of why, a numeric 0 from
// the API was stored as "no rate", and the CFDI of that line said "not subject".
//
// By hand: LIVA art. 1o., 1,000.00 at 16 % = 160.00; the decree of the northern
// border region, half of it, 80.00. Synthetic data only.
// ============================================================

let mx: Fixture;
let us: Fixture;
let srv: Servidor;
let usSrv: Servidor;
const customers = new Map<string, string>();

async function customerOf(f: Fixture, currency: string): Promise<void> {
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, payment_terms, currency_code, tax_id, tax_id_type,
       tax_regime, tax_postal_code, uso_cfdi, created_by)
     VALUES ($1, $2, $3, 'Cliente 1305', 'Net 30', $4, 'URE180429TM6', 'rfc', '601', '65000', 'G03', $5)`,
    [id, f.entityId, `C-1305-${id.slice(0, 8)}`, currency, f.userId]
  );
  customers.set(f.entityId, id);
}

const lineOf = (f: Fixture, vat: Partial<InvoiceLineInput>): InvoiceLineInput => ({
  revenue_account_id: f.cuentas['4100'], unit_price: '1000.00', description: 'Servicio', cfdi_product_code: '84111506', cfdi_unit_code: 'E48', ...vat,
});
const create = (f: Fixture, vats: Array<Partial<InvoiceLineInput>>, date = '2026-07-15') => createInvoice({
  entity_id: f.entityId, customer_id: customers.get(f.entityId) as string, invoice_date: date, due_date: '2027-02-15',
  currency_code: 'MXN', created_by: f.userId, lines: vats.map((v) => lineOf(f, v)),
});
const linesOf = async (invoiceId: string) =>
  (await query<{ said: string }>(
    `SELECT concat_ws(' ', COALESCE(tipo_factor, '-'), COALESCE(tax_rate::numeric(9,2)::text, '-'), tax_amount::numeric(19,2)::text) AS said
       FROM invoice_lines WHERE invoice_id = $1 ORDER BY line_number`, [invoiceId]
  )).rows.map((r) => r.said);
const refusedBy = async (p: Promise<unknown>): Promise<string> => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return (err as ValidationError).messageKey?.key ?? (err as Error).message;
};
const invoiceCount = async (f: Fixture) =>
  (await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM invoices WHERE entity_id = $1', [f.entityId])).rows[0].n;

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-1305 books in pesos');
  await customerOf(mx, 'MXN');
  await query(`UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '06600' WHERE id = $1`, [mx.entityId]);
  us = await crearInquilino('MNE-001-1305 books in dollars', { pais: 'US' });
  await customerOf(us, 'USD');
  srv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(mx));
  usSrv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(us));
}, 180_000);

afterAll(async () => {
  await srv?.cerrar();
  await usSrv?.cerrar();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('capturing a Mexican sale', () => {
  it('the four answers: 1,000.00 at 16 % is 160.00, and 0 %, exempt and not subject are told apart', async () => {
    const draft = await create(mx, [{ tax_rate: '16' }, { vat_regime: '0' }, { vat_regime: 'exento' }, { vat_regime: 'no_objeto' }]);
    expect(await linesOf(draft.id)).toEqual(['tasa 16.00 160.00', 'tasa 0.00 0.00', 'exento - 0.00', 'no_objeto - 0.00']);
    expect([draft.subtotal, draft.tax_amount, draft.total_amount].map(Number)).toEqual([4000, 160, 4160]);
  });

  it('15 % and a line that says nothing are refused, and neither draws a number nor writes', async () => {
    const before = await invoiceCount(mx);
    expect(await refusedBy(create(mx, [{ tax_rate: '15' }]))).toBe('error.VALIDATION_ERROR.invoice.vat_rate_not_in_force');
    expect(await refusedBy(create(mx, [{ tax_rate: '16' }, {}]))).toBe('error.VALIDATION_ERROR.invoice.vat_missing');
    expect(await invoiceCount(mx)).toBe(before);
  });

  it('8 % waits for the declared border region and ends with its decree, also when only the date moves', async () => {
    expect(await refusedBy(create(mx, [{ tax_rate: '8' }]))).toBe('error.VALIDATION_ERROR.invoice.vat_border_rate');
    await query(
      `UPDATE legal_entities SET border_region = 'northern', border_region_from = '2026-01-01', border_region_evidence = 'aviso 1305' WHERE id = $1`,
      [mx.entityId]
    );
    try {
      const draft = await create(mx, [{ tax_rate: '8' }]);
      expect(await linesOf(draft.id)).toEqual(['tasa 8.00 80.00']);
      // The decrees run to 31 December 2027 (DOF 28-12-2026, MNE-001-1388).
      await updateDraftInvoice(draft.id, { entityId: mx.entityId, invoice_date: '2027-01-04' }, mx.userId);
      expect(await linesOf(draft.id)).toEqual(['tasa 8.00 80.00']);
      expect(await refusedBy(updateDraftInvoice(draft.id, { entityId: mx.entityId, invoice_date: '2028-01-01' }, mx.userId)))
        .toBe('error.VALIDATION_ERROR.invoice.vat_border_rate');
      await updateDraftInvoice(draft.id, { entityId: mx.entityId, invoice_date: '2026-07-20' }, mx.userId);
    } finally {
      await query(
        `UPDATE legal_entities SET border_region = NULL, border_region_from = NULL, border_region_evidence = NULL WHERE id = $1`, [mx.entityId]
      );
    }
  });

  it('editing the lines follows the same rule, and a draft from before the column can still change its date', async () => {
    const draft = await create(mx, [{ tax_rate: '16' }]);
    expect(await refusedBy(updateDraftInvoice(draft.id, { entityId: mx.entityId, lines: [lineOf(mx, {})] }, mx.userId)))
      .toBe('error.VALIDATION_ERROR.invoice.vat_missing');
    expect(await linesOf(draft.id)).toEqual(['tasa 16.00 160.00']);
    await updateDraftInvoice(draft.id, { entityId: mx.entityId, lines: [lineOf(mx, { vat_regime: 'exento' })] }, mx.userId);
    expect(await linesOf(draft.id)).toEqual(['exento - 0.00']);
    await query('UPDATE invoice_lines SET tipo_factor = NULL WHERE invoice_id = $1', [draft.id]);
    await updateDraftInvoice(draft.id, { entityId: mx.entityId, invoice_date: '2026-07-21' }, mx.userId);
    expect(await linesOf(draft.id)).toEqual(['- - 0.00']);
  });
});

describe('POST /v1/invoices', () => {
  const body = (f: Fixture, line: Record<string, unknown>, currency = 'MXN') => ({
    entity_id: f.entityId, customer_id: customers.get(f.entityId), invoice_date: '2026-07-15', due_date: '2026-08-15', currency_code: currency,
    lines: [{ unit_price: '1000.00', revenue_account_id: f.cuentas['4100'], ...line }],
  });
  const idOf = (r: { body: unknown }): string => (r.body as { data: { id: string } }).data.id;

  it('takes vat_regime, keeps a numeric 0 and answers 422 to a line with neither', async () => {
    const exempt = await pedir(srv, 'POST', '/v1/invoices', body(mx, { vat_regime: 'exento' }));
    expect(exempt.status, JSON.stringify(exempt.body)).toBe(201);
    expect(await linesOf(idOf(exempt))).toEqual(['exento - 0.00']);
    const zero = await pedir(srv, 'POST', '/v1/invoices', body(mx, { tax_rate: 0 }));
    expect(await linesOf(idOf(zero))).toEqual(['tasa 0.00 0.00']);
    for (const line of [{}, { tax_rate: 15 }, { vat_regime: 'zero' }]) {
      expect((await pedir(srv, 'POST', '/v1/invoices', body(mx, line))).status, JSON.stringify(line)).toBe(422);
    }
  });

  it('an entity kept in dollars does not change: any rate, or none', async () => {
    const taxed = await pedir(usSrv, 'POST', '/v1/invoices', body(us, { tax_rate: '7.25' }, 'USD'));
    expect(await linesOf(idOf(taxed))).toEqual(['- 7.25 72.50']);
    const plain = await pedir(usSrv, 'POST', '/v1/invoices', body(us, {}, 'USD'));
    expect(await linesOf(idOf(plain))).toEqual(['- - 0.00']);
  });
});

describe('the CFDI of the invoice', () => {
  it('writes what each line states: 16 and 0 as Tasa, exempt as Exento, not subject as ObjetoImp 01', async () => {
    const draft = await create(mx, [{ tax_rate: '16' }, { vat_regime: '0' }, { vat_regime: 'exento' }, { vat_regime: 'no_objeto' }]);
    await issueInvoice(draft.id, mx.userId, { entityId: mx.entityId });
    const xml = await buildInvoiceCfdiXml(draft.id, mx.entityId, new Date('2026-07-15T18:00:00Z'));
    const concepts = (xml.match(/<cfdi:Concepto [\s\S]*?(?:<\/cfdi:Concepto>|\/>)/g) ?? []).map((c) =>
      [/ObjetoImp="(\d+)"/, /TipoFactor="(\w+)"/, /TasaOCuota="([\d.]+)"/].map((re) => re.exec(c)?.[1] ?? '-').join(' '));
    expect(concepts).toEqual(['02 Tasa 0.160000', '02 Tasa 0.000000', '02 Exento -', '01 - -']);
  });

  it('a line from before the column that never said its regime is named, not stamped as not subject', async () => {
    const draft = await create(mx, [{ vat_regime: 'exento' }]);
    await issueInvoice(draft.id, mx.userId, { entityId: mx.entityId });
    await query('UPDATE invoice_lines SET tipo_factor = NULL WHERE invoice_id = $1', [draft.id]);
    await expect(buildInvoiceCfdiXml(draft.id, mx.entityId)).rejects.toThrow(/line 1\.vat_regime/);
  });
});

describe('the column', () => {
  it('refuses a regime its tax contradicts, and lets a row that says nothing be', async () => {
    const { id } = await create(mx, [{ tax_rate: '16' }]);
    for (const bad of [`tipo_factor = 'exento'`, `tipo_factor = 'no_objeto', tax_rate = NULL`, `tax_rate = NULL`, `tipo_factor = 'cuota'`]) {
      await expect(query(`UPDATE invoice_lines SET ${bad} WHERE invoice_id = $1`, [id]), bad).rejects.toThrow(/check constraint/);
    }
    await query('UPDATE invoice_lines SET tipo_factor = NULL, tax_rate = NULL WHERE invoice_id = $1', [id]);
  });
});
