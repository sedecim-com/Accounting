import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill } from './helpers/seeded-bill.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { reverseAloneAsBefore952 } from './helpers/legacy-entry.js';
import { JournalEntryType } from '../../src/types/index.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { construirDiot, SERIALIZADOR_SAT, type DiotConstruida } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper, type IvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { textIn } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-760 (#692) · THE IVA PAPER SUBTRACTS A RECEIVED CREDIT NOTE'S
// CREDITED VAT IN THE MONTH OF ITS ENTRY
//
// A received note takes its VAT out of 1135 up to what its bill still has
// parked, and the rest out of 1130 (MNE-001-555). The share out of 1130 had
// been credited, so the paper of the note's month takes it off the creditable
// side; the share out of 1135 was never credited, so nothing of it is.
//
// Every bill is a PPD of 1,000.00 + 160.00 dated 2026-04-06, seeded with its
// VAT in 1130, as the doors posted before cash-basis VAT (no door posts that
// today), and paid 1,044.00 on 2026-04-20, so it owes 116.00. Every note is
// 100.00 + 16.00 from the bill's vendor. Hand figures:
//
//   A  May: the note takes 16.00 from 1130. The paper reads 16 %: base
//      −100.00, VAT −16.00, traced to the note's entry; 1130 moved −16.00.
//   B  June: a hand reclassification moved 10.00 of the bill's VAT back to
//      1135 on 2026-04-30, so the note takes 10.00 from 1135 and 6.00 from
//      1130. The paper reads base −37.50 (100.00 × 6 / 16), VAT −6.00.
//   C  July: the note's entry is reversed on 2026-08-05. It counts in no
//      month: July and August each name it in the tie-out, July with the
//      amended return. A note reversed in its own month (September) leaves
//      nothing behind.
//
// MNE-001-791 (#1075) · THE DIOT AND ITS SAT FILE DECLARE THE NOTE
//
// SAT, «Instructivo para el armado del archivo de carga masiva, DIOT», Enero
// 2025, re-read on 2026-12-22 and quoted in src/ai/docs/payables.md: field 13,
// «Devoluciones, descuentos y bonificaciones / Actos o actividades totales
// pagados a la tasa del 16% de IVA», «debe ser igual o menor que el valor del
// campo anterior». §3.2 has no IVA field, so the note's IVA lowers field 22
// (LIVA art. 7o., third paragraph). Bills here are PUE with their VAT in 1130,
// which the DIOT declares whole in their month. Hand figures:
//
//   D  October: bill 1,000.00 + 160.00 and its note of 100.00 + 16.00:
//      12 = 1000, 13 = 100, 22 = 144.
//   E  January's bill, February's note, and a bill of 500.00 + 80.00 in
//      February: January keeps 12 = 1000, 22 = 160; February 500 / 100 / 64.
//   F  March: acts of 50.00 + 8.00 and a note of 100.00 + 16.00: 50 / 50 / 0,
//      and 50.00 + 8.00 named as declared in no field.
//   G  November: only the note from that vendor: no record of it; another
//      vendor's bill is declared alone.
//   H  December: an unpaid PPD whose note leaves 1135, paid 1,044.00: the
//      payment is already net, 12 = 900, 22 = 144, 13 empty.
// ============================================================

const NOTE = fs.readFileSync(path.join(__dirname, '..', 'golden', 'cfdi', 'nota-credito-ppd.xml'), 'utf8');
const VENDOR_RFC = 'SIN060101AB1';
const OTHER_RFC = 'LIM040404LM8';
const otherVendorId = uuidv4();
const svc = new PreRegistrationService();

let f: Fixture;
let vendorId: string;

const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;

/** The seeded bill, paid 1,044.00 on 2026-04-20: 116.00 left to owe. */
async function paidBill(): Promise<{ id: string; uuid: string; entryId: string }> {
  const bill = await seedBill(f, { vendorId, method: 'PPD', vatCode: '1130', date: '2026-04-06' });
  await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1044.00', paymentDate: '2026-04-20', paymentMethod: 'spei',
      applications: [{ documentId: bill.id, amountApplied: '1044.00' }] },
    f.userId
  );
  return bill;
}

