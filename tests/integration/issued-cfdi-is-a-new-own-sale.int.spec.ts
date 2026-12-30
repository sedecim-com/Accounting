import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { ingestCfdiFiles } from '../../src/ai/ingest-service.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, rejectDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { registerCfdiCommand } from '../../src/cli/cfdi-command.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// AN ISSUED CFDI IS POSTED ONLY AS A NEW SALE OF THE ENTITY'S OWN.
//
// MNE-001-1432 · A sale typed by hand has no UUID. Its CFDI, stamped outside
// the program and loaded later, used to be posted beside it: one sale of
// 8,000.00 + 1,280.00 left 16,000.00 of revenue and two receivables.
//
// MNE-001-1430 · A concept with ACuentaTerceros is the third party's sale
// (RLIVA art. 35: «El comitente considerará a su cargo el impuesto
// correspondiente a los actos o actividades realizados por su comisionista»).
// It used to be posted as the entity's revenue and VAT.
//
// Both are refused by the two doors of an issued CFDI: `cfdi post` and the
// approval of a draft. Synthetic data; every figure is worked out by hand.
// ============================================================

const FIXTURE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8');
const FIXTURE_UUID = 'F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80';
const OWN_RFC = 'XAXX010101000';
const CUSTOMER_RFC = 'SIN060101AB1';

type Edit = (xml: string) => string;
const swap = (from: string | RegExp, to: string): Edit => (xml) => {
  expect(xml).toMatch(from);
  return xml.replace(from, to);
};
const dated = (day: string) => swap('Fecha="2026-08-20T10:00:00"', `Fecha="${day}T10:00:00"`);

const concept = (amount: string, inner = '') =>
  `<cfdi:Concepto ClaveProdServ="80101500" ClaveUnidad="E48" Descripcion="Servicio" Cantidad="1" ValorUnitario="${amount}" ` +
  `Importe="${amount}" ObjetoImp="02">${inner}</cfdi:Concepto>`;
const party = (rfc: string, name: string) =>
  `<cfdi:ACuentaTerceros RfcACuentaTerceros="${rfc}" NombreACuentaTerceros="${name}" RegimenFiscalACuentaTerceros="601" DomicilioFiscalACuentaTerceros="06600"/>`;
/** Own 5,000.00, third parties' 25,000.00 and 10,000.00: subtotal 40,000.00, VAT 6,400.00, total 46,400.00. */
const threeConcepts = (first: string, second: string): Edit[] => [
  swap('SubTotal="8000.00" Total="9280.00"', 'SubTotal="40000.00" Total="46400.00"'),
  swap(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>/,
    `<cfdi:Conceptos>${concept('5000.00')}${concept('25000.00', first)}${concept('10000.00', second)}</cfdi:Conceptos>`),
  swap(/<cfdi:Impuestos TotalImpuestosTrasladados[\s\S]*?<\/cfdi:Impuestos>/,
    '<cfdi:Impuestos TotalImpuestosTrasladados="6400.00"><cfdi:Traslados><cfdi:Traslado Base="40000.00" Impuesto="002" ' +
      'TipoFactor="Tasa" TasaOCuota="0.160000" Importe="6400.00"/></cfdi:Traslados></cfdi:Impuestos>'),
];

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let dir: string;
const customers: Record<string, string> = {};

/** The fixture turned into a CFDI the entity issued, ingested with no model. */
async function issued(edits: Edit[] = []): Promise<{ uuid: string; id: string }> {
  const uuid = uuidv4().toUpperCase();
  const turned = FIXTURE
    .replace(`<cfdi:Emisor Rfc="${CUSTOMER_RFC}"`, `<cfdi:Emisor Rfc="${OWN_RFC}"`)
    .replace(`<cfdi:Receptor Rfc="${OWN_RFC}"`, `<cfdi:Receptor Rfc="${CUSTOMER_RFC}"`);
  const file = path.join(dir, `${uuid}.xml`);
  fs.writeFileSync(file, edits.reduce((xml, edit) => edit(xml), turned.replace(FIXTURE_UUID, uuid)));
  const report = await ingestCfdiFiles({
    ctx, reviewer, files: [file], session: null, capture: { drafts: [] },
    thresholds: { autoPost: false, minConfidence: 0.95, maxAmount: 10000 },
  });
  const pre = await query<{ id: string }>(
    `SELECT p.id FROM pre_registrations p JOIN xml_documents x ON x.id = p.xml_document_id
      WHERE p.entity_id = $1 AND x.cfdi_uuid = $2`,
    [f.entityId, uuid]
  );
  expect(pre.rows, report.results[0].detail).toHaveLength(1);
  return { uuid, id: pre.rows[0].id };
}

