import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { issueInvoice } from '../../src/services/ar/invoice-service.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { ingestCfdiFiles } from '../../src/ai/ingest-service.js';
import type { Reviewer } from '../../src/ai/draft-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { registerCfdiCommand } from '../../src/cli/cfdi-command.js';
import { entityScope } from '../../src/database/scope.js';
import { emptyReading, loadCensus } from '../../src/services/sat-census/census.js';
import { reconcileCensus } from '../../src/services/sat-census/reconcile.js';

// ============================================================
// MNE-001-897 (#1074) · AN ISSUED CREDIT NOTE THAT ARRIVES THROUGH INGESTION
// IS REGISTERED BY `cfdi post` THROUGH THE RECEIVABLES CREDIT-NOTE DOOR.
//
// Measured before: an issued type E was born a `credit_note` pre-registration
// that `cfdi post` refused (it is a credit_note, not a sale invoice), and no
// credit note ever carried the UUID of its CFDI, so the census left it to post.
// Each case posts its own sale through `cfdi post` first: 1,000.00 + 160.00
// VAT = 1,160.00. The note is 100.00 + 16.00 = 116.00, 16 % of its base, and
// in the invoice's proportion: 116.00 × 160.00 / 1,160.00 = 16.00. Synthetic
// data only: the entity is the generic RFC and the customers made-up RFCs.
// ============================================================

const OWN_RFC = 'XAXX010101000';
const CUSTOMER_RFC = 'SIN060101AB1';
const OTHER_RFC = 'GAL150623QK8';

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let dir: string;
const svc = new PreRegistrationService();

apartarCatalogos('exchange_rates');

interface Cfdi {
  type?: 'I' | 'E';
  method?: 'PUE' | 'PPD';
  base: string;
  vat: string;
  total: string;
  relation?: { type: string; uuids: string[] };
  currency?: string;
  receiver?: string;
}

/** An issued CFDI of the entity with one concept and, when `vat` is not 0, VAT at 16 %. */
function xmlOf(uuid: string, c: Cfdi): string {
  const taxed = c.vat !== '0.00';
  const vatNode = `<cfdi:Traslados><cfdi:Traslado Base="${c.base}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${c.vat}"/></cfdi:Traslados>`;
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" ' +
    `Serie="${c.type === 'E' ? 'NC' : 'B'}" Folio="${uuid.slice(0, 8)}" Fecha="2026-08-${c.type === 'E' ? '25' : '20'}T10:00:00" ` +
    `FormaPago="${c.type === 'E' ? '99' : '03'}" MetodoPago="${c.method ?? 'PUE'}" TipoDeComprobante="${c.type ?? 'I'}" ` +
    `Moneda="${c.currency ?? 'MXN'}"${c.currency && c.currency !== 'MXN' ? ' TipoCambio="18.50"' : ''} ` +
    `SubTotal="${c.base}" Total="${c.total}" LugarExpedicion="06600">` +
    (c.relation
      ? `<cfdi:CfdiRelacionados TipoRelacion="${c.relation.type}">` +
        c.relation.uuids.map((u) => `<cfdi:CfdiRelacionado UUID="${u}"/>`).join('') + '</cfdi:CfdiRelacionados>'
      : '') +
    `<cfdi:Emisor Rfc="${OWN_RFC}" Nombre="Demo Corp MX" RegimenFiscal="601"/>` +
    `<cfdi:Receptor Rfc="${c.receiver ?? CUSTOMER_RFC}" Nombre="Servicios Integrales SA" UsoCFDI="G02" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>` +
    '<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="80101500" ClaveUnidad="E48" Unidad="Servicio" ' +
    `Descripcion="Consultoria en procesos administrativos" Cantidad="1" ValorUnitario="${c.base}" Importe="${c.base}" ` +
    (taxed ? `ObjetoImp="02"><cfdi:Impuestos>${vatNode}</cfdi:Impuestos></cfdi:Concepto>` : 'ObjetoImp="01"/>') +
    '</cfdi:Conceptos>' +
    (taxed ? `<cfdi:Impuestos TotalImpuestosTrasladados="${c.vat}">${vatNode}</cfdi:Impuestos>` : '') +
    `<cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="2026-08-25T10:05:00" ` +
    'RfcProvCertif="SAT970701NN3" SelloCFD="selloCFD" NoCertificadoSAT="30001000000500000001" SelloSAT="selloSAT"/>' +
    '</cfdi:Complemento></cfdi:Comprobante>';
}

