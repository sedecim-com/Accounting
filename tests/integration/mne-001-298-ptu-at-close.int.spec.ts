import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { registerPtuCommand } from '../../src/cli/ptu-command.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { proposePtuAtClose } from '../../src/services/accruals/ptu.js';
import type { AppError } from '../../src/utils/errors.js';
import { JournalEntryType } from '../../src/types/index.js';
import { LegalParameterUnavailableError, legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-298 (#111, option (b)) · THE PTU OF THE YEAR, FROM THE TERMINAL
//
// `ptu close` against a migrated Postgres, with the hand figures of the plan:
// base 1,106,000.00, PTU 110,600.00; after 96,000.00 provisioned in the year
// the true-up is 14,600.00, after 120,000.00 it reverses 9,400.00. The draft
// sits in period 13 against 6117 / 2205 with the three figures and their
// source in `calculation_metadata`; nothing is posted. The entity and the
// figures are invented. The `ptu.rate` rows are not: migration 353 loads the
// 10 % since 2009-02-04 (MNE-001-854, the Fifth Comisión Nacional resolution,
// kept by the Sixth, DOF 18-09-2020) and migration 420 the 10 % since
// 1997-01-01 (MNE-001-1050, the Fourth, DOF 26-12-1996). The last case deletes it to
// see the refusal, and `apartarCatalogos` gives the table back as it was.
// ============================================================

apartarCatalogos('legal_parameters');

let f: Fixture;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
const RATE_FROM = '2009-02-04';
const FOURTH_FROM = '1997-01-01';
const FOURTH_RESOLUTION = 'https://dof.gob.mx/nota_detalle.php?codigo=4907063&fecha=26/12/1996';
const SIXTH_RESOLUTION = 'https://dof.gob.mx/nota_detalle.php?codigo=5600763&fecha=18/09/2020';

interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], fx: Fixture): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerPtuCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fx.userId])).rows[0].email;
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

const FIGURES = {
  'accumulable-income': '5000000', 'authorized-deductions': '3800000',
  'non-deductible-exempt-pay': '94000', source: 'Annual computation 2026, working file v3',
};
const close = (change: Record<string, string> = {}, extra: string[] = []): string[] => [
  'ptu', 'close', '--year', '2026',
  ...Object.entries({ ...FIGURES, ...change }).map(([k, v]) => `--${k}=${v}`), '--json', ...extra,
];
interface Row { outcome: string; entry_number: string | null; base: string; ptu: string; provisioned: string; adjustment: string }
const rowOf = (r: CliResult): Row => (JSON.parse(r.out) as { rows: Row[] }).rows[0];

