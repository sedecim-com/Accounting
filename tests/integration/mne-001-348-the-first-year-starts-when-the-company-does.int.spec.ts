import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { registerEntityCommand } from '../../src/cli/entity-command.js';
import { registerYearCommand } from '../../src/cli/period-command.js';
import { query, closeDatabase, enterTenant, withTenant } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { createFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { ensurePriorYear, priorYearFindings } from '../../src/services/accounting/opening-prior-year.js';
import { taxYearStartMonth } from '../../src/services/assets/depreciation.js';
import { getTrialBalance, resolvePeriodRange } from '../../src/services/reporting/report-service.js';
import { resolverPeriodoDeBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-348 (#1444), against Postgres.
//
// A company incorporated on 15 May 2026 has no January to April, nor a 2025:
// its first fiscal year runs from that day to 31 December (LGSM art. 8o.-A,
// CFF art. 11). The entity is created through the terminal with
// `--incorporated-on`, its years as `year create` creates them, and the
// readers that look for a month find May although it starts on the 15th. A
// United States company whose year starts in July, incorporated on 15 October
// 2026, has a short FY2027 (IRS Pub. 538). Names, tax ids and amounts are
// invented; every date is written by hand.
// ============================================================

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
/** A day after the years are over: every period is born open. */
const AFTER = new Date('2028-02-01T12:00:00Z');

let f: Fixture;
let home: string;
let mx: string;
let us: string;

async function cli(...argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  const r: { exitCode?: number; out: string; err: string } = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette: plain as never,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
      home,
    };
    registerEntityCommand(p, deps);
    registerYearCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-t', f.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  enterTenant(f.tenantId);
  return r;
}

async function entityOf(taxId: string): Promise<string> {
  const r = await query<{ id: string }>('SELECT id FROM legal_entities WHERE tenant_id = $1 AND tax_id = $2', [f.tenantId, taxId]);
  return r.rows[0]?.id;
}

async function create(name: string, taxId: string, ...flags: string[]): Promise<string> {
  const r = await cli('entity', 'create', name, '--tax-id', taxId, ...flags);
  expect(r.exitCode, r.err).toBe(0);
  return entityOf(taxId.replace('-', ''));
}

async function calendar(entityId: string, year: number) {
  const y = await query<{ start_date: string; end_date: string; is_calendar_year: boolean }>(
    `SELECT start_date::text AS start_date, end_date::text AS end_date, is_calendar_year
       FROM fiscal_years WHERE entity_id = $1 AND year_number = $2`,
    [entityId, year]
  );
  const p = await query<{ row: string }>(
    `SELECT concat_ws(' ', fp.period_number, fp.start_date, fp.end_date) AS row
       FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.entity_id = $1 AND fy.year_number = $2 ORDER BY fp.period_number`,
    [entityId, year]
  );
  return { year: y.rows[0], periods: p.rows.map((x) => x.row) };
}

async function sale(entityId: string, date: string) {
  const { rows } = await query<{ code: string; id: string }>(
    `SELECT DISTINCT ON (account_type) account_type AS code, id FROM accounts
      WHERE entity_id = $1 AND account_type IN ('asset', 'revenue') AND is_active AND NOT is_header
      ORDER BY account_type, code COLLATE "C"`,
    [entityId]
  );
  const id = (type: string): string => rows.find((r) => r.code === type)!.id;
  return createJournalEntry(entityId, date, JournalEntryType.STANDARD, 'Synthetic sale', [
    { account_id: id('asset'), debit_amount: '1000.00', credit_amount: null, description: '' },
    { account_id: id('revenue'), debit_amount: null, credit_amount: '1000.00', description: '' },
  ], f.userId, { autoPost: true });
}

const refusal = (work: Promise<unknown>) =>
  work.then(() => { throw new Error('it was not refused'); }, (e: unknown) => e as { code?: string; message: string; messageKey?: { key: string; params?: unknown } });

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne348-'));
  f = await crearInquilino('MNE-348 first fiscal year');
  mx = await create('Sintetica de Mayo SA de CV', 'SMA260515QK8', '--incorporated-on', '2026-05-15');
  us = await create('Synthetic October Inc', '98-1234567', '--country', 'USA', '--fiscal-year-start', '7', '--incorporated-on', '2026-10-15');
  await createFiscalYear(mx, 2026, AFTER);
  await createFiscalYear(us, 2027, AFTER);
}, 180_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a Mexican company incorporated on 15 May 2026', () => {
  it('has a 2026 of nine periods, from the 15th', async () => {
    expect(await calendar(mx, 2026)).toEqual({
      year: { start_date: '2026-05-15', end_date: '2026-12-31', is_calendar_year: false },
      periods: [
        '5 2026-05-15 2026-05-31', '6 2026-06-01 2026-06-30', '7 2026-07-01 2026-07-31', '8 2026-08-01 2026-08-31',
        '9 2026-09-01 2026-09-30', '10 2026-10-01 2026-10-31', '11 2026-11-01 2026-11-30', '12 2026-12-01 2026-12-31',
        '13 2026-12-31 2026-12-31',
      ],
    });
  });

  it('2026-05 is its first period, and 2026 its short year', async () => {
    const may = await resolvePeriodRange(mx, '2026-05');
    expect(may).toMatchObject({ start_date: '2026-05-15', end_date: '2026-05-31', period_name: 'May 2026', matched_fiscal_period: true });
    expect(may.fiscal_period_id).toEqual(expect.any(String));
    expect(await resolvePeriodRange(mx, '2026')).toMatchObject({ start_date: '2026-05-15', end_date: '2026-12-31', fiscal_year: true });
    expect(await resolvePeriodRange(mx, '2026-Q2')).toMatchObject({ start_date: '2026-04-01', end_date: '2026-06-30', matched_fiscal_period: false });
  });

  it('an entry of 14 May is refused, for no period holds it, and one of the 15th posts into May', async () => {
    expect((await refusal(sale(mx, '2026-05-14'))).message).toContain('No open fiscal period found for the entry date');
    const posted = await sale(mx, '2026-05-15');
    const may = await resolvePeriodRange(mx, '2026-05');
    expect(posted.fiscal_period_id).toBe(may.fiscal_period_id);
  });

  it('its Anexo 24 files are Mes 05 for May and Mes 13 for the close', async () => {
    expect(await resolverPeriodoDeBalanza(mx, { periodo: '2026-05' })).toMatchObject({ mes: '05', anio: 2026, desde: '2026-05-15', hasta: '2026-05-31', cierre: false });
    expect(await resolverPeriodoDeBalanza(mx, { cierre: true })).toMatchObject({ mes: '13', anio: 2026, cierre: true });
  });

  it('has no 2025: year create refuses it, naming the day, and the opening says it before it writes', async () => {
    const typed = await cli('year', 'create', '2025', '-e', mx);
    expect(typed.exitCode).not.toBe(0);
    expect(typed.err).toContain('Fiscal year 2025 ends on 2025-12-31, before the company was incorporated on 2026-05-15');
    expect((await priorYearFindings(mx, '2025-12-31')).map((x) => [x.regla, x.severidad])).toEqual([['APE-ANTERIOR-A-LA-CONSTITUCION', 'bloquea']]);
    expect(await refusal(ensurePriorYear(mx, 2025, f.userId))).toMatchObject({
      code: 'FISCAL_YEAR_BEFORE_INCORPORATION', messageKey: { key: 'error.FISCAL_YEAR_BEFORE_INCORPORATION' },
    });
    expect((await calendar(mx, 2025)).year).toBeUndefined();
  });

  it('2027 is whole, and the dry run says the months and the first day', async () => {
    const dry = await cli('year', 'create', '2027', '-e', mx, '--dry-run');
    expect(dry.exitCode, dry.err).toBe(0);
    expect(dry.out + dry.err).toContain('with 12 monthly periods from 2027-01-01');
    await createFiscalYear(mx, 2027, AFTER);
    const y = await calendar(mx, 2027);
    expect(y.year).toEqual({ start_date: '2027-01-01', end_date: '2027-12-31', is_calendar_year: true });
    expect(y.periods).toHaveLength(13);
  });

  it('entity show says the day', async () => {
    const r = await cli('entity', 'show', mx, '--json');
    expect(r.exitCode, r.err).toBe(0);
    expect(r.out).toContain('"incorporated_on": "2026-05-15"');
  });
});

