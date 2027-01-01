import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

const client = { query: vi.fn() };

vi.mock('../../../src/database/connection.js', () => ({
  // R1: tenantDe usa el contexto cuando existe; el arnés lo da fijo.
  currentTenant: () => 'tenant-1',
  query: vi.fn(),
  withTransaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn(client)),
}));
// Whose ids a document may name is tests/database/scope-ids-of-entity.spec.ts;
// here, that the service asks, and of what.
const requireIds = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../src/database/scope.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  requireIdsOfEntity: requireIds,
}));
// "Today" comes from zona_horaria through its own resolver (#242), which the
// zone tests cover; here it is a fixed day so the query sequences stay aligned.
vi.mock('../../../src/services/policy/today.js', () => ({
  todayFor: vi.fn(async () => '2026-10-31'),
  todayForEntity: vi.fn(async () => '2026-10-31'),
  todayForCustomer: vi.fn(async () => '2026-10-31'),
  zoneFor: vi.fn(async () => 'America/Hermosillo'),
  zoneForEntity: vi.fn(async () => 'America/Hermosillo'),
}));

// The rule each line's VAT is captured under is tests/services/ar/sale-line-vat.spec.ts;
// here, that the service asks it, of what, and stores what it answers.
vi.mock('../../../src/services/ar/sale-line-vat.js', () => ({ vatOfSaleLines: vi.fn(), requireDraftVat: vi.fn() }));

vi.mock('../../../src/services/accounting/ar-ap-posting.js', () => ({ postInvoiceEntry: vi.fn() }));
vi.mock('../../../src/services/accounting/posting.js', () => ({ voidJournalEntryInTx: vi.fn(), attestEntryAsync: vi.fn() }));
// Its reads and its entry are proved against Postgres (mne-001-501); here, that the void asks for it.
vi.mock('../../../src/services/ar/invoice-stamp-vat.js', () => ({ reverseParkedVat: vi.fn(async () => null) }));
vi.mock('../../../src/services/inventory/sale-returns.js', () => ({ reverseInvoiceCost: vi.fn(async () => null), attestReturns: vi.fn() }));
vi.mock('../../../src/utils/sequence.js', async (importActual) => ({
  // formatDocumentNumber real (R3: firma de tres argumentos, el año en medio);
  // un doble a mano aquí ya nos mintió una vez cuando la firma cambió.
  ...(await importActual<typeof import('../../../src/utils/sequence.js')>()),
  nextEntityNumber: vi.fn(async () => 'INV-2026-00007'),
}));

import {
  listInvoices,
  getInvoiceById,
  listInvoiceAllocations,
  resolveInvoice,
  createInvoice,
  updateDraftInvoice,
  issueInvoice,
  voidInvoice,
  listEntitySequences,
  SEQUENCE_PREFIXES,
} from '../../../src/services/ar/invoice-service.js';
import { vatOfSaleLines } from '../../../src/services/ar/sale-line-vat.js';
import { requireDraftVat } from '../../../src/services/ar/sale-line-vat.js';
import { query } from '../../../src/database/connection.js';
import { nextEntityNumber } from '../../../src/utils/sequence.js';
import { postInvoiceEntry } from '../../../src/services/accounting/ar-ap-posting.js';
import { voidJournalEntryInTx } from '../../../src/services/accounting/posting.js';
import { attestEntryAsync } from '../../../src/services/accounting/posting.js';
import { reverseParkedVat } from '../../../src/services/ar/invoice-stamp-vat.js';
import { attestReturns, reverseInvoiceCost } from '../../../src/services/inventory/sale-returns.js';
import { OPEN_INVOICE_STATUSES, NEVER_RECEIVABLE_STATUSES } from '../../../src/services/ar/customer-service.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const mockVat = vatOfSaleLines as unknown as Mock;
const mockPost = postInvoiceEntry as unknown as Mock;
const mockVoidJe = voidJournalEntryInTx as unknown as Mock;

const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const INVOICE = '11111111-2222-3333-4444-555555555555';
const CUSTOMER = '99999999-8888-7777-6666-555555555555';
const USER = 'user-1';

beforeEach(() => {
  mockQuery.mockReset();
  client.query.mockReset();
  mockPost.mockReset();
  mockVoidJe.mockReset();
  mockVat.mockReset();
  mockVat.mockImplementation(async (_c, _e, _d, lines: Array<{ tax_rate?: unknown }>) =>
    lines.map((l) => ({ tipo_factor: l.tax_rate ? 'tasa' : null, tax_rate: l.tax_rate ? String(l.tax_rate) : null })));
});

const sql = (call: number) => String(mockQuery.mock.calls[call][0]).replace(/\s+/g, ' ');
const params = (call: number) => mockQuery.mock.calls[call][1];
const txSql = (call: number) => String(client.query.mock.calls[call][0]).replace(/\s+/g, ' ');

