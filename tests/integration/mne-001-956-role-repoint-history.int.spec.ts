import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createAccount } from '../../src/services/accounting/account-service.js';
import { setAccountRole } from '../../src/services/accounting/account-roles-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';

// ============================================================
// MNE-001-956 (#101) · A ROLE THAT LEAVES AN ACCOUNT WITH HISTORY.
//
// `account role set` repointed a role without looking at the account it left,
// and several reads find a document's amounts by the role as it is mapped
// TODAY (`writtenOffOf` by `cxp`, `ivaStillParked` by
// `iva_pendiente_acreditar`). The acceptance's case, run: with `cxp` moved off
// 2110, an earlier bill no longer sees its credit note and `payment unapply`
// refuses it as closed short; with `iva_pendiente_acreditar` moved off 1135,
// paying an earlier bill releases 0.00 VAT. Under the key
// `role_repoint_with_history` = refuse (the default) the repoint is refused,
// naming the balance and the open documents; under warn it is made, and says
// them. Hand figures on the fixture PPD bill of 9,280.00 (8,000.00 + 1,280.00)
// and the golden received note of 2,320.00 (2,000.00 + 320.00). Every party is
// synthetic.
// ============================================================

const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const BILL = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml');
const NOTE = cfdi('golden', 'cfdi', 'nota-credito-ppd.xml');
const VENDOR_RFC = 'SIN060101AB1';
const KEY = 'role_repoint_with_history';
const svc = new PreRegistrationService();
type Row = Record<string, unknown>;

let f: Fixture;
let email: string;
let vendorId: string;
let b1: { id: string; uuid: string };
let p1: string;
let payableSub: string;
let pendingVatSub: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const upload = (xml: string) => svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
const post = (n: { pre: Row }) => svc.processToAccounting(n.pre, f.userId);

/** The fixture bill under a fresh UUID, posted from the inbox: 1,280.00 parked in the pending VAT role. */
async function bill(): Promise<{ id: string; uuid: string }> {
  const uuid = uuidv4().toUpperCase();
  const up = await upload(BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`));
  return { id: ((await post({ pre: up.preRegistration })).bill as { id: string }).id, uuid };
}

/** The golden note of 2,320.00 from the bill's vendor, naming `billUuid`, dated 2026-09-10. */
async function note(billUuid: string): Promise<{ pre: Row }> {
  const uuid = uuidv4().toUpperCase();
  const up = await upload(NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', billUuid)
    .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'));
  return { pre: up.preRegistration };
}

async function pay(billId: string, amount: string, date: string): Promise<string> {
  const paid = await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
      applications: [{ documentId: billId, amountApplied: amount }] },
    f.userId
  );
  return paid.paymentId;
}

/** Debit-positive net of one account by id, posted entries only. */
async function net(accountId: string): Promise<string> {
  return (await rows<{ net: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS net
       FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
      WHERE je.entity_id = $1 AND l.account_id = $2`,
    [f.entityId, accountId]
  ))[0].net;
}

const roleAccount = async (role: string) => (await rows<{ account_id: string }>(
  `SELECT account_id FROM account_roles WHERE entity_id = $1 AND role = $2 AND qualifier IS NULL`, [f.entityId, role]
))[0].account_id;

const roleAudit = async (role: string) => rows<{ action: string; new_values: Row }>(
  `SELECT al.action, al.new_values FROM audit_log al
     JOIN account_roles ar ON ar.id = al.entity_id AND ar.entity_id = $1 AND ar.role = $2 AND ar.qualifier IS NULL
    WHERE al.entity_type = 'account_role' ORDER BY al.timestamp, al.id`,
  [f.entityId, role]
);

