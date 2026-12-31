/**
 * MNE-001-733 (#1369), src/services/accruals: what the two monthly runs refuse,
 * what they say of each worker or schedule they could not run, and the note on
 * the PTU are keys of the catalogue.
 *
 * Each site is driven here with synthetic rows. Its Spanish is compared with
 * `tests/fixtures/accruals/run-texts-es.json`, recorded by this same spec on
 * the code before the change.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => 'ten-1'),
}));
vi.mock('../../../src/services/policy/policy-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/policy/policy-service.js')>()),
  getPolicy: vi.fn(),
  getPolicyNumber: vi.fn(() => Promise.resolve(15)),
  exigirPisoLegal: vi.fn((_key: string, value: string) => Promise.resolve(value)),
}));
vi.mock('../../../src/services/accounting/posting.js', () => ({
  createJournalEntry: vi.fn(() => Promise.resolve({ id: 'je-1' })),
  attestEntryAsync: vi.fn(),
}));

import { query, withTransaction } from '../../../src/database/connection.js';
import { createJournalEntry } from '../../../src/services/accounting/posting.js';
import { runMonthlyAmortization } from '../../../src/services/accruals/amortization-run.js';
import {
  calcularProvisionMensual,
  mesDeCalendario,
  type EntradaProvisionMensual,
} from '../../../src/services/accruals/provisions-math.js';
import {
  cuentasDeProvisiones,
  declararPtu,
  planMonthlyProvisions,
  runMonthlyProvisions,
} from '../../../src/services/accruals/provisions-run.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { criteriosDeAnticipo, type PrepaidKind } from '../../../src/services/accruals/prepaid-service.js';
import { refusal, said, textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

type Rows = ReadonlyArray<Record<string, unknown>>;

const PANEL: Record<string, string> = {
  provision_base_salarial: 'nominal',
  devengo_vacaciones: 'proporcional',
  provision_ptu_mensual: 'no',
  prima_vacacional_pct: '0.25',
  dias_aguinaldo: '15',
  vacation_days_schedule: 'lft_art_76',
  daily_salary_divisor: '360',
};
const PERIOD = {
  id: 'p-7', period_name: 'July 2026', period_number: 7, period_type: 'regular', status: 'open',
  start_date: new Date(2026, 6, 1), end_date: new Date(2026, 6, 31),
};
const WORKER = {
  id: 'w-1', employee_number: 'E-1', nombre: 'Ana Ruiz', hire_date: new Date(2024, 0, 1), termination_date: null,
  status: 'active', annual_salary: '360000', sbc: null,
};
const SCHEDULE = {
  id: 'pe-1', description: 'Policy 77', total_amount: '1200', coverage_start_date: new Date(2026, 6, 1),
  coverage_end_date: new Date(2026, 6, 31), amortization_convention: 'meses_completos', posted_to_date: '0',
  expense_account_id: 'a-6100', prepaid_account_id: 'a-1160',
};
const ROLES = ['provision_prestaciones_gasto', 'provision_aguinaldo', 'provision_vacaciones', 'provision_prima_vacacional'];

/** The books of one month; `lost` names the statement of the transaction that touches no row. */
interface Books {
  period?: Partial<typeof PERIOD>;
  workers?: Rows;
  schedules?: Rows;
  roles?: readonly string[];
  policy?: Record<string, string>;
  lost?: string;
}

function books(b: Books = {}): void {
  const answers: ReadonlyArray<readonly [fragment: string, rows: Rows]> = [
    // Before the periods: this query names them too (MNE-001-1433).
    ['WITH RECURSIVE own', []],
    ['AS posted_to_date', b.schedules ?? []],
    ['FROM fiscal_periods', [{ ...PERIOD, ...b.period }]],
    ['FROM account_roles', (b.roles ?? []).map((role) => ({ role, account_id: `a-${role}` }))],
    ['FROM employees e', b.workers ?? []],
  ];
  const answer = (sql: string) => {
    const rows = answers.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
    return Promise.resolve({ rows, rowCount: rows.length });
  };
  (query as unknown as Mock).mockImplementation(answer);
  (withTransaction as unknown as Mock).mockImplementation((fn: (c: unknown) => unknown) =>
    fn({
      query: (sql: string) => Promise.resolve({ rows: [], rowCount: b.lost !== undefined && sql.includes(b.lost) ? 0 : 1 }),
    })
  );
  (getPolicy as unknown as Mock).mockImplementation((_ctx: unknown, key: string) =>
    Promise.resolve({ value: { ...PANEL, ...b.policy }[key] ?? 'meses_completos', defined: true })
  );
}

const invalid = (act: () => unknown): Promise<Said> => refusal(act, 'VALIDATION_ERROR', 422);
const plan = (b: Books): Promise<Said> => {
  books(b);
  return invalid(() => planMonthlyProvisions('ent-1', 'p-7'));
};
const workerError = async (worker: Record<string, unknown>): Promise<Said> => {
  books({ workers: [{ ...WORKER, ...worker }] });
  return said((await planMonthlyProvisions('ent-1', 'p-7')).errors);
};
const scheduleError = async (b: Books, kind: PrepaidKind = 'prepaid_expense'): Promise<Said> => {
  books({ schedules: [{ ...SCHEDULE, kind }], ...b });
  return said((await runMonthlyAmortization('ent-1', 'p-7', 'usr-1', kind)).errors);
};

const MONTH: EntradaProvisionMensual = {
  fecha_alta: '2024-01-01', periodo: { inicio: '2026-07-01', fin: '2026-07-31' }, salario_diario: '1000',
  dias_aguinaldo_por_anio: 15, prima_vacacional_pct: '0.25',
};
const accrual = (over: Record<string, unknown>) =>
  invalid(() => calcularProvisionMensual({ ...MONTH, ...over } as EntradaProvisionMensual));

