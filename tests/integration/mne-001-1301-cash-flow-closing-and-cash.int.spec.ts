import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Router } from 'express';
import pg from 'pg';
import {
  acceptSealOverUnsealedMonths, closeOverEarlierOpenPeriods, crearEntidadHermana, crearInquilino, sealYearWithoutAttestations, type Fixture,
} from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Respuesta } from './helpers/servidor.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import reportsRouter from '../../src/api/rest/routes/reports.js';
import { closeDatabase, enterTenant, query, withReadSnapshot } from '../../src/database/connection.js';
import { createAccount } from '../../src/services/accounting/account-service.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { hardClosePeriod, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import type { AutoComprobacion, PoliticasDeFlujo } from '../../src/services/reporting/cash-flow-service.js';
import { buildReportTools } from '../../src/ai/tools/report-tools.js';
import type { AgentContext } from '../../src/ai/context.js';
import { getIncomeStatement, getTrialBalance } from '../../src/services/reporting/report-service.js';
import { getStatementTies } from '../../src/services/reporting/statement-ties.js';
import { JournalEntryType } from '../../src/types/index.js';

/** What each reading of a panel key answers, in turn, for the case that sets it; the panel answers the rest. */
const panel = vi.hoisted(() => ({ readings: {} as Record<string, Array<string | Error>> }));
vi.mock('../../src/services/policy/policy-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/policy/policy-service.js')>();
  return {
    ...real,
    getPolicy: async (...args: Parameters<typeof real.getPolicy>) => {
      const next = panel.readings[args[1]]?.shift();
      if (next instanceof Error) throw next;
      const read = await real.getPolicy(...args);
      return next === undefined ? read : { ...read, value: next, defined: true };
    },
  };
});

/** The movement of the bank waits here, on its given turn, until another session has committed. */
const door = vi.hoisted(() => ({ turn: 0, wait: async (): Promise<void> => undefined }));
vi.mock('../../src/services/reporting/report-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/reporting/report-service.js')>();
  return {
    ...real,
    queryOpeningAndMovement: async (...args: Parameters<typeof real.queryOpeningAndMovement>) => {
      door.turn -= 1;
      if (door.turn === 0) await door.wait();
      return real.queryOpeningAndMovement(...args);
    },
  };
});

// ============================================================
// MNE-001-1301 (#1521) · the statement of cash flows never counts the closing
// entries, and GET /v1/reports/cash-flow ties itself to the cash of the ledger.
//
// By hand. Closed year: capital 20,000.00 and sales 50,000.00, both to the
// bank: the first line is 50,000.00 and cash 70,000.00 whatever the panel
// answers. Untied month: 300.00 paid to an account with no section: the ledger
// moved −300.00, the statement declares 0.00 and the difference is 300.00.
// ============================================================

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

const YEAR = { startDate: '2026-01-01', endDate: '2026-12-31' };

async function post(f: Fixture, date: string, debit: string, credit: string, amount: string, type = JournalEntryType.STANDARD, reversesEntryId?: string) {
  const description = `MNE-001-1301 ${date}`;
  return createJournalEntry(
    f.entityId, date, type, description,
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description },
      { account_id: credit, debit_amount: null, credit_amount: amount, description },
    ],
    f.userId, { autoPost: true, ...(reversesEntryId ? { isReversal: true, reversesEntryId } : {}) }
  );
}

/** The entity's answer to `key`, whether or not it already had one. */
async function answer(f: Fixture, key: string, value: string): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  await reopenPolicy(ctx, key, f.userId).catch(() => undefined);
  await resolvePolicy(ctx, key, value, f.userId);
}

async function getCashFlow(f: Fixture, range: string, language = 'es-MX'): Promise<Respuesta> {
  const s = await levantar([['/v1/reports', Router().use(negotiateLocale, reportsRouter)]], sesionDe(f));
  try {
    return await pedir(s, 'GET', `/v1/reports/cash-flow?entity_id=${f.entityId}&${range}`, undefined, { 'accept-language': language });
  } finally {
    await s.cerrar();
  }
}

type Cash = Record<'opening_balance' | 'movement' | 'closing_balance' | 'statement_movement' | 'difference', string> & {
  ties: boolean;
  policy: { key: string; value: string; defined: boolean };
};
interface Statement {
  policies: PoliticasDeFlujo;
  cash_accounts: Array<{ code: string }>;
  start_date: string;
  end_date: string;
  net_income: string;
  operating_activities: { total: string };
  investing_activities: { total: string };
  financing_activities: { total: string };
  non_cash_transactions: Array<{ entry_id: string }>;
  closing?: { entries: number; included: boolean; note: string };
  self_check: AutoComprobacion;
  cash: Cash;
}

