import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// El camino con auditoría corre en transacción: el cambio y su rastro se
// confirman juntos. withTransaction entrega el cliente del arnés.
const { clienteTx } = vi.hoisted(() => ({ clienteTx: { query: vi.fn() } }));

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(clienteTx)),
}));

// R2: scope.ts se mockea PASANDO por el mismo mockQuery, para que las
// secuencias mockResolvedValueOnce de cada prueba sigan alineadas (una
// consulta por lectura, como antes). La frontera real la prueba la suite de
// integración (perimetro-r2); aquí se prueba la lógica del servicio.
vi.mock('../../../src/database/scope.js', async () => {
  const { NotFoundError } = await vi.importActual<typeof import('../../../src/utils/errors.js')>(
    '../../../src/utils/errors.js'
  );
  const { query } = await import('../../../src/database/connection.js');
  const find = async (tabla: string, id: string) => {
    const r = await (query as unknown as (s: string, p: unknown[]) => Promise<{ rows: unknown[] }>)(
      `SELECT * FROM ${tabla} WHERE id = $1 AND entity_id = $2`,
      [id, 'e-1']
    );
    return (r.rows[0] as Record<string, unknown> | undefined) ?? null;
  };
  return {
    entityScope: (tenantId: string, entityId: string) => ({ kind: 'entity', tenantId, entityId }),
    tenantScope: (tenantId: string) => ({ kind: 'tenant', tenantId }),
    findByIdInScope: find,
    // Whose ids a record may name: tests/database/scope-ids-of-entity.spec.ts.
    requireIdsOfEntity: vi.fn(async () => {}),
    requireByIdInScope: async (tabla: string, id: string) => {
      const fila = await find(tabla, id);
      if (!fila) throw new NotFoundError(tabla, id);
      return fila;
    },
    condicionDeAlcance: async (_t: string, _s: unknown, i: number) => ({
      sql: `entity_id = $${i}`,
      valor: 'e-1',
    }),
  };
});


// "Today" comes from zona_horaria through its own resolver (#242), which the
// zone tests cover; here it is a fixed day so the query sequences stay aligned.
vi.mock('../../../src/services/policy/today.js', () => ({
  todayFor: vi.fn(async () => '2026-10-31'),
  todayForEntity: vi.fn(async () => '2026-10-31'),
  todayForCustomer: vi.fn(async () => '2026-10-31'),
  zoneFor: vi.fn(async () => 'America/Hermosillo'),
  zoneForEntity: vi.fn(async () => 'America/Hermosillo'),
}));

