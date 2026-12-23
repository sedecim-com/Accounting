import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';

// Every statement the product sends is kept, so the plan asked of Postgres
// below is the plan of the reader's own SQL and not of a copy written here.
const sent = vi.hoisted(() => ({ statements: [] as Array<{ sql: string; params: unknown[] }> }));
vi.mock('../../src/database/connection.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/database/connection.js')>();
  const query = ((sql: string, params?: unknown[]) => {
    sent.statements.push({ sql, params: params ?? [] });
    return real.query(sql, params);
  }) as typeof real.query;
  return { ...real, query };
});

import { query, withTransaction, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { getCfdiByUuid, getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';
import { ligarPagoREP } from '../../src/services/xml-ingestion/rep-linkage.js';
import { billCfdiPaidInCash } from '../../src/services/ap/cash-deductibility.js';
import { resolveInvoiceMetodoPago } from '../../src/services/accounting/iva-cash-basis.js';
import { parkWithheldVat } from '../../src/services/accounting/withheld-vat-parking.js';
import { previewCfdiFiles } from '../../src/ai/ingest-service.js';

// ============================================================
// MNE-001-723 (#853) · THE LOOKUP OF A CFDI BY ITS UUID IS AN INDEX PROBE.
//
// A lookup that compares lower(cfdi_uuid) cannot use the unique index on
// (entity_id, cfdi_uuid) past entity_id: Postgres read every row of the
// entity and kept one. Migration 345 gives the mirror (xml_documents) and the
// classifier's trail (cfdi_classifications) an index on (entity_id,
// lower(cfdi_uuid)). Migration 420 put a unique one in the place of each: the
// same lookup, and one row per CFDI. The spec asks Postgres how it runs each
// lookup and counts the rows it read from the table.
//
// In each table two entities of one tenant hold 20,001 rows each, enough for
// the planner to choose by cost; enable_seqscan is left as it is. Synthetic
// rows: the generic RFCs and made-up UUIDs.
// ============================================================

const MIRROR_INDEX = 'uq_xml_documents_entity_cfdi_any_case';
const TRAIL_INDEX = 'uq_cfdi_classifications_entity_cfdi_any_case';
const FILLERS = 20_000;
const STORED = 'C3D4E5F6-A7B8-4C9D-8E0F-A1B2C3D4E5F6';
const LOWER = STORED.toLowerCase();

let f: Fixture;
let sibling: Fixture;

const MIRROR_COLUMNS = `entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha,
       emisor_rfc, receptor_rfc, subtotal, total, xml_content, xml_hash, import_source`;
const A_CFDI = `'4.0', '2026-03-10', 'AAA010101AAA', 'XAXX010101000', 100, 116, '<cfdi:Comprobante/>'`;
const TRAIL_COLUMNS = `tenant_id, entity_id, cfdi_uuid, tipo_comprobante, direction, case_id, facts, status`;
const A_TRAIL = `'I', 'recibido', 'synthetic_case', '{}'::jsonb, 'ready'`;

/** One synthetic CFDI of 100.00 + 16.00, stored under `uuid` exactly as given; its id. */
async function store(fx: Fixture, uuid: string): Promise<string> {
  const row = await query<{ id: string }>(
    `INSERT INTO xml_documents (${MIRROR_COLUMNS})
     VALUES ($1::uuid, 'cfdi_ingreso', $2::text, ${A_CFDI}, md5($1::uuid::text || $2::text), 'manual_upload') RETURNING id`,
    [fx.entityId, uuid]
  );
  return row.rows[0].id;
}

/** `FILLERS` more rows of the entity in each table, one statement per table, each under its own upper-case UUID. */
async function fill(fx: Fixture): Promise<void> {
  await query(
    `INSERT INTO xml_documents (${MIRROR_COLUMNS})
     SELECT $1::uuid, 'cfdi_ingreso', upper(md5($1::uuid::text || n::text)::uuid::text), ${A_CFDI},
            md5('filler' || $1::uuid::text || n::text), 'manual_upload'
       FROM generate_series(1, $2::int) AS n`,
    [fx.entityId, FILLERS]
  );
  await query(
    `INSERT INTO cfdi_classifications (${TRAIL_COLUMNS})
     SELECT $3::uuid, $1::uuid, upper(md5($1::uuid::text || n::text)::uuid::text), ${A_TRAIL}
       FROM generate_series(1, $2::int) AS n`,
    [fx.entityId, FILLERS, fx.tenantId]
  );
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}
interface Explained {
  nodes: PlanNode[];
  /** The whole plan, shown when an assertion on it fails. */
  text: string;
}

const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)];

