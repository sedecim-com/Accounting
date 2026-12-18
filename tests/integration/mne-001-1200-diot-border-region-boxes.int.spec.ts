import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { declareBorderRegion } from '../../src/services/jurisdiction/border-region.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { registerDiotCommand } from '../../src/cli/diot-command.js';
import { ExitCode } from '../../src/cli/kernel/index.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1200 (#1465), part 2 of option B of MNE-001-922 · THE DIOT DECLARES
// THE 8 % IN THE BOXES OF THE REGION THE ENTITY DECLARED.
//
// SAT, «Instructivo para el armado del archivo de carga masiva, DIOT», Enero
// 2025, read in its source on 2026-12-17 and quoted in src/ai/docs/payables.md:
// §3.2 field 8 «Valor total de actos o actividades pagadas / Actos o actividades
// pagados en la región fronteriza norte», field 10 the same for the «región
// fronteriza sur»; §3.3 field 18 «Exclusivamente de actividades gravadas /
// … región fronteriza norte», field 20 the same for the south.
//
// Measured on develop 7d124d47: the file was refused whole
// (error.DIOT_NO_ENTREGABLE.sat_batch.border_rate) whatever the entity declared.
//
// Hand figures: a vendor's CFDI of 10,000.00 + 800.00 (8 %), PUE, dated
// 2026-03-10 and paid whole on 2026-03-15. March's record: northern, field 8 =
// 10000 and field 18 = 800; southern, field 10 = 10000 and field 20 = 800; the
// 16 % boxes (12, 22) stay empty. `diot check` ties the 800.00.
// ============================================================

const svc = new PreRegistrationService();
const OWN = 'XAXX010101000';
const VENDOR = 'LIM040404LM8';
const MARCH = ['--period', '2026-03'];
let f: Fixture;

/** A received CFDI at 8 %: 10,000.00 + 800.00. */
function xml(uuid: string, date: string): string {
  const tax = '<cfdi:Traslados><cfdi:Traslado Base="10000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="800.00"/></cfdi:Traslados>';
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="F" Folio="${uuid.slice(0, 8)}" Fecha="${date}T10:00:00" FormaPago="03" MetodoPago="PUE" TipoDeComprobante="I" ` +
    'Moneda="MXN" SubTotal="10000.00" Total="10800.00" LugarExpedicion="22000">' +
    `<cfdi:Emisor Rfc="${VENDOR}" Nombre="Synthetic issuer SA" RegimenFiscal="601"/>` +
    `<cfdi:Receptor Rfc="${OWN}" Nombre="Synthetic receiver SA" UsoCFDI="G03" DomicilioFiscalReceptor="22000" RegimenFiscalReceptor="601"/>` +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="76111501" ClaveUnidad="E48" Unidad="Servicio" Descripcion="Servicio sintetico" ' +
    `Cantidad="1" ValorUnitario="10000.00" Importe="10000.00" ObjetoImp="02"><cfdi:Impuestos>${tax}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos TotalImpuestosTrasladados="800.00">${tax}</cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

/** Runs a `diot` leaf against the real ledger: what it wrote, its exit code and the error it reported. */
async function run(argv: string[]) {
  let exitCode: number | undefined;
  let error: AppError | undefined;
  const out: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => out.push(String(c)) > 0) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerDiotCommand(p, {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { error = e as AppError; },
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { exitCode, out: out.join(''), error };
}

const declare = (region: string, from: string) =>
  declareBorderRegion(
    f.entityId, f.tenantId, { region, from, evidence: region === 'none' ? undefined : 'Aviso sintetico SYN-1200' },
    { userId: f.userId, tenantId: f.tenantId, reason: 'MNE-001-1200 test' }
  );

/** The rendered list of the SAT layout's refusals, in English. */
const refusalText = (e: AppError | undefined): string => e?.message ?? '';

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1200 DIOT border boxes');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1200', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [vendor, f.entityId, VENDOR, f.userId]
  );
  const up = await svc.processXMLUpload(f.entityId, xml(uuidv4().toUpperCase(), '2026-03-10'), 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(`UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`, [id, f.entityId, f.cuentas['6100']]);
  const row = (await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];
  const bill = (await svc.processToAccounting(row, f.userId)).bill as { id: string };
  await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendor, paymentAmount: '10800.00', paymentDate: '2026-03-15',
      paymentMethod: 'spei', applications: [{ documentId: bill.id, amountApplied: '10800.00' }] },
    f.userId
  );
}, 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('an entity with no border region declared', () => {
  it('the DIOT carries the 8 % and blocks, naming the region the entity has not declared', async () => {
    const d = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 3 });
    expect(d.totales.desglose.tasa8).toEqual({ base: '10000.0000', iva: '800.0000' });
    const finding = d.hallazgos.find((h) => h.codigo === 'DIOT-BORDER-REGION-NOT-DECLARED');
    expect(finding?.severidad).toBe('bloqueante');
    expect(finding?.mensaje).toMatchObject({ params: { declared: 'undeclared' } });
  });

  it('diot export --layout sat refuses the file by key, naming the missing region', async () => {
    const r = await run(['diot', 'export', ...MARCH, '--layout', 'sat']);
    expect(r.exitCode).not.toBe(ExitCode.OK);
    expect(r.error?.code).toBe('DIOT_NO_ENTREGABLE');
    expect(refusalText(r.error)).toContain('has not declared its border region');
    expect(refusalText(r.error)).toContain('--border-region');
  });
});

