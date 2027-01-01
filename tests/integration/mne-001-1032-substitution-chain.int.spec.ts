import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';
import { ingestCfdiFiles } from '../../src/ai/ingest-service.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, type Reviewer } from '../../src/ai/draft-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { registerBillCommand } from '../../src/cli/bill-command.js';

// ============================================================
// MNE-001-1032 (#1073) · A SUBSTITUTED CFDI IS HELD ALONG A CHAIN A ← B ← C
// (TipoRelacion 04, each naming only the one before it) AND ON THE ISSUED SIDE.
//
// Figures by hand, written before the code. Every CFDI is 1,000.00 + 160.00 of
// IVA = 1,160.00, PPD, in pesos. The SAT cancels a substituted CFDI (motivo 01,
// Anexo 20 guide, question 42), so of three in a chain only C is the operation.
//   · Received, A posted, B waiting (held on A's live bill, MNE-001-999), C
//     names only B. Measured on develop 953bb515: C posted, because B has no
//     bill: 6100 2,000.00 / 1135 320.00 / 2110 −2,320.00. Now C is held naming
//     A's bill through B; A voided, C posts and B is held on C: the books keep
//     6100 1,000.00 / 1135 160.00 / 2110 −1,160.00.
//   · Received, all three waiting: B is held on C and rejected, C posts, and A
//     posted too on develop (its one substitute, B, was rejected): 2,000.00 /
//     320.00 / −2,320.00. Now A is held naming C through B: one purchase.
//   · Issued, A posted (DR 1120 1,160.00 / CR 4100 1,000.00 / CR 2125 160.00),
//     C names only B: `cfdi post` of C posted a second sale on develop, 1120
//     2,320.00 / 4100 −2,000.00 / 2125 −320.00. Now both doors refuse naming
//     A's invoice through B.
//   · Issued, B (04 → A) posted while A waits unposted: A posted after it on
//     develop, a second sale. Now both doors hold A naming B, and through a
//     rejected B, naming C; the books keep one sale of 1,160.00.
// Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const SALE_FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const SALE_FIXTURE_UUID = 'F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80';
const VENDOR_RFC = 'LIM040404LM8';
const OWN_RFC = 'XAXX010101000';
const CUSTOMER_RFC = 'SIN060101AB1';
const THROUGH_BILL = 'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill_through';
const THROUGH_SUBSTITUTE = 'error.CFDI_REQUIERE_DECISION.received_substituted_through';
const ISSUED_SUBSTITUTED = 'error.CFDI_REQUIERE_DECISION.issued_substituted_by';
const THROUGH_INVOICE = 'error.ISSUED_CFDI_SUBSTITUTES_INVOICE.through';

type Doc = { id: string; uuid: string };
const node = (uuid?: string) =>
  uuid ? `<cfdi:CfdiRelacionados TipoRelacion="04"><cfdi:CfdiRelacionado UUID="${uuid}"/></cfdi:CfdiRelacionados>\n  ` : '';

/** The golden received service of the vendor as a PPD of 1,000.00 + 160.00 = 1,160.00, with a node 04 naming `substitutes`. */
function purchase(substitutes?: string): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  const xml = GOLDEN.replace('FormaPago="03" MetodoPago="PUE"', 'FormaPago="99" MetodoPago="PPD"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="1000.00" Total="1160.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="1000.00" Importe="1000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="160.00"')
    .replace('Base="3500.00"', 'Base="1000.00"')
    .replace('Importe="560.00"', 'Importe="160.00"')
    .replace('<cfdi:Emisor ', `${node(substitutes)}<cfdi:Emisor `)
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuid}"`);
  return { xml, uuid };
}

/** The fixture issued by the entity to the customer as a PPD sale of 1,000.00 + 160.00 = 1,160.00, with a node 04 naming `substitutes`. */
function sale(substitutes?: string): { xml: string; uuid: string } {
  const uuid = uuidv4().toUpperCase();
  const xml = SALE_FIXTURE.replace(SALE_FIXTURE_UUID, uuid)
    .replace(`<cfdi:Emisor Rfc="${CUSTOMER_RFC}"`, `${node(substitutes)}<cfdi:Emisor Rfc="${OWN_RFC}"`)
    .replace(`<cfdi:Receptor Rfc="${OWN_RFC}"`, `<cfdi:Receptor Rfc="${CUSTOMER_RFC}"`)
    .replace('SubTotal="8000.00" Total="9280.00"', 'SubTotal="1000.00" Total="1160.00"')
    .replace('ValorUnitario="8000.00" Importe="8000.00"', 'ValorUnitario="1000.00" Importe="1000.00"')
    .replace(/<cfdi:Impuestos TotalImpuestosTrasladados[\s\S]*?<\/cfdi:Impuestos>/,
      '<cfdi:Impuestos TotalImpuestosTrasladados="160.00"><cfdi:Traslados><cfdi:Traslado Base="1000.00" Impuesto="002" ' +
        'TipoFactor="Tasa" TasaOCuota="0.160000" Importe="160.00"/></cfdi:Traslados></cfdi:Impuestos>');
  expect(xml).toContain('Total="1160.00"');
  return { xml, uuid };
}

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let dir: string;