/** How Postgres ran one statement. */
async function explain(sql: string, params: unknown[]): Promise<Explained> {
  const explained = await query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
    params
  );
  const plan = explained.rows[0]['QUERY PLAN'][0].Plan;
  return { nodes: flatten(plan), text: JSON.stringify(plan, null, 1) };
}

/** How Postgres ran the statement a reader sent on `table`: the reader runs first, and its own SQL is explained. */
async function explainReader(read: () => Promise<unknown>, table: string): Promise<Explained> {
  sent.statements.length = 0;
  await read().catch(() => undefined);
  const lookup = sent.statements.find((s) => s.sql.includes(`FROM ${table}`));
  if (!lookup) throw new Error(`the reader sent no statement on ${table}`);
  return explain(lookup.sql, lookup.params);
}

/** Rows of `table` the plan fetched, kept or thrown away. */
const rowsRead = (nodes: PlanNode[], table: string): number =>
  nodes
    .filter((n) => n['Relation Name'] === table)
    .reduce(
      (sum, n) =>
        sum +
        ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Index Recheck'] ?? 0)) *
          (n['Actual Loops'] ?? 1),
      0
    );

/** One probe of `index` with both columns in its condition, no sequential scan of `table`, and one row read. */
function expectOneProbe({ nodes, text }: Explained, table: string, index: string): void {
  const probes = nodes.filter((n) => n['Index Name'] === index);
  expect(probes, text).toHaveLength(1);
  // Both columns are in the condition of the probe, so neither is a filter over fetched rows.
  expect(probes[0]['Index Cond'], text).toMatch(/entity_id = .*lower\(\(cfdi_uuid\)::text\) = /);
  expect(nodes.filter((n) => n['Relation Name'] === table && n['Node Type'] === 'Seq Scan'), text).toEqual([]);
  // Before 345: 20,001, the 20,000 fillers thrown away and the one kept.
  expect(rowsRead(nodes, table), text).toBe(1);
}

let ownId: string;
let siblingId: string;

beforeAll(async () => {
  f = await crearInquilino('723 uuid lower index');
  sibling = await crearEntidadHermana(f, '723 the sibling');
  await fill(f);
  await fill(sibling);
  ownId = await store(f, STORED);
  // The other side of the operation keeps the same folio, written in lower case.
  siblingId = await store(sibling, LOWER);
  await query(
    `INSERT INTO cfdi_classifications (${TRAIL_COLUMNS}) VALUES ($1::uuid, $2::uuid, $3::text, ${A_TRAIL})`,
    [f.tenantId, f.entityId, STORED]
  );
  // The planner chooses by statistics; without this it would plan on those of
  // empty tables until autovacuum came by.
  await query('ANALYZE xml_documents');
  await query('ANALYZE cfdi_classifications');
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-723 · the mirror and the trail have an index on (entity_id, lower(cfdi_uuid))', () => {
  it.each([['xml_documents', MIRROR_INDEX], ['cfdi_classifications', TRAIL_INDEX]])(
    'the index of %s exists, is valid, covers both columns in that order and is unique',
    async (table, index) => {
      const found = await query<{ definition: string; indisunique: boolean; indisvalid: boolean }>(
        `SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisunique, i.indisvalid
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE i.indrelid = $1::regclass AND c.relname = $2`,
        [table, index]
      );
      expect(found.rows).toHaveLength(1);
      expect(found.rows[0].definition).toMatch(/USING btree \(entity_id, lower\(\(cfdi_uuid\)::text\)\)$/);
      expect([found.rows[0].indisunique, found.rows[0].indisvalid]).toEqual([true, true]);
    }
  );

  it('it is the only one on those columns: the two of 345, which were not unique, are gone', async () => {
    const lowered = await query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE tablename IN ('xml_documents', 'cfdi_classifications') AND indexdef LIKE '%lower((cfdi_uuid)::text)%'`
    );
    expect(lowered.rows.map((r) => r.indexname).sort()).toEqual([TRAIL_INDEX, MIRROR_INDEX]);
  });
});

describe('MNE-001-723 · the mirror: getCfdiByUuid probes the index', () => {
  it(`of the entity's ${FILLERS + 1} CFDIs it reads one`, async () => {
    expect((await getCfdiByUuid(f.entityId, LOWER)).id).toBe(ownId);
    expectOneProbe(await explainReader(() => getCfdiByUuid(f.entityId, LOWER), 'xml_documents'), 'xml_documents', MIRROR_INDEX);
  });

  it('the entity bounds the probe: the sibling that holds the same folio in the other case reads its own row', async () => {
    expect((await getCfdiByUuid(sibling.entityId, STORED)).id).toBe(siblingId);
    expectOneProbe(await explainReader(() => getCfdiByUuid(sibling.entityId, STORED), 'xml_documents'), 'xml_documents', MIRROR_INDEX);
  });

  it('unique: a second row that differs only by case is not stored', async () => {
    await expect(store(f, LOWER)).rejects.toMatchObject({ code: '23505' });
  });
});

