import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { registerBillCommand } from '../../src/cli/bill-command.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { satAnswersValid, satCheckSettled } from './helpers/sat-check.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { voidBill } from '../../src/services/ap/bill-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { restorePreRegistration } from '../../src/services/xml-ingestion/pre-registration-coding.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';

// ============================================================
// MNE-001-1249 (#1442) · A CFDI REJECTED BY MISTAKE GOES BACK TO THE INBOX.
//
// Measured before: `bill inbox run <id> --action reject` leaves the
// pre-registration `rejected`, and every door excludes that state: processing,
// coding, approving, scheduling, `ingest --retry`, and the same XML again,
// which answers duplicate. Whoever rejected the wrong CFDI could only capture
// the purchase by hand.
//
// Now a person returns it with `bill inbox restore <id> --reason`, once: it
// waits undecided (`draft`, `needs_review`), its approval is asked for again
// even when it had been given, and an audit row keeps who and why. One the
// SAT reports cancelled, or whose UUID a live bill already carries, stays
// rejected.
//
// Hand figures: the golden received service as a PPD of 1,000.00 + 160.00 =
// 1,160.00. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const VENDOR_RFC = 'LIM040404LM8';
const WRONG = 'CFDI de otro contribuyente';
const BACK = 'Se rechazo el CFDI equivocado';

let f: Fixture;
let email: string;

/** A PPD of 1,160.00 under a fresh UUID; `replaces` adds a node 04 (substitution) naming that UUID. */
function cfdi(replaces?: string): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  const node = replaces
    ? `<cfdi:CfdiRelacionados TipoRelacion="04"><cfdi:CfdiRelacionado UUID="${replaces}"/></cfdi:CfdiRelacionados>\n  `
    : '';
  const xml = GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="1000.00" Total="1160.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="1000.00" Importe="1000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="160.00"')
    .replace('Base="3500.00"', 'Base="1000.00"')
    .replace('Importe="560.00"', 'Importe="160.00"')
    .replace('<cfdi:Emisor ', `${node}<cfdi:Emisor `)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuid}"`);
  return { xml, uuid };
}

interface Doc { id: string; xmlId: string; uuid: string; xml: string }

/** Uploads a CFDI, ready, with 6100 as its default account; `extra` sets more of its columns. */
async function upload(doc: { xml: string; uuid: string } = cfdi(), extra = ''): Promise<Doc> {
  const up = await service.processXMLUpload(f.entityId, doc.xml, 'api', f.userId);
  const id = String(up.preRegistration.id);
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3${extra ? `, ${extra}` : ''} WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, xmlId: String(up.xmlDocument.id), ...doc };
}

