import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { registerVendorCreditCommand } from '../../src/cli/vendor-credit-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { drainAttestations, reverseJournalEntry, reverseWithinTransaction, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { postVendorCreditRefundEntry } from '../../src/services/accounting/ar-ap-posting.js';
import { addEntrySupport } from '../../src/services/accounting/entry-support-service.js';
import { refundVendorCredit } from '../../src/services/ap/vendor-credit-refund.js';
import { unapplyReceivedCreditNote } from '../../src/services/ap/vendor-credit-unapply.js';
import { refundCreditNote } from '../../src/services/ar/credit-note-refund.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { crearGrupoDeCotejo } from '../../src/services/banking/match-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { getVendorPayment } from '../../src/services/payments/vendor-payment-detail.js';
import { recordEntryTrace } from '../../src/services/payments/entry-trace-service.js';
import { applyVendorPayment, recordCustomerPayment, recordVendorPayment, reverseVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { getAgedPayables } from '../../src/services/reporting/report-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import type { AppError } from '../../src/utils/errors.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// MNE-001-1251 (#1529) · THE VENDOR GIVES BACK IN MONEY WHAT ITS NOTE LEFT
//
// A bill of 1,160.00 (1,000.00 + 160.00) of 20 August 2026 paid on the 31st,
// and a note of 116.00 (100.00 + 16.00) of 10 September on it. Hand figures:
//
//   the note, 10 September     DR 1150 116.00 / CR 1130 16.00 · CR 6100 100.00
//   deposit of 50.00, 5 Oct    DR bank  50.00 / CR 1150 50.00      left  66.00
//   deposit of 66.00, 6 Oct    DR bank  66.00 / CR 1150 66.00      left   0.00
//
// The note lowered the creditable VAT in September (LIVA art. 7o., third
// paragraph), so no deposit moves VAT: September is -16.00 and October 0.00
// before and after it. Synthetic parties; runs as superuser like its siblings.
// ============================================================

const cfdi = (...file: string[]) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
const BILL = cfdi('fixtures', 'cfdi', 'factura-consultoria-2001.xml')
  .replaceAll('8000.00', '1000.00').replaceAll('9280.00', '1160.00').replaceAll('1280.00', '160.00');
const NOTE = cfdi('golden', 'cfdi', 'nota-credito-ppd.xml');
const RELATED = '<cfdi:CfdiRelacionado UUID="22B2B2B2-0002-4B02-8B02-B2B2B2B2B002"/>';
const VENDOR_RFC = 'SIN060101AB1';
const svc = new PreRegistrationService();
type Row = Record<string, unknown>;
interface Bill { id: string; uuid: string; number: string }
interface Credit { id: string; number: string; note: string; bill: Bill }

let f: Fixture;
let vendorId: string;
let bankId: string;

const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;
const keyOf = (act: Promise<unknown>) => act.then(() => 'accepted', (e: { messageKey?: { key: string }; code?: string }) => e.messageKey?.key ?? e.code);

async function bill(): Promise<Bill> {
  const uuid = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(
    f.entityId, BILL.replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Folio="2001"', `Folio="${uuid.slice(0, 8)}"`), 'manual_upload', f.userId
  );
  const posted = (await svc.processToAccounting(up.preRegistration, f.userId)).bill as { id: string; bill_number: string };
  return { id: posted.id, uuid, number: posted.bill_number };
}

/** A bill paid in full, and the 116.00 its note left with the vendor. */
async function credit(): Promise<Credit> {
  const b = await bill();
  await recordVendorPayment(
    { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: '2026-08-31', paymentMethod: 'spei',
      bankAccountId: bankId, applications: [{ documentId: b.id, amountApplied: '1160.00', discountAmount: '0' }] } as never,
    f.userId
  );
  const note = uuidv4().toUpperCase();
  const up = await svc.processXMLUpload(
    f.entityId,
    NOTE.replace('55E5E5E5-0005-4E05-8E05-E5E5E5E5E005', note).replace(RELATED, `<cfdi:CfdiRelacionado UUID="${b.uuid}"/>`)
      .replaceAll('2320.00', '116.00').replaceAll('2000.00', '100.00').replaceAll('"320.00"', '"16.00"')
      .replace('CON850101AB3', VENDOR_RFC).replace('Folio="501"', `Folio="${note.slice(0, 8)}"`).replaceAll('2026-08-20', '2026-09-10'),
    'manual_upload', f.userId
  );
  await svc.processToAccounting(up.preRegistration, f.userId);
  const [row] = await rows<{ id: string; number: string }>(
    `SELECT id, payment_number AS number FROM vendor_payments WHERE entity_id = $1 AND credit_note_uuid = $2`, [f.entityId, note]
  );
  return { ...row, note, bill: b };
}

const refund = (c: Credit, date: string, amount?: string, dryRun = false) =>
  refundVendorCredit(f.entityId, c.number, { date, amount }, f.userId, { dryRun });
const apply = (c: Credit, to: Bill, amount: string, date: string) =>
  applyVendorPayment(f.entityId, c.id, [{ documentId: to.id, amountApplied: amount }], f.userId, { date });
const undoNote = (c: Credit, date: string) =>
  unapplyReceivedCreditNote(f.entityId, { note: c.note, billId: c.bill.id, reason: 'the vendor cancelled it', date }, f.userId);
const undoRefund = (entryId: string, reversalDate: string) =>
  reverseJournalEntry(entryId, f.userId, { reason: 'the deposit bounced', reversalDate });

/** What the payables aging lists of this balance: today, or at the end of a day. */
async function left(c: Credit, asOf?: string): Promise<string | null> {
  const aging = await getAgedPayables(f.entityId, asOf ? { asOfDate: asOf, reconstruct: true } : { asOfDate: '2026-12-01' });
  const row = aging.vendor_credits.find((v) => v.credit_number === c.number);
  return row ? Number(row.amount_left).toFixed(2) : null;
}
const linesOf = async (entryId: string) => (await rows<{ line: string }>(
  `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
     FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id JOIN journal_entries je ON je.id = l.journal_entry_id
    WHERE je.id = $1 AND je.entity_id = $2 ORDER BY a.code COLLATE "C"`, [entryId, f.entityId]
)).map((r) => r.line);
/** What 1150 holds over the whole ledger, debit positive: every case here leaves its own balance at zero or says what it left. */
const onAccount = async () => (await rows<{ s: string }>(
  `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS s
     FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
    WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = '1150'`, [f.entityId]
))[0].s;
/** The creditable VAT of a month, three ways: the DIOT, the IVA paper and its ledger. */
const vatOf = async (month: number) => {
  const at = { tenantId: f.tenantId, entityId: f.entityId };
  const diot = await construirDiot({ ...at, anio: 2026, mes: month });
  const paper = await buildIvaWorkpaper({ ...at, year: 2026, month });
  return {
    vat: [diot.totales.ivaAcreditablePagado, paper.figures.creditable.tasa16.iva, paper.ledger.iva_acreditable].map(Number),
    diot: diot.totales, figures: paper.figures, codes: [...diot.hallazgos, ...paper.findings].map((h) => h.codigo),
  };
};
const refundsPosted = async (c: Credit) => (await rows(
  `SELECT id FROM journal_entries WHERE entity_id = $1 AND source_type = 'vendor_credit_refund' AND source_id = $2`, [f.entityId, c.id]
)).length;

/** One leaf of `family` in process: its exit code, the key it refused with and what it printed. `during` runs while the question waits. */
async function leaf(family: 'entry' | 'vendor-credit' | 'credit-note', argv: string[], entityId = f.entityId, during?: () => Promise<unknown>): Promise<{ code: number; key?: string; out: string }> {
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((k) => [k, String]));
  let code = 0;
  let key: string | undefined;
  let out = '';
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine').exitOverride();
    const register = { entry: registerEntryCommand, 'vendor-credit': registerVendorCreditCommand, 'credit-note': registerCreditNoteCommand }[family];
    register(program, {
      palette: plain, shutdown: (n: number) => { code = n; }, home: '/tmp/mnemosine-tests-no-home',
      confirm: async () => { await during?.(); return true; },
      reportError: (e: { key?: string; messageKey?: { key: string } }) => { key = e.key ?? e.messageKey?.key; code = exitCodeFor(e); },
    } as never);
    await program.parseAsync(['node', 'mnemosine', family, ...argv, '-e', entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = write;
  }
  return { code, key, out };
}
const entryLeaf = async (...argv: string[]) => {
  const { code, key } = await leaf('entry', [...argv, '--reason', 'by mistake']);
  return { code, key };
};

/**
 * Runs `other` in the middle of `act`: beside its first statement that matches, before or after it. It waits for `other`
 * two seconds at most, so what a lock holds back goes on once `act` ends. Both end before this returns.
 */
async function during<T>(statement: RegExp, side: 'before' | 'after', other: () => Promise<unknown>, act: () => Promise<T>): Promise<T> {
  const send = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  let started: Promise<unknown> | undefined;
  const beside = () => {
    started = other();
    return Promise.race([started, new Promise((resolve) => { setTimeout(resolve, 2000); })]);
  };
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: unknown, ...a: unknown[]): unknown {
    const text = typeof a[0] === 'string' ? a[0] : String((a[0] as { text?: string } | undefined)?.text ?? '');
    if (started || !statement.test(text)) return send.apply(this, a);
    if (side === 'before') return beside().then(() => send.apply(this, a));
    const callback = a.at(-1);
    if (typeof callback !== 'function') return Promise.resolve(send.apply(this, a)).then(async (x) => { await beside(); return x; });
    return send.apply(this, [...a.slice(0, -1), (...back: unknown[]) => { void beside().finally(() => { (callback as (...b: unknown[]) => void)(...back); }); }]);
  } as never);
  try {
    return await act();
  } finally {
    spy.mockRestore();
    expect(started, 'the statement was reached').toBeDefined();
    await started;
  }
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1251 vendor credit given back in money');
  const [{ email }] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'lineas_factura_desde', 'conceptos_cfdi', email);
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by, default_expense_account_id)
     VALUES ($1, $2, 'V-1251', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4, $5)`,
    [vendorId, f.entityId, VENDOR_RFC, f.userId, f.cuentas['6100']]
  );
  bankId = uuidv4();
  const ledger = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, '1112-1251', 'Banco 1251', 'asset', 'current_assets', $2, 'debit', $3)`, [ledger, f.entityId, f.userId]
  );
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, 'Operativa 1251', 'BBVA México', $3, 'MXN', 'checking')`, [bankId, f.entityId, ledger]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the whole 116.00 given back', () => {
  it('DR bank 116.00, CR 1150 116.00: the balance leaves the aging from the day of the deposit, and no VAT moves', async () => {
    const c = await credit();
    const before = [await vatOf(9), await vatOf(10)];
    expect([before[0].vat, before[1].vat]).toEqual([[-16, -16, -16], [0, 0, 0]]);

    const rehearsed = await refund(c, '2026-10-05', undefined, true);
    expect(rehearsed).toMatchObject({ amount: '116.00', leftBefore: '116.00', leftAfter: '0.00', dryRun: true });
    expect([await refundsPosted(c), await left(c)]).toEqual([0, '116.00']);

    const done = await refund(c, '2026-10-05');
    expect(done).toMatchObject({ creditNumber: c.number, note: c.note, amount: '116.00', leftAfter: '0.00', bankAccount: { name: 'Operativa 1251' }, warnings: [] });
    expect(await linesOf(done.entryId)).toEqual(['1112-1251 116.00/0.00', '1150 0.00/116.00']);
    expect(await onAccount()).toBe('0.00');
    expect([await left(c), await left(c, '2026-10-04'), await left(c, '2026-10-05')]).toEqual([null, '116.00', null]);
    expect(await keyOf(refund(c, '2026-10-05'))).toBe('vendor_credit.refund.nothing_left');
    expect([await vatOf(9), await vatOf(10)]).toEqual(before);

    const [audit] = await rows<{ new_values: Row }>(
      `SELECT new_values FROM audit_log WHERE entity_type = 'vendor_payments' AND entity_id = $1 AND new_values->>'evento' = 'refund'`, [c.id]
    );
    expect(audit.new_values).toMatchObject({ payment_number: c.number, amount: '116.00', entry: done.entryNumber, left: '0.00' });
  }, 180_000);
});

describe('50.00 of the 116.00 given back', () => {
  let c: Credit;
  let entry: { entryId: string; entryNumber: string };

  it('leaves 66.00, on every reading and only from its day', async () => {
    c = await credit();
    expect(await keyOf(refund(c, '2026-10-05', '116.01'))).toBe('vendor_credit.refund.exceeds_left');
    expect(await keyOf(refund(c, '2026-10-05', '50.005'))).toBe('vendor_credit.refund.amount_invalid');
    for (const typed of ['0', '0.00', '', 'abc', '1,0.00', '0x10', '1e1', '-5', ' ', 'Infinity', 'NaN']) {
      await expect(refund(c, '2026-10-05', typed), typed).rejects.toMatchObject({
        statusCode: 422, messageKey: { key: 'vendor_credit.refund.amount_invalid', params: { credit: c.number, amount: typed } },
      });
    }
    expect(await keyOf(refund(c, '2026-09-09', '50.00'))).toBe('vendor_credit.refund.date');
    expect(await keyOf(refund(c, '2999-01-01', '50.00'))).toBe('vendor_credit.refund.date');
    expect(await refundsPosted(c)).toBe(0);

    entry = await refund(c, '2026-10-05', '50.00');
    expect(await linesOf(entry.entryId)).toEqual(['1112-1251 50.00/0.00', '1150 0.00/50.00']);
    expect([await left(c), await left(c, '2026-10-04'), await left(c, '2026-10-05')]).toEqual(['66.00', '116.00', '66.00']);
    expect(await onAccount()).toBe('66.00');
    expect(await keyOf(refund(c, '2026-10-05', '70.00'))).toBe('vendor_credit.refund.exceeds_left');
  }, 180_000);

  it('70.00 of it does not settle another bill, 66.00 does, and never before the day of the deposit', async () => {
    const other = await bill();
    expect(await keyOf(apply(c, other, '70.00', '2026-10-06'))).toBe('error.VALIDATION_ERROR.payment.on_account_short');
    expect(await keyOf(apply(c, other, '66.00', '2026-10-04'))).toBe('payment.apply.date_before_last_event');
    const applied = await apply(c, other, '66.00', '2026-10-06');
    expect([applied.remanenteAnterior, applied.remanenteNuevo]).toEqual(['66.00', '0.00']);
    expect([await left(c), await onAccount()]).toEqual([null, '0.00']);
    const off = await unapplyVendorPayment(f.entityId, c.id, { billId: other.id, reason: 'wrong bill', date: '2026-10-07' }, f.userId);
    expect(off.remainingOnAccount).toBe('66.00');
    expect(await keyOf(refund(c, '2026-10-06', '1.00'))).toBe('vendor_credit.refund.not_free_on_date');
  }, 180_000);

  it('the note is not undone, nor the balance reversed as a payment, while the refund stands', async () => {
    await expect(undoNote(c, '2026-10-20')).rejects.toMatchObject({
      messageKey: { key: 'vendor_credit.unapply.credit_refunded', params: { credit: c.number, entry: entry.entryNumber } },
    });
    expect(await keyOf(reverseVendorPayment(f.entityId, c.id, { reason: 'x' }, f.userId))).toBe('payment.reverse.vendor_credit');
  }, 60_000);

  it('`entry reverse` gives the 50.00 back from the day of its mirror; until then nothing new uses them', async () => {
    await undoRefund(entry.entryId, '2026-10-15');
    expect([await left(c), await left(c, '2026-10-14'), await left(c, '2026-10-15')]).toEqual(['116.00', '66.00', '116.00']);
    expect(await onAccount()).toBe('116.00');
    const other = await bill();
    expect(await keyOf(apply(c, other, '116.00', '2026-10-14'))).toBe('payment.apply.date_before_last_event');
    expect(await keyOf(refund(c, '2026-10-14', '116.00'))).toBe('vendor_credit.refund.not_free_on_date');
    expect(await keyOf(undoNote(c, '2026-10-14'))).toBe('vendor_credit.unapply.before_credit_undo');
    expect(await undoNote(c, '2026-10-20')).toMatchObject({ credit: { number: c.number, amount: '116.00' } });
    expect(await onAccount()).toBe('0.00');
    expect(await keyOf(refund(c, '2026-10-21'))).toBe('vendor_credit.refund.nothing_left');
  }, 180_000);
});

describe('what it refuses, and what two at once leave', () => {
  it('two refunds of the whole at the same time post one entry', async () => {
    const c = await credit();
    const outcomes = await Promise.all([keyOf(refund(c, '2026-10-05')), keyOf(refund(c, '2026-10-05'))]);
    expect(outcomes.sort()).toEqual(['accepted', 'vendor_credit.refund.nothing_left']);
    expect([await refundsPosted(c), await onAccount()]).toEqual([1, '0.00']);
  }, 180_000);

  it('a payment is not such a balance, nor is another entity\'s', async () => {
    const c = await credit();
    const [payment] = await rows<{ n: string }>(
      `SELECT payment_number AS n FROM vendor_payments WHERE entity_id = $1 AND payment_method = 'spei' LIMIT 1`, [f.entityId]
    );
    expect(await keyOf(refundVendorCredit(f.entityId, payment.n, {}, f.userId))).toBe('vendor_credit.refund.not_a_credit');
    expect(await keyOf(refundVendorCredit(uuidv4(), c.id, {}, f.userId))).toBe('vendor_credit.refund.not_a_credit');
    // By its id too; it closes the case at zero.
    expect(await refundVendorCredit(f.entityId, c.id, { date: '2026-10-05' }, f.userId)).toMatchObject({ creditNumber: c.number });
  }, 180_000);

  it('a closed month takes no refund', async () => {
    const c = await credit();
    const set = (status: string) => query(`UPDATE fiscal_periods SET status = $1 WHERE id = $2 AND entity_id = $3`, [status, f.periodos[10], f.entityId]);
    await set('hard_close');
    try {
      await expect(refund(c, '2026-10-05')).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      expect(await refundsPosted(c)).toBe(0);
    } finally {
      await set('open');
    }
    await refund(c, '2026-10-05');
  }, 180_000);
});

describe('the mirror that undid a refund', () => {
  const MIRROR = { code: 'REFUND_MIRROR_NOT_REVERSIBLE', messageKey: { key: 'error.REFUND_MIRROR_NOT_REVERSIBLE' } };
  let c: Credit;
  let first: { entryId: string; entryNumber: string };
  let mirror: { id: string; entry_number: string };

  it('is refused by the terminal, the API and any path to the reversal, so the money is never free twice', async () => {
    const start = Number(await onAccount());
    c = await credit();
    first = await refund(c, '2026-10-05');
    mirror = await undoRefund(first.entryId, '2026-10-15');
    expect(Number(await onAccount()) - start).toBe(116);

    await expect(reverseJournalEntry(mirror.id, f.userId, { reason: 'x', reversalDate: '2026-10-16' })).rejects.toMatchObject({
      ...MIRROR,
      messageKey: { ...MIRROR.messageKey, params: { entry: mirror.entry_number, refund: first.entryNumber, document: c.number, command: 'vendor-credit refund record', amount: '116.00', bank: bankId, account: 'Operativa 1251', ledger: '1112-1251' } },
    });
    await expect(voidJournalEntry(mirror.id, f.userId, 'x', { mirrorDate: '2026-10-16' })).rejects.toMatchObject(MIRROR);
    // `batch reverse`, the closing and the documents' undos all post through this core.
    await expect(withTransaction(async (client) => {
      const { rows: [entry] } = await client.query(`SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE`, [mirror.id]);
      return reverseWithinTransaction(client, entry, f.userId, 'x', '2026-10-16');
    })).rejects.toMatchObject(MIRROR);

    for (const verb of ['reverse', 'void']) {
      for (const flag of ['--dry-run', '--yes']) {
        expect(await entryLeaf(verb, mirror.entry_number, flag), `${verb} ${flag}`).toEqual({ code: 5, key: MIRROR.messageKey.key });
      }
    }
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(f));
    try {
      for (const [route, body] of [['reverse', {}], ['void', { reason: 'by mistake' }]] as const) {
        const answer = await pedir(s, 'POST', `/v1/journal-entries/${mirror.id}/${route}`, body);
        expect([answer.status, (answer.body.errors as Array<{ code: string }>)[0].code], route).toEqual([422, MIRROR.code]);
      }
    } finally {
      await s.cerrar();
    }
    expect(Number(await onAccount()) - start).toBe(116);
  }, 180_000);

  it('the refund is recorded again instead, once, and `payment show` lists both', async () => {
    const again = await refund(c, '2026-10-15');
    expect(await keyOf(refund(c, '2026-10-15'))).toBe('vendor_credit.refund.nothing_left');
    expect((await getVendorPayment(f.entityId, c.number)).refunds).toEqual([
      { entry_number: first.entryNumber, date: '2026-10-05', amount: '116.00', reversed_on: '2026-10-15' },
      { entry_number: again.entryNumber, date: '2026-10-15', amount: '116.00', reversed_on: null },
    ]);
  }, 60_000);
});

describe('the day of a refund recorded after a later correction', () => {
  it('66.00 never used go back on their day, though 50.00 were taken off a bill later', async () => {
    const c = await credit();
    const other = await bill();
    await apply(c, other, '50.00', '2026-10-06');
    await unapplyVendorPayment(f.entityId, c.id, { billId: other.id, reason: 'wrong bill', date: '2026-10-20' }, f.userId);
    // Free from 10 October on: 66.00 until the 19th, 116.00 from the 20th.
    await expect(refund(c, '2026-10-10', '66.01')).rejects.toMatchObject({
      messageKey: { key: 'vendor_credit.refund.not_free_on_date', params: { credit: c.number, date: '2026-10-10', free: '66.00', amount: '66.01', since: '2026-10-20' } },
    });
    expect((await refund(c, '2026-10-10', '66.00')).leftAfter).toBe('50.00');
    expect([await left(c, '2026-10-09'), await left(c, '2026-10-10'), await left(c, '2026-10-20')]).toEqual(['66.00', null, '50.00']);
    await refund(c, '2026-10-20');
  }, 180_000);

  it('a later use counts too: free on the day itself is not enough', async () => {
    const c = await credit();
    const other = await bill();
    await apply(c, other, '116.00', '2026-10-10');
    await unapplyVendorPayment(f.entityId, c.id, { billId: other.id, reason: 'wrong bill', date: '2026-10-20' }, f.userId);
    expect(await left(c, '2026-10-05')).toBe('116.00');
    expect(await keyOf(refund(c, '2026-10-05', '1.00'))).toBe('vendor_credit.refund.not_free_on_date');
    await refund(c, '2026-10-20');
  }, 180_000);

  it('undone on its own day, a refund is recorded again on that day', async () => {
    const c = await credit();
    const wrong = await refund(c, '2026-10-05', '100.00');
    await undoRefund(wrong.entryId, '2026-10-05');
    expect((await refund(c, '2026-10-05')).leftAfter).toBe('0.00');
  }, 180_000);
});

describe('the bank and the vouchers', () => {
  it('the statement line pairs with the refund by `bank match create`, and its voucher carries the note\'s CFDI', async () => {
    const c = await credit();
    const done = await refund(c, '2026-11-05');
    const [line] = await rows<{ id: string }>(
      `SELECT l.id FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.id = $1 AND je.entity_id = $2 AND l.debit_amount > 0`, [done.entryId, f.entityId]
    );
    const [statement, tx] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
         opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
       VALUES ($1, $2, $3, '2026-11-01', '2026-11-30', 0, 116, 'MXN', 'csv', $4, $5)`,
      [statement, f.entityId, bankId, uuidv4().replace(/-/g, '') + 'e'.repeat(32), f.userId]
    );
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched, statement_id)
       VALUES ($1, $2, '2026-11-05', 116, 'credit', 'SPEI RECIBIDO SERVICIOS INTEGRALES', false, $3)`, [tx, bankId, statement]
    );
    const group = await crearGrupoDeCotejo(
      { tenantId: f.tenantId, entityId: f.entityId } as never, { cuentaId: bankId, banco: [tx], libros: [{ id: line.id }] }, { userId: f.userId } as never
    );
    expect([group.cuadre.totalBanco, group.cuadre.totalLibros, group.residual].map(Number)).toEqual([116, 116, 0]);

    const vouchers = () => generarPolizas(f.entityId, { periodo: f.periodos[11], solicitud: { tipo: 'AF', numOrden: 'ABC1234567/26' }, dryRun: true });
    const untraced = await vouchers();
    expect(untraced.xml).toContain(`UUID_CFDI="${c.note}" RFC="${VENDOR_RFC}" MontoTotal="116.00"`);
    // The deposit has no payment behind it: the finding names the command that records its trace, and that command takes it.
    expect(JSON.stringify(untraced.hallazgos)).toContain(`entry trace record ${done.entryNumber} --bank <cuenta>`);
    await recordEntryTrace(
      f.entityId, done.entryId,
      { bankAccountId: bankId, method: 'other', satMethod: '99', beneficiary: 'Entidad de Prueba SA de CV', beneficiaryRfc: 'EPR010101AB1' } as never,
      'bank statement', f.userId
    );
    const traced = await vouchers();
    expect([traced.hallazgos, traced.puedeEntregarse]).toEqual([[], true]);
    // Its CFDI is already declared, so it is not linked a second time.
    expect(await keyOf(addEntrySupport(f.entityId, done.entryId, c.note, f.userId))).toBe('error.VALIDATION_ERROR.entry_support.origin_declares_cfdi');
  }, 180_000);

  it('the mirror of a refund is held for its trace as the mirror of a payment is', async () => {
    const vouchers = async () => (await generarPolizas(f.entityId, { periodo: f.periodos[12], solicitud: { tipo: 'AF', numOrden: 'ABC1234567/26' }, dryRun: true })).hallazgos;
    const c = await credit();
    const done = await refund(c, '2026-12-01');
    const undone = await undoRefund(done.entryId, '2026-12-02');
    const paid = await recordVendorPayment(
      { entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1160.00', paymentDate: '2026-12-01', paymentMethod: 'spei', bankAccountId: bankId,
        applications: [{ documentId: (await bill()).id, amountApplied: '1160.00', discountAmount: '0' }] } as never, f.userId
    );
    const [payment] = (await reverseVendorPayment(f.entityId, paid.paymentId, { reason: 'returned', date: '2026-12-02' }, f.userId)).reversals;
    const held = (entry: string) => vouchers().then((all) => all.filter((h) => h.referencia === entry).map((h) => [h.check, h.severity]));
    expect(await held(undone.entry_number)).toEqual([['poliza-con-dinero-sin-rastro', 'blocking']]);
    expect(await held(payment.entryNumber)).toEqual(await held(undone.entry_number));
    await expect(recordEntryTrace(
      f.entityId, undone.id,
      { bankAccountId: bankId, method: 'other', satMethod: '99', beneficiary: 'Entidad de Prueba SA de CV', beneficiaryRfc: 'EPR010101AB1' } as never,
      'bank statement', f.userId
    )).rejects.toThrow();
  }, 180_000);
});

describe('the amount that was confirmed, and the key of the act', () => {
  const record = (c: Credit, args: string[], entityId?: string, during?: () => Promise<unknown>) =>
    leaf('vendor-credit', ['refund', 'record', c.number, '--date', '2026-10-05', ...args], entityId, during);
  const auditsOf = async (c: Credit) => (await rows(
    `SELECT id FROM audit_log WHERE entity_id = $1 AND entity_type = 'vendor_payments' AND new_values->>'evento' = 'refund'`, [c.id]
  )).length;

  it('the balance that grows while the question waits is not given back: 66.00 confirmed, 66.00 posted', async () => {
    const c = await credit();
    const first = await refund(c, '2026-10-05', '50.00');
    const done = await record(c, [], undefined, () => undoRefund(first.entryId, '2026-10-05'));
    expect(done).toMatchObject({ code: 0 });
    expect(done.out).toContain('66.00');
    expect(await left(c)).toBe('50.00');
    await refund(c, '2026-10-05');
  }, 180_000);

  it('the balance that shrinks while the question waits refuses the act, and nothing is posted by it', async () => {
    const c = await credit();
    const done = await record(c, [], undefined, () => refund(c, '2026-10-05', '50.00'));
    expect(done.key).toBe('vendor_credit.refund.exceeds_left');
    expect(done.code).not.toBe(0);
    expect([await refundsPosted(c), await left(c)]).toEqual([1, '66.00']);
    await refund(c, '2026-10-05');
  }, 180_000);

  it('two partial refunds of 50.00 at once with one new key post one entry and one audit row, and leave 66.00', async () => {
    const c = await credit();
    const key = { scope: 'vendor-credit refund record', clave: uuidv4(), payloadHash: 'one act' };
    const ask = () => refundVendorCredit(f.entityId, c.number, { date: '2026-10-05', amount: '50.00' }, f.userId, { key });
    const answers = await Promise.all([ask(), ask()]);
    expect(answers.map((a) => a.repeated).sort()).toEqual([false, true]);
    expect(answers[0].entryNumber).toBe(answers[1].entryNumber);
    expect([await refundsPosted(c), await auditsOf(c), await left(c)]).toEqual([1, 1, '66.00']);
    // Another act under the same key is a conflict; a refused act leaves its key free.
    expect(await keyOf(refundVendorCredit(f.entityId, c.number, { amount: '1.00' }, f.userId, { key: { ...key, payloadHash: 'another act' } })))
      .toBe('error.RESOURCE_ALREADY_EXISTS.idempotency_key');
    const free = { ...key, clave: uuidv4() };
    expect(await keyOf(refundVendorCredit(f.entityId, c.number, { date: '2026-10-05', amount: '70.00' }, f.userId, { key: free }))).toBe('vendor_credit.refund.exceeds_left');
    expect(await refundVendorCredit(f.entityId, c.number, { date: '2026-10-05', amount: '66.00' }, f.userId, { key: free })).toMatchObject({ repeated: false, leftAfter: '0.00' });
  }, 180_000);

  it('the key of one entity never answers in another of the same tenant', async () => {
    const c = await credit();
    const sister = await crearEntidadHermana(f, 'MNE-001-1251 sister');
    const [user] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
    const args = ['--amount', '50.00', '--yes', '--idempotency-key', uuidv4(), '--user', user.email];
    const first = await record(c, args);
    expect(first.code).toBe(0);
    expect(await record(c, args)).toEqual(first);
    const other = await record(c, args, sister.entityId);
    expect(other).toEqual({ code: 6, key: 'error.RESOURCE_ALREADY_EXISTS.idempotency_key', out: '' });
    expect([await refundsPosted(c), await left(c)]).toEqual([1, '66.00']);
    await refund(c, '2026-10-05');
  }, 180_000);
});

describe('two acts on the same balance at once', () => {
  const REMAINING = /AS remaining FROM vendor_payments/;
  const LOOKED = /SELECT payload_hash, resultado FROM idempotency_keys/;
  const [NOTHING, SHORT] = ['payment.apply.date_before_last_event', 'error.VALIDATION_ERROR.payment.on_account_short'];

  it('116.00 are not applied on the 6th while 50.00 of them come back on the 10th: before, after or in the middle', async () => {
    for (const order of ['undone first', 'applied first', 'undone in the middle'] as const) {
      const c = await credit();
      const other = await bill();
      const given = await refund(c, '2026-10-05', '50.00');
      const undo = () => undoRefund(given.entryId, '2026-10-10');
      const use = () => keyOf(apply(c, other, '116.00', '2026-10-06'));
      if (order === 'undone first') await undo();
      const answer = order === 'undone in the middle' ? await during(REMAINING, 'before', undo, use) : await use();
      if (order === 'applied first') await undo();
      expect(answer, order).toBe(order === 'undone first' ? NOTHING : SHORT);
      expect([await left(c, '2026-10-06'), await left(c, '2026-10-10')], order).toEqual(['66.00', '116.00']);
      await refund(c, '2026-10-10');
    }
  }, 300_000);

  it('a request that arrives while the same one commits answers its entry, asks nothing and posts nothing: 50.00, 70.00 and 116.00', async () => {
    const [user] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
    const record = (c: Credit, amount: string, key: string, asked?: () => Promise<unknown>) => leaf(
      'vendor-credit', ['refund', 'record', c.number, '--date', '2026-10-05', '--amount', amount, '--idempotency-key', key, '--user', user.email], f.entityId, asked
    );
    for (const amount of ['50.00', '70.00', '116.00']) {
      const c = await credit();
      const key = uuidv4();
      const asked = vi.fn(async () => undefined);
      let first: unknown;
      const second = await during(LOOKED, 'after', async () => { first = await record(c, amount, key); }, () => record(c, amount, key, asked));
      expect(first, amount).toMatchObject({ code: 0 });
      expect(second, amount).toEqual(first);
      expect(asked, amount).not.toHaveBeenCalled();
      expect([await refundsPosted(c), await left(c)], amount).toEqual([1, amount === '116.00' ? null : (116 - Number(amount)).toFixed(2)]);
      if (amount !== '116.00') await refund(c, '2026-10-05');
    }
    // Another amount under the same key is a conflict, also in the middle.
    const c = await credit();
    const key = uuidv4();
    const other = await during(LOOKED, 'after', () => record(c, '50.00', key), () => record(c, '70.00', key));
    expect(other).toEqual({ code: 6, key: 'error.RESOURCE_ALREADY_EXISTS.idempotency_key', out: '' });
    expect([await refundsPosted(c), await left(c)]).toEqual([1, '66.00']);
    await refund(c, '2026-10-05');
  }, 300_000);
});

describe('the accounts of the entry that was confirmed', () => {
  const record = async (c: Credit, asked?: () => Promise<unknown>) => {
    const [user] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
    return leaf('vendor-credit', ['refund', 'record', c.number, '--date', '2026-10-05', '--user', user.email], f.entityId, asked);
  };
  const setActive = (active: boolean) => query('UPDATE bank_accounts SET is_active = $2 WHERE id = $1', [bankId, active]);
  const debited = async (c: Credit) => (await rows<{ id: string }>(
    `SELECT id FROM journal_entries WHERE entity_id = $1 AND source_type = 'vendor_credit_refund' AND source_id = $2`, [f.entityId, c.id]
  )).map((e) => e.id);

  it('a bank account that appears, or is linked elsewhere, while the question waits stops the act; with none all along the bank role takes it', async () => {
    const c = await credit();
    await setActive(false);
    try {
      const moved = await record(c, () => setActive(true));
      expect(moved).toMatchObject({ code: 6, key: 'refund.accounts_changed' });

      const [{ ledger }] = await rows<{ ledger: string }>('SELECT gl_account_id AS ledger FROM bank_accounts WHERE id = $1', [bankId]);
      const link = (id: string) => query('UPDATE bank_accounts SET gl_account_id = $2 WHERE id = $1', [bankId, id]);
      const relinked = await record(c, () => link(f.cuentas['1120'] ?? f.cuentas['1110']));
      await link(ledger);
      expect(relinked).toMatchObject({ code: 6, key: 'refund.accounts_changed' });
      expect([await refundsPosted(c), await left(c)]).toEqual([0, '116.00']);

      await setActive(false);
      expect(await record(c)).toMatchObject({ code: 0 });
      const [entry] = await debited(c);
      expect((await linesOf(entry)).filter((l) => l.startsWith('1112-1251'))).toEqual([]);
      expect(await linesOf(entry)).toContain('1150 0.00/116.00');
    } finally {
      await setActive(true);
    }
  }, 300_000);
});

describe('a refund is not undone before its own day', () => {
  const EARLY = 'error.VALIDATION_ERROR.refund_undone_before_its_day';

  it('refused by every door and by its rehearsal; the same day and a later one are accepted', async () => {
    const c = await credit();
    const held = async (day: string) => (await rows<{ s: string }>(
      `SELECT COALESCE(SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)), 0)::numeric(19,2)::text AS s
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id JOIN accounts a ON a.id = l.account_id
        WHERE je.entity_id = $1 AND je.status = 'posted' AND a.code = '1150' AND je.entry_date <= $2::date`, [f.entityId, day]
    ))[0].s;
    const before = await held('2026-10-04');
    const wrong = await refund(c, '2026-10-05', '50.00');
    await expect(undoRefund(wrong.entryId, '2026-10-04')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', messageKey: { key: EARLY, params: { entry: wrong.entryNumber, date: '2026-10-04', day: '2026-10-05' } },
    });
    expect(await keyOf(voidJournalEntry(wrong.entryId, f.userId, 'x', { mirrorDate: '2026-10-04' }))).toBe(EARLY);
    for (const verb of ['reverse', 'void']) {
      for (const flag of ['--dry-run', '--yes']) {
        const refused = await entryLeaf(verb, wrong.entryNumber, '--date', '2026-10-04', flag);
        expect(refused, `${verb} ${flag}`).toEqual({ code: 4, key: EARLY });
      }
    }
    const [{ mirror }] = await rows<{ mirror: string | null }>(`SELECT reversed_by_entry_id AS mirror FROM journal_entries WHERE id = $1`, [wrong.entryId]);
    expect([mirror, await held('2026-10-04'), await left(c, '2026-10-04'), await left(c)]).toEqual([null, before, '116.00', '66.00']);

    expect(await entryLeaf('reverse', wrong.entryNumber, '--date', '2026-10-05', '--dry-run')).toEqual({ code: 0, key: undefined });
    await undoRefund(wrong.entryId, '2026-10-05');
    const again = await refund(c, '2026-10-05', '50.00');
    await undoRefund(again.entryId, '2026-10-06');
    expect([await left(c, '2026-10-05'), await left(c, '2026-10-06')]).toEqual(['66.00', '116.00']);
    await refund(c, '2026-10-06');
  }, 180_000);
});

describe('a refund is not undone in the future', () => {
  const LATER = 'error.VALIDATION_ERROR.refund_undone_in_the_future';
  const on = (day: string) => vi.setSystemTime(new Date(`${day}T18:00:00Z`));
  beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterAll(() => { vi.useRealTimers(); });

  it('today is the 7th: a mirror of the 10th is refused by every door, both readings say 66.00, and all it has left is 66.00', async () => {
    on('2026-10-07');
    const c = await credit();
    const given = await refund(c, '2026-10-05', '50.00');
    await expect(undoRefund(given.entryId, '2026-10-10')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', messageKey: { key: LATER, params: { entry: given.entryNumber, date: '2026-10-10', today: '2026-10-07' } },
    });
    expect(await keyOf(voidJournalEntry(given.entryId, f.userId, 'x', { mirrorDate: '2026-10-10' }))).toBe(LATER);
    for (const verb of ['reverse', 'void']) {
      for (const flag of ['--dry-run', '--yes']) {
        expect(await entryLeaf(verb, given.entryNumber, '--date', '2026-10-10', flag), `${verb} ${flag}`).toEqual({ code: 4, key: LATER });
      }
    }
    const [{ mirror }] = await rows<{ mirror: string | null }>(`SELECT reversed_by_entry_id AS mirror FROM journal_entries WHERE id = $1`, [given.entryId]);
    expect([mirror, await left(c), await left(c, '2026-10-07')]).toEqual([null, '66.00', '66.00']);
    // The amount left out is what is really free, and the whole 116.00 is not.
    expect(await refund(c, '2026-10-07', undefined, true)).toMatchObject({ amount: '66.00', leftBefore: '66.00', leftAfter: '0.00' });
    expect(await keyOf(refund(c, '2026-10-07', '116.00'))).toBe('vendor_credit.refund.exceeds_left');
    await refund(c, '2026-10-07', '66.00');
    expect([await left(c), await left(c, '2026-10-07')]).toEqual([null, null]);

    on('2026-10-10');
    await undoRefund(given.entryId, '2026-10-10');
    expect([await left(c, '2026-10-09'), await left(c), await left(c, '2026-10-10')]).toEqual([null, '50.00', '50.00']);
    await refund(c, '2026-10-10');
  }, 180_000);

  it('today is the entity\'s day and not the server\'s: at 20:00 in Mexico City on the 7th, the 8th is still to come', async () => {
    vi.setSystemTime(new Date('2026-10-08T02:00:00Z'));
    const c = await credit();
    const given = await refund(c, '2026-10-05', '50.00');
    expect(await keyOf(undoRefund(given.entryId, '2026-10-08'))).toBe(LATER);
    await reverseJournalEntry(given.entryId, f.userId, { reason: 'the deposit bounced' });
    expect([await left(c, '2026-10-06'), await left(c, '2026-10-07'), await left(c)]).toEqual(['66.00', '116.00', '116.00']);
    await refund(c, '2026-10-07');
  }, 180_000);
});

describe('the bank is named by a piece of its name', () => {
  it('a retry answers its entry though another account now matches the text; a new key is refused as ambiguous', async () => {
    const [user] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
    const c = await credit();
    const key = uuidv4();
    const ask = (amount: string, withKey: string) => leaf('vendor-credit', [
      'refund', 'record', c.number, '--date', '2026-10-05', '--amount', amount, '--bank', 'rativa 12', '--idempotency-key', withKey, '--yes', '--user', user.email,
    ]);
    const first = await ask('50.00', key);
    expect(first).toMatchObject({ code: 0 });
    const second = uuidv4();
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
       SELECT $1, entity_id, 'Operativa 1252', bank_name, $3, currency_code, account_type FROM bank_accounts WHERE id = $2`,
      [second, bankId, f.cuentas['1120'] ?? f.cuentas['1110']]
    );
    try {
      expect(await ask('50.00', key)).toEqual(first);
      expect(await ask('51.00', key)).toEqual({ code: 6, key: 'error.RESOURCE_ALREADY_EXISTS.idempotency_key', out: '' });
      const unanswered = await ask('50.00', uuidv4());
      expect(unanswered.code).not.toBe(0);
      expect(unanswered.key).toBe('error.VALIDATION_ERROR.bank_statement.account_ambiguous');
      expect([await refundsPosted(c), await left(c)]).toEqual([1, '66.00']);
    } finally {
      await query('DELETE FROM bank_accounts WHERE id = $1', [second]);
    }
    await refund(c, '2026-10-05');
  }, 180_000);

  it('a request that looked at its key before the same one committed answers its entry, though the text matches two accounts by then', async () => {
    const [user] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
    const ask = (c: Credit, amount: string, withKey: string) => leaf('vendor-credit', [
      'refund', 'record', c.number, '--date', '2026-10-05', '--amount', amount, '--bank', 'rativa 12', '--idempotency-key', withKey, '--yes', '--user', user.email,
    ]);
    const [AMBIGUOUS, CONFLICT] = ['error.VALIDATION_ERROR.bank_statement.account_ambiguous', 'error.RESOURCE_ALREADY_EXISTS.idempotency_key'];
    const key = uuidv4();
    // The second request: the same act, another amount under its key, and the same act under a key of its own.
    for (const [amount, withKey, refused] of [['50.00', key, undefined], ['51.00', uuidv4(), CONFLICT], ['50.00', uuidv4(), AMBIGUOUS]] as const) {
      const c = await credit();
      const second = uuidv4();
      let first: Awaited<ReturnType<typeof ask>> | undefined;
      try {
        const answer = await during(/SELECT payload_hash, resultado FROM idempotency_keys/, 'after', async () => {
          first = await ask(c, '50.00', refused === AMBIGUOUS ? uuidv4() : withKey);
          await query(
            `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
             SELECT $1, entity_id, 'Operativa 1252', bank_name, $3, currency_code, account_type FROM bank_accounts WHERE id = $2`,
            [second, bankId, f.cuentas['1120'] ?? f.cuentas['1110']]
          );
        }, () => ask(c, amount, withKey));
        expect(first).toMatchObject({ code: 0 });
        if (refused) expect(answer, refused).toMatchObject({ key: refused, out: '' });
        else expect(answer).toEqual(first);
        expect([await refundsPosted(c), await left(c)]).toEqual([1, '66.00']);
      } finally {
        await query('DELETE FROM bank_accounts WHERE id = $1', [second]);
      }
      await refund(c, '2026-10-05');
    }
  }, 300_000);
});