describe('MNE-001-723 · the trail: a lookup by lower(cfdi_uuid) probes the index', () => {
  // The predicate MNE-001-724 gives getClassificationTrail, written here
  // because on a tree without it the reader still compares the UUID exactly.
  const ANY_CASE = `SELECT cc.cfdi_uuid, cc.status FROM cfdi_classifications cc
      WHERE cc.entity_id = $1 AND lower(cc.cfdi_uuid) = lower($2)
      ORDER BY cc.cfdi_uuid COLLATE "C"`;

  it(`of the entity's ${FILLERS + 1} trails, the any-case predicate reads one`, async () => {
    const found = await query<{ cfdi_uuid: string }>(ANY_CASE, [f.entityId, LOWER]);
    expect(found.rows.map((r) => r.cfdi_uuid)).toEqual([STORED]);
    expectOneProbe(await explain(ANY_CASE, [f.entityId, LOWER]), 'cfdi_classifications', TRAIL_INDEX);
  });

  it('the entity bounds the probe: the sibling, which has no trail for that folio, reads none', async () => {
    const { nodes, text } = await explain(ANY_CASE, [sibling.entityId, LOWER]);
    expect(nodes.filter((n) => n['Index Name'] === TRAIL_INDEX), text).toHaveLength(1);
    expect(rowsRead(nodes, 'cfdi_classifications'), text).toBe(0);
  });

  it("getClassificationTrail's own statement reads one row, whichever of the two comparisons it sends", async () => {
    expect((await getClassificationTrail(f.entityId, STORED)).cfdi_uuid).toBe(STORED);
    const { nodes, text } = await explainReader(() => getClassificationTrail(f.entityId, STORED), 'cfdi_classifications');
    expect(rowsRead(nodes, 'cfdi_classifications'), text).toBe(1);
  });
});

// ============================================================
// THE OTHER DOORS THAT ASK FOR A CFDI IN ANY LETTER CASE
//
// Each one runs as the product runs it, through a recording of what it sends,
// and Postgres is asked how it ran that statement.
// ============================================================

/** A pool client that keeps what the product sends through it. */
const recording = (client: pg.PoolClient): pg.PoolClient =>
  ({
    query: (sql: string, params?: unknown[]) => {
      sent.statements.push({ sql, params: params ?? [] });
      return client.query(sql, params);
    },
  }) as unknown as pg.PoolClient;