describe('the edges of the year', () => {
  it('31 December gives that day and the adjustment period; 1 January the whole year; and 2026 is never December alone', async () => {
    const last = await create('Sintetica de Diciembre SA', 'SDI261231QK8', '--incorporated-on', '2026-12-31');
    await createFiscalYear(last, 2026, AFTER);
    expect((await calendar(last, 2026)).periods).toEqual(['12 2026-12-31 2026-12-31', '13 2026-12-31 2026-12-31']);
    expect(await resolvePeriodRange(last, '2026-12')).toMatchObject({ period_name: 'December 2026', start_date: '2026-12-31' });
    expect((await resolvePeriodRange(last, '2026')).fiscal_period_id).toBeUndefined();
    // Its year is all in December and still is not the month an Anexo 24 file declares.
    expect((await refusal(resolverPeriodoDeBalanza(last, { periodo: '2026' }))).message).toContain('no es un mes natural');
    expect(await resolverPeriodoDeBalanza(last, { periodo: '2026-12' })).toMatchObject({ mes: '12', anio: 2026 });

    const first = await create('Sintetica de Enero SA', 'SEN260101QK8', '--incorporated-on', '2026-01-01');
    await createFiscalYear(first, 2026, AFTER);
    const y = await calendar(first, 2026);
    expect(y.year).toEqual({ start_date: '2026-01-01', end_date: '2026-12-31', is_calendar_year: true });
    expect(y.periods).toHaveLength(13);
  }, 120_000);
});