/** One command typed in a shell, in the firm of `f` and with nothing else set: no entity pinned, no period. */
function typed(f: Fixture, command: string, locale = 'en-US'): { status: number | null; out: string; err: string } {
  const root = path.resolve(__dirname, '../..');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne1301-'));
  const [program, ...args] = command.split(' ');
  expect(program).toBe('mnemosine');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, NO_COLOR: '1', MNEMOSINE_TENANT: f.tenantId, MNEMOSINE_LOCALE: locale };
  delete env.MNEMOSINE_ENTITY;
  try {
    const r = spawnSync(path.join(root, 'node_modules', '.bin', 'tsx'), [path.join(root, 'src/cli/mnemosine.ts'), ...args], {
      cwd: home, encoding: 'utf-8', timeout: 240_000, env,
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const messageOf = (r: Respuesta) => (r.body.errors as Array<{ message: string; field?: string }>)[0];
const dataOf = (r: Respuesta) => r.body.data as Statement & { comparative?: { available: boolean; statement: Statement | null } };

describe('a closed year of 50,000.00, under the three answers of informes_asientos_de_cierre', () => {
  let f: Fixture;

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1301 closed year');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    await post(f, '2026-01-10', f.cuentas['1111'], f.cuentas['3100'], '20000.0000');
    await post(f, '2026-12-10', f.cuentas['1111'], f.cuentas['4100'], '50000.0000');
    await acceptSealOverUnsealedMonths(f);
    await closeOverEarlierOpenPeriods(f);
    await sealYearWithoutAttestations(f);
    await softClosePeriod(f.periodos[12], f.entityId, f.userId);
    await hardClosePeriod(f.periodos[12], f.entityId, f.userId, 'year-end close');
  });

  it.each([
    ['estado_sin_cierre_balanza_con_cierre', '50000.0000', 'ties'],
    ['excluir_siempre', '50000.0000', 'ties'],
    ['incluir_siempre_y_advertir', '0.0000', 'not_applicable'],
  ])('%s: the cash flow is the same; the income statement says %s', async (value, incomeStatementNet, tie) => {
    enterTenant(f.tenantId);
    await answer(f, 'informes_asientos_de_cierre', value);
    const r = await getCashFlow(f, 'start_date=2026-01-01&end_date=2026-12-31');
    expect(r.status).toBe(200);
    const cf = dataOf(r);
    expect(cf.non_cash_transactions).toEqual([]);
    expect([cf.net_income, cf.operating_activities.total, cf.investing_activities.total, cf.financing_activities.total])
      .toEqual(['50000.0000', '50000.0000', '0.0000', '20000.0000']);
    expect(cf.cash).toMatchObject({ opening_balance: '0.0000', movement: '70000.0000', closing_balance: '70000.0000', difference: '0.0000', ties: true });
    // The close is in the range, and the note says it is left out.
    expect(cf.closing).toMatchObject({ included: false });
    expect(cf.closing!.entries).toBeGreaterThan(0);
    expect(cf.closing!.note).toContain('left out of this statement');

    enterTenant(f.tenantId);
    expect((await getIncomeStatement(f.entityId, YEAR)).net_income).toBe(incomeStatementNet);
    const ties = Object.fromEntries((await getStatementTies(f.entityId, YEAR)).map((x) => [x.tie, x]));
    expect(ties.profit_cash_flow.status).toBe(tie);
    if (tie === 'not_applicable') expect(ties.profit_cash_flow.inapplicable).toEqual({ reason: 'closing_counted_in_income_statement' });
    expect(ties.cash_change).toMatchObject({ status: 'ties', amount: '70000.0000', against_amount: '70000.0000' });
  });

  // The panel answered while the report is built: its figures and its notice say the same, and so does the tie.
  it.each([
    [['incluir_siempre_y_advertir', 'excluir_siempre'], '0.0000', true, 'not_applicable'],
    [['excluir_siempre', 'incluir_siempre_y_advertir'], '50000.0000', false, 'ties'],
  ] as const)('answered %j between two readings: one statement, one answer', async ([first, second], net, included, tie) => {
    enterTenant(f.tenantId);
    const key = 'informes_asientos_de_cierre';
    await answer(f, key, second);
    try {
      panel.readings[key] = [first];
      expect(await getIncomeStatement(f.entityId, YEAR)).toMatchObject({ net_income: net, closing: { included } });
      // The trial balance reads it before the income statement does.
      panel.readings[key] = [first, first];
      const [profit] = (await getStatementTies(f.entityId, YEAR)).filter((x) => x.tie === 'profit_cash_flow');
      expect(profit.status).toBe(tie);
      const tool = buildReportTools({ entityId: f.entityId, currency: 'MXN' } as AgentContext).find((x) => x.name === 'get_income_statement')!;
      panel.readings[key] = [first];
      expect(JSON.parse((await tool.run({ start_date: YEAR.startDate, end_date: YEAR.endDate } as never)) as string))
        .toMatchObject({ net_income: net.slice(0, -2), closing_entries: { included } });
    } finally {
      delete panel.readings[key];
    }
  });
});

describe('a sale on credit of 100.00, collected whole', () => {
  it('moves 200.00 on each side, whatever is hidden, rolled up or paged', async () => {
    const f = await crearInquilino('MNE-001-1303 totals of the whole balance');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    await post(f, '2026-07-10', f.cuentas['1120'], f.cuentas['4100'], '100.0000');
    await post(f, '2026-07-11', f.cuentas['1111'], f.cuentas['1120'], '100.0000');
    const whole = { total_debits: '200.0000', total_credits: '200.0000', is_balanced: true };
    for (const o of [{}, { excludeZero: true }, { excludeZero: true, maxLevel: 1 }, { excludeZero: true, limit: 1 }, { excludeZero: true, maxLevel: 1, limit: 1 }]) {
      expect([o, (await getTrialBalance(f.entityId, o)).totals]).toEqual([o, whole]);
    }
    const listed = (await getTrialBalance(f.entityId, { excludeZero: true })).rows.map((r) => r.account_code);
    expect(listed).toEqual(['1111', '4100']);
    const tool = buildReportTools({ entityId: f.entityId, currency: 'MXN' } as AgentContext).find((x) => x.name === 'get_trial_balance')!;
    const said = JSON.parse((await tool.run({ only_with_balance: true } as never)) as string) as {
      accounts: unknown[];
      totals: unknown;
    };
    expect(said.accounts).toHaveLength(2);
    expect(said.totals).toEqual({ total_debits: '200.00', total_credits: '200.00', is_balanced: true });
    expect(said).not.toHaveProperty('rounding_residual');
  });
});

describe('300.00 paid to an account with no section', () => {
  let f: Fixture;
  const JULY = 'start_date=2026-07-01&end_date=2026-07-31';

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1301 untied month');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    const unplaced = await createAccount({
      code: '1998', name: 'Imported with no section', account_type: 'asset', account_subtype: null, fs_category: null,
      entity_id: f.entityId, normal_balance: 'debit', created_by: f.userId,
    } as unknown as Parameters<typeof createAccount>[0]);
    await post(f, '2026-06-10', f.cuentas['1111'], f.cuentas['3100'], '1000.0000');
    await post(f, '2026-07-10', unplaced.id, f.cuentas['1111'], '300.0000');
  });

  const UNTIED = {
    opening_balance: '1000.0000', movement: '-300.0000', closing_balance: '700.0000',
    statement_movement: '0.0000', difference: '300.0000', ties: false,
  };

  it('nobody answered: 200, with the three figures and the default', async () => {
    const r = await getCashFlow(f, JULY);
    expect(r.status).toBe(200);
    expect(dataOf(r).cash).toEqual({ ...UNTIED, policy: { key: 'flujo_efectivo_descuadre', value: 'avisar', defined: false } });
  });

  it.each(['avisar', 'silencio'])('%s: 200, and the difference is said', async (value) => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', value);
    const r = await getCashFlow(f, JULY);
    expect(r.status).toBe(200);
    expect(dataOf(r).cash).toEqual({ ...UNTIED, policy: { key: 'flujo_efectivo_descuadre', value, defined: true } });
  });

  it('bloquear: 422 with the figures; a month that ties is issued, and so is one compared with the untied one', async () => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'bloquear');
    const refused = await getCashFlow(f, JULY);
    expect(refused.status).toBe(422);
    const [error] = refused.body.errors as Array<{ code: string; message: string }>;
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toContain(
      'declara un neto de 0.0000 y caja y bancos se movió -300.0000 en el mayor, una diferencia de 300.0000, y la política `flujo_efectivo_descuadre` dice «bloquear»'
    );

    const june = await getCashFlow(f, 'start_date=2026-06-01&end_date=2026-06-30');
    expect([june.status, dataOf(june).cash.ties]).toEqual([200, true]);

    const august = await getCashFlow(f, 'start_date=2026-08-01&end_date=2026-08-31&compare=prior-period');
    expect(august.status).toBe(200);
    expect(dataOf(august).cash).toMatchObject({ movement: '0.0000', closing_balance: '700.0000', ties: true });
    expect(dataOf(august).comparative!.statement!.cash).toMatchObject(UNTIED);
  });

  it.each(['es-MX', 'en-US'])('bloquear, %s: the command the 422 prints runs as printed and reconciles the same range', async (language) => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'bloquear');
    // A second company of the firm: without --entity the terminal would not know which.
    await crearEntidadHermana(f, `Sister ${language}`);
    const refused = await getCashFlow(f, 'start_date=2026-7-1&end_date=2026-7-31', language);
    expect(refused.status).toBe(422);
    const command = /`(mnemosine cashflow reconcile [^`]*)`/.exec(messageOf(refused).message)?.[1];
    expect(command).toBe(`mnemosine cashflow reconcile --entity ${f.entityId} --since 2026-07-01 --until 2026-07-31 --method indirect --show-candidates`);

    const run = typed(f, command!);
    // 4 is the verdict under `bloquear`; 2 would be the refusal for lack of a period.
    expect(run.status, `${run.out}\n${run.err}`).toBe(4);
    expect(run.err).toContain('2026-07-01 → 2026-07-31');
    expect(run.err).toContain('declares a net of 0.0000 and cash and banks moved -300.0000 in the ledger. Residue of 300.0000');
    expect(run.out).toContain('1998');
  });

  // [locale, the residue said, the account without a section said, what only a net that ties may say]
  const SAID: ReadonlyArray<[string, string, string, string]> = [
    ['es-MX', 'Residuo de 300.0000', 'sin caer en ninguna sección: al menos una sección del estado no se sostiene', 'el neto ata'],
    ['en-US', 'Residue of 300.0000', 'without falling in any section: at least one section of the statement does not hold', 'the net ties'],
  ];
  it.each(SAID)('the panel says directo and the indirect one is asked for, %s: the command of the 422 and the one `generate` prints keep it', async (locale, residue, unplaced, tied) => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'bloquear');
    await answer(f, 'flujo_efectivo_metodo', 'directo');
    try {
      const refused = await getCashFlow(f, `${JULY}&method=indirect`, locale);
      expect(refused.status).toBe(422);
      const generated = typed(f, `mnemosine cashflow generate --entity ${f.entityId} --since 2026-07-01 --until 2026-07-31 --method indirect`, locale);
      expect(generated.status, generated.err).toBe(4);
      const commands = [messageOf(refused).message, generated.err].map((said) => /`(mnemosine cashflow reconcile [^`]*)`/.exec(said)?.[1]);
      expect(commands[0]).toContain('--method indirect');
      expect(commands[1]).toBe(commands[0]);

      const run = typed(f, commands[0]!, locale);
      expect(run.status, `${run.out}\n${run.err}`).toBe(4);
      expect(run.err).toContain(residue);
      expect(run.err).toContain(unplaced);
      expect(run.err).not.toContain(tied);
      expect(run.out).toContain('1998');
      // The other command it prints, to see the accounts by name, keeps the method too.
      expect(run.err).toContain(`mnemosine cashflow generate --entity ${f.entityId} --since 2026-07-01 --until 2026-07-31 --method indirect`);
    } finally {
      enterTenant(f.tenantId);
      await answer(f, 'flujo_efectivo_metodo', 'indirecto');
    }
  });

  it.each([
    ['2026-07-31', '2026-07-01'], ['2026-7-31', '2026-7-1'], ['2026-07-31', '2026-7-1'], ['2026-7-31', '2026-07-01'],
  ])('%s to %s ends before it starts: 422, with the two days as the calendar writes them', async (start, end) => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'avisar');
    const reversed = await getCashFlow(f, `start_date=${start}&end_date=${end}`);
    expect(reversed.status).toBe(422);
    expect(messageOf(reversed).message).toBe('El periodo termina (2026-07-01) antes de empezar (2026-07-31).');
  });

  it('2026-7-1 to 2026-10-31 is a 200, and the same document as with zeros, the compared statement included', async () => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'avisar');
    const unpadded = await getCashFlow(f, 'start_date=2026-7-1&end_date=2026-10-31&compare=prior-period');
    expect(unpadded.status).toBe(200);
    expect(dataOf(unpadded)).toMatchObject({ start_date: '2026-07-01', end_date: '2026-10-31', cash: UNTIED });
    const padded = await getCashFlow(f, 'start_date=2026-07-01&end_date=2026-10-31&compare=prior-period');
    expect(dataOf(unpadded)).toEqual(dataOf(padded));
  });

  it.each([
    ['start_date=2026-2-30&end_date=2026-03-31', 'start_date', '2026-2-30'],
    ['start_date=2026-07-01&end_date=2026-07-311', 'end_date', '2026-07-311'],
    ['start_date=2026-07-01&start_date=2026-07-02&end_date=2026-07-31', 'start_date', '2026-07-01,2026-07-02'],
    ['start_date=2026-07-01T12:00:00Z&start_date=2026-08-01&end_date=2026-07-31', 'start_date', '2026-07-01T12:00:00Z,2026-08-01'],
    ['start_date=2026-07-01&end_date=2026-07-31T12:00:00Z&end_date=2026-08-31T12:00:00Z', 'end_date', '2026-07-31T12:00:00Z,2026-08-31T12:00:00Z'],
    ['start_date=2026-07-01T12:00:00Z,2026-08-01&end_date=2026-07-31', 'start_date', '2026-07-01T12:00:00Z,2026-08-01'],
  ])('%s: a 422 that names the date', async (range, field, value) => {
    const r = await getCashFlow(f, range);
    expect(r.status).toBe(422);
    expect(messageOf(r)).toMatchObject({ field, message: `"${value}" no es un día del calendario. Escribe la fecha como AAAA-MM-DD.` });
  });

  it('one date with its time is that day: a 200, as without it', async () => {
    enterTenant(f.tenantId);
    await answer(f, 'flujo_efectivo_descuadre', 'avisar');
    const timed = await getCashFlow(f, 'start_date=2026-07-01T12:00:00Z&end_date=2026-07-31T23:30:00-06:00');
    expect(timed.status).toBe(200);
    expect(dataOf(timed)).toEqual(dataOf(await getCashFlow(f, JULY)));
  });

  it('a method given twice is a 422, not an error of the server', async () => {
    expect((await getCashFlow(f, `${JULY}&method=indirect&method=direct`)).status).toBe(422);
  });

  it('the terminal refuses the reversed range too, where it used to print an empty statement that ties', () => {
    const run = typed(f, `mnemosine cashflow generate --entity ${f.entityId} --since 2026-07-31 --until 2026-07-01`);
    expect(run.status, `${run.out}\n${run.err}`).not.toBe(0);
    expect(run.err).toContain('The period ends (2026-07-01) before it starts (2026-07-31).');
    expect(run.out).not.toContain('Net change in cash');
  });
});