describe('the comparison in any letter case is an index probe at every door', () => {
  it('«is this CFDI already here», asked by UUID or by the hash of the file, reads one row', async () => {
    const xml = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8')
      .replace('11A1A1A1-0001-4A01-8A01-A1A1A1A1A001', LOWER);
    const plan = await explainReader(async () => {
      const rows = await previewCfdiFiles({
        files: ['one.xml'], entityId: f.entityId, readFile: () => xml,
        thresholds: { autoPost: false } as Parameters<typeof previewCfdiFiles>[0]['thresholds'],
      });
      expect(rows.map((r) => r.verdict)).toEqual(['duplicate']);
    }, 'xml_documents');
    const probed = plan.nodes.map((n) => n['Index Name']).filter(Boolean);
    expect(probed, plan.text).toEqual([MIRROR_INDEX, expect.stringMatching(/_hash$/)]);
    expect(rowsRead(plan.nodes, 'xml_documents'), plan.text).toBe(1);
  });

  it.each([
    ['the form of payment of a bill', (c: pg.PoolClient) => billCfdiPaidInCash(c, f.entityId, LOWER, ownId)],
    ['the payment method of an invoice', (c: pg.PoolClient) =>
      resolveInvoiceMetodoPago(c, { id: ownId, entity_id: f.entityId, cfdi_uuid: LOWER })],
  ])('%s, read from its CFDI', async (_what, read) => {
    const plan = await withTransaction((client) => explainReader(() => read(recording(client)), 'xml_documents'));
    expect(plan.nodes.map((n) => n['Index Name']), plan.text).toContain(MIRROR_INDEX);
    expect(rowsRead(plan.nodes, 'xml_documents'), plan.text).toBe(1);
  });

  it('the VAT a bill withheld, joined from the bill to its CFDI', async () => {
    const vendor = await query<{ id: string }>(
      `INSERT INTO vendors (entity_id, vendor_number, company_name, created_by) VALUES ($1, 'V-1', 'Vendor', $2) RETURNING id`,
      [f.entityId, f.userId]
    );
    await query(`UPDATE xml_documents SET total_iva_retenido = 10 WHERE id = $1`, [ownId]);
    const bill = await query<{ id: string }>(
      `INSERT INTO bills (entity_id, bill_number, vendor_id, subtotal, tax_amount, total_amount, amount_due, currency_code,
         bill_date, due_date, status, created_by, cfdi_uuid)
       VALUES ($1, 'B-1', $2, 100, 16, 106, 106, 'MXN', '2026-03-10', '2026-03-10', 'approved', $3, $4) RETURNING id`,
      [f.entityId, vendor.rows[0].id, f.userId, LOWER]
    );
    await query('ANALYZE bills');
    const plan = await withTransaction((client) => explainReader(
      () => parkWithheldVat(recording(client), f.entityId, [{ billId: bill.rows[0].id, billNumber: 'B-1', amount: '16' }], false), 'bills'));
    expect(plan.nodes.map((n) => n['Index Name']), plan.text).toContain(MIRROR_INDEX);
    expect(rowsRead(plan.nodes, 'xml_documents'), plan.text).toBe(1);
  });

  it.each([['recibido', 'vendor_payments'], ['emitido', 'customer_payments']] as const)(
    'the payment a REP (%s) is already linked to: the whole key is in the condition of the index', async (direction, table) => {
      sent.statements.length = 0;
      await ligarPagoREP({
        tenantId: f.tenantId, entityId: f.entityId, userId: f.userId, cfdiUuid: LOWER, direction, indice: 0,
        pago: { fechaPago: '2026-03-10T12:00:00', formaDePagoP: '03', monedaP: 'MXN', monto: 1, docsRelacionados: [] },
        fechaCfdi: new Date('2026-03-10T12:00:00'), monedaFuncional: 'MXN',
      }).catch(() => undefined);
      const asked = sent.statements.find((s) => s.sql.includes(`FROM ${table}`) && s.sql.includes('cfdi_pago_indice'));
      if (!asked) throw new Error(`nothing asked ${table}`);
      // The table is empty here, and a planner reads an empty table whole: it is told not to.
      const nodes = await withTransaction(async (client) => {
        await client.query('SET LOCAL enable_seqscan = off');
        const { rows } = await client.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (FORMAT JSON) ${asked.sql}`, asked.params);
        return flatten(rows[0]['QUERY PLAN'][0].Plan);
      });
      const probe = nodes.find((n) => n['Index Name'] === `uq_${table}_rep_any_case`);
      expect(probe?.['Index Cond'], JSON.stringify(nodes)).toMatch(/entity_id = .*lower\(\(cfdi_uuid\)::text\) = .*cfdi_pago_indice = /);
    }
  );
});