/** The golden note, rewritten to 100.00 + 16.00 from the vendor on `billUuid`, dated `day`, uploaded and posted. */
async function postNote(
  billUuid: string, day: string, alsoOn?: string, { subtotal, vat } = { subtotal: '100.00', vat: '16.00' }
): Promise<{ uuid: string; entryId: string; lines: string[] }> {
  const uuid = uuidv4().toUpperCase();
  const xml = NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', uuid).replace('22B2B2B2-0002-4B02-8B02-B2B2B2B2B002', billUuid)
    .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${uuid.slice(0, 8)}"`).replaceAll('2026-08-20', day)
    .replace('  </cfdi:CfdiRelacionados>', alsoOn ? `    <cfdi:CfdiRelacionado UUID="${alsoOn}"/>\n  </cfdi:CfdiRelacionados>` : '  </cfdi:CfdiRelacionados>')
    .replaceAll('2320.00', '116.00').replaceAll('2000.00', subtotal).replaceAll('320.00', vat);
  const up = await svc.processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  await svc.processToAccounting(up.preRegistration, f.userId);
  const [entry] = await rows<{ id: string; lines: string[] }>(
    `SELECT je.id::text,
            (SELECT array_agg(a.code || ' ' || COALESCE(l.debit_amount, 0)::text || '/' || COALESCE(l.credit_amount, 0)::text
                              ORDER BY a.code, COALESCE(l.debit_amount, 0), COALESCE(l.credit_amount, 0))
               FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = je.id) AS lines
       FROM journal_entries je
      WHERE je.entity_id = $1 AND je.status = 'posted' AND je.source_type = 'vendor_credit_note' AND je.reference = $2`,
    [f.entityId, uuid]
  );
  return { uuid, entryId: entry.id, lines: entry.lines };
}

const paper = (month: number): Promise<IvaWorkpaper> =>
  buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
const diotOf = (month: number, client?: Parameters<typeof construirDiot>[0]['client']): Promise<DiotConstruida> =>
  construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month, client });
/** Fields 3, 12, 13, 22 and 37 of each record of the SAT file. */
const records = (d: DiotConstruida): string[][] =>
  SERIALIZADOR_SAT.serializar(d).split('\r\n').map((l) => l.split('|')).map((r) => [r[2], r[11], r[12], r[21], r[36]]);
const finding = (d: DiotConstruida, code: string) => d.hallazgos.filter((h) => h.codigo === code);
/** A PUE bill whose VAT the doors posted to 1130 before MNE-001-492: declared whole in its month. */
const pueBill = (date: string, amounts: { subtotal?: string; vat?: string } = {}, vendor = vendorId) =>
  seedBill(f, { vendorId: vendor, method: 'PUE', vatCode: '1130', date, ...amounts });
