import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';

vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ({
    entityId: 'ent-1', entityName: 'Entidad de Prueba SA', tenantId: 'ten-1',
    currency: 'MXN', country: 'MX', accountingStandard: 'NIF', taxId: 'EPR010101AB1',
  })),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));
vi.mock('../../src/ai/draft-service.js', () => ({
  resolveReviewer: vi.fn(async () => ({ userId: 'usr-1' })),
}));
vi.mock('../../src/services/accounting/journal-entry-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/accounting/journal-entry-service.js')>()),
  resolveJournalEntry: vi.fn(async () => ({ id: 'je-1', entry_number: 'JE-2025-00012' })),
}));
vi.mock('../../src/services/payments/entry-trace-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/payments/entry-trace-service.js')>()),
  recordEntryTrace: vi.fn(),
}));
vi.mock('../../src/services/banking/bank-statement-service.js', () => ({
  resolverCuentaBancaria: vi.fn(async (_entity: string, ref: string) =>
    ref === 'Ahorro' ? { id: 'ba-2', account_name: 'Ahorro' } : { id: 'ba-1', account_name: 'BBVA Operativa MXN' }),
}));

import { recordEntryTrace, type EntryTraceResult } from '../../src/services/payments/entry-trace-service.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { resetDeclarations, riskOf } from '../../src/cli/kernel/risk.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { auditProgram, DEUDA_DE_LLAVES, esDeudaDeLlave } from '../../src/cli/kernel/audit.js';
import { helpKeyOf } from '../../src/cli/kernel/help.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-595 (#612) · `entry trace record`: the leaf that gives a typed
// bank entry the trace of its transfer or cheque. The service is mocked;
// this pins the declaration, the refusals the terminal makes before reading
// anything, and what it repeats of the service's answer.
// ============================================================

const palette = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};
const deps = { palette, shutdown: () => undefined, reportError: () => undefined };
const service = vi.mocked(recordEntryTrace);

const FIELDS = [
  { column: 'bank_account_id', flag: '--bank', shown: 'BBVA Operativa MXN' },
  { column: 'cuenta_destino', flag: '--to-account', shown: '…2228' },
  { column: 'banco_destino_sat', flag: '--to-bank', shown: '014' },
  { column: 'beneficiario', flag: '--beneficiary', shown: 'Equipos Sinteticos SA de CV' },
  { column: 'beneficiario_rfc', flag: '--beneficiary-rfc', shown: 'ESI010101AB1' },
];
const SHOWN = '--bank BBVA Operativa MXN, --to-account …2228, --to-bank 014, --beneficiary Equipos Sinteticos SA de CV, --beneficiary-rfc ESI010101AB1';

const result = (over: Partial<EntryTraceResult> = {}): EntryTraceResult => ({
  entryId: 'je-1', entryNumber: 'JE-2025-00012', outcome: 'recorded', method: 'transfer', fields: FIELDS,
  period: '2025-12', periodStatus: 'open', archivedVoucherFiles: 0, ...over,
});

function program(): Command {
  resetDeclarations();
  const p = new Command('mnemosine').exitOverride();
  registerEntryCommand(p, deps);
  return p;
}

const leaf = (p: Command): Command =>
  p.commands.find((c) => c.name() === 'entry')!
    .commands.find((c) => c.name() === 'trace')!
    .commands.find((c) => c.name() === 'record')!;

const TRANSFER = [
  '--bank', 'BBVA Operativa MXN', '--method', 'transfer', '--to-account', '014180000000002228', '--to-bank', '014',
  '--beneficiary', 'Equipos Sinteticos SA de CV', '--beneficiary-rfc', 'ESI010101AB1',
];

async function trace(args: string[]): Promise<{ out: string; err: string; errs: Error[] }> {
  const errs: Error[] = [];
  const p = new Command('mnemosine').exitOverride();
  resetDeclarations();
  registerEntryCommand(p, {
    ...deps, home: '/tmp/mnemosine-tests-no-home', reportError: (e: unknown) => { errs.push(e as Error); },
  } as never);
  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out += String(chunk); return true; });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err += String(chunk); return true; });
  try {
    await p.parseAsync(['node', 'mnemosine', 'entry', 'trace', 'record', 'JE-2025-00012', '--entity', 'ent-1', ...args]);
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { out, err, errs };
}

