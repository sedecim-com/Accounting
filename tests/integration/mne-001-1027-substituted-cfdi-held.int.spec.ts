import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import xmlIngestionRouter from '../../src/api/rest/routes/xml-ingestion.js';
import { registerBillCommand } from '../../src/cli/bill-command.js';

// ============================================================
// MNE-001-1027 (#1073) · A RECEIVED CFDI THAT ANOTHER SUBSTITUTES (TipoRelacion
// 04) AND IS STILL UNPOSTED IN THE INBOX IS HELD: IT IS NOT A SECOND PURCHASE.
//
// Measured before, on develop e9813df2 (MNE-001-999 merged): two invoices of
// the same vendor wait in the inbox, each 1,000.00 + 160.00 of IVA = 1,160.00,
// PPD; the second carries a CfdiRelacionados node 04 naming the first. Run the
// substitute and it posts (999: nothing live behind it); run the original and
// it posts too: 6100 2,000.00, 1135 320.00, 2110 2,320.00, where the firm
// bought 1,000.00 and owes 1,160.00. The SAT cancels the original (motivo 01),
// so the books kept a purchase of a cancelled CFDI.
//
// Now every door that would post the original holds it by key, naming the
// UUID that substitutes it, and writes nothing: `bill inbox run`, the REST
// routes one by one and in bulk, the approval of its draft, a firm rule in
// auto mode on upload and its retry. It waits until a person decides: reject
// it, or reject the substitute and run it again. Figures by hand. Synthetic
// data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const SUBSTITUTED = 'error.CFDI_REQUIERE_DECISION.received_substituted_by';
const VENDOR_RFC = 'LIM040404LM8';

/** The golden received service as a PPD of 1,000.00 + 160.00 = 1,160.00 in pesos, with one CfdiRelacionados node per pair. */
function cfdi(relations: Array<[type: string, ...uuids: string[]]> = [], issuer = VENDOR_RFC): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  const nodes = relations
    .map(([type, ...uuids]) =>
      `<cfdi:CfdiRelacionados TipoRelacion="${type}">${uuids.map((u) => `<cfdi:CfdiRelacionado UUID="${u}"/>`).join('')}</cfdi:CfdiRelacionados>`)
    .join('\n  ');
  const xml = GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="1000.00" Total="1160.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="1000.00" Importe="1000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="160.00"')
    .replace('Base="3500.00"', 'Base="1000.00"')
    .replace('Importe="560.00"', 'Importe="160.00"')
    .replace('<cfdi:Emisor ', `${nodes}\n  <cfdi:Emisor `)
    .replace(`Rfc="${VENDOR_RFC}"`, `Rfc="${issuer}"`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuid}"`);
  return { xml, uuid };
}

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;

/** Uploads a CFDI, ready, with 6100 as its default account. */
async function upload(doc: { xml: string; uuid: string }): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, doc.xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, uuid: doc.uuid };
}

/** The case: the original and, from the same vendor, its substitute with a node 04 naming it, both waiting in the inbox. */
async function pair(): Promise<{ original: { id: string; uuid: string }; substitute: { id: string; uuid: string } }> {
  const first = cfdi();
  const original = await upload(first);
  const substitute = await upload(cfdi([['04', first.uuid.toLowerCase()]]));
  return { original, substitute };
}