describe('listInvoices', () => {
  it('reports the true total so a caller can detect truncation', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '87' }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ invoice_number: 'INV-1' }] });
    const page = await listInvoices(ENTITY, { limit: 1 });
    expect(page.total).toBe(87);
    expect(page.rows).toHaveLength(1);
  });

  it('scopes both statements to the entity and joins the customer for the name', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoices(ENTITY);
    expect(sql(0)).toMatch(/WHERE i\.entity_id = \$1/);
    expect(sql(1)).toMatch(/LEFT JOIN customers c ON c\.id = i\.customer_id/);
    expect(params(0)[0]).toBe(ENTITY);
    expect(params(1)[0]).toBe(ENTITY);
  });

  it('binds the count with exactly the WHERE parameters', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // withAging adds a select-list parameter; binding it on the count too
    // makes Postgres reject the statement ("supplies N parameters…").
    await listInvoices(ENTITY, { withAging: true });
    expect(params(0)).toEqual([ENTITY]);
    expect(params(1).length).toBe(4); // entity + as-of + limit + offset
  });

  it('filters by document date by default, preserving the HTTP behaviour', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoices(ENTITY, { since: '2026-01-01', until: '2026-03-31' });
    expect(sql(0)).toMatch(/i\.invoice_date >= \$2 AND i\.invoice_date <= \$3/);
    expect(sql(0)).not.toMatch(/journal_entries/);
  });

  it('filters by the ledger date when asked, and only then joins the entry', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoices(ENTITY, { since: '2026-01-01', dateBasis: 'posting' });
    expect(sql(0)).toMatch(/LEFT JOIN journal_entries je ON je\.id = i\.journal_entry_id/);
    expect(sql(0)).toMatch(/je\.entry_date >= \$2/);
  });

  it('treats "overdue" as open, owing and past due — all three', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoices(ENTITY, { overdueDays: 30 });
    expect(sql(0)).toMatch(/i\.due_date <= \(\$2::date - \$3::int\)/);
    expect(sql(0)).toMatch(/i\.amount_due > 0/);
    expect(sql(0)).toMatch(/i\.status = ANY\(\$4::text\[\]\)/);
    expect(params(0)[2]).toBe(30);
    expect(params(0)[3]).toEqual([...OPEN_INVOICE_STATUSES]);
  });

  it('reconstructs the as-of balance from the cash applied by that date', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoices(ENTITY, { asOf: '2026-06-30', withAging: true });
    expect(sql(1)).toMatch(/amount_due_as_of/);
    expect(sql(1)).toMatch(/FROM payment_allocations pa/);
    expect(sql(1)).toMatch(/COALESCE\(pa\.applied_on, p\.payment_date\) <= \$\d+::date/); // MNE-001-460
    // A voided payment never happened.
    expect(sql(1)).toMatch(/p\.status <> 'void'/);
    // The same definition customer show uses (#94): unapplications, NSF
    // reversals and credit notes, each dated.
    // A dated unapply stores its day; a reversal and a note's application are
    // instants, read on the entity's calendar (#1504).
    expect(sql(1)).toMatch(/pa\.unapplied_at IS NULL OR pa\.unapplied_at = p\.reversed_at OR pa\.unapplied_at::date >/);
    expect(sql(1)).toMatch(/p\.status <> 'reversed' OR \(p\.reversed_at AT TIME ZONE \$\d+::text\)::date >/);
    expect(sql(1)).toMatch(/FROM credit_note_applications cna/);
    expect(sql(1)).toMatch(/COALESCE\(cna\.applied_on, \(cna\.created_at AT TIME ZONE \$\d+::text\)::date\) <=/);
    expect(params(1)).toContain('America/Hermosillo');
    expect(params(0)).not.toContain('America/Hermosillo');
    // Never-receivable documents are left out, as customer show does.
    expect(sql(0)).toMatch(/i\.status <> ALL\(\$\d+::text\[\]\)/);
    expect(params(0)).toContainEqual([...NEVER_RECEIVABLE_STATUSES]);
  });

  it('takes several statuses at once, which the single-status route could not', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoices(ENTITY, { statuses: ['sent', 'partially_paid'] });
    expect(sql(0)).toMatch(/i\.status = ANY\(\$2::text\[\]\)/);
    expect(params(0)[1]).toEqual(['sent', 'partially_paid']);
  });

  it('orders newest first, as the route did', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoices(ENTITY);
    expect(sql(1)).toMatch(/ORDER BY i\.invoice_date DESC/);
  });
});

describe('getInvoiceById', () => {
  it('returns null instead of throwing, so callers choose the error', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await getInvoiceById(ENTITY, INVOICE)).toBeNull();
    expect(sql(0)).toMatch(/WHERE i\.id = \$1 AND i\.entity_id = \$2/);
    expect(params(0)).toEqual([INVOICE, ENTITY]);
  });

  it('reads the lines by default and nothing else', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: INVOICE }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ line_number: 1 }] });
    const invoice = await getInvoiceById(ENTITY, INVOICE);
    expect(invoice?.lines).toHaveLength(1);
    expect(mockQuery.mock.calls).toHaveLength(2);
    expect(sql(0)).not.toMatch(/journal_entries/);
  });

  it('adds the ledger entry and the cash applied only on request', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: INVOICE }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [{ payment_number: 'PMT-1' }] });
    const invoice = await getInvoiceById(ENTITY, INVOICE, { includeLedger: true, includeAllocations: true });
    expect(sql(0)).toMatch(/LEFT JOIN journal_entries je ON je\.id = i\.journal_entry_id/);
    expect(invoice?.payment_allocations).toHaveLength(1);
  });
});

