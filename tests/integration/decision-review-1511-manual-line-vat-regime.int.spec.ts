import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, sesionDe, type Servidor } from './helpers/servidor.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { construirDiot, esEntregable } from '../../src/services/sat/diot/index.js';
import { registerDiotCommand } from '../../src/cli/diot-command.js';
import { ExitCode, exitCodeFor } from '../../src/cli/kernel/index.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import billsRouter from '../../src/api/rest/routes/bills.js';

// ============================================================
// Decision review #1511, fourth item · A MANUAL BILL LINE WITH NO VAT IS NOT
// DECLARED IN THE DIOT AT THE 0 % RATE.
//
// LIVA art. 32 fr. VIII: the DIOT breaks the value of the acts down by rate,
// "incluyendo actividades por las que el contribuyente no está obligado al
// pago". SAT, «Instructivo para el armado del archivo de carga masiva, DIOT»,
// Enero 2025, §3.5, counted in order (sat-batch.ts): field 50 «Actos o
// actividades pagados por los que no se pagará el IVA (Exentos)», field 51
// «Demás actos o actividades pagados a la tasa del 0% de IVA», field 52 «Actos
// o actividades no objeto del IVA realizados en territorio nacional».
//
// Before: `computeBill` stored every line with no tax as 'tasa' at '0.00', so
// a purchase of 1,000.00 exempt or not subject, captured by hand, landed in
// the 0 % box. One national supplier, one bill a month, each paid in full in
// its month. Every identifier is synthetic.
// ============================================================

const VENDOR_RFC = 'PAP010101AA1';
let f: Fixture;
let vendorId: string;
let server: Servidor;

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

/** Runs a `diot` leaf in-process, as the binary would. */
async function diot(argv: string[]) {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => out.push(String(c)) > 0) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => err.push(String(c)) > 0) as typeof process.stderr.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine').exitOverride();
    registerDiotCommand(program, {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
    });
    try {
      await program.parseAsync(['node', 'mnemosine', 'diot', ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
    } catch (e) {
      err.push(`${(e as Error).message}\n`);
      exitCode = exitCodeFor(e);
    }
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

/** POST /v1/bills with one line of 1,000.00 and no tax, approved and paid in full in `month`. */
async function paidBill(month: number, line: Record<string, unknown>): Promise<{ status: number; billId?: string; body: unknown }> {
  const account = (await query<{ id: string }>(
    `SELECT id FROM accounts WHERE entity_id = $1 AND code = '6100'`, [f.entityId]
  )).rows[0].id;
  const day = fechaEnPeriodo(month, 10).toISOString().slice(0, 10);
  const res = await fetch(`${server.url}/v1/bills`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      entity_id: f.entityId, vendor_id: vendorId, bill_date: day, due_date: day, currency_code: 'MXN',
      vendor_invoice_number: `M-${month}-${uuidv4().slice(0, 4)}`,
      lines: [{ account_id: account, unit_price: '1000.00', ...line }],
    }),
  });
  const body = (await res.json()) as { data?: { id: string } };
  if (res.status !== 201) return { status: res.status, body };
  const billId = body.data!.id;
  await approveBill(billId, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    {
      entityId: f.entityId,
      counterpartyId: vendorId,
      paymentAmount: '1000.00',
      paymentDate: fechaEnPeriodo(month, 20),
      paymentMethod: 'spei',
      applications: [{ documentId: billId, amountApplied: '1000.00' }],
    },
    f.userId
  );
  return { status: 201, billId, body };
}

const lineOf = async (billId: string) =>
  (await query<{ tipo_factor: string; tax_rate: string | null; valor_actos: string | null }>(
    `SELECT bl.tipo_factor, bl.tax_rate::text, bl.valor_actos::text
       FROM bill_lines bl JOIN bills b ON b.id = bl.bill_id
      WHERE bl.bill_id = $1 AND b.entity_id = $2`,
    [billId, f.entityId]
  )).rows[0];

/** The SAT batch record of the month, split into its 54 fields. */
async function satRecord(month: number): Promise<string[]> {
  const r = await diot(['export', '--period', `2026-${String(month).padStart(2, '0')}`, '--layout', 'sat']);
  expect(r.exitCode, r.err).toBe(ExitCode.OK);
  const records = r.out.split('\r\n');
  expect(records).toHaveLength(1);
  return records[0].split('|');
}