beforeEach(() => {
  service.mockReset();
});

describe('entry trace record is declared (MNE-001-595)', () => {
  it('takes the trace flags and --reason, with keyed help in English and in Spanish', () => {
    const cmd = leaf(program());
    for (const [flag, key] of [
      ['--bank', 'bank'], ['--method', 'method'], ['--to-account', 'to_account'], ['--to-bank', 'to_bank'],
      ['--to-foreign-bank', 'to_foreign_bank'], ['--check-number', 'check_number'], ['--beneficiary', 'beneficiary'],
      ['--beneficiary-rfc', 'beneficiary_rfc'], ['--json', 'json'], ['--to-own-account', 'to_own_account'],
      ['--payer-bank', 'payer_bank'], ['--payer-foreign-bank', 'payer_foreign_bank'], ['--payer-account', 'payer_account'],
      ['--sat-method', 'sat_method'], ['--currency', 'currency'], ['--exchange-rate', 'exchange_rate'],
      ['--foreign-amount', 'foreign_amount'],
    ] as const) {
      const option = cmd.options.find((o) => o.long === flag);
      expect(option, flag).toBeDefined();
      expect(helpKeyOf(option!)).toBe(`help.entry.trace.record.option.${key}`);
    }
    expect(helpKeyOf(cmd.options.find((o) => o.long === '--reason')!)).toBe('cli.flag.reason');
    expect(helpKeyOf(cmd)).toBe('help.entry.trace.record.description');
    expect(t('help.entry.trace.record.description', {}, 'es')).not.toBe(t('help.entry.trace.record.description', {}, 'en'));
    // The other party and their RFC are required too, by the service: between own accounts they default to the entity (MNE-001-1285).
    expect(cmd.options.filter((o) => o.mandatory).map((o) => o.long).sort())
      .toEqual(['--bank', '--method']);
  });

  it('its Spanish path is `asiento rastro registrar`, and `poliza` names it too', () => {
    const p = program();
    const entry = p.commands.find((c) => c.name() === 'entry')!;
    const tr = entry.commands.find((c) => c.name() === 'trace')!;
    expect(entry.aliases()).toEqual(['poliza', 'asiento']);
    expect([tr.alias(), leaf(p).alias()]).toEqual(['rastro', 'registrar']);
  });

  it('is irreversible and closed to the agent, and passes the kernel audit', () => {
    const p = program();
    expect(riskOf(leaf(p))).toMatchObject({ risk: 'irreversible', agentAllowed: false });
    const v = auditProgram(p);
    expect(v.filter((x) => !esDeudaDeLlave(x))).toEqual([]);
    for (const x of v.filter(esDeudaDeLlave)) expect(DEUDA_DE_LLAVES).toContain(x.command);
  });
});

