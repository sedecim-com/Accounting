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
// MNE-001-999 (#1073) · A RECEIVED INVOICE THAT SUBSTITUTES ANOTHER (TipoRelacion
// 04) OR APPLIES AN ADVANCE (07) DOES NOT POST THE PURCHASE TWICE.
//
// Measured before, on fa3aeb80 (MNE-001-894 part 2 over develop c8dcadac): a
// vendor's invoice of 1,000.00 + 160.00 of IVA = 1,160.00, PPD, is posted; the
// vendor cancels it and issues its substitute, the same 1,160.00 with a
// CfdiRelacionados node 04 naming the first. `bill inbox run`, the REST routes
// and the approval of its draft posted the substitute as a second purchase:
// 6100 2,000.00, 1135 320.00 and 2110 2,320.00, where the firm bought
// 1,000.00 and owes 1,160.00. One with a node 07 naming an advance posted
// whole, and the advance stayed unapplied.
//
// Now each of those doors holds both by key and writes nothing. The 04 names
// the bill it substitutes and `bill void`; once that bill is void the same run
// posts it and the books end at 1,000.00 / 160.00 / 1,160.00. The 07 names the
// advance and waits for the door of MNE-001-898. Figures by hand. Synthetic
// data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const SUBSTITUTES = 'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill';
const ADVANCE = 'error.CFDI_REQUIERE_DECISION.received_applies_advance';

/** The golden received service as a PPD of 1,000.00 + 160.00 = 1,160.00 in pesos, with one CfdiRelacionados node per pair. */
function cfdi(...relations: Array<[type: string, ...uuids: string[]]>): string {
  const nodes = relations
    .map(([type, ...uuids]) =>
      `<cfdi:CfdiRelacionados TipoRelacion="${type}">${uuids.map((u) => `<cfdi:CfdiRelacionado UUID="${u}"/>`).join('')}</cfdi:CfdiRelacionados>`)
    .join('\n  ');
  return GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="1000.00" Total="1160.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="1000.00" Importe="1000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="160.00"')
    .replace('Base="3500.00"', 'Base="1000.00"')
    .replace('Importe="560.00"', 'Importe="160.00"')
    .replace('<cfdi:Emisor ', `${nodes}\n  <cfdi:Emisor `)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
}

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;

