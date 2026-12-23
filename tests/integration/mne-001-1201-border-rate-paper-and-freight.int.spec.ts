import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { declareBorderRegion } from '../../src/services/jurisdiction/border-region.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { generateFilingWorkpaper, type FormSection } from '../../src/services/fiscal/filing-workpaper.js';
import { registerFilingWorkpaperCommand } from '../../src/cli/filing-workpaper-command.js';
import { ExitCode } from '../../src/cli/kernel/index.js';

// ============================================================
// MNE-001-1201 (#1465), part 3 of option B of MNE-001-922 · THE IVA PAPER SHOWS
// THE 8 % LINES UNDER THE REGION THE ENTITY DECLARED, AND THE WARNING ON FREIGHT
// AT 8 % NAMES THE RULES THAT WOULD SET ITS WITHHOLDING.
//
// RLIVA art. 3 fr. II says 4 % of the consideration; RMF 2026 rule 11.9.3 fr. IV
// sends a CFDI at 8 % to the rate left after the 50 % credit, with no figure for
// freight (read in their sources on 2026-12-22, quoted in mexico-cfdi.md).
//
// Hand figures. Freight of 10,000.00 + 800.00 (8 %): 4 % = 400.00, half = 200.00;
// the rate comes from migration 175's row. A service of 10,000.00 + 800.00, PUE,
// dated 2026-03-10 and paid whole on 2026-03-15: March's paper has 10,000.00
// of base and 800.00 of creditable IVA at 8 %.
// ============================================================

const svc = new PreRegistrationService();
const OWN = 'XAXX010101000';
const VENDOR = 'LIM040404LM8';
/** Only a legal entity (12 characters) withholds on freight; the fixture's own RFC is the generic one. */
const LEGAL_ENTITY = 'EMP010101AB1';
let f: Fixture;

