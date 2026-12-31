import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { planIvaProrationClose } from '../../src/services/fiscal/iva-proration-close.js';
import { construirDiot, esEntregable } from '../../src/services/sat/diot/index.js';
import { registerDiotCommand } from '../../src/cli/diot-command.js';
import { setLanguage } from '../../src/i18n/index.js';
import { ExitCode } from '../../src/cli/kernel/index.js';

// ============================================================
// MNE-001-1167 (#1075), part 2 of MNE-001-918 · THE DIOT FILE DECLARES THE
// PROPORTION BOXES FROM THE IVA WORKPAPER'S PROPORTION, AND AN ENTITY WITH
// EXEMPT ACTS IS NO LONGER REFUSED.
//
// SAT, «Instructivo para el armado del archivo de carga masiva, DIOT», Enero
// 2025 (the URL of SAT_SOURCE), re-read on 2026-12-15: §3.3, second box of
// the 16 % group, «Asociado a actividades por las cuales se aplicó una
// proporción / Actos o actividades totales pagados a la tasa del 16% de IVA»
// (field 23); §3.4, first box of the same group, the same name (field 36).
//
// Measured before: under the default `taxed_only` the May file wrote 160 in
// field 22 while the paper credited 106.67, and nothing blocked (the exempt
// sale's account is not mapped to agrupador 401.07); `workpaper_proration`
// was not a value of the key.
//
// Hand figures (the paper's case, MNE-001-385):
//   2026-05  sale PUE 3,000.00 at 16 % · sale PUE 1,500.00 exempt
//            purchase PUE 1,000.00 + 160.00, paid
//   proportion 3,000 / 4,500 = 0.6666, cut (CFF art. 17-A) · 160 × 0.6666 = 106.6560
//   record: 12 = 1000 · 22 empty · 23 = 107 · 36 = 160 − 107 = 53
//   2026-06  purchase PUE 500.00 + 80.00, paid; no sale: nothing to prorate,
//            22 = 80 · 23 and 36 empty
// ============================================================

let f: Fixture;
let customerId: string;
let vendorId: string;
const RFC = 'PSI010101AA1';

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

/** Runs a `diot` leaf against the real ledger and returns what it wrote and its exit code. */
async function run(argv: string[]) {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => out.push(String(c)) > 0) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => err.push(String(c)) > 0) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerDiotCommand(p, { palette: plain, shutdown: (c: number) => { exitCode = c; }, reportError: () => undefined });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

async function sale(date: string, price: string, rate: string | null): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId,
    customer_id: customerId,
    invoice_date: date,
    due_date: date,
    currency_code: 'MXN',
    terms: 'PUE',
    lines: [{
      revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: price,
      tax_rate: rate, tax_code: rate === null ? 'exento' : null,
    }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

async function paidPurchase(date: string, amount: string, iva: string): Promise<void> {
  const id = uuidv4();
  const total = (Number(amount) + Number(iva)).toFixed(4);
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1,$2,$3,$4,$3,$5,$6,$7,$7,0,'MXN',$8,$8,'draft',$9,'PUE')`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, vendorId, amount, iva, total, date, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price,
       line_amount, tax_amount, total_amount, tax_rate, tipo_factor)
     VALUES ($1,$2,1,$3,'Insumo',1,$4,$4,$5,$6,'16.00','tasa')`,
    [uuidv4(), id, f.cuentas['6100'], amount, iva, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: total, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: id, amountApplied: total }],
    },
    f.userId
  );
}

const MAY = ['--period', '2026-05'];
const diotOf = (month: number) => construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month });
const codes = (d: Awaited<ReturnType<typeof diotOf>>) => d.hallazgos.map((h) => `${h.severidad}:${h.codigo}`);
const answer = (key: string, value: string) =>
  resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, value, f.userId);

