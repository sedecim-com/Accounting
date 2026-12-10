import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

// MNE-001-1025 (#1066) · `entry line list` shows the foreign origin of each
// line: in the table when some line on the page has one, always in --json.
// By hand: USD 10,000.00 at 18.50 is the 185,000.00 the bank holds.

const CTX = { tenantId: 'T1', entityId: 'E1', entityName: 'Entidad Sintetica SA', country: 'MX', currency: 'MXN' };

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })), currentTenant: () => 'T1' }));
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn() }));
vi.mock('../../src/cli/kernel/entity-context.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: CTX })),
  requireExplicitEntity: vi.fn(async () => CTX),
}));
vi.mock('../../src/services/reporting/report-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  queryLedgerRows: vi.fn(),
  countLedgerRows: vi.fn(),
}));

import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { countLedgerRows, queryLedgerRows } from '../../src/services/reporting/report-service.js';

const pass = (s: string) => s;
const palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };
let out = '';
beforeEach(() => {
  out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLanguage();
});

function cli(): Command {
  resetDeclarations();
  const program = new Command('mnemosine').exitOverride();
  registerEntryCommand(program, { palette, home: '/tmp/mnemosine-tests-no-home', shutdown: () => undefined, reportError: (e: unknown) => { throw e; } } as never);
  return program;
}
const run = (argv: string[]) => cli().parseAsync(['node', 'mnemosine', ...argv, '-e', 'E1']);

const row = (n: number, over: Record<string, unknown>) => ({
  account_id: 'A1', account_code: '1102', account_name: 'Bank', journal_entry_id: `J${n}`, entry_number: `JE-2026-0000${n}`,
  entry_date: '2026-08-10', entry_type: 'standard', entry_description: 'USD loan', line_number: 1,
  debit_amount: null, credit_amount: null, line_description: 'Bank', cost_center_id: null, project_id: null,
  currency_code: null, foreign_debit: null, foreign_credit: null, exchange_rate: null, ...over,
});
const LOAN_IN = row(1, { debit_amount: '185000.0000', currency_code: 'USD', foreign_debit: '10000.0000', exchange_rate: '18.5000000000' });
const LOAN_OUT = row(2, { credit_amount: '185000.0000', currency_code: 'USD', foreign_credit: '10000.0000', exchange_rate: '18.5000000000' });
const FUNCTIONAL_ONLY = row(3, { debit_amount: '10.0000', entry_description: 'Rent' });
const page = (rows: unknown[]) => {
  vi.mocked(queryLedgerRows).mockResolvedValue(rows as never);
  vi.mocked(countLedgerRows).mockResolvedValue(rows.length);
};

describe('MNE-001-1025 · entry line list shows the origin', () => {
  it('the table gains currency, foreign_amount and exchange_rate when a line has an origin', async () => {
    page([LOAN_IN, LOAN_OUT, FUNCTIONAL_ONLY]);
    await run(['entry', 'line', 'list', '1102']);
    expect(vi.mocked(queryLedgerRows).mock.calls.at(-1)![1]).toMatchObject({ accountCode: '1102', withOrigin: true });
    expect(out).toMatch(/currency\s+foreign_amount\s+exchange_rate/);
    expect(out).toMatch(/JE-2026-00001 .*185,000\.00 .*USD\s+10,000\.00\s+18\.5000000000/);
    expect(out).toMatch(/JE-2026-00002 .*185,000\.00 .*USD\s+10,000\.00\s+18\.5000000000/);
  });

  it('a page in pesos keeps its seven columns', async () => {
    page([FUNCTIONAL_ONLY]);
    await run(['entry', 'line', 'list', '1102']);
    expect(out).toContain('JE-2026-00003');
    expect(out).not.toContain('currency');
  });

  it('--json gives every row the three fields, the dollars on the line\'s side, null without an origin', async () => {
    page([LOAN_IN, LOAN_OUT, FUNCTIONAL_ONLY]);
    await run(['entry', 'line', 'list', '1102', '--json']);
    const rows = (JSON.parse(out) as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows.map((r) => [r.currency, r.foreign_amount, r.exchange_rate])).toEqual([
      ['USD', '10000.0000', '18.5000000000'],
      ['USD', '10000.0000', '18.5000000000'],
      [null, null, null],
    ]);
  });
});
