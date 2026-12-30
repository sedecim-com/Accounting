import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { closeDatabase, enterTenant, query, withTenant } from '../../src/database/connection.js';
import { registerClosingCommand } from '../../src/cli/closing-command.js';
import { registerPtuCommand } from '../../src/cli/ptu-command.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { getPeriodCloseStatus, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { JournalEntryType } from '../../src/types/index.js';
import { closeOverEarlierOpenPeriods, crearInquilino, type Fixture, type OpcionesInquilino } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-995 (#1354) · THE BOXES OF MEXICAN LAW, ONLY FOR MEXICAN BOOKS
//
// The close checklist listed the SAT grouping code, the REP, the ISR
// withholding, the withholding accounts and the SAT census to every entity,
// and `ptu close` sent an entity of the United States to map Mexican roles.
// The question is `keepsMexicanBooks`: a Delaware company on NIF books keeps
// the boxes, a Canadian one does not. Every party is synthetic.
// ============================================================

const MEXICAN = [
  'fees-without-withholding', 'rep-parked', 'rep-missing', 'sat-agrupador-missing', 'withholding-accounts-layout',
];
/**
 * The checklist of March of a Mexican entity with one entry, recorded on the
 * code before this change: code, passed, severity, detail. Without a loaded
 * census it has no `sat-census-missing` (sat-census-reconcile.int.spec.ts).
 */
const MARCH: ReadonlyArray<readonly [code: string, passed: boolean, severity: string, detail: string | null]> = [
  ['previous-period-closed', false, 'warning', "Periodo 1/2026 is still 'open': closing out of order leaves gaps"],
  ['entries-posted', true, 'blocking', null],
  ['bank-reconciled', false, 'warning', '0 bank accounts registered: it could not be checked'],
  ['bank-variance-frozen', true, 'warning', null],
  ['bank-items-overdue', true, 'warning', null],
  ['bank-lines-unexplained', true, 'warning', null],
  ['invoices-reviewed', true, 'warning', null],
  ['fees-without-withholding', true, 'warning', null],
  ['depreciation-posted', false, 'warning', '0 fixed assets registered: it could not be checked'],
  ['prepaid-amortized', true, 'warning', null],
  ['deferred-revenue-recognized', true, 'warning', null],
  ['benefits-accrued', true, 'blocking', null],
  ['fx-revalued', true, 'blocking', null],
  ['trial-balance', true, 'blocking', null],
  ['ledger-integrity', true, 'blocking', null],
  ['rep-parked', true, 'warning', null],
  ['rep-missing', true, 'warning', null],
  ['sat-agrupador-missing', false, 'warning', '2 of 2 accounts with movement and no SAT grouping code: 3100 Capital Social; 6100 Gastos de Administración'],
  ['ar-subledger-delta', true, 'blocking', null],
  ['ap-subledger-delta', true, 'blocking', null],
  ['asset-register-delta', true, 'warning', null],
  ['withholding-accounts-layout', true, 'warning', null],
];

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], f: Fixture): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    };
    registerClosingCommand(p, deps);
    registerPtuCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}