describe('listInvoiceAllocations', () => {
  it('joins the payment so the caller sees when the cash actually moved', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listInvoiceAllocations(INVOICE);
    expect(sql(0)).toMatch(/JOIN customer_payments p ON p\.id = pa\.payment_id/);
    expect(sql(0)).toMatch(/WHERE pa\.invoice_id = \$1/);
  });
});

describe('resolveInvoice', () => {
  it('looks up a folio, scoped to the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: INVOICE }] });
    await resolveInvoice(ENTITY, 'INV-2026-00042');
    expect(sql(0)).toMatch(/WHERE invoice_number = \$1 AND entity_id = \$2/);
    expect(params(0)).toEqual(['INV-2026-00042', ENTITY]);
  });

  it('looks up a uuid by id, still scoped to the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: INVOICE }] });
    await resolveInvoice(ENTITY, INVOICE);
    expect(sql(0)).toMatch(/WHERE id = \$1 AND entity_id = \$2/);
  });

  it('throws NotFound naming what was looked for', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(resolveInvoice(ENTITY, 'INV-9')).rejects.toThrow(
      expect.objectContaining({ name: 'NotFoundError', message: expect.stringContaining('INV-9') })
    );
  });
});

describe('createInvoice', () => {
  const base = {
    entity_id: ENTITY,
    customer_id: CUSTOMER,
    invoice_date: '2026-08-01',
    due_date: '2026-08-31',
    cfdi_metodo_pago: 'PUE',
    created_by: USER,
    lines: [{ unit_price: '1500', quantity: '2', tax_rate: '16', revenue_account_id: 'acct-1' }],
  };

  /**
   * Every statement answers one row; the entity's says its functional currency,
   * or there is none, and the customer's says its currency (absent: a row with
   * no currency; `false`: no customer of that entity at all).
   */
  const arrange = (functional: string | null = 'USD', customer: string | null | false = null) =>
    client.query.mockImplementation(async (text: string) =>
      String(text).includes('FROM legal_entities')
        ? { rows: functional ? [{ functional_currency: functional }] : [] }
        : String(text).includes('FROM customers')
          ? { rows: customer === false ? [] : [{ currency_code: customer }] }
          : { rows: [{ id: 'new' }] }
    );

  it('refuses an invoice with no lines', async () => {
    await expect(createInvoice({ ...base, lines: [] })).rejects.toThrow(ValidationError);
  });

  it('computes subtotal, tax and total with decimals, never floats', async () => {
    arrange();
    await createInvoice(base);
    const insert = client.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO invoices'))!;
    expect(insert[1][4]).toBe('3000.0000'); // subtotal
    expect(insert[1][5]).toBe('480.0000'); // tax
    expect(insert[1][6]).toBe('3480.0000'); // total
    expect(insert[1][7]).toBe('3480.0000'); // amount_due opens equal to the total
  });

  /** The parameters of each statement that begins with `sql`. */
  const written = (sql: string): string[][] =>
    client.query.mock.calls.filter((c) => String(c[0]).includes(sql)).map((c) => c[1] as string[]);

  it('MNE-001-862: each concept and its tax are stated at the minor unit of the invoice currency, as its CFDI is', async () => {
    arrange();
    // 10.01 × 16 % = 1.6016 → 1.60 · 3.125 → 3.13, × 16 % = 0.5008 → 0.50 · 6.375 → 6.38, × 8 % = 0.5104 → 0.51
    await createInvoice({
      ...base,
      currency_code: 'MXN',
      lines: [
        { unit_price: '10.01', tax_rate: '16', revenue_account_id: 'a' },
        { unit_price: '3.125', tax_rate: '16', revenue_account_id: 'a' },
        { unit_price: '6.375', tax_rate: '8', revenue_account_id: 'a' },
      ],
    });
    expect(written('INSERT INTO invoices ')[0].slice(4, 8)).toEqual(['19.5200', '2.6100', '22.1300', '22.1300']);
    expect(written('INSERT INTO invoice_lines').map((p) => [p[11], p[10]])).toEqual([['10.0100', '1.6000'], ['3.1300', '0.5000'], ['6.3800', '0.5100']]);
  });

  it('MNE-001-862: an invoice in yen is stated in whole yen', async () => {
    arrange();
    // 100.5 → 101, and 10 % of 101 = 10.1 → 10
    await createInvoice({ ...base, currency_code: 'JPY', lines: [{ unit_price: '100.5', tax_rate: '10', revenue_account_id: 'a' }] });
    expect(written('INSERT INTO invoices ')[0].slice(4, 7)).toEqual(['101.0000', '10.0000', '111.0000']);
  });

  describe('MNE-001-1021: a line that rounds to nothing is refused by key, naming its amount', () => {
    const KEY = 'error.VALIDATION_ERROR.document_line_rounds_to_zero';
    const refusal = async (p: Promise<unknown>): Promise<ValidationError> => {
      try {
        await p;
      } catch (e) {
        return e as ValidationError;
      }
      throw new Error('expected a refusal');
    };

    it.each([
      // 1 × 0.004 = 0.004 < 0.005: half-up to the cent it is 0.00
      ['MXN', '0.004', { amount: '0.004', currency: 'MXN', unit: '0.01', zero: '0.00' }],
      ['MXN', '-0.004', { amount: '-0.004', currency: 'MXN', unit: '0.01', zero: '0.00' }],
      // 0.4 < 0.5: half-up to the yen it is 0
      ['JPY', '0.4', { amount: '0.4', currency: 'JPY', unit: '1', zero: '0' }],
    ])('%s, a line of %s: refused, and nothing is written', async (currency, price, params) => {
      client.query.mockResolvedValue({ rows: [{ id: 'new' }] });
      const e = await refusal(
        createInvoice({
          ...base,
          currency_code: currency,
          lines: [
            { unit_price: '100', tax_rate: '16', revenue_account_id: 'a' },
            { unit_price: price, tax_rate: '16', revenue_account_id: 'a' },
          ],
        })
      );
      expect(e).toBeInstanceOf(ValidationError);
      expect(e.messageKey).toEqual({ key: KEY, params });
      expect(written('INSERT INTO')).toEqual([]);
    });

    it('half a cent is not nothing: 0.005 is stated as 0.01', async () => {
      client.query.mockResolvedValue({ rows: [{ id: 'new' }] });
      await createInvoice({ ...base, currency_code: 'MXN', lines: [{ unit_price: '0.005', revenue_account_id: 'a' }] });
      expect(written('INSERT INTO invoice_lines').map((p) => p[11])).toEqual(['0.0100']);
    });

    it('editing a draft refuses the same line before its lines are replaced', async () => {
      client.query.mockResolvedValueOnce({ rows: [{ id: INVOICE, status: 'draft', currency_code: 'MXN', invoice_number: 'INV-2026-00007', invoice_date: '2026-07-31' }] });
      client.query.mockResolvedValue({ rows: [] });
      const e = await refusal(
        updateDraftInvoice(INVOICE, { entityId: ENTITY, lines: [{ unit_price: '0.004', revenue_account_id: 'a' }] }, USER)
      );
      expect(e.messageKey).toEqual({ key: KEY, params: { amount: '0.004', currency: 'MXN', unit: '0.01', zero: '0.00' } });
      expect(written('DELETE FROM invoice_lines')).toEqual([]);
      expect(written('INSERT INTO')).toEqual([]);
    });
  });

  it('opens the document as a draft, never posted and never stamped', async () => {
    arrange();
    await createInvoice(base);
    const insert = client.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO invoices'))!;
    expect(String(insert[0]).replace(/\s+/g, ' ')).toMatch(/\$11, 'draft'/);
    expect(String(insert[0])).not.toMatch(/cfdi_uuid|journal_entry_id/);
  });

  it('numbers the lines from one and carries the tax per line', async () => {
    arrange();
    await createInvoice({
      ...base,
      lines: [
        { unit_price: '100', revenue_account_id: 'a' },
        { unit_price: '50', quantity: '3', tax_rate: '16', revenue_account_id: 'b' },
      ],
    });
    const lineInserts = client.query.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO invoice_lines'));
    expect(lineInserts).toHaveLength(2);
    expect(lineInserts[0][1][2]).toBe(1);
    expect(lineInserts[1][1][2]).toBe(2);
    expect(lineInserts[1][1][10]).toBe('24.0000'); // 150 * 16%
    expect(lineInserts[0][1][5]).toBe('1.0000'); // quantity defaults to one
  });

  it('MNE-001-1022: without a currency the invoice is born in the functional currency of its entity, not in USD', async () => {
    arrange('MXN');
    await createInvoice(base);
    expect(written('INSERT INTO invoices ')[0][8]).toBe('MXN');
    const read = client.query.mock.calls.find((c) => String(c[0]).includes('FROM legal_entities'))!;
    expect(read[1]).toEqual([ENTITY]);
  });

  it('MNE-001-1022: and its lines are stated at the minor unit of that currency', async () => {
    arrange('JPY');
    // 100.5 → 101 yen, and 10 % of 101 = 10.1 → 10; in USD it would have been 100.50 and 10.05.
    await createInvoice({ ...base, currency_code: null, lines: [{ unit_price: '100.5', tax_rate: '10', revenue_account_id: 'a' }] });
    expect(written('INSERT INTO invoices ')[0].slice(4, 9)).toEqual(['101.0000', '10.0000', '111.0000', '111.0000', 'JPY']);
  });

  it('MNE-001-1022: a stated currency is kept and the entity is not read for it', async () => {
    arrange('MXN');
    await createInvoice({ ...base, currency_code: 'USD' });
    expect(written('INSERT INTO invoices ')[0][8]).toBe('USD');
    expect(reads('legal_entities')).toHaveLength(0);
  });

  /** The reads of a currency; the books of the entity are read for its payment method (MNE-001-1334). */
  const reads = (table: string) => client.query.mock.calls.filter(
    (c) => String(c[0]).includes(`FROM ${table}`) && !String(c[0]).includes('accounting_standard')
  );

  describe('MNE-001-1166: without a currency the invoice takes its customer\'s, and only then its entity\'s', () => {
    it('a dollar customer of a peso entity gets a draft in dollars, and the entity is not read for it', async () => {
      arrange('MXN', 'USD');
      await createInvoice(base);
      expect(written('INSERT INTO invoices ')[0][8]).toBe('USD');
      expect(reads('legal_entities')).toHaveLength(0);
    });

    it('the customer is read inside the entity, in the same statement', async () => {
      arrange('MXN', 'USD');
      await createInvoice(base);
      const [read] = reads('customers');
      expect(String(read[0]).replace(/\s+/g, ' ')).toMatch(/WHERE id = \$1 AND entity_id = \$2/);
      expect(read[1]).toEqual([CUSTOMER, ENTITY]);
    });

    it('and its lines are stated at the minor unit of the customer\'s currency', async () => {
      arrange('MXN', 'JPY');
      // 100.5 → 101 yen, and 10 % of 101 = 10.1 → 10; in pesos it would have been 100.50 and 10.05.
      await createInvoice({ ...base, currency_code: null, lines: [{ unit_price: '100.5', tax_rate: '10', revenue_account_id: 'a' }] });
      expect(written('INSERT INTO invoices ')[0].slice(4, 9)).toEqual(['101.0000', '10.0000', '111.0000', '111.0000', 'JPY']);
    });

    it.each([
      ['null', null],
      ['empty', ''],
      ['blank (a CHAR(3) of spaces)', '   '],
    ])('a customer whose currency is %s leaves the entity\'s', async (_label, currency) => {
      arrange('MXN', currency);
      await createInvoice(base);
      expect(written('INSERT INTO invoices ')[0][8]).toBe('MXN');
      expect(reads('legal_entities')[0][1]).toEqual([ENTITY]);
    });

    it('a customer the entity does not have is not found, and nothing is written', async () => {
      arrange('MXN', false);
      requireIds.mockRejectedValueOnce(new NotFoundError('Customer', base.customer_id));
      await expect(createInvoice(base)).rejects.toThrow(NotFoundError);
      expect(written('INSERT INTO invoices ')).toHaveLength(0);
    });

    it.each([
      ['absent', undefined],
      ['null', null],
      ['empty', ''],
      ['blank', '   '],
    ])('a stated currency that is %s counts as none', async (_label, currency) => {
      arrange('MXN', 'USD');
      await createInvoice({ ...base, currency_code: currency });
      expect(written('INSERT INTO invoices ')[0][8]).toBe('USD');
    });

    it('a stated currency reads neither the customer nor the entity', async () => {
      arrange('MXN', 'USD');
      await createInvoice({ ...base, currency_code: 'EUR' });
      expect(written('INSERT INTO invoices ')[0][8]).toBe('EUR');
      expect(reads('customers')).toHaveLength(0);
      expect(reads('legal_entities')).toHaveLength(0);
    });

    it('the currency is settled before the folio is drawn', async () => {
      arrange('MXN', 'USD');
      const folios = vi.mocked(nextEntityNumber);
      folios.mockClear();
      let customerReadFirst = false;
      folios.mockImplementationOnce(async () => {
        customerReadFirst = reads('customers').length === 1;
        return 'INV-2026-00007';
      });
      await createInvoice(base);
      expect(customerReadFirst).toBe(true);
    });
  });

  it('MNE-001-1022: with no entity to take the currency from, it refuses by key before drawing a folio', async () => {
    arrange(null);
    const folios = vi.mocked(nextEntityNumber);
    folios.mockClear();
    await expect(createInvoice(base)).rejects.toMatchObject({
      code: 'ENTITY_NOT_FOUND',
      messageKey: expect.objectContaining({ key: 'error.ENTITY_NOT_FOUND.functional_currency', params: { entity: ENTITY } }),
    });
    expect(folios).not.toHaveBeenCalled();
    expect(written('INSERT INTO invoices ')).toHaveLength(0);
  });
});

