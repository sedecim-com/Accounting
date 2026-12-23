import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query, withTenant } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { validateJournalEntry, type ValidateOptions } from '../../src/services/accounting/validation.js';
import type { JournalEntry, JournalEntryLine } from '../../src/types/index.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';

/**
 * MNE-001-1226 · What the check of an entry says against the real chart: a line in foreign currency
 * without its rate, its amount or the right product is refused, and each standard is cited in the
 * language of whoever reads.
 */

let f: Fixture;
let account: Record<'asset' | 'revenue' | 'equity', string>;

beforeAll(async () => {
  f = await crearInquilino('entry-check-standards');
  const rows = (await withTenant(f.tenantId, () => query<{ type: 'asset' | 'revenue' | 'equity'; id: string }>(
    `SELECT DISTINCT ON (account_type) account_type AS type, id FROM accounts
      WHERE entity_id = $1 AND account_type IN ('asset', 'revenue', 'equity')
        AND is_active AND NOT is_header AND allow_manual_entries
        AND normal_balance = CASE account_type WHEN 'asset' THEN 'debit' ELSE 'credit' END
      ORDER BY account_type, code`,
    [f.entityId]
  ))).rows;
  account = Object.fromEntries(rows.map((r) => [r.type, r.id])) as typeof account;
});
afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

const line = (n: number, id: string, amounts: Partial<JournalEntryLine>): JournalEntryLine =>
  ({
    id: uuidv4(), line_number: n, account_id: id, debit_amount: null, credit_amount: null,
    currency_code: null, exchange_rate: null, foreign_debit: null, foreign_credit: null, ...amounts,
  }) as unknown as JournalEntryLine;

const check = (lines: JournalEntryLine[], opts?: ValidateOptions, description = 'Venta') =>
  withTenant(f.tenantId, () => validateJournalEntry(
    {
      id: uuidv4(), entity_id: f.entityId, fiscal_period_id: f.periodos[8], entry_date: fechaEnPeriodo(8),
      entry_type: 'standard', status: 'draft', description,
    } as unknown as JournalEntry,
    lines, opts
  ));
const sale = (amounts: Partial<JournalEntryLine>) =>
  [line(1, account.asset, { debit_amount: '1850.00', currency_code: 'USD', ...amounts }), line(2, account.revenue, { credit_amount: '1850.00' })];

describe('the check of an entry, against the real chart', () => {
  it('takes a line in dollars whose rate and amount give its pesos', async () => {
    expect(await check(sale({ exchange_rate: '18.50', foreign_debit: '100.00' }))).toMatchObject({ isValid: true, errors: [] });
  });

  it('refuses it without the rate, citing NIF B-15 in the language of the reader', async () => {
    const lines = sale({ foreign_debit: '100.00' });
    const spanish = await check(lines);
    const english = await check(lines, { language: 'en' });
    expect([spanish.isValid, english.isValid]).toEqual([false, false]);
    expect(spanish.errors.join()).toMatch(/NIF B-15.*tipo de cambio/);
    expect(english.errors.join()).toMatch(/NIF B-15.*exchange rate/);
  });

  it('refuses it without the amount in dollars, and when the product is not the pesos', async () => {
    const keys = async (amounts: Partial<JournalEntryLine>) =>
      (await check(sale(amounts))).reasons.map((r) => (typeof r === 'string' ? r : r.key));
    expect(await keys({ exchange_rate: '18.50' })).toEqual(['accounting.entry.invalid.currency_without_amount']);
    expect(await keys({ exchange_rate: '18.50', foreign_debit: '101.00' })).toEqual(['accounting.entry.invalid.conversion_mismatch']);
  });

  it('warns of an advance taken to revenue and of capital moved by hand, in the language of the reader', async () => {
    const lines = [
      line(1, account.equity, { debit_amount: '500.00' }),
      line(2, account.revenue, { credit_amount: '500.00' }),
    ];
    const spanish = (await check(lines, undefined, 'Anticipo de cliente')).warnings.join('\n');
    const english = (await check(lines, { language: 'en' }, 'Anticipo de cliente')).warnings.join('\n');
    for (const said of [spanish, english]) {
      expect(said).toMatch(/Line 1: .*NIF A-5/);
      expect(said).toMatch(/Line 2: crediting revenue .*NIF D-1/);
      expect(said).toMatch(/Line 1: manual posting to equity .*NIF C-11/);
    }
    expect(english).not.toBe(spanish);
  });
});
