/**
 * MNE-001-732 (#1369): what the credit notes, the customer's tax profile,
 * `ar reconcile` and `ar check` tell a person is a key of the catalogue. Each
 * site is driven here with synthetic rows; its Spanish is compared with the
 * text the same site printed before the change.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../../src/services/accounting/iva-cash-basis.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  entityUsesCashBasisIva: vi.fn(async () => true),
  resolveInvoiceMetodoPago: vi.fn(async () => ({ metodo: 'PPD' })),
}));

import { query } from '../../../src/database/connection.js';
import { entityScope } from '../../../src/database/scope.js';
import { t } from '../../../src/i18n/index.js';
import { arCheckIn, arReconcile, runArChecks, AR_CHECK_NAMES, type ArCheckResult } from '../../../src/services/ar/ar-controls.js';
import {
  applyCreditNote,
  createCreditNote,
  issueCreditNote,
  type AplicacionNota,
  type CreateCreditNoteInput,
} from '../../../src/services/ar/credit-note-service.js';
import { setCustomerTaxProfile, type TaxProfilePatch } from '../../../src/services/ar/customer-service.js';
import { refusal, textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

const mockQuery = query as unknown as Mock;
beforeEach(() => { mockQuery.mockReset().mockResolvedValue({ rows: [] }); });

/** Answers by a fragment of the statement; the first match wins, and anything else is empty. */
const answering = (...pairs: ReadonlyArray<readonly [fragment: string, rows: unknown[]]>) =>
  async (sql: string) => ({ rows: pairs.find(([fragment]) => sql.includes(fragment))?.[1] ?? [], rowCount: 1 });

// ---- the credit notes ----
const INVOICE = {
  id: 'i-1', invoice_number: 'INV-7', customer_id: 'c-1', currency_code: 'MXN', subtotal: '100.00', tax_amount: '16.00',
  total_amount: '116.00', credited: '0', amount_due: '116.00', status: 'sent', cfdi_uuid: null, terms: null, memo: null,
};
const NOTE = {
  id: 'n-1', tenant_id: 't-1', entity_id: 'e-1', credit_note_number: 'CN-1', customer_id: 'c-1', invoice_id: 'i-1',
  type: 'descuento', total_amount: '58.00', amount_applied: '0', currency_code: 'MXN', status: 'issued', journal_entry_id: null,
};
const client = (invoice: object, note: object = {}) => ({
  query: answering(['AS free_since', [{ refunded: '0', free_since: null }]], ['FROM credit_notes WHERE id', [{ ...NOTE, ...note }]], ['FROM invoices', [{ ...INVOICE, ...invoice }]]),
}) as never;

const refused = (act: () => unknown): Promise<Said> => refusal(act, 'VALIDATION_ERROR', 422);
const created = (input: Partial<CreateCreditNoteInput>, invoice: object = {}) => () =>
  refused(() => createCreditNote(
    { entity_id: 'e-1', invoice_id: 'i-1', type: 'descuento', subtotal: '50.00', ...input }, 'u-1', { client: client(invoice) }
  ));
const applied = (note: object, invoice: object = {}, applications: AplicacionNota[] = [{ invoiceId: 'i-1', amount: '10.00' }]) => () =>
  refused(() => applyCreditNote('e-1', 'n-1', applications, 'u-1', { client: client(invoice, note) }));

// ---- the customer's tax profile ----
const profile = (patch: TaxProfilePatch) => () =>
  refused(() => setCustomerTaxProfile('c-1', entityScope('t-1', 'e-1'), patch, { userId: 'u-1', tenantId: 't-1' } as never));

// ---- the controls ----
/** One check over the rows each of its reads answers, in order: what it says of itself and each line of its sample, as a reader of each language sees it. */
async function probe(check: string, ...reads: ReadonlyArray<unknown[]>): Promise<Said> {
  for (const rows of reads) mockQuery.mockResolvedValueOnce({ rows });
  const [result] = (await runArChecks('e-1', { checks: [check] })).results;
  const read = (language: 'en' | 'es') => {
    const { detail, sample } = arCheckIn(result, language);
    return [detail, ...sample].join(' | ');
  };
  expect(result.detail, 'the English source').toBe(arCheckIn(result, 'en').detail);
  return { en: read('en'), es: read('es') };
}
/** The receivable account, its balance, no document open and no revaluation, and `manual` entries by hand on it. */
const subledger = (balance: string, manual = 0) => () => probe('subledger-delta',
  [{ account_id: 'a-1', code: '1120', name: 'Clientes' }], [{ account_id: 'a-1', balance }], [], [], [], byHand(manual));
