import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerFilingRecordCommand } from '../../src/cli/filing-record-command.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { textIn, type AppError } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-912 (#308, part 1) · A FILED PROVISIONAL ISR RETURN, AND THE PAPER
// THAT READS IT
//
// `filing record --form isr` keeps January's provisional ISR return in the
// record of filed returns (migration 337), and February's paper subtracts it
// as a payment already made (LISR art. 14 fr. III), traced to its acuse,
// with no flag. With --prior-provisional the person's figure wins and asks
// for its reason; `filing correct` amends the month the same way. Every
// return is invented and every figure worked by hand.
//
//   4100 sales   Jan 400,000.00, Feb 600,000.00 → 1,000,000.00 year to date
//   coefficient  0.0875 (the 2025 return)     → profit 87,500.00
//   rate         30 %                         → tax 26,250.00
//   January      OP-SYN-ISR0101, 12,000.00 determined and paid
//                → February pays 26,250.00 − 12,000.00 = 14,250.00
//   amended      OP-SYN-ISR0102, 13,000.00 determined, the 1,000.00 more paid
//                → February pays 26,250.00 − 13,000.00 = 13,250.00
// ============================================================

let f: Fixture;
let email: string;

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], fx: Fixture): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerFilingRecordCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

type Flags = Record<string, string | undefined>;
const leaf = (name: 'record' | 'correct') => (flags: Flags, extra: string[] = []): string[] => [
  'filing', name,
  ...Object.entries(flags).flatMap(([k, v]) => (v === undefined ? [] : [`--${k}=${v}`])),
  ...extra,
];
const record = leaf('record');
const correct = leaf('correct');
const rowOf = (r: CliResult): Record<string, unknown> =>
  (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];

/** January 2026: 12,000.00 determined, paid with its capture line the day it was filed. */
const JANUARY = {
  form: 'isr', period: '2026-01', 'filed-on': '2026-02-17', acuse: 'OP-SYN-ISR0101', 'capture-line': 'LC-SYN-ISR0101',
  payable: '12000.00', paid: '12000.00', 'paid-on': '2026-02-17',
};
/** Its amendment: 13,000.00 for the month, the 1,000.00 of difference paid with its own capture line. */
const JANUARY_AMENDED = {
  ...JANUARY, 'filed-on': '2026-03-05', acuse: 'OP-SYN-ISR0102', 'capture-line': 'LC-SYN-ISR0102', replaces: 'OP-SYN-ISR0101',
  payable: '13000.00', paid: '1000.00', 'paid-on': '2026-03-05',
};

/** February's ISR paper: the line of the payments already made, its source, its input and the result. */
async function february(fx: Fixture, override: { priorProvisionalPayments?: string; priorProvisionalReason?: string } = {}) {
  const wp = await generateFilingWorkpaper({
    tenantId: fx.tenantId, entityId: fx.entityId, year: 2026, month: 2, forms: ['isr'], ...override,
  });
  const section = wp.sections[0];
  const line = section.lines.find((l) => l.key === 'prior_provisional_payments')!;
  return { line, input: section.inputs.prior_provisional, result: section.resultCents, findings: section.findings };
}

