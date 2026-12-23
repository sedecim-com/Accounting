import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { checkReceivedIepsRoles } from '../../src/ai/doctor-service.js';
import { registerAccountCommand } from '../../src/cli/account-command.js';
import { Command } from 'commander';

// ============================================================
// MNE-001-496 · #694, part 3 — A RECEIVED IEPS WAITS IN ITS OWN ACCOUNT.
//
// Under `tratamiento_ieps = acreditable`, PUE or PPD, the IEPS of a received
// CFDI is debited to the pending role (1166), and each payment moves it to
// 1165 (part 2). The seed gives 1166 to that answer only, and only when it is
// a debit-balance asset; an entity without the role waits and is told. The
// CFDI is the issue's: SubTotal 1,000.00, IEPS 80.00, VAT 172.80, Total
// 1,252.80. All data is synthetic.
// ============================================================

const VENDOR_RFC = 'IEP040404DD4';
const PENDING_ROLE = 'ieps_pendiente_acreditar';
const svc = new PreRegistrationService();
const plain = { green: (s: string) => s, yellow: (s: string) => s, bold: (s: string) => s, dim: (s: string) => s };

function cfdi(method: 'PPD' | 'PUE', month: number): string {
  const transfers =
    '<cfdi:Traslado Base="1000.00" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="80.00"/>' +
    '<cfdi:Traslado Base="1080.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="172.80"/>';
  const date = `2026-${String(month).padStart(2, '0')}-10T10:00:00`;
  const uuid = uuidv4().toUpperCase();
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="I" Folio="${uuid.slice(0, 6)}" Fecha="${date}" FormaPago="${method === 'PUE' ? '03' : '99'}" MetodoPago="${method}" TipoDeComprobante="I" Moneda="MXN" SubTotal="1000.00" Total="1252.80" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="${VENDOR_RFC}" Nombre="Jugos Sinteticos SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos><cfdi:Concepto ClaveProdServ="50202300" ClaveUnidad="H87" Descripcion="Soft drinks" Cantidad="1" ValorUnitario="1000.00" Importe="1000.00" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados>${transfers}</cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="252.80"><cfdi:Traslados>${transfers}</cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001000000500000001" SelloSAT="s"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
}