const byHand = (n: number) => Array.from({ length: n }, (_, i) => (
  { journal_entry_id: `je-${i}`, entry_number: `JE-${i + 1}`, entry_date: '2026-07-01', description: 'x', amount: '20.00' }));
const found = (check: string, row: object) => () => probe(check, [{ total: 1, ...row }]);
const OWES = { invoice_number: 'INV-7', amount_due: '-5.00' };

const SITES: readonly Site[] = [
  ['create: a type that does not exist', created({ type: 'regalo' })],
  ['create: a subtotal of zero', created({ subtotal: '0' })],
  ['create: a negative VAT', created({ tax_amount: '-1' })],
  ['create: an invoice of another customer', created({ customer_id: 'c-2' })],
  ['create: another currency than the invoice', created({ currency_code: 'USD' })],
  ['create: more than was invoiced', created({ subtotal: '200.00' })],
  ['create: no invoice and no customer', created({ invoice_id: null, tax_amount: '0' })],
  ['issue: not a draft', () => refused(() => issueCreditNote('e-1', 'n-1', 'u-1', { client: client({}, { status: 'void' }) }))],
  ['apply: to no invoice', applied({}, {}, [])],
  ['apply: twice to one invoice', applied({}, {}, [{ invoiceId: 'i-1', amount: '1' }, { invoiceId: 'i-1', amount: '2' }])],
  ['apply: a note not issued', applied({ status: 'draft' })],
  ['apply: more than is left', applied({ amount_applied: '50.00' })],
  ['apply: an invoice of another customer', applied({}, { customer_id: 'c-2' })],
  ['apply: a paid invoice', applied({}, { status: 'paid' })],
  ['apply: another currency than the invoice', applied({}, { currency_code: 'USD' })],
  ['apply: a note linked to another invoice', applied({ invoice_id: 'i-2' })],
  ['apply: a note with no link to a PPD invoice', applied({ invoice_id: null })],
  ['apply: an amount of zero', applied({}, {}, [{ invoiceId: 'i-1', amount: '0' }])],
  ['apply: more than the invoice owes', applied({}, { amount_due: '5.00' })],
  ['tax profile: a regime off the catalogue', profile({ taxRegime: '999' })],
  ['tax profile: a postal code that is not one', profile({ postalCode: '66' })],
  ['tax profile: a UsoCFDI off the catalogue', profile({ usoCfdi: 'Z99' })],
  ['reconcile: no account with the receivable role', () => refusal(() => arReconcile('e-1'), 'MISSING_ROLE_ACCOUNT', 422)],
  ['check: one that does not exist', () => refusal(() => runArChecks('e-1', { checks: ['nope'] }), 'UNKNOWN_CHECK', 422)],
  ['check: the subledger squares', subledger('0')],
  ...[0, 1, 3].map((n): Site => [`check: the subledger is off, with ${n} manual entries`, subledger('20.00', n)]),
  ['check: negative-balance', found('negative-balance', OWES)],
  ['check: over-application', found('over-application', { invoice_number: 'INV-7', aplicado: '120.00', total_amount: '116.00' })],
  ['check: duplicate-invoice', found('duplicate-invoice', { folios: 'INV-7, INV-8', total_amount: '116.00' })],
  ['check: stale-unapplied-cash', found('stale-unapplied-cash', { payment_number: 'PMT-1', remanente: '30.00' })],
  ['check: missing-uuid', found('missing-uuid', OWES)],
  ['check: cancelled-cfdi-open', found('cancelled-cfdi-open', { ...OWES, amount_due: '116.00' })],
  ['check: stamped-without-entry', found('stamped-without-entry', OWES)],
  ...AR_CHECK_NAMES.filter((name) => name !== 'subledger-delta').map((name): Site => [`check: ${name}, clean`, () => probe(name)]),
];

textsByKey('MNE-001-732', '../../fixtures/ar/ar-texts-es.json', SITES);

describe('MNE-001-732 · the refusals of `ar` keep their key', () => {
  it('what an invoice owes is said as a receipt says it', async () => {
    const error = await applyCreditNote('e-1', 'n-1', [{ invoiceId: 'i-1', amount: '10.00' }], 'u-1', { client: client({ amount_due: '5.00' }) })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.payment.invoice_exceeds_due' } });
  });

  it('a line of a sample with no words is the same in both languages', () => {
    const result: ArCheckResult = { name: 'x', level: 'warning', count: 1, detail: '', detailKey: 'ar.check.none', sample: ['INV-7'] };
    expect(arCheckIn(result, 'es')).toEqual({ name: 'x', level: 'warning', count: 1, detail: t('ar.check.none', {}, 'es'), sample: ['INV-7'] });
  });
});