import {
  listCustomers,
  getCustomerById,
  getCustomerBalance,
  listCustomerOpenInvoices,
  resolveCustomer,
  createCustomer,
  updateCustomer,
  archiveCustomer,
  restoreCustomer,
  customerLabel,
  amountsByCurrency,
  describeBalance,
  OPEN_INVOICE_STATUSES,
  NEVER_RECEIVABLE_STATUSES,
  CUSTOMER_UPDATABLE_FIELDS,
} from '../../../src/services/ar/customer-service.js';
import { query } from '../../../src/database/connection.js';
import { NotFoundError, ValidationError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const SCOPE = { kind: 'entity', tenantId: 't-1', entityId: 'e-1' } as const;
const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CUSTOMER = '11111111-2222-3333-4444-555555555555';
const USER = 'user-1';
const TENANT = 'tenant-1';

beforeEach(() => {
  mockQuery.mockReset();
  clienteTx.query.mockReset();
});

const sql = (call: number) => String(mockQuery.mock.calls[call][0]).replace(/\s+/g, ' ');
const params = (call: number) => mockQuery.mock.calls[call][1];

describe('listCustomers', () => {
  it('reports the true total so a caller can detect truncation', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '318' }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ customer_number: 'C-2026-00001' }] });
    const page = await listCustomers(ENTITY, { limit: 1 });
    expect(page.total).toBe(318);
    expect(page.rows).toHaveLength(1);
  });

  it('scopes every query to the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY);
    expect(sql(0)).toMatch(/WHERE c\.entity_id = \$1/);
    expect(params(0)[0]).toBe(ENTITY);
    expect(params(1)[0]).toBe(ENTITY);
  });

  it('keeps the historical search columns exactly, so the REST contract does not widen', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '1' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { search: 'acme' });
    expect(sql(0)).toMatch(
      /\(c\.company_name ILIKE \$2 OR c\.customer_number ILIKE \$2 OR c\.first_name ILIKE \$2 OR c\.last_name ILIKE \$2\)/
    );
    expect(params(0)[1]).toBe('%acme%');
    // Not email, not tax_id: widening the match would change what the API returns.
    expect(sql(0)).not.toMatch(/email ILIKE/);
  });

  it('computes no balance by default, so the HTTP response keeps its columns', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { isActive: true });
    expect(sql(1)).not.toMatch(/LATERAL/);
    expect(sql(1)).toMatch(/SELECT c\.\* FROM customers c WHERE/);
  });

  it('joins the balance once, for the count and the page alike', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { withBalance: true });
    // Both statements carry the join: a filter on the balance has to be
    // countable, and Postgres rejects a bind with unreferenced parameters.
    expect(sql(0)).toMatch(/LEFT JOIN LATERAL/);
    expect(sql(1)).toMatch(/LEFT JOIN LATERAL/);
    expect(params(0)).toHaveLength(3);
    expect(params(0)[2]).toEqual([...OPEN_INVOICE_STATUSES]);
  });

  it('excludes drafts from what a customer owes', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { withBalance: true });
    // A draft has not been issued and has not touched the ledger.
    expect(params(0)[2]).not.toContain('draft');
    expect(sql(0)).toMatch(/i\.status = ANY/);
  });

  it('reads the maintained amount_due for today, and rebuilds it for a past date', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { withBalance: true });
    expect(sql(0)).toMatch(/SELECT i\.amount_due AS amount/);

    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { withBalance: true, asOf: '2026-03-31' });
    expect(sql(0)).toMatch(/i\.total_amount - COALESCE/);
    expect(sql(0)).toMatch(/COALESCE\(pa\.applied_on, p\.payment_date\) <= \$\d+::date/); // MNE-001-460
    expect(sql(0)).toMatch(/i\.invoice_date <= \$\d+::date/);
    // A paid invoice may well have been open on the reference date.
    expect(params(0)[2]).toEqual([...NEVER_RECEIVABLE_STATUSES]);
    // #1504: its reversals and credit notes are dated on the entity's calendar.
    expect(params(0)[3]).toBe('America/Hermosillo');
    expect(sql(0)).toMatch(/COALESCE\(cna\.applied_on, \(cna\.created_at AT TIME ZONE \$4::text\)::date\) <= \$2::date/);
    expect(params(1)).toHaveLength(6);
  });

  it('filters on the computed balance, not on a stored column', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { overdueOnly: true, balanceGreaterThan: '1000' });
    expect(sql(0)).toMatch(/bal\.overdue_balance > 0/);
    expect(sql(0)).toMatch(/bal\.open_balance > \$\d+/);
    expect(params(0)).toContain('1000');
  });

  it('orders by the name a person would look under', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY);
    expect(sql(1)).toMatch(/ORDER BY COALESCE\(c\.company_name, c\.first_name\)/);
  });
});

describe('MNE-001-741 · the balance per customer never adds currencies', () => {
  it('groups by the document currency and weighs the book value, still in the two statements of the list', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomers(ENTITY, { withBalance: true, balanceGreaterThan: '1000' });
    expect(mockQuery.mock.calls).toHaveLength(2);
    for (const call of [0, 1]) {
      expect(sql(call)).toMatch(/GROUP BY doc\.currency_code/);
      // The book value of the report layer, with the functional currency of the entity ($1) read once.
      expect(sql(call)).toMatch(
        /CASE WHEN i\.currency_code IS NULL OR i\.currency_code = \(SELECT functional_currency FROM legal_entities WHERE id = \$1\) THEN a\.amount ELSE ROUND\(a\.amount \* i\.exchange_rate, CASE \(SELECT functional_currency [^)]+\) WHEN [^)]+ ELSE 2 END\)::numeric\(19,4\) END/
      );
      expect(sql(call)).toMatch(/ORDER BY cur\.currency_code COLLATE "C"/);
      // --balance-gt compares the book value, never a sum of raw amounts.
      expect(sql(call)).toMatch(/COALESCE\(SUM\(cur\.book_open\), 0\) AS open_balance/);
      // MNE-001-1304: less the notes issued and not applied, the figure ar reconcile weighs.
      expect(sql(call)).toMatch(/SUM\(doc\.book - doc\.book_unapplied\) AS book_open/);
      expect(sql(call)).toMatch(/bal\.open_balance > \$\d+/);
    }
    expect(sql(1)).toMatch(/bal\.book_currency, bal\.unapplied_credit_notes, bal\.balances_by_currency/);
  });

  it('the detail reads the entity of the customer once, not per document', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ open_balance: '0', balances_by_currency: [] }] });
    await getCustomerBalance(CUSTOMER);
    expect(mockQuery.mock.calls).toHaveLength(1);
    expect(sql(0)).toMatch(/WHERE id = \(SELECT entity_id FROM customers WHERE id = \$1\)\)/);
  });

  it('each open document on the card says its currency and its book value', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomerOpenInvoices(CUSTOMER);
    expect(sql(0)).toMatch(/i\.currency_code/);
    expect(sql(0)).toMatch(/ROUND\(d\.amount \* i\.exchange_rate, CASE [^;]+ ELSE 2 END\)::numeric\(19,4\) END AS book_amount_due/);
  });

  it('prints the balance per currency, and the book value only when a foreign currency is in it', () => {
    const usd = { currency_code: 'USD', open_documents: 1, open_balance: '300.0000', overdue_balance: '0',
      book_open_balance: '5250.0000', book_overdue_balance: '0', unapplied_credit_notes: '0', book_unapplied_credit_notes: '0' };
    const mxn = { ...usd, currency_code: 'MXN', open_balance: '2400.0000', book_open_balance: '2400.0000' };
    expect(amountsByCurrency([mxn, usd])).toBe('MXN 2400.0000; USD 300.0000');
    expect(describeBalance({ balances_by_currency: [usd], open_balance: '5250.0000', book_currency: 'MXN' }))
      .toBe('USD 300.0000 (book value 5250.0000 MXN)');
    expect(describeBalance({ balances_by_currency: [mxn], open_balance: '2400.0000', book_currency: 'MXN' }))
      .toBe('MXN 2400.0000');
  });
});