/** Period 13, which `ensureFiscalYear` creates and the fixture does not. */
async function withPeriod13(fx: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
     VALUES ($1, $2, $3, 13, 'Year-end adjustments 2026', '2026-12-31', '2026-12-31', 'adjustment', 'open')`,
    [id, fx.fiscalYearId, fx.entityId]
  );
  return id;
}

interface Stored { id: string; entry_number: string; status: string; fiscal_period_id: string; lines: Array<{ code: string; debit: string | null; credit: string | null; meta: Record<string, unknown> }> }
async function ptuEntries(fx: Fixture): Promise<Stored[]> {
  return (await query<Stored>(
    `SELECT je.id, je.entry_number, je.status, je.fiscal_period_id,
            json_agg(json_build_object('code', a.code, 'debit', jel.debit_amount::text, 'credit', jel.credit_amount::text,
                     'meta', jel.tags->'calculation_metadata') ORDER BY jel.line_number) AS lines
       FROM journal_entries je JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       JOIN accounts a ON a.id = jel.account_id
      WHERE je.entity_id = $1 AND je.source_type = 'ptu_provision'
      GROUP BY je.id ORDER BY je.created_at`,
    [fx.entityId]
  )).rows;
}

/** A provision already credited in June, posted: what a monthly run (MNE-001-849) would leave. */
async function provisioned(fx: Fixture, amount: string): Promise<void> {
  await createJournalEntry(fx.entityId, '2026-06-30', JournalEntryType.ADJUSTING, 'PTU provision to date', [
    { account_id: fx.cuentas['6117'], debit_amount: amount, credit_amount: null, description: 'PTU' },
    { account_id: fx.cuentas['2205'], debit_amount: null, credit_amount: amount, description: 'PTU' },
  ], fx.userId, { autoPost: true });
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-298 · ptu close');
  await seedPolicies({ tenantId: f.tenantId });
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('the ptu.rate row of a migrated base (MNE-001-854)', () => {
  it('holds 0.1000 from 1997-01-01 (MNE-001-1050) and from 2009-02-04, each with its resolution as its source', async () => {
    const rows = (await query<{ effective_from: string; value: string; unit: string; source_url: string; source_note: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, value, unit, source_url, source_note
         FROM legal_parameters WHERE jurisdiction = 'MX' AND key = 'ptu.rate' ORDER BY effective_from`)).rows;
    expect(rows.map((r) => [r.effective_from, r.value, r.unit, r.source_url])).toEqual(
      [[FOURTH_FROM, '0.1000', 'rate', FOURTH_RESOLUTION], [RATE_FROM, '0.1000', 'rate', SIXTH_RESOLUTION]]);
    expect(rows[1].source_note).toContain('codigo=5079190&fecha=03/02/2009');
  });

  it('each date reads its own row: the Fourth to 2009-02-03, the Fifth from 2009-02-04, none before 1997', async () => {
    const from = async (day: string) => (await legalParameterAt('MX', 'ptu.rate', day)).effectiveFrom;
    expect(await Promise.all(['1997-01-01', '2008-12-31', '2009-02-03', RATE_FROM, '2009-12-31', '2026-12-31'].map(from)))
      .toEqual([FOURTH_FROM, FOURTH_FROM, FOURTH_FROM, RATE_FROM, RATE_FROM, RATE_FROM]);
    const before = await legalParameterAt('MX', 'ptu.rate', '1996-12-31').catch((e: unknown) => e);
    expect(before).toBeInstanceOf(LegalParameterUnavailableError);
    expect((before as LegalParameterUnavailableError).gap).toBe('not_yet_in_force');
  });
});