/** The CFDI ingested with no model; the detail is what ingestion told the person. */
async function ingest(c: Cfdi): Promise<{ uuid: string; detail: string }> {
  const uuid = uuidv4().toUpperCase();
  const file = path.join(dir, `${uuid}.xml`);
  fs.writeFileSync(file, xmlOf(uuid, c));
  const report = await ingestCfdiFiles({
    ctx, reviewer, files: [file], session: null, capture: { drafts: [] },
    thresholds: { autoPost: false, minConfidence: 0.95, maxAmount: 10000 },
  });
  return { uuid, detail: String(report.results[0].detail) };
}

const SALE = { base: '1000.00', vat: '160.00', total: '1160.00' };
const NOTE = { type: 'E' as const, base: '100.00', vat: '16.00', total: '116.00' };
const post = (uuid: string, dryRun = false) => svc.postIssuedCfdiByHand({ entityId: f.entityId, cfdiUuid: uuid, userId: f.userId, dryRun });

/** A sale posted through `cfdi post`: its UUID and invoice number. */
async function sale(method: 'PUE' | 'PPD', receiver = CUSTOMER_RFC): Promise<{ uuid: string; invoice: string }> {
  const { uuid } = await ingest({ ...SALE, method, receiver });
  const posted = await post(uuid);
  return { uuid, invoice: posted.invoice.number };
}

/** Everything a refusal must leave as it was. */
async function ledger() {
  return (await query<Record<string, number>>(
    `SELECT (SELECT count(*) FROM credit_notes WHERE entity_id = $1)::int AS notes,
            (SELECT count(*) FROM journal_entries WHERE entity_id = $1)::int AS entries,
            (SELECT count(*) FROM pre_registrations WHERE entity_id = $1 AND result_id IS NOT NULL)::int AS closed,
            (SELECT COALESCE(sum(value), 0) FROM entity_sequences WHERE entity_id = $1 AND name LIKE 'credit_note%')::int AS folios`,
    [f.entityId]
  )).rows[0];
}

