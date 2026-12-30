import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { registerReceiptCommand } from '../../src/cli/receipt-command.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { registerCfdiCommand } from '../../src/cli/cfdi-command.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { registerBankCommand } from '../../src/cli/bank-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';

// ============================================================
// A LIST ASKED FOR ONE PERIOD ANSWERS WITH THAT PERIOD (MNE-001-1436).
//
// `receipt list`, `credit-note list`, `cfdi list` and `entry line list` took
// --period and answered with every month, saying nothing. One collection of
// 1,160.00 in July and one of 2,320.00 in August: July alone is 1,160.00.
// ============================================================

vi.mock('../../src/cli/kernel/entity-context.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: { tenantId: f.tenantId, entityId: f.entityId, entityName: 'Prueba', country: 'MX', currency: 'MXN' } })),
}));

let f: Fixture;
const uuidOf: Record<string, string> = {};
let bank: string;

const pass = (s: string) => s;
let out = '';
let err = '';
let failure: unknown;

async function cli(...argv: string[]): Promise<Array<Record<string, unknown>>> {
  resetDeclarations();
  out = '';
  err = '';
  failure = undefined;
  const program = new Command('mnemosine').exitOverride();
  const deps = {
    palette: { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass },
    home: '/tmp/mnemosine-tests-no-home',
    shutdown: async () => undefined,
    reportError: (e: unknown) => { failure = e; },
  } as never;
  for (const register of [registerReceiptCommand, registerCreditNoteCommand, registerCfdiCommand, registerEntryCommand, registerBankCommand]) {
    register(program, deps);
  }
  await program.parseAsync(['node', 'mnemosine', ...argv, '--json']);
  if (failure) throw failure as Error;
  const body = JSON.parse(out) as { rows: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  return Array.isArray(body) ? body : body.rows;
}

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { err += String(c); return true; });
});
afterEach(() => { vi.restoreAllMocks(); });

beforeAll(async () => {
  f = await crearInquilino('Listas por periodo');
  const customer = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, created_by) VALUES ($1, $2, 'CLI-1', 'Cliente Uno', $3)`,
    [customer, f.entityId, f.userId]
  );
  bank = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, 'Cheques', 'Banco', $3, 'MXN', 'checking')`,
    [bank, f.entityId, f.roles.banco]
  );
  const code = Object.entries(f.cuentas).find(([, id]) => id === f.roles.banco)![0];
  uuidOf.bankCode = code;

  // One of each on the last day of July, at ten in the morning, and one in August.
  for (const [name, date, amount] of [['JUL', '2026-07-31', '1160.00'], ['AUG', '2026-08-01', '2320.00']] as const) {
    await query(
      `INSERT INTO customer_payments (id, entity_id, payment_number, customer_id, payment_amount, payment_method, payment_date, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'spei', $6, 'completed', $7)`,
      [uuidv4(), f.entityId, `PMT-${name}`, customer, amount, date, f.userId]
    );
    await query(
      `INSERT INTO credit_notes (id, tenant_id, entity_id, credit_note_number, customer_id, type, credit_date, subtotal, tax_amount, total_amount, currency_code, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'descuento', $6, 1000, 160, 1160, 'MXN', 'draft', $7)`,
      [uuidv4(), f.tenantId, f.entityId, `CN-${name}`, customer, date, f.userId]
    );
    uuidOf[name] = uuidv4().toUpperCase();
    await query(
      `INSERT INTO xml_documents (id, entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc, subtotal, total, moneda, xml_content, xml_hash, import_source)
       VALUES ($1, $2, 'cfdi_ingreso', $3, '4.0', $4, 'CCC030303CC3', 'XAXX010101000', 1000, $5, 'MXN', '<x/>', $6, 'manual_upload')`,
      [uuidv4(), f.entityId, uuidOf[name], `${date} 10:00:00`, amount, uuidv4().replace(/-/g, '')]
    );
    // Through the service: a posted entry typed into the table leaves no balance
    // and no author, and `doctor` reads the ledger of every firm of the database.
    const entry = await createJournalEntry(
      f.entityId, new Date(date), JournalEntryType.STANDARD, 'Prueba',
      [
        { account_id: f.roles.banco, debit_amount: amount, credit_amount: null, description: 'Cobro' },
        { account_id: f.roles.ingreso, debit_amount: null, credit_amount: amount, description: 'Venta' },
      ],
      f.userId,
      { autoPost: true }
    );
    uuidOf[`JE-${name}`] = entry.entry_number;
  }
}, 240_000);

afterAll(async () => { await closeDatabase(); });

const LISTS: Array<{ name: string; argv: () => string[]; field: string; july: () => unknown[]; both: () => unknown[] }> = [
  { name: 'receipt list', argv: () => ['receipt', 'list'], field: 'payment_number', july: () => ['PMT-JUL'], both: () => ['PMT-AUG', 'PMT-JUL'] },
  { name: 'credit-note list', argv: () => ['credit-note', 'list'], field: 'credit_note_number', july: () => ['CN-JUL'], both: () => ['CN-AUG', 'CN-JUL'] },
  { name: 'cfdi list', argv: () => ['cfdi', 'list'], field: 'cfdi_uuid', july: () => [uuidOf.JUL], both: () => [uuidOf.AUG, uuidOf.JUL] },
  { name: 'entry line list', argv: () => ['entry', 'line', 'list', uuidOf.bankCode], field: 'entry_number', july: () => [uuidOf['JE-JUL']], both: () => [uuidOf['JE-JUL'], uuidOf['JE-AUG']] },
];

