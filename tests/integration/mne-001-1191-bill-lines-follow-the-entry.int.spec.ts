import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';

// ============================================================
// MNE-001-1191 (#1073) · THE LINES OF A RECEIVED BILL SAY THE ACCOUNT ITS
// ENTRY DEBITED, AND A FIXED-ASSET ACCOUNT OF ITS OWN DOES NOT HOLD THE CFDI.
//
// Measured before, on 1fdbeb18:
//  a) answered `activo_fijo`, a line coded to 1220 held the CFDI: only 1210,
//     the account of the role, was let through;
//  b) a CFDI with a discount posts its expense whole on the account of the
//     role (its concepts do not add up to the expense), and its lines kept
//     their coding;
//  c) a CFDI answered `no_deducible` posted on 6900 and its line stayed on 6100.
// A credit note takes its cost off the accounts of the bill's lines, so in b)
// and c) it credited an account the bill never debited. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const read = (...file: string[]) => fs.readFileSync(path.resolve(__dirname, '..', ...file), 'utf-8');
const GOLDEN = read('golden', 'cfdi', 'pue-recibido.xml');
const NOTE = read('golden', 'cfdi', 'nota-credito-ppd.xml');

/** The golden received service at `net` + 16 %, its concept `discount` above the net. */
function cfdi(net: number, opts: { discount?: number; cash?: boolean; what?: string; rfc?: string } = {}): string {
  const money = (n: number) => n.toFixed(2);
  const [gross, vat] = [money(net + (opts.discount ?? 0)), money(net * 0.16)];
  const discount = opts.discount ? ` Descuento="${money(opts.discount)}"` : '';
  return GOLDEN.replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${gross}"${discount} Total="${money(net * 1.16)}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${gross}" Importe="${gross}"${discount}`)
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace('Base="3500.00"', `Base="${money(net)}"`)
    .replace('Importe="560.00"', `Importe="${vat}"`)
    .replace('LIM040404LM8', opts.rfc ?? 'LIM040404LM8')
    .replace('FormaPago="03"', `FormaPago="${opts.cash ? '01' : '03'}"`)
    .replace('Servicio mensual de limpieza de oficinas - agosto 2026', opts.what ?? 'Servicio mensual de limpieza de oficinas')
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
}

let f: Fixture;

/** Uploads the CFDI, ready, coded to `account`, and answers the decision it is held on. */
async function answered(xml: string, account: string, decision: string, answer: string): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas[account]]
  );
  await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
  await answerHeldDecision(f.entityId, id, { decision, answer }, f.userId);
  return { id, uuid: /UUID="([^"]+)"/.exec(xml)![1] };
}

/** `bill inbox run <id>`, as its service. */
async function run(id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  return service.processToAccounting(row.rows[0], f.userId, { permitirProveedorNuevo: false });
}

/** A credit note of 2,000.00 + 320.00 on the bill of `uuid`, run from the inbox. */
async function creditNote(uuid: string, rfc = 'LIM040404LM8'): Promise<{ uuid: string; posting: Promise<unknown> }> {
  const own = uuidv4().toUpperCase();
  const up = await service.processXMLUpload(
    f.entityId,
    NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', own).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', uuid)
      .replace('CON850101AB3', rfc).replace('Folio="501"', `Folio="${own.slice(0, 8)}"`),
    'manual_upload',
    f.userId
  );
  return { uuid: own, posting: service.processToAccounting(up.preRegistration, f.userId) };
}

/** The posted lines matching `where`, as `code debit/credit`. */
async function linesOf(where: string, param: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM journal_entries je
       JOIN journal_entry_lines l ON l.journal_entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.entity_id = $1 AND je.status = 'posted' AND ${where}
      ORDER BY a.code COLLATE "C"`,
    [f.entityId, param]
  );
  return rows.map((r) => r.line);
}
const entryOf = (id: string) =>
  linesOf(`je.id = (SELECT journal_entry_id FROM pre_registrations WHERE id = $2::uuid AND entity_id = $1)`, id);

/** The bill's own lines, as `code destination`. */
async function billLines(uuid: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(bl.iva_credit_destination, '-') AS line
       FROM bills b JOIN bill_lines bl ON bl.bill_id = b.id JOIN accounts a ON a.id = bl.account_id
      WHERE b.entity_id = $1 AND b.cfdi_uuid = $2 ORDER BY bl.line_number`,
    [f.entityId, uuid]
  );
  return rows.map((r) => r.line);
}

