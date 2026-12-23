import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { registerAnexo24MigrationCommands } from '../../src/cli/anexo24-migration-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { palette } from '../../src/cli/palette.js';
import { ValidationError } from '../../src/utils/errors.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-018 · THE ANEXO 24 MIGRATION LEAVES, WITHOUT A DATABASE
//
// What the ledger does with the opening is proven against Postgres
// (tests/integration/o1-balanza-de-apertura.int.spec.ts). Here: the risk each
// leaf declares, and that the gesture is the one the owner decided —
// `--dry-run` writes nothing, `--yes` writes once, and `check` exits 4 when
// the balances differ.
// ============================================================

const m = vi.hoisted(() => ({
  importSatChart: vi.fn(),
  importOpeningBalance: vi.fn(),
  checkOpeningBalance: vi.fn(),
}));
/** What the CLI hands to the service to render its keyed findings. */
const edge = vi.hoisted(() => ({ translators: [] as unknown[] }));
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({
  resolveReviewer: vi.fn(async () => ({ userId: 'u-1' })),
}));
vi.mock('../../src/cli/kernel/entity-context.js', async (orig) => {
  const ctx = { tenantId: 't-1', entityId: 'e-1', entityName: 'Sintética SA' };
  return {
    ...(await orig<object>()),
    requireExplicitEntity: vi.fn(async () => ctx),
    resolveActiveEntity: vi.fn(async () => ({ ctx, source: 'flag' })),
  };
});
vi.mock('../../src/services/accounting/sat-chart-import.js', () => ({
  importSatChart: m.importSatChart,
  renderSatChartImportReport: () => 'chart report',
  localizeChartImportReport: (report: unknown, translate: unknown) => {
    edge.translators.push(translate);
    return report;
  },
}));
vi.mock('../../src/services/accounting/opening-balance.js', () => ({
  importOpeningBalance: m.importOpeningBalance,
  checkOpeningBalance: m.checkOpeningBalance,
  renderOpeningBalanceReport: () => 'opening report',
  localizeOpeningReport: (report: unknown, translate: unknown) => {
    edge.translators.push(translate);
    return report;
  },
}));


const FILE = path.join(mkdtempSync(path.join(tmpdir(), 'mne018-')), 'synthetic.xml');
writeFileSync(FILE, '<synthetic/>');

function build() {
  const exits: number[] = [];
  const program = new Command('mnemosine').exitOverride();
  registerAnexo24MigrationCommands(program, {
    palette: palette(process.stdout),
    shutdown: (code) => void exits.push(code),
    reportError: vi.fn(),
    confirm: vi.fn(async () => false),
  });
  const leaf = (family: string, name: string): Command => {
    const c = program.commands.find((x) => x.name() === family)?.commands.find((x) => x.name() === name);
    if (!c) throw new Error(`${family} ${name} was not registered`);
    return c;
  };
  const run = async (...argv: string[]) => {
    await program.parseAsync(argv, { from: 'user' });
    return exits.at(-1);
  };
  return { program, leaf, run };
}

const opening = (written: boolean) => ({
  puedeCargarse: true, escrito: written, ejercicio: 2026, fecha: '2026-01-01', totalDebe: '1', totalHaber: '1',
});

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  for (const f of Object.values(m)) f.mockReset();
  edge.translators.length = 0;
});