const utc = (date: string): Date => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-912 · ISR provisional record', { taxRegime: '601' });
  await seedPolicies({ tenantId: f.tenantId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  for (const [date, amount] of [['2026-01-15', '400000.00'], ['2026-02-15', '600000.00']] as const) {
    await createJournalEntry(f.entityId, utc(date), JournalEntryType.STANDARD, 'MNE-001-912', [
      { account_id: f.roles['cxc'], debit_amount: amount, credit_amount: null, description: 'x' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: amount, description: 'x' },
    ], f.userId, { autoPost: true });
  }
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.0875', sourceFiscalYear: 2025, sourceFiledOn: '2026-01-20',
    sourceDocument: 'Declaración anual 2025, operación 000912',
  });
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('filing record --form isr, and the paper of the next month', () => {
  it('records January, and February subtracts its 12,000.00 traced to the acuse, with no flag', async () => {
    // Last year's December is another fiscal year: it is not a payment of 2026.
    const december = await cli(record({ ...JANUARY, period: '2025-12', 'filed-on': '2026-01-16', acuse: 'OP-SYN-ISR1225',
      'capture-line': 'LC-SYN-ISR1225', 'paid-on': '2026-01-16', payable: '9000.00', paid: '9000.00' }), f);
    expect(december.exitCode, december.err).toBe(0);

    const r = await cli(record(JANUARY, ['--json']), f);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowOf(r)).toMatchObject({
      form: 'isr', period: '2026-01', return_type: 'original', acuse: 'OP-SYN-ISR0101', payable: '12000.00',
      paid: '12000.00', paid_on: '2026-02-17', credits: '', dry_run: false,
    });
    const kept = await query<{ obligation: string }>(
      `SELECT obligation FROM filed_tax_returns WHERE entity_id = $1 AND acknowledgement_number = 'OP-SYN-ISR0101'`, [f.entityId]);
    expect(kept.rows).toEqual([{ obligation: 'isr_provisional' }]);

    const feb = await february(f);
    expect([feb.line.cents, feb.line.whole]).toEqual(['12000.00', '12000']);
    expect(feb.line.source).toEqual({
      kind: 'filed_returns', accounts: [], entries: [], ref: 'prior_provisional',
      returns: [{ acknowledgementNumber: 'OP-SYN-ISR0101', period: '2026-01', amount: '12000.00' }],
    });
    expect(feb.input).toMatchObject({ value: '12000.0000', origin: 'filed_returns', reason: null, proposed: '12000.00' });
    // 26,250.00 − 12,000.00
    expect(feb.result).toBe('14250.00');
    expect(feb.findings.map((h) => h.codigo)).not.toContain('ISR-WP-PRIOR-PROVISIONAL-UNPAID');
  }, 240_000);

  it('with --prior-provisional the capture wins and asks for its reason', async () => {
    const half = await generateFilingWorkpaper({
      tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 2, forms: ['isr'], priorProvisionalPayments: '11000',
    }).catch((e: unknown) => e as AppError);
    expect((half as AppError).messageKey?.key).toBe('filing.workpaper.prior_provisional_override_incomplete');

    const feb = await february(f, { priorProvisionalPayments: '11000', priorProvisionalReason: 'paid out of the record' });
    expect(feb.line.cents).toBe('11000.00');
    expect(feb.line.source).toEqual({ kind: 'captured', accounts: [], entries: [], ref: 'prior_provisional' });
    expect(feb.input).toMatchObject({ value: '11000.0000', origin: 'override', reason: 'paid out of the record', proposed: '12000.00' });
    expect(feb.result).toBe('15250.00');
    const said = feb.findings.find((h) => h.codigo === 'ISR-WP-PRIOR-PROVISIONAL-OVERRIDE');
    expect(said?.severidad).toBe('aviso');
    expect(textIn(said!.mensaje, 'en')).toContain('11000.00, with the reason «paid out of the record»');
    expect(textIn(said!.mensaje, 'en')).toContain('gave 12000.00 (OP-SYN-ISR0101)');
  }, 240_000);

  it('filing correct amends January: February takes the 13,000.00 of the amendment, and the month counts as paid', async () => {
    const r = await cli(correct(JANUARY_AMENDED, ['--json']), f);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowOf(r)).toMatchObject({ form: 'isr', return_type: 'amended', replaces: 'OP-SYN-ISR0101', payable: '13000.00' });

    const feb = await february(f);
    expect(feb.line.cents).toBe('13000.00');
    expect(feb.line.source.returns).toEqual([{ acknowledgementNumber: 'OP-SYN-ISR0102', period: '2026-01', amount: '13000.00' }]);
    expect(feb.result).toBe('13250.00');
    // 12,000.00 + 1,000.00 paid across the chain cover the 13,000.00 determined.
    expect(feb.findings.map((h) => h.codigo)).not.toContain('ISR-WP-PRIOR-PROVISIONAL-UNPAID');
  }, 240_000);

  it('a credit is refused on a provisional ISR return; one with nothing paid is subtracted and named', async () => {
    const b = await crearEntidadHermana(f, 'MNE-001-912 · unpaid');
    const credited = await cli(record({ ...JANUARY, credit: 'OP-SYN-ISR1225:1.00' }), b);
    expect(credited.exitCode, credited.err).toBe(4);
    expect(credited.err).toContain('credits no earlier balance in favour');

    const unpaid = await cli(record({ ...JANUARY, paid: undefined, 'paid-on': undefined }), b);
    expect(unpaid.exitCode, unpaid.err).toBe(0);
    const wp = await buildProvisionalIncomeTaxWorkpaper({ tenantId: b.tenantId, entityId: b.entityId, year: 2026, month: 2 });
    expect(wp.figures.priorProvisionalPayments).toBe('12000.0000');
    const named = wp.findings.find((h) => h.codigo === 'ISR-WP-PRIOR-PROVISIONAL-UNPAID');
    expect(named?.severidad).toBe('aviso');
    expect(textIn(named!.mensaje, 'en')).toContain('OP-SYN-ISR0101 of 2026-01 determined 12000.00, and its month records 0.00 paid');
  }, 240_000);
});