// Two sets of cash by the panel's criterion. 300.00 leave the till 1199, which is cash by its subtype and hangs
// from no role, to an account with no section: by «subtipo» cash moved -300.00, and by «rol» it moved nothing.
describe('the panel answers otherwise, or not at all, once the statement is built', () => {
  let f: Fixture;
  const JULY = 'start_date=2026-07-01&end_date=2026-07-31';
  const AUGUST = 'start_date=2026-08-01&end_date=2026-08-31&compare=prior-period';
  const GONE = new Error('the panel does not answer now');

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1301 two readings');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    const account = (code: string, subtype: string | null, fsCategory: string | null) => createAccount({
      code, name: `Imported ${code}`, account_type: 'asset', account_subtype: subtype, fs_category: fsCategory,
      entity_id: f.entityId, normal_balance: 'debit', created_by: f.userId,
    } as unknown as Parameters<typeof createAccount>[0]);
    const till = await account('1199', 'cash', 'current_assets');
    const unplaced = await account('1998', null, null);
    await post(f, '2026-06-10', till.id, f.cuentas['3100'], '1000.0000');
    await post(f, '2026-07-10', unplaced.id, till.id, '300.0000');
  });
  afterEach(() => { panel.readings = {}; });

  /** The tie answers to the policy its statement carries, and measures the accounts it lists. */
  const holds = (s: Statement) => {
    expect(s.cash.policy.value).toBe(s.policies.descuadre);
    const byTill = s.cash_accounts.some((a) => a.code === '1199');
    expect(s.cash.movement).toBe(byTill ? '-300.0000' : '0.0000');
    expect(s).not.toHaveProperty('cash_basis');
    for (const a of s.cash_accounts) expect(Object.keys(a).sort()).toEqual(['code', 'id', 'name']);
  };

  it.each([['fails', GONE], ['says avisar', 'avisar']] as const)('bloquear, and the next reading of it %s: still a 422', async (_, next) => {
    panel.readings = { flujo_efectivo_cuentas_de_efectivo: Array(4).fill('subtipo'), flujo_efectivo_descuadre: ['bloquear', next] };
    const r = await getCashFlow(f, JULY);
    expect(r.status).toBe(422);
    expect(messageOf(r).message).toContain('una diferencia de 300.0000, y la política `flujo_efectivo_descuadre` dice «bloquear»');
  });

  it.each([['fails', GONE], ['says rol', 'rol']] as const)('subtipo, and the next reading of it %s: the accounts published are the ones measured', async (_, next) => {
    panel.readings = { flujo_efectivo_cuentas_de_efectivo: ['subtipo', next] };
    const r = await getCashFlow(f, JULY);
    expect(r.status).toBe(200);
    holds(dataOf(r));
    expect(dataOf(r).cash_accounts.map((a) => a.code)).toEqual(['1199']);
    expect(dataOf(r).cash).toMatchObject({ movement: '-300.0000', statement_movement: '0.0000', difference: '300.0000', ties: false });
  });

  it.each([['fails', GONE], ['says otherwise', 'other']] as const)('the compared statement holds to its own reading too, when a later one %s', async (_, next) => {
    // The last reading differs, whichever of the two statements and their ties makes it.
    for (const turn of [2, 3, 4]) {
      const readings = (value: string, other: string) => [...Array(turn - 1).fill(value), next === 'other' ? other : next] as Array<string | Error>;
      panel.readings = { flujo_efectivo_cuentas_de_efectivo: readings('subtipo', 'rol'), flujo_efectivo_descuadre: readings('silencio', 'bloquear') };
      const r = await getCashFlow(f, AUGUST);
      expect(r.status).toBe(200);
      const { comparative, ...asked } = dataOf(r);
      expect(asked.cash_accounts.map((a) => a.code)).toEqual(['1199']);
      expect(asked.cash).toMatchObject({ movement: '0.0000', closing_balance: '700.0000', ties: true, policy: { value: 'silencio' } });
      holds(comparative!.statement!);
    }
  });
});