describe('entry trace record refuses before reading, and repeats what the service answered', () => {
  it('with a method off the list it is a usage error (exit 2), and nothing is called', async () => {
    const { errs } = await trace([...TRANSFER.map((a) => (a === 'transfer' ? 'cash' : a)), '--reason', 'CEP', '--yes']);
    expect(errs).toHaveLength(1);
    expect(exitCodeFor(errs[0])).toBe(2);
    expect(errs[0].message).toBe(t('entry.trace.method', {}, 'en'));
    expect(service).not.toHaveBeenCalled();
  });

  it('with no --reason outside a dry run it is a usage error (exit 2), and nothing is called', async () => {
    const { errs } = await trace([...TRANSFER, '--yes']);
    expect(errs).toHaveLength(1);
    expect(exitCodeFor(errs[0])).toBe(2);
    expect(errs[0].message).toBe(t('entry.trace.reason_required', {}, 'en'));
    expect(service).not.toHaveBeenCalled();
  });

  it('the dry run asks the service with dryRun, says what it would record and the period state, and stops', async () => {
    service.mockResolvedValueOnce(result({ periodStatus: 'hard_close', archivedVoucherFiles: 1 }));
    const { out, err, errs } = await trace([...TRANSFER, '--dry-run']);
    expect(errs).toEqual([]);
    expect(service.mock.calls.map((c) => [c[0], c[1], c[2], c[5]])).toEqual([[
      'ent-1', 'je-1',
      {
        bankAccountId: 'ba-1', method: 'transfer', checkNumber: undefined, toAccount: '014180000000002228', toBank: '014',
        toForeignBank: undefined, beneficiary: 'Equipos Sinteticos SA de CV', beneficiaryRfc: 'ESI010101AB1',
      },
      { dryRun: true },
    ]]);
    expect(out).toContain(t('entry.trace.would_record', { number: 'JE-2025-00012', fields: SHOWN }, 'en'));
    expect(err).toContain(t('payment.trace.period_not_open', { period: '2025-12', status: 'hard_close' }, 'en'));
    expect(err).toContain(t('payment.trace.archived_files', { count: 1, period: '2025-12' }, 'en'));
    expect(err).toContain(t('entry.trace.dry_run', {}, 'en'));
    expect(out).not.toContain('014180000000002228');
  });

  it('passes the payer, our other account by its id, the SAT code and the currency as they were given (MNE-001-1285)', async () => {
    service.mockResolvedValue(result());
    const { errs } = await trace([
      '--bank', 'BBVA Operativa MXN', '--method', 'other', '--to-own-account', 'Ahorro', '--payer-bank', '072', '--payer-account', '3331',
      '--payer-foreign-bank', 'Synthetic Bank NA', '--sat-method', '99', '--currency', 'USD', '--exchange-rate', '18.5',
      '--foreign-amount', '500', '--dry-run',
    ]);
    expect(errs).toEqual([]);
    expect(service.mock.calls[0][2]).toEqual({
      bankAccountId: 'ba-1', method: 'other', toOwnAccountId: 'ba-2', payerBank: '072', payerAccount: '3331',
      payerForeignBank: 'Synthetic Bank NA', satMethod: '99', currency: 'USD', exchangeRate: '18.5', foreignAmount: '500',
    });
  });

  it('confirmed, it writes once after the preview and --json carries what was recorded', async () => {
    service.mockResolvedValueOnce(result()).mockResolvedValueOnce(result());
    const { out, err, errs } = await trace([...TRANSFER, '--reason', 'CEP of the SPEI of 2025-12-01', '--yes', '--json']);
    expect(errs).toEqual([]);
    expect(service.mock.calls.map((c) => [c[3], c[5]])).toEqual([
      ['CEP of the SPEI of 2025-12-01', { dryRun: true }],
      ['CEP of the SPEI of 2025-12-01', undefined],
    ]);
    const { rows } = JSON.parse(out) as { rows: Record<string, unknown>[] };
    expect(rows[0]).toEqual({
      entry_number: 'JE-2025-00012', outcome: 'recorded', method: 'transfer',
      recorded: {
        bank_account_id: 'BBVA Operativa MXN', cuenta_destino: '…2228', banco_destino_sat: '014',
        beneficiario: 'Equipos Sinteticos SA de CV', beneficiario_rfc: 'ESI010101AB1',
      },
      period: '2025-12', period_status: 'open', archived_voucher_files: 0, dry_run: false,
    });
    expect(err).not.toContain('2025-12');
  });

  it('a trace already recorded with the same values is reported unchanged, and nothing is written', async () => {
    service.mockResolvedValueOnce(result({ outcome: 'unchanged' }));
    const { out, errs } = await trace([...TRANSFER, '--reason', 'CEP', '--yes']);
    expect(errs).toEqual([]);
    expect(service).toHaveBeenCalledTimes(1);
    expect(out).toContain(t('entry.trace.unchanged', { number: 'JE-2025-00012' }, 'en'));
  });

  it('written, it says so in a line with the fields', async () => {
    service.mockResolvedValueOnce(result()).mockResolvedValueOnce(result());
    const { out, errs } = await trace([...TRANSFER, '--reason', 'CEP', '--yes']);
    expect(errs).toEqual([]);
    expect(out).toContain(t('entry.trace.recorded', { number: 'JE-2025-00012', fields: SHOWN }, 'en'));
  });
});