/** A received CFDI uploaded and ready, with 6100 as its default account. */
async function received(doc: { xml: string; uuid: string }): Promise<Doc> {
  const up = await service.processXMLUpload(f.entityId, doc.xml, 'api', f.userId);
  const id = up.preRegistration.id as string;
  await query(`UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]);
  return { id, uuid: doc.uuid };
}

/** An issued CFDI ingested with no model: it waits for `cfdi post` or a draft. */
async function issued(doc: { xml: string; uuid: string }): Promise<Doc> {
  const file = path.join(dir, `${doc.uuid}.xml`);
  fs.writeFileSync(file, doc.xml);
  await ingestCfdiFiles({
    ctx, reviewer, files: [file], session: null, capture: { drafts: [] },
    thresholds: { autoPost: false, minConfidence: 0.95, maxAmount: 10000 },
  });
  const pre = await query<{ id: string }>(
    `SELECT p.id FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id WHERE p.entity_id = $1 AND x.cfdi_uuid = $2`,
    [f.entityId, doc.uuid]);
  expect(pre.rows).toHaveLength(1);
  return { id: pre.rows[0].id, uuid: doc.uuid };
}

/**
 * Three CFDIs in a chain A ← B ← C, each 04 naming only the one before it, in lower case as some issuers write it;
 * `first` runs on A before B arrives.
 */
async function chain(
  make: (substitutes?: string) => { xml: string; uuid: string },
  load: (d: { xml: string; uuid: string }) => Promise<Doc>,
  first: (a: Doc) => Promise<unknown> = async () => undefined
) {
  const a = await load(make());
  await first(a);
  const b = await load(make(a.uuid.toLowerCase()));
  const c = await load(make(b.uuid.toLowerCase()));
  return { a, b, c };
}

const rowOf = async (id: string) => (await query<Record<string, unknown>>(
  `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows[0];

/** Debits less credits of the posted entries on each account, at the cent. */
async function nets(codes: string[]): Promise<Record<string, string>> {
  const { rows } = await query<{ code: string; net: string }>(
    `SELECT a.code, COALESCE(sum(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS net
       FROM accounts a
       JOIN journal_entry_lines l ON l.account_id = a.id
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
      WHERE a.entity_id = $1 AND a.code = ANY($2::text[])
      GROUP BY a.code`,
    [f.entityId, codes]);
  return Object.fromEntries(codes.map((code) => [code, rows.find((r) => r.code === code)?.net ?? '0.00']));
}

/** What the books moved since `from`, account by account. */
const since = (from: Record<string, string>, to: Record<string, string>) =>
  Object.fromEntries(Object.keys(from).map((code) => [code, (Number(to[code]) - Number(from[code])).toFixed(2)]));
const PURCHASE_CODES = ['6100', '1135', '2110'];
const SALE_CODES = ['1120', '4100', '2125'];
/** `n` purchases, or sales, of 1,000.00 + 160.00 = 1,160.00. */
const purchases = (n: number) => ({ '6100': (1000 * n).toFixed(2), '1135': (160 * n).toFixed(2), '2110': (-1160 * n).toFixed(2) });
const sales = (n: number) => ({ '1120': (1160 * n).toFixed(2), '4100': (-1000 * n).toFixed(2), '2125': (-160 * n).toFixed(2) });

/** Rows a posting would leave: documents, entries and closed pre-registrations. */
const written = async () => (await query<Record<string, string>>(
  `SELECT (SELECT count(*) FROM bills WHERE entity_id = $1)::text AS bills,
          (SELECT count(*) FROM invoices WHERE entity_id = $1)::text AS invoices,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::text AS entries,
          (SELECT count(*) FROM pre_registrations WHERE entity_id = $1 AND result_id IS NOT NULL)::text AS closed`,
  [f.entityId])).rows[0];

async function cli(...argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  const program = new Command('mnemosine').exitOverride();
  let exitCode: number | undefined;
  const same = (s: string) => s;
  const err: string[] = [];
  registerBillCommand(program, {
    palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
    shutdown: (c: number) => { exitCode = c; },
    reportError: (e: unknown) => { err.push((e as Error).message); },
    confirm: () => Promise.resolve(true),
  });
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

const run = async (id: string) => (await cli('bill', 'inbox', 'run', id, '--yes')).exitCode ?? 0;
const reject = async (id: string) =>
  expect((await cli('bill', 'inbox', 'run', id, '--action', 'reject', '--reason', 'Substituted', '--yes')).exitCode ?? 0).toBe(0);
const post = (uuid: string) => service.postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId });

/** A draft bound to the CFDI with the entry its figures ask for; `sale` the issued side's. */
async function draftOf(preRegistrationId: string, sold: boolean): Promise<{ id: string; approve: () => Promise<unknown> }> {
  const lines = sold
    ? [{ account_code: '1120', debit: 1160 }, { account_code: '4100', credit: 1000 }, { account_code: '2125', credit: 160 }]
    : [{ account_code: '6100', debit: 1000 }, { account_code: '1135', debit: 160 }, { account_code: '2110', credit: 1160 }];
  const { id } = await createDraft(ctx, {
    payload: { entry_date: '2026-08-10', description: 'Cadena 1032', reference: 'C1032', lines },
    confidence: 0.99, reasoning: 'synthetic', model: 'fake', preRegistrationId,
  });
  const draft = await getDraft(ctx, id);
  return { id, approve: () => approveDraft(ctx, id, reviewer, undefined, canonicalDraftHash(draft!.payload, draft!.origin)) };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1032 substitution chain', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1032', 'Limpieza Corporativa del Centro SA de CV', $3, 'rfc', 'MXN', $4)`,
    [uuidv4(), f.entityId, VENDOR_RFC, f.userId]);
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'C-1032', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4)`,
    [uuidv4(), f.entityId, CUSTOMER_RFC, f.userId]);
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-1032', tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC,
  };
  reviewer = { userId: f.userId, email: (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1032-'));
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('received: three invoices of 1,160.00 of one vendor in a chain A ← B ← C', () => {
  it('A posted, C names only B: C is held naming A\'s bill through B; A voided, C posts, B is held, and one purchase stays', async () => {
    const start = await nets(PURCHASE_CODES);
    const { a, b, c } = await chain(purchase, received, async (doc) => expect(await run(doc.id)).toBe(0));
    const billA = String((await query<{ bill_number: string }>(
      `SELECT bill_number FROM bills WHERE entity_id = $1 AND id = $2`, [f.entityId, (await rowOf(a.id)).bill_id])).rows[0].bill_number);
    expect(await run(b.id)).toBe(11);
    const before = await written();

    const held = await cli('bill', 'inbox', 'run', c.id, '--yes');
    // Before, C posted here: 6100 2,000.00 / 1135 320.00 / 2110 −2,320.00.
    expect(since(start, await nets(PURCHASE_CODES))).toEqual(purchases(1));
    expect(held.exitCode).toBe(11);
    expect(held.out + held.err).toContain(`through CFDI ${b.uuid}`);
    expect(held.out + held.err).toContain(`mnemosine bill void ${billA} --reason`);
    expect(await written()).toEqual(before);
    await expect(service.processToAccounting(await rowOf(c.id), f.userId)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: { key: THROUGH_BILL, params: { uuid: c.uuid, through: b.uuid, substituted: a.uuid, bill: billA } },
    });
    const trail = await getClassificationTrail(f.entityId, c.uuid);
    expect(trail.decisions).toMatchObject([{ id: 'received_substitutes_live_bill', severity: 'blocking', options: [] }]);
    expect((trail.decisions as Array<{ question: string }>)[0].question).toContain(`through CFDI ${b.uuid}`);

    const draft = await draftOf(c.id, false);
    await expect(draft.approve()).rejects.toMatchObject({ messageKey: { key: THROUGH_BILL } });
    expect((await getDraft(ctx, draft.id))!.status).toBe('pending_review');
    expect(await written()).toEqual(before);
    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE id = $1 AND entity_id = $2`, [draft.id, f.entityId]);

    const voided = await cli('bill', 'void', billA, '--reason', 'Cancelled and substituted', '--yes');
    expect(voided.exitCode ?? 0, voided.err).toBe(0);
    expect(await run(c.id)).toBe(0);
    expect(await run(b.id)).toBe(11);
    await reject(b.id);
    // 1,000.00 − 1,000.00 + 1,000.00: A posted and voided, C posted.
    expect(since(start, await nets(PURCHASE_CODES))).toEqual(purchases(1));
  }, 180_000);

  it('all three waiting: B is held on C and rejected, C posts, and A is held naming C through B: one purchase', async () => {
    const start = await nets(PURCHASE_CODES);
    const { a, b, c } = await chain(purchase, received);
    expect(await run(b.id)).toBe(11);
    await reject(b.id);
    expect(await run(c.id)).toBe(0);
    const before = await written();

    // Before, A posted here (its one substitute was rejected): 2,000.00 / 320.00 / −2,320.00.
    expect(await run(a.id)).toBe(11);
    expect(await written()).toEqual(before);
    await expect(service.processToAccounting(await rowOf(a.id), f.userId)).rejects.toMatchObject({
      messageKey: { key: THROUGH_SUBSTITUTE, params: { uuid: a.uuid, substitute: c.uuid, through: b.uuid, id: a.id } },
    });
    expect(String((await rowOf(a.id)).error_message)).toContain(c.uuid);
    await reject(a.id);
    expect(since(start, await nets(PURCHASE_CODES))).toEqual(purchases(1));
  }, 180_000);

  it('all three waiting and run in order: A and B are held on the next one, C posts alone', async () => {
    const start = await nets(PURCHASE_CODES);
    const { a, b, c } = await chain(purchase, received);
    expect(await run(a.id)).toBe(11);
    expect(await run(b.id)).toBe(11);
    expect(await run(c.id)).toBe(0);
    expect(since(start, await nets(PURCHASE_CODES))).toEqual(purchases(1));
  }, 180_000);
});

describe('issued: three sales of 1,160.00 of the entity in a chain A ← B ← C', () => {
  it('A posted, C names only B: `cfdi post` and the approval of C refuse naming A\'s invoice through B; nothing written', async () => {
    const start = await nets(SALE_CODES);
    let invoiceA = '';
    const { a, b, c } = await chain(sale, issued, async (doc) => { invoiceA = (await post(doc.uuid)).invoice.number; });
    const before = await written();

    // Before, C posted here as a second sale: 1120 2,320.00 / 4100 −2,000.00 / 2125 −320.00.
    const refusal = await post(c.uuid).catch((e: unknown) => e);
    expect(refusal).toMatchObject({
      code: 'ISSUED_CFDI_SUBSTITUTES_INVOICE',
      messageKey: { key: THROUGH_INVOICE, params: { uuid: c.uuid, through: b.uuid, substituted: a.uuid, invoice: invoiceA, status: 'sent' } },
    });
    expect((refusal as Error).message).toContain(`through CFDI ${b.uuid}`);
    const draft = await draftOf(c.id, true);
    await expect(draft.approve()).rejects.toMatchObject({ code: 'ISSUED_CFDI_SUBSTITUTES_INVOICE', messageKey: { key: THROUGH_INVOICE } });
    expect((await getDraft(ctx, draft.id))!.status).toBe('pending_review');
    expect(await written()).toEqual(before);
    expect(since(start, await nets(SALE_CODES))).toEqual(sales(1));
  }, 180_000);

  it('B posted while A waits unposted: both doors hold A naming B and write nothing; A rejected, one sale stays', async () => {
    const start = await nets(SALE_CODES);
    const a = await issued(sale());
    const b = await issued(sale(a.uuid));
    await post(b.uuid);
    const before = await written();

    // Before, A posted here after its substitute: 1120 2,320.00 / 4100 −2,000.00 / 2125 −320.00.
    const refusal = await post(a.uuid).catch((e: unknown) => e);
    expect(refusal).toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: { key: ISSUED_SUBSTITUTED, params: { uuid: a.uuid, substitute: b.uuid, through: 'none', id: a.id } },
    });
    expect((refusal as Error).message).toContain(`mnemosine bill inbox run ${a.id} --action reject --reason`);
    const draft = await draftOf(a.id, true);
    await expect(draft.approve()).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION', messageKey: { key: ISSUED_SUBSTITUTED } });
    expect((await getDraft(ctx, draft.id))!.status).toBe('pending_review');
    expect(await written()).toEqual(before);

    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE id = $1 AND entity_id = $2`, [draft.id, f.entityId]);
    await reject(a.id);
    await expect(post(a.uuid)).rejects.toMatchObject({ code: 'ISSUED_CFDI_NOT_OPEN' });
    expect(since(start, await nets(SALE_CODES))).toEqual(sales(1));
  }, 180_000);

  it('all three waiting: B rejected and C posted, A is held naming C through B; a rejected substitute alone releases it', async () => {
    const start = await nets(SALE_CODES);
    const { a, b, c } = await chain(sale, issued);
    await reject(b.id);
    await post(c.uuid);
    await expect(post(a.uuid)).rejects.toMatchObject({
      messageKey: { key: ISSUED_SUBSTITUTED, params: { uuid: a.uuid, substitute: c.uuid, through: b.uuid } },
    });
    expect(since(start, await nets(SALE_CODES))).toEqual(sales(1));

    // The control: a substitute a person rejected, and nothing naming it, leaves the original free to post.
    const kept = await issued(sale());
    await reject((await issued(sale(kept.uuid))).id);
    await post(kept.uuid);
    expect(since(start, await nets(SALE_CODES))).toEqual(sales(2));
  }, 180_000);
});
