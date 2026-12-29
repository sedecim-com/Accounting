import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';

import { query, closeDatabase } from '../../src/database/connection.js';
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
let failure: unknown;

async function cli(...argv: string[]): Promise<Array<Record<string, unknown>>> {
  resetDeclarations();
  out = '';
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
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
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
  const other = Object.values(f.cuentas).find((id) => id !== f.roles.banco)!;

  // One of each on the last day of July, at ten in the morning, and one in August.
  for (const [name, date, month, amount] of [['JUL', '2026-07-31', 7, '1160.00'], ['AUG', '2026-08-01', 8, '2320.00']] as const) {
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
    const entry = uuidv4();
    await query(
      `INSERT INTO journal_entries (id, entity_id, fiscal_period_id, entry_number, entry_date, entry_type, description, status, total_debits, total_credits, created_by)
       VALUES ($1, $2, $3, $4, $5, 'standard', 'Prueba', 'draft', $6, $6, $7)`,
      [entry, f.entityId, f.periodos[month], `JE-${name}`, date, amount, f.userId]
    );
    await query(
      `INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, line_number, debit_amount, credit_amount)
       VALUES ($1, $2, $3, 1, $5, NULL), ($6, $2, $4, 2, NULL, $5)`,
      [uuidv4(), entry, f.roles.banco, other, amount, uuidv4()]
    );
    await query(`UPDATE journal_entries SET status = 'posted', posted_date = entry_date, posted_by = $2 WHERE id = $1`, [entry, f.userId]);
  }
}, 240_000);

afterAll(async () => { await closeDatabase(); });

const LISTS: Array<{ name: string; argv: () => string[]; field: string; july: () => unknown[]; both: () => unknown[] }> = [
  { name: 'receipt list', argv: () => ['receipt', 'list'], field: 'payment_number', july: () => ['PMT-JUL'], both: () => ['PMT-AUG', 'PMT-JUL'] },
  { name: 'credit-note list', argv: () => ['credit-note', 'list'], field: 'credit_note_number', july: () => ['CN-JUL'], both: () => ['CN-AUG', 'CN-JUL'] },
  { name: 'cfdi list', argv: () => ['cfdi', 'list'], field: 'cfdi_uuid', july: () => [uuidOf.JUL], both: () => [uuidOf.AUG, uuidOf.JUL] },
  { name: 'entry line list', argv: () => ['entry', 'line', 'list', uuidOf.bankCode], field: 'entry_number', july: () => ['JE-JUL'], both: () => ['JE-JUL', 'JE-AUG'] },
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

describe('MNE-001-1436 · bank reconciliation list --all', () => {
  it('shows every session: sixty of them, where it showed fifty and said nothing', async () => {
    await query(
      `INSERT INTO reconciliation_sessions (id, bank_account_id, entity_id, start_date, end_date, beginning_balance, ending_balance_per_bank)
       SELECT gen_random_uuid(), $1, $2, d::date, d::date, 0, 0 FROM generate_series('2026-01-01'::date, '2026-01-01'::date + 59, '1 day') d`,
      [bank, f.entityId]
    );
    expect(await cli('bank', 'reconciliation', 'list', '--all')).toHaveLength(60);
    expect(await cli('bank', 'reconciliation', 'list')).toHaveLength(50);
  });
});