const rowOf = async (id: string) => (await query<Record<string, unknown>>(
  `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];

/** Everything a posted bill would leave behind: the documents, the ledger and the vendor catalog. */
const written = async () => (await query<Record<string, string>>(
  `SELECT (SELECT count(*) FROM bills WHERE entity_id = $1)::text AS bills,
          (SELECT count(*) FROM bill_lines l JOIN bills b ON b.id = l.bill_id WHERE b.entity_id = $1)::text AS bill_lines,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
          (SELECT count(*) FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id WHERE je.entity_id = $1)::text AS entry_lines,
          (SELECT count(*) FROM vendors WHERE entity_id = $1)::text AS vendors`,
  [f.entityId])).rows[0];

/** What the ledger says of the purchases: the expense, the parked IVA and the payable, each as debits less credits. */
async function books(): Promise<Record<string, string>> {
  const { rows } = await query<{ code: string; net: string }>(
    `SELECT a.code, COALESCE(sum(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS net
       FROM accounts a
       LEFT JOIN journal_entry_lines l ON l.account_id = a.id
       LEFT JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
      WHERE a.entity_id = $1 AND a.code IN ('6100', '1135', '2110') AND (l.id IS NULL OR je.id IS NOT NULL)
      GROUP BY a.code`,
    [f.entityId]
  );
  return Object.fromEntries(['6100', '1135', '2110'].map((code) => [code, rows.find((r) => r.code === code)?.net ?? '0.00']));
}

/** The books after `n` purchases of 1,000.00 + 160.00 = 1,160.00 each. */
const purchases = (n: number) => ({
  '6100': (1000 * n).toFixed(2), '1135': (160 * n).toFixed(2), '2110': (-1160 * n).toFixed(2),
});

async function cli(...argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  const program = new Command('mnemosine').exitOverride();
  let exitCode: number | undefined;
  const same = (s: string) => s;
  const err: string[] = [];
  const deps = {
    palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
    shutdown: (c: number) => { exitCode = c; },
    reportError: (e: unknown) => { err.push((e as Error).message); },
    confirm: () => Promise.resolve(true),
  };
  registerBillCommand(program, deps);
  const out: string[] = [];
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    await program.parseAsync(['node', 'mnemosine', ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

/** A draft bound to the CFDI with the entry its figures ask for: 1,000.00 + 160.00 against 1,160.00. */
async function draftOf(preRegistrationId: string): Promise<{ id: string; approve: () => Promise<unknown> }> {
  const { id } = await createDraft(ctx, {
    payload: {
      entry_date: '2026-08-10', description: 'Servicio de limpieza GA101', reference: 'GA101',
      lines: [
        { account_code: '6100', debit: 1000 },
        { account_code: '1135', debit: 160 },
        { account_code: '2110', credit: 1160 },
      ],
    },
    confidence: 0.99, reasoning: 'synthetic', model: 'fake', preRegistrationId,
  });
  const draft = await getDraft(ctx, id);
  return { id, approve: () => approveDraft(ctx, id, reviewer, undefined, canonicalDraftHash(draft!.payload, draft!.origin)) };
}

const run = async (id: string) => (await cli('bill', 'inbox', 'run', id, '--yes')).exitCode ?? 0;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1027 substituted CFDI held');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1027', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [uuidv4(), f.entityId, VENDOR_RFC, f.userId]
  );
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-1027', tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email };
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('two invoices of 1,160.00 in the inbox, the second substituting the first: the purchase is posted once', () => {
  it('the substitute posts; `bill inbox run` of the original names its substitute, writes nothing, and no answer releases it', async () => {
    const { original, substitute } = await pair();
    // MNE-001-999: nothing live behind the node 04, so the substitute is the purchase.
    expect(await run(substitute.id)).toBe(0);
    expect(await books()).toEqual(purchases(1));
    const before = await written();

    const held = await cli('bill', 'inbox', 'run', original.id, '--yes');
    // Before, this run posted the original too: 2,000.00 / 320.00 / 2,320.00.
    expect(await books()).toEqual(purchases(1));
    expect(held.exitCode).toBe(11);
    expect(held.out + held.err).toContain(`was substituted (TipoRelacion 04) by CFDI ${substitute.uuid}`);
    expect(held.out + held.err).toContain(`mnemosine bill inbox run ${original.id} --action reject --reason`);
    expect(await written()).toEqual(before);

    const row = await rowOf(original.id);
    expect(row).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null, journal_entry_id: null });
    // What `cfdi explain <uuid>` reads: the trail holds the CFDI on a decision that names its substitute.
    const trail = await getClassificationTrail(f.entityId, original.uuid);
    expect(trail.status).toBe('pending');
    expect(trail.decisions).toMatchObject([{ id: 'received_substituted_by', severity: 'blocking', options: [] }]);
    expect((trail.decisions as Array<{ question: string }>)[0].question).toContain(substitute.uuid);

    const answered = await cli('bill', 'inbox', 'answer', original.id, 'received_substituted_by', 'post');
    expect(answered.exitCode).toBe(4);
    await expect(service.processToAccounting(await rowOf(original.id), f.userId)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: { key: SUBSTITUTED, params: { uuid: original.uuid, substitute: substitute.uuid, id: original.id } },
    });
    expect(await written()).toEqual(before);

    // The person decides: the original is rejected, and the books keep the one purchase.
    const rejected = await cli('bill', 'inbox', 'run', original.id, '--action', 'reject', '--reason', 'Cancelled and substituted', '--yes');
    expect(rejected.exitCode ?? 0, rejected.err).toBe(0);
    expect(await rowOf(original.id)).toMatchObject({ status: 'rejected', bill_id: null });
    expect(await books()).toEqual(purchases(1));
  }, 120_000);

  it('in the other order the original waits for its substitute, still unposted, and the substitute then posts alone', async () => {
    const { original, substitute } = await pair();
    const booked = await books();
    const before = await written();
    // Before, the original posted here and its substitute then waited on 999's hold: the cancelled CFDI stayed in the books.
    expect(await run(original.id)).toBe(11);
    expect(await written()).toEqual(before);
    expect(String((await rowOf(original.id)).error_message)).toContain(substitute.uuid);

    expect(await run(substitute.id)).toBe(0);
    // One purchase more: 1,000.00 / 160.00 / 1,160.00 over what the books held.
    expect(await books()).toEqual({
      '6100': (Number(booked['6100']) + 1000).toFixed(2),
      '1135': (Number(booked['1135']) + 160).toFixed(2),
      '2110': (Number(booked['2110']) - 1160).toFixed(2),
    });
    expect(await run(original.id)).toBe(11);
  }, 120_000);

  it('the REST routes, one by one and in bulk, answer 422 and the item error in the reader\'s language, and write nothing', async () => {
    const one = await pair();
    const two = await pair();
    const before = await written();
    const s = await levantar([['/v1', xmlIngestionRouter]], sesionDe(f));
    try {
      const single = await pedir(s, 'POST', `/v1/pre-registrations/${one.original.id}/process`, {}, { 'accept-language': 'es' });
      expect(single.status).toBe(422);
      const error = (single.body as { errors: Array<{ code: string; message: string }> }).errors[0];
      expect(error.code).toBe('CFDI_REQUIERE_DECISION');
      expect(error.message).toContain(`fue sustituido (TipoRelacion 04) por el CFDI ${one.substitute.uuid}`);

      const bulk = await pedir(s, 'POST', '/v1/pre-registrations/bulk', { action: 'process', ids: [one.original.id, two.original.id] });
      const results = (bulk.body as { data: { results: Array<{ id: string; status: string; error?: string }> } }).data.results;
      expect(results.map((r) => r.status)).toEqual(['error', 'error']);
      expect(results[1].error).toContain(two.substitute.uuid);
    } finally {
      await s.cerrar();
    }
    expect(await written()).toEqual(before);
    expect(await rowOf(two.original.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });
  }, 120_000);

  it('the approval of the original\'s draft is refused and rolled back: the draft stays pending and nothing is posted', async () => {
    const { original, substitute } = await pair();
    const draft = await draftOf(original.id);
    const before = await written();
    const booked = await books();
    await expect(draft.approve()).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION', messageKey: { key: SUBSTITUTED, params: { uuid: original.uuid, substitute: substitute.uuid } },
    });
    expect(await written()).toEqual(before);
    expect(await books()).toEqual(booked);
    expect((await getDraft(ctx, draft.id))!.status).toBe('pending_review');
    expect(await rowOf(original.id)).toMatchObject({ status: 'ready', bill_id: null });
  }, 120_000);

  it('a firm rule in auto mode does not post the original on upload, nor on its retry (`ingest --retry`)', async () => {
    const first = cfdi();
    const substitute = await upload(cfdi([['04', first.uuid]]));
    const created = await cli(
      'bill', 'rule', 'create', '--name', 'Limpieza en automático',
      '--when', `emisor_rfc equals ${VENDOR_RFC}`, '--then', 'set_account=6100', '--then', 'set_processing_mode=auto', '--json'
    );
    expect(created.exitCode ?? 0, created.err).toBe(0);
    const before = await written();
    try {
      const up = await service.processXMLUpload(f.entityId, first.xml, 'api', f.userId);
      expect(up.autoProcessed).toBe(false);
      expect(await written()).toEqual(before);
      expect(await rowOf(up.preRegistration.id as string)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });

      const again = await service.reprocessXmlDocument(f.entityId, up.xmlDocument.id as string, f.userId);
      expect(again?.autoProcessed).toBe(false);
      expect(await written()).toEqual(before);
      expect(String((await rowOf(up.preRegistration.id as string)).error_message)).toContain(substitute.uuid);
    } finally {
      await query(`UPDATE processing_rules SET is_active = false WHERE entity_id = $1`, [f.entityId]);
    }
  }, 120_000);
});

describe('what does not hold the original', () => {
  it('a substitute a person rejected releases it: the original then posts', async () => {
    const { original, substitute } = await pair();
    expect(await run(original.id)).toBe(11);
    const rejected = await cli('bill', 'inbox', 'run', substitute.id, '--action', 'reject', '--reason', 'Not ours', '--yes');
    expect(rejected.exitCode ?? 0, rejected.err).toBe(0);
    const booked = await books();
    expect(await run(original.id)).toBe(0);
    expect(await rowOf(original.id)).toMatchObject({ status: 'completed' });
    expect((await books())['2110']).toBe((Number(booked['2110']) - 1160).toFixed(2));
  }, 120_000);

  it('a node 02 naming it, and a node 04 from another issuer, are not its substitute: it posts', async () => {
    const first = cfdi();
    const original = await upload(first);
    await upload(cfdi([['02', first.uuid]]));
    await upload(cfdi([['04', first.uuid]], 'OTR050505OT5'));
    const booked = await books();
    expect(await run(original.id)).toBe(0);
    expect((await books())['6100']).toBe((Number(booked['6100']) + 1000).toFixed(2));
  }, 120_000);
});
