import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearEntidadHermana, crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations, postJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { generarAuxiliar, generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import {
  addEntrySupport,
  listEntriesWithoutSupport,
  listEntrySupports,
} from '../../src/services/accounting/entry-support-service.js';

// ============================================================
// MNE-001-875 (#1068) · a hand entry links its vouchers with `entry support
// add`, and the Anexo 24 journal file declares them. Postgres and the real
// xmllint, offline: the file is deliverable only when PolizasPeriodo_1_3.xsd
// accepts its bytes (MNE-001-667).
//
//   March  a hand entry of 1,160.00 for a vendor's invoice: 6100 1,000.00 and
//          IVA 160.00 against payables, posted, no source document.
//   April  a hand entry for an invoice the entity issued, linked while still
//          a draft and then posted; its CFDI is later reported cancelled.
//
// Synthetic data; runs as superuser like its siblings.
// ============================================================

let f: Fixture;
let sister: Fixture;

const AUDIT = { tipo: 'AF', numOrden: 'ABC1234567/26' } as const;
const VENDOR_RFC = 'CCC030303CC3';
const CUSTOMER_RFC = 'DDD040404DD4';
const ENTITY_RFC = 'XAXX010101000';
const RECEIVED = uuidv4().toUpperCase();
const ISSUED = uuidv4().toUpperCase();
const CANCELLED = uuidv4().toUpperCase();
const SISTERS = uuidv4().toUpperCase();
const entries: Record<string, { id: string; number: string }> = {};

async function cfdi(entityId: string, uuid: string, over: { issuer: string; receiver: string; total: string; cancelled?: boolean }) {
  await query(
    `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
                                import_source, subtotal, total, xml_content, xml_hash, processing_status, sat_validation_status)
     VALUES ($1, $2, 'cfdi_ingreso', $3, '4.0', $4, $5, $6, 'manual_upload', $7, $7, '<xml/>', $8, 'completed', $9)`,
    [uuidv4(), entityId, uuid.toLowerCase(), '2026-03-05', over.issuer, over.receiver, over.total,
     uuidv4().replace(/-/g, ''), over.cancelled === true ? 'cancelled' : 'valid']
  );
}

async function hand(month: number, description: string, lines: Array<[string, 'debit' | 'credit', string]>, post = true) {
  const je = await createJournalEntry(
    f.entityId,
    fechaEnPeriodo(month, 12),
    JournalEntryType.STANDARD,
    description,
    lines.map(([account_id, side, amount]) => ({
      account_id,
      debit_amount: side === 'debit' ? amount : null,
      credit_amount: side === 'credit' ? amount : null,
      description,
    })),
    f.userId,
    { autoPost: post }
  );
  return { id: je.id, number: je.entry_number };
}

const vouchers = (month: number) => generarPolizas(f.entityId, { periodo: f.periodos[month], solicitud: AUDIT, dryRun: true });
const supportRows = async () =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM journal_entry_supports WHERE entity_id = $1', [f.entityId])).rows[0].n);
const node = (uuid: string, rfc: string, total: string) => `Nal UUID_CFDI="${uuid}" RFC="${rfc}" MontoTotal="${total}"/>`;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-875 entry support');
  sister = await crearEntidadHermana(f, 'MNE-001-875 sister');
  await cfdi(f.entityId, RECEIVED, { issuer: VENDOR_RFC, receiver: ENTITY_RFC, total: '1160.00' });
  await cfdi(f.entityId, ISSUED, { issuer: ENTITY_RFC, receiver: CUSTOMER_RFC, total: '2320.00' });
  await cfdi(f.entityId, CANCELLED, { issuer: VENDOR_RFC, receiver: ENTITY_RFC, total: '580.00', cancelled: true });
  await cfdi(sister.entityId, SISTERS, { issuer: VENDOR_RFC, receiver: ENTITY_RFC, total: '1160.00' });

  entries.march = await hand(3, 'Papelería, factura del proveedor', [
    [f.cuentas['6100'], 'debit', '1000.00'],
    [f.roles.iva_acreditable, 'debit', '160.00'],
    [f.roles.cxp, 'credit', '1160.00'],
  ]);
  entries.april = await hand(4, 'Servicio facturado al cliente', [
    [f.roles.cxc, 'debit', '2320.00'],
    [f.cuentas['4100'], 'credit', '2320.00'],
  ], false);
  entries.voided = await hand(3, 'Borrador anulado', [
    [f.cuentas['6100'], 'debit', '10.00'],
    [f.roles.cxp, 'credit', '10.00'],
  ], false);
  await voidJournalEntry(entries.voided.id, f.userId, 'Capturado por error');
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the case: a hand entry of 1,160.00 for a vendor invoice', () => {
  it('before any link it goes out with no CompNal, and --missing names it', async () => {
    const p = await vouchers(3);
    expect(p.xml).not.toContain('CompNal');
    const missing = await listEntriesWithoutSupport(f.entityId, { fiscalPeriodId: f.periodos[3] });
    expect(missing.map((m) => [m.entry_number, m.total_debits])).toEqual([[entries.march.number, '1160.0000']]);
  });

  it('a dry run says what it would link and writes nothing', async () => {
    const r = await addEntrySupport(f.entityId, entries.march.number, RECEIVED.toLowerCase(), f.userId, { dryRun: true });
    expect(r).toMatchObject({ entryNumber: entries.march.number, cfdiUuid: RECEIVED, counterpartyRfc: VENDOR_RFC, added: true, dryRun: true });
    expect(await supportRows()).toBe(0);
  });

  it('links the CFDI to the POSTED entry without touching the entry, and audits it', async () => {
    const before = (await query('SELECT * FROM journal_entries WHERE id = $1', [entries.march.id])).rows[0];
    const r = await addEntrySupport(f.entityId, entries.march.number, RECEIVED, f.userId);
    expect(r).toMatchObject({ added: true, dryRun: false, total: '1160.0000', currencyCode: 'MXN' });
    expect(await supportRows()).toBe(1);
    expect((await query('SELECT * FROM journal_entries WHERE id = $1', [entries.march.id])).rows[0]).toEqual(before);
    const audit = await query<{ action: string; new_values: Record<string, unknown> }>(
      `SELECT action, new_values FROM audit_log WHERE legal_entity_id = $1 AND entity_type = 'journal_entry_supports'`,
      [f.entityId]
    );
    expect(audit.rows.map((a) => [a.action, a.new_values.journal_entry, a.new_values.cfdi_uuid])).toEqual([
      ['create', entries.march.number, RECEIVED],
    ]);
  });

  it('the journal file declares it: UUID, the vendor RFC and 1,160.00, and the XSD accepts the file', async () => {
    const p = await vouchers(3);
    expect([p.hallazgos, p.puedeEntregarse]).toEqual([[], true]);
    expect(p.xml).toContain(node(RECEIVED, VENDOR_RFC, '1160.00'));
    // On each line the invoice moves: the expense, the VAT and the payables (MNE-001-1284).
    const lines = p.xml.split('<PLZ:Transaccion ').slice(1);
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line.split(`<PLZ:CompNal UUID_CFDI="${RECEIVED}"`)).toHaveLength(2);
  });

  it('the folio auxiliary declares it too', async () => {
    const a = await generarAuxiliar(f.entityId, 'folios', { periodo: f.periodos[3], solicitud: AUDIT, dryRun: true });
    expect([a.findings, a.deliverable]).toEqual([[], true]);
    expect(a.xml).toContain(node(RECEIVED, VENDOR_RFC, '1160.00'));
  });

  it('--missing no longer names it, and the list shows the link', async () => {
    expect(await listEntriesWithoutSupport(f.entityId, { fiscalPeriodId: f.periodos[3] })).toEqual([]);
    const rows = await listEntrySupports(f.entityId, { entryId: entries.march.id });
    expect(rows.map((r) => [r.entry_number, r.cfdi_uuid, r.counterparty_rfc, r.total, r.currency_code])).toEqual([
      [entries.march.number, RECEIVED, VENDOR_RFC, '1160.0000', 'MXN'],
    ]);
  });

  it('linking the same CFDI again writes nothing', async () => {
    const r = await addEntrySupport(f.entityId, entries.march.id, RECEIVED, f.userId);
    expect(r.added).toBe(false);
    expect(await supportRows()).toBe(1);
  });
});