describe('the opening balance of January, after a company of the last days of December', () => {
  // On the 31st, December and the adjustment period are the same single day. The heap order is what a query without the last tiebreak would follow.
  it.each([['2026-12-30', 'SDT261230QK8'], ['2026-12-31', 'SDU261231QK8']])('incorporated on %s: firm only when the adjustment period is sealed', async (day, taxId) => {
    const id = await create(`Sintetica ${day} SA`, taxId, '--incorporated-on', day);
    await createFiscalYear(id, 2026, AFTER);
    await createFiscalYear(id, 2027, AFTER);
    await sale(id, '2026-12-31');
    const put = (number: number, status: string) =>
      query('UPDATE fiscal_periods SET status = $3 WHERE entity_id = $1 AND period_number = $2 AND end_date = $4', [id, number, status, '2026-12-31']);
    const opening = async () => (await getTrialBalance(id, { sinceDate: '2027-01-01', untilDate: '2027-01-31' })).inicial;
    for (const order of [[12, 13], [13, 12]]) {
      for (const number of order) await put(number, number === 12 ? 'hard_close' : 'open');
      expect(await opening(), `rows written in the order ${order}`).toMatchObject({ firme: false });
    }
    for (const order of [[12, 13], [13, 12]]) {
      for (const number of order) await put(number, 'hard_close');
      expect(await opening(), `rows written in the order ${order}`).toMatchObject({ firme: true });
    }
  }, 120_000);
});

describe('from another tenant', () => {
  it('neither the month, nor the names of the periods, nor the year before an opening are told, whatever the role', async () => {
    const other = await crearInquilino('MNE-348 another tenant');
    const there = <T>(work: () => Promise<T>): Promise<T> => withTenant(other.tenantId, work);
    expect(await resolvePeriodRange(mx, '2026-05')).toMatchObject({ matched_fiscal_period: true, start_date: '2026-05-15' });
    expect(await there(() => resolvePeriodRange(mx, '2026-05'))).toStrictEqual({
      start_date: '2026-05-01', end_date: '2026-05-31', period_name: '2026-05', matched_fiscal_period: false,
    });
    for (const name of ['May 2026', 'may', 'zzz']) {
      expect((await refusal(there(() => resolvePeriodRange(mx, name)))).message, name).toContain('This entity has no fiscal periods defined.');
    }
    // Its own tenant is told why; the other one, nothing of its deed nor of its entries.
    expect(await priorYearFindings(mx, '2025-12-31')).toHaveLength(1);
    expect(await there(() => priorYearFindings(mx, '2025-12-31'))).toEqual([]);
    expect(await priorYearFindings(mx, '2026-12-31')).not.toEqual([]);
    expect(await there(() => priorYearFindings(mx, '2026-12-31'))).toEqual([]);
  });
});

