import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

// MNE-001-864 (#1066) · `entry create --line` states the foreign origin of a
// line, `entry show` prints it, and the key block of the help names the three
// keys in the reader's language. The services are doubles.

const CTX = { tenantId: 'T1', entityId: 'E1', entityName: 'Entidad Sintetica SA', country: 'MX', currency: 'MXN' };

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })), currentTenant: () => 'T1' }));
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ userId: 'U1', email: 'contador@example.test' })) }));
vi.mock('../../src/cli/kernel/entity-context.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: CTX })),
  requireExplicitEntity: vi.fn(async () => CTX),
}));
vi.mock('../../src/services/policy/today.js', () => ({ todayFor: vi.fn(async () => '2026-08-10') }));
vi.mock('../../src/services/accounting/journal-entry-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getJournalEntryDetail: vi.fn(),
  createDraftEntry: vi.fn(),
}));

import { parseEntryLine, registerEntryCommand } from '../../src/cli/entry-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { createDraftEntry, getJournalEntryDetail } from '../../src/services/accounting/journal-entry-service.js';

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

const BANK = 'account=1112;debit=185000.00;currency=USD;foreign-amount=10000.00;exchange-rate=18.50';
const LOAN = 'account=2510;abono=185000.00;currency=USD;foreign_amount=10000.00;exchange_rate=18.50;description=USD loan';
const line = (n: number, code: string, over: Record<string, unknown>) => ({
  line_number: n, account_code: code, account_name: `Account ${code}`, debit_amount: null, credit_amount: null,
  description: '', currency_code: null, foreign_debit: null, foreign_credit: null, exchange_rate: null, ...over,
});
const detail = (lines: unknown[]) => ({
  id: 'J42', entry_number: 'JE-0042', entry_date: '2026-08-10', entry_type: 'standard', status: 'posted',
  description: 'USD loan', reference: null, total_debits: '185000.0000', total_credits: '185000.0000',
  posted_date: null, is_reversal: false, reverses_entry_number: null, reversed_by_entry_number: null, notes: null, lines,
});
const USD_LINES = [
  line(1, '1112', { debit_amount: '185000.0000', currency_code: 'USD', foreign_debit: '10000.0000', exchange_rate: '18.5000000000' }),
  line(2, '2510', { credit_amount: '185000.0000', currency_code: 'USD', foreign_credit: '10000.0000', exchange_rate: '18.5000000000' }),
];

describe('entry --line states the origin', () => {
  it('reads currency, foreign-amount and exchange-rate, with - or _ in the key', () => {
    expect(parseEntryLine(BANK)).toEqual({ account: '1112', debit: '185000.00', credit: undefined, description: undefined, currency: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' });
    expect(parseEntryLine(LOAN)).toMatchObject({ credit: '185000.00', currency: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50', description: 'USD loan' });
    expect(parseEntryLine('account=6100;debit=1.00')).toMatchObject({ currency: undefined, foreign_amount: undefined, exchange_rate: undefined });
  });

  it('entry create hands the origin of each line to the service', async () => {
    vi.mocked(createDraftEntry).mockResolvedValue({ entry_number: 'JE-0042', total_debits: '185000.00', total_credits: '185000.00' } as never);
    await run(['entry', 'create', '--line', BANK, '--line', LOAN]);
    expect(vi.mocked(createDraftEntry).mock.calls[0][0].lines).toEqual([
      expect.objectContaining({ account: '1112', currency: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' }),
      expect.objectContaining({ account: '2510', currency: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' }),
    ]);
  });

  it('the key block of the help names the three keys, in English and in Spanish', () => {
    const help = (): string => {
      let text = '';
      const create = cli().commands.find((c) => c.name() === 'entry')!.commands.find((c) => c.name() === 'create')!;
      create.configureOutput({ writeOut: (s) => { text += s; } });
      create.outputHelp();
      return text;
    };
    const en = help();
    expect(en).toContain('  currency         ISO 4217 code of the currency the operation was in (USD); only for a line in another currency\n');
    expect(en).toContain('  foreign-amount   amount in that currency; debit= or credit= stays the amount in the books\n');
    expect(en).toContain('  exchange-rate    rate of the date of the operation; foreign amount times rate must give the amount in the books to the minor unit\n');
    setLanguage('es');
    const es = help();
    expect(es).toContain('  currency         clave ISO 4217 de la moneda en que fue la operación (USD); sólo en un renglón en otra moneda\n');
    expect(es).toContain('  foreign-amount   importe en esa moneda; debit= o credit= sigue siendo el importe en libros\n');
    expect(es).toContain('  exchange-rate    tipo de cambio de la fecha de la operación; importe de origen por tipo debe dar el importe en libros a la unidad mínima\n');
  });
});

describe('entry show prints the origin', () => {
  it('the table gains the three columns when a line carries an origin, and only then', async () => {
    vi.mocked(getJournalEntryDetail).mockResolvedValue(detail(USD_LINES) as never);
    await run(['entry', 'show', 'JE-0042']);
    expect(out).toMatch(/currency\s+foreign_amount\s+exchange_rate/);
    expect(out).toMatch(/1112 .* 185,000\.00\s+USD\s+10,000\.00\s+18\.5000000000\n/);
    expect(out).toMatch(/2510 .* 185,000\.00\s+USD\s+10,000\.00\s+18\.5000000000\n/);

    out = '';
    vi.mocked(getJournalEntryDetail).mockResolvedValue(detail([line(1, '6100', { debit_amount: '10.0000' }), line(2, '1110', { credit_amount: '10.0000' })]) as never);
    await run(['entry', 'show', 'JE-0042']);
    expect(out).toContain('6100');
    expect(out).not.toContain('currency');
  });

  it('--json gives each line its currency, foreign amount and rate, empty when it has none', async () => {
    vi.mocked(getJournalEntryDetail).mockResolvedValue(detail([USD_LINES[1], line(2, '6100', { debit_amount: '10.0000' })]) as never);
    await run(['entry', 'show', 'JE-0042', '--json']);
    const shown = JSON.parse(out) as { rows: Array<{ lines: Array<Record<string, unknown>> }> };
    const lines = shown.rows[0].lines;
    expect(lines[0]).toMatchObject({ credit: '185000.0000', currency: 'USD', foreign_amount: '10000.0000', exchange_rate: '18.5000000000' });
    expect(lines[1]).toMatchObject({ currency: '', foreign_amount: '', exchange_rate: '' });
  });
});
