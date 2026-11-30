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
// MNE-001-894 (#1073), part 1 of 2 · A RECEIVED CFDI IN ANOTHER CURRENCY IS
// REFUSED AT EVERY DOOR THAT POSTS IT.
//
// Measured before, on develop d8f88c5f: a received CFDI in USD at 18.50,
// 1,000.00 + 160.00 of IVA = 1,160.00, PPD, was posted at face value as pesos
// by `bill inbox run`, the REST routes, the upload's auto mode and the approval
// of its draft: DR 6100 1,000.00 / DR 1135 160.00 / CR 2110 1,160.00, where the
// books owe 18,500.00 / 2,960.00 / 21,460.00 (NIF B-15). Its warning said the
// amounts were «recorded in the functional currency».
//
// Now each of those doors refuses it by key, naming the currency and the
// CFDI's rate, and writes no bill, no entry and no vendor. Posting it converted
// is part 2. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const KEY = 'error.CFDI_REQUIERE_DECISION.received_foreign_currency';
const REFUSAL = { code: 'CFDI_REQUIERE_DECISION', messageKey: { key: KEY, params: { currency: 'USD', rate: '18.5', functional: 'MXN', stated: 'yes' } } };

/** The golden received service as a PPD of 1,000.00 + 160.00 = 1,160.00, in `currency` (USD at 18.50 by default; `USD, no rate` carries no TipoCambio). */
function cfdi(currency: 'USD' | 'MXN' | 'USD, no rate' = 'USD'): string {
  return GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"')
    .replace('Moneda="MXN"', currency === 'USD' ? 'Moneda="USD" TipoCambio="18.50"' : `Moneda="${currency.slice(0, 3)}"`)
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="1000.00" Total="1160.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="1000.00" Importe="1000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="160.00"')
    .replace('Base="3500.00"', 'Base="1000.00"')
    .replace('Importe="560.00"', 'Importe="160.00"')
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
  return { id, uuid: /UUID="([^"]+)"/.exec(xml)![1] };
}
const rowOf = async (id: string) => (await query<Record<string, unknown>>(
  `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];

/** Everything a posted bill would leave behind: the documents, the ledger and the vendor catalog. */
const written = async () => (await query<Record<string, string>>(
  `SELECT (SELECT count(*) FROM bills WHERE entity_id = $1)::text AS bills,
          (SELECT count(*) FROM bill_lines l JOIN bills b ON b.id = l.bill_id WHERE b.entity_id = $1)::text AS bill_lines,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
          (SELECT count(*) FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id WHERE je.entity_id = $1)::text AS entry_lines,
          (SELECT count(*) FROM vendors WHERE entity_id = $1)::text AS vendors,
          (SELECT COALESCE(sum(ab.debit_total), 0) FROM account_balances ab JOIN accounts a ON a.id = ab.account_id WHERE a.entity_id = $1)::text AS debits`,
  [f.entityId])).rows[0];

/** The entry of the bill a pre-registration became, as `code debit/credit`. */
async function entryOf(id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code COLLATE "C"`,
    [id, f.entityId]
  );
  return rows.map((r) => r.line);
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

beforeAll(async () => {
  f = await crearInquilino('MNE-001-894 received CFDI in USD');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-894', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), f.entityId, f.userId]
  );
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-894', tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email };
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('USD at 18.50, 1,000.00 + 160.00 of IVA, PPD: every door that posts a received CFDI refuses it', () => {
  it('`bill inbox run` names the currency and the rate, writes nothing, and the CFDI waits in the inbox with that reason', async () => {
    const doc = await upload(cfdi());
    const before = await written();

    const held = await cli('bill', 'inbox', 'run', doc.id, '--yes');
    expect(held.exitCode).toBe(11);
    expect(held.out + held.err).toMatch(/USD.*18\.5.*MXN/s);
    expect(await written()).toEqual(before);

    expect(await rowOf(doc.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null, journal_entry_id: null });
    expect(String((await rowOf(doc.id)).error_message)).toMatch(/in USD at an exchange rate of 18\.5 and the books are kept in MXN/);
    // What `cfdi explain <uuid>` reads: the trail holds the CFDI on a decision that names both.
    const trail = await getClassificationTrail(f.entityId, doc.uuid);
    expect(trail.status).toBe('pending');
    expect(trail.decisions).toMatchObject([{ id: 'received_foreign_currency', severity: 'blocking', options: [] }]);
    expect((trail.decisions as Array<{ question: string }>)[0].question).toMatch(/USD.*18\.5.*MXN/);

    // `bill inbox answer` has no answer to give yet: the rate is the firm's choice, which part 2 puts in the panel.
    const answered = await cli('bill', 'inbox', 'answer', doc.id, 'received_foreign_currency', 'document_rate');
    expect(answered.exitCode).toBe(4);
    expect(answered.err).toContain('The decision "received_foreign_currency" is not answered for one CFDI');
    expect((await getClassificationTrail(f.entityId, doc.uuid)).decisions).toMatchObject([{ id: 'received_foreign_currency' }]);
    expect(((await getClassificationTrail(f.entityId, doc.uuid)).decisions as Array<{ answer?: string }>)[0].answer).toBeUndefined();
    await expect(service.processToAccounting(await rowOf(doc.id), f.userId)).rejects.toMatchObject(REFUSAL);
    expect(await written()).toEqual(before);
  }, 120_000);

  it('a CFDI in USD that carries no TipoCambio is refused saying it states no exchange rate, never «exchange rate of 1»', async () => {
    const doc = await upload(cfdi('USD, no rate'));
    const before = await written();
    const refused = (await service.processToAccounting(await rowOf(doc.id), f.userId).catch((e: unknown) => e)) as Error;
    expect(refused).toMatchObject({ code: 'CFDI_REQUIERE_DECISION', messageKey: { key: KEY, params: { currency: 'USD', functional: 'MXN', stated: 'no' } } });
    expect(refused.message).toMatch(/^This received CFDI is in USD and states no exchange rate \(TipoCambio\), and the books are kept in MXN\./);
    expect(await written()).toEqual(before);

    const row = await rowOf(doc.id);
    expect(row).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });
    const question = ((await getClassificationTrail(f.entityId, doc.uuid)).decisions as Array<{ question: string }>)[0].question;
    expect(question).toMatch(/^CFDI in USD that states no exchange rate \(TipoCambio\), and the books are kept in MXN\./);
    expect(String(row.error_message) + question).not.toMatch(/exchange rate of 1\b/);
  }, 120_000);

  it('the REST routes, one by one and in bulk, answer 422 and the item error in the reader\'s language, and write nothing', async () => {
    const [one, two] = [await upload(cfdi()), await upload(cfdi())];
    const before = await written();
    const s = await levantar([['/v1', xmlIngestionRouter]], sesionDe(f));
    try {
      const single = await pedir(s, 'POST', `/v1/pre-registrations/${one.id}/process`, {}, { 'accept-language': 'es' });
      expect(single.status).toBe(422);
      const error = (single.body as { errors: Array<{ code: string; message: string }> }).errors[0];
      expect(error.code).toBe('CFDI_REQUIERE_DECISION');
      expect(error.message).toMatch(/en USD con tipo de cambio 18\.5 y los libros se llevan en MXN/);

      const bulk = await pedir(s, 'POST', '/v1/pre-registrations/bulk', { action: 'process', ids: [one.id, two.id] });
      const results = (bulk.body as { data: { results: Array<{ id: string; status: string; error?: string }> } }).data.results;
      expect(results.map((r) => r.status)).toEqual(['error', 'error']);
      expect(results[1].error).toMatch(/USD.*18\.5/);
    } finally {
      await s.cerrar();
    }
    expect(await written()).toEqual(before);
    expect(await rowOf(two.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });
  }, 120_000);

  it('the approval of its draft is refused and rolled back: the draft stays pending and nothing is posted', async () => {
    const doc = await upload(cfdi());
    const { id: draftId } = await createDraft(ctx, {
      payload: {
        entry_date: '2026-08-10', description: 'Servicio de limpieza GA101', reference: 'GA101',
        lines: [
          { account_code: '6100', debit: 1000 },
          { account_code: '1135', debit: 160 },
          { account_code: '2110', credit: 1160 },
        ],
      },
      confidence: 0.99, reasoning: 'synthetic', model: 'fake', preRegistrationId: doc.id,
    });
    const before = await written();
    const draft = await getDraft(ctx, draftId);
    await expect(
      approveDraft(ctx, draftId, reviewer, undefined, canonicalDraftHash(draft!.payload, draft!.origin))
    ).rejects.toMatchObject(REFUSAL);
    expect(await written()).toEqual(before);
    expect((await getDraft(ctx, draftId))!.status).toBe('pending_review');
    expect(await rowOf(doc.id)).toMatchObject({ status: 'ready', bill_id: null });
  }, 120_000);

  it('a firm rule that sets auto mode does not post it on upload, nor does the retry of that upload', async () => {
    const created = await cli(
      'bill', 'rule', 'create', '--name', 'Limpieza en automático',
      '--when', 'emisor_rfc equals LIM040404LM8', '--then', 'set_account=6100', '--then', 'set_processing_mode=auto', '--json'
    );
    expect(created.exitCode ?? 0, created.err).toBe(0);
    const before = await written();

    const up = await service.processXMLUpload(f.entityId, cfdi(), 'api', f.userId);
    expect(up.autoProcessed).toBe(false);
    expect(await written()).toEqual(before);
    const parked = await rowOf(up.preRegistration.id as string);
    expect(parked).toMatchObject({ processing_mode: 'auto', status: 'draft', validation_status: 'needs_review', bill_id: null });

    const again = await service.reprocessXmlDocument(f.entityId, up.xmlDocument.id as string, f.userId);
    expect(again?.autoProcessed).toBe(false);
    expect(await written()).toEqual(before);

    // The same rule still posts the vendor's CFDI in pesos by itself, as before: 1,000.00 + 160.00 parked in 1135.
    const domestic = await service.processXMLUpload(f.entityId, cfdi('MXN'), 'api', f.userId);
    expect(domestic.autoProcessed).toBe(true);
    expect(await entryOf(domestic.preRegistration.id as string)).toEqual(['1135 160.00/0.00', '2110 0.00/1160.00', '6100 1000.00/0.00']);
  }, 120_000);
});