describe('a United States company whose year starts in July, incorporated on 15 October 2026', () => {
  it('has a FY2027 from that day to 30 June 2027, and its tax year still starts in July', async () => {
    const y = await calendar(us, 2027);
    expect(y.year).toEqual({ start_date: '2026-10-15', end_date: '2027-06-30', is_calendar_year: false });
    expect(y.periods).toHaveLength(10);
    expect(y.periods[0]).toBe('4 2026-10-15 2026-10-31');
    const october = await resolvePeriodRange(us, '2026-10');
    expect(october).toMatchObject({ start_date: '2026-10-15', matched_fiscal_period: true });
    expect(await taxYearStartMonth(us, october.fiscal_period_id!)).toBe(7);
  });
});

describe('the doors', () => {
  it('a day that does not exist and a natural person are refused, and nothing is written', async () => {
    const unreal = await cli('entity', 'create', 'Sintetica Irreal SA', '--tax-id', 'SIR260230QK8', '--incorporated-on', '2026-02-30');
    expect(unreal.exitCode).not.toBe(0);
    expect(unreal.err).toContain('"2026-02-30" is not a day of the calendar');
    const person = await cli('entity', 'create', 'Persona Sintetica', '--tax-id', 'PESA800101QK8', '--incorporated-on', '2026-05-15');
    expect(person.exitCode).not.toBe(0);
    expect(person.err).toContain('LGSM art. 8o.-A');
    expect(await entityOf('SIR260230QK8')).toBeUndefined();
    expect(await entityOf('PESA800101QK8')).toBeUndefined();
  });

  it('entity edit states it on an existing entity, once, and refuses a day its years contradict', async () => {
    const other = await create('Sintetica Anterior SA', 'SAN260601QK8');
    const set = await cli('entity', 'edit', other, '--incorporated-on', '2026-06-01', '--reason', 'deed');
    expect(set.exitCode, set.err).toBe(0);
    expect(set.out).toContain('incorporated on 2026-06-01: its first fiscal year starts that day');
    const again = (await cli('entity', 'edit', other, '--incorporated-on', '2026-06-01', '--tax-postal-code', '64000')).out;
    expect(again).toContain('was already incorporated on 2026-06-01; that date did not change');
    // It speaks of the date alone: the postal code given beside it was written.
    expect(again).toContain('64000');
    expect(again).not.toContain('nothing was written');
    const audit = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_log WHERE entity_id = $1 AND new_values->>'incorporated_on' = '2026-06-01'`, [other]
    );
    expect(audit.rows[0].n).toBe('1');
    await createFiscalYear(other, 2026, AFTER);
    expect((await calendar(other, 2026)).year.start_date).toBe('2026-06-01');

    const kept = await cli('entity', 'edit', other, '--incorporated-on', '2026-07-01');
    expect(kept.exitCode).not.toBe(0);
    expect(kept.err).toContain('does not fit fiscal year 2026, which this entity already keeps from 2026-06-01');
    const stored = await query<{ d: string }>('SELECT incorporated_on::text AS d FROM legal_entities WHERE id = $1', [other]);
    expect(stored.rows[0].d).toBe('2026-06-01');
    expect((await calendar(other, 2026)).periods).toHaveLength(8);

    // A whole 2026 was created before anyone stated the day: it has periods before 15 May.
    const whole = await create('Sintetica Completa SA', 'SCO260515QK8');
    await createFiscalYear(whole, 2026, AFTER);
    expect((await cli('entity', 'edit', whole, '--incorporated-on', '2026-05-15')).err)
      .toContain('does not fit fiscal year 2026, which this entity already keeps from 2026-01-01');
    expect((await calendar(whole, 2026)).periods).toHaveLength(13);
    // Refused before the command writes anything else it was given.
    await cli('entity', 'edit', whole, '--tax-postal-code', '64000', '--incorporated-on', '2026-05-15');
    const cp = await query<{ cp: string | null }>('SELECT tax_postal_code AS cp FROM legal_entities WHERE id = $1', [whole]);
    expect(cp.rows[0].cp).toBeNull();
  }, 120_000);
});
