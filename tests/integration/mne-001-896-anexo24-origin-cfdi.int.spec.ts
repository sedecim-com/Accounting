import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { generarAuxiliar, generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import type { HallazgoPoliza } from '../../src/services/sat/anexo24/polizas-invariantes.js';

// ============================================================
// MNE-001-896 (#608) · the vouchers file declares the CFDI of a received
// credit note and those of a pay run, writes TipCamb when the document has a
// rate, and a voucher whose origin carries a CFDI the file does not declare
// goes out with its finding. Postgres and the real xmllint, offline: a file is
// deliverable only when PolizasPeriodo_1_3.xsd, or AuxiliarFolios_1_3.xsd for
// the folio auxiliary, accepts its bytes (MNE-001-667).
//
//   January   a bill of USD 116.00 at 17.25, with its CFDI
//   February  a received credit note of 58.00, with its CFDI row
//   March     a pay run: two receipts stamped, one with a simulated folio
//   April     a received note with no CFDI row; a run where one worker's RFC is malformed
//
// The note's entry is written as postReceivedCreditNote writes it: source
// `vendor_credit_note`, the bill as source_id, the note's UUID as reference.
// Synthetic data; runs as superuser like its siblings.
// ============================================================

let f: Fixture;

const AUDIT = { tipo: 'AF', numOrden: 'ABC1234567/26' } as const;
const VENDOR_RFC = 'CCC030303CC3';
const BILL_UUID = uuidv4().toUpperCase();
const NOTE_UUID = uuidv4().toUpperCase();
const NOTE_WITHOUT_ROW = uuidv4().toUpperCase();
const WORKERS = [
  { number: 'E-001', rfc: 'XOJI740919U48', net: '8450.50', status: 'stamped', uuid: uuidv4().toUpperCase() },
  { number: 'E-002', rfc: 'PEGJ800101AB1', net: '12000.00', status: 'stamped', uuid: uuidv4().toUpperCase() },
  { number: 'E-003', rfc: 'LOMA850505CD2', net: '9999.00', status: 'failed', uuid: uuidv4().toUpperCase() },
] as const;
const MALFORMED = { number: 'E-004', rfc: 'XOJI7409', net: '500.00', status: 'stamped', uuid: uuidv4().toUpperCase() } as const;
const BESIDE_IT = { number: 'E-005', rfc: 'RUSA900202EF3', net: '700.00', status: 'stamped', uuid: uuidv4().toUpperCase() } as const;
const entries: Record<string, string> = {};

type File = 'vouchers' | 'folios';

async function generate(file: File, month: number) {
  const opts = { periodo: f.periodos[month], solicitud: AUDIT, dryRun: true };
  if (file === 'vouchers') {
    const p = await generarPolizas(f.entityId, opts);
    return { findings: p.hallazgos, deliverable: p.puedeEntregarse, xml: p.xml };
  }
  const a = await generarAuxiliar(f.entityId, 'folios', opts);
  return { findings: a.findings, deliverable: a.deliverable, xml: a.xml };
}

const shape = (hs: readonly HallazgoPoliza[]) => hs.map((h) => [h.check, h.severity, h.referencia]);

/** The attributes of one CompNal (vouchers) or ComprNal (folio auxiliary), in the builder's order. */
const node = (uuid: string, rfc: string, total: string, extra = '') =>
  `Nal UUID_CFDI="${uuid}" RFC="${rfc}" MontoTotal="${total}"${extra}/>`;

const day = (month: number, d = 10) => fechaEnPeriodo(month, d).toISOString().slice(0, 10);

async function post(month: number, debit: string, credit: string, amount: string, source: { sourceType: string; sourceId: string; reference?: string }) {
  const je = await createJournalEntry(
    f.entityId,
    fechaEnPeriodo(month, 12),
    JournalEntryType.STANDARD,
    `Origen ${source.sourceType}`,
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description: 'Cargo' },
      { account_id: credit, debit_amount: null, credit_amount: amount, description: 'Abono' },
    ],
    f.userId,
    { ...source, autoPost: true }
  );
  return je.entry_number;
}

type Worker = { number: string; rfc: string; net: string; status: string; uuid: string };

