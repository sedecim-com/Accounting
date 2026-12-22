import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  PreRegistrationService,
  PROVEEDOR_NUEVO_SIN_AUTORIZAR,
} from '../../src/services/xml-ingestion/pre-registration-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';

// ============================================================
// Decision review of 15 Dec 2026, #1511 item 2 · A RECEIVED CFDI IS BOOKED TO
// THE VENDOR ITS RFC NAMES, NEVER TO ONE WITH A SIMILAR NAME AND ANOTHER RFC.
//
// CFF art. 29-A fr. I: the issuer's RFC is a requisite of the CFDI, so it is
// what identifies the issuer; LIVA art. 32 fr. VIII: the DIOT reports the
// operations per supplier, and it reads the RFC from `vendors.tax_id`.
//
// Measured before: `matchVendor` returned the best name match above 0.7 as
// the vendor without looking at its RFC. «Papelería Central SA de CV»
// (PCE010101AAA) against «Papeleria Central SA de CV» (PCE990101BBB) scores
// 0.79 in pg_trgm: the bill was booked to the first, and the DIOT declared
// the purchase under an RFC that did not issue it. The issue's own example,
// «Papelería Central SA» against «Papeleria Central SA de CV», scores 0.62:
// it was already a new vendor, but nothing told the person that a similar
// vendor was on file.
//
// Synthetic data: the entity is the generic RFC of the tenant fixture; the
// two papelerías are made-up RFCs; the CFDI is the golden received PUE
// (3,500.00 + VAT 560.00 = 4,060.00), paid by card on 2026-08-20.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const ON_FILE_RFC = 'PCE010101AAA';
const ISSUER_RFC = 'PCE990101BBB';
const ISSUER_NAME = 'Papeleria Central SA de CV';

/** The golden received CFDI, issued by `rfc` / `name`, with a fresh UUID, paid by card. */
function cfdiFrom(rfc: string, name: string): string {
  return GOLDEN.replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`)
    .replace('FormaPago="03"', 'FormaPago="04"')
    .replace(
      '<cfdi:Emisor Rfc="LIM040404LM8" Nombre="Limpieza Corporativa del Centro SA de CV"',
      `<cfdi:Emisor Rfc="${rfc}" Nombre="${name}"`
    );
}

async function vendorOnFile(f: Fixture, number: string, name: string, rfc: string | null): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, $3, $4, $5, 'rfc', 'MXN', $6)`,
    [id, f.entityId, number, name, rfc, f.userId]
  );
  return id;
}

async function upload(f: Fixture, xml: string): Promise<Record<string, unknown>> {
  const r = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const ready = await query<Record<string, unknown>>(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3
      WHERE id = $1 AND entity_id = $2 RETURNING *`,
    [r.preRegistration.id, f.entityId, f.cuentas['6100']]
  );
  expect(ready.rowCount).toBe(1);
  return ready.rows[0];
}

/** Books the pre-registration and pays it whole in August; returns the bill's vendor RFC. */
async function bookAndPay(f: Fixture, preReg: Record<string, unknown>): Promise<string | null> {
  const bill = (await service.processToAccounting(preReg, f.userId, { permitirProveedorNuevo: true })).bill as {
    id: string;
    vendor_id: string;
  };
  await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: bill.vendor_id, paymentAmount: '4060.00', paymentDate: '2026-08-20',
      paymentMethod: 'credit_card', applications: [{ documentId: bill.id, amountApplied: '4060.00' }] },
    f.userId
  );
  const v = await query<{ tax_id: string | null }>(
    `SELECT v.tax_id FROM bills b JOIN vendors v ON v.id = b.vendor_id WHERE b.id = $1 AND b.entity_id = $2`,
    [bill.id, f.entityId]
  );
  return v.rows[0].tax_id;
}

/** The RFCs August's DIOT declares, and the acts it declares under each. */
async function augustDiot(f: Fixture): Promise<Record<string, string>> {
  const d = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: 8 });
  return Object.fromEntries(d.renglones.map((r) => [r.tercero.rfc ?? r.tercero.nombre, r.desglose.tasa16.base]));
}

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the acceptance of #1511: «Papelería Central SA» PCE010101AAA on file, a CFDI from PCE990101BBB', () => {
  let f: Fixture;
  let onFile: string;
  let preReg: Record<string, unknown>;

  beforeAll(async () => {
    f = await crearInquilino('#1511 vendor by RFC, acceptance');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    onFile = await vendorOnFile(f, 'V-PAP', 'Papelería Central SA', ON_FILE_RFC);
    preReg = await upload(f, cfdiFrom(ISSUER_RFC, ISSUER_NAME));
  }, 300_000);

  it('is pre-registered as a new vendor, with the existing one as a suggestion', () => {
    expect(preReg.vendor_id).toBeNull();
    expect(preReg.is_new_vendor).toBe(true);
    const suggested = preReg.suggested_vendor_data as Record<string, unknown>;
    expect(suggested).toMatchObject({ company_name: ISSUER_NAME, tax_id: ISSUER_RFC });
    expect(suggested.similar_vendor).toMatchObject({
      vendor_id: onFile, vendor_number: 'V-PAP', company_name: 'Papelería Central SA', tax_id: ON_FILE_RFC,
    });
  });

  it('no bill reaches the DIOT under PCE010101AAA: 3,500.00 at 16 % go under PCE990101BBB', async () => {
    expect(await bookAndPay(f, preReg)).toBe(ISSUER_RFC);
    const diot = await augustDiot(f);
    expect(diot[ON_FILE_RFC]).toBeUndefined();
    expect(diot[ISSUER_RFC]).toBe('3500.0000');
  });
});

describe('a name above the old 0.7 line: «Papelería Central SA de CV» PCE010101AAA on file', () => {
  let f: Fixture;
  let onFile: string;
  let preReg: Record<string, unknown>;

  beforeAll(async () => {
    f = await crearInquilino('#1511 vendor by RFC, similar name');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    onFile = await vendorOnFile(f, 'V-PAP', 'Papelería Central SA de CV', ON_FILE_RFC);
    preReg = await upload(f, cfdiFrom(ISSUER_RFC, ISSUER_NAME));
  }, 300_000);

  it('the name never sets the vendor: a new vendor, the similar one only a suggestion', () => {
    expect(preReg.vendor_id).toBeNull();
    expect(preReg.vendor_match_method).toBe('no_match');
    expect(preReg.is_new_vendor).toBe(true);
    const similar = (preReg.suggested_vendor_data as { similar_vendor: Record<string, unknown> }).similar_vendor;
    expect(similar).toMatchObject({ vendor_id: onFile, tax_id: ON_FILE_RFC });
    expect(Number(similar.name_similarity)).toBeGreaterThan(0.7);
  });

  it('unattended, the run is refused as a new vendor naming the similar one, and nothing is booked', async () => {
    type Refusal = { code?: string; message: string; details?: Record<string, unknown> };
    const err: Refusal = await service
      .processToAccounting(preReg, f.userId, { permitirProveedorNuevo: false })
      .then(() => ({ message: 'booked' }), (e: unknown) => e as Refusal);
    expect(err).toMatchObject({ code: PROVEEDOR_NUEVO_SIN_AUTORIZAR });
    expect(err.details?.similar_vendor).toMatchObject({ vendor_id: onFile, tax_id: ON_FILE_RFC });
    expect(err.message).toContain(`V-PAP «Papelería Central SA de CV» (RFC ${ON_FILE_RFC})`);
    const bills = await query(`SELECT 1 FROM bills WHERE entity_id = $1 AND vendor_id = $2`, [f.entityId, onFile]);
    expect(bills.rowCount).toBe(0);
  });

  it('authorized, the bill goes to a new vendor with the CFDI\'s RFC, and the DIOT declares it there', async () => {
    const fresh = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1`, [preReg.id]);
    expect(await bookAndPay(f, fresh.rows[0])).toBe(ISSUER_RFC);
    const diot = await augustDiot(f);
    expect(diot[ON_FILE_RFC]).toBeUndefined();
    expect(diot[ISSUER_RFC]).toBe('3500.0000');
  });
});

