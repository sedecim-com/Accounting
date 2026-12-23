import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedAccountRoles } from '../../src/services/xml-ingestion/account-roles-seed.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-494 · #694, part 1 — A RECEIVED IEPS FOLLOWS tratamiento_ieps.
//
// The panel's answer used to re-role the expense line: `costo`, or no answer,
// left the IEPS on 1165, and `acreditable` sent the whole purchase there.
// Now the answer places the IEPS alone: as cost, inside the expense lines,
// or on its own role, with the expense line untouched. Since part 3
// (MNE-001-496) that role is the pending one, 1166. The CFDI is
// the issue's: SubTotal 1,000.00, IEPS 80.00, VAT 172.80, Total 1,252.80.
// All data is synthetic.
// ============================================================

const OWN_RFC = 'XAXX010101000';
const VENDOR_RFC = 'IEP020202BB2';

let f: Fixture;
const svc = new PreRegistrationService();

function cfdi(method: 'PPD' | 'PUE', month: number): string {
  const transfers =
    '<cfdi:Traslado Base="1000.00" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="80.00"/>' +
    '<cfdi:Traslado Base="1080.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="172.80"/>';
  const date = `2026-${String(month).padStart(2, '0')}-10T10:00:00`;
  const uuid = uuidv4().toUpperCase();
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="I" Folio="${uuid.slice(0, 6)}" Fecha="${date}" FormaPago="${method === 'PUE' ? '03' : '99'}" MetodoPago="${method}" TipoDeComprobante="I" Moneda="MXN" SubTotal="1000.00" Total="1252.80" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="${VENDOR_RFC}" Nombre="Bebidas Sinteticas SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${OWN_RFC}" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos><cfdi:Concepto ClaveProdServ="50202300" ClaveUnidad="H87" Descripcion="Soft drinks" Cantidad="1" ValorUnitario="1000.00" Importe="1000.00" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados>${transfers}</cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto></cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="252.80"><cfdi:Traslados>${transfers}</cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001000000500000001" SelloSAT="s"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
}

/** `bill inbox run`: upload, then the same processToAccounting the command calls; the bill entry's lines by account. */
async function inbox(xml: string): Promise<Record<string, string>> {
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const r = await svc.processToAccounting(up.preRegistration, f.userId);
  const billId = (r.bill as { id: string } | undefined)?.id;
  expect(billId, JSON.stringify(r)).toBeDefined();
  const rows = (await query<{ code: string; net: string }>(
    `SELECT a.code, SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))::numeric(19,4)::text AS net
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_id = $2
      GROUP BY a.code ORDER BY a.code COLLATE "C"`,
    [f.entityId, billId]
  )).rows;
  return Object.fromEntries(rows.map((x) => [x.code, x.net]));
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-494 received IEPS treatment');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code,
       created_by, tipo_tercero, tipo_operacion, default_expense_account_id)
     VALUES ($1, $2, 'V-494', 'Bebidas Sinteticas SA', $3, 'rfc', 'MXN', $4, '04', '85',
       (SELECT id FROM accounts WHERE entity_id = $2 AND code = '6100'))`,
    [uuidv4(), f.entityId, VENDOR_RFC, f.userId]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-494 · the bill entry of a received IEPS, by tratamiento_ieps', () => {
  it('no answer (costo by default), PPD and PUE: the expense carries 1,080.0000 and no IEPS account is touched', async () => {
    for (const [method, month] of [['PPD', 2], ['PUE', 3]] as const) {
      expect(await inbox(cfdi(method, month)), method).toEqual({
        '1135': '172.8000', '2110': '-1252.8000', '6100': '1080.0000',
      });
    }
  }, 120_000);

  it('acreditable, PPD and PUE: the expense is 1,000.0000 and only the 80.0000 waits on 1166 (MNE-001-496)', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'tratamiento_ieps', 'acreditable', f.userId, 'test');
    await seedAccountRoles(f.entityId, f.tenantId, f.userId);
    for (const [method, month] of [['PPD', 4], ['PUE', 5]] as const) {
      expect(await inbox(cfdi(method, month)), method).toEqual({
        '1135': '172.8000', '1166': '80.0000', '2110': '-1252.8000', '6100': '1000.0000',
      });
    }
  }, 120_000);
});