async function payRun(month: number, workers: readonly Worker[]): Promise<string> {
  const [schedule, period, run] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1, $2, $3, $4, 'monthly', 'MX', $5)`,
    [schedule, f.tenantId, f.entityId, `Nómina ${month}`, day(month, 1)]
  );
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
     VALUES ($1, $2, $3, $4, $5, $5, 2026)`,
    [period, f.tenantId, schedule, day(month, 1), day(month, 28)]
  );
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, status, tax_year_used) VALUES ($1, $2, $3, 'approved', 2026)`,
    [run, f.tenantId, period]
  );
  for (const w of workers) {
    const employee = uuidv4();
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date, country_code, rfc, currency_code)
       VALUES ($1, $2, $3, $4, 'Persona', 'Sintética', '2024-01-01', 'MX', $5, 'MXN')`,
      [employee, f.tenantId, f.entityId, w.number, w.rfc]
    );
    await query(
      `INSERT INTO paychecks (tenant_id, pay_run_id, employee_id, gross_earnings, net_pay, cfdi_uuid, cfdi_status)
       VALUES ($1, $2, $3, $4, $4, $5, $6)`,
      [f.tenantId, run, employee, w.net, w.uuid, w.status]
    );
  }
  return run;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-896 origin CFDI');
  const vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,'V-896','Aceros del Norte',$3,'rfc','MXN',$4)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId]
  );
  const billId = uuidv4();
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount, total_amount,
                        amount_due, amount_paid, currency_code, exchange_rate, bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1,$2,'BILL-896',$3,'F-896',100,16,116,116,0,'USD',17.25,$4,$4,'posted',$5,$6)`,
    [billId, f.entityId, vendorId, day(1), f.userId, BILL_UUID]
  );
  entries.bill = await post(1, f.cuentas['6100'], f.roles.cxp, '2001.0000', { sourceType: 'bill', sourceId: billId });

  await query(
    `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
                                import_source, subtotal, total, xml_content, xml_hash, processing_status)
     VALUES ($1, $2, 'cfdi_egreso', $3, '4.0', $4, $5, 'XAXX010101000', 'manual_upload', 50, 58, '<xml/>', $6, 'completed')`,
    [uuidv4(), f.entityId, NOTE_UUID, day(2), VENDOR_RFC, uuidv4().replace(/-/g, '')]
  );
  entries.note = await post(2, f.roles.cxp, f.cuentas['6100'], '58.0000', {
    sourceType: 'vendor_credit_note', sourceId: billId, reference: NOTE_UUID,
  });

  entries.run = await post(3, f.cuentas['6110'], f.cuentas['2140'], '20450.5000', {
    sourceType: 'pay_run', sourceId: await payRun(3, WORKERS),
  });

  entries.noteWithoutRow = await post(4, f.roles.cxp, f.cuentas['6100'], '30.0000', {
    sourceType: 'vendor_credit_note', sourceId: billId, reference: NOTE_WITHOUT_ROW,
  });
  entries.malformed = await post(4, f.cuentas['6110'], f.cuentas['2140'], '1200.0000', {
    sourceType: 'pay_run', sourceId: await payRun(4, [MALFORMED, BESIDE_IT]),
  });
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('each CFDI its origin carries is declared, and both schemas accept the file', () => {
  it.each(['vouchers', 'folios'] as const)('%s, January: the USD bill carries Moneda and TipCamb, the rate of the bill', async (file) => {
    const r = await generate(file, 1);
    expect([r.findings, r.deliverable]).toEqual([[], true]);
    expect(r.xml).toContain(node(BILL_UUID, VENDOR_RFC, '116.00', ' Moneda="USD" TipCamb="17.25"'));
  });

  it.each(['vouchers', 'folios'] as const)('%s, February: the received credit note, by its own CFDI and its issuer', async (file) => {
    const r = await generate(file, 2);
    expect([r.findings, r.deliverable]).toEqual([[], true]);
    expect(r.xml).toContain(node(NOTE_UUID, VENDOR_RFC, '58.00'));
    expect(r.xml).toContain(`NumUnIdenPol="${entries.note}"`);
  });

  it.each(['vouchers', 'folios'] as const)('%s, March: one node per stamped receipt of the run, at its net pay; a simulated folio is no support', async (file) => {
    const r = await generate(file, 3);
    expect([r.findings, r.deliverable]).toEqual([[], true]);
    const [first, second, simulated] = WORKERS;
    const a = r.xml.indexOf(node(first.uuid, first.rfc, '8450.50'));
    const b = r.xml.indexOf(node(second.uuid, second.rfc, '12000.00'));
    expect([a > 0, b > a]).toEqual([true, true]);
    expect(r.xml).not.toContain(simulated.uuid);
  });
});

describe('a CFDI the origin carries and the file cannot declare is named, once', () => {
  it.each(['vouchers', 'folios'] as const)('%s, April: the note with no CFDI row and the receipt with a malformed RFC, one warning each', async (file) => {
    const r = await generate(file, 4);
    expect(shape(r.findings).sort()).toEqual(
      [
        ['comprobante-sin-rfc-usable', 'warning', entries.malformed],
        ['origin-cfdi-without-node', 'warning', entries.noteWithoutRow],
      ].sort()
    );
    expect(r.findings.find((h) => h.check === 'origin-cfdi-without-node')?.detalle).toContain(NOTE_WITHOUT_ROW);
    expect(r.findings.find((h) => h.check === 'comprobante-sin-rfc-usable')?.detalle).toContain(
      `el recibo de nómina del trabajador ${MALFORMED.number} trae el CFDI ${MALFORMED.uuid}`
    );
    expect(r.deliverable).toBe(true);
    expect(r.xml).not.toContain(NOTE_WITHOUT_ROW);
    expect(r.xml).not.toContain(MALFORMED.uuid);
    expect(r.xml).toContain(node(BESIDE_IT.uuid, BESIDE_IT.rfc, '700.00'));
  });
});