describe('what the RFC still decides', () => {
  let f: Fixture;

  beforeAll(async () => {
    f = await crearInquilino('#1511 vendor by RFC, what still matches');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  }, 300_000);

  it('a vendor whose RFC is the issuer\'s is matched exactly, whatever its name', async () => {
    const same = await vendorOnFile(f, 'V-SAME', 'Nombre comercial distinto', 'SAM010101AB1');
    const preReg = await upload(f, cfdiFrom('SAM010101AB1', 'Papeleria Central SA de CV'));
    expect(preReg).toMatchObject({ vendor_id: same, vendor_match_method: 'exact_rfc', is_new_vendor: false });
  });

  it('a vendor with no RFC on file is only a suggestion: the name cannot vouch for the RFC the DIOT declares', async () => {
    const noRfc = await vendorOnFile(f, 'V-NORFC', 'Ferreteria del Norte SA de CV', null);
    const preReg = await upload(f, cfdiFrom('FNO020202CD2', 'Ferreteria del Norte SA de CV'));
    expect(preReg).toMatchObject({ vendor_id: null, is_new_vendor: true });
    expect((preReg.suggested_vendor_data as { similar_vendor: unknown }).similar_vendor).toMatchObject({
      vendor_id: noRfc, tax_id: null,
    });
  });

  it('a generic RFC identifies nobody: the name decides among the vendors that carry it', async () => {
    await vendorOnFile(f, 'V-NW', 'Northwind Supplies LLC', 'XEXX010101000');
    const contoso = await vendorOnFile(f, 'V-CT', 'Contoso Ltd', 'XEXX010101000');
    await vendorOnFile(f, 'V-CT2', 'Contoso Ltd', 'CON030303EF3');
    const preReg = await upload(f, cfdiFrom('XEXX010101000', 'Contoso Ltd'));
    expect(preReg).toMatchObject({ vendor_id: contoso, vendor_match_method: 'fuzzy_name', is_new_vendor: false });
  });

  it('a generic RFC with no vendor of that name is a new vendor: booking never picks one by the generic RFC', async () => {
    const preReg = await upload(f, cfdiFrom('XEXX010101000', 'Fabrikam GmbH'));
    expect(preReg).toMatchObject({ vendor_id: null, is_new_vendor: true });
    const err = await service
      .processToAccounting(preReg, f.userId, { permitirProveedorNuevo: false })
      .catch((e: unknown) => e as { code?: string });
    expect(err).toMatchObject({ code: PROVEEDOR_NUEVO_SIN_AUTORIZAR });
  });
});