describe('an issued CFDI, linked to a draft that is posted later', () => {
  it('declares the customer, the CFDI\'s other party', async () => {
    expect((await addEntrySupport(f.entityId, entries.april.number, ISSUED, f.userId)).counterpartyRfc).toBe(CUSTOMER_RFC);
    await postJournalEntry(entries.april.id, f.userId);
    const p = await vouchers(4);
    expect([p.hallazgos, p.puedeEntregarse]).toEqual([[], true]);
    expect(p.xml).toContain(node(ISSUED, CUSTOMER_RFC, '2320.00'));
  });

  it('once the SAT reports it cancelled, it gets no node and the voucher is named', async () => {
    await query(`UPDATE xml_documents SET sat_validation_status = 'cancelled' WHERE entity_id = $1 AND cfdi_uuid = $2`, [
      f.entityId, ISSUED.toLowerCase(),
    ]);
    const p = await vouchers(4);
    expect(p.xml).not.toContain(ISSUED);
    expect(p.hallazgos.map((h) => [h.check, h.severity, h.referencia])).toEqual([
      ['origin-cfdi-without-node', 'warning', entries.april.number],
    ]);
    expect(p.puedeEntregarse).toBe(true);
  });
});

describe('what is refused, by key, writing nothing', () => {
  const refusal = async (entry: string, uuid: string) => {
    const before = await supportRows();
    const err = await addEntrySupport(f.entityId, entry, uuid, f.userId).then(() => null, (e: unknown) => e);
    expect(await supportRows()).toBe(before);
    return (err as { messageKey?: { key: string } } | null)?.messageKey?.key;
  };

  it('a void entry', async () => {
    expect(await refusal(entries.voided.number, RECEIVED)).toBe('error.VALIDATION_ERROR.entry_support.void');
  });

  it('an entry whose document of origin already declares its CFDI', async () => {
    const billEntry = await createJournalEntry(
      f.entityId, fechaEnPeriodo(3, 20), JournalEntryType.STANDARD, 'Gasto',
      [
        { account_id: f.cuentas['6100'], debit_amount: '50.00', credit_amount: null, description: 'Gasto' },
        { account_id: f.roles.cxp, debit_amount: null, credit_amount: '50.00', description: 'Gasto' },
      ],
      f.userId, { sourceType: 'bill', sourceId: uuidv4(), autoPost: true }
    );
    expect(await refusal(billEntry.entry_number, RECEIVED)).toBe('error.VALIDATION_ERROR.entry_support.origin_declares_cfdi');
  });

  it('a UUID with no UUID shape, one this entity does not hold, one another entity holds, a cancelled one', async () => {
    expect(await refusal(entries.march.number, 'F-0042')).toBe('error.VALIDATION_ERROR.entry_support.uuid_shape');
    expect(await refusal(entries.march.number, uuidv4())).toBe('error.RESOURCE_NOT_FOUND.entry_support.cfdi');
    expect(await refusal(entries.march.number, SISTERS)).toBe('error.RESOURCE_NOT_FOUND.entry_support.cfdi');
    expect(await refusal(entries.march.number, CANCELLED)).toBe('error.VALIDATION_ERROR.entry_support.cfdi_cancelled');
  });
});