describe('the command the refusal of a mirror gives records the same refund again', () => {
  const DAY = '2026-10-05';
  let user: string;
  let customerId: string;
  let boxId: string;
  let boxLedger: string;

  beforeAll(async () => {
    [{ email: user }] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
    [customerId, boxId, boxLedger] = [uuidv4(), uuidv4(), uuidv4()];
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by) VALUES ($1, $2, 'C-1251', 'Cliente Sintetico SA', 'MXN', $3)`,
      [customerId, f.entityId, f.userId]
    );
    await query(
      `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
       VALUES ($1, '1111-1251', 'Caja 1251', 'asset', 'current_assets', $2, 'debit', $3)`, [boxLedger, f.entityId, f.userId]
    );
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
       VALUES ($1, $2, 'Caja "chica" 1251', 'Caja', $3, 'MXN', 'petty-cash')`, [boxId, f.entityId, boxLedger]
    );
  });

  /** A note of 116.00 of 10 September on a sale already collected: what the customer is owed. */
  async function customerNote(): Promise<{ id: string; number: string }> {
    const draft = await createInvoice({
      entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-08-20', due_date: '2026-08-20', currency_code: 'MXN', cfdi_metodo_pago: 'PUE', created_by: f.userId,
      lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '1000', tax_rate: '16' }],
    });
    const sale = (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice.id;
    await recordCustomerPayment({
      entityId: f.entityId, counterpartyId: customerId, paymentAmount: '1160.00', paymentDate: '2026-08-31', paymentMethod: 'spei', bankAccountId: bankId,
      applications: [{ documentId: sale, amountApplied: '1160.00' }],
    }, f.userId);
    const cn = await createCreditNote({ entity_id: f.entityId, invoice_id: sale, type: 'devolucion', credit_date: '2026-09-10', subtotal: '100.00' }, f.userId);
    await issueCreditNote(f.entityId, cn.id, f.userId);
    return { id: cn.id, number: cn.credit_note_number };
  }

  /** The arguments of the command a text gives, with its day filled in. */
  const commandIn = (text: string) => {
    const [, command] = /mnemosine (.+?)\. (?:Nothing|No se)/.exec(text) ?? [];
    return (command ?? '').replace(/<(day|día)>/, DAY).split(' ');
  };

  /** The id of the account the audit row of a refund says it moved. */
  const accountSaid = async (entryId: string) => (await rows<{ bank: string | null }>(
    `SELECT al.new_values->>'bank_account_id' AS bank FROM journal_entries e
       JOIN audit_log al ON al.entity_id = e.source_id AND al.new_values->>'entry' = e.entry_number WHERE e.id = $1 AND e.entity_id = $2`, [entryId, f.entityId]
  ))[0].bank;

  /** The entry a refund recorded with --json says it posted. */
  const entryIn = async (done: { code: number; key?: string; out: string }) => {
    expect(done).toMatchObject({ code: 0 });
    const number = (JSON.parse(done.out) as { rows: { journal_entry: string }[] }).rows[0].journal_entry;
    return (await rows<{ id: string }>('SELECT id FROM journal_entries WHERE entity_id = $1 AND entry_number = $2', [f.entityId, number]))[0].id;
  };

  it.each([
    ['a vendor', '50.00', '66.00', 'the bank'], ['a vendor', '116.00', '0.00', 'the bank'], ['a vendor', '50.00', '66.00', 'the cash box'],
    ['a customer', '50.00', '66.00', 'the bank'], ['a customer', '116.00', '0.00', 'the bank'], ['a customer', '50.00', '66.00', 'the cash box'],
  ])('%s, %s: rehearsed and run in both languages, it leaves %s and moves %s', async (whose, amount, leftAfter, through) => {
    const document = whose === 'a vendor' ? await credit() : await customerNote();
    const given = await leaf(whose === 'a vendor' ? 'vendor-credit' : 'credit-note', [
      'refund', 'record', document.number, '--date', DAY, '--amount', amount, '--bank', through === 'the bank' ? bankId : boxId, '--yes', '--json', '--user', user,
    ]);
    let entryId = await entryIn(given);
    const [moved, account] = [await linesOf(entryId), await accountSaid(entryId)];
    expect(account).toBe(through === 'the bank' ? bankId : boxId);
    expect(moved.some((l) => l.startsWith(through === 'the bank' ? '1112-1251 ' : '1111-1251 '))).toBe(true);
    // Undone by mistake on its own day, so that day can take it again.
    for (const lang of ['en', 'es'] as const) {
      const mirror = await undoRefund(entryId, DAY);
      const refusal = await undoRefund(mirror.id, DAY).then(() => undefined, (e: AppError) => e);
      expect(refusal).toMatchObject({ messageKey: { key: 'error.REFUND_MIRROR_NOT_REVERSIBLE' } });
      const [family, ...argv] = commandIn(refusal!.localized(lang));
      const run = (...flags: string[]) => leaf(family as 'vendor-credit' | 'credit-note', [...argv, '--json', '--user', user, ...flags]);
      const rehearsed = await run('--dry-run');
      expect(rehearsed, argv.join(' ')).toMatchObject({ code: 0 });
      const [figures] = (JSON.parse(rehearsed.out) as { rows: Row[] }).rows;
      expect([figures.refunded, figures.left_after ?? figures.available_after], argv.join(' ')).toEqual([amount, leftAfter]);

      entryId = await entryIn(await run('--yes'));
      expect(await linesOf(entryId)).toEqual(moved);
      expect(await accountSaid(entryId)).toBe(account);
    }
  }, 300_000);

  it('with no bank account behind the entry it names none, and still its amount', async () => {
    const c = await credit();
    await query('UPDATE bank_accounts SET is_active = false WHERE id = $1', [bankId]);
    try {
      const given = await refund(c, DAY, '50.00');
      const mirror = await undoRefund(given.entryId, DAY);
      const refusal = await undoRefund(mirror.id, DAY).then(() => undefined, (e: AppError) => e);
      const [family, ...argv] = commandIn(refusal!.localized('es'));
      expect([family, ...argv]).toEqual(['vendor-credit', 'refund', 'record', c.number, '--amount', '50.00', '--date', DAY]);
      expect(await leaf('vendor-credit', [...argv, '--yes', '--user', user])).toMatchObject({ code: 0 });
      expect(await left(c)).toBe('66.00');
    } finally {
      await query('UPDATE bank_accounts SET is_active = true WHERE id = $1', [bankId]);
    }
    await refund(c, DAY);
  }, 180_000);

  describe.each(['a vendor', 'a customer'])('%s: when naming an account would not give the same entry, or none was named', (whose) => {
    const family = whose === 'a vendor' ? 'vendor-credit' : 'credit-note';
    const documentOf = () => (whose === 'a vendor' ? credit() : customerNote());
    const record = async (document: { number: string }, ...bank: string[]): Promise<string> =>
      entryIn(await leaf(family, ['refund', 'record', document.number, '--date', DAY, '--amount', '50.00', ...bank, '--yes', '--json', '--user', user]));
    const refusalOf = async (entryId: string): Promise<AppError> => {
      const mirror = await undoRefund(entryId, DAY);
      return undoRefund(mirror.id, DAY).then(() => { throw new Error('it was reversed'); }, (e: AppError) => e);
    };
    const asksToCheck = (refusal: AppError, ledger: string) => {
      expect(refusal).toMatchObject({ messageKey: { key: 'error.REFUND_MIRROR_NOT_REVERSIBLE', params: { bank: 'check', account: '', ledger } } });
      expect(refusal.localized('en')).toContain(`in ledger account ${ledger}, and`);
      expect(refusal.localized('en')).toContain('--bank <account>. Check first which account that money moved');
      expect(refusal.localized('es')).toContain(`en la cuenta contable ${ledger}, y`);
      expect(refusal.localized('es')).toContain('--bank <cuenta>. Verifica antes qué cuenta movió ese dinero');
    };
    const set = (what: string, value: unknown, id = bankId) => query(`UPDATE bank_accounts SET ${what} = $1 WHERE id = $2`, [value, id]);

    it('recorded with no account, and one opened since on another ledger account', async () => {
      const document = await documentOf();
      await set('is_active', false);
      let refusal: AppError;
      try {
        const entryId = await record(document);
        expect(await accountSaid(entryId)).toBeNull();
        const mirror = await undoRefund(entryId, DAY);
        const undo = () => undoRefund(mirror.id, DAY).then(() => { throw new Error('it was reversed'); }, (e: AppError) => e);
        expect(await undo()).toMatchObject({ messageKey: { params: { bank: 'none' } } });
        await set('is_active', true);
        refusal = await undo();
      } finally {
        await set('is_active', true);
      }
      asksToCheck(refusal, (refusal.messageKey!.params as { ledger: string }).ledger);
    }, 180_000);

    it('recorded through the only account, closed since', async () => {
      const entryId = await record(await documentOf());
      await set('is_active', false);
      try {
        asksToCheck(await refusalOf(entryId), '1112-1251');
      } finally {
        await set('is_active', true);
      }
    }, 180_000);

    it('recorded through an account whose ledger account is another one\'s since: neither is named', async () => {
      const [other, second] = [f.cuentas['1120'] ?? f.cuentas['1110'], uuidv4()];
      const [{ ledger }] = await rows<{ ledger: string }>('SELECT gl_account_id AS ledger FROM bank_accounts WHERE id = $1', [bankId]);
      const entryId = await record(await documentOf(), '--bank', bankId);
      expect(await accountSaid(entryId)).toBe(bankId);
      await set('gl_account_id', other);
      await query(
        `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
         SELECT $1, entity_id, 'Activa 1251', bank_name, $3, currency_code, account_type FROM bank_accounts WHERE id = $2`, [second, bankId, ledger]
      );
      try {
        asksToCheck(await refusalOf(entryId), '1112-1251');
      } finally {
        await query('DELETE FROM bank_accounts WHERE id = $1', [second]);
        await set('gl_account_id', ledger);
      }
    }, 180_000);
  });

  describe.each(['a vendor', 'a customer'] as const)('%s: a second bank account, and the ledger account of the first one', (whose) => {
    const family = whose === 'a vendor' ? 'vendor-credit' : 'credit-note';
    const documentOf = () => (whose === 'a vendor' ? credit() : customerNote());
    const CLABE = { a: '012180001234567895', b: '014180000000004447' };
    const OTHER_SIDE = '072180000000003331';
    const PARTY = { beneficiary: 'Contraparte Sintetica SA', beneficiaryRfc: 'CSI010101AB2' };
    const second = uuidv4();
    const [home, spare] = [uuidv4(), uuidv4()];
    let ledger: string;
    const link = (id: string, to: string) => query('UPDATE bank_accounts SET gl_account_id = $2 WHERE id = $1', [id, to]);
    const active = (id: string, yes: boolean) => query('UPDATE bank_accounts SET is_active = $2 WHERE id = $1', [id, yes]);
    /** The first one posts elsewhere from now on, and the second one to the ledger account it had: a ledger account has one bank account at a time. */
    const inherit = async () => { await link(bankId, spare); await link(second, ledger); };
    const giveBack = async () => { await link(second, home); await link(bankId, ledger); };
    /** A transfer with the other party, received from the vendor or sent to the customer, on this account of ours. */
    const trace = (entryId: string, on: string) => recordEntryTrace(f.entityId, entryId, {
      bankAccountId: on, method: 'transfer', ...PARTY,
      ...(whose === 'a vendor' ? { payerBank: '072', payerAccount: OTHER_SIDE } : { toBank: '072', toAccount: OTHER_SIDE }),
    } as never, 'bank statement', f.userId);
    const traced = async (entryId: string) => (await rows<{ bank: string }>(
      'SELECT bank_account_id AS bank FROM journal_entry_payment_traces WHERE journal_entry_id = $1 AND entity_id = $2', [entryId, f.entityId]
    )).map((r) => r.bank);
    /** The transfer the voucher file of October declares for this entry, and what its findings say of it. */
    const inFile = async (entryId: string): Promise<{ transfer: string; findings: { check: string; text: string }[] }> => {
      const [{ number }] = await rows<{ number: string }>('SELECT entry_number AS number FROM journal_entries WHERE id = $1', [entryId]);
      const file = await generarPolizas(f.entityId, { periodo: f.periodos[10], solicitud: { tipo: 'AF', numOrden: 'ABC1234567/26' }, dryRun: true });
      const voucher = file.xml.split('<PLZ:Poliza ').find((v) => v.includes(`NumUnIdenPol="${number}"`)) ?? '';
      return {
        transfer: /<PLZ:Transferencia [^>]*>/.exec(voucher)?.[0] ?? '',
        findings: file.hallazgos.filter((h) => h.referencia === number).map((h) => ({ check: h.check, text: h.detalle })),
      };
    };
    const declared = async (entryId: string) => (await inFile(entryId)).transfer;
    /** The refusal of the second one, which names the one that moved the money, and nothing written. */
    const refusesTheSecond = async (entryId: string, spelt = entryId) => {
      const refusal = await trace(spelt, second).then(() => 'accepted' as const, (e: AppError) => e);
      expect(refusal).toMatchObject({
        code: 'VALIDATION_ERROR',
        messageKey: { key: 'entry.trace.bank_not_of_refund', params: { id: bankId, said: 'Operativa 1251', account: `Gemela de ${whose}` } },
      });
      expect(await traced(entryId)).toEqual([]);
    };
    const ourSide = (clabe: string) => (whose === 'a vendor' ? `CtaDest="${clabe}"` : `CtaOri="${clabe}"`);
    const throughA = async () => entryIn(await leaf(family, [
      'refund', 'record', (await documentOf()).number, '--date', DAY, '--amount', '50.00', '--bank', bankId, '--yes', '--json', '--user', user,
    ]));

    beforeAll(async () => {
      [{ ledger }] = await rows<{ ledger: string }>('SELECT gl_account_id AS ledger FROM bank_accounts WHERE id = $1', [bankId]);
      const side = whose === 'a vendor' ? 'V' : 'C';
      for (const [id, code] of [[home, `1113-${side}`], [spare, `1114-${side}`]]) {
        await query(
          `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
           VALUES ($1, $2, $3, 'asset', 'current_assets', $4, 'debit', $5)`, [id, code, `Banco ${code}`, f.entityId, f.userId]
        );
      }
      const keep = (id: string, code: string, clabe: string) =>
        query('UPDATE bank_accounts SET sat_bank_code = $2, clabe_encrypted = $3, clabe_last4 = $4 WHERE id = $1', [id, code, encrypt(clabe), clabe.slice(-4)]);
      await query(
        `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
         VALUES ($1, $2, $3, 'Banco', $4, 'MXN', 'checking')`, [second, f.entityId, `Gemela de ${whose}`, home]
      );
      await keep(bankId, '012', CLABE.a);
      await keep(second, '014', CLABE.b);
    });
    afterAll(async () => { await active(second, false); });

    it('the trace takes the one the refund was recorded through, also with its ledger account in the hands of the second one, and the voucher declares that one', async () => {
      const [before, entryId] = [await throughA(), await throughA()];
      // Each on its own ledger account: the refusal is the same one, and names the first too.
      await refusesTheSecond(before);
      await trace(before, bankId);
      expect(await declared(before)).toContain(ourSide(CLABE.a));
      await inherit();
      try {
        await refusesTheSecond(entryId);
        await trace(entryId, bankId);
        expect(await traced(entryId)).toEqual([bankId]);
        expect(await declared(entryId)).toContain(ourSide(CLABE.a));
      } finally {
        await giveBack();
      }
    }, 180_000);

    it('is told of the same entry by any spelling of its id: the second one is refused, and the first one is declared', async () => {
      const spellings = [(id: string) => id.toUpperCase(), (id: string) => `{${id}}`, (id: string) => id.replaceAll('-', '')];
      const entries: string[] = [];
      for (const _ of spellings) entries.push(await throughA());
      await inherit();
      try {
        for (const [i, spelt] of spellings.entries()) {
          await refusesTheSecond(entries[i], spelt(entries[i]));
          await expect(trace(spelt(entries[i]), bankId)).resolves.toMatchObject({ entryId: entries[i], outcome: 'recorded' });
          expect(await traced(entries[i])).toEqual([bankId]);
          expect(await declared(entries[i])).toContain(ourSide(CLABE.a));
        }
        await expect(trace(entries[0].toUpperCase(), bankId.toUpperCase())).resolves.toMatchObject({ entryId: entries[0], outcome: 'unchanged' });
      } finally {
        await giveBack();
      }
    }, 180_000);

    it('with the ledger account it moved in the hands of no bank account, the voucher keeps its transfer, or its finding, and the trace is still taken', async () => {
      const MISSING = 'poliza-con-dinero-sin-rastro';
      const [withTrace, without] = [await throughA(), await throughA()];
      await trace(withTrace, bankId);
      const kept = await inFile(withTrace);
      expect(kept).toMatchObject({ transfer: expect.stringContaining(ourSide(CLABE.a)) as string });
      expect(kept.transfer).toContain('Monto="50.00"');
      const asked = await inFile(without);
      expect(asked.findings).toMatchObject([{ check: MISSING, text: expect.stringContaining('entry trace record') as string }]);

      await link(bankId, spare);
      try {
        expect(await inFile(withTrace)).toEqual(kept);
        expect(await inFile(without)).toEqual(asked);
        await refusesTheSecond(without);
        await trace(without, bankId);
        expect(await traced(without)).toEqual([bankId]);
        expect((await inFile(without)).transfer).toBe(kept.transfer);
        // What undoes it moved the same money back, and the file still says that it has no trace.
        const mirror = await undoRefund(without, DAY);
        expect((await inFile(mirror.id)).findings.map((h) => h.check)).toContain(MISSING);
      } finally {
        await link(bankId, ledger);
      }
      expect(await inFile(withTrace)).toEqual(kept);
    }, 180_000);

    it('a refund that named none, or whose record names none, takes the one the person states', async () => {
      const document = await documentOf();
      await link(second, f.roles['banco']);
      await active(second, false);
      await active(bankId, false);
      try {
        const entryId = await entryIn(await leaf(family, ['refund', 'record', document.number, '--date', DAY, '--amount', '50.00', '--yes', '--json', '--user', user]));
        expect(await accountSaid(entryId)).toBeNull();
        await active(second, true);
        await trace(entryId, second);
        expect(await traced(entryId)).toEqual([second]);
      } finally {
        await active(bankId, true);
        await active(second, true);
        await link(second, home);
      }
      if (whose === 'a customer') return;
      // An entry posted without the audit row of the refund stands for one whose row is from before the id was kept.
      const c = document as Credit;
      const old = await withTransaction((client) => postVendorCreditRefundEntry(client, {
        id: c.id, entity_id: f.entityId, number: c.number, note: c.note, currency: 'MXN', amount: '6.00', date: DAY, bank_account_id: bankId,
      }, f.userId));
      await inherit();
      try {
        await trace(old.id, second);
        expect(await traced(old.id)).toEqual([second]);
      } finally {
        await giveBack();
      }
    }, 180_000);

    it('one that appears on the account of the bank role while the question waits stops the act: no entry, no audit row, and the key stays free', async () => {
      const document = await documentOf();
      const key = uuidv4();
      const record = (asked?: () => Promise<unknown>) => leaf(
        family, ['refund', 'record', document.number, '--date', DAY, '--amount', '50.00', '--idempotency-key', key, '--user', user], f.entityId, asked
      );
      const written = async () => (await rows<{ entries: number; audits: number; keys: number }>(
        `SELECT (SELECT COUNT(*) FROM journal_entries WHERE entity_id = $1 AND source_id = $2 AND source_type LIKE '%credit%refund')::int AS entries,
                (SELECT COUNT(*) FROM audit_log WHERE entity_id = $2 AND new_values->>'evento' = 'refund')::int AS audits,
                (SELECT COUNT(*) FROM idempotency_keys WHERE tenant_id = $3 AND clave = $4)::int AS keys`, [f.entityId, document.id, f.tenantId, key]
      ))[0];
      await link(second, f.roles['banco']);
      await active(second, false);
      await active(bankId, false);
      try {
        const stopped = await record(() => active(second, true));
        expect(stopped).toMatchObject({ code: 6, key: 'refund.accounts_changed', out: '' });
        expect(await written()).toEqual({ entries: 0, audits: 0, keys: 0 });
        // Shown and confirmed again, it is recorded through that account.
        expect(await record()).toMatchObject({ code: 0 });
        expect(await written()).toEqual({ entries: 1, audits: 1, keys: 1 });
      } finally {
        await active(bankId, true);
        await link(second, home);
      }
    }, 180_000);

    it('one linked elsewhere, or closed, while the question waits stops it too; a new name does not', async () => {
      const document = await documentOf();
      const act = (confirmed?: Awaited<ReturnType<typeof refundVendorCredit>>, dryRun = false) => (whose === 'a vendor'
        ? refundVendorCredit(f.entityId, document.id, { amount: '50.00', date: DAY, bank: second }, f.userId, { dryRun, confirmed })
        : refundCreditNote(f.entityId, document.id, { amount: '50.00', date: DAY, bankAccountId: second }, f.userId, { dryRun, confirmed })
      ) as Promise<Awaited<ReturnType<typeof refundVendorCredit>>>;
      const shown = await act(undefined, true);
      expect(shown.bankAccount).toMatchObject({ id: second });
      await link(second, spare);
      expect(await keyOf(act(shown))).toBe('refund.accounts_changed');
      await link(second, home);
      await active(second, false);
      expect(await keyOf(act(shown))).toBe('error.VALIDATION_ERROR.payment.bank_account_inactive');
      await active(second, true);
      await query('UPDATE bank_accounts SET account_name = $2 WHERE id = $1', [second, `Otro nombre de ${whose}`]);
      expect(await act(shown)).toMatchObject({ amount: '50.00', bankAccount: { id: second } });
    }, 180_000);
  });
});