describe('ptu close', () => {
  it('a new entity gets 6117 and the two roles', () => {
    expect(f.roles.provision_ptu).toBe(f.cuentas['2205']);
    expect(f.roles.ptu_gasto).toBe(f.cuentas['6117']);
  });

  it('refuses without period 13, and writes nothing', async () => {
    const noPeriod = await cli(close(), f);
    expect(noPeriod.exitCode).toBe(4);
    expect(noPeriod.err).toContain('year-end adjustment period (13)');
    expect(await ptuEntries(f)).toEqual([]);
    await withPeriod13(f);
  }, 120_000);

  it('the dry run shows 1,106,000.00 and 110,600.00 and writes nothing', async () => {
    const dry = await cli(close({}, ['--dry-run']), f);
    expect(dry.exitCode, dry.err).toBe(0);
    expect(rowOf(dry)).toMatchObject({ outcome: 'dry_run', base: '1106000.0000', ptu: '110600.00', adjustment: '110600.00', entry_number: null });
    expect(await ptuEntries(f)).toEqual([]);
  }, 60_000);

  it('leaves one draft in period 13, DR 6117 / CR 2205, with the figures and their source', async () => {
    const run = await cli(close(), f);
    expect(run.exitCode, run.err).toBe(0);
    expect(rowOf(run)).toMatchObject({ outcome: 'proposed', ptu: '110600.00', provisioned: '0.0000' });
    const [entry] = await ptuEntries(f);
    const p13 = (await query<{ id: string }>(
      'SELECT id FROM fiscal_periods WHERE entity_id = $1 AND period_number = 13', [f.entityId])).rows[0].id;
    expect(entry).toMatchObject({ status: 'draft', fiscal_period_id: p13, entry_number: rowOf(run).entry_number });
    expect(entry.lines.map(({ code, debit, credit }) => ({ code, debit, credit }))).toEqual([
      { code: '6117', debit: '110600.0000', credit: null },
      { code: '2205', debit: null, credit: '110600.0000' },
    ]);
    expect(entry.lines[0].meta).toMatchObject({
      year: 2026, base: '1106000.0000', ptu: '110600.00', provisioned: '0.0000', provision_cap: 'gross',
      figures: { accumulable_income: '5000000.0000', authorized_deductions: '3800000.0000',
        non_deductible_exempt_pay: '94000.0000', source: FIGURES.source },
      rate: { key: 'ptu.rate', value: '0.1000', effective_from: RATE_FROM, source_url: SIXTH_RESOLUTION },
    });
  }, 60_000);

  it('the same figures again find the draft; other figures are refused naming it', async () => {
    const [entry] = await ptuEntries(f);
    const again = await cli(close(), f);
    expect(again.exitCode, again.err).toBe(0);
    expect(rowOf(again)).toMatchObject({ outcome: 'exists', entry_number: entry.entry_number, ptu: '110600.00' });
    const told = await cli(close().filter((a) => a !== '--json'), f);
    expect(told.err).toContain(`already entry ${entry.entry_number} (draft)`);
    const other = await cli(close({ 'authorized-deductions': '3700000' }), f);
    expect(other.exitCode).toBe(4);
    expect(other.err).toContain(`mnemosine entry void ${entry.entry_number}`);
    expect(await ptuEntries(f)).toHaveLength(1);
  }, 60_000);

  it('after 96,000.00 provisioned the draft is the 14,600.00 true-up; after 120,000.00 it reverses 9,400.00', async () => {
    const short = await crearEntidadHermana(f, 'MNE-001-298 · provisioned short');
    await withPeriod13(short);
    await provisioned(short, '96000.0000');
    const up = await cli(close(), short);
    expect(up.exitCode, up.err).toBe(0);
    expect(rowOf(up)).toMatchObject({ provisioned: '96000.0000', adjustment: '14600.00' });
    expect((await ptuEntries(short))[0].lines.map((l) => [l.code, l.debit, l.credit])).toEqual(
      [['6117', '14600.0000', null], ['2205', null, '14600.0000']]);

    const over = await crearEntidadHermana(f, 'MNE-001-298 · provisioned over');
    await withPeriod13(over);
    await provisioned(over, '120000.0000');
    const down = await cli(close(), over);
    expect(rowOf(down)).toMatchObject({ provisioned: '120000.0000', adjustment: '-9400.00' });
    expect((await ptuEntries(over))[0].lines.map((l) => [l.code, l.debit, l.credit])).toEqual(
      [['2205', '9400.0000', null], ['6117', null, '9400.0000']]);
  }, 180_000);

  it('a regime other than 601 is refused', async () => {
    const resico = await crearEntidadHermana(f, 'MNE-001-298 · RESICO');
    await withPeriod13(resico);
    await query(`UPDATE legal_entities SET tax_regime = '626' WHERE id = $1`, [resico.entityId]);
    const r = await cli(close(), resico);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('tax regime 626');
    expect(await ptuEntries(resico)).toEqual([]);
  }, 120_000);

  /** A sibling entity whose fiscal year is `year`, with its period 13. */
  async function entityOfYear(year: number): Promise<Fixture> {
    const fx = await crearEntidadHermana(f, `MNE-001-1050 · ${year}`);
    const fiscalYearId = uuidv4();
    await query(
      `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
       VALUES ($1, $2, $3, $4, $5, true, 'open')`, [fiscalYearId, fx.entityId, year, `${year}-01-01`, `${year}-12-31`]);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name, start_date, end_date, period_type, status)
       VALUES ($1, $2, $3, 13, 'Year-end adjustments', $4, $4, 'adjustment', 'open')`, [uuidv4(), fiscalYearId, fx.entityId, `${year}-12-31`]);
    return fx;
  }
  const closeOf = (year: number): string[] => close().map((a) => (a === '2026' ? String(year) : a));
  const figures = {
    accumulableIncome: '5000000', authorizedDeductions: '3800000', nonDeductibleExemptPay: '94000', source: 'Annual computation',
  };

  it.each([
    [2008, FOURTH_FROM, FOURTH_RESOLUTION],
    [2009, RATE_FROM, SIXTH_RESOLUTION],
  ])('MNE-001-1050 · the year %i is calculated by the row of %s, and the warning says its base was another law\'s', async (year, from, source) => {
    const fx = await entityOfYear(year);
    const r = await cli(closeOf(year), fx);
    expect(r.exitCode, r.err).toBe(0);
    expect(rowOf(r)).toMatchObject({ outcome: 'proposed', base: '1106000.0000', ptu: '110600.00' });
    const [entry] = await ptuEntries(fx);
    expect(entry.status).toBe('draft');
    expect(entry.lines[0].meta).toMatchObject({ rate: { value: '0.1000', effective_from: from, source_url: source } });
    expect(r.out).toContain('PTU-BASE-LAW-BEFORE-2014');
    const told = await cli(closeOf(year).filter((x) => x !== '--json'), fx);
    expect(told.err).toContain('LISR 2002 art. 16');
  }, 180_000);

  it('MNE-001-1050 · 1997, the first year of the Fourth resolution, is calculated; 2014 on has no warning of the earlier law', async () => {
    const at = async (year: number) => {
      const fx = await entityOfYear(year);
      return proposePtuAtClose({ kind: 'entity', tenantId: fx.tenantId, entityId: fx.entityId }, { year, figures, userId: fx.userId, dryRun: true });
    };
    expect((await at(1997)).calculation).toMatchObject({ ptu: '110600.00', rate: { effective_from: FOURTH_FROM } });
    expect((await at(2013)).findings.map((x) => x.code)).toContain('PTU-BASE-LAW-BEFORE-2014');
    expect((await at(2014)).findings.map((x) => x.code)).not.toContain('PTU-BASE-LAW-BEFORE-2014');
  }, 180_000);

  it('MNE-001-1050 · 1996 is refused by key, naming the date from which there is a row, and writes nothing', async () => {
    const fx = await entityOfYear(1996);
    const e = await proposePtuAtClose({ kind: 'entity', tenantId: fx.tenantId, entityId: fx.entityId }, { year: 1996, figures, userId: fx.userId })
      .then(() => null, (x: unknown) => x as AppError);
    expect(e?.code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    for (const lang of ['en', 'es'] as const) {
      expect(e?.localized(lang)).toContain('1996-12-31');
      expect(e?.localized(lang)).toContain('1997-01-01');
    }
    expect(await ptuEntries(fx)).toEqual([]);
  }, 180_000);

  // Last, because it deletes the migrated rows; `apartarCatalogos` restores it.
  it('mutant · without the ptu.rate row the close refuses by key, naming the loader, and writes nothing', async () => {
    const bare = await crearEntidadHermana(f, 'MNE-001-854 · no rate row');
    await withPeriod13(bare);
    await query(`DELETE FROM legal_parameters WHERE jurisdiction = 'MX' AND key = 'ptu.rate'`);
    const r = await cli(close(), bare);
    expect(r.exitCode).toBe(4);
    expect(r.err).toContain('The legal parameter ptu.rate of MX has no figure in force on 2026-12-31');
    expect(r.err).toContain('no row of it was ever loaded');
    expect(r.err).toContain('Load the law with `npm run migrate`');
    expect(await ptuEntries(bare)).toEqual([]);
  }, 120_000);
});