/** A received CFDI at 8 %: 10,000.00 + 800.00, less what it declares withheld. */
function xml(o: { code: string; withheld?: number; receiver?: string }): string {
  const uuid = uuidv4().toUpperCase();
  const transfer = '<cfdi:Traslado Base="10000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="800.00"/>';
  const amount = (o.withheld ?? 0).toFixed(2);
  const line = o.withheld ? `<cfdi:Retenciones><cfdi:Retencion Base="10000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.040000" Importe="${amount}"/></cfdi:Retenciones>` : '';
  const total = o.withheld ? `<cfdi:Retenciones><cfdi:Retencion Impuesto="002" Importe="${amount}"/></cfdi:Retenciones>` : '';
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="F" Folio="${uuid.slice(0, 8)}" Fecha="2026-03-10T10:00:00" FormaPago="03" MetodoPago="PUE" TipoDeComprobante="I" ` +
    `Moneda="MXN" SubTotal="10000.00" Total="${(10800 - (o.withheld ?? 0)).toFixed(2)}" LugarExpedicion="22000">` +
    `<cfdi:Emisor Rfc="${VENDOR}" Nombre="Synthetic issuer SA" RegimenFiscal="601"/>` +
    `<cfdi:Receptor Rfc="${o.receiver ?? OWN}" Nombre="Synthetic receiver SA" UsoCFDI="G03" DomicilioFiscalReceptor="22000" RegimenFiscalReceptor="601"/>` +
    `<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="${o.code}" ClaveUnidad="E48" Unidad="Servicio" Descripcion="Servicio sintetico" ` +
    'Cantidad="1" ValorUnitario="10000.00" Importe="10000.00" ObjetoImp="02">' +
    `<cfdi:Impuestos><cfdi:Traslados>${transfer}</cfdi:Traslados>${line}</cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>` +
    `<cfdi:Impuestos${o.withheld ? ` TotalImpuestosRetenidos="${amount}"` : ''} TotalImpuestosTrasladados="800.00">${total}<cfdi:Traslados>${transfer}</cfdi:Traslados></cfdi:Impuestos>` +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="2026-03-10T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/></cfdi:Complemento>' +
    '</cfdi:Comprobante>';
}

const declare = (region: string, from: string) =>
  declareBorderRegion(
    f.entityId, f.tenantId, { region, from, evidence: region === 'none' ? undefined : 'Aviso sintetico SYN-1201' },
    { userId: f.userId, tenantId: f.tenantId, reason: 'MNE-001-1201 test' }
  );

const paper = async (month: number): Promise<FormSection> =>
  (await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month, forms: ['iva'] })).sections[0];
const at8 = (s: FormSection) => s.lines.filter((l) => l.key.includes('.tasa8.')).map((l) => [l.key, l.cents, l.region ?? null]);
const CODE = 'IVA-WP-BORDER-REGION-NOT-DECLARED';

/** The rows the command prints, by line. */
async function table(): Promise<{ exitCode?: number; rows: Record<string, string>[]; notes: string }> {
  let exitCode: number | undefined;
  const [out, err]: string[][] = [[], []];
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => out.push(String(c)) > 0) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => err.push(String(c)) > 0) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const same = (s: string) => s;
    registerFilingWorkpaperCommand(p, {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same },
      shutdown: (c: number) => { exitCode = c; }, reportError: (e: unknown) => { throw e; },
    });
    await p.parseAsync(['node', 'mnemosine', 'filing', 'workpaper', 'generate', '--period', '2026-03', '--form', 'iva',
      '--format', 'csv', '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const [head, ...body] = out.join('').trim().split(/\r?\n/).map((l) => l.split(','));
  return { exitCode, rows: body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))), notes: err.join('') };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1201 border paper and freight');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1201', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [vendor, f.entityId, VENDOR, f.userId]
  );
  const up = await svc.processXMLUpload(f.entityId, xml({ code: '76111501' }), 'api', f.userId);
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

describe('land freight at 8 %, with the rate the migrated database holds', () => {
  const classify = (withheld?: number) =>
    classifyXml(xml({ code: '78101802', withheld, receiver: LEGAL_ENTITY }), {
      entityId: f.entityId, entityRfc: LEGAL_ENTITY, satStatus: 'vigente', vendorExists: true, periodOpen: true,
    });
  const held = (c: Awaited<ReturnType<typeof classify>>) =>
    c.lines.filter((l) => l.role === 'iva_retenido_por_pagar').map((l) => l.credit);

  it.each([400, 200])('the %s the carrier declares stands, and the warning gives both readings with the law\'s source', async (declared) => {
    const c = await classify(declared);
    expect(held(c)).toEqual([declared]);
    expect(c.decisions.map((d) => d.id)).not.toContain('withholding_mismatch');
    const notice = c.warnings.join('\n');
    expect(notice).toContain('4 % of the consideration, 400.00 on 10000.00');
    expect(notice).toContain('halved it would be 200.00');
    expect(notice).toContain('vat.withholding.freight_rate = 0.0400');
    expect(notice).toContain('Reg_LIVA_250914.pdf');
  });
});

describe('the IVA paper of March, with 10,000.00 + 800.00 paid at 8 %', () => {
  it('with no region declared the lines carry none, and a warning names the command; the figures do not move', async () => {
    const s = await paper(3);
    expect(at8(s)).toEqual([
      ['charged.tasa8.base', '0.00', null], ['charged.tasa8.iva', '0.00', null], ['charged.tasa8.check', '0.00', null],
      ['creditable.tasa8.base', '10000.00', null], ['creditable.tasa8.iva', '800.00', null], ['creditable.tasa8.check', '800.00', null],
    ]);
    const finding = s.findings.find((h) => h.codigo === CODE);
    expect(finding?.severidad).toBe('aviso');
    expect(finding?.mensaje).toMatchObject({ params: { creditableBase: '10000.00', creditableIva: '800.00', declared: 'undeclared' } });
    expect(s.resultCents).toBe('-800.00');
  });

  it.each(['northern', 'southern'])('declared %s from 2026-01-01, the lines with an amount are under it', async (region) => {
    await declare(region, '2026-01-01');
    const s = await paper(3);
    expect(at8(s)).toEqual([
      ['charged.tasa8.base', '0.00', null], ['charged.tasa8.iva', '0.00', null], ['charged.tasa8.check', '0.00', null],
      ['creditable.tasa8.base', '10000.00', region], ['creditable.tasa8.iva', '800.00', region], ['creditable.tasa8.check', '800.00', region],
    ]);
    expect(s.lines.filter((l) => l.region && !l.key.includes('.tasa8.'))).toEqual([]);
    expect(s.findings.map((h) => h.codigo)).not.toContain(CODE);
    expect(s.inputs.border_region).toMatchObject({ region, declaredFrom: '2026-01-01' });
    expect(s.resultCents).toBe('-800.00');
    const shown = await table();
    expect(shown.exitCode).toBe(ExitCode.OK);
    expect(shown.rows.find((r) => r.line === 'iva.creditable.tasa8.iva')).toMatchObject({ cents: '800.00', region, capture: '' });
    // MNE-001-631 · the base is what the SAT's tool captures, and the check of its IVA line is under the region too.
    expect(shown.rows.find((r) => r.line === 'iva.creditable.tasa8.base')).toMatchObject({ region, capture: 'value' });
    expect(shown.rows.find((r) => r.line === 'iva.creditable.tasa8.check')).toMatchObject({ cents: '800.00', region });
    expect(shown.rows.find((r) => r.line === 'iva.creditable.tasa16.iva')?.region).toBe('');
  });

  it('a region that applies only from April is not March\'s', async () => {
    await declare('northern', '2026-04-01');
    const s = await paper(3);
    expect(at8(s).map((l) => l[2])).toEqual([null, null, null, null, null, null]);
    expect(s.findings.find((h) => h.codigo === CODE)?.mensaje).toMatchObject({ params: { declared: 'northern', from: '2026-04-01' } });
  });

  it('a month with nothing at 8 % says nothing of the region', async () => {
    await declare('none', '2026-01-01');
    const s = await paper(4);
    expect(s.findings.map((h) => h.codigo)).not.toContain(CODE);
    expect(s.lines.some((l) => l.region)).toBe(false);
  });
});