let mayByDefault: Awaited<ReturnType<typeof diotOf>>;
let exportByDefault: Awaited<ReturnType<typeof run>>;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1167 DIOT proportion boxes');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1167', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by,
       tipo_tercero, tipo_operacion)
     VALUES ($1, $2, 'V-1167', 'Proveedor Sintético SA', $3, 'rfc', 'MXN', $4, '04', '85')`,
    [vendorId, f.entityId, RFC, f.userId]
  );
  await sale('2026-05-05', '3000', '16');
  await sale('2026-05-06', '1500', null);
  await paidPurchase('2026-05-08', '1000.0000', '160.0000');
  await paidPurchase('2026-06-08', '500.0000', '80.0000');

  mayByDefault = await diotOf(5);
  exportByDefault = await run(['diot', 'export', ...MAY, '--layout', 'sat']);
  await answer('diot_creditable_iva_proportion', 'workpaper_proration');
}, 300_000);

afterAll(async () => {
  setLanguage('en');
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the default taxed_only no longer declares a prorated month as exclusively taxed', () => {
  it('blocks May by key, naming the paper\'s proportion, and the file is refused', () => {
    expect(codes(mayByDefault)).toContain('bloqueante:DIOT-WORKPAPER-PRORATION-UNDER-TAXED-ONLY');
    expect(esEntregable(mayByDefault)).toBe(false);
    expect(exportByDefault.exitCode).not.toBe(ExitCode.OK);
    expect(exportByDefault.out).not.toContain(`04|85|${RFC}`);
  });
});

describe('workpaper_proration: the file declares what the paper credits', () => {
  it('the DIOT reads the paper\'s proportion: same acts, same factor, 106.6560 of 160.0000', async () => {
    const d = await diotOf(5);
    const paper = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 5 });
    expect(esEntregable(d)).toBe(true);
    expect(d.proration).toEqual(paper.figures.proration);
    expect(d.proration).toMatchObject({ factor: '0.666600', paid: '160.0000', creditable: '106.6560' });
    expect(codes(d)).toContain('aviso:DIOT-IVA-AT-WORKPAPER-PROPORTION');
    expect(codes(d).filter((c) => c.startsWith('bloqueante:'))).toEqual([]);
  });

  it('diot export --layout sat writes 1000, field 22 empty, 107 in field 23 and 53 in field 36', async () => {
    const r = await run(['diot', 'export', ...MAY, '--layout', 'sat']);
    expect(r.exitCode, r.err).toBe(ExitCode.OK);
    const record = r.out.split('|');
    expect(record).toHaveLength(54);
    expect([record[2], record[11], record[21], record[22], record[35]]).toEqual([RFC, '1000', '', '107', '53']);
  });

  it('diot check ties the IVA paid to the two proportion boxes, in English and in Spanish', async () => {
    const tie = 'IVA paid in the month 160.00 at the IVA workpaper\'s proportion 0.666600 (3,000.00 taxed of 4,500.00 ' +
      'collected, 2026-05-01 to 2026-05-31) = 106.66 creditable, in field 23 (§3.3; field 27 for a foreign supplier), ' +
      '+ 53.34 not creditable, in field 36 (§3.4; field 44 for a foreign supplier).';
    const table = await run(['diot', 'check', ...MAY]);
    expect(table.out).toContain(tie);
    const json = await run(['diot', 'check', ...MAY, '--json']);
    expect(json.err).toContain(tie);
    setLanguage('es');
    const es = await run(['diot', 'check', ...MAY]);
    setLanguage('en');
    expect(es.out).toContain('IVA pagado en el mes 160.00 a la proporción 0.666600 del papel de trabajo del IVA');
  });

  it('June prorates nothing: 80 in field 22, the proportion boxes empty, no proportion notice', async () => {
    const d = await diotOf(6);
    expect(d.proration).toBeNull();
    expect(codes(d)).not.toContain('aviso:DIOT-IVA-AT-WORKPAPER-PROPORTION');
    const record = (await run(['diot', 'export', '--period', '2026-06', '--layout', 'sat'])).out.split('|');
    expect([record[11], record[21], record[22], record[35]]).toEqual(['500', '80', '', '']);
  });

  // MNE-001-1431: the three readers of one proportion. No account or line states a destination here, so they
  // say the same; with one stated, the DIOT still applies the proportion to every vendor's VAT.
  it('the close draft takes out of 1130 what the paper does not credit: 160 × (1 − 0.6666) = 53.3440', async () => {
    const plan = await planIvaProrationClose({ tenantId: f.tenantId, entityId: f.entityId }, '2026-05');
    expect(plan).toMatchObject({ notCreditable: '53.3440', total: '53.34', notAllocated: '0.0000' });
    expect(plan.accounts).toMatchObject([{ accountCode: '6100', mixed: '53.3440', amount: '53.34' }]);
  });

  it('under the annual proportion, a prior year with no act blocks the DIOT as it blocks the paper', async () => {
    await answer('iva_creditable_proration', 'annual');
    const d = await diotOf(5);
    expect(codes(d)).toContain('bloqueante:IVA-WP-PRORATION-NO-REFERENCE');
    expect(esEntregable(d)).toBe(false);
  });
});