describe('getCustomerBalance', () => {
  it('is one query, and never reads a stored balance column', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ open_balance: '11600.0000', overdue_balance: '0', open_documents: 1, oldest_due_date: null }],
    });
    const balance = await getCustomerBalance(CUSTOMER);
    expect(balance.open_balance).toBe('11600.0000');
    expect(mockQuery.mock.calls).toHaveLength(1);
    expect(sql(0)).not.toMatch(/customers\.balance|c\.balance/);
  });

  it('counts as past due only what was already due at the reference date', async () => {
    // #1504: a past day is read on the calendar of the customer's entity.
    mockQuery.mockResolvedValueOnce({ rows: [{ entity_id: ENTITY }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ open_balance: '0' }] });
    await getCustomerBalance(CUSTOMER, '2026-06-30');
    expect(sql(0)).toMatch(/SELECT entity_id FROM customers WHERE id = \$1/);
    expect(sql(1)).toMatch(/i\.due_date < \$2::date AS overdue/);
    expect(sql(1)).toMatch(/\(p\.reversed_at AT TIME ZONE \$4::text\)::date > \$2::date/);
    expect(params(1)).toEqual([CUSTOMER, '2026-06-30', [...NEVER_RECEIVABLE_STATUSES], 'America/Hermosillo']);
  });
});

describe('listCustomerOpenInvoices', () => {
  it('shows the same documents the balance is made of', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await listCustomerOpenInvoices(CUSTOMER);
    expect(sql(0)).toMatch(/d\.amount > 0/);
    expect(params(0)[2]).toEqual([...OPEN_INVOICE_STATUSES]);
    expect(sql(0)).toMatch(/ORDER BY i\.due_date ASC/);
  });
});

describe('resolveCustomer — what a person types vs what the tables hold', () => {
  it('takes a uuid by id, scoped to the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    await resolveCustomer(ENTITY, CUSTOMER);
    expect(sql(0)).toMatch(/WHERE id = \$1 AND entity_id = \$2/);
    expect(params(0)).toEqual([CUSTOMER, ENTITY]);
  });

  it('prefers the customer number over a name match', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER, customer_number: 'C-2026-00001' }] });
    const found = await resolveCustomer(ENTITY, 'C-2026-00001');
    expect(found.id).toBe(CUSTOMER);
    expect(mockQuery.mock.calls).toHaveLength(1);
  });

  it('refuses an ambiguous name instead of silently picking the first row', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // not a customer number
    mockQuery.mockResolvedValueOnce({
      rows: [
        { customer_number: 'C-1', company_name: 'ACME Norte' },
        { customer_number: 'C-2', company_name: 'ACME Sur' },
      ],
    });
    await expect(resolveCustomer(ENTITY, 'ACME')).rejects.toThrow(
      expect.objectContaining({ name: 'ConflictError', message: expect.stringContaining('C-1') })
    );
  });

  it('throws NotFound naming what was looked for', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(resolveCustomer(ENTITY, 'nobody')).rejects.toThrow(
      expect.objectContaining({ name: 'NotFoundError', message: expect.stringContaining('nobody') })
    );
  });
});