const rowsOf = (r: CliResult) => (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;

/** An entity with one entry of March posted, so an account has moved. */
async function entityOf(name: string, options: OpcionesInquilino): Promise<Fixture> {
  const f = await crearInquilino(name, options);
  await closeOverEarlierOpenPeriods(f);
  enterTenant(f.tenantId);
  await createJournalEntry(
    f.entityId, '2026-03-10', JournalEntryType.ADJUSTING, 'Synthetic entry',
    [
      { account_id: f.cuentas['6100'], debit_amount: '100.00', credit_amount: null, description: 'expense' },
      { account_id: f.cuentas['3100'], debit_amount: null, credit_amount: '100.00', description: 'equity' },
    ],
    f.userId, { sourceType: 'provision', autoPost: true }
  );
  return f;
}
const checklistOf = async (f: Fixture) =>
  withTenant(f.tenantId, async () => (await getPeriodCloseStatus(f.periodos[3], f.entityId, undefined, 'en')).checklist);

let mexico: Fixture;
let delaware: Fixture;
let us: Fixture;
let canada: Fixture;

beforeAll(async () => {
  mexico = await entityOf('MNE-001-995 Mexico', {});
  delaware = await entityOf('MNE-001-995 Delaware on NIF', { pais: 'US', norma: 'mx_nif' });
  us = await entityOf('MNE-001-995 United States', { pais: 'US' });
  canada = await entityOf('MNE-001-995 Canada', { pais: 'CA', norma: 'ifrs', moneda: 'CAD' });
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

const seen = (list: Awaited<ReturnType<typeof checklistOf>>) =>
  list.map((c) => [c.codigo, c.is_complete, c.severity, c.details ?? null]);
const ptuEntries = async (f: Fixture): Promise<number> =>
  (await query(`SELECT 1 FROM journal_entries WHERE entity_id = $1 AND source_type LIKE 'ptu%'`, [f.entityId])).rows.length;
const CLOSE_OF_2026 = [
  'ptu', 'close', '--year', '2026', '--accumulable-income=5000000', '--authorized-deductions=3800000',
  '--non-deductible-exempt-pay=94000', '--source=Annual computation 2026', '--json',
];
const ACCRUE_MARCH = ['ptu', 'accrue', '--period', '2026-03', '--estimated-ptu', '96000', '--json'];

describe('the close checklist', () => {
  it('Mexican books keep the twenty-two boxes, as they were before', async () => {
    expect(seen(await checklistOf(mexico))).toEqual(MARCH);
  });

  it('a Delaware company on NIF books keeps them all too', async () => {
    expect(seen(await checklistOf(delaware))).toEqual(MARCH);
  });

  it.each([['United States', () => us], ['Canada', () => canada]] as const)(
    'the books of an entity of %s have none of the boxes of Mexican law, and the others in their order',
    async (_country, entity) => {
      expect((await checklistOf(entity())).map((c) => c.codigo))
        .toEqual(MARCH.map(([code]) => code).filter((code) => !MEXICAN.includes(code)));
    }
  );

  it('the soft close of a United States entity warns of no Mexican duty', async () => {
    const said = await withTenant(us.tenantId, async () => (await getPeriodCloseStatus(us.periodos[3], us.entityId, undefined, 'en')).warnings);
    expect(said.join('\n')).not.toMatch(/SAT|REP|LISR|withh/);
    await withTenant(us.tenantId, async () => softClosePeriod(us.periodos[3], us.entityId, us.userId));
    const { rows } = await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [us.periodos[3]]);
    expect(rows[0].status).toBe('soft_close');
  });
});

describe('asking for one of those boxes by its name', () => {
  it.each(MEXICAN)('explain %s has no row for a United States entity', async (code) => {
    const explained = await withTenant(us.tenantId, async () => explainCloseCheck(us.entityId, us.periodos[3], code));
    expect(explained).toMatchObject({ codigo: code, not_applicable_key: 'accounting.close.not_of_these_books', total: 0, renglones: [] });
  });

  it('explain keeps its rows on Mexican books, wherever the entity was incorporated', async () => {
    const explained = await withTenant(delaware.tenantId, async () => explainCloseCheck(delaware.entityId, delaware.periodos[3], 'sat-agrupador-missing'));
    expect(explained).not.toHaveProperty('not_applicable_key');
    expect(explained.renglones.map((r) => r.code)).toEqual(['3100', '6100']);
  });

  it('closing explain and closing check --check say why, exit 0 and give no row', async () => {
    const why = /does not apply to the books of this entity/;
    const explained = await cli(['closing', 'explain', 'sat-agrupador-missing', '--period', '2026-03', '--json'], us);
    expect([explained.exitCode, rowsOf(explained)]).toEqual([0, []]);
    expect(explained.err).toMatch(why);
    const checked = await cli(['closing', 'check', '--period', '2026-03', '--check', 'rep-missing', '--json'], us);
    expect([checked.exitCode, rowsOf(checked)]).toEqual([0, []]);
    expect(checked.err).toMatch(why);
    expect((await cli(['closing', 'check', '--period', '2026-03', '--check', 'rep-missing', '--json'], delaware)).err).not.toMatch(why);
  });
});

describe('the PTU is a duty of Mexican law', () => {
  it.each([
    ['United States', () => us, 'incorporated in the United States'],
    ['Canada', () => canada, 'incorporated in country CA'],
  ] as const)('ptu close and ptu accrue refuse the books of %s, name the country and write nothing', async (_name, entity, named) => {
    for (const argv of [CLOSE_OF_2026, ACCRUE_MARCH]) {
      const r = await cli(argv, entity());
      expect(r.exitCode).toBe(4);
      expect(r.err).toContain(named);
      expect(r.err).not.toMatch(/provision_ptu|ptu_gasto/);
    }
    expect(await ptuEntries(entity())).toBe(0);
  });

  it('Mexican books go on to the next question, in Mexico and in Delaware', async () => {
    for (const f of [mexico, delaware]) {
      expect((await cli(CLOSE_OF_2026, f)).err).toMatch(/no open year-end adjustment period/);
      expect((await cli(ACCRUE_MARCH, f)).err).toMatch(/provision_ptu_mensual is no/);
    }
  });
});
