import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

// The real engine, wrapped so a test can hold a posting halfway or make it fail.
vi.mock('../../src/services/accounting/posting.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/accounting/posting.js')>();
  return { ...real, createJournalEntry: vi.fn(real.createJournalEntry) };
});

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { repXml } from './helpers/rep-xml.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { ingestCfdiFiles } from '../../src/ai/ingest-service.js';
import { reprocesarREPsAparcados } from '../../src/services/xml-ingestion/rep-pendientes.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// MNE-001-527 · THE RECORD OF A CFDI POSTS ONCE, WHILE IT IS OPEN
//
// `processToAccounting` takes the row with one guarded statement and closes it
// under the claim it took. A bill closes its row inside its own transaction.
// ============================================================

const XML = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');
const service = new PreRegistrationService();
type Row = Record<string, unknown>;

let f: Fixture;
let vendorId: string;
const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;

/** A received bill of 4,060.00, coded and ready in the inbox. */
async function ready(set = '', params: unknown[] = []): Promise<{ id: string; uuid: string }> {
  const uuid = uuidv4().toUpperCase();
  const up = await service.processXMLUpload(
    f.entityId, XML.replace('11A1A1A1-0001-4A01-8A01-A1A1A1A1A001', uuid).replace(/ Folio="[^"]*"/, ` Folio="${uuid.slice(0, 8)}"`), 'api', f.userId
  );
  const id = String(up.preRegistration.id);
  await query(
    `UPDATE pre_registrations SET vendor_id = $2, status = 'ready', default_account_id = $3 WHERE id = $1`,
    [id, vendorId, f.cuentas['6100']]
  );
  if (set) await query(`UPDATE pre_registrations SET ${set} WHERE id = $1`, [id, ...params]);
  return { id, uuid };
}

const row = async (id: string): Promise<Row> => (await rows(`SELECT * FROM pre_registrations WHERE id = $1`, [id]))[0];
const post = async (id: string) => service.processToAccounting(await row(id), f.userId);
const billsOf = (uuid: string) => rows<{ id: string; entry: string | null; bill_number: string }>(
  `SELECT id, journal_entry_id AS entry, bill_number FROM bills WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`, [f.entityId, uuid]);
const entries = async () => Number((await rows<{ n: string }>(
  `SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1`, [f.entityId]))[0].n);
const refusedBy = (key: string) => ({ statusCode: 409, messageKey: { key } });

/** Refused by this key, with the row and the ledger as they were. */
async function refusedUntouched(id: string, key: string): Promise<void> {
  const [before, booked] = [await row(id), await entries()];
  await expect(post(id)).rejects.toMatchObject(refusedBy(key));
  expect(await row(id)).toEqual(before);
  expect(await entries()).toBe(booked);
}

beforeAll(async () => {
  f = await crearInquilino('One posting per CFDI');
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, created_by)
     VALUES ($1, $2, 'V-0001', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', $3)`,
    [vendorId, f.entityId, f.userId]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('one row, one posting', () => {
  it('two calls at once on one row: one posts, the other is refused, and there is one bill', async () => {
    const { id, uuid } = await ready();
    const same = await row(id);
    const both = await Promise.allSettled([service.processToAccounting(same, f.userId), service.processToAccounting(same, f.userId)]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 });
    expect(await billsOf(uuid)).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: 'completed', result_type: 'bill', bill_id: (await billsOf(uuid))[0].id });
  });

  it('it posts the row as it stands now, not the copy the caller read earlier', async () => {
    const { id, uuid } = await ready();
    const stale = { ...(await row(id)), default_account_id: f.cuentas['1110'] };
    await service.processToAccounting(stale, f.userId);
    const [bill] = await billsOf(uuid);
    expect(await rows(`SELECT account_id FROM bill_lines WHERE bill_id = $1`, [bill.id])).toEqual([{ account_id: f.cuentas['6100'] }]);
  });

  it('completed: a second run is refused and writes nothing', async () => {
    const { id } = await ready();
    await post(id);
    await refusedUntouched(id, 'inbox.process.completed');
  });
});

describe('only an open row is taken', () => {
  it.each(['rejected', 'duplicate', 'validating', 'queued'])('%s: refused with its state, and left as it was', async (status) => {
    const { id, uuid } = await ready('status = $2', [status]);
    await refusedUntouched(id, 'inbox.process.not_open');
    expect(await billsOf(uuid)).toHaveLength(0);
  });

  it.each(['pending', 'rejected', null])('waiting for approval (%s): refused, and left as it was', async (state) => {
    const { id } = await ready('requires_approval = true, approval_status = $2', [state]);
    await refusedUntouched(id, 'inbox.process.needs_approval');
  });

  it('approved, it posts', async () => {
    const { id, uuid } = await ready(`requires_approval = true, approval_status = 'approved'`);
    await post(id);
    expect(await billsOf(uuid)).toHaveLength(1);
  });

  it('a document type with no posting is refused before the row is touched', async () => {
    const { id } = await ready(`document_type = 'expense'`);
    const before = await row(id);
    await expect(post(id)).rejects.toMatchObject({ code: 'UNSUPPORTED_TYPE' });
    expect(await row(id)).toEqual(before);
  });

  it('a row of another entity reads as not found', async () => {
    const { id, uuid } = await ready();
    const [sibling, before] = [await crearEntidadHermana(f), await row(id)];
    await expect(service.processToAccounting({ ...before, entity_id: sibling.entityId }, f.userId)).rejects.toMatchObject({ statusCode: 404 });
    expect(await row(id)).toEqual(before);
    expect(await billsOf(uuid)).toHaveLength(0);
  });
});