// By hand. A close typed against the bank: 300.00 to it, from sales. The statement leaves the close out and
// declares 0.00; the ledger counts it and moved 300.00. Every account of the statement has its section all the same.
describe('a closing entry typed by hand that moves the bank', () => {
  let f: Fixture;
  let unplaced: string;
  const JULY = 'start_date=2026-07-01&end_date=2026-07-31';
  const AUGUST = 'start_date=2026-08-01&end_date=2026-08-31&compare=prior-period';
  const LEFT_OUT = { statement_movement: '0.0000', movement: '300.0000', difference: '-300.0000', ties: false };

  beforeEach(async () => {
    f = await crearInquilino('MNE-001-1301 close against the bank');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    unplaced = (await createAccount({
      code: '1996', name: 'Imported 1996', account_type: 'asset', account_subtype: null, fs_category: null,
      entity_id: f.entityId, normal_balance: 'debit', created_by: f.userId,
    } as unknown as Parameters<typeof createAccount>[0])).id;
    await post(f, '2026-07-10', f.cuentas['1111'], f.cuentas['4100'], '300.0000', JournalEntryType.CLOSING);
  });

  const untied = (s: Statement) => {
    expect(s.cash).toMatchObject(LEFT_OUT);
    expect(s.self_check).toMatchObject({ all_classified: true, ties: false, closing_cash_movement: '300.0000', unclassified_total: '0.0000' });
    expect(s.self_check.note).toContain('does not tie to the cash of the ledger');
    expect(s.self_check.note).toContain('300.0000 on cash');
    expect(s.self_check.note).not.toContain('by construction');
  };

  it('avisar: a 200 whose two answers about the tie are the same, no', async () => {
    const r = await getCashFlow(f, JULY);
    expect(r.status).toBe(200);
    untied(dataOf(r));
  });

  it('bloquear: a 422 for its month, and said in the compared statement of the next one', async () => {
    await answer(f, 'flujo_efectivo_descuadre', 'bloquear');
    const refused = await getCashFlow(f, JULY);
    expect(refused.status).toBe(422);
    expect(messageOf(refused).message).toContain('declara un neto de 0.0000 y caja y bancos se movió 300.0000 en el mayor, una diferencia de -300.0000');
    const august = await getCashFlow(f, AUGUST);
    expect(august.status).toBe(200);
    expect(dataOf(august)).toMatchObject({ cash: { ties: true }, self_check: { all_classified: true, ties: true, closing_cash_movement: '0.0000' } });
    untied(dataOf(august).comparative!.statement!);
  });

  it('with 300.00 to an account with no section the two amounts cancel: it ties, and says why that is no comfort', async () => {
    await post(f, '2026-07-11', unplaced, f.cuentas['1111'], '300.0000');
    const s = dataOf(await getCashFlow(f, JULY));
    expect(s.cash).toMatchObject({ movement: '0.0000', difference: '0.0000', ties: true });
    expect(s.self_check).toMatchObject({ all_classified: false, ties: true, closing_cash_movement: '300.0000', unclassified_total: '-300.0000' });
    expect(s.self_check.note).toContain('1996');
    expect(s.self_check.note).toContain('the two amounts cancel out');
  });

  it('with 40.00 to an account with no section neither fact hides the other', async () => {
    await post(f, '2026-07-11', unplaced, f.cuentas['1111'], '40.0000');
    const s = dataOf(await getCashFlow(f, JULY));
    expect(s.cash).toMatchObject({ statement_movement: '0.0000', movement: '260.0000', difference: '-260.0000', ties: false });
    expect(s.self_check).toMatchObject({ all_classified: false, ties: false, closing_cash_movement: '300.0000', unclassified_total: '-40.0000' });
  });
});