describe('createCustomer', () => {
  const base = { entity_id: ENTITY, created_by: USER, company_name: 'ACME SA' };

  it('needs a name of some kind', async () => {
    await expect(createCustomer({ entity_id: ENTITY, created_by: USER })).rejects.toThrow(ValidationError);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // The count reads by `query`; the INSERT runs in a transaction, which also
  // reads the entity's functional currency when none is stated (MNE-001-1180).
  type TxCall = [string, unknown[]];
  const txCalls = (): TxCall[] => clienteTx.query.mock.calls as TxCall[];
  const inserted = (): unknown[] => txCalls().find(([text]) => /INSERT INTO customers/.test(text))![1];
  const readsEntity = (): boolean => txCalls().some(([text]) => /functional_currency FROM legal_entities/.test(text));
  /** The transaction answers the currency of an entity kept in MXN, then `insert` for the INSERT. */
  const tx = (insert: () => Promise<unknown>) =>
    clienteTx.query.mockImplementation((text: string) =>
      /functional_currency/.test(text) ? Promise.resolve({ rows: [{ functional_currency: 'MXN' }] }) : insert()
    );
  const created = () => tx(() => Promise.resolve({ rows: [{ id: 'new' }] }));

  it('keeps the historical default terms, Net 30', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '4' }] });
    created();
    await createCustomer(base);
    expect(inserted()[12]).toBe('Net 30');
  });

  it('with no currency takes the entity\'s functional currency, read in the transaction, never USD', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '4' }] });
    created();
    await createCustomer(base);
    expect(inserted()[14]).toBe('MXN');
    expect(txCalls().find(([text]) => /functional_currency/.test(text))![1]).toEqual([ENTITY]);
  });

  it('counts a blank currency as none', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '4' }] });
    created();
    await createCustomer({ ...base, currency_code: '   ' });
    expect(inserted()[14]).toBe('MXN');
  });

  it('keeps a stated currency without reading the entity', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '4' }] });
    created();
    await createCustomer({ ...base, currency_code: 'USD' });
    expect(inserted()[14]).toBe('USD');
    expect(readsEntity()).toBe(false);
  });

  it('draws the customer number from the count, as it always did', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '4' }] });
    created();
    await createCustomer(base);
    expect(String(inserted()[2])).toMatch(/^C-\d{4}-00005$/);
  });

  it('serialises the addresses as JSON, matching the JSONB columns', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    created();
    await createCustomer({ ...base, billing_address: { city: 'CDMX' } });
    expect(inserted()[10]).toBe('{"city":"CDMX"}');
  });

  it('turns the unique violation into a conflict, not a raw 500', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '4' }] });
    tx(() => Promise.reject(Object.assign(new Error('duplicate key'), { code: '23505' })));
    await expect(createCustomer(base)).rejects.toThrow(
      expect.objectContaining({ name: 'ConflictError', message: expect.stringContaining('retry') })
    );
  });

  it('lets any other database error through untouched', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
    tx(() => Promise.reject(Object.assign(new Error('connection lost'), { code: '08006' })));
    await expect(createCustomer(base)).rejects.toThrow('connection lost');
  });
});

describe('updateCustomer', () => {
  it('writes only whitelisted fields, in the historical order', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    await updateCustomer(CUSTOMER, SCOPE, { email: 'a@b.com', phone: '555' });
    expect(sql(0)).toMatch(/SET email = \$1, phone = \$2, updated_at = NOW\(\) WHERE id = \$3/);
  });

  it('refuses a patch with nothing in it', async () => {
    await expect(updateCustomer(CUSTOMER, SCOPE, {})).rejects.toThrow(ValidationError);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('ignores fields outside the whitelist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    await updateCustomer(CUSTOMER, SCOPE, { email: 'a@b.com', tax_id: 'HACK' } as never);
    expect(sql(0)).not.toMatch(/tax_id/);
    expect(CUSTOMER_UPDATABLE_FIELDS).not.toContain('tax_id' as never);
  });

  it('makes exactly one round trip when nobody asked for an audit row', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    await updateCustomer(CUSTOMER, SCOPE, { phone: '555' });
    expect(mockQuery.mock.calls).toHaveLength(1);
  });

  it('records the reason and the previous values when an audit context is given', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER, phone: null }] }); // read before
    clienteTx.query.mockResolvedValueOnce({ rows: [{ id: CUSTOMER, phone: '555', entity_id: 'e-1' }] }); // update
    clienteTx.query.mockResolvedValueOnce({ rows: [] }); // audit insert
    await updateCustomer(CUSTOMER, SCOPE, { phone: '555' }, {
      audit: { userId: USER, tenantId: TENANT, reason: 'confirmed by the customer' },
    });

    // Ambas sentencias en el MISMO cliente: si el rastro no entra, el
    // cambio no queda.
    const tx = clienteTx.query.mock.calls;
    expect(String(tx[0][0])).toMatch(/UPDATE customers/);
    const [sql, params] = tx[1] as [string, unknown[]];
    expect(String(sql).replace(/\s+/g, ' ')).toMatch(/INSERT INTO audit_log/);
    expect(params[3]).toBe('e-1'); // legal_entity_id
    expect(params[4]).toBe('update');
    expect(params[5]).toBe('customers');
    expect(params[6]).toBe(CUSTOMER);
    expect(params[7]).toBe('{"phone":null}');
    expect(params[8]).toBe('{"phone":"555"}');
    expect(params[9]).toBe('confirmed by the customer');
  });

  it('throws NotFound when the row does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(updateCustomer('gone', SCOPE, { phone: '5' })).rejects.toThrow(NotFoundError);
  });
});