/** The note that carries the CFDI, with its invoice, its entry line by line and its pre-registration. */
async function noteOf(uuid: string) {
  const rows = (await query<Record<'credit_note_number' | 'id' | 'entry_id', string>>(
    `SELECT n.credit_note_number, n.status, n.type, n.cfdi_uuid, n.relates_to_uuid, n.subtotal::text, n.tax_amount::text,
            n.total_amount::text, n.credit_date::text, i.invoice_number, je.id AS entry_id, je.status AS entry_status,
            je.source_type, p.status AS pre_status, p.result_type, p.result_id, n.id, x.processing_status
       FROM credit_notes n
       JOIN invoices i ON i.id = n.invoice_id AND i.entity_id = n.entity_id
       JOIN journal_entries je ON je.id = n.journal_entry_id AND je.entity_id = n.entity_id
       JOIN xml_documents x ON x.entity_id = n.entity_id AND x.cfdi_uuid = n.cfdi_uuid
       JOIN pre_registrations p ON p.xml_document_id = x.id AND p.entity_id = n.entity_id
      WHERE n.entity_id = $1 AND n.cfdi_uuid = $2`,
    [f.entityId, uuid]
  )).rows;
  expect(rows).toHaveLength(1);
  const lines = await query<{ line: string }>(
    `SELECT (CASE WHEN l.debit_amount IS NULL THEN 'CR ' ELSE 'DR ' END) || a.code || ' ' ||
            to_char(COALESCE(l.debit_amount, l.credit_amount), 'FM9999990.00') AS line
       FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
    [rows[0].entry_id]
  );
  return { ...rows[0], lines: lines.rows.map((l) => l.line) };
}

/** `cfdi post` in process; `said` is everything it printed or reported. */
async function cli(...argv: string[]): Promise<{ exitCode?: number; said: string }> {
  const program = new Command('mnemosine').exitOverride();
  let exitCode: number | undefined;
  let said = '';
  const plain = (text: string) => text;
  const say = (chunk: unknown) => { said += String((chunk as Error)?.message ?? chunk); return true; };
  registerCfdiCommand(program, {
    palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain } as never,
    shutdown: (c: number) => { exitCode = c; }, reportError: say,
  });
  const streams = [vi.spyOn(process.stdout, 'write').mockImplementation(say), vi.spyOn(process.stderr, 'write').mockImplementation(say)];
  await program.parseAsync(['node', 'mnemosine', ...argv, '--entity', f.entityId, '--tenant', f.tenantId])
    .finally(() => streams.forEach((stream) => stream.mockRestore()));
  return { exitCode, said };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-897 issued credit note');
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-897', tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: OWN_RFC,
  };
  const email = (await query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-897-'));
  for (const [number, name, rfc] of [['C-897', 'Servicios Integrales SA', CUSTOMER_RFC], ['C-897-B', 'Galletas del Norte SA', OTHER_RFC]]) {
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
       VALUES ($1, $2, $3, $4, $5, 'rfc', 'MXN', $6)`,
      [uuidv4(), f.entityId, number, name, rfc, f.userId]
    );
  }
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an issued credit note is registered by cfdi post as the customer credit note of its invoice', () => {
  it('relation 01 on an uncollected PPD: 2125 gives back 16.00, the note carries its UUID, the census matches it, a second run names it', async () => {
    const invoice = await sale('PPD');
    const note = await ingest({ ...NOTE, relation: { type: '01', uuids: [invoice.uuid.toLowerCase()] } });
    expect(note.detail).toContain(`mnemosine cfdi post ${note.uuid}`);

    const scope = entityScope(f.tenantId, f.entityId);
    await loadCensus(scope, { source: 'metadata', fileName: 'mne-897.txt', sha256: 'b'.repeat(64), loadedBy: null }, {
      ...emptyReading(),
      rows: [{
        uuid: note.uuid.toLowerCase(), direction: 'issued', cfdiType: 'E', issuerRfc: OWN_RFC, receiverRfc: CUSTOMER_RFC,
        issuedAt: '2026-08-25 10:00:00', amount: '116.00', satStatus: 'current', cancelledAt: null, source: 'metadata',
      }],
    });
    const census = () => reconcileCensus(scope, '2026-08-25', '2026-08-25', ['E']);
    expect(await census()).toMatchObject({ matched: 0, toPost: [{ uuid: note.uuid.toLowerCase() }] });

    const before = await ledger();
    const preview = await post(note.uuid, true);
    expect(preview).toMatchObject({ dryRun: true, invoice: { number: invoice.invoice }, creditNote: { status: 'issued' } });
    expect(preview.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ['4400', '100.0000', null], ['2125', '16.0000', null], ['1120', null, '116.0000'],
    ]);
    expect(await ledger()).toEqual(before);

    const run = await cli('cfdi', 'post', note.uuid, '--yes');
    expect(run.exitCode ?? 0).toBe(0);
    const booked = await noteOf(note.uuid);
    expect(run.said).toContain(booked.credit_note_number);
    expect(run.said).toContain(invoice.invoice);
    expect(run.said).toContain('credit-note apply');
    expect(booked).toMatchObject({
      credit_note_number: preview.creditNote?.number, status: 'issued', type: 'descuento', invoice_number: invoice.invoice,
      relates_to_uuid: invoice.uuid, subtotal: '100.0000', tax_amount: '16.0000', total_amount: '116.0000',
      credit_date: '2026-08-25', entry_status: 'posted', source_type: 'credit_note',
      pre_status: 'completed', result_type: 'credit_note', result_id: booked.id, processing_status: 'completed',
    });
    expect(booked.lines).toEqual(['DR 4400 100.00', 'DR 2125 16.00', 'CR 1120 116.00']);
    expect(await census()).toMatchObject({ matched: 1, toPost: [] });

    const before2 = await ledger();
    const again = await cli('cfdi', 'post', note.uuid, '--yes');
    expect(again.exitCode).toBe(5);
    expect(again.said).toContain(booked.credit_note_number);
    expect(await ledger()).toEqual(before2);
  });

  it('relation 03 on a PUE invoice: the VAT was caused, so 16.00 leaves 2120 and the note is a return', async () => {
    const invoice = await sale('PUE');
    const note = await ingest({ ...NOTE, relation: { type: '03', uuids: [invoice.uuid] } });
    await post(note.uuid);
    const booked = await noteOf(note.uuid);
    expect(booked).toMatchObject({ type: 'devolucion', invoice_number: invoice.invoice, status: 'issued' });
    expect(booked.lines).toEqual(['DR 4400 100.00', 'DR 2120 16.00', 'CR 1120 116.00']);
  });

  it.each<{ name: string; note: (sale: string, other: string) => Cfdi; refusal: RegExp }>([
    {
      name: 'a note in another currency than its invoice',
      note: (s) => ({ ...NOTE, currency: 'USD', relation: { type: '01', uuids: [s] } }),
      refusal: /is in USD and invoice .* is in MXN/,
    },
    {
      name: 'a note that applies an advance (TipoRelacion 07)',
      note: (s) => ({ ...NOTE, relation: { type: '07', uuids: [s] } }),
      refusal: /TipoRelacion 07/,
    },
    {
      name: 'a note whose invoice is not in the books',
      note: () => ({ ...NOTE, relation: { type: '01', uuids: [uuidv4().toUpperCase()] } }),
      refusal: /names 0/,
    },
    {
      name: 'a note naming two invoices',
      note: (s, o) => ({ ...NOTE, relation: { type: '01', uuids: [s, o] } }),
      refusal: /names 2/,
    },
    {
      name: 'a note to another customer than its invoice',
      note: (_s, o) => ({ ...NOTE, relation: { type: '01', uuids: [o] } }),
      refusal: new RegExp(`${CUSTOMER_RFC}.*${OTHER_RFC}`),
    },
    {
      name: 'a note above its invoice',
      note: (s) => ({ type: 'E', base: '1100.00', vat: '176.00', total: '1276.00', relation: { type: '01', uuids: [s] } }),
      refusal: /1276\.00.*1160\.00/,
    },
    {
      name: 'a note whose VAT is not in the invoice\'s proportion',
      note: (s) => ({ type: 'E', base: '116.00', vat: '0.00', total: '116.00', relation: { type: '01', uuids: [s] } }),
      refusal: /0\.00 of VAT.*16\.00/,
    },
  ])('refuses $name by key, naming the reason, and writes nothing', async ({ note, refusal }) => {
    const mine = await sale('PPD');
    const other = await sale('PPD', OTHER_RFC);
    const { uuid } = await ingest(note(mine.uuid, other.uuid));
    const before = await ledger();
    await expect(post(uuid)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await expect(post(uuid)).rejects.toThrow(refusal);
    await expect(post(uuid, true)).rejects.toThrow(refusal);
    expect(await ledger()).toEqual(before);
  });
});

