import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { registerDiotCommand } from '../../src/cli/diot-command.js';
import { setLanguage } from '../../src/i18n/index.js';
import { ExitCode } from '../../src/cli/kernel/index.js';

// ============================================================
// MNE-001-918 (#1075), part 1 of 2 · THE DIOT FILE DECLARES THE IVA THE MONTH
// PAID AND MAY NOT CREDIT, IN THE BOX THE SAT INSTRUCTIONS NAME.
//
// SAT, «Instructivo para el armado del archivo de carga masiva, DIOT», Enero
// 2025 (the URL of SAT_SOURCE), re-read on 2026-12-09: §3.4 «IVA no
// acreditable», field 37, «Asociado a actividades que no cumple con requisitos
// / Actos o actividades totales pagados a la tasa del 16% de IVA».
//
// Measured before: the meal below wrote 2000 and 27 and nothing in §3.4.
//
// Hand figures: a restaurant meal of 2,000.00 + 320.00 under split_85 (the
// panel's default), dated 2026-08-10 and paid whole by card on 2026-09-05,
// credits 27.20 and not 292.80 (MNE-001-908). September's record: field 12 =
// 2000, 22 = 27, 37 = 320 − 27 = 293; `diot check` ties 320.00 = 27.20 + 292.80.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const RFC = 'LIM040404LM8';

// Fixture description stays in Spanish: it is invoice data matched by the Spanish-language rules.
const mealXml = () =>
  GOLDEN.replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`)
    .replace('FormaPago="03"', 'FormaPago="04"')
    .replace('Descripcion="Servicio mensual de limpieza de oficinas - agosto 2026"', 'Descripcion="Consumo de alimentos en restaurante"')
    // Keyed 90101501 (Restaurantes): a meal only its description names is asked, not split (decision review #1507).
    .replace('ClaveProdServ="76111501"', 'ClaveProdServ="90101501"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="2000.00" Total="2320.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="2000.00" Importe="2000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="320.00"')
    .replace('Base="3500.00"', 'Base="2000.00"')
    .replace('Importe="560.00"', 'Importe="320.00"');

let f: Fixture;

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

const SEPTEMBER = ['--period', '2026-09'];
const TIE = 'IVA paid in the month 320.00 = 27.20 creditable, which ties to the creditable IVA account, + 292.80 not creditable';

beforeAll(async () => {
  f = await crearInquilino('MNE-001-918 DIOT non-creditable box');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const vendor = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-rest', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [vendor, f.entityId, RFC, f.userId]
  );
  const up = await service.processXMLUpload(f.entityId, mealXml(), 'api', f.userId);
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [up.preRegistration.id, f.entityId, f.cuentas['6100']]
  );
  const row = await query<Record<string, unknown>>(
    `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [up.preRegistration.id, f.entityId]
  );
  const bill = (await service.processToAccounting(row.rows[0], f.userId)).bill as { id: string };
  await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendor, paymentAmount: '2320.00', paymentDate: '2026-09-05',
      paymentMethod: 'credit_card', applications: [{ documentId: bill.id, amountApplied: '2320.00' }] },
    f.userId
  );
}, 300_000);

afterAll(async () => {
  setLanguage('en');
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the meal paid in the month', () => {
  it('the DIOT totals carry 27.2000 creditable and 292.8000 not creditable', async () => {
    const d = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 9 });
    expect(d.totales.ivaAcreditablePagado).toBe('27.2000');
    expect(d.totales.nonCreditableVat).toBe('292.8000');
  });

  it('diot export --layout sat writes 2000 of acts, 27 creditable (field 22) and 293 not creditable (field 37)', async () => {
    const r = await run(['diot', 'export', ...SEPTEMBER, '--layout', 'sat']);
    expect(r.exitCode, r.err).toBe(ExitCode.OK);
    const record = r.out.split('|');
    expect(record).toHaveLength(54);
    expect([record[2], record[11], record[21], record[36]]).toEqual([RFC, '2000', '27', '293']);
    // Every other §3.4 box stays empty.
    expect(record.slice(27, 47).filter((x) => x !== '')).toEqual(['293']);
  });

  it('diot check ties 320.00: 27.20 creditable and 292.80 not, in the table and on --json\'s stderr', async () => {
    const table = await run(['diot', 'check', ...SEPTEMBER]);
    expect(table.out).toContain(TIE);
    expect(table.out).toContain('field 37 (§3.4; field 45 for a foreign supplier)');
    const json = await run(['diot', 'check', ...SEPTEMBER, '--json']);
    expect(json.err).toContain(TIE);
    setLanguage('es');
    const es = await run(['diot', 'check', ...SEPTEMBER]);
    setLanguage('en');
    expect(es.out).toContain('IVA pagado en el mes 320.00 = 27.20 acreditable');
    expect(es.out).toContain('292.80 no acreditable');
  });

  it('diot generate prints the non-creditable IVA under the creditable one', async () => {
    const r = await run(['diot', 'generate', ...SEPTEMBER]);
    expect(r.out).toMatch(/Creditable IVA paid in the month\s+27\.20\n/);
    expect(r.out).toMatch(/Non-creditable IVA paid\s+292\.80\n/);
  });

  it('the notice says where the file declares it', async () => {
    const d = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 9 });
    const notice = d.hallazgos.find((h) => h.codigo === 'DIOT-IVA-NOT-CREDITABLE')!;
    const r = await run(['diot', 'check', ...SEPTEMBER]);
    expect(r.out).toContain('field 37 of the 2025 layout');
    expect(notice.severidad).toBe('aviso');
  });
});

describe('a month with no IVA that is not creditable says nothing new', () => {
  it('August: the meal waits for its payment; no tie line, no total line', async () => {
    const check = await run(['diot', 'check', '--period', '2026-08']);
    expect(check.out).not.toContain('not creditable');
    const generate = await run(['diot', 'generate', '--period', '2026-08']);
    expect(generate.out).not.toContain('Non-creditable');
  });
});