describe('a row that stayed in processing', () => {
  it('under 15 minutes it is refused as in progress; over, it posts once', async () => {
    const { id, uuid } = await ready(`status = 'processing', updated_at = NOW() - interval '14 minutes'`);
    await refusedUntouched(id, 'inbox.process.in_progress');
    await query(`UPDATE pre_registrations SET updated_at = NOW() - interval '16 minutes' WHERE id = $1`, [id]);
    await post(id);
    expect(await billsOf(uuid)).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: 'completed' });
  });

  it('with a live bill of its CFDI it is refused, and the refusal names the bill', async () => {
    const { id, uuid } = await ready();
    const { bill } = await post(id);
    await query(
      `UPDATE pre_registrations SET status = 'processing', bill_id = NULL, journal_entry_id = NULL, updated_at = NOW() - interval '1 day' WHERE id = $1`, [id]);
    await refusedUntouched(id, 'inbox.reprocess.live_bill');
    await expect(post(id)).rejects.toThrow(String(bill!.bill_number));
    expect(await billsOf(uuid)).toHaveLength(1);
  });

  it('taken again while the first run is still alive: the first undoes its bill and entry, and one posting stands', async () => {
    const { id, uuid } = await ready();
    const booked = await entries();
    let release!: () => void;
    let reached!: () => void;
    const [gate, atEntry] = [new Promise<void>((r) => { release = r; }), new Promise<void>((r) => { reached = r; })];
    const real = vi.mocked(createJournalEntry).getMockImplementation()!;
    vi.mocked(createJournalEntry).mockImplementationOnce(async (...args) => {
      reached();
      await gate;
      return real(...args);
    });
    const first = post(id).then(() => 'posted', (e: unknown) => e);
    await atEntry;
    await query(`UPDATE pre_registrations SET updated_at = NOW() - interval '16 minutes' WHERE id = $1`, [id]);
    // It takes the row, then waits for the bill number the first run holds.
    const second = post(id);
    try {
      await vi.waitFor(async () => {
        const [{ fresh }] = await rows<{ fresh: boolean }>(
          `SELECT updated_at > NOW() - interval '1 minute' AS fresh FROM pre_registrations WHERE id = $1`, [id]);
        expect(fresh).toBe(true);
      }, { timeout: 5_000, interval: 50 });
    } finally {
      release();
    }
    expect(await first).toMatchObject(refusedBy('inbox.process.taken_over'));
    const { bill } = await second;
    expect((await billsOf(uuid)).map((b) => b.id)).toEqual([bill!.id]);
    expect(await entries()).toBe(booked + 1);
    expect(await row(id)).toMatchObject({ status: 'completed', bill_id: bill!.id, error_message: null });
  }, 60_000);
});

describe('what a failed posting keeps', () => {
  it('the row keeps the reason, the log keeps the error, and another run can take it', async () => {
    const { id, uuid } = await ready();
    vi.mocked(createJournalEntry).mockRejectedValueOnce(new Error('the engine stopped'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(post(id)).rejects.toThrow('the engine stopped');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    expect(await row(id)).toMatchObject({ status: 'error', error_message: 'the engine stopped', error_details: { motivo: 'the engine stopped' } });
    await post(id);
    expect(await billsOf(uuid)).toHaveLength(1);
  });
});

describe('payment receipts follow the same rule', () => {
  /** A receipt for an unknown bill, uploaded and waiting. */
  async function receipt(): Promise<{ id: string; uuid: string; xml: string }> {
    const uuid = uuidv4().toUpperCase();
    const xml = repXml({ cfdiUuid: uuidv4(), total: '1160.00', iva: 160 }, uuid);
    const up = await service.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
    return { id: String(up.preRegistration.id), uuid, xml };
  }

  it('ingesting again a receipt that waits for approval leaves it blocked, with its reason', async () => {
    const ruleId = uuidv4();
    await query(
      `INSERT INTO processing_rules (id, entity_id, rule_name, rule_type, conditions, actions)
       VALUES ($1, $2, 'receipts wait', 'approval_routing', '{"all":[{"field":"document_type","operator":"equals","value":"payment"}]}'::jsonb, '{"require_approval":true}'::jsonb)`,
      [ruleId, f.entityId]
    );
    const uuid = uuidv4().toUpperCase();
    const xml = repXml({ cfdiUuid: uuidv4(), total: '1160.00', iva: 160 }, uuid);
    const report = await ingestCfdiFiles({
      ctx: { entityId: f.entityId, tenantId: f.tenantId, entityName: 'E', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000' } as AgentContext,
      reviewer: { userId: f.userId, email: 'x@example.com' }, files: ['r.xml'], session: null, capture: { drafts: [] },
      thresholds: { autoPost: false, minConfidence: 0.95, maxAmount: 10000 }, deps: { readFile: () => xml },
    });
    await query(`DELETE FROM processing_rules WHERE id = $1`, [ruleId]);
    expect(report.results[0]).toMatchObject({ status: 'blocked' });
    expect(report.results[0].detail).toMatch(/approval/);
    expect(await rows(`SELECT 1 FROM vendor_payments WHERE cfdi_uuid = $1`, [uuid])).toEqual([]);
  });

  it('the retry of waiting receipts counts one that waits for approval as still waiting', async () => {
    const { id } = await receipt();
    await query(
      `UPDATE pre_registrations SET validation_status = 'needs_review', requires_approval = true, approval_status = 'pending' WHERE id = $1`, [id]);
    const again = await reprocesarREPsAparcados(f.entityId, f.userId, { limit: 200 });
    expect(again.detalles.find((d) => d.id === id)).toMatchObject({ resultado: 'aparcado', motivo: expect.stringMatching(/approval/) });
  });
});
