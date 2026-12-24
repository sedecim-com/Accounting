import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, sesionDe, type Servidor } from './helpers/servidor.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { registerVendorCommand } from '../../src/cli/vendor-command.js';
import { registerDiotCommand } from '../../src/cli/diot-command.js';
import { ExitCode, exitCodeFor } from '../../src/cli/kernel/index.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import vendorsRouter from '../../src/api/rest/routes/vendors.js';

// ============================================================
// Decision review #1516, second item · A FOREIGN SUPPLIER IS DECLARED
// WITHOUT SQL.
//
// SAT, «Instructivo para el armado del archivo de carga masiva, DIOT», Enero
// 2025, §3.1: third-party type 04 national, 05 foreign, 15 global; a foreign
// supplier takes operation 02, 03 or 07 and needs its tax identification
// number and its country (§5 catalogue), and country ZZZ (Otro) needs the
// place of its jurisdiction written out (field 7). LIVA art. 32 fr. VIII.
//
// Before: no code wrote `vendors.tipo_tercero` and its siblings, so a vendor
// without RFC blocked the month with DIOT-SIN-RFC (the default policy) and
// `vendor edit` refused the flags as unknown options.
//
// One bill by hand: 1,000.00 + 160.00 of IVA = 1,160.00, paid in full in
// October. The issue's acceptance names operation 85; §3.1 does not list 85
// for a foreign supplier (the build already refuses that pair), so the
// supplier is declared with 07, import of goods or services, and 05/85 is
// measured as refused by the writer. Every identifier is synthetic.
// ============================================================

const MONTH = 10;
const PERIOD = ['--period', `2026-${MONTH}`];
const NAME = 'Northwind Synthetic Services LLC';
const FOREIGN_ID = '12-3456789';

let f: Fixture;
let vendorId: string;

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

const account = async (code: string): Promise<string> =>
  (await query<{ id: string }>(`SELECT id FROM accounts WHERE entity_id = $1 AND code = $2`, [f.entityId, code])).rows[0].id;