// By hand. Sales of 50,000.00 to the bank, their close to capital, and an ordinary entry of 10,000.00 between the
// same two accounts, which moved no cash and is disclosed. Then both are reversed, and the reversals, three times.
describe('a reversal can be reversed: the whole chain of a close is of the close, and the chain of an ordinary entry is not', () => {
  it('from none to three reversals, under the three answers of informes_asientos_de_cierre', async () => {
    const f = await crearInquilino('MNE-001-1301 chain of reversals');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    await post(f, '2026-03-10', f.cuentas['1111'], f.cuentas['4100'], '50000.0000');
    const close = [(await post(f, '2026-03-31', f.cuentas['4100'], f.cuentas['3100'], '50000.0000', JournalEntryType.CLOSING)).id];
    const ordinary = [(await post(f, '2026-03-20', f.cuentas['4100'], f.cuentas['3100'], '10000.0000')).id];
    for (let reversals = 0; reversals <= 3; reversals += 1) {
      if (reversals > 0) {
        for (const chain of [close, ordinary]) {
          chain.push((await reverseJournalEntry(chain[chain.length - 1], f.userId, { reason: 'chain', reversalDate: '2026-03-31' })).id);
        }
      }
      // An even number of reversals leaves the first entry standing; an odd one undoes it.
      const stands = reversals % 2 === 0;
      const sales = stands ? '40000.0000' : '50000.0000';
      for (const [value, net] of [
        ['estado_sin_cierre_balanza_con_cierre', sales], ['excluir_siempre', sales],
        ['incluir_siempre_y_advertir', stands ? '-10000.0000' : '50000.0000'],
      ]) {
        enterTenant(f.tenantId);
        await answer(f, 'informes_asientos_de_cierre', value);
        const at = `${reversals} reversals, ${value}`;
        const s = dataOf(await getCashFlow(f, 'start_date=2026-03-01&end_date=2026-03-31'));
        expect([at, s.non_cash_transactions.map((x) => x.entry_id).sort()]).toEqual([at, [...ordinary].sort()]);
        expect([at, s.closing!.entries]).toEqual([at, close.length]);
        expect([at, s.cash.movement, s.cash.ties, s.self_check.ties]).toEqual([at, '50000.0000', true, true]);
        enterTenant(f.tenantId);
        const income = await getIncomeStatement(f.entityId, { startDate: '2026-03-01', endDate: '2026-03-31' });
        expect([at, income.net_income, income.closing!.entries]).toEqual([at, net, close.length]);
      }
    }
  });

  it('a link to the close of another company of the firm is not of this one', async () => {
    const f = await crearInquilino('MNE-001-1301 chain across companies');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    const sister = await crearEntidadHermana(f, 'Sister of the chain');
    const foreign = await post(sister, '2026-03-31', sister.cuentas['4100'], sister.cuentas['3100'], '500.0000', JournalEntryType.CLOSING);
    const own = await post(f, '2026-03-20', f.cuentas['3100'], f.cuentas['4100'], '500.0000', JournalEntryType.REVERSING, foreign.id);
    const s = dataOf(await getCashFlow(f, 'start_date=2026-03-01&end_date=2026-03-31'));
    expect(s.non_cash_transactions.map((x) => x.entry_id)).toEqual([own.id]);
    expect(s.closing).toBeUndefined();
  });
});