async function account(code: string, name: string, type: 'asset' | 'liability', normal: 'debit' | 'credit'): Promise<string> {
  return (await createAccount({
    code, name, account_type: type, normal_balance: normal, entity_id: f.entityId, created_by: f.userId,
  })).id;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-956 role repoint with history');
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'lineas_factura_desde', 'conceptos_cfdi', email);
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-956', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
  payableSub = await account('2110-01', 'Proveedores nacionales · subcuenta 956', 'liability', 'credit');
  pendingVatSub = await account('1135-01', 'IVA pendiente de acreditar · subcuenta 956', 'asset', 'debit');

  // The bill parks 1,280.00; 4,640.00 releases 640.00; the note takes 320.00 out of 1135 and 2,320.00 off 2110.
  b1 = await bill();
  p1 = await pay(b1.id, '4640.00', '2026-09-05');
  await post(await note(b1.uuid));
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the account a role leaves: 2110 holds 2,320.00 credit and one open bill, 1135 holds 320.00 and the same bill', () => {
  it('the hand figures hold before any repoint', async () => {
    expect(await net(f.cuentas['2110'])).toBe('-2320.00');
    expect(await net(f.cuentas['1135'])).toBe('320.00');
    expect((await rows<{ due: string }>(`SELECT amount_due::text AS due FROM bills WHERE id = $1`, [b1.id]))[0].due).toBe('2320.0000');
  });

  it('refuse (the default): cxp is not moved off 2110, the message gives the balance and the documents, and nothing is written', async () => {
    const before = await roleAudit('cxp');
    await expect(setAccountRole(f.entityId, f.tenantId, 'cxp', payableSub, { userId: f.userId }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const refused = await setAccountRole(f.entityId, f.tenantId, 'cxp', payableSub, { userId: f.userId }).catch((e: Error) => e) as Error;
    expect(refused.message).toBe(
      'The role cxp points to 2110, which still has a balance of 2320.00 credit and 1 open document posted through it. ' +
        'Several reads find a document\'s amounts by the role as it is mapped today, and would stop finding those on 2110; ' +
        'the firm answers refuse to role_repoint_with_history. Nothing was written. Wait until 2110 is settled or, ' +
        'to repoint over it, answer `mnemosine pending define role_repoint_with_history warn`.'
    );
    expect(await roleAccount('cxp')).toBe(f.cuentas['2110']);
    expect(await roleAudit('cxp')).toEqual(before);
  });

  it('refuse: iva_pendiente_acreditar is not moved off 1135 either (320.00 debit, 1 open document)', async () => {
    const refused = await setAccountRole(f.entityId, f.tenantId, 'iva_pendiente_acreditar', pendingVatSub, { userId: f.userId })
      .catch((e: Error) => e) as Error;
    expect(refused.message).toMatch(/^The role iva_pendiente_acreditar points to 1135, which still has a balance of 320\.00 debit and 1 open document posted through it\./);
    expect(await roleAccount('iva_pendiente_acreditar')).toBe(f.cuentas['1135']);
  });

  it('a clean account, a new variant and the same account are never refused', async () => {
    const clean = await account('1112-956', 'Bancos · cuenta limpia 956', 'asset', 'debit');
    const other = await account('1113-956', 'Bancos · otra cuenta limpia 956', 'asset', 'debit');
    expect((await setAccountRole(f.entityId, f.tenantId, 'banco', clean, { qualifier: 'q956', userId: f.userId })).accion).toBe('creado');
    const moved = await setAccountRole(f.entityId, f.tenantId, 'banco', other, { qualifier: 'q956', userId: f.userId });
    expect(moved).toMatchObject({ accion: 'reapuntado', left_behind: null });
    expect((await setAccountRole(f.entityId, f.tenantId, 'cxp', f.cuentas['2110'], { userId: f.userId })).left_behind).toBeNull();
  });
});

describe('warn: the repoint is made and says what it leaves; then the acceptance\'s case happens', () => {
  it('cxp moves to 2110-01, the result and the audit row carry 2,320.00 credit and 1 document', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, KEY, 'warn', email);
    const res = await setAccountRole(f.entityId, f.tenantId, 'cxp', payableSub, { userId: f.userId, reason: 'subcuenta' });
    const left = { account_code: '2110', balance: '2320.00', side: 'credit', open_documents: 1 };
    expect(res).toMatchObject({ accion: 'reapuntado', account_code: '2110-01', left_behind: left });
    expect(await roleAccount('cxp')).toBe(payableSub);
    const audit = await roleAudit('cxp');
    expect(audit[audit.length - 1].new_values).toMatchObject({ account_id: payableSub, left_behind: left });
  });

  it('the earlier bill no longer sees its note on the payable: payment unapply refuses it as closed short', async () => {
    await expect(
      unapplyVendorPayment(f.entityId, p1, { billId: b1.id, reason: 'Applied to the wrong bill', date: '2026-09-25' }, f.userId)
    ).rejects.toThrow(/closed short \(2320\.00 written off\)/);
  });

  it('iva_pendiente_acreditar moved off 1135 (1,600.00, two bills): paying the second bill releases 0.00 VAT', async () => {
    const b2 = await bill(); // parks 1,280.00 in 1135
    const res = await setAccountRole(f.entityId, f.tenantId, 'iva_pendiente_acreditar', pendingVatSub, { userId: f.userId });
    expect(res.left_behind).toEqual({ account_code: '1135', balance: '1600.00', side: 'debit', open_documents: 2 });
    const creditable = await net(f.cuentas['1130']);
    await pay(b2.id, '9280.00', '2026-09-15');
    expect(await net(f.cuentas['1130'])).toBe(creditable);
    expect(await net(f.cuentas['1135'])).toBe('1600.00');
    expect(await net(pendingVatSub)).toBe('0.00');
  });
});