/** Uploads the CFDI of a vendor already in the catalog, ready, with 6100 as its default account. */
async function upload(xml: string): Promise<{ id: string; uuid: string }> {
  const up = await service.processXMLUpload(f.entityId, xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return { id, uuid: /<tfd:TimbreFiscalDigital[^>]* UUID="([^"]+)"/.exec(xml)![1] };
}
const rowOf = async (id: string) => (await query<Record<string, unknown>>(
  `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];
const billNumberOf = async (id: string) => (await query<{ bill_number: string }>(
  `SELECT b.bill_number FROM bills b JOIN pre_registrations pr ON pr.bill_id = b.id WHERE pr.id = $1 AND pr.entity_id = $2`,
  [id, f.entityId])).rows[0].bill_number;

/** Everything a posted bill would leave behind: the documents, the ledger and the vendor catalog. */
const written = async () => (await query<Record<string, string>>(
  `SELECT (SELECT count(*) FROM bills WHERE entity_id = $1)::text AS bills,
          (SELECT count(*) FROM bill_lines l JOIN bills b ON b.id = l.bill_id WHERE b.entity_id = $1)::text AS bill_lines,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
          (SELECT count(*) FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id WHERE je.entity_id = $1)::text AS entry_lines,
          (SELECT count(*) FROM vendors WHERE entity_id = $1)::text AS vendors`,
  [f.entityId])).rows[0];

/** What the ledger says of the purchase: the expense, the parked IVA and the payable, each as debits less credits. */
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

/** The first invoice of the case, posted by the inbox: 1,000.00 of expense, 160.00 parked, 1,160.00 owed. */
async function postedOriginal(): Promise<{ id: string; uuid: string; number: string }> {
  const doc = await upload(cfdi());
  await service.processToAccounting(await rowOf(doc.id), f.userId);
  return { ...doc, number: await billNumberOf(doc.id) };
}

let original: { id: string; uuid: string; number: string };

beforeAll(async () => {
  f = await crearInquilino('MNE-001-999 received relations', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-999', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-999', tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email };
  original = await postedOriginal();
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

const ONE_PURCHASE = { '6100': '1000.00', '1135': '160.00', '2110': '-1160.00' };

describe('TipoRelacion 04 naming a bill of 1,160.00 that is still live: every door holds the substitute', () => {
  it('`bill inbox run` names the bill it substitutes and `bill void`, writes nothing, and the CFDI waits with that reason', async () => {
    expect(await books()).toEqual(ONE_PURCHASE);
    // The UUID in lower case, as some vendors write it: the bill keeps it in upper case.
    const doc = await upload(cfdi(['04', original.uuid.toLowerCase()]));
    const before = await written();

    const held = await cli('bill', 'inbox', 'run', doc.id, '--yes');
    // The purchase stays in the books once: before, this run left 2,000.00 / 320.00 / 2,320.00.
    expect(await books()).toEqual(ONE_PURCHASE);
    expect(held.exitCode).toBe(11);
    expect(held.out + held.err).toContain(original.number);
    expect(held.out + held.err).toContain(`mnemosine bill void ${original.number} --reason`);
    expect(await written()).toEqual(before);

    const row = await rowOf(doc.id);
    expect(row).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null, journal_entry_id: null });
    expect(String(row.error_message)).toContain(`substitutes (TipoRelacion 04) CFDI ${original.uuid}`);
    // What `cfdi explain <uuid>` reads: the trail holds the CFDI on a decision that names the bill.
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    expect(trail.status).toBe('pending');
    expect(trail.decisions).toMatchObject([{ id: 'received_substitutes_live_bill', severity: 'blocking', options: [] }]);
    expect((trail.decisions as Array<{ question: string }>)[0].question).toContain(original.number);

    // No answer releases it: the bill it substitutes is voided, or the CFDI is rejected.
    const answered = await cli('bill', 'inbox', 'answer', doc.id, 'received_substitutes_live_bill', 'post');
    expect(answered.exitCode).toBe(4);
    expect(answered.err).toContain('The decision "received_substitutes_live_bill" is not answered for one CFDI');
    await expect(service.processToAccounting(await rowOf(doc.id), f.userId)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: { key: SUBSTITUTES, params: { uuid: doc.uuid, substituted: original.uuid, bill: original.number } },
    });
    expect(await written()).toEqual(before);
  }, 120_000);

  it('a second node does not hide the 04: nodes 02 and 04 are held the same way', async () => {
    const doc = await upload(cfdi(['02', uuidv4().toUpperCase()], ['04', original.uuid]));
    const before = await written();
    await expect(service.processToAccounting(await rowOf(doc.id), f.userId)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION', messageKey: { key: SUBSTITUTES, params: { bill: original.number } },
    });
    expect(await written()).toEqual(before);
  }, 120_000);

  it('the REST routes, one by one and in bulk, answer 422 and the item error in the reader\'s language, and write nothing', async () => {
    const [one, two] = [await upload(cfdi(['04', original.uuid])), await upload(cfdi(['04', original.uuid]))];
    const before = await written();
    const s = await levantar([['/v1', xmlIngestionRouter]], sesionDe(f));
    try {
      const single = await pedir(s, 'POST', `/v1/pre-registrations/${one.id}/process`, {}, { 'accept-language': 'es' });
      expect(single.status).toBe(422);
      const error = (single.body as { errors: Array<{ code: string; message: string }> }).errors[0];
      expect(error.code).toBe('CFDI_REQUIERE_DECISION');
      expect(error.message).toContain(`sustituye (TipoRelacion 04) al CFDI ${original.uuid}`);
      expect(error.message).toContain(original.number);

      const bulk = await pedir(s, 'POST', '/v1/pre-registrations/bulk', { action: 'process', ids: [one.id, two.id] });
      const results = (bulk.body as { data: { results: Array<{ id: string; status: string; error?: string }> } }).data.results;
      expect(results.map((r) => r.status)).toEqual(['error', 'error']);
      expect(results[1].error).toContain(original.number);
    } finally {
      await s.cerrar();
    }
    expect(await written()).toEqual(before);
    expect(await rowOf(two.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });
  }, 120_000);

  it('the approval of its draft is refused and rolled back: the draft stays pending and nothing is posted', async () => {
    const doc = await upload(cfdi(['04', original.uuid]));
    const draft = await draftOf(doc.id);
    const before = await written();
    await expect(draft.approve()).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION', messageKey: { key: SUBSTITUTES, params: { uuid: doc.uuid, bill: original.number } },
    });
    expect(await written()).toEqual(before);
    expect((await getDraft(ctx, draft.id))!.status).toBe('pending_review');
    expect(await rowOf(doc.id)).toMatchObject({ status: 'ready', bill_id: null });
    expect(await books()).toEqual(ONE_PURCHASE);
  }, 120_000);

  it('a firm rule that sets auto mode does not post it on upload, nor on its retry (`ingest --retry`)', async () => {
    const created = await cli(
      'bill', 'rule', 'create', '--name', 'Limpieza en automático',
      '--when', 'emisor_rfc equals LIM040404LM8', '--then', 'set_account=6100', '--then', 'set_processing_mode=auto', '--json'
    );
    expect(created.exitCode ?? 0, created.err).toBe(0);
    const before = await written();
    try {
      const up = await service.processXMLUpload(f.entityId, cfdi(['04', original.uuid]), 'api', f.userId);
      expect(up.autoProcessed).toBe(false);
      expect(await written()).toEqual(before);
      expect(await rowOf(up.preRegistration.id as string)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });

      const again = await service.reprocessXmlDocument(f.entityId, up.xmlDocument.id as string, f.userId);
      expect(again?.autoProcessed).toBe(false);
      expect(await written()).toEqual(before);
      expect(String((await rowOf(up.preRegistration.id as string)).error_message)).toContain(original.number);
    } finally {
      await query(`UPDATE processing_rules SET is_active = false WHERE entity_id = $1`, [f.entityId]);
    }
  }, 120_000);
});

describe('TipoRelacion 04 with nothing live behind it: the substitute is the purchase', () => {
  it('a 04 that names a CFDI the books never had is posted: 1,000.00 / 160.00 / 1,160.00 more', async () => {
    const doc = await upload(cfdi(['04', uuidv4().toUpperCase()]));
    expect((await cli('bill', 'inbox', 'run', doc.id, '--yes')).exitCode ?? 0).toBe(0);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'completed' });
    // Two purchases now, each once: 2 × 1,000.00, 2 × 160.00, 2 × 1,160.00.
    expect(await books()).toEqual({ '6100': '2000.00', '1135': '320.00', '2110': '-2320.00' });
  }, 120_000);

  it('once the substituted bill is void, the same run posts the substitute and the books carry the purchase once', async () => {
    const doc = await upload(cfdi(['04', original.uuid]));
    expect((await cli('bill', 'inbox', 'run', doc.id, '--yes')).exitCode).toBe(11);

    const voided = await cli('bill', 'void', original.number, '--reason', 'Cancelled by the vendor and substituted', '--yes');
    expect(voided.exitCode ?? 0, voided.err).toBe(0);
    // The mirror took the first purchase out: only the unrelated one of the case above is left.
    expect(await books()).toEqual(ONE_PURCHASE);

    const posted = await cli('bill', 'inbox', 'run', doc.id, '--yes');
    expect(posted.exitCode ?? 0, posted.err).toBe(0);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'completed' });
    // 1,000.00 + 1,000.00 − 1,000.00 + 1,000.00 = 2,000.00: the unrelated purchase and the substitute.
    expect(await books()).toEqual({ '6100': '2000.00', '1135': '320.00', '2110': '-2320.00' });
    expect((await getClassificationTrail(f.entityId, doc.uuid)).status).toBe('posted');
  }, 120_000);
});

describe('TipoRelacion 07, the application of an advance: every door holds the invoice', () => {
  const advance = uuidv4().toUpperCase();

  it('`bill inbox run` names the advance, writes nothing, and no answer releases it', async () => {
    const doc = await upload(cfdi(['07', advance]));
    const before = await written();
    const booked = await books();

    const held = await cli('bill', 'inbox', 'run', doc.id, '--yes');
    expect(held.exitCode).toBe(11);
    expect(held.out + held.err).toContain(`applies an advance (TipoRelacion 07) of CFDI ${advance}`);
    expect(await written()).toEqual(before);
    expect(await books()).toEqual(booked);

    const row = await rowOf(doc.id);
    expect(row).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null, journal_entry_id: null });
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    expect(trail.status).toBe('pending');
    expect(trail.decisions).toMatchObject([{ id: 'received_applies_advance', severity: 'blocking', options: [] }]);
    expect((trail.decisions as Array<{ question: string }>)[0].question).toContain(advance);

    const answered = await cli('bill', 'inbox', 'answer', doc.id, 'received_applies_advance', 'post');
    expect(answered.exitCode).toBe(4);
    await expect(service.processToAccounting(await rowOf(doc.id), f.userId)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION', messageKey: { key: ADVANCE, params: { uuid: doc.uuid, advances: advance } },
    });
    expect(await written()).toEqual(before);
  }, 120_000);

  it('the REST route answers 422 in the reader\'s language, and the approval of its draft is refused and rolled back', async () => {
    const doc = await upload(cfdi(['07', advance]));
    const before = await written();
    const s = await levantar([['/v1', xmlIngestionRouter]], sesionDe(f));
    try {
      const single = await pedir(s, 'POST', `/v1/pre-registrations/${doc.id}/process`, {}, { 'accept-language': 'es' });
      expect(single.status).toBe(422);
      expect((single.body as { errors: Array<{ message: string }> }).errors[0].message)
        .toContain(`aplica un anticipo (TipoRelacion 07) del CFDI ${advance}`);
    } finally {
      await s.cerrar();
    }
    await query(`UPDATE pre_registrations SET status = 'ready' WHERE id = $1 AND entity_id = $2`, [doc.id, f.entityId]);
    const draft = await draftOf(doc.id);
    await expect(draft.approve()).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION', messageKey: { key: ADVANCE } });
    expect(await written()).toEqual(before);
    expect((await getDraft(ctx, draft.id))!.status).toBe('pending_review');
  }, 120_000);

  it('an invoice with neither relation, and one with a node 02, post as before', async () => {
    const before = await books();
    const doc = await upload(cfdi(['02', original.uuid]));
    expect((await cli('bill', 'inbox', 'run', doc.id, '--yes')).exitCode ?? 0).toBe(0);
    const draft = await draftOf((await upload(cfdi())).id);
    await draft.approve();
    // Two more purchases of 1,000.00 + 160.00.
    expect(await books()).toEqual({
      '6100': (Number(before['6100']) + 2000).toFixed(2),
      '1135': (Number(before['1135']) + 320).toFixed(2),
      '2110': (Number(before['2110']) - 2320).toFixed(2),
    });
  }, 120_000);
});