describe.each(LISTS)('MNE-001-1436 · $name', ({ argv, field, july, both }) => {
  const ask = async (...flags: string[]) => (await cli(...argv(), ...flags)).map((r) => r[field]);

  it('--period answers with that month alone, its last day included', async () => {
    expect(await ask()).toEqual(both());
    expect(await ask('--period', '2026-07')).toEqual(july());
    expect(await ask('--period', '2026-Q3')).toEqual(both());
  });

  it('--since and --until answer with the days they name, the last one whole', async () => {
    expect(await ask('--since', '2026-07-01', '--until', '2026-07-31')).toEqual(july());
  });

  it('a period that names nothing, or a period with dates, is refused', async () => {
    await expect(ask('--period', 'no-such-period')).rejects.toThrow(/no-such-period/);
    await expect(ask('--period', '2026-07', '--since', '2026-07-01')).rejects.toThrow('--period');
  });
});

// The last case of the four lists: it gives the entity a second July.
describe('MNE-001-1436 · a month name that two years share', () => {
  it('is refused, and each July and the range between them are still asked for', async () => {
    const year = uuidv4();
    await query(
      `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date) VALUES ($1, $2, 2025, '2025-01-01', '2025-12-31')`,
      [year, f.entityId]
    );
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date)
       VALUES (gen_random_uuid(), $1, $2, 7, 'July 2025', '2025-07-01', '2025-07-31')`,
      [year, f.entityId]
    );
    await query(`UPDATE fiscal_periods SET period_name = 'July 2026' WHERE id = $1`, [f.periodos[7]]);
    await query(
      `INSERT INTO customer_payments (id, entity_id, payment_number, customer_id, payment_amount, payment_method, payment_date, status, created_by)
       SELECT gen_random_uuid(), entity_id, n, customer_id, 100, 'spei', d, 'completed', created_by
         FROM customer_payments, (VALUES ('PMT-JUL25', '2025-07-15'::date), ('PMT-DEC25', '2025-12-15'::date)) v(n, d)
        WHERE entity_id = $1 AND payment_number = 'PMT-JUL'`,
      [f.entityId]
    );
    const receipts = async (period: string) => (await cli('receipt', 'list', '--period', period)).map((r) => r.payment_number);
    for (const { argv } of LISTS) {
      await expect(cli(...argv(), '--period', 'July')).rejects.toThrow(/July 2025, July 2026/);
    }
    expect(await receipts('July 2025')).toEqual(['PMT-JUL25']);
    expect(await receipts('July 2026')).toEqual(['PMT-JUL']);
    expect(await receipts('July 2025..July 2026')).toEqual(['PMT-JUL', 'PMT-DEC25', 'PMT-JUL25']);
  });
});

describe('MNE-001-1436 · bank reconciliation list --all', () => {
  /** The sessions this case reads, and no other: `count` of one day each from `from`, plus the ones given. */
  const onlySessions = async (from: string, count: number, ...spans: Array<[string, string]>): Promise<void> => {
    await query('DELETE FROM reconciliation_sessions WHERE entity_id = $1', [f.entityId]);
    await query(
      `INSERT INTO reconciliation_sessions (id, bank_account_id, entity_id, start_date, end_date, beginning_balance, ending_balance_per_bank)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, d::date, d::date, 0, 0 FROM generate_series($3::date, $3::date + $4::int - 1, '1 day') d
       UNION ALL
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, s, e, 0, 0 FROM unnest($5::date[], $6::date[]) AS v(s, e)`,
      [bank, f.entityId, from, count, spans.map(([s]) => s), spans.map(([, e]) => e)]
    );
  };
  const list = (...flags: string[]) => cli('bank', 'reconciliation', 'list', ...flags);

  it('shows every session: sixty of them, where it showed fifty and said nothing', async () => {
    await onlySessions('2026-01-01', 60);
    expect(await list('--all')).toHaveLength(60);
    expect(err).toBe('');
    expect(await list()).toHaveLength(50);
    expect(err).toContain('--all');
  });

  it('with 501 sessions, --all and --limit 501 give 500 and say how to narrow', async () => {
    await onlySessions('2026-01-01', 501);
    for (const flags of [['--all'], ['--limit', '501']]) {
      expect(await list(...flags)).toHaveLength(500);
      expect(err).toMatch(/500 .*Narrow with --since and --until, or ask for one account with --account\.\n$/);
      expect(err).not.toMatch(/Raise --limit/);
    }
    expect(await list('--all', '--since', '2026-01-02')).toHaveLength(500);
    expect(await list('--all', '--since', '2026-01-03')).toHaveLength(499);
    expect(err).toBe('');
  });

  it('with a period, or across entities, it names only the filters that narrow there', async () => {
    // 501 sessions touch July: two of them its first days alone, the others the whole month.
    await onlySessions('2026-07-01', 2, ...Array.from({ length: 499 }, (): [string, string] => ['2026-07-01', '2026-07-31']));
    const dates = 'Give --since and --until in place of --period';
    expect(await list('--period', '2026-07', '--all')).toHaveLength(500);
    expect(err).toContain(`${dates}, or ask for one account with --account.`);
    expect(await list('--all-entities', '--period', '2026-07', '--all')).toHaveLength(500);
    expect(err).toContain(`${dates}, or ask for one entity with --entity in place of --all-entities, where --account narrows too.`);
    expect(await list('--all-entities', '--all')).toHaveLength(500);
    expect(err).toContain('Narrow with --since and --until, or ask for one entity with --entity');

    // Each advice followed: the dates leave the two early sessions out, and one entity takes --account.
    expect(await list('--all-entities', '--since', '2026-07-10', '--until', '2026-07-31', '--all')).toHaveLength(499);
    expect(err).toBe('');
    expect(await list('--account', 'Cheques', '--since', '2026-07-10', '--until', '2026-07-31', '--all')).toHaveLength(499);
    await expect(list('--all-entities', '--account', 'Cheques')).rejects.toThrow();
  });
});