/** Runs a `vendor` or `diot` leaf in-process, as the binary would. */
async function cli(family: 'vendor' | 'diot', argv: string[]) {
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
    const deps = {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
    };
    if (family === 'vendor') registerVendorCommand(program, deps);
    else registerDiotCommand(program, deps);
    try {
      await program.parseAsync(['node', 'mnemosine', family, ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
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

const auditRows = async (id: string) =>
  (await query<{ action: string; old_values: Record<string, unknown>; new_values: Record<string, unknown>; reason: string | null }>(
    `SELECT action, old_values, new_values, reason FROM audit_log
      WHERE entity_type = 'vendor' AND entity_id = $1 ORDER BY "timestamp"`,
    [id]
  )).rows;

const identity = async (id: string) =>
  (await query<Record<string, string | null>>(
    `SELECT tipo_tercero, tipo_operacion, id_fiscal_extranjero, pais_residencia, nacionalidad, foreign_tax_jurisdiction
       FROM vendors WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId]
  )).rows[0];

/** The SAT batch record of the month, split into its 54 fields. */
async function satRecord(): Promise<string[]> {
  const r = await cli('diot', ['export', ...PERIOD, '--layout', 'sat']);
  expect(r.exitCode, r.err).toBe(ExitCode.OK);
  const records = r.out.split('\r\n');
  expect(records).toHaveLength(1);
  return records[0].split('|');
}

beforeAll(async () => {
  f = await crearInquilino('Decision review 1516 foreign vendor');
  await seedPolicies({ tenantId: f.tenantId });

  // The supplier as a foreign vendor is captured today: a name and nothing else.
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'V-1516', $3, 'MXN', $4)`,
    [vendorId, f.entityId, NAME, f.userId]
  );
  const billId = uuidv4();
  const day = fechaEnPeriodo(MONTH, 10);
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text), $1,$2,'BILL-1516',$3,'INV-1516','1000.00','160.00','1160.00','1160.00',0,'MXN',$4,$4,'draft',$5,'PPD')`,
    [billId, f.entityId, vendorId, day, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price,
       line_amount, tax_amount, total_amount, tax_rate, tipo_factor)
     VALUES ($1,$2,1,$3,'Software support',1,'1000.00','1000.00','160.00','1160.00','16.00','tasa')`,
    [uuidv4(), billId, await account('6100')]
  );
  await approveBill(billId, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    {
      entityId: f.entityId,
      counterpartyId: vendorId,
      paymentAmount: '1160.00',
      paymentDate: fechaEnPeriodo(MONTH, 20),
      paymentMethod: 'credit_card',
      applications: [{ documentId: billId, amountApplied: '1160.00' }],
    },
    f.userId
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a foreign supplier without RFC, declared from the terminal', () => {
  it('before: the month blocks with DIOT-SIN-RFC for that vendor', async () => {
    const built = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: MONTH });
    expect(built.hallazgos.filter((h) => h.codigo === 'DIOT-SIN-RFC' && h.vendorId === vendorId)).toHaveLength(1);
  });

  it('vendor edit refuses the pair 05/85, which §3.1 does not list for a foreign supplier, and writes nothing', async () => {
    const r = await cli('vendor', [
      'edit', vendorId, '--diot-party-type', '05', '--diot-operation-type', '85',
      '--foreign-tax-id', FOREIGN_ID, '--country', 'USA',
    ]);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
    expect(r.err).toContain('02, 03, 07');
    expect((await identity(vendorId)).tipo_tercero).toBeNull();
    expect(await auditRows(vendorId)).toHaveLength(0);
  });

  it('vendor edit writes the DIOT identity and an audit row with the old and the new values', async () => {
    const r = await cli('vendor', [
      'edit', vendorId, '--diot-party-type', '05', '--diot-operation-type', '07',
      '--foreign-tax-id', FOREIGN_ID, '--country', 'usa', '--reason', 'W-8BEN-E received',
    ]);
    expect(r.exitCode, r.err).toBe(ExitCode.OK);
    expect(await identity(vendorId)).toEqual({
      tipo_tercero: '05', tipo_operacion: '07', id_fiscal_extranjero: FOREIGN_ID,
      pais_residencia: 'USA', nacionalidad: null, foreign_tax_jurisdiction: null,
    });
    const rows = await auditRows(vendorId);
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe('update');
    expect(rows[0].reason).toBe('W-8BEN-E received');
    expect(rows[0].old_values).toEqual({ tipo_tercero: null, tipo_operacion: null, id_fiscal_extranjero: null, pais_residencia: null });
    expect(rows[0].new_values).toEqual({ tipo_tercero: '05', tipo_operacion: '07', id_fiscal_extranjero: FOREIGN_ID, pais_residencia: 'USA' });
  });

  it('diot generate declares one type 05 record with the foreign tax id and country, and no DIOT-SIN-RFC', async () => {
    const r = await cli('diot', ['generate', ...PERIOD, '--json']);
    expect(r.exitCode, r.err).toBe(ExitCode.OK);
    expect(r.err).not.toContain('DIOT-SIN-RFC');
    const receipt = (JSON.parse(r.out) as { rows: Array<{ terceros_detalle: Array<Record<string, string>> }> }).rows[0];
    expect(receipt.terceros_detalle).toHaveLength(1);
    expect(receipt.terceros_detalle[0]).toMatchObject({
      rfc: '', tipo_tercero: '05', tipo_operacion: '07', id_fiscal_extranjero: FOREIGN_ID, pais_residencia: 'USA',
      base_16: '1000.0000', iva_16: '160.0000',
    });
  });

  it('the SAT batch file writes the seven §3.1 fields of that record, the jurisdiction empty', async () => {
    const record = await satRecord();
    expect(record).toHaveLength(54);
    expect(record.slice(0, 7)).toEqual(['05', '07', '', FOREIGN_ID, NAME, 'USA', '']);
    // Import of services at 16 %: §3.2 field 16 and §3.3 field 26.
    expect([record[15], record[25]]).toEqual(['1000', '160']);
  });
});

