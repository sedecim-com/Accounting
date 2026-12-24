import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, bankAccountIn, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { anotherFirmRecords } from './helpers/another-firms-rates.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import xmlIngestionRouter from '../../src/api/rest/routes/xml-ingestion.js';
import { registerBillCommand } from '../../src/cli/bill-command.js';

// ============================================================
// MNE-001-894 (#1073) · A RECEIVED CFDI IN ANOTHER CURRENCY IS HELD AT EVERY
// DOOR THAT POSTS IT, OR POSTED CONVERTED AT THE RATE THE FIRM CHOSE.
//
// Measured before, on develop d8f88c5f: a received CFDI in USD at 18.50,
// 1,000.00 + 160.00 of IVA = 1,160.00, PPD, was posted at face value as pesos
// by `bill inbox run`, the REST routes, the upload's auto mode and the approval
// of its draft: DR 6100 1,000.00 / DR 1135 160.00 / CR 2110 1,160.00, where the
// books owe 18,500.00 / 2,960.00 / 21,460.00 (NIF B-15). Its warning said the
// amounts were «recorded in the functional currency».
//
// Part 1: each of those doors refuses it by key, naming the currency and the
// CFDI's rate, and writes no bill, no entry and no vendor. Part 2: the panel
// key `received_cfdi_exchange_rate` (default `hold`) lets the firm choose the
// CFDI's own rate or the published one, and each door then posts 18,500.00 /
// 2,960.00 / 21,460.00 with the four FX columns on every line (18.50 × 1,000.00,
// × 160.00, × 1,160.00). Figures by hand. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const KEY = 'error.CFDI_REQUIERE_DECISION.received_foreign_currency';
const REFUSAL = { code: 'CFDI_REQUIERE_DECISION', messageKey: { key: KEY, params: { currency: 'USD', rate: '18.5', functional: 'MXN', stated: 'yes' } } };

/**
 * The golden received service as a PPD of 1,000.00 + 160.00 = 1,160.00, in `currency` (USD at 18.50 by default;
 * `USD, no rate` carries no TipoCambio). `small` is 0.50 + 0.08 = 0.58 at `rate`, whose conversion leaves a cent.
 */
function cfdi(currency: 'USD' | 'MXN' | 'USD, no rate' = 'USD', small?: { rate: string }): string {
  const [subtotal, vat, total] = small ? ['0.50', '0.08', '0.58'] : ['1000.00', '160.00', '1160.00'];
  return GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"')
    .replace('Moneda="MXN"', currency === 'USD' ? `Moneda="USD" TipoCambio="${small?.rate ?? '18.50'}"` : `Moneda="${currency.slice(0, 3)}"`)
    .replace('SubTotal="3500.00" Total="4060.00"', `SubTotal="${subtotal}" Total="${total}"`)
    .replace('ValorUnitario="3500.00" Importe="3500.00"', `ValorUnitario="${subtotal}" Importe="${subtotal}"`)
    .replace('TotalImpuestosTrasladados="560.00"', `TotalImpuestosTrasladados="${vat}"`)
    .replace('Base="3500.00"', `Base="${subtotal}"`)
    .replace('Importe="560.00"', `Importe="${vat}"`)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
}

// The published-rate case writes a DOF rate, and `exchange_rates` is shared by the whole run: it is returned as it was found.
apartarCatalogos('exchange_rates');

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