/** The note on this bill waits, naming the fixed asset, and posts nothing. */
async function noteWaitsForTheAsset(uuid: string): Promise<void> {
  const note = await creditNote(uuid);
  await expect(note.posting).rejects.toMatchObject({
    code: 'CFDI_REQUIERE_DECISION',
    messageKey: { key: 'credit_note.received.refusal.capitalised_line', params: { role: 'activo_fijo', note: note.uuid } },
  });
  expect(await linesOf('je.reference = $2', note.uuid)).toEqual([]);
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1191 bill lines follow the entry');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1191', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3),
            ($4, $2, 'V-1191B', 'Consultores Unidos SA de CV', 'CON850101AB3', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId, uuidv4()]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a) a line coded to another fixed-asset account', () => {
  it('posts on that account under «activo_fijo», and a credit note on the bill waits as on 1210', async () => {
    const doc = await answered(cfdi(25_000), '1220', 'gasto_vs_activo', 'activo_fijo');

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 4000.00/0.00', '1220 25000.00/0.00', '2110 0.00/29000.00']);
    expect(await billLines(doc.uuid)).toEqual(['1220 -']);
    await noteWaitsForTheAsset(doc.uuid);
  }, 120_000);

  it('the accumulated depreciation is not one: a line coded to 1290 still holds the CFDI', async () => {
    const doc = await answered(cfdi(25_000), '1290', 'gasto_vs_activo', 'activo_fijo');
    await expect(run(doc.id)).rejects.toMatchObject({
      messageKey: { key: 'error.CFDI_REQUIERE_DECISION.answer_entry_not_built', params: { account: '1210' } },
    });
    expect(await billLines(doc.uuid)).toEqual([]);
  }, 120_000);
});

describe('b) a CFDI with a discount, whose expense posts whole on the account of its role', () => {
  it('the line follows the entry to 6100, keeps the VAT destination of the account it was coded to, and the note credits 6100', async () => {
    await query(`UPDATE accounts SET iva_credit_destination = 'exempt_only' WHERE id = $1 AND entity_id = $2`, [f.cuentas['6120'], f.entityId]);
    const doc = await answered(cfdi(25_000, { discount: 1_000 }), '6120', 'gasto_vs_activo', 'gasto');

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 4000.00/0.00', '2110 0.00/29000.00', '6100 25000.00/0.00']);
    // LIVA art. 5o. fr. V goes by what the purchase is used for, which the coding said and the posting did not change.
    expect(await billLines(doc.uuid)).toEqual(['6100 exempt_only']);
    const note = await creditNote(doc.uuid);
    await note.posting;
    expect(await linesOf('je.reference = $2', note.uuid)).toEqual(['1135 0.00/320.00', '2110 2320.00/0.00', '6100 0.00/2000.00']);
  }, 120_000);

  it('coded to an account with no destination, the line does not take the one of the account it is posted on', async () => {
    await query(`UPDATE accounts SET iva_credit_destination = 'taxed_only' WHERE id = $1 AND entity_id = $2`, [f.cuentas['6100'], f.entityId]);
    const doc = await answered(cfdi(25_000, { discount: 1_000 }), '6200', 'gasto_vs_activo', 'gasto');
    await run(doc.id);
    // No destination reads as mixed: the VAT stays in the proportion of its month, not credited whole.
    expect(await billLines(doc.uuid)).toEqual(['6100 mixed']);
    await query(`UPDATE accounts SET iva_credit_destination = NULL WHERE id = $1 AND entity_id = $2`, [f.cuentas['6100'], f.entityId]);
  }, 120_000);

  it('answered «activo_fijo», the line follows the entry to 1210 and the note waits', async () => {
    const doc = await answered(cfdi(25_000, { discount: 1_000 }), '6100', 'gasto_vs_activo', 'activo_fijo');

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['1135 4000.00/0.00', '1210 25000.00/0.00', '2110 0.00/29000.00']);
    expect(await billLines(doc.uuid)).toEqual(['1210 -']);
    await noteWaitsForTheAsset(doc.uuid);
  }, 120_000);
});

describe('c) a CFDI answered «no_deducible»', () => {
  it('the line follows the entry to 6900, the note credits 6900, and the vendor history does not learn 6900', async () => {
    // A vendor and a description of its own: this bill is all the history the next one can read.
    const own = { what: 'Traslado de mobiliario entre sucursales', rfc: 'CON850101AB3' };
    const doc = await answered(cfdi(5_000, { cash: true, ...own }), '6100', 'efectivo_no_deducible', 'no_deducible');

    expect((await run(doc.id)).bill).toBeDefined();
    expect(await entryOf(doc.id)).toEqual(['2110 0.00/5800.00', '6900 5800.00/0.00']);
    expect(await billLines(doc.uuid)).toEqual(['6900 -']);

    const note = await creditNote(doc.uuid, own.rfc);
    await note.posting;
    const posted = await linesOf('je.reference = $2', note.uuid);
    expect(posted).toContain('2110 2320.00/0.00');
    expect(posted.map((line) => line.split(' ')[0])).toContain('6900');
    expect(posted.map((line) => line.split(' ')[0])).not.toContain('6100');

    // The answer was about that CFDI alone: the next one of the vendor is not suggested the non-deductible account.
    const next = await service.processXMLUpload(f.entityId, cfdi(1_000, own), 'api', f.userId);
    const lines = next.preRegistration.lines as Array<{ suggested_account_id?: string | null }>;
    expect(lines).toHaveLength(1);
    expect(lines[0].suggested_account_id).not.toBe(f.cuentas['6900']);
  }, 120_000);
});