const tieOut = (wp: IvaWorkpaper) => wp.findings.filter((h) => h.codigo === 'IVA-WP-CREDITABLE-VS-LEDGER').map((h) => textIn(h.mensaje, 'es'))[0];
const noteLines = (wp: IvaWorkpaper) => wp.contributions.creditable.filter((c) => c.documentKind === 'credit_note');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-760 received credit note on the IVA paper');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id,
                          tipo_tercero, tipo_operacion)
     VALUES ($1, $2, 'V-760', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5, '04', '03'),
            ($6, $2, 'V-791', 'Limpieza Corporativa SA', $7, 'rfc', 'MXN', $4, $5, '04', '03')`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100'], otherVendorId, OTHER_RFC]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the paper of the note\'s month', () => {
  it('A · the 16.00 the note took out of 1130 is a negative line traced to its entry, and the tie-out is silent', async () => {
    const bill = await paidBill();
    const note = await postNote(bill.uuid, '2026-05-12');
    expect(note.lines).toEqual(['1130 0/16.0000', '2110 116.0000/0', '6100 0/100.0000']);

    const may = await paper(5);
    expect(may.ledger.iva_acreditable).toBe('-16.0000');
    expect(tieOut(may)).toBeUndefined();
    expect(may.figures.creditable.tasa16).toEqual({ base: '-100.0000', iva: '-16.0000' });
    expect(noteLines(may).map((c) => [c.entryIds, c.breakdown.tasa16])).toEqual([[[note.entryId], { base: '-100.0000', iva: '-16.0000' }]]);

    // MNE-001-791: the DIOT nets what the paper nets, so both tie to 1130.
    const diot = await diotOf(5);
    expect(diot.renglones.flatMap((r) => r.documentos).map((d) => [d.billId, d.creditNote, d.desglose.tasa16]))
      .toEqual([[bill.id, note.uuid, { base: '-100.0000', iva: '-16.0000' }]]);
    expect(diot.totales.ivaAcreditablePagado).toBe('-16.0000');
  }, 120_000);

  it('B · of a note that took 10.00 from 1135 and 6.00 from 1130, only the 6.00 is subtracted', async () => {
    const bill = await paidBill();
    // NOTE: by hand, so the split is partial: what `iva-ppd-reclass` writes, for 10.00 of the bill's VAT.
    await createJournalEntry(
      f.entityId, '2026-04-30', JournalEntryType.STANDARD, 'VAT of the bill back to pending (synthetic)',
      [
        { account_id: f.cuentas['1135'], debit_amount: '10.00', credit_amount: null, description: 'Pending' },
        { account_id: f.cuentas['1130'], debit_amount: null, credit_amount: '10.00', description: 'Creditable' },
      ],
      f.userId,
      { autoPost: true, sourceType: 'iva_reclass', sourceId: bill.entryId }
    );
    const note = await postNote(bill.uuid, '2026-06-09');
    expect(note.lines).toEqual(['1130 0/6.0000', '1135 0/10.0000', '2110 116.0000/0', '6100 0/100.0000']);

    const june = await paper(6);
    expect(june.ledger.iva_acreditable).toBe('-6.0000');
    expect(tieOut(june)).toBeUndefined();
    expect(june.figures.creditable.tasa16).toEqual({ base: '-37.5000', iva: '-6.0000' });
    expect(noteLines(june).map((c) => c.entryIds)).toEqual([[note.entryId]]);
    expect((await diotOf(6)).totales.desglose.tasa16).toEqual({ base: '-37.5000', iva: '-6.0000' });
  }, 120_000);

  it('C · a note whose entry is reversed counts in no month, and each month its entries moved 1130 names it', async () => {
    const bill = await paidBill();
    const note = await postNote(bill.uuid, '2026-07-08');
    // Reversed alone, as `entry reverse` could before MNE-001-952: the paper still reads such a note.
    await reverseAloneAsBefore952(note.entryId, f.userId, { reason: 'Synthetic correction', reversalDate: '2026-08-05' });

    const july = await paper(7);
    expect(noteLines(july)).toEqual([]);
    expect(july.figures.creditable.tasa16.iva).toBe('0.0000');
    expect(tieOut(july)).toContain(note.uuid);
    expect(tieOut(july)).toContain('CFF art. 32');
    const august = await paper(8);
    expect(noteLines(august)).toEqual([]);
    expect(tieOut(august)).toContain(note.uuid);
    expect(tieOut(august)).not.toContain('CFF art. 32');
    // MNE-001-791: nor in any DIOT, and each of the two months says so.
    for (const [month, own] of [[7, 'yes'], [8, 'no']] as const) {
      const diot = await diotOf(month);
      expect(diot.renglones).toEqual([]);
      expect(finding(diot, 'DIOT-CREDIT-NOTE-REVERSED')).toMatchObject([
        { severidad: 'aviso', mensaje: { params: { uuid: note.uuid, reversedOn: '2026-08-05', declaredHere: own } } },
      ]);
    }

    const again = await paidBill();
    const same = await postNote(again.uuid, '2026-09-03');
    await reverseAloneAsBefore952(same.entryId, f.userId, { reason: 'Synthetic correction', reversalDate: '2026-09-20' });
    const september = await paper(9);
    expect(noteLines(september)).toEqual([]);
    expect(tieOut(september)).toBeUndefined();
  }, 180_000);
});

describe('the DIOT of the note\'s month, and its SAT file (MNE-001-791)', () => {
  it('D · the bill in field 12, the note\'s base in field 13 without a sign, and field 22 net of the note\'s IVA', async () => {
    const bill = await pueBill('2026-10-05');
    await postNote(bill.uuid, '2026-10-20');
    const october = await diotOf(10);
    expect(records(october)).toEqual([[VENDOR_RFC, '1000', '100', '144', '']]);
    const wp = await paper(10);
    expect(october.totales.ivaAcreditablePagado).toBe('144.0000');
    expect(wp.ledger.iva_acreditable).toBe('144.0000');
    expect(wp.figures.creditable.tasa16).toEqual(october.totales.desglose.tasa16);
    expect(finding(october, 'DIOT-RETURNS-ABOVE-ACTS')).toEqual([]);
  }, 120_000);

  it('E · a note of a later month than its bill is declared in its own month; the bill\'s keeps its figures', async () => {
    const january = await pueBill('2026-01-10');
    await pueBill('2026-02-03', { subtotal: '500.00', vat: '80.00' });
    await postNote(january.uuid, '2026-02-12');
    expect(records(await diotOf(1))).toEqual([[VENDOR_RFC, '1000', '', '160', '']]);
    expect(records(await diotOf(2))).toEqual([[VENDOR_RFC, '500', '100', '64', '']]);
  }, 120_000);

  it('F · a note above the month\'s acts of its vendor is not refused: the field takes up to field 12, and the rest is named', async () => {
    const january = await pueBill('2026-01-11');
    await pueBill('2026-03-02', { subtotal: '50.00', vat: '8.00' });
    await postNote(january.uuid, '2026-03-12');
    const march = await diotOf(3);
    expect(march.totales.ivaAcreditablePagado).toBe('-8.0000');
    expect(records(march)).toEqual([[VENDOR_RFC, '50', '50', '0', '']]);
    expect(finding(march, 'DIOT-RETURNS-ABOVE-ACTS')).toMatchObject([
      { severidad: 'aviso', vendorId, mensaje: { params: { base: '50.00', iva: '8.00' } } },
    ]);
  }, 120_000);

  it('G · a vendor with a note and no acts in the month gets no record, and is named', async () => {
    const october = await pueBill('2026-10-06');
    await pueBill('2026-11-04', { subtotal: '200.00', vat: '32.00' }, otherVendorId);
    await postNote(october.uuid, '2026-11-12');
    const november = await diotOf(11);
    expect(records(november)).toEqual([[OTHER_RFC, '200', '', '32', '']]);
    expect(finding(november, 'DIOT-RETURNS-ABOVE-ACTS')).toMatchObject([
      { vendorId, mensaje: { params: { base: '100.00', iva: '16.00' } } },
    ]);
  }, 120_000);

  it('H · a note that only lowered VAT still in 1135 is not declared again: the payment is already net of it', async () => {
    const bill = await seedBill(f, { vendorId, method: 'PPD', vatCode: '1135', date: '2026-12-01' });
    const note = await postNote(bill.uuid, '2026-12-03');
    expect(note.lines).toContain('1135 0/16.0000');
    await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1044.00', paymentDate: '2026-12-10', paymentMethod: 'spei',
        applications: [{ documentId: bill.id, amountApplied: '1044.00' }] },
      f.userId
    );
    expect(records(await diotOf(12))).toEqual([[VENDOR_RFC, '900', '', '144', '']]);
  }, 120_000);
});

describe('several notes, and a bill the DIOT leaves out (MNE-001-791)', () => {
  it('I · a note spread over two bills declares each share, and the DIOT reads the notes in one statement whatever their number', async () => {
    const ctx = { tenantId: f.tenantId, entityId: f.entityId };
    await resolvePolicy(ctx, 'received_credit_note_spread', 'pro_rata_by_total', 'test@example.com');
    const [first, second] = [await pueBill('2026-04-02'), await pueBill('2026-04-03')];
    const reads = async (): Promise<{ d: DiotConstruida; statements: number }> => {
      let statements = 0;
      const d = await withTransaction(async (client) => {
        const real = client.query.bind(client);
        client.query = ((...args: Parameters<typeof real>) => {
          if ((args[1] as unknown[] | undefined)?.includes('vendor_credit_note')) statements += 1;
          return real(...args);
        }) as typeof client.query;
        try { return await diotOf(4, client); } finally { client.query = real; }
      });
      return { d, statements };
    };
    await postNote(first.uuid, '2026-04-08');
    const one = await reads();
    const spread = await postNote(first.uuid, '2026-04-09', second.uuid);
    const three = await reads();
    const notes = three.d.renglones.flatMap((r) => r.documentos).filter((d) => d.creditNote === spread.uuid);
    // Two bills of one total: half of the note each, 58.00 = 50.00 + 8.00.
    expect(notes.map((d) => d.desglose.tasa16)).toEqual([{ base: '-50.0000', iva: '-8.0000' }, { base: '-50.0000', iva: '-8.0000' }]);
    expect(three.d.hallazgos.filter((h) => h.severidad === 'bloqueante')).toEqual([]);
    expect(three.statements).toBe(one.statements);
    // The paper reads the same notes: each share used to block it, compared with the VAT of the whole CFDI.
    expect((await paper(4)).findings.filter((h) => h.codigo === 'DIOT-IVA-CABECERA')).toEqual([]);
  }, 120_000);

  it('J · the note of a bill paid on behalf of a third party is left out with it (diot_third_party_vat = exclude)', async () => {
    // NOTE: 1175 holds the role cxc_terceros, so the seeded entry is what MNE-001-1003 reads as such a bill.
    const bill = await seedBill(f, { vendorId, method: 'PUE', vatCode: '1175' as '1130', date: '2026-09-07' });
    const note = await postNote(bill.uuid, '2026-09-09');
    const september = await diotOf(9);
    expect(september.renglones).toEqual([]);
    expect(finding(september, 'DIOT-THIRD-PARTY-LEFT-OUT')).toMatchObject([
      { severidad: 'aviso', politica: 'diot_third_party_vat', mensaje: { params: { uuid: note.uuid } } },
    ]);
  }, 120_000);

  it('K · a note with no VAT is named, because the layout has no returns field at 0 %', async () => {
    const bill = await pueBill('2026-09-14', { subtotal: '1160.00', vat: '0.00' });
    const note = await postNote(bill.uuid, '2026-09-15', undefined, { subtotal: '116.00', vat: '0.00' });
    expect(finding(await diotOf(9), 'DIOT-CREDIT-NOTE-WITHOUT-VAT')).toMatchObject([
      { severidad: 'aviso', documentId: bill.id, mensaje: { params: { uuid: note.uuid, total: '116.00' } } },
    ]);
  }, 120_000);
});
