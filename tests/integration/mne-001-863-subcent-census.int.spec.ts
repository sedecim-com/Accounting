import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant, withTransaction } from '../../src/database/connection.js';
import {
  acceptSealOverUnsealedMonths, sealYearWithoutAttestations, crearInquilino, closeOverEarlierOpenPeriods, type Fixture,
} from './helpers/tenant-fixture.js';
import { hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { createJournalEntry, drainAttestations, postJournalEntry, reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { AccountingError } from '../../src/utils/errors.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { generarBalanza, verificarBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import {
  censusSubcentBalances,
  draftSubcentAdjustment,
  SUBCENT_ADJUSTMENT_PRODUCER,
  subcentAdjustmentReference,
} from '../../src/services/accounting/subcent-census.js';

/**
 * MNE-001-863 (#1066) · WHAT WAS POSTED AT FOUR DECIMALS, MEASURED AGAINST POSTGRES.
 *
 * The case of the standards review of 27 Nov 2026 (report 01, G01), as develop
 * posted it before MNE-001-862:
 *
 *   15 Jan  USD 33.35 × 17.1141 = 570.7552   receivable / revenue
 *   10 Feb  USD  5.85 × 17.0950 = 100.0058   receivable / revenue
 *
 * February declares 570.76 + 100.01 = 670.77 against SaldoFin 670.76. The
 * census names both accounts with 0.0010; the adjusting draft credits the
 * receivable and debits the revenue 0.0010 on 28 February; March declares
 * SaldoIni 670.76, no movement, SaldoFin 670.76.
 *
 * Second entity, by hand: 10.0040 (6100) + 20.0040 (5100) − 30.0080 (1140).
 * The fractions are +0.0040, +0.0040 and, with −30.0080 rounded to −30.01,
 * +0.0020: 0.0100 that no account cancels, a debit where the panel key says.
 */

let f: Fixture;
let g: Fixture;

type SeedLine = [account: string, debit: string | null, credit: string | null, usd?: string, rate?: string];

/** An entry as develop posted it before MNE-001-862: inserted as it was stored, then posted. */
async function legacy(x: Fixture, day: string, lines: SeedLine[]): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO journal_entries (id, entry_number, entry_type, entity_id, fiscal_period_id, entry_date,
       status, description, created_by, source_type)
     VALUES ($1, $2, 'auto_invoice', $3, $4, $5::date, 'draft', 'Posted before MNE-001-862', $6, 'invoice')`,
    [id, `OLD-${id.slice(0, 8)}`, x.entityId, x.periodos[Number(day.slice(5, 7))], day, x.userId]
  );
  for (const [i, [account, debit, credit, usd, rate]] of lines.entries()) {
    await query(
      `INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit_amount, credit_amount,
         currency_code, foreign_debit, foreign_credit, exchange_rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, i + 1, account, debit, credit, usd ? 'USD' : null, usd && debit ? usd : null, usd && credit ? usd : null, rate ?? null]
    );
  }
  await postJournalEntry(id, x.userId);
  return id;
}

const codeOf = async (x: Fixture, accountId: string): Promise<string> =>
  (await query<{ code: string }>('SELECT code FROM accounts WHERE id = $1 AND entity_id = $2', [accountId, x.entityId])).rows[0].code;