describe('another session posts between the statement and the movement of the bank', () => {
  let f: Fixture;
  let sales: string;
  let unplaced: string;
  const JULY = 'start_date=2026-07-01&end_date=2026-07-31';

  // A firm for each case: none finds what another left, and any of them runs alone.
  beforeEach(async () => {
    f = await crearInquilino('MNE-001-1301 in between');
    enterTenant(f.tenantId);
    await seedPolicies({ tenantId: f.tenantId });
    await answer(f, 'flujo_efectivo_descuadre', 'bloquear');
    await answer(f, 'flujo_efectivo_sin_clasificar', 'avisar');
    sales = f.cuentas['4100'];
    unplaced = (await createAccount({
      code: '1997', name: 'Imported 1997', account_type: 'asset', account_subtype: null, fs_category: null,
      entity_id: f.entityId, normal_balance: 'debit', created_by: f.userId,
    } as unknown as Parameters<typeof createAccount>[0])).id;
    await post(f, '2026-06-10', f.cuentas['1111'], f.cuentas['3100'], '1000.0000');
  });
  afterEach(() => { door.turn = 0; });

  /** `read`, with a cash sale of `amount` committed by another session just before the bank is measured for the `turn`-th time. */
  async function withASaleInside<T>(turn: number, date: string, amount: string, read: () => Promise<T>): Promise<T> {
    let arrive!: () => void;
    let leave!: () => void;
    const arrived = new Promise<void>((ok) => { arrive = ok; });
    const posted = new Promise<void>((ok) => { leave = ok; });
    door.turn = turn;
    door.wait = async () => { arrive(); await posted; };
    // Started here and not from inside the read: it is another session, with its own connection.
    const sale = arrived.then(() => post(f, date, f.cuentas['1111'], sales, amount)).finally(leave);
    const answered = await read();
    await sale;
    return answered;
  }

  it('a sale alone is in both sides or in none: a 200 that ties, and the next reading holds it', async () => {
    const during = await withASaleInside(1, '2026-07-05', '300.0000', () => getCashFlow(f, JULY));
    expect(during.status).toBe(200);
    expect(dataOf(during)).toMatchObject({ net_income: '0.0000', cash: { movement: '0.0000', difference: '0.0000', ties: true } });
    expect(dataOf(await getCashFlow(f, JULY))).toMatchObject({ net_income: '300.0000', cash: { movement: '300.0000', ties: true } });
  });

  it('the compared statement too: the sale is of its month and comes before its own bank is measured', async () => {
    await post(f, '2026-07-05', f.cuentas['1111'], sales, '300.0000');
    const during = await withASaleInside(2, '2026-07-06', '40.0000', () => getCashFlow(f, 'start_date=2026-08-01&end_date=2026-08-31&compare=prior-period'));
    expect(during.status).toBe(200);
    expect(dataOf(during).comparative!.statement).toMatchObject({ net_income: '300.0000', cash: { movement: '300.0000', ties: true } });
    expect(dataOf(await getCashFlow(f, JULY))).toMatchObject({ net_income: '340.0000', cash: { movement: '340.0000', ties: true } });
  });

  it('the ties between the statements read one ledger as well', async () => {
    const ties = await withASaleInside(1, '2026-07-07', '50.0000', () => getStatementTies(f.entityId, YEAR));
    expect(ties.map((x) => [x.tie, x.status])).toEqual(ties.map((x) => [x.tie, 'ties']));
  });

  it('a read that fails inside leaves the others, still of the same ledger; and nothing can be written there', async () => {
    const count = async () => Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n);
    const [first, second] = await withASaleInside(0, '2026-07-08', '1.0000', () => withReadSnapshot(async () => {
      const before = await count();
      await expect(query('SELECT no_such_column FROM journal_entries')).rejects.toMatchObject({ code: '42703' });
      await door.wait();
      return [before, await count()];
    }));
    expect(second).toBe(first);
    expect(await count()).toBe(first + 1);
    await expect(withReadSnapshot(() => query('UPDATE accounts SET name = name WHERE id = $1', [unplaced]))).rejects.toMatchObject({ code: '25006' });
  });

  it('a panel answer nobody knows, in the first of its four reads: nothing of the report runs after its ROLLBACK, on a connection the next operation takes at once', async () => {
    const key = 'flujo_efectivo_metodo';
    const answer = (value: string) => query(
      `UPDATE policy_decisions SET resolved_value = $3 WHERE tenant_id = $1 AND entity_id = $2 AND key = $4`,
      [f.tenantId, f.entityId, value, key]
    );
    const cashFlow = await import('../../src/services/reporting/cash-flow-service.js');
    // The panel is read as this firm: the last one entered is of another case.
    enterTenant(f.tenantId);
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, 'indirecto', f.userId);
    expect((await answer('a method nobody knows')).rowCount).toBe(1);
    const log: string[] = [];
    const real = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function spied(this: pg.Client, ...args: unknown[]) {
      const said = String((args[0] as { text?: string }).text ?? args[0]);
      const inside = (this as unknown as { processID: number }).processID;
      log.push(`${inside} ${said.split(/\s+/).slice(0, 2).join(' ')}`);
      return (real as (...a: unknown[]) => unknown).apply(this, args) as never;
    });
    try {
      await expect(withReadSnapshot(() => cashFlow.politicasDeFlujo(f.entityId))).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
      const next = Number((await query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await new Promise((ok) => setTimeout(ok, 200));
      const own = log.filter((l) => l.startsWith(`${next} `)).map((l) => l.slice(`${next} `.length));
      expect(own.filter((l) => l === 'ROLLBACK')).toHaveLength(1);
      // The same connection, and the next operation is all it runs from then on.
      expect(own.slice(own.lastIndexOf('ROLLBACK') + 1).filter((l) => !/^(BEGIN|COMMIT|SELECT set_config)/.test(l))).toEqual(['SELECT pg_backend_pid()']);
    } finally {
      spy.mockRestore();
      await answer('indirecto');
    }
  });

  it('300.00 to an account with no section are refused before the sale, during it and after it: it hides nothing', async () => {
    await post(f, '2026-07-20', unplaced, f.cuentas['1111'], '300.0000');
    expect((await getCashFlow(f, JULY)).status).toBe(422);
    const during = await withASaleInside(1, '2026-07-21', '300.0000', () => getCashFlow(f, JULY));
    expect(during.status).toBe(422);
    expect(messageOf(during).message).toContain('300.0000');
    expect((await getCashFlow(f, JULY)).status).toBe(422);
  });
});