describe('a deposit of 31 December, with the year-end adjustment period open', () => {
  const DAY = '2026-12-31';
  const december = (status: string) => query(`UPDATE fiscal_periods SET status = $1 WHERE id = $2 AND entity_id = $3`, [status, f.periodos[12], f.entityId]);
  const periodOf = async (entryId: string) => (await rows<{ n: number }>(
    `SELECT fp.period_number AS n FROM journal_entries je JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id WHERE je.id = $1 AND je.entity_id = $2`, [entryId, f.entityId]
  ))[0].n;
  const written = async (c: Credit, key: string) => (await rows<{ entries: number; audits: number; keys: number }>(
    `SELECT (SELECT COUNT(*) FROM journal_entries WHERE entity_id = $1 AND source_type = 'vendor_credit_refund' AND source_id = $2)::int AS entries,
            (SELECT COUNT(*) FROM audit_log WHERE entity_id = $2 AND entity_type = 'vendor_payments' AND new_values->>'evento' = 'refund')::int AS audits,
            (SELECT COUNT(*) FROM idempotency_keys WHERE tenant_id = $3 AND clave = $4)::int AS keys`, [f.entityId, c.id, f.tenantId, key]
  ))[0];
  let user: string;
  const record = (c: Credit, key: string, asked?: () => Promise<unknown>) => leaf(
    'vendor-credit', ['refund', 'record', c.number, '--date', DAY, '--idempotency-key', key, '--user', user], f.entityId, asked
  );

  beforeAll(async () => {
    [{ email: user }] = await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
       VALUES ($1, $2, $3, 13, 'Ajustes 2026', $4, $4, 'adjustment', 'open')`, [uuidv4(), f.fiscalYearId, f.entityId, DAY]
    );
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date('2027-01-04T18:00:00Z'));
  });
  afterAll(() => { vi.useRealTimers(); });

  it.each(['hard_close', 'locked'])('December in %s refuses it, rehearsed or confirmed, and nothing is written; open, it goes into December', async (status) => {
    const c = await credit();
    const key = uuidv4();
    await december(status);
    try {
      await expect(refund(c, DAY, undefined, true)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      await expect(refund(c, DAY)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      expect(await record(c, key)).toMatchObject({ key: 'error.PERIOD_CLOSED.no_open_period', out: '' });
      expect(await written(c, key)).toEqual({ entries: 0, audits: 0, keys: 0 });
    } finally {
      await december('open');
    }
    expect(await record(c, key)).toMatchObject({ code: 0 });
    expect(await written(c, key)).toEqual({ entries: 1, audits: 1, keys: 1 });
    const [entry] = await rows<{ id: string }>(`SELECT id FROM journal_entries WHERE entity_id = $1 AND source_type = 'vendor_credit_refund' AND source_id = $2`, [f.entityId, c.id]);
    expect(await periodOf(entry.id)).toBe(12);
  }, 180_000);

  it.each(['hard_close', 'locked'])('December that goes to %s while the question waits refuses the write, and nothing is written', async (status) => {
    const c = await credit();
    const key = uuidv4();
    try {
      const done = await record(c, key, () => december(status));
      expect(done).toMatchObject({ key: 'error.PERIOD_CLOSED.no_open_period', out: '' });
      expect(await written(c, key)).toEqual({ entries: 0, audits: 0, keys: 0 });
    } finally {
      await december('open');
    }
    await refund(c, DAY);
  }, 180_000);

  it('its undo is in December too, or refused: the adjustment period does not take the mirror', async () => {
    const c = await credit();
    const wrong = await refund(c, DAY);
    await december('hard_close');
    try {
      await expect(undoRefund(wrong.entryId, DAY)).rejects.toMatchObject({
        code: 'PERIOD_CLOSED', messageKey: { key: 'error.PERIOD_CLOSED.mirror', params: { entry: wrong.entryNumber, date: DAY } },
      });
      expect(await left(c, DAY)).toBeNull();
    } finally {
      await december('open');
    }
    expect(await periodOf((await undoRefund(wrong.entryId, DAY)).id)).toBe(12);
    await refund(c, DAY);
  }, 180_000);
});