describe('country ZZZ (Otro) carries the place of its jurisdiction', () => {
  it('is refused without it, and a jurisdiction for a listed country is refused too', async () => {
    const without = await cli('vendor', ['edit', vendorId, '--country', 'ZZZ']);
    expect(without.exitCode).toBe(ExitCode.VALIDATION);
    const listed = await cli('vendor', ['edit', vendorId, '--other-jurisdiction', 'Synthetic Isle']);
    expect(listed.exitCode).toBe(ExitCode.VALIDATION);
    const unknown = await cli('vendor', ['edit', vendorId, '--country', 'XYZ']);
    expect(unknown.exitCode).toBe(ExitCode.VALIDATION);
    expect((await identity(vendorId)).pais_residencia).toBe('USA');
  });

  it('with it, field 7 of the record names it', async () => {
    const r = await cli('vendor', ['edit', vendorId, '--country', 'ZZZ', '--other-jurisdiction', 'Synthetic Isle']);
    expect(r.exitCode, r.err).toBe(ExitCode.OK);
    const record = await satRecord();
    expect(record.slice(5, 7)).toEqual(['ZZZ', 'Synthetic Isle']);
  });

  it('none takes the vendor back to "not declared", and the inference from the RFC applies again', async () => {
    const r = await cli('vendor', [
      'edit', vendorId, '--diot-party-type', 'none', '--diot-operation-type', 'none',
      '--foreign-tax-id', '', '--country', '', '--other-jurisdiction', '',
    ]);
    expect(r.exitCode, r.err).toBe(ExitCode.OK);
    expect(await identity(vendorId)).toEqual({
      tipo_tercero: null, tipo_operacion: null, id_fiscal_extranjero: null,
      pais_residencia: null, nacionalidad: null, foreign_tax_jurisdiction: null,
    });
    const built = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: MONTH });
    expect(built.hallazgos.some((h) => h.codigo === 'DIOT-SIN-RFC' && h.vendorId === vendorId)).toBe(true);
  });
});

describe('the REST equivalent', () => {
  let server: Servidor;
  beforeAll(async () => { server = await levantar([['/v1/vendors', vendorsRouter]], sesionDe(f)); });
  afterAll(async () => { await server.cerrar(); });

  const call = async (method: 'POST' | 'PATCH', path: string, body: unknown) => {
    const res = await fetch(`${server.url}/v1/vendors${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { message?: string } } };
  };

  it('POST creates a foreign vendor with its identity, in the create audit row', async () => {
    const r = await call('POST', '', {
      entity_id: f.entityId, company_name: 'Contoso Synthetic GmbH',
      tipo_tercero: '05', tipo_operacion: '02', id_fiscal_extranjero: 'DE123456789',
      pais_residencia: 'DEU', nacionalidad: 'Alemana',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.data!.id as string;
    expect(await identity(id)).toMatchObject({ tipo_tercero: '05', tipo_operacion: '02', pais_residencia: 'DEU', nacionalidad: 'Alemana' });
    const rows = await auditRows(id);
    expect(rows.map((x) => x.action)).toEqual(['create']);
    expect(rows[0].new_values).toMatchObject({ tipo_tercero: '05', id_fiscal_extranjero: 'DE123456789', pais_residencia: 'DEU' });
  });

  it('PATCH validates the pair and clears with null', async () => {
    const bad = await call('PATCH', `/${vendorId}`, { tipo_tercero: '15', tipo_operacion: '85' });
    expect(bad.status).toBe(422);
    const ok = await call('PATCH', `/${vendorId}`, { tipo_tercero: '04', tipo_operacion: '08' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const cleared = await call('PATCH', `/${vendorId}`, { tipo_tercero: null, tipo_operacion: null });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(await identity(vendorId)).toMatchObject({ tipo_tercero: null, tipo_operacion: null });
  });
});