// MNE-001-955 part 2 (#1066): a note in USD on its USD invoice posts at the invoice's rate, 17.50, not at the
// 18.50 its own CFDI states: 100.00 × 17.50 = 1,750.00, 16.00 × 17.50 = 280.00, 116.00 × 17.50 = 2,030.00.
describe('an issued credit note in another currency than the books', () => {
  it('on its USD invoice, posted on 20 August at 17.50: DR 4400 1,750.00, DR 2120 280.00, CR 1120 2,030.00, in dollars at 17.50', async () => {
    await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-08-20', tasa: '17.5000', fuente: 'dof', creadoPor: f.userId });
    const customer = (await query<{ id: string }>(`SELECT id FROM customers WHERE entity_id = $1 AND tax_id = $2`, [f.entityId, CUSTOMER_RFC])).rows[0].id;
    const [invoiceId, invoiceUuid] = [uuidv4(), uuidv4().toUpperCase()];
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
         currency_code, exchange_rate, invoice_date, due_date, status, terms, cfdi_uuid, created_by)
       VALUES ($1,$2,$3,$4,1000,160,1160,1160,'USD',1,'2026-08-20','2026-08-20','draft','PUE',$5,$6)`,
      [invoiceId, f.entityId, `INV-897-USD-${invoiceId.slice(0, 8)}`, customer, invoiceUuid, f.userId]
    );
    await query(
      `INSERT INTO invoice_lines (id, invoice_id, line_number, description, quantity, unit_price, revenue_account_id, tax_amount, line_amount, total_amount, tipo_factor, tax_rate)
       VALUES ($1,$2,1,'Consultoria',1,1000,$3,160,1000,1160, 'tasa', 16)`,
      [uuidv4(), invoiceId, f.cuentas['4100']]
    );
    await issueInvoice(invoiceId, f.userId, { entityId: f.entityId });

    const note = await ingest({ ...NOTE, currency: 'USD', relation: { type: '01', uuids: [invoiceUuid] } });
    await post(note.uuid);
    const booked = await noteOf(note.uuid);
    expect(booked).toMatchObject({ status: 'issued', total_amount: '116.0000', entry_status: 'posted' });
    expect(booked.lines).toEqual(['DR 4400 1750.00', 'DR 2120 280.00', 'CR 1120 2030.00']);
    const origins = await query<{ origin: string }>(
      `SELECT l.currency_code || ' ' || COALESCE(l.foreign_debit, l.foreign_credit)::numeric(19,2) || ' @ ' || l.exchange_rate::numeric(19,2) AS origin
         FROM journal_entry_lines l WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
      [booked.entry_id]
    );
    expect(origins.rows.map((r) => r.origin)).toEqual(['USD 100.00 @ 17.50', 'USD 16.00 @ 17.50', 'USD 116.00 @ 17.50']);
  });
});