describe('the declarations', () => {
  it('pass the kernel audit, with the catalog Spanish aliases', () => {
    const { program, leaf } = build();
    expect(auditProgram(program)).toEqual([]);
    expect(leaf('chart', 'import').aliases()).toContain('importar');
    expect(leaf('opening-balance', 'import').aliases()).toContain('importar');
    expect(leaf('opening-balance', 'check').aliases()).toContain('verificar');
  });

  it('opening-balance import is irreversible and closed to the agent, with --dry-run and --yes', () => {
    const { leaf } = build();
    const c = leaf('opening-balance', 'import');
    expect(riskOf(c)).toMatchObject({ risk: 'irreversible', agentAllowed: false });
    const longs = c.options.map((o) => o.long);
    expect(longs).toEqual(expect.arrayContaining(['--dry-run', '--yes', '--subledger', '--chart', '--foreign-balances']));
  });

  it('chart import writes with the agent closed; check is a read', () => {
    const { leaf } = build();
    expect(riskOf(leaf('chart', 'import'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
    expect(riskOf(leaf('opening-balance', 'check'))).toMatchObject({ risk: 'lectura' });
  });
});

describe('the gesture: --dry-run, then --yes', () => {
  it('--dry-run only previews: the service never runs for real', async () => {
    m.importOpeningBalance.mockResolvedValue(opening(false));
    const code = await build().run('opening-balance', 'import', FILE, '--dry-run');
    expect(code).toBe(0);
    expect(m.importOpeningBalance).toHaveBeenCalledTimes(1);
    expect(m.importOpeningBalance.mock.calls[0][1]).toMatchObject({ dryRun: true, userId: 'u-1' });
  });

  it('without --yes and a "no", nothing is posted', async () => {
    m.importOpeningBalance.mockResolvedValue(opening(false));
    const code = await build().run('opening-balance', 'import', FILE);
    expect(code).not.toBe(0);
    expect(m.importOpeningBalance).toHaveBeenCalledTimes(1);
  });

  it('--yes posts once, after the preview', async () => {
    m.importOpeningBalance.mockResolvedValueOnce(opening(false)).mockResolvedValueOnce(opening(true));
    const code = await build().run('opening-balance', 'import', FILE, '--yes');
    expect(code).toBe(0);
    expect(m.importOpeningBalance).toHaveBeenCalledTimes(2);
    expect(m.importOpeningBalance.mock.calls[1][1]).not.toHaveProperty('dryRun');
  });

  // MNE-001-456 · #621: the preview and the apply classify with the same catalog text.
  it('--chart reaches the preview and the apply as the same chartXml, and without it nothing is passed', async () => {
    const chart = path.join(path.dirname(FILE), 'import-chart.xml');
    writeFileSync(chart, '<synthetic-chart/>');
    m.importOpeningBalance.mockResolvedValueOnce(opening(false)).mockResolvedValueOnce(opening(true));
    expect(await build().run('opening-balance', 'import', FILE, '--chart', chart, '--yes')).toBe(0);
    expect(m.importOpeningBalance.mock.calls.map((c) => (c[1] as { chartXml?: string }).chartXml)).toEqual([
      '<synthetic-chart/>',
      '<synthetic-chart/>',
    ]);
    // Both reports have their keyed findings rendered here, at the edge, with the CLI's t().
    const translators = edge.translators.splice(0) as ((key: string, params: object) => string)[];
    expect(translators).toHaveLength(2);
    expect(translators[1]('migration.subledger_not_array', {})).toContain('--subledger');
    m.importOpeningBalance.mockReset();
    m.importOpeningBalance.mockResolvedValue(opening(false));
    await build().run('opening-balance', 'import', FILE, '--dry-run');
    expect(m.importOpeningBalance.mock.calls[0][1]).not.toHaveProperty('chartXml');
  });

  // MNE-001-954 · #1078: the services archive the file as it is on disk, so
  // the CLI hands them its bytes, not a decoded string: a file that is not
  // UTF-8 would come back from a string with other bytes and another sha256.
  it('chart import and opening-balance import hand the services the file bytes, the same to the preview and the apply', async () => {
    const latin1 = path.join(path.dirname(FILE), 'latin1.xml');
    const bytes = Buffer.from([0x3c, 0x61, 0x20, 0x62, 0x3d, 0x22, 0xed, 0x22, 0x2f, 0x3e]); // <a b="í"/> in ISO-8859-1
    writeFileSync(latin1, bytes);
    m.importOpeningBalance.mockResolvedValueOnce(opening(false)).mockResolvedValueOnce(opening(true));
    expect(await build().run('opening-balance', 'import', latin1, '--yes')).toBe(0);
    const opened = m.importOpeningBalance.mock.calls.map((c) => (c[1] as { xml: unknown }).xml);
    expect(opened).toHaveLength(2);
    for (const xml of opened) expect(Buffer.isBuffer(xml) && xml.equals(bytes)).toBe(true);

    m.importSatChart
      .mockResolvedValueOnce({ puedeImportarse: true, completa: true, escrito: false, aCrear: [] })
      .mockResolvedValueOnce({ puedeImportarse: true, completa: true, escrito: true, aCrear: [] });
    expect(await build().run('chart', 'import', latin1, '--yes')).toBe(0);
    const charted = m.importSatChart.mock.calls.map((c) => (c[1] as { xml: unknown }).xml);
    expect(charted).toHaveLength(2);
    for (const xml of charted) expect(Buffer.isBuffer(xml) && xml.equals(bytes)).toBe(true);
  });

  // MNE-001-865 · #1078: the balances in another currency, per account.
  it('--foreign-balances reaches the preview and the apply as the same array; a file that is not one exits 2', async () => {
    const dollars = path.join(path.dirname(FILE), 'dollars.json');
    const origins = [{ account: '102-002', currency: 'USD', foreignAmount: '10000.00' }];
    writeFileSync(dollars, JSON.stringify(origins));
    m.importOpeningBalance.mockResolvedValueOnce(opening(false)).mockResolvedValueOnce(opening(true));
    expect(await build().run('opening-balance', 'import', FILE, '--foreign-balances', dollars, '--yes')).toBe(0);
    expect(m.importOpeningBalance.mock.calls.map((c) => (c[1] as { foreignBalances?: unknown }).foreignBalances)).toEqual([
      origins,
      origins,
    ]);
    m.importOpeningBalance.mockReset();
    m.importOpeningBalance.mockResolvedValue(opening(false));
    await build().run('opening-balance', 'import', FILE, '--dry-run');
    expect(m.importOpeningBalance.mock.calls[0][1]).not.toHaveProperty('foreignBalances');

    m.importOpeningBalance.mockReset();
    writeFileSync(dollars, JSON.stringify(origins[0]));
    expect(await build().run('opening-balance', 'import', FILE, '--foreign-balances', dollars, '--dry-run')).toBe(2);
    expect(m.importOpeningBalance).not.toHaveBeenCalled();
  });

  it('an unreadable --chart exits 2 and the load is never called', async () => {
    expect(await build().run('opening-balance', 'import', FILE, '--chart', `${FILE}.missing`, '--dry-run')).toBe(2);
    expect(m.importOpeningBalance).not.toHaveBeenCalled();
  });

  it('under apertura_modo_de_carga = borrador the question says draft, not post (MNE-001-099)', async () => {
    const confirm = vi.fn(async (_question: string) => false);
    const program = new Command('mnemosine').exitOverride();
    registerAnexo24MigrationCommands(program, {
      palette: palette(process.stdout),
      shutdown: () => undefined,
      reportError: vi.fn(),
      confirm,
    });
    m.importOpeningBalance.mockResolvedValue({ ...opening(false), loadMode: 'draft' });
    await program.parseAsync(['opening-balance', 'import', FILE], { from: 'user' });
    expect(confirm.mock.calls[0][0]).toMatch(/draft|borrador/i);
    expect(confirm.mock.calls[0][0]).toMatch(/entry post/);

    confirm.mockClear();
    m.importOpeningBalance.mockResolvedValue({ ...opening(false), loadMode: 'post' });
    await program.parseAsync(['opening-balance', 'import', FILE], { from: 'user' });
    expect(confirm.mock.calls[0][0]).not.toMatch(/draft|borrador/i);
  });

  it('chart import: --yes writes, an incomplete chart without --partial does not', async () => {
    const plan = { puedeImportarse: true, completa: true, aCrear: [], escrito: true };
    m.importSatChart.mockResolvedValue(plan);
    expect(await build().run('chart', 'import', FILE, '--yes')).toBe(0);
    expect(m.importSatChart).toHaveBeenCalledTimes(2);
    // #1373: the preview and the result both speak the language of the CLI.
    expect(edge.translators).toEqual([t, t]);

    m.importSatChart.mockReset();
    m.importSatChart.mockResolvedValue({ ...plan, completa: false, escrito: false });
    expect(await build().run('chart', 'import', FILE, '--yes')).toBe(4);
    expect(m.importSatChart).toHaveBeenCalledTimes(1);
  });
});

describe('opening-balance check', () => {
  const report = (equal: boolean) => ({
    entityId: 'e-1',
    asOf: '2026-01-01',
    comparison: {
      columna: 'SaldoFin',
      comparadas: 3,
      diferencias: [],
      faltantes: [],
      sobrantes: [],
      excluded: [],
      iguales: equal,
    },
  });

  it('exits 0 when equal to the peso, and 4 when not', async () => {
    m.checkOpeningBalance.mockResolvedValue(report(true));
    expect(await build().run('opening-balance', 'check', FILE)).toBe(0);
    m.checkOpeningBalance.mockResolvedValue(report(false));
    expect(await build().run('opening-balance', 'check', FILE)).toBe(4);
  });

  it('an unreadable file is a usage error, not a crash', async () => {
    expect(await build().run('opening-balance', 'check', `${FILE}.missing`)).toBe(2);
    expect(m.checkOpeningBalance).not.toHaveBeenCalled();
  });

  // MNE-001-419 · #621: the migration's catalog names the memorandum accounts.
  it('--chart reaches the service as chartXml, and without it nothing is passed', async () => {
    const chart = path.join(path.dirname(FILE), 'chart.xml');
    writeFileSync(chart, '<synthetic-chart/>');
    m.checkOpeningBalance.mockResolvedValue(report(true));
    expect(await build().run('opening-balance', 'check', FILE, '--chart', chart)).toBe(0);
    expect(m.checkOpeningBalance.mock.calls[0][1]).toEqual({
      entityId: 'e-1',
      xml: '<synthetic/>',
      chartXml: '<synthetic-chart/>',
    });
    await build().run('opening-balance', 'check', FILE);
    expect(m.checkOpeningBalance.mock.calls[1][1]).toStrictEqual({ entityId: 'e-1', xml: '<synthetic/>' });
  });

  it('an unreadable --chart exits 2 and the service is not called', async () => {
    expect(await build().run('opening-balance', 'check', FILE, '--chart', `${FILE}.missing`)).toBe(2);
    expect(m.checkOpeningBalance).not.toHaveBeenCalled();
  });

  it('a --chart the service refuses exits 4', async () => {
    m.checkOpeningBalance.mockRejectedValue(
      new ValidationError({ key: 'migration.chart_option.other_rfc', params: { fileRfc: 'A', entityRfc: 'B' } })
    );
    expect(await build().run('opening-balance', 'check', FILE, '--chart', FILE)).toBe(4);
  });
});