describe('the northern region, declared from 2026-01-01', () => {
  beforeAll(async () => { await declare('northern', '2026-01-01'); });

  it('the record writes 10000 in field 8 (§3.2) and 800 in field 18 (§3.3), and nothing at 16 %', async () => {
    const r = await run(['diot', 'export', ...MARCH, '--layout', 'sat']);
    expect(r.exitCode, refusalText(r.error)).toBe(ExitCode.OK);
    const record = r.out.split('|');
    expect(record).toHaveLength(54);
    expect([record[2], record[7], record[17]]).toEqual([VENDOR, '10000', '800']);
    expect([record[9], record[11], record[19], record[21]]).toEqual(['', '', '', '']);
  });

  it('diot check ties the 800.00 at 8 % to the northern boxes', async () => {
    const r = await run(['diot', 'check', ...MARCH]);
    expect(r.out).toContain('IVA paid at 8 % 800.00 on acts of 10,000.00: northern border region, field 8 (§3.2) and field 18 (§3.3)');
    expect(r.exitCode).toBe(ExitCode.OK);
  });
});

describe('the southern region', () => {
  beforeAll(async () => { await declare('southern', '2026-02-01'); });

  it('the record writes 10000 in field 10 and 800 in field 20', async () => {
    const r = await run(['diot', 'export', ...MARCH, '--layout', 'sat']);
    expect(r.exitCode, refusalText(r.error)).toBe(ExitCode.OK);
    const record = r.out.split('|');
    expect([record[7], record[9], record[17], record[19]]).toEqual(['', '10000', '', '800']);
  });
});

describe('a declaration that does not reach the month', () => {
  it('a region declared from 2026-04-01 refuses March, naming the date', async () => {
    await declare('northern', '2026-04-01');
    const r = await run(['diot', 'export', ...MARCH, '--layout', 'sat']);
    expect(r.error?.code).toBe('DIOT_NO_ENTREGABLE');
    expect(refusalText(r.error)).toContain('only from 2026-04-01');
  });

  it('"none" refuses it too: a third party at 8 % has no box in an entity outside the regions', async () => {
    await declare('none', '2026-01-01');
    const d = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 3 });
    expect(d.hallazgos.find((h) => h.codigo === 'DIOT-BORDER-REGION-NOT-DECLARED')?.mensaje).toMatchObject({ params: { declared: 'none' } });
    const r = await run(['diot', 'export', ...MARCH, '--layout', 'sat']);
    expect(refusalText(r.error)).toContain('declared that it is in no border region');
  });
});
