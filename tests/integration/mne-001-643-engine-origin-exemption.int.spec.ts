import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';

// ============================================================
// MNE-001-643 (#593) · ATTACK: AN ENTRY CALLING ITSELF AUTOMATIC.
//
// The receivables account is closed to manual entries. A REST client used to
// post to it by declaring `entry_type: auto_invoice` in the body: the route
// set no origin, and the validation exempted the entry by the type it
// declared. The exemption now comes from the origin only an engine sets
// (`source_type`, or the reversal mirror), and the manual route refuses an
// automatic type at the schema. The invoice engine still posts to the closed
// account, and so does the mirror of a reversal. Every party is synthetic.
// ============================================================

const DAY = '2026-08-10';
const AUTOMATIC = [
  'closing', 'reversing', 'auto_invoice', 'auto_bill', 'auto_payment',
  'auto_depreciation', 'auto_reconciliation', 'payroll',
] as const;

let f: Fixture;
let s: Servidor;
let customer: string;

const entries = async (): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n);
const closeToManual = (open: boolean) =>
  query('UPDATE accounts SET allow_manual_entries = $2 WHERE id = $1 AND entity_id = $3', [f.roles.cxc, open, f.entityId]);
const body = (entryType?: string) => ({
  entity_id: f.entityId, entry_date: DAY, description: 'Receivable by hand', auto_post: true,
  ...(entryType ? { entry_type: entryType } : {}),
  lines: [
    { account_id: f.roles.cxc, debit_amount: '1160.00' },
    { account_id: f.roles.ingreso, credit_amount: '1160.00' },
  ],
});
const handLines = () => [
  { account_id: f.roles.cxc, debit_amount: '500.00', credit_amount: null, description: 'Receivable' },
  { account_id: f.roles.ingreso, debit_amount: null, credit_amount: '500.00', description: 'Revenue' },
];

beforeAll(async () => {
  f = await crearInquilino('MNE-001-643 engine origin');
  customer = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-643', 'Synthetic customer 643', 'MXN', $3)`,
    [customer, f.entityId, f.userId]
  );
  s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(f));
}, 120_000);

afterAll(async () => {
  await s?.cerrar();
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-643 · POST /v1/journal-entries cannot declare an automatic type', () => {
  it.each(AUTOMATIC)('%s in the body answers 422 VALIDATION_ERROR on entry_type, and nothing is written', async (type) => {
    await closeToManual(false);
    const before = await entries();
    const r = await pedir(s, 'POST', '/v1/journal-entries', body(type));
    expect(r.status).toBe(422);
    const [error] = r.body.errors as Array<{ code: string; message: string }>;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toMatch(/entry_type/);
    expect(await entries()).toBe(before);
  });

  it('the same body typed standard is refused by the account, as before', async () => {
    await closeToManual(false);
    const before = await entries();
    const r = await pedir(s, 'POST', '/v1/journal-entries', body('standard'));
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body.errors)).toMatch(/does not allow manual entries|no admite pólizas manuales/);
    expect(await entries()).toBe(before);
  });

  it('with the account open, a manual type still posts', async () => {
    await closeToManual(true);
    const r = await pedir(s, 'POST', '/v1/journal-entries', body('adjusting'));
    expect(r.status).toBe(201);
    expect((r.body.data as { status: string }).status).toBe('posted');
  });
});

describe('MNE-001-643 · the validation exempts by the origin the engine sets, never by the type', () => {
  it('an automatic type with no origin is refused on the closed account when it is created and posted', async () => {
    await closeToManual(false);
    const before = await entries();
    await expect(
      createJournalEntry(f.entityId, DAY, JournalEntryType.AUTO_INVOICE, 'No engine behind it', handLines(), f.userId, { autoPost: true })
    ).rejects.toThrow(/does not allow manual entries/);
    expect(await entries()).toBe(before);
  });

  it('a draft typed automatic with no origin (as REST used to save one) is refused by POST /:id/post', async () => {
    await closeToManual(false);
    const draft = await createJournalEntry(f.entityId, DAY, JournalEntryType.PAYROLL, 'Old REST draft', handLines(), f.userId);
    const r = await pedir(s, 'POST', `/v1/journal-entries/${draft.id}/post`);
    expect(r.status).toBe(422);
    expect((r.body.errors as Array<{ code: string }>)[0].code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(r.body.errors)).toMatch(/does not allow manual entries|no admite pólizas manuales/);
    const row = await query<{ status: string }>('SELECT status FROM journal_entries WHERE id = $1', [draft.id]);
    expect(row.rows[0].status).toBe('draft');
  });

  it('the invoice engine posts its own entry to the closed account, with its origin', async () => {
    await closeToManual(false);
    const draft = await createInvoice({
      entity_id: f.entityId, customer_id: customer, invoice_date: DAY, due_date: DAY, currency_code: 'MXN', cfdi_metodo_pago: 'PUE',
      lines: [{ revenue_account_id: f.roles.ingreso, description: 'Synthetic service', quantity: '1', unit_price: '1000.00', tax_rate: '16.0000' }],
      created_by: f.userId,
    });
    const issued = (await issueInvoice(draft.id, f.userId, { entityId: f.entityId })).invoice;
    const posted = await query<{ status: string; source_type: string; entry_type: string; debit: string }>(
      `SELECT je.status, je.source_type, je.entry_type, l.debit_amount::text AS debit
         FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
        WHERE je.entity_id = $1 AND je.source_type = 'invoice' AND je.source_id = $2 AND l.account_id = $3`,
      [f.entityId, issued.id, f.roles.cxc]
    );
    expect(posted.rows).toEqual([{ status: 'posted', source_type: 'invoice', entry_type: 'auto_invoice', debit: '1160.0000' }]);
  });

  it('the mirror of a reversal posts to the closed account: the engine sets is_reversal', async () => {
    await closeToManual(true);
    const original = await createJournalEntry(f.entityId, DAY, JournalEntryType.STANDARD, 'Typed twice', handLines(), f.userId, { autoPost: true });
    await closeToManual(false);
    const mirror = await reverseJournalEntry(original.id, f.userId, { reason: 'typed twice', reversalDate: DAY });
    expect(mirror.status).toBe('posted');
    expect(mirror.is_reversal).toBe(true);
  });
});