/** An entity seeded with the key unanswered, as every entity before this part was. */
async function entity(name: string): Promise<Fixture & { vendorId: string }> {
  const f = await crearInquilino(name);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  const vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code,
       created_by, tipo_tercero, tipo_operacion, default_expense_account_id)
     VALUES ($1, $2, 'V-496', 'Jugos Sinteticos SA', $3, 'rfc', 'MXN', $4, '04', '85',
       (SELECT id FROM accounts WHERE entity_id = $2 AND code = '6100'))`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId]
  );
  return { ...f, vendorId };
}
const creditable = (f: Fixture) =>
  resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'tratamiento_ieps', 'acreditable', f.userId, 'test');

/** `account role seed --entity <e>`, as typed; what it printed. */
async function roleSeed(f: Fixture): Promise<string> {
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    const program = new Command().exitOverride();
    registerAccountCommand(program, { palette: plain as never, shutdown: () => undefined, reportError: (e) => { throw e; } });
    await program.parseAsync(['node', 'mnemosine', 'account', 'role', 'seed', '--entity', f.entityId]);
  } finally {
    process.stdout.write = write;
  }
  return out.join('');
}

/** `bill inbox run`: the upload, then the processToAccounting the command calls. */
async function inbox(f: Fixture, xml: string): Promise<{ billId?: string; said: string }> {
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  try {
    const r = await svc.processToAccounting(up.preRegistration, f.userId);
    return { billId: (r.bill as { id: string } | undefined)?.id, said: JSON.stringify(r) };
  } catch (err) {
    return { said: `${(err as { code?: string }).code}: ${(err as Error).message}` };
  }
}

/** Net debit by account of the entries sourced from `sourceId`. */
async function entryOf(f: Fixture, sourceId: string): Promise<Record<string, string>> {
  const { rows } = await query<{ code: string; net: string }>(
    `SELECT a.code, SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))::numeric(19,4)::text AS net
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_id = $2
      GROUP BY a.code ORDER BY a.code COLLATE "C"`,
    [f.entityId, sourceId]
  );
  return Object.fromEntries(rows.map((x) => [x.code, x.net]));
}
const postedEntries = async (f: Fixture) =>
  (await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId])).rows[0].n;
const account1166 = async (f: Fixture) =>
  (await query<{ name: string; account_type: string; normal_balance: string; codigo_agrupador_sat: string | null }>(
    `SELECT name, account_type, normal_balance, codigo_agrupador_sat FROM accounts WHERE entity_id = $1 AND code = '1166'`, [f.entityId]
  )).rows;
const pendingRole = async (f: Fixture) =>
  (await query<{ code: string }>(
    `SELECT a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id WHERE ar.entity_id = $1 AND ar.role = $2`,
    [f.entityId, PENDING_ROLE]
  )).rows.map((x) => x.code);
const doctor = (f: Fixture) => withTenant(f.tenantId, () => checkReceivedIepsRoles({ tenantId: f.tenantId }));

let before: Fixture & { vendorId: string };
let cost: Fixture & { vendorId: string };
let taken: Fixture & { vendorId: string };

beforeAll(async () => {
  before = await entity('MNE-001-496 seeded before');
  cost = await entity('MNE-001-496 cost');
  taken = await entity('MNE-001-496 1166 taken');
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an entity seeded before the role, once it answers acreditable', () => {
  it('T1 · the CFDI waits as needs_input naming the role, nothing posts, and doctor warns', async () => {
    await withTenant(before.tenantId, async () => {
      expect((await doctor(before)).level).toBe('ok');
      await creditable(before);
      expect(await pendingRole(before)).toEqual([]);
      const entries = await postedEntries(before);
      for (const method of ['PPD', 'PUE'] as const) {
        const r = await inbox(before, cfdi(method, 2));
        expect(r.billId, r.said).toBeUndefined();
        expect(r.said).toMatch(new RegExp(`^CFDI_REQUIERE_DECISION: .*${PENDING_ROLE}`));
      }
      expect((await query<{ status: string }>(
        `SELECT DISTINCT status FROM cfdi_classifications WHERE entity_id = $1`, [before.entityId]
      )).rows).toEqual([{ status: 'pending' }]);
      expect(await postedEntries(before)).toBe(entries);
      const check = await doctor(before);
      expect(check.level).toBe('warn');
      expect(check.detail).toContain(PENDING_ROLE);
      expect(check.fix).toContain('account role seed');
    });
  }, 120_000);

  it('T2 · after account role seed it posts DR 6100 1,000 / DR 1166 80 / DR 1135 172.80 / CR 2110 1,252.80, PPD and PUE', async () => {
    await withTenant(before.tenantId, async () => {
      expect(await roleSeed(before)).not.toMatch(/unmapped|sin mapear/);
      expect(await account1166(before)).toEqual([
        // No SAT grouping code until the firm maps it (119.03).
        { name: 'IEPS Pendiente de Acreditar', account_type: 'asset', normal_balance: 'debit', codigo_agrupador_sat: null },
      ]);
      expect(await pendingRole(before)).toEqual(['1166']);
      expect((await doctor(before)).level).toBe('ok');
      for (const [method, month] of [['PPD', 3], ['PUE', 4]] as const) {
        const r = await inbox(before, cfdi(method, month));
        expect(r.billId, r.said).toBeDefined();
        expect(await entryOf(before, r.billId as string), method).toEqual({
          '1135': '172.8000', '1166': '80.0000', '2110': '-1252.8000', '6100': '1000.0000',
        });
        // Paid whole, the pending IEPS and VAT become creditable (part 2), a PUE with no method test.
        const { paymentId } = await recordVendorPayment({
          entityId: before.entityId, counterpartyId: before.vendorId, paymentAmount: '1252.80',
          paymentDate: new Date(Date.UTC(2026, month - 1, 20)), paymentMethod: 'spei',
          applications: [{ documentId: r.billId as string, amountApplied: '1252.80' }],
        }, before.userId);
        expect(await entryOf(before, paymentId), method).toMatchObject({
          '1130': '172.8000', '1135': '-172.8000', '1165': '80.0000', '1166': '-80.0000',
        });
      }
    });
  }, 180_000);
});

describe('the seed follows the answer', () => {
  it('T3 · an entity whose IEPS is cost gets no 1166 and no role, and doctor says nothing', async () => {
    await withTenant(cost.tenantId, async () => {
      for (const answer of [null, 'costo'] as const) {
        if (answer) {
          await resolvePolicy({ tenantId: cost.tenantId, entityId: cost.entityId }, 'tratamiento_ieps', answer, cost.userId, 'test');
        }
        expect(await roleSeed(cost)).not.toMatch(/unmapped|sin mapear/);
        expect(await account1166(cost)).toEqual([]);
        expect(await pendingRole(cost)).toEqual([]);
        expect((await doctor(cost)).level).toBe('ok');
      }
    });
  }, 120_000);

  it('T4 · a 1166 that is not a debit-balance asset is left alone: the role is unmapped, and doctor says so only under acreditable', async () => {
    await withTenant(taken.tenantId, async () => {
      await query(
        `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
         VALUES ($1, '1166', 'Another use', 'contra_asset', 'current_assets', $2, 'credit', $3)`,
        [uuidv4(), taken.entityId, taken.userId]
      );
      expect(await roleSeed(taken)).not.toMatch(/unmapped|sin mapear/);
      expect((await doctor(taken)).level).toBe('ok');

      await creditable(taken);
      expect(await roleSeed(taken)).toMatch(new RegExp(`(unmapped|sin mapear): ${PENDING_ROLE}\\n`));
      expect(await pendingRole(taken)).toEqual([]);
      expect(await account1166(taken)).toMatchObject([{ name: 'Another use', normal_balance: 'credit' }]);
      const check = await doctor(taken);
      expect(check.level).toBe('warn');
      expect(check.detail).toContain(PENDING_ROLE);
      expect(check.detail).not.toContain('ieps_acreditable');
    });
  }, 120_000);
});