beforeAll(async () => {
  f = await crearInquilino('Decision review 1511 manual line VAT regime');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  // Declared as taxed-only, so the month raises no proportion notice of its own.
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'diot_creditable_iva_proportion', 'taxed_only', f.userId, 'test');
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code,
       created_by, tipo_tercero, tipo_operacion)
     VALUES ($1, $2, 'V-1511', 'Papeleria Sintetica SA', $3, 'rfc', 'MXN', $4, '04', '85')`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId]
  );
  server = await levantar([['/v1/bills', billsRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await server?.cerrar();
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a manual line of 1,000.00 marked exento', () => {
  const MONTH = 3;
  let billId: string;

  it('is stored exento, with no rate and its amount as the value of the acts', async () => {
    const r = await paidBill(MONTH, { vat_regime: 'exento' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    billId = r.billId!;
    expect(await lineOf(billId)).toEqual({ tipo_factor: 'exento', tax_rate: null, valor_actos: '1000.0000' });
  });

  it('is declared among the exempt acts with 1,000.00, and 0.00 in the 0 % box', async () => {
    const built = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: MONTH });
    const row = built.renglones.find((x) => x.tercero.rfc === VENDOR_RFC);
    expect(row?.desglose.exento).toEqual({ base: '1000.0000', iva: '0.0000' });
    expect(row?.desglose.tasa0).toEqual({ base: '0.0000', iva: '0.0000' });
    expect(esEntregable(built)).toBe(true);
  });

  it('the SAT file writes 1000 in field 50 and leaves field 51 (0 %) empty', async () => {
    const record = await satRecord(MONTH);
    expect(record).toHaveLength(54);
    expect([record[49], record[50], record[51]]).toEqual(['1000', '', '']);
  });

  it('diot check passes', async () => {
    const r = await diot(['check', '--period', `2026-0${MONTH}`]);
    expect(r.exitCode, `${r.out}${r.err}`).toBe(ExitCode.OK);
    expect(r.out).toContain('no findings');
  });
});

describe('a manual line of 1,000.00 marked no_objeto', () => {
  const MONTH = 4;

  it('is declared in field 52, not subject in Mexico, and in no other box', async () => {
    const r = await paidBill(MONTH, { vat_regime: 'no_objeto' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await lineOf(r.billId!)).toEqual({ tipo_factor: 'no_objeto', tax_rate: null, valor_actos: '1000.0000' });
    const built = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: MONTH });
    const row = built.renglones.find((x) => x.tercero.rfc === VENDOR_RFC);
    expect(row?.desglose.notSubject.base).toBe('1000.0000');
    expect([row?.desglose.tasa0.base, row?.desglose.exento.base]).toEqual(['0.0000', '0.0000']);
    const record = await satRecord(MONTH);
    expect([record[49], record[50], record[51], record[52]]).toEqual(['', '', '1000', '']);
  });
});

describe('the same line with no regime stated', () => {
  const MONTH = 5;
  let billId: string;

  it('is stored unstated, with no rate', async () => {
    const r = await paidBill(MONTH, {});
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    billId = r.billId!;
    expect(await lineOf(billId)).toEqual({ tipo_factor: 'unstated', tax_rate: null, valor_actos: '1000.0000' });
  });

  it('is not declared at 0 %: the month blocks and names the line, by default', async () => {
    const built = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: MONTH });
    const row = built.renglones.find((x) => x.tercero.rfc === VENDOR_RFC);
    expect(row?.desglose.tasa0.base).toBe('0.0000');
    const found = built.hallazgos.filter((h) => h.codigo === 'DIOT-VAT-REGIME-UNSTATED');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severidad: 'bloqueante', documentId: billId, politica: 'diot_untaxed_line_without_regime' });
    expect(esEntregable(built)).toBe(false);
  });

  it('diot check names it under the rate breakdown and exits 4', async () => {
    const r = await diot(['check', '--period', `2026-0${MONTH}`, '--json']);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
    const rows = (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows.find((x) => x.codigo === 'DIOT-VAT-REGIME-UNSTATED')).toMatchObject({
      check: 'desglose-por-tasa', severity: 'blocking',
    });
  });

  it('under leave_out it is left out of every box with a warning, and the month can be filed', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'diot_untaxed_line_without_regime', 'leave_out', f.userId, 'test');
    const built = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: MONTH });
    const row = built.renglones.find((x) => x.tercero.rfc === VENDOR_RFC);
    expect(row?.desglose.tasa0.base).toBe('0.0000');
    expect(row?.desglose.exento.base).toBe('0.0000');
    expect(built.hallazgos.filter((h) => h.codigo === 'DIOT-VAT-REGIME-UNSTATED-LEFT-OUT').map((h) => h.severidad)).toEqual(['aviso']);
    expect(esEntregable(built)).toBe(true);
  });
});

describe('a stated regime the tax contradicts', () => {
  it('is refused with 422 and writes no bill', async () => {
    const before = (await query<{ n: string }>(`SELECT count(*)::text AS n FROM bills WHERE entity_id = $1`, [f.entityId])).rows[0].n;
    const exempt = await paidBill(6, { vat_regime: 'exento', tax_amount: '160.00' });
    expect(exempt.status).toBe(422);
    const sixteen = await paidBill(6, { vat_regime: '16' });
    expect(sixteen.status).toBe(422);
    const after = (await query<{ n: string }>(`SELECT count(*)::text AS n FROM bills WHERE entity_id = $1`, [f.entityId])).rows[0].n;
    expect(after).toBe(before);
  });
});