describe('archiveCustomer — archiving is not collecting', () => {
  it('refuses while the customer still owes something', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        open_balance: '11600.0000', overdue_balance: '0', open_documents: 1, oldest_due_date: null, book_currency: 'MXN',
        balances_by_currency: [{ currency_code: 'MXN', open_documents: 1, open_balance: '11600.0000', overdue_balance: '0',
          book_open_balance: '11600.0000', book_overdue_balance: '0' }],
      }],
    });
    await expect(archiveCustomer(CUSTOMER, SCOPE)).rejects.toThrow(
      expect.objectContaining({ name: 'ValidationError', message: expect.stringContaining('totalling MXN 11600.0000.') })
    );
    // Nothing was written.
    expect(mockQuery.mock.calls).toHaveLength(1);
  });

  it('allows it when the caller can justify itself, and reports what is left', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ open_balance: '500.0000', overdue_balance: '0', open_documents: 2, oldest_due_date: null }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    const result = await archiveCustomer(CUSTOMER, SCOPE, { allowWithBalance: true });
    expect(result.balance.open_documents).toBe(2);
    expect(sql(1)).toMatch(/SET is_active = \$1/);
    expect(params(1)[0]).toBe(false);
  });

  it('never issues a DELETE — the history has to survive', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ open_balance: '0', overdue_balance: '0', open_documents: 0, oldest_due_date: null }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    await archiveCustomer(CUSTOMER, SCOPE);
    expect(sql(1)).not.toMatch(/DELETE/i);
  });
});

describe('restoreCustomer', () => {
  it('flips the same flag back', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    await restoreCustomer(CUSTOMER, SCOPE);
    expect(sql(0)).toMatch(/SET is_active = \$1/);
    expect(params(0)[0]).toBe(true);
  });
});

describe('customerLabel', () => {
  it('prefers the company, falls back to the person', () => {
    expect(customerLabel({ company_name: 'ACME SA' })).toBe('ACME SA');
    expect(customerLabel({ first_name: 'Ada', last_name: 'Lovelace' })).toBe('Ada Lovelace');
    expect(customerLabel({ first_name: 'Ada' })).toBe('Ada');
    expect(customerLabel({})).toBe('');
  });
});

describe('getCustomerById', () => {
  it('returns null instead of throwing, so callers choose the error', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await getCustomerById(CUSTOMER, SCOPE)).toBeNull();
  });

  it('reads the row alone unless the balance or the documents were asked for', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    await getCustomerById(CUSTOMER, SCOPE);
    expect(mockQuery.mock.calls).toHaveLength(1);
    // R2: la frontera viaja en el SQL — el mock de scope.ts la escribe igual.
    expect(sql(0)).toBe('SELECT * FROM customers WHERE id = $1 AND entity_id = $2');
  });

  it('attaches the balance, the open documents and the recent payments on request', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: CUSTOMER }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ open_balance: '10', overdue_balance: '0', open_documents: 1 }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ invoice_number: 'INV-1' }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ payment_number: 'PMT-1' }] });
    const card = await getCustomerById(CUSTOMER, SCOPE, { includeDocuments: true });
    expect(card?.open_balance).toBe('10');
    expect(card?.open_invoices).toHaveLength(1);
    expect(card?.recent_payments).toHaveLength(1);
    expect(sql(3)).toMatch(/FROM customer_payments/);
  });
});