const SITES: readonly Site[] = [
  ['a month that is not a month', () => invalid(() => mesDeCalendario(2026, 13))],
  ['an amount that is not a number', () => accrual({ salario_diario: 'mil' })],
  ['an amount that is not finite', () => accrual({ sbc: 'Infinity' })],
  ['an amount below zero', () => accrual({ prima_vacacional_pct: '-0.25' })],
  ['a salary base nobody declares', () => accrual({ base_salarial: 'neto' })],
  ['a vacation convention nobody declares', () => accrual({ convencion_vacaciones: 'a_ojo' })],
  ['a leave before the hire', () => accrual({ fecha_baja: '2023-12-31' })],
  ['a period that ends before it starts', () => accrual({ periodo: { inicio: '2026-07-31', fin: '2026-07-01' } })],
  ['a period over two years', () => accrual({ periodo: { inicio: '2026-12-15', fin: '2027-01-15' } })],
  ['no salary at all', () => accrual({ salario_diario: undefined })],
  ['one role without its account', () => {
    books({ roles: ROLES.filter((r) => r !== 'provision_vacaciones') });
    return invalid(() => cuentasDeProvisiones('ent-1'));
  }],
  ['no role with its account', () => {
    books();
    return invalid(() => cuentasDeProvisiones('ent-1'));
  }],
  ['the salary base of the panel', () => plan({ policy: { provision_base_salarial: 'neto' } })],
  ['the vacation convention of the panel', () => plan({ policy: { devengo_vacaciones: 'a_ojo' } })],
  ['a period of adjustments', () => plan({ period: { period_name: 'Period 13', period_type: 'adjustment' } })],
  ['a closed period', () => plan({ period: { status: 'hard_close' } })],
  ['a worker who left on no date', () => workerError({ status: 'terminated' })],
  ['a worker without a salary', () => workerError({ annual_salary: null })],
  ['a worker hired after leaving', () => workerError({ termination_date: new Date(2023, 11, 31) })],
  ['a worker of another entity', () => {
    books({ workers: [WORKER], roles: ROLES, lost: 'INSERT INTO benefit_provision_schedules' });
    return invalid(() => runMonthlyProvisions('ent-1', 'p-7', 'usr-1'));
  }],
  ['the PTU with the panel on', () => Promise.resolve(said(declararPtu('si').nota))],
  ['the PTU with the panel off', () => Promise.resolve(said(declararPtu('no').nota))],
  ['a schedule with a convention nobody declares', () =>
    scheduleError({ schedules: [{ ...SCHEDULE, amortization_convention: 'a_ojo' }] })],
  ['a schedule cancelled meanwhile', () => scheduleError({ lost: 'INSERT INTO prepaid_amortization_schedules' })],
  ['a schedule whose card was not written', () => scheduleError({ lost: 'UPDATE prepaid_expenses' })],
  ['a deferred revenue cancelled meanwhile', () =>
    scheduleError({ lost: 'INSERT INTO prepaid_amortization_schedules' }, 'deferred_revenue')],
];

beforeEach(() => books());

textsByKey('MNE-001-733', '../../fixtures/accruals/run-texts-es.json', SITES);

describe('MNE-001-733 · the convention of deferred revenue', () => {
  it('names the two commands in the language of the reader; the Spanish keeps the frame it had, in English', async () => {
    books({ policy: { deferred_revenue_recognition_convention: 'a_ojo' } });
    const frame = 'The policy `deferred_revenue_recognition_convention` is "a_ojo", none of proporcional_dias, meses_completos. Correct it with ';
    expect(await invalid(() => criteriosDeAnticipo('ten-1', 'ent-1', 'deferred_revenue'))).toEqual({
      en: `${frame}\`mnemosine pending reopen deferred_revenue_recognition_convention\` (if it was already defined) and then \`mnemosine pending define deferred_revenue_recognition_convention\` before creating the schedule.`,
      es: `${frame}\`mnemosine pending reopen deferred_revenue_recognition_convention\` (si ya estaba definida) y luego \`mnemosine pending define deferred_revenue_recognition_convention\` before creating the schedule.`,
    });
  });
});

describe('MNE-001-733 · an error the run did not write itself', () => {
  it('keeps its own words inside the frame of the worker', async () => {
    books({ schedules: [SCHEDULE] });
    (withTransaction as unknown as Mock).mockRejectedValue(new Error('connection lost'));
    const { errors } = await runMonthlyAmortization('ent-1', 'p-7', 'usr-1');
    expect(said(errors)).toEqual({
      en: 'Prepaid expense Policy 77: connection lost',
      es: 'Anticipo Policy 77: connection lost',
    });
  });
});

describe('MNE-001-1433 · the period each run books its entry into', () => {
  it('is the month it was asked for, by its id: the date alone picks any open period that shares the day', async () => {
    const booked = vi.mocked(createJournalEntry);
    booked.mockClear();
    books({ workers: [WORKER], roles: ROLES });
    await runMonthlyProvisions('ent-1', 'p-7', 'usr-1');
    for (const kind of ['prepaid_expense', 'deferred_revenue'] as const) {
      books({ schedules: [{ ...SCHEDULE, kind }] });
      await runMonthlyAmortization('ent-1', 'p-7', 'usr-1', kind);
    }
    expect(booked.mock.calls.map((call) => call[6])).toMatchObject([
      { sourceType: 'benefit_provision', fiscalPeriodId: 'p-7' },
      { sourceType: 'prepaid_amortization', fiscalPeriodId: 'p-7' },
      { sourceType: 'deferred_revenue_recognition', fiscalPeriodId: 'p-7' },
    ]);
  });
});