describe('issueInvoice — issuing is not sending', () => {
  const invoiceRow = {
    id: INVOICE, entity_id: ENTITY, invoice_number: 'INV-2026-00002',
    status: 'draft', invoice_date: '2026-10-31', total_amount: '3480.0000', journal_entry_id: null,
  };

  function arrangeIssue(entry: { id: string; entry_number: string } | null) {
    client.query.mockImplementation(async (text: string) => {
      const t = String(text);
      if (t.includes('FOR UPDATE')) return { rows: [invoiceRow] };
      if (t.includes('FROM invoice_lines')) return { rows: [{ line_number: 1 }] };
      if (t.includes('journal_entry_lines')) return { rows: [{ line_number: 1, account_code: '1120' }] };
      if (t.includes('SELECT * FROM invoices')) return { rows: [{ ...invoiceRow, status: 'sent' }] };
      return { rows: [] };
    });
    mockPost.mockResolvedValue(entry);
  }

  it('asks the VAT of its lines before it writes, and writes nothing when they do not say it (MNE-001-1380)', async () => {
    arrangeIssue({ id: 'je-1', entry_number: 'JE-1' });
    vi.mocked(requireDraftVat).mockRejectedValueOnce(new ValidationError('line 1 does not say its VAT'));
    await expect(issueInvoice(INVOICE, USER, { entityId: ENTITY })).rejects.toThrow(/line 1/);
    expect(client.query.mock.calls.some((c) => String(c[0]).includes('UPDATE invoices'))).toBe(false);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('does not touch the delivery fields when it is only issuing', async () => {
    arrangeIssue({ id: 'je-1', entry_number: 'JE-2026-00006' });
    await issueInvoice(INVOICE, USER, { entityId: ENTITY });
    const update = client.query.mock.calls.find((c) => String(c[0]).includes('UPDATE invoices SET status'))!;
    expect(String(update[0])).toMatch(/SET status = 'sent'/);
    expect(String(update[0])).not.toMatch(/sent_at|sent_to/);
  });

  it('stamps the delivery fields for the caller that really delivered', async () => {
    arrangeIssue({ id: 'je-1', entry_number: 'JE-1' });
    await issueInvoice(INVOICE, USER, { entityId: ENTITY, markSent: true, sentTo: 'ap@acme.com' });
    const update = client.query.mock.calls.find((c) => String(c[0]).includes('UPDATE invoices SET status'))!;
    expect(String(update[0])).toMatch(/sent_at = NOW\(\), sent_to = \$1/);
    expect(update[1][0]).toBe('ap@acme.com');
  });

  it('posts through the single AR path and hands back what to attest', async () => {
    arrangeIssue({ id: 'je-1', entry_number: 'JE-1' });
    const result = await issueInvoice(INVOICE, USER, { entityId: ENTITY });
    expect(mockPost).toHaveBeenCalledOnce();
    expect(result.attest).toEqual({ entityId: ENTITY, entryId: 'je-1' });
    expect(result.entryLines).toHaveLength(1);
  });

  it('reports an already-posted invoice instead of posting twice', async () => {
    client.query.mockImplementation(async (text: string) => {
      const t = String(text);
      if (t.includes('FOR UPDATE')) return { rows: [{ ...invoiceRow, journal_entry_id: 'je-old' }] };
      return { rows: [{ ...invoiceRow, journal_entry_id: 'je-old' }] };
    });
    mockPost.mockResolvedValue(null); // idempotent: it refuses to post again
    const result = await issueInvoice(INVOICE, USER, { entityId: ENTITY });
    expect(result.alreadyPosted).toBe(true);
    expect(result.entry).toBeNull();
    expect(result.attest).toBeNull();
  });

  it('refuses a void invoice when the caller asked for the guard', async () => {
    client.query.mockResolvedValue({ rows: [{ ...invoiceRow, status: 'void' }] });
    await expect(issueInvoice(INVOICE, USER, { entityId: ENTITY, enforceStatusGuard: true })).rejects.toThrow(ValidationError);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('leaves the historical HTTP path unguarded, so /send behaves as before', async () => {
    arrangeIssue({ id: 'je-1', entry_number: 'JE-1' });
    client.query.mockImplementation(async (text: string) => {
      const t = String(text);
      if (t.includes('FOR UPDATE')) return { rows: [{ ...invoiceRow, status: 'void' }] };
      if (t.includes('FROM invoice_lines')) return { rows: [] };
      if (t.includes('journal_entry_lines')) return { rows: [] };
      return { rows: [invoiceRow] };
    });
    await expect(issueInvoice(INVOICE, USER, { entityId: ENTITY, markSent: true })).resolves.toBeDefined();
  });

  it('throws NotFound when the invoice is gone', async () => {
    client.query.mockResolvedValue({ rows: [] });
    await expect(issueInvoice(INVOICE, USER, { entityId: ENTITY })).rejects.toThrow(NotFoundError);
  });

  it('computes the whole effect and returns it, for --dry-run', async () => {
    arrangeIssue({ id: 'je-1', entry_number: 'JE-2026-00006' });
    const result = await issueInvoice(INVOICE, USER, { entityId: ENTITY, dryRun: true });
    // The work really happened — the transaction is what gets thrown away.
    expect(mockPost).toHaveBeenCalledOnce();
    expect(result.dryRun).toBe(true);
    expect(result.entry?.entry_number).toBe('JE-2026-00006');
  });

  it('lets a real failure out instead of swallowing it as a dry run', async () => {
    client.query.mockImplementation(async (text: string) => {
      if (String(text).includes('FOR UPDATE')) return { rows: [invoiceRow] };
      return { rows: [] };
    });
    mockPost.mockRejectedValue(new Error('No hay cuenta mapeada al rol "cxc"'));
    await expect(issueInvoice(INVOICE, USER, { entityId: ENTITY, dryRun: true })).rejects.toThrow(/cxc/);
  });
});

describe('voidInvoice', () => {
  const voided = {
    id: INVOICE, entity_id: ENTITY, invoice_number: 'INV-2026-00002',
    status: 'void', journal_entry_id: 'je-1',
  };
  const guardRow = (o: Partial<{ cfdi_uuid: string | null; cfdi_status: string | null; applied: string }> = {}) => ({
    rows: [{ invoice_number: 'INV-2026-00002', cfdi_uuid: null, cfdi_status: null, applied: '0', ...o }],
  });
  /** The guard finds nothing to refuse: no CFDI, no cash applied. */
  const clear = () => mockQuery.mockResolvedValueOnce(guardRow());
  const keyOf = (err: unknown) => (err as ConflictError).messageKey;

  it('refuses a stamped invoice by key, and touches nothing (#1513)', async () => {
    mockQuery.mockResolvedValueOnce(guardRow({ cfdi_uuid: 'UUID-1', cfdi_status: 'stamped' }));
    const err: unknown = await voidInvoice(INVOICE, USER, { entityId: ENTITY }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(keyOf(err)).toEqual({
      key: 'error.RESOURCE_ALREADY_EXISTS.invoice.void_cfdi_in_force',
      params: { number: 'INV-2026-00002', uuid: 'UUID-1' },
    });
    expect(client.query).not.toHaveBeenCalled();
  });

  it('refuses an invoice marked stamped with no UUID, and one with a UUID in any state but cancelled', async () => {
    for (const row of [
      { cfdi_uuid: null, cfdi_status: 'stamped' },
      { cfdi_uuid: 'UUID-1', cfdi_status: 'pending' },
      { cfdi_uuid: 'UUID-1', cfdi_status: 'failed' },
      { cfdi_uuid: 'UUID-1', cfdi_status: null },
    ]) {
      mockQuery.mockResolvedValueOnce(guardRow(row));
      const err: unknown = await voidInvoice(INVOICE, USER, { entityId: ENTITY }).catch((e: unknown) => e);
      expect(keyOf(err)?.key, JSON.stringify(row)).toBe('error.RESOURCE_ALREADY_EXISTS.invoice.void_cfdi_in_force');
    }
    expect(client.query).not.toHaveBeenCalled();
  });

  it('voids an invoice whose CFDI is recorded cancelled', async () => {
    mockQuery.mockResolvedValueOnce(guardRow({ cfdi_uuid: 'UUID-1', cfdi_status: 'cancelled' }));
    client.query.mockResolvedValue({ rows: [voided] });
    mockVoidJe.mockResolvedValue({ entry: {}, reversal: { id: 'rev-1', entry_date: '2026-10-31' } });
    const result = await voidInvoice(INVOICE, USER, { entityId: ENTITY });
    expect(result.reversalEntryId).toBe('rev-1');
  });

  it('refuses an invoice with cash applied to it, by key and at the cent', async () => {
    mockQuery.mockResolvedValueOnce(guardRow({ applied: '500.0000' }));
    const err: unknown = await voidInvoice(INVOICE, USER, { entityId: ENTITY }).catch((e: unknown) => e);
    expect(keyOf(err)).toEqual({
      key: 'error.RESOURCE_ALREADY_EXISTS.invoice.void_cash_applied',
      params: { number: 'INV-2026-00002', applied: '500.00' },
    });
    expect(client.query).not.toHaveBeenCalled();
  });

  it('reads the guard in the caller\'s entity, and counts only allocations still applied', async () => {
    clear();
    client.query.mockResolvedValue({ rows: [voided] });
    mockVoidJe.mockResolvedValue({ entry: {}, reversal: { id: 'rev-1', entry_date: '2026-10-31' } });
    await voidInvoice(INVOICE, USER, { entityId: ENTITY });
    expect(sql(0)).toMatch(/i\.id = \$1 AND i\.entity_id = \$2/);
    expect(sql(0)).toMatch(/pa\.unapplied_at IS NULL/);
    expect(params(0)).toEqual([INVOICE, ENTITY]);
  });

  it('annuls the ledger entry with a linked reversal, in the same transaction', async () => {
    clear();
    client.query.mockResolvedValue({ rows: [voided] });
    mockVoidJe.mockResolvedValue({ entry: {}, reversal: { id: 'rev-1', entry_date: '2026-10-31' } });
    const result = await voidInvoice(INVOICE, USER, { entityId: ENTITY });
    expect(mockVoidJe).toHaveBeenCalledWith(client, 'je-1', USER, 'Invoice INV-2026-00002 voided');
    expect(result.reversalEntryId).toBe('rev-1');
    expect(result.attest).toEqual({ entityId: ENTITY, entryId: 'rev-1' });
  });

  it('MNE-001-1208 · the cost is reversed in the same transaction, on the day of the mirror, and attested only once committed', async () => {
    const back = { costReversals: [] };
    vi.mocked(reverseInvoiceCost).mockResolvedValue(back as never);
    client.query.mockResolvedValue({ rows: [voided] });
    mockVoidJe.mockResolvedValue({ entry: {}, reversal: { id: 'rev-1', entry_date: '2026-10-31' } });
    clear();
    await voidInvoice(INVOICE, USER, { entityId: ENTITY, dryRun: true });
    expect(attestReturns).not.toHaveBeenCalled();
    clear();
    expect((await voidInvoice(INVOICE, USER, { entityId: ENTITY })).inventory).toBe(back);
    expect(reverseInvoiceCost).toHaveBeenLastCalledWith(
      client, { tenantId: 'tenant-1', entityId: ENTITY }, { id: INVOICE, number: 'INV-2026-00002' },
      { date: '2026-10-31', memo: 'Invoice INV-2026-00002 voided' }, USER
    );
    expect(attestReturns).toHaveBeenCalledExactlyOnceWith(back);
    vi.mocked(reverseInvoiceCost).mockResolvedValue(null);
  });

  it('MNE-001-501 · the VAT its stamp moved goes back in the same transaction, audited, and attested only once committed', async () => {
    const back = { tenantId: 'tenant-1', entityId: ENTITY, entryId: 'rev-vat' };
    vi.mocked(reverseParkedVat).mockResolvedValueOnce(back).mockResolvedValueOnce(back);
    client.query.mockResolvedValue({ rows: [voided] });
    mockVoidJe.mockResolvedValue({ entry: {}, reversal: { id: 'rev-1', entry_date: '2026-10-31' } });
    clear();
    await voidInvoice(INVOICE, USER, { entityId: ENTITY, dryRun: true });
    expect(attestEntryAsync).not.toHaveBeenCalled();
    clear();
    expect((await voidInvoice(INVOICE, USER, { entityId: ENTITY })).parkedVat).toBe(back);
    expect(reverseParkedVat).toHaveBeenLastCalledWith(client, ENTITY, 'je-1', USER, 'Invoice INV-2026-00002 voided');
    expect(client.query.mock.calls.some((c) => JSON.stringify(c[1] ?? []).includes('iva_reclass_reversal_entry_id'))).toBe(true);
    expect(attestEntryAsync).toHaveBeenCalledExactlyOnceWith('tenant-1', ENTITY, 'rev-vat');
  });

  it('refuses an invoice migrated with the opening: reversing its entry would undo the whole opening', async () => {
    clear();
    client.query.mockImplementation(async (text: string) =>
      /FROM journal_entries/.test(text) ? { rows: [{ source_type: 'opening_balance' }] } : { rows: [voided] }
    );
    const err: unknown = await voidInvoice(INVOICE, USER, { entityId: ENTITY }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as Error).message).toContain('credit note');
    expect(mockVoidJe).not.toHaveBeenCalled();
    expect(client.query.mock.calls[1][1]).toEqual(['je-1', ENTITY]);
  });

  it('carries the reason into the reversal when one was given', async () => {
    clear();
    client.query.mockResolvedValue({ rows: [voided] });
    mockVoidJe.mockResolvedValue({ entry: {}, reversal: { id: 'rev-1', entry_date: '2026-10-31' } });
    await voidInvoice(INVOICE, USER, { entityId: ENTITY, reason: 'billed twice' });
    expect(mockVoidJe).toHaveBeenCalledWith(
      client, 'je-1', USER, 'Invoice INV-2026-00002 voided: billed twice'
    );
  });

  it('keeps the historical guard in SQL: a paid or void invoice is not found', async () => {
    clear();
    client.query.mockResolvedValue({ rows: [] });
    await expect(voidInvoice(INVOICE, USER, { entityId: ENTITY })).rejects.toThrow(NotFoundError);
    expect(txSql(0)).toMatch(/status NOT IN \('paid', 'void'\)/);
  });

  it('does nothing to the ledger for an invoice that never reached it', async () => {
    clear();
    client.query.mockResolvedValue({ rows: [{ ...voided, journal_entry_id: null }] });
    const result = await voidInvoice(INVOICE, USER, { entityId: ENTITY });
    expect(mockVoidJe).not.toHaveBeenCalled();
    expect(result.reversalEntryId).toBeNull();
  });

  it('computes the reversal and throws it away, for --dry-run', async () => {
    clear();
    client.query.mockResolvedValue({ rows: [voided] });
    mockVoidJe.mockResolvedValue({ entry: {}, reversal: { id: 'rev-1', entry_date: '2026-10-31' } });
    const result = await voidInvoice(INVOICE, USER, { entityId: ENTITY, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.reversalEntryId).toBe('rev-1');
  });

  it('throws NotFound when the guard cannot find the invoice in the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(voidInvoice(INVOICE, USER, { entityId: ENTITY })).rejects.toThrow(NotFoundError);
    expect(client.query).not.toHaveBeenCalled();
  });
});

// A key without a year, of the scheme before 043, is printed under the year of
// the clock: each side of a new year is pinned, for this block only.
describe('listEntitySequences', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([2026, 2027])('in %i, turns a counter into the last folio issued and the next one', async (year) => {
    vi.setSystemTime(new Date(year, 0, 1, 12));
    mockQuery.mockResolvedValueOnce({
      rows: [{ name: 'invoice', value: '4', updated_at: null }],
    });
    const rows = await listEntitySequences(ENTITY);
    expect(rows[0]).toMatchObject({
      document_type: 'invoice',
      issued: 4,
      last_number: `INV-${year}-00004`,
      next_number: `INV-${year}-00005`,
    });
  });

  it.each([2026, 2027])('in %i, says nothing was issued rather than inventing folio zero', async (year) => {
    vi.setSystemTime(new Date(year, 0, 1, 12));
    mockQuery.mockResolvedValueOnce({ rows: [{ name: 'invoice', value: '0', updated_at: null }] });
    const rows = await listEntitySequences(ENTITY);
    expect(rows[0].last_number).toBeNull();
    expect(rows[0].next_number).toBe(`INV-${year}-00001`);
  });

  it.each([[2026, 2027], [2027, 2026]])('a series of %i keeps its year when read in %i', async (series, today) => {
    vi.setSystemTime(new Date(today, 0, 1, 12));
    mockQuery.mockResolvedValueOnce({ rows: [{ name: `invoice_${series}`, value: '4', updated_at: null }] });
    const rows = await listEntitySequences(ENTITY);
    expect(rows[0]).toMatchObject({ last_number: `INV-${series}-00004`, next_number: `INV-${series}-00005` });
  });

  it('knows the prefixes the code actually draws with', () => {
    expect(SEQUENCE_PREFIXES.invoice).toBe('INV');
    expect(SEQUENCE_PREFIXES.customer_payment).toBe('PMT');
    expect(SEQUENCE_PREFIXES.journal_entry).toBe('JE');
  });

  it('scopes to the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listEntitySequences(ENTITY);
    expect(sql(0)).toMatch(/WHERE entity_id = \$1/);
    expect(params(0)).toEqual([ENTITY]);
  });
});