const rowOf = async (id: string) => (await query<Record<string, unknown>>(
  `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];
const liveBills = async (uuid: string) => (await query<{ id: string; bill_number: string }>(
  `SELECT id, bill_number FROM bills WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2) AND status NOT IN ('void', 'cancelled')`,
  [f.entityId, uuid])).rows;
const audits = async (id: string) => (await query<Record<string, unknown>>(
  `SELECT a.reason, u.email, a.action, a.old_values, a.new_values, a.tenant_id
     FROM audit_log a JOIN users u ON u.id = a.user_id
    WHERE a.entity_type = 'pre_registrations' AND a.entity_id = $1 AND a.legal_entity_id = $2 ORDER BY a."timestamp"`,
  [id, f.entityId])).rows;

/** The real `bill inbox` leaves, answering yes to their questions. */
async function inbox(...argv: string[]): Promise<{ exitCode: number; out: string; err: string }> {
  const program = new Command('mnemosine').exitOverride();
  const same = (text: string) => text;
  const seen = { exitCode: 0, out: '', err: '' };
  registerBillCommand(program, {
    palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
    shutdown: (code: number) => { seen.exitCode = code; },
    reportError: (e: unknown) => { seen.err += (e as Error).message; },
    confirm: () => Promise.resolve(true),
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { seen.out += String(c); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { seen.err += String(c); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', 'bill', 'inbox', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

const run = (id: string, ...more: string[]) => inbox('run', id, '--yes', ...more);
const restore = (id: string, reason = BACK) => inbox('restore', id, '--reason', reason);
async function reject(id: string): Promise<void> {
  const done = await run(id, '--action', 'reject', '--reason', WRONG);
  expect(done.exitCode, done.err + done.out).toBe(0);
  expect(await rowOf(id)).toMatchObject({ status: 'rejected' });
}

/** A restore that is refused: exit 5, the sentence, and not one column or audit row changed. */
async function refused(id: string, sentence: string): Promise<void> {
  const [before, trail] = [await rowOf(id), await audits(id)];
  const done = await restore(id);
  expect(done.err).toContain(sentence);
  expect(done.exitCode).toBe(5);
  expect(await rowOf(id)).toEqual(before);
  expect(await audits(id)).toEqual(trail);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1249 rejected CFDI back', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email;
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1249', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [uuidv4(), f.entityId, VENDOR_RFC, f.userId]
  );
}, 180_000);

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a CFDI rejected by mistake', () => {
  it('every other door refuses it; restored, it waits undecided with who and why in the audit log, and posts once', async () => {
    const doc = await upload();
    await reject(doc.id);
    expect((await run(doc.id)).exitCode).not.toBe(0);
    expect((await inbox('edit', doc.id, '--account', '6100')).exitCode).not.toBe(0);
    expect((await run(doc.id, '--action', 'approve')).exitCode).not.toBe(0);
    expect(await service.reprocessXmlDocument(f.entityId, doc.xmlId, f.userId)).toBeNull();
    await expect(service.processXMLUpload(f.entityId, doc.xml, 'manual_upload', f.userId)).rejects.toThrow(/CFDI already exists/);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'rejected' });

    const done = await restore(doc.id);
    expect(done.exitCode, done.err).toBe(0);
    expect(done.err).toContain(`mnemosine bill inbox run ${doc.id}`);
    const back = await rowOf(doc.id);
    expect(back).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null, approval_status: null });
    // Its notes keep the rejection and say that it was returned.
    expect(back.notes).toBe(`\nRechazado: ${WRONG}\nReturned to the inbox: ${BACK}`);
    expect(await audits(doc.id)).toEqual([expect.objectContaining({
      reason: BACK, email, action: 'update', tenant_id: f.tenantId,
      old_values: expect.objectContaining({ status: 'rejected' }) as unknown,
      new_values: expect.objectContaining({ status: 'draft' }) as unknown,
    })]);
    expect(await liveBills(doc.uuid)).toHaveLength(0);

    const posted = await run(doc.id);
    expect(posted.exitCode, posted.out + posted.err).toBe(0);
    expect(await liveBills(doc.uuid)).toHaveLength(1);
    await refused(doc.id, 'is completed');
  }, 120_000);

  it('a second restore is refused, and of two at once one wins: one audit row', async () => {
    const doc = await upload();
    await reject(doc.id);
    expect((await restore(doc.id)).exitCode).toBe(0);
    await refused(doc.id, 'is draft');
    expect(await audits(doc.id)).toHaveLength(1);

    const twice = await upload();
    await reject(twice.id);
    const one = () => restorePreRegistration({
      tenantId: f.tenantId, entityId: f.entityId, preRegistrationId: twice.id, userId: f.userId, reason: BACK,
    });
    const both = await Promise.allSettled([one(), one()]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ statusCode: 409, messageKey: { key: 'inbox.restore.not_rejected' } });
    expect(await audits(twice.id)).toHaveLength(1);
  }, 120_000);

  it.each([
    ['still waiting', `approval_status = 'pending'`],
    ['already given', `approval_status = 'approved', approved_at = NOW(), approved_by = created_by`],
  ])('its approval, %s when it was rejected, is asked for again: it does not post until a person approves it', async (_when, approval) => {
    const doc = await upload(cfdi(), `requires_approval = true, ${approval}`);
    await reject(doc.id);
    const done = await restore(doc.id);
    expect(done.exitCode, done.err).toBe(0);
    expect(done.err).toContain(`mnemosine bill inbox run ${doc.id} --action approve`);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'draft', requires_approval: true, approval_status: 'pending', approved_by: null, approved_at: null });

    expect((await run(doc.id)).exitCode).not.toBe(0);
    await expect(service.processToAccounting(await rowOf(doc.id), f.userId))
      .rejects.toMatchObject({ messageKey: { key: 'inbox.process.needs_approval' } });
    expect(await liveBills(doc.uuid)).toHaveLength(0);

    expect((await run(doc.id, '--action', 'approve')).exitCode).toBe(0);
    expect((await run(doc.id)).exitCode).toBe(0);
    expect(await liveBills(doc.uuid)).toHaveLength(1);
  }, 120_000);

  it('one a firm rule rejected no longer reads as rejected by it: the audit row keeps the finding', async () => {
    const found = `[{"code": "RULE_REJECTION", "message": "Rejected by rule"}]`;
    const doc = await upload(cfdi(), `validation_status = 'invalid', validation_errors = '${found}'::jsonb`);
    await query(`UPDATE pre_registrations SET status = 'rejected' WHERE id = $1 AND entity_id = $2`, [doc.id, f.entityId]);
    expect((await restore(doc.id)).exitCode).toBe(0);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', validation_errors: null });
    expect((await audits(doc.id))[0].old_values).toMatchObject({ validation_status: 'invalid', validation_errors: JSON.parse(found) as unknown });
  }, 90_000);
});

describe('a rejected CFDI that stays rejected', () => {
  it('without a reason, one the SAT reports cancelled, one a live bill already carries, and one of another entity', async () => {
    vi.stubGlobal('fetch', satAnswersValid);
    const doc = await upload();
    await satCheckSettled(f.entityId, doc.xmlId);
    await reject(doc.id);
    expect((await inbox('restore', doc.id)).exitCode).toBe(2);
    expect((await restore(doc.id, '   ')).exitCode).toBe(2);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'rejected' });

    await query(`UPDATE xml_documents SET sat_validation_status = 'cancelled' WHERE id = $1 AND entity_id = $2`, [doc.xmlId, f.entityId]);
    await refused(doc.id, `The SAT reports CFDI ${doc.uuid} cancelled`);
    await query(`UPDATE xml_documents SET sat_validation_status = 'valid' WHERE id = $1 AND entity_id = $2`, [doc.xmlId, f.entityId]);

    // The purchase was captured by hand meanwhile, under the same UUID.
    const other = await upload();
    expect((await run(other.id)).exitCode).toBe(0);
    const [bill] = await liveBills(other.uuid);
    await query(`UPDATE bills SET cfdi_uuid = $3 WHERE id = $1 AND entity_id = $2`, [bill.id, f.entityId, doc.uuid.toLowerCase()]);
    await refused(doc.id, bill.bill_number);

    const sibling = await crearEntidadHermana(f);
    await expect(restorePreRegistration({
      tenantId: f.tenantId, entityId: sibling.entityId, preRegistrationId: doc.id, userId: f.userId, reason: BACK,
    })).rejects.toMatchObject({ statusCode: 404 });
    expect(await rowOf(doc.id)).toMatchObject({ status: 'rejected' });
  }, 120_000);
});

describe('a restored CFDI names the door it takes', () => {
  it('one the entity issued is posted by `cfdi post`, whatever its type', async () => {
    const entity = (await query<{ tax_id: string }>(`SELECT tax_id FROM legal_entities WHERE id = $1`, [f.entityId])).rows[0].tax_id;
    const doc = cfdi();
    const swapped = doc.xml.replace(`Rfc="${entity}"`, 'Rfc="@"').replace(`Rfc="${VENDOR_RFC}"`, `Rfc="${entity}"`).replace('Rfc="@"', `Rfc="${VENDOR_RFC}"`);
    const sale = await upload({ ...doc, xml: swapped });
    await reject(sale.id);
    const done = await restore(sale.id);
    expect(done.exitCode, done.err).toBe(0);
    expect(done.err).toContain(`mnemosine cfdi post ${sale.uuid}`);
  }, 90_000);
});

describe('restored, it never books a purchase a second time', () => {
  it('the original whose substitute has a bill, and the substitute whose original has one, wait naming the other', async () => {
    const original = await upload();
    const substitute = await upload(cfdi(original.uuid));
    await reject(original.id);
    expect((await run(substitute.id)).exitCode).toBe(0);
    expect((await restore(original.id)).exitCode).toBe(0);
    const held = await run(original.id);
    expect(held.exitCode).toBe(11);
    expect(held.out).toContain(`by CFDI ${substitute.uuid}`);
    expect(await liveBills(original.uuid)).toHaveLength(0);

    // The other way round: with the substitute rejected the original posted.
    const first = await upload();
    const second = await upload(cfdi(first.uuid));
    await reject(second.id);
    expect((await run(first.id)).exitCode).toBe(0);
    const [bill] = await liveBills(first.uuid);
    expect((await restore(second.id)).exitCode).toBe(0);
    const waits = await run(second.id);
    expect(waits.exitCode).toBe(11);
    expect(waits.out).toContain(bill.bill_number);
    expect(await liveBills(second.uuid)).toHaveLength(0);

    // Its bill voided, the substitute is the purchase, and it posts.
    await voidBill(bill.id, f.userId, { entityId: f.entityId, reason: 'Substituted' });
    expect((await run(second.id)).exitCode).toBe(0);
    expect(await liveBills(second.uuid)).toHaveLength(1);
  }, 180_000);

  it('the CFDI of a voided bill goes back to that state: it keeps its void bill and is processed only with a reason', async () => {
    const doc = await upload();
    expect((await run(doc.id)).exitCode).toBe(0);
    const [bill] = await liveBills(doc.uuid);
    await voidBill(bill.id, f.userId, { entityId: f.entityId, reason: 'Wrong month' });
    await reject(doc.id);

    const done = await restore(doc.id);
    expect(done.exitCode, done.err).toBe(0);
    expect(done.err).toContain(`mnemosine bill inbox run ${doc.id} --reason`);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: bill.id });
    expect((await run(doc.id)).exitCode).not.toBe(0);
    expect(await liveBills(doc.uuid)).toHaveLength(0);
    expect((await run(doc.id, '--reason', 'Voided by mistake')).exitCode).toBe(0);
    expect(await liveBills(doc.uuid)).toHaveLength(1);
  }, 120_000);
});