/** The same entry with what each line keeps of its origin: `code currency foreign @ rate`; `-` on a line with none. */
async function originOf(id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2)
              || ' @ ' || trim(trailing '.' from trim(trailing '0' from l.exchange_rate::text)), '-') AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code COLLATE "C"`,
    [id, f.entityId]
  );
  return rows.map((r) => r.line);
}
const billOf = async (id: string) => (await query<Record<string, string>>(
  `SELECT b.id, b.currency_code AS currency, trim(trailing '.' from trim(trailing '0' from b.exchange_rate::text)) AS rate,
          b.total_amount::numeric(19,2)::text AS total, b.status
     FROM bills b JOIN pre_registrations pr ON pr.bill_id = b.id WHERE pr.id = $1 AND pr.entity_id = $2`, [id, f.entityId])).rows[0];
/** The firm's answer to `received_cfdi_exchange_rate`, for this entity; an earlier answer is reopened first, as the panel does. */
let answered = false;
async function answer(value: 'hold' | 'document_rate' | 'published_rate'): Promise<void> {
  const scope = { tenantId: f.tenantId, entityId: f.entityId };
  if (answered) await reopenPolicy(scope, 'received_cfdi_exchange_rate', 'it@example.test');
  await resolvePolicy(scope, 'received_cfdi_exchange_rate', value, reviewer.email, 'MNE-001-894');
  answered = true;
}
/** The firm rule that posts this vendor's CFDIs on upload: switched on only by the cases that measure it. */
const autoRule = (on: boolean) => query(`UPDATE processing_rules SET is_active = $2 WHERE entity_id = $1`, [f.entityId, on]);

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
    expect(trail.decisions).toMatchObject([{
      id: 'received_foreign_currency', severity: 'blocking', topic: 'received_cfdi_exchange_rate',
      options: [{ value: 'document_rate' }, { value: 'published_rate' }],
    }]);
    expect(String((await rowOf(doc.id)).error_message)).toContain('mnemosine pending define received_cfdi_exchange_rate document_rate');
    expect((trail.decisions as Array<{ question: string }>)[0].question).toMatch(/USD.*18\.5.*MXN/);

    // `bill inbox answer` takes no answer for it: the rate is the firm's choice, given in the panel for every such CFDI.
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
    expect(await originOf(domestic.preRegistration.id as string)).toEqual(['1135 -', '2110 -', '6100 -']);
    await autoRule(false);
  }, 120_000);
});

const CONVERTED = ['1135 2960.00/0.00', '2110 0.00/21460.00', '6100 18500.00/0.00'];
const ORIGIN = ['1135 USD 160.00 @ 18.5', '2110 USD 1160.00 @ 18.5', '6100 USD 1000.00 @ 18.5'];
const BILL = { currency: 'USD', rate: '18.5', total: '1160.00', status: 'posted' };

describe('received_cfdi_exchange_rate = document_rate: every door posts 18,500.00 / 2,960.00 / 21,460.00 with its origin', () => {
  beforeAll(() => answer('document_rate'));

  it('`bill inbox run`: the entry, its four FX columns on each line, the bill in USD at 18.5 and a notice that says so', async () => {
    const doc = await upload(cfdi());
    expect((await cli('bill', 'inbox', 'run', doc.id, '--yes')).exitCode ?? 0).toBe(0);
    expect(await entryOf(doc.id)).toEqual(CONVERTED);
    expect(await originOf(doc.id)).toEqual(ORIGIN);
    expect(await billOf(doc.id)).toMatchObject(BILL);
    const row = await rowOf(doc.id);
    expect(row.status).toBe('completed');
    expect((row.validation_warnings as string[]).join(' ')).toMatch(/posted converted to MXN at 18\.5 \(received_cfdi_exchange_rate = document_rate\)/);
  }, 120_000);

  it('the REST routes, one by one and in bulk', async () => {
    const [one, two] = [await upload(cfdi()), await upload(cfdi())];
    const s = await levantar([['/v1', xmlIngestionRouter]], sesionDe(f));
    try {
      expect((await pedir(s, 'POST', `/v1/pre-registrations/${one.id}/process`, {})).status).toBe(200);
      const bulk = await pedir(s, 'POST', '/v1/pre-registrations/bulk', { action: 'process', ids: [two.id] });
      expect((bulk.body as { data: { results: Array<{ status: string }> } }).data.results.map((r) => r.status)).toEqual(['success']);
    } finally {
      await s.cerrar();
    }
    for (const doc of [one, two]) {
      expect(await entryOf(doc.id)).toEqual(CONVERTED);
      expect(await originOf(doc.id)).toEqual(ORIGIN);
      expect(await billOf(doc.id)).toMatchObject(BILL);
    }
  }, 120_000);

  it('the approval of a draft written with the CFDI\'s own figures posts them converted; one that pays it from the bank is refused', async () => {
    const draftOf = async (id: string, credit: string, vat = '1135') => {
      const { id: draftId } = await createDraft(ctx, {
        payload: {
          entry_date: '2026-08-10', description: 'Servicio de limpieza GA101', reference: 'GA101',
          lines: [{ account_code: '6100', debit: 1000 }, { account_code: vat, debit: 160 }, { account_code: credit, credit: 1160 }],
        },
        confidence: 0.99, reasoning: 'synthetic', model: 'fake', preRegistrationId: id,
      });
      const draft = await getDraft(ctx, draftId);
      return () => approveDraft(ctx, draftId, reviewer, undefined, canonicalDraftHash(draft!.payload, draft!.origin));
    };
    const doc = await upload(cfdi());
    await (await draftOf(doc.id, '2110'))();
    expect(await entryOf(doc.id)).toEqual(CONVERTED);
    expect(await originOf(doc.id)).toEqual(ORIGIN);
    expect(await billOf(doc.id)).toMatchObject(BILL);

    const pue = await upload(cfdi().replace('FormaPago="99" MetodoPago="PPD"', 'FormaPago="03" MetodoPago="PUE"'));
    const before = await written();
    await expect((await draftOf(pue.id, '1111', '1130'))()).rejects.toMatchObject({
      messageKey: { key: 'error.CFDI_REQUIERE_DECISION.received_foreign_paid_draft', params: { currency: 'USD' } },
    });
    expect(await written()).toEqual(before);
  }, 120_000);

  it('the firm rule in auto mode posts it converted on upload, and so does the retry of an upload that was waiting', async () => {
    const waiting = await service.processXMLUpload(f.entityId, cfdi(), 'api', f.userId);
    expect(waiting.autoProcessed).toBe(false);
    await autoRule(true);
    const up = await service.processXMLUpload(f.entityId, cfdi(), 'api', f.userId);
    const again = await service.reprocessXmlDocument(f.entityId, waiting.xmlDocument.id as string, f.userId);
    await autoRule(false);
    expect([up.autoProcessed, again?.autoProcessed]).toEqual([true, true]);
    for (const id of [up.preRegistration.id as string, waiting.preRegistration.id as string]) {
      expect(await entryOf(id)).toEqual(CONVERTED);
      expect(await originOf(id)).toEqual(ORIGIN);
      expect(await billOf(id)).toMatchObject(BILL);
    }
  }, 120_000);

  it('a payment of the bill at 19.00 settles 21,460.00, releases the IVA parked at 18.50 as 3,040.00 creditable, and loses 500.00', async () => {
    const doc = await upload(cfdi());
    await service.processToAccounting(await rowOf(doc.id), f.userId);
    const bill = await billOf(doc.id);
    const paid = await recordVendorPayment({
      entityId: f.entityId, paymentAmount: '1160.00', paymentDate: new Date(Date.UTC(2026, 7, 20)), paymentMethod: 'spei',
      exchangeRate: '19', bankAccountId: await bankAccountIn(f),
      applications: [{ documentId: bill.id, amountApplied: '1160.00' }],
    }, f.userId);
    // By hand: the payable leaves at its own rate, 1,160.00 × 18.50 = 21,460.00; the bank at the payment's,
    // 1,160.00 × 19.00 = 22,040.00; the IVA leaves 1135 as it was parked, 160.00 × 18.50 = 2,960.00, and is
    // creditable at the payment's rate, 160.00 × 19.00 = 3,040.00. Exchange loss 580.00 − 80.00 = 500.00.
    const { rows } = await query<{ code: string; net: string }>(
      `SELECT a.code, sum(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::numeric(19,2)::text AS net
         FROM vendor_payments vp JOIN journal_entry_lines l ON l.journal_entry_id = vp.journal_entry_id
         JOIN accounts a ON a.id = l.account_id
        WHERE vp.id = $1 AND vp.entity_id = $2 GROUP BY a.code ORDER BY a.code COLLATE "C"`, [paid.paymentId, f.entityId]);
    const net = Object.fromEntries(rows.map((r) => [r.code, r.net]));
    expect(net).toEqual({ '1111': '-22040.00', '1130': '3040.00', '1135': '-2960.00', '2110': '21460.00', '6320': '500.00' });
  }, 120_000);

  it('0.50 + 0.08 at 18.45: 9.23 and 1.48 against 10.70, and the cent goes where fx_conversion_cent_difference says, under both its answers', async () => {
    const doc = await upload(cfdi('USD', { rate: '18.45' }));
    await service.processToAccounting(await rowOf(doc.id), f.userId);
    // 0.50 × 18.45 = 9.225 → 9.23; 0.08 × 18.45 = 1.476 → 1.48; 0.58 × 18.45 = 10.701 → 10.70: one cent of debits over.
    expect(await entryOf(doc.id)).toEqual(['1135 1.48/0.00', '2110 0.00/10.70', '4320 0.00/0.01', '6100 9.23/0.00']);
    expect(await originOf(doc.id)).toEqual(['1135 USD 0.08 @ 18.45', '2110 USD 0.58 @ 18.45', '4320 -', '6100 USD 0.50 @ 18.45']);

    // With `largest_line` the cent goes to the account of the CFDI's own largest line, the expense: never the tax, never the vendor.
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'fx_conversion_cent_difference', 'largest_line', reviewer.email, 'MNE-001-894');
    const other = await upload(cfdi('USD', { rate: '18.45' }));
    await service.processToAccounting(await rowOf(other.id), f.userId);
    expect((await entryOf(other.id)).sort()).toEqual(['1135 1.48/0.00', '2110 0.00/10.70', '6100 0.00/0.01', '6100 9.23/0.00']);
  }, 120_000);

  it('a CFDI that states no TipoCambio has no rate of its own: refused saying so, nothing written', async () => {
    const doc = await upload(cfdi('USD, no rate'));
    const before = await written();
    await expect(service.processToAccounting(await rowOf(doc.id), f.userId)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: { key: 'error.CFDI_REQUIERE_DECISION.received_rate_not_stated', params: { currency: 'USD', stated: 'no' } },
    });
    expect(await written()).toEqual(before);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });
  }, 120_000);
});

describe('received_cfdi_exchange_rate = published_rate: the rate of fuente_tipo_cambio for the CFDI\'s date', () => {
  beforeAll(() => answer('published_rate'));

  it('with no published rate for 10 Aug it waits naming `fx rate set`; with 18.40 it posts 18,400.00 / 2,944.00 / 21,344.00', async () => {
    // Another firm recorded that day (MNE-001-656): this one still waits for its own.
    await anotherFirmRecords(['2026-08-10']);
    const doc = await upload(cfdi());
    const before = await written();
    const refused = (await service.processToAccounting(await rowOf(doc.id), f.userId).catch((e: unknown) => e)) as Error;
    expect(refused).toMatchObject({ code: 'CFDI_REQUIERE_DECISION', messageKey: { key: 'error.FX_RATE_MISSING.policy_source' } });
    expect(refused.message).toContain('mnemosine fx rate set USD/MXN 2026-08-10');
    expect(await written()).toEqual(before);
    expect(await rowOf(doc.id)).toMatchObject({ status: 'draft', validation_status: 'needs_review', bill_id: null });

    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-08-10', tasa: '18.4000', fuente: 'dof', creadoPor: f.userId });
    await service.processToAccounting(await rowOf(doc.id), f.userId);
    // 1,000.00 × 18.40, 160.00 × 18.40, 1,160.00 × 18.40. The CFDI's own 18.50 is not used.
    expect(await entryOf(doc.id)).toEqual(['1135 2944.00/0.00', '2110 0.00/21344.00', '6100 18400.00/0.00']);
    expect(await originOf(doc.id)).toEqual(['1135 USD 160.00 @ 18.4', '2110 USD 1160.00 @ 18.4', '6100 USD 1000.00 @ 18.4']);
    expect(await billOf(doc.id)).toMatchObject({ currency: 'USD', rate: '18.4', total: '1160.00' });
  }, 120_000);

  it('back on hold, the refusal of part 1 stands', async () => {
    await answer('hold');
    const doc = await upload(cfdi());
    await expect(service.processToAccounting(await rowOf(doc.id), f.userId)).rejects.toMatchObject(REFUSAL);
  }, 120_000);
});