/** An invoice as `invoice create` and `invoice issue` leave it: with no UUID. */
async function typed(number: string, over: { date?: string; total?: string; status?: string; customer?: string; uuid?: string } = {}) {
  const id = uuidv4();
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
       currency_code, invoice_date, due_date, status, cfdi_uuid, created_by)
     VALUES ($1, $2, $3, $4, 8000, 1280, $5, $5, 'MXN', $6, $6, $7, $8, $9)`,
    [id, f.entityId, number, customers[over.customer ?? CUSTOMER_RFC], over.total ?? '9280.00', over.date ?? '2026-08-05',
      over.status ?? 'sent', over.uuid ?? null, f.userId]
  );
  return { id, clear: () => query(`UPDATE invoices SET status = 'void' WHERE id = $1`, [id]) };
}

const post = (cfdiUuid: string, opts: { dryRun?: boolean; anotherSaleReason?: string } = {}) =>
  new PreRegistrationService().postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid, userId: f.userId, ...opts });

async function drafted(id: string, net: number, vat: number) {
  const draft = await getDraft(ctx, (await createDraft(ctx, {
    confidence: 0.9, reasoning: 'Issued sale', model: 'fake-model', preRegistrationId: id,
    payload: {
      entry_date: '2026-08-20', description: 'Venta B2001',
      lines: [{ account_code: '1120', debit: net + vat }, { account_code: '4100', credit: net }, { account_code: '2125', credit: vat }],
    },
  })).id);
  return {
    approve: () => approveDraft(ctx, draft!.id, reviewer, undefined, canonicalDraftHash(draft!.payload, draft!.origin)),
    reject: () => rejectDraft(ctx, draft!.id, reviewer, 'Not posted'),
    status: async () => (await getDraft(ctx, draft!.id))?.status,
  };
}

/** What a refusal must leave as it was. */
const ledger = async () => (await query<Record<'invoices' | 'entries' | 'closed', number>>(
  `SELECT (SELECT count(*) FROM invoices WHERE entity_id = $1)::int AS invoices,
          (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::int AS entries,
          (SELECT count(*) FROM pre_registrations WHERE entity_id = $1 AND result_id IS NOT NULL)::int AS closed`,
  [f.entityId]
)).rows[0];

const entryOf = async (uuid: string) => (await query<{ line: string }>(
  `SELECT (CASE WHEN l.debit_amount IS NULL THEN 'CR ' ELSE 'DR ' END) || a.code || ' ' ||
          to_char(COALESCE(l.debit_amount, l.credit_amount), 'FM9999990.00') AS line
     FROM invoices i JOIN journal_entry_lines l ON l.journal_entry_id = i.journal_entry_id JOIN accounts a ON a.id = l.account_id
    WHERE i.entity_id = $1 AND i.cfdi_uuid = $2 ORDER BY l.line_number`,
  [f.entityId, uuid]
)).rows.map((r) => r.line);

const SALE = ['DR 1120 9280.00', 'CR 4100 8000.00', 'CR 2125 1280.00'];

/** `cfdi post` in process; `said` is everything it printed or reported. */
async function cli(...argv: string[]): Promise<{ exitCode?: number; said: string }> {
  const program = new Command('mnemosyne').exitOverride();
  let exitCode: number | undefined;
  let said = '';
  const plain = (text: string) => text;
  const say = (chunk: unknown) => { said += String((chunk as Error)?.message ?? chunk); return true; };
  registerCfdiCommand(program, {
    palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain } as never,
    shutdown: (c: number) => { exitCode = c; }, reportError: say,
  });
  const streams = [vi.spyOn(process.stdout, 'write').mockImplementation(say), vi.spyOn(process.stderr, 'write').mockImplementation(say)];
  await program.parseAsync(['node', 'mnemosyne', 'cfdi', 'post', ...argv, '--yes', '--entity', f.entityId, '--tenant', f.tenantId, '--user', reviewer.email])
    .finally(() => streams.forEach((stream) => stream.mockRestore()));
  return { exitCode, said };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1432 an issued CFDI is a new sale');
  ctx = {
    entityId: f.entityId, entityName: 'New own sale', tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC,
  };
  const email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issued-new-sale-'));
  for (const [i, rfc] of [CUSTOMER_RFC, 'OTR070707AA1'].entries()) {
    customers[rfc] = uuidv4();
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1, $2, $3, $4, $5, 'rfc', 'MXN', $6)`,
      [customers[rfc], f.entityId, `C-${i + 1}`, `Cliente ${i + 1} SA`, rfc, f.userId]
    );
  }
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