async function linesOf(x: Fixture, entryId: string): Promise<Array<{ code: string; debit: string | null; credit: string | null; producer: string | null }>> {
  const r = await query<{ code: string; debit: string | null; credit: string | null; producer: string | null }>(
    `SELECT a.code, l.debit_amount::text AS debit, l.credit_amount::text AS credit, l.tags->>'producer' AS producer
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.entity_id = $2
       JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
    [entryId, x.entityId]
  );
  return r.rows;
}

const roundingFindings = async (x: Fixture, month: number): Promise<string[]> =>
  (await verificarBalanza(x.entityId, { periodo: x.periodos[month], checks: ['redondeo'] })).hallazgos.map((h) => h.referencia);

const refusal = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'not refused', (e: Error & { localized?: (l: 'en' | 'es') => string }) => e.localized?.('en') ?? e.message);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-863 sub-cent census');
  // It closes a later month with the ones before it open: the order of the
  // closes is not what this spec tests (MNE-001-950).
  await closeOverEarlierOpenPeriods(f);
  g = await crearInquilino('MNE-001-863 sub-cent census, the cent left over');
  await closeOverEarlierOpenPeriods(g);
  for (const x of [g, f]) {
    enterTenant(x.tenantId);
    await seedPolicies({ tenantId: x.tenantId });
  }
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('MNE-001-863 · the January and February entries posted at four decimals', () => {
  let receivable: string;
  let draftId: string;
  let draftNumber: string;

  it("reproduced first: February's trial balance carries the rounding finding on both accounts", async () => {
    receivable = await codeOf(f, f.roles.cxc);
    await legacy(f, '2026-01-15', [[f.roles.cxc, '570.7552', null, '33.35', '17.1141'], [f.cuentas['4100'], null, '570.7552', '33.35', '17.1141']]);
    await legacy(f, '2026-02-10', [[f.roles.cxc, '100.0058', null, '5.85', '17.0950'], [f.cuentas['4100'], null, '100.0058', '5.85', '17.0950']]);
    expect(await roundingFindings(f, 1)).toEqual([]);
    // The file is rolled up: the accounts above them fail with them, and no other account does.
    expect(await roundingFindings(f, 2)).toEqual(expect.arrayContaining([receivable, '4100']));
    expect((await roundingFindings(f, 2)).every((code) => receivable.startsWith(code.replace(/0+$/, '')) || '4100'.startsWith(code.replace(/0+$/, '')))).toBe(true);
  });

  it('the census names each account with its fraction and the month that no longer squares, in one statement', async () => {
    let statements = 0;
    const census = await withTransaction((client) =>
      censusSubcentBalances(f.entityId, new Proxy(client, {
        get: (target, property, receiver): unknown =>
          property === 'query'
            ? (...args: unknown[]) => {
                statements += 1;
                return (target.query as (...a: unknown[]) => unknown)(...args);
              }
            : Reflect.get(target, property, receiver),
      }))
    );
    expect(statements).toBe(1);
    expect(census.map((x) => [x.account_code, x.balance, x.fraction, x.unsquared_months])).toEqual(
      [[receivable, '670.7610', '0.0010', ['2026-02']], ['4100', '-670.7610', '-0.0010', ['2026-02']]]
        .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1))
    );
  });

  it('the adjustment is ONE draft on 28 February, a line per account, and the ledger is as it was', async () => {
    const { entry, period } = await draftSubcentAdjustment({ tenantId: f.tenantId, entityId: f.entityId }, f.userId);
    draftId = entry.id;
    draftNumber = entry.entry_number;
    const stored = await query<{ status: string; entry_type: string; reference: string; day: string; fiscal_period_id: string; source_type: string | null }>(
      `SELECT status, entry_type, reference, entry_date::text AS day, fiscal_period_id, source_type
         FROM journal_entries WHERE id = $1 AND entity_id = $2`,
      [draftId, f.entityId]
    );
    expect(stored.rows[0]).toEqual({
      status: 'draft', entry_type: 'adjusting', reference: subcentAdjustmentReference(f.entityId),
      day: '2026-02-28', fiscal_period_id: f.periodos[2], source_type: null,
    });
    expect(period).toBe('Periodo 2/2026');
    const expected = [
      { code: receivable, debit: null, credit: '0.0010', producer: SUBCENT_ADJUSTMENT_PRODUCER },
      { code: '4100', debit: '0.0010', credit: null, producer: SUBCENT_ADJUSTMENT_PRODUCER },
    ].sort((a, b) => (a.code < b.code ? -1 : 1));
    expect(await linesOf(f, draftId)).toEqual(expected);
    // A draft moves nothing: the census still names both accounts.
    expect(await censusSubcentBalances(f.entityId)).toHaveLength(2);
  });

  it('a second request while that draft is alive is refused, naming it', async () => {
    const before = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [f.entityId]);
    expect(await refusal(draftSubcentAdjustment({ tenantId: f.tenantId, entityId: f.entityId }, f.userId))).toBe(
      `The sub-cent adjustment ${draftNumber} is still a draft: post it with entry post ${draftNumber}, or void it, before asking for another.`
    );
    const after = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [f.entityId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("a person posts it: the census is empty and March's file is generated, 670.76 to 670.76", async () => {
    await postJournalEntry(draftId, f.userId);
    expect(await censusSubcentBalances(f.entityId)).toEqual([]);
    const b = await generarBalanza(f.entityId, { periodo: f.periodos[3] });
    const node = b.xml.split('\n').find((l) => l.includes(`NumCta="${receivable}"`))?.trim();
    expect(node).toBe(`<BCE:Ctas NumCta="${receivable}" SaldoIni="670.76" Debe="0.00" Haber="0.00" SaldoFin="670.76"/>`);
    expect(await roundingFindings(f, 3)).toEqual([]);
  });

  it('nothing posted was edited: the old lines keep their amounts and their dollars, and February stays named', async () => {
    const old = await query<{ amount: string; usd: string }>(
      `SELECT COALESCE(l.debit_amount, l.credit_amount)::text AS amount, COALESCE(l.foreign_debit, l.foreign_credit)::text AS usd
         FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND l.currency_code = 'USD' ORDER BY je.entry_date, l.line_number`,
      [f.entityId]
    );
    expect(old.rows).toEqual([
      { amount: '570.7552', usd: '33.3500' }, { amount: '570.7552', usd: '33.3500' },
      { amount: '100.0058', usd: '5.8500' }, { amount: '100.0058', usd: '5.8500' },
    ]);
    // 570.76 + 100.01 − 0.00 = 670.77 against 670.76: the month that already failed still does.
    expect(await roundingFindings(f, 2)).toEqual(expect.arrayContaining([receivable, '4100']));
    expect(await roundingFindings(f, 1)).toEqual([]);
  });

  it('with nothing left, a request is refused and writes nothing; a hand draft that copies the reference is not the adjustment', async () => {
    // The reference is free text a person can type; the producer on the lines is not.
    const hand = await createJournalEntry(
      f.entityId, '2026-03-05', JournalEntryType.ADJUSTING, 'A hand entry with the same reference',
      [
        { account_id: f.roles.cxc, debit_amount: '1.00', credit_amount: null, description: 'hand' },
        { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '1.00', description: 'hand' },
      ],
      f.userId, { reference: subcentAdjustmentReference(f.entityId) }
    );
    expect(await refusal(draftSubcentAdjustment({ tenantId: f.tenantId, entityId: f.entityId }, f.userId))).toBe(
      'No account holds a fraction of a cent: there is nothing to adjust.'
    );
    await voidJournalEntry(hand.id, f.userId, 'test: a hand draft');
  });

  it('reversed, the fractions are back and the census names them again', async () => {
    await reverseJournalEntry(draftId, f.userId, { reason: 'test', reversalDate: '2026-03-02' });
    expect((await censusSubcentBalances(f.entityId)).map((x) => x.fraction).sort()).toEqual(['-0.0010', '0.0010']);
  });
});

describe('MNE-001-863 · the cent the fractions do not cancel, and a closed month', () => {
  const scope = () => ({ tenantId: g.tenantId, entityId: g.entityId });
  let loss: string;

  beforeAll(async () => {
    enterTenant(g.tenantId);
    loss = await codeOf(g, g.roles.perdida_cambiaria);
    await legacy(g, '2026-01-20', [
      [g.cuentas['6100'], '10.0040', null], [g.cuentas['5100'], '20.0040', null], [g.cuentas['1140'], null, '30.0080'],
    ]);
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE id = $1`, [g.periodos[1]]);
  });

  it('January is closed: the draft lands on 28 February, and the cent is a loss by default', async () => {
    expect((await censusSubcentBalances(g.entityId)).map((x) => [x.account_code, x.fraction, x.unsquared_months])).toEqual([
      ['1140', '0.0020', []], ['5100', '0.0040', []], ['6100', '0.0040', []],
    ]);
    const { entry } = await draftSubcentAdjustment(scope(), g.userId);
    expect((await linesOf(g, entry.id)).map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['1140', null, '0.0020'], ['5100', null, '0.0040'], ['6100', null, '0.0040'], [loss, '0.0100', null],
    ]);
    const stored = await query<{ day: string; fiscal_period_id: string }>(
      'SELECT entry_date::text AS day, fiscal_period_id FROM journal_entries WHERE id = $1 AND entity_id = $2', [entry.id, g.entityId]
    );
    expect(stored.rows[0]).toEqual({ day: '2026-02-28', fiscal_period_id: g.periodos[2] });
    await voidJournalEntry(entry.id, g.userId, 'test: another one follows');
  });

  it('under largest_line the cent goes to the account of the largest line, and posted it leaves every balance in cents', async () => {
    await resolvePolicy(scope(), 'fx_conversion_cent_difference', 'largest_line', 'tester@test');
    const { entry } = await draftSubcentAdjustment(scope(), g.userId);
    expect((await linesOf(g, entry.id)).map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['1140', null, '0.0020'], ['5100', null, '0.0040'], ['6100', null, '0.0040'], ['5100', '0.0100', null],
    ]);
    await postJournalEntry(entry.id, g.userId);
    expect(await censusSubcentBalances(g.entityId)).toEqual([]);
    const balances = await query<{ code: string; balance: string }>(
      `SELECT a.code, SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS balance
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id AND je.status = 'posted'
         JOIN accounts a ON a.id = l.account_id
        WHERE je.entity_id = $1 GROUP BY a.code ORDER BY a.code COLLATE "C"`,
      [g.entityId]
    );
    expect(balances.rows).toEqual([
      { code: '1140', balance: '-30.0100' }, { code: '5100', balance: '20.0100' }, { code: '6100', balance: '10.0000' },
    ]);
    expect(await roundingFindings(g, 3)).toEqual([]);
  });

  it('a value of the key this reader does not know fails closed, and writes nothing', async () => {
    // 0.0040 + 0.0040 − 0.0080: −30.0180 rounds to −30.02 and leaves +0.0020, a cent in all again.
    await legacy(g, '2026-03-10', [
      [g.cuentas['6100'], '0.0040', null], [g.cuentas['5100'], '0.0040', null], [g.cuentas['1140'], null, '0.0080'],
    ]);
    await query(
      `UPDATE policy_decisions SET resolved_value = 'smallest_line' WHERE tenant_id = $1 AND key = 'fx_conversion_cent_difference'`,
      [g.tenantId]
    );
    const before = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [g.entityId]);
    expect(await refusal(draftSubcentAdjustment(scope(), g.userId))).toBe(
      'fx_conversion_cent_difference is "smallest_line" and this reader only understands exchange_difference_line, largest_line. Fix it with mnemosine pending.'
    );
    const after = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [g.entityId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("another firm's entity is refused before anything is read, and nothing is written", async () => {
    const before = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [g.entityId]);
    expect(await refusal(draftSubcentAdjustment({ tenantId: f.tenantId, entityId: g.entityId }, f.userId))).toBe(
      'This entity is not in this firm: nothing was written.'
    );
    const after = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', [g.entityId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('with no period left that admits entries, it is refused naming the month and reopens nothing', async () => {
    await query(`UPDATE fiscal_periods SET status = 'hard_close' WHERE entity_id = $1`, [g.entityId]);
    expect(await refusal(draftSubcentAdjustment(scope(), g.userId))).toBe(
      'No regular period from 2026-03 on admits entries, so the adjustment has nowhere to go. Nothing was written and no period was reopened: open the next period (period open) and ask again.'
    );
    const open = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM fiscal_periods WHERE entity_id = $1 AND status <> 'hard_close'`, [g.entityId]
    );
    expect(open.rows[0].n).toBe('0');
  });
});

describe('MNE-001-863 · the year-end close a fraction stopped (MNE-001-862 part 2f) goes through once the adjustment is posted', () => {
  it('4200 holds 100.0001: the close stops naming it; the draft lands in December, and posted, the sweep leaves 4200 at zero', async () => {
    const h = await crearInquilino('MNE-001-863 the close a fraction stopped');
    await closeOverEarlierOpenPeriods(h);
    enterTenant(h.tenantId);
    await seedPolicies({ tenantId: h.tenantId });
    const yearOf = async (account: string): Promise<string> =>
      (await query<{ s: string }>(
        `SELECT COALESCE(SUM(ab.debit_total - ab.credit_total), 0)::numeric(19,4)::text AS s
           FROM account_balances ab JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
          WHERE ab.account_id = $1 AND ab.entity_id = $2 AND fp.fiscal_year_id = $3`,
        [account, h.entityId, h.fiscalYearId]
      )).rows[0].s;
    await legacy(h, '2026-12-10', [[h.cuentas['1111'], '100.0001', null], [h.cuentas['4200'], null, '100.0001']]);
    await acceptSealOverUnsealedMonths(h);
    await sealYearWithoutAttestations(h);
    await softClosePeriod(h.periodos[12], h.entityId, h.userId);
    const refusal = await hardClosePeriod(h.periodos[12], h.entityId, h.userId).catch((e: unknown) => e);
    expect((refusal as Error).message).toMatch(/4200 [^;]*: -0\.0001/);
    // MNE-001-1024: all that is left is below the cent, so the refusal says so
    // and names the census and the adjusting draft, in both languages.
    expect(refusal).toBeInstanceOf(AccountingError);
    expect((refusal as AccountingError).code).toBe('RESULTADO_SIN_BARRER');
    expect((refusal as AccountingError).messageKey?.key).toBe('error.RESULTADO_SIN_BARRER.subcent');
    for (const text of [(refusal as Error).message, (refusal as AccountingError).localized('es')]) {
      expect(text).toContain('mnemosine ledger subcent list');
      expect(text).toContain('mnemosine ledger subcent correct');
    }

    expect((await censusSubcentBalances(h.entityId)).map((x) => [x.account_code, x.fraction])).toEqual([
      ['1111', '0.0001'], ['4200', '-0.0001'],
    ]);
    const { entry, date } = await draftSubcentAdjustment({ tenantId: h.tenantId, entityId: h.entityId }, h.userId);
    expect(date).toBe('2026-12-31');
    await postJournalEntry(entry.id, h.userId);
    expect(await censusSubcentBalances(h.entityId)).toEqual([]);

    await hardClosePeriod(h.periodos[12], h.entityId, h.userId);
    expect(await yearOf(h.cuentas['4200'])).toBe('0.0000');
    expect(await yearOf(h.cuentas['3300'])).toBe('-100.0000');
  });
});