/** No typed invoice of a case is left for the next one. */
afterEach(() => query(`UPDATE invoices SET status = 'void' WHERE entity_id = $1 AND cfdi_uuid IS NULL`, [f.entityId]));

describe('MNE-001-1432 · the CFDI of a sale typed by hand', () => {
  it('is refused at both doors naming the typed invoice, and nothing is written; once that one is void, the sale is in the books once', async () => {
    const invoice = await typed('F-2026-0088');
    const { uuid, id } = await issued();
    const before = await ledger();
    const refusal = { code: 'ISSUED_CFDI_TYPED_INVOICE', message: expect.stringMatching(/9280\.00 MXN.*F-2026-0088 \(sent, 2026-08-05, 9280\.00\).*invoice void F-2026-0088/s) };
    await expect(post(uuid, { dryRun: true })).rejects.toMatchObject(refusal);
    await expect(post(uuid)).rejects.toMatchObject(refusal);
    const draft = await drafted(id, 8000, 1280);
    await expect(draft.approve()).rejects.toMatchObject(refusal);
    expect(await draft.status()).toBe('pending_review');
    expect(await ledger()).toEqual(before);

    await invoice.clear();
    await draft.approve();
    expect(await entryOf(uuid)).toEqual(SALE);
  });

  it('a typed draft counts too, and the way out is to delete it', async () => {
    await typed('F-2026-0089', { status: 'draft' });
    const { uuid } = await issued();
    await expect(post(uuid)).rejects.toThrow(/F-2026-0089 \(draft, .*invoice delete F-2026-0089/s);
  });

  it('at the terminal: exit 11 (a person decides) with the two ways out; a blank reason is a usage error; a reason posts it and stays on the invoice', async () => {
    await typed('F-2026-0090');
    const { uuid } = await issued();
    const refused = await cli(uuid);
    expect(refused.exitCode).toBe(11);
    expect(refused.said).toContain('--another-sale');
    expect((await cli(uuid, '--another-sale', '  ')).said).toContain(t('cfdi.post.another_sale_blank'));

    const before = await ledger();
    const posted = await cli(uuid, '--another-sale', 'second visit of the month');
    expect(posted.exitCode, posted.said).toBe(0);
    expect(await ledger()).toEqual({ invoices: before.invoices + 1, entries: before.entries + 1, closed: before.closed + 1 });
    expect(await entryOf(uuid)).toEqual(SALE);
    const kept = await query<{ description: string }>(`SELECT description FROM invoices WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, uuid]);
    expect(kept.rows[0].description).toMatch(/ · not F-2026-0090: second visit of the month$/);
  });

  it.each([
    ['another month', { date: '2026-07-31' }],
    ['another total, by two cents', { total: '9280.02' }],
    ['another customer', { customer: 'OTR070707AA1' }],
    ['one that is void', { status: 'void' }],
    ['one that carries its own UUID', { uuid: uuidv4() }],
  ])('an invoice of %s is another sale: the CFDI posts as before', async (name, over) => {
    await typed(`F-${name}`, over);
    const { uuid } = await issued();
    await post(uuid);
    expect(await entryOf(uuid)).toEqual(SALE);
  });

  it('the CFDI of a sale with withholdings is matched by its amount before them: 9,280.00 typed, 7,626.67 stamped', async () => {
    // ISR 10 % of 8,000.00 = 800.00 and two thirds of the VAT = 853.33: 9,280.00 - 1,653.33 = 7,626.67.
    await typed('F-FEES');
    const { uuid } = await issued([
      swap('Total="9280.00"', 'Total="7626.67"'),
      swap(/<cfdi:Impuestos TotalImpuestosTrasladados="1280.00">/,
        '<cfdi:Impuestos TotalImpuestosTrasladados="1280.00" TotalImpuestosRetenidos="1653.33"><cfdi:Retenciones>' +
          '<cfdi:Retencion Impuesto="001" Importe="800.00"/><cfdi:Retencion Impuesto="002" Importe="853.33"/></cfdi:Retenciones>'),
    ]);
    await expect(post(uuid)).rejects.toMatchObject({
      code: 'ISSUED_CFDI_TYPED_INVOICE', message: expect.stringMatching(/7626\.67 MXN.*F-FEES \(sent, 2026-08-05, 9280\.00\)/s),
    });
  });

  it('every typed invoice that matches is named, the nearest first, and the reason stays with all of them', async () => {
    await typed('F-05', { date: '2026-08-05' });
    await typed('F-20', { date: '2026-08-20' });
    const { uuid } = await issued();
    await expect(post(uuid)).rejects.toThrow(/F-20 \(.*; F-05 \(.*none of them/s);
    await post(uuid, { anotherSaleReason: 'third visit' });
    const kept = await query<{ description: string }>(`SELECT description FROM invoices WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, uuid]);
    expect(kept.rows[0].description).toMatch(/ · not F-20, F-05: third visit$/);
  });

  it('on the same day they go by their number in bytes, in the refusal and in what is kept', async () => {
    await typed('G05', { date: '2026-08-20' });
    await typed('G-20', { date: '2026-08-20' });
    const { uuid } = await issued();
    await expect(post(uuid)).rejects.toThrow(/G-20 \(.*; G05 \(.*none of them/s);
    await post(uuid, { anotherSaleReason: 'third visit' });
    const kept = await query<{ description: string }>(`SELECT description FROM invoices WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, uuid]);
    expect(kept.rows[0].description).toMatch(/ · not G-20, G05: third visit$/);
  });

  it('a typed invoice under an archived duplicate of the customer is the same sale', async () => {
    customers.DUPLICATE = uuidv4();
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, is_active, created_by)
       VALUES ($1, $2, 'C-DUP', 'Cliente 1', $3, 'rfc', 'MXN', false, $4)`, [customers.DUPLICATE, f.entityId, CUSTOMER_RFC, f.userId]);
    await typed('F-DUP', { customer: 'DUPLICATE' });
    const { uuid } = await issued();
    await expect(post(uuid)).rejects.toThrow(/F-DUP \(sent/);
  });

  it('one of the opening balance is not voided: the way out sets the CFDI aside', async () => {
    const { id: invoiceId } = await typed('F-OPEN');
    const entry = uuidv4();
    await query(
      `INSERT INTO journal_entries (id, entity_id, entry_number, entry_date, entry_type, description, fiscal_period_id, status, source_type, created_by)
       VALUES ($1, $2, 'OPEN-1', '2026-08-01', 'standard', 'Opening', $3, 'draft', 'opening_balance', $4)`,
      [entry, f.entityId, f.periodos[8], f.userId]);
    await query('UPDATE invoices SET journal_entry_id = $1 WHERE id = $2', [entry, invoiceId]);
    const { uuid, id } = await issued();
    const refused = await post(uuid).then(() => null, (e: Error) => e.message);
    expect(refused).toMatch(/F-OPEN \(sent, 2026-08-05, 9280\.00, from the opening balance\)/);
    expect(refused).toContain(`bill inbox run ${id} --action reject`);
    expect(refused).not.toContain('invoice void');
  });

  it('a typed line rounds its VAT to the cent: ten lines of 33.33 give 53.30 of VAT, the CFDI 53.33, and it is one sale', async () => {
    const { id } = await typed('F-LINES', { total: '386.60' });
    const { rows: [revenue] } = await query<{ id: string }>(`SELECT id FROM accounts WHERE entity_id = $1 AND code = '4100'`, [f.entityId]);
    for (let n = 1; n <= 10; n++) {
      await query(
        `INSERT INTO invoice_lines (invoice_id, line_number, unit_price, revenue_account_id, tax_amount, line_amount, total_amount)
         VALUES ($1, $2, 33.33, $3, 5.33, 33.33, 38.66)`, [id, n, revenue.id]);
    }
    const { uuid } = await issued([
      swap('SubTotal="8000.00" Total="9280.00"', 'SubTotal="333.30" Total="386.63"'),
      swap(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>/, `<cfdi:Conceptos>${concept('333.30')}</cfdi:Conceptos>`),
      swap(/<cfdi:Impuestos TotalImpuestosTrasladados[\s\S]*?<\/cfdi:Impuestos>/,
        '<cfdi:Impuestos TotalImpuestosTrasladados="53.33"><cfdi:Traslados><cfdi:Traslado Base="333.30" Impuesto="002" ' +
          'TipoFactor="Tasa" TasaOCuota="0.160000" Importe="53.33"/></cfdi:Traslados></cfdi:Impuestos>'),
    ]);
    await expect(post(uuid)).rejects.toThrow(/F-LINES \(sent, 2026-08-05, 386\.60\)/);
  });

  it('typed on the last day of a month and stamped on the first of the next, it is one sale', async () => {
    await typed('F-EDGE', { date: '2026-07-31' });
    const { uuid } = await issued([dated('2026-08-02')]);
    await expect(post(uuid)).rejects.toThrow(/F-EDGE \(sent, 2026-07-31/);
  });

  it('a reason given when nothing matches stays too', async () => {
    const { uuid } = await issued();
    await post(uuid, { anotherSaleReason: 'the typed one was another job' });
    const kept = await query<{ description: string }>(`SELECT description FROM invoices WHERE entity_id = $1 AND cfdi_uuid = $2`, [f.entityId, uuid]);
    expect(kept.rows[0].description).toMatch(/ · another sale: the typed one was another job$/);
  });

  it('a credit note takes no such reason: it is refused, instead of losing it', async () => {
    const { uuid } = await issued([swap('TipoDeComprobante="I"', 'TipoDeComprobante="E"')]);
    await expect(post(uuid, { anotherSaleReason: 'x' })).rejects.toThrow(/is a credit note, not a sale: --another-sale/);
  });

  it('two CFDIs of the same amount in one month are two sales: neither was typed', async () => {
    for (const day of ['2026-08-21', '2026-08-22']) {
      const { uuid } = await issued([dated(day)]);
      await post(uuid);
      expect(await entryOf(uuid)).toEqual(SALE);
    }
  });
});

/** The same CFDI as version 3.3, whose third parties go in a complement of the concept. */
const as33: Edit[] = [swap('http://www.sat.gob.mx/cfd/4', 'http://www.sat.gob.mx/cfd/3'), swap('Version="4.0"', 'Version="3.3"')];
const legacy = (attributes: string) =>
  `<cfdi:ComplementoConcepto><terceros:PorCuentadeTerceros xmlns:terceros="http://www.sat.gob.mx/terceros"${attributes}>` +
  '<terceros:Impuestos/></terceros:PorCuentadeTerceros></cfdi:ComplementoConcepto>';

describe('MNE-001-1430 · a CFDI with concepts billed on behalf of a third party', () => {
  const FIRST = ['COB070707CB7', 'Cobranza Sintetica SA'] as const;
  const SECOND = ['ARR080808CD8', 'Arrendadora Sintetica SA'] as const;
  const UNNAMED = /on behalf of a third party whose RFC the file does not give/;

  it.each([
    ['CFDI 4.0, ACuentaTerceros', [], party(...FIRST), party(...SECOND), /COB070707CB7 Cobranza Sintetica SA, ARR080808CD8 Arrendadora Sintetica SA/],
    ['CFDI 3.3, PorCuentadeTerceros', as33, legacy(' version="1.1" rfc="COB070707CB7"'), '', /COB070707CB7/],
    ['CFDI 4.0, a node with no attributes', [], '<cfdi:ACuentaTerceros/>', '', UNNAMED],
    ['CFDI 4.0, a node with an empty RFC', [], party('', 'Cobranza Sintetica SA'), '', UNNAMED],
    ['CFDI 4.0, one third party named and another not', [], party(...FIRST), '<cfdi:ACuentaTerceros/>', /COB070707CB7 Cobranza Sintetica SA and of another whose RFC/],
    ['CFDI 3.3, a complement with no RFC', as33, legacy(' version="1.1"'), '', UNNAMED],
    ['CFDI 3.3, a complement with an empty RFC', as33, legacy(' version="1.1" rfc=""'), '', UNNAMED],
    ['CFDI 3.3, an empty complement', as33, '<cfdi:ComplementoConcepto><terceros:PorCuentadeTerceros xmlns:terceros="http://www.sat.gob.mx/terceros"/></cfdi:ComplementoConcepto>', '', UNNAMED],
  ])('%s: both doors refuse it naming the third parties, and nothing is written', async (_name, version, first, second, named) => {
    const { uuid, id } = await issued([...version, ...threeConcepts(first, second)]);
    const before = await ledger();
    const refusal = { code: 'VALIDATION_ERROR', message: expect.stringMatching(named) };
    await expect(post(uuid, { dryRun: true })).rejects.toMatchObject(refusal);
    await expect(post(uuid)).rejects.toMatchObject(refusal);
    await expect(post(uuid)).rejects.toThrow(new RegExp(`entry create.*entry post <number>.*bill inbox run ${id} --action reject`, 's'));
    const draft = await drafted(id, 40000, 6400);
    await expect(draft.approve()).rejects.toMatchObject(refusal);
    expect(await draft.status()).toBe('pending_review');
    expect(await ledger()).toEqual(before);
    await draft.reject();
  });

  it.each([['4.0', []], ['3.3', as33]])('without the node, the same CFDI %s is the entity\'s sale: 40,000.00 of revenue and 6,400.00 of VAT', async (_name, version) => {
    const { uuid } = await issued([...version, ...threeConcepts('', '')]);
    await post(uuid);
    expect(await entryOf(uuid)).toEqual([
      'DR 1120 46400.00', 'CR 4100 5000.00', 'CR 4100 25000.00', 'CR 4100 10000.00', 'CR 2125 6400.00',
    ]);
  });
});
