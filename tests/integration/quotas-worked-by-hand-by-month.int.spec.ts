import { describe, it, expect, beforeAll } from 'vitest';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { seedPayrollAccountMapping } from '../../src/services/payroll/common/payroll-account-mapping-seed.js';
import { approvePayRun, calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { postPayRunToGL } from '../../src/services/payroll/common/gl-posting-service.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';

// ============================================================
// MNE-001-1434 (#329), against Postgres: two months of a firm that pays by the
// week and by the fortnight, cut in the month or across it, WORKED BY HAND. The days of each
// worker were counted on the calendar and typed below; the quota of a day is
// worked here from the rates of the law, and nothing of the product computes
// what is expected. The paychecks, the liability, the two quota sheets and the
// entries are compared with it, provisioning by run and by month.
//
// Rates of 2026, % of the SBC unless said (LSS arts. 25, 106, 107, 147, 168, 211;
// INFONAVIT law art. 29): UMA 117.31, cap 25 UMA = 2,932.75.
//   worker:   0.40 of the excess over 3 UMA; 0.25 + 0.375 + 0.625 + 1.125.
//   employer: 20.40 of the UMA; 1.10 of the excess; 0.70 + 1.05 + 1.75 + 1.00 + 2.00;
//             work risk 0.54355 (class I, synthetic); old age 6.026 with an SBC from
//             2.51 to 3.00 UMA (333.33 is 2.84) and 7.513 from 4.01 UMA.
//   A day of a leave the IMSS certified owes the 2.00 of retirement and INFONAVIT's 5.
// A credit of 2,000.00 a month: (2 x 2,000.00 + 15.00) / 61 days of September and October.
// ============================================================

apartarCatalogos('mx_isn_tasas_estatales');

const UMA = new Decimal('117.31');
const OLD_AGE: Record<string, string> = { '333.33': '6.026', '524.65': '7.513', '777.77': '7.513', '3500': '7.513' };
const sum = (values: Decimal.Value[]): Decimal => values.reduce<Decimal>((a, v) => a.plus(v), new Decimal(0));
const cents = (v: Decimal.Value): string => new Decimal(v).toFixed(2, Decimal.ROUND_HALF_UP);

type Part = 'worker' | 'employer' | 'housing' | 'credit';
const PARTS: Part[] = ['worker', 'employer', 'housing', 'credit'];

/** The quota of `days` contributed and `leave` days on a certified leave, not rounded. */
function byHand(w: Worker, days: number, leave: number): Record<Part, Decimal> {
  const base = Decimal.min(w.sbc, UMA.times(25));
  const excess = Decimal.max(0, base.minus(UMA.times(3)));
  const percent = (of: Decimal, rate: Decimal.Value) => of.times(rate).div(100);
  const workerDay = percent(excess, '0.40').plus(percent(base, '2.375'));
  const employerDay = sum([
    percent(UMA, '20.40'), percent(excess, '1.10'), percent(base, sum(['0.70', '1.05', '1.75', '1.00', '2.00', '0.54355', OLD_AGE[w.sbc]])),
  ]);
  return {
    worker: workerDay.times(days),
    employer: employerDay.times(days).plus(percent(base, 2).times(leave)),
    housing: percent(base, 5).times(days + leave),
    credit: w.credit ? new Decimal(4015).div(61).times(days + leave) : new Decimal(0),
  };
}

/** Days of one paycheck, by month: contributed and on a certified leave. */
type Days = { sep?: [number, number?]; oct?: [number, number?] };
type Period = 'F1' | 'F2' | 'F3' | 'F4' | 'W1' | 'W2' | 'X1';
interface Worker {
  is: string; sbc: string; hired?: string; left?: string; credit?: true;
  leave?: { period: Period; from: string; days: number; certified: boolean };
  paid: Partial<Record<Period, Days>>;
}

/** Frequency, first and last day; X1 is a fortnight across the two months, of a schedule of its own. */
const PERIODS: Record<Period, [string, string, string]> = {
  F1: ['quincenal', '2026-09-01', '2026-09-15'], F2: ['quincenal', '2026-09-16', '2026-09-30'],
  F3: ['quincenal', '2026-10-01', '2026-10-15'], F4: ['quincenal', '2026-10-16', '2026-10-31'],
  W1: ['weekly', '2026-09-21', '2026-09-27'], W2: ['weekly', '2026-09-28', '2026-10-04'],
  X1: ['quincenal', '2026-09-21', '2026-10-05'],
};

const WORKERS: Worker[] = [
  { is: 'by the fortnight, both months whole', sbc: '524.65', paid: { F1: { sep: [15] }, F2: { sep: [15] }, F3: { oct: [15] }, F4: { oct: [16] } } },
  { is: 'joined 10 September, left 20 October', sbc: '333.33', hired: '2026-09-10', left: '2026-10-20',
    paid: { F1: { sep: [6] }, F2: { sep: [15] }, F3: { oct: [15] }, F4: { oct: [5] } } },
  { is: 'joined and left inside one fortnight, over the cap', sbc: '3500', hired: '2026-09-18', left: '2026-09-25', paid: { F2: { sep: [8] } } },
  { is: 'left on the first day of a fortnight, with a credit', sbc: '777.77', left: '2026-09-16', credit: true, paid: { F1: { sep: [15] }, F2: { sep: [1] } } },
  { is: 'three days on a leave the IMSS certified', sbc: '524.65', left: '2026-09-30',
    leave: { period: 'F2', from: '2026-09-18', days: 3, certified: true }, paid: { F1: { sep: [15] }, F2: { sep: [12, 3] } } },
  { is: 'three days on a leave nobody certified: every day is owed', sbc: '333.33', hired: '2026-09-16', left: '2026-09-30',
    leave: { period: 'F2', from: '2026-09-18', days: 3, certified: false }, paid: { F2: { sep: [15] } } },
  { is: 'by the week, across the two months', sbc: '524.65', credit: true, paid: { W1: { sep: [7] }, W2: { sep: [3], oct: [4] } } },
  { is: 'by the week, joined 23 September, left 2 October', sbc: '777.77', hired: '2026-09-23', left: '2026-10-02',
    paid: { W1: { sep: [5] }, W2: { sep: [3], oct: [2] } } },
  // 78.91, 613.21 and 157.40: the odd cents have no half, and one of the months takes the one left.
  { is: 'three days in each month, and an odd cent', sbc: '524.65', left: '2026-10-03', paid: { W1: { sep: [7] }, W2: { sep: [3], oct: [3] } } },
  { is: 'joined in the second month of the week', sbc: '333.33', hired: '2026-10-01', paid: { W2: { oct: [4] } } },
  { is: 'left in the first month of the week', sbc: '524.65', left: '2026-09-28', paid: { W1: { sep: [7] }, W2: { sep: [1] } } },
  { is: 'a certified leave from 30 September to 1 October', sbc: '777.77', leave: { period: 'W2', from: '2026-09-30', days: 2, certified: true },
    paid: { W1: { sep: [7] }, W2: { sep: [2, 1], oct: [3, 1] } } },
  { is: 'by the fortnight, across the two months', sbc: '333.33', paid: { X1: { sep: [10], oct: [5] } } },
  { is: 'by the fortnight across the months, joined 24 September, left 2 October, with a credit', sbc: '524.65', hired: '2026-09-24', left: '2026-10-02', credit: true,
    paid: { X1: { sep: [7], oct: [2] } } },
];

const of = (d: Days, month: 'sep' | 'oct'): [number, number] => [d[month]?.[0] ?? 0, d[month]?.[1] ?? 0];
/** What one paycheck charges: its days times the rate, to the cent once. */
const paycheckByHand = (w: Worker, d: Days): Record<Part, string> => {
  const [[s, sl], [o, ol]] = [of(d, 'sep'), of(d, 'oct')];
  const q = byHand(w, s + o, sl + ol);
  return Object.fromEntries(PARTS.map((p) => [p, cents(q[p])])) as Record<Part, string>;
};
const paidIn = (period: Period) => WORKERS.map((w, n) => ({ w, n })).filter(({ w }) => w.paid[period]);
const SALARY = 9000;

describe.each(['por_corrida', 'mensual_al_cierre'])('MNE-001-1434 · two months of quotas worked by hand, provisioned %s', (mode) => {
  let f: Fixture;
  const ids: string[] = [];
  const runs = {} as Record<Period, string>;
  const scope = () => entityScope(f.tenantId, f.entityId);
  const nssOf = (n: number) => String(n + 1).padStart(11, '70000000000');

  beforeAll(async () => {
    f = await crearInquilino(`MNE-001-1434 · by hand, ${mode}`);
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await seedPayrollAccountMapping(f.entityId, f.tenantId, 'MX', f.userId);
    await query(
      `UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768100' WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    await query(
      `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, exencion_mensual, fundamento)
       SELECT 'QUE', '2026-01-01', NULL, 0.03, 'tasa_plana', NULL, 'synthetic rate of this spec'
        WHERE NOT EXISTS (SELECT 1 FROM mx_isn_tasas_estatales WHERE estado = 'QUE')`
    );
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'provision_cuotas_patronales', mode, 'integration test');
    for (const [n, w] of WORKERS.entries()) {
      ids.push(uuidv4());
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
           hire_date, termination_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_contrato_sat, tipo_regimen_sat,
           work_state, salary_type, currency_code, postal_code, infonavit_credit_type, infonavit_credit_value)
         VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', $6, $7, CASE WHEN $7::date IS NULL THEN 'active' ELSE 'terminated' END, 'MX',
           'XOJI740919U48', 'XOJI740919MQTDMN01', $5, $8, '01', '01', '02',
           'QUE', 'salary', 'MXN', '76028', CASE WHEN $9::numeric IS NULL THEN NULL ELSE 'pesos' END, $9)`,
        [ids[n], f.tenantId, f.entityId, `H-${n + 1}`, nssOf(n), w.hired ?? '2025-01-06', w.left ?? null, w.sbc, w.credit ? '2000' : null]
      );
    }
    const schedules: Record<string, string> = {};
    for (const [name, [frequency, start, end]] of Object.entries(PERIODS) as [Period, [string, string, string]][]) {
      const schedule = name[0];
      if (!schedules[schedule]) {
        schedules[schedule] = uuidv4();
        await query(
          `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
           VALUES ($1, $2, $3, $4, $5, 'MX', '2026-01-01', true)`,
          [schedules[schedule], f.tenantId, f.entityId, schedule, frequency]
        );
      }
      const periodId = uuidv4();
      await query(
        `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
         VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
        [periodId, f.tenantId, schedules[schedule], start, end]
      );
      const input: PayRunInput = {
        tenant_id: f.tenantId, pay_period_id: periodId, created_by: f.userId, run_type: 'regular',
        employee_inputs: paidIn(name).map(({ w, n }) => ({
          employee_id: ids[n], deductions: [],
          earnings: [
            { earning_type: 'salary', amount: SALARY, cfdi_clave_sat: '001' },
            ...(w.leave?.period === name ? [{
              earning_type: 'disability', amount: 600, cfdi_clave_sat: '014', days: w.leave.days, disability_type: '02',
              disability_from: w.leave.from, disability_imss_certified: w.leave.certified,
            }] : []),
          ] as never,
        })),
      };
      runs[name] = await createPayRun(input, scope());
      await calculatePayRun(runs[name], input, scope());
      await approvePayRun(runs[name], f.userId, scope());
    }
  }, 300_000);

  /** Employer liability of a month, every row of the entity added, by tax. */
  const liabilityOf = async (month: number) => {
    const { rows } = await query<{ tax: string; amount: string }>(
      `SELECT tax_type AS tax, SUM(amount)::numeric(14,2)::text AS amount FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND entity_id = $2 AND tax_type IN ('imss_employer', 'infonavit_employer')
          AND EXTRACT(MONTH FROM period_start) = $3 AND EXTRACT(MONTH FROM period_end) = $3
        GROUP BY tax_type`,
      [f.tenantId, f.entityId, month]
    );
    return Object.fromEntries(rows.map((r) => [r.tax, r.amount]));
  };

  /** Each worker's line of the month's quota sheet, by social security number. */
  const sheetOf = async (month: number) => {
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, month, { record: false });
    return new Map(content.split('\r\n').filter((l) => /^7\d{10}/.test(l)).map((l) => {
      const at = (from: number) => (Number(l.slice(from, from + 10)) / 100).toFixed(2);
      return [l.slice(0, 11), {
        days: Number(l.slice(131, 133)), leave: Number(l.slice(173, 175)), employer: at(133), worker: at(143), housing: at(153), credit: at(163),
      }];
    }));
  };

  it.each(Object.keys(PERIODS) as Period[])('%s: each paycheck charges its days times the rate, to the cent', async (period) => {
    const { rows } = await query<Record<Part, string> & { employee_id: string }>(
      `SELECT employee_id, imss_employee::numeric(14,2)::text AS worker, imss_employer::numeric(14,2)::text AS employer,
              infonavit_employer::numeric(14,2)::text AS housing, infonavit_withheld::numeric(14,2)::text AS credit
         FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
      [runs[period], f.tenantId]
    );
    const stored = Object.fromEntries(rows.map(({ employee_id, ...q }) => [WORKERS[ids.indexOf(employee_id)].is, q]));
    expect(stored).toEqual(Object.fromEntries(paidIn(period).map(({ w }) => [w.is, paycheckByHand(w, w.paid[period]!)])));
  });

  it('each sheet has the days counted on the calendar and their quotas, and the two months add up to the paychecks', async () => {
    const sheets = { sep: await sheetOf(9), oct: await sheetOf(10) };
    for (const [n, w] of WORKERS.entries()) {
      const paychecks = Object.values(w.paid);
      for (const month of ['sep', 'oct'] as const) {
        const line = sheets[month].get(nssOf(n));
        const [days, leave] = [0, 1].map((k) => paychecks.reduce((t, d) => t + of(d, month)[k], 0));
        expect([line?.days ?? 0, line?.leave ?? 0], `${w.is}, ${month}`).toEqual([days, leave]);
        // A paycheck of the two months is taken to the cent once: its first month may differ by one from its own days'.
        const exact = byHand(w, days, leave);
        for (const p of PARTS) {
          expect(new Decimal(line?.[p] ?? 0).minus(cents(exact[p])).abs().toNumber(), `${w.is}, ${month}, ${p}`).toBeLessThanOrEqual(0.01);
        }
      }
      for (const p of PARTS) {
        expect(cents(sum((['sep', 'oct'] as const).map((m) => sheets[m].get(nssOf(n))?.[p] ?? 0))), `${w.is}, ${p}`)
          .toBe(cents(sum(paychecks.map((d) => paycheckByHand(w, d)[p]))));
      }
    }
  });

  it('the liability of each month is that of its sheet, and the months add up to what was charged: nothing lost nor doubled', async () => {
    const owed = { 9: await liabilityOf(9), 10: await liabilityOf(10) };
    for (const month of [9, 10] as const) {
      const lines = [...(await sheetOf(month)).values()];
      expect(owed[month]).toEqual({ imss_employer: cents(sum(lines.map((l) => l.employer))), infonavit_employer: cents(sum(lines.map((l) => l.housing))) });
    }
    const all = WORKERS.flatMap((w) => Object.values(w.paid).map((d) => paycheckByHand(w, d)));
    expect(cents(sum([owed[9].imss_employer, owed[10].imss_employer]))).toBe(cents(sum(all.map((q) => q.employer))));
    expect(cents(sum([owed[9].infonavit_employer, owed[10].infonavit_employer]))).toBe(cents(sum(all.map((q) => q.housing))));
    const { rows } = await query<{ by_run: boolean }>(
      `SELECT DISTINCT pay_run_id IS NOT NULL AS by_run FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND tax_type IN ('imss_employer', 'infonavit_employer')`,
      [f.tenantId]
    );
    expect(rows).toEqual([{ by_run: mode === 'por_corrida' }]);
  });

  it.each(Object.keys(PERIODS) as Period[])('%s: its entry balances, and each quota is in its account', async (period) => {
    const entry = await postPayRunToGL(runs[period], f.userId, f.tenantId, f.entityId);
    const { rows } = await query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, COALESCE(SUM(l.debit_amount), 0)::numeric(14,2)::text AS debit, COALESCE(SUM(l.credit_amount), 0)::numeric(14,2)::text AS credit
         FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 GROUP BY a.code`,
      [entry]
    );
    const at = (code: string) => rows.filter((r) => r.code === code).map((r) => [r.debit, r.credit])[0] ?? ['0.00', '0.00'];
    const quotas = paidIn(period).map(({ w }) => paycheckByHand(w, w.paid[period]!));
    const total = (...parts: Part[]) => sum(quotas.flatMap((q) => parts.map((p) => q[p])));
    const gross = sum(paidIn(period).map(({ w }) => SALARY + (w.leave?.period === period ? 600 : 0)));
    const [, isr] = at('2130');
    const isn = cents(gross.times('0.03'));
    expect(cents(sum(rows.map((r) => r.debit)))).toBe(cents(sum(rows.map((r) => r.credit))));
    expect(Object.fromEntries(rows.map((r) => [r.code, [r.debit, r.credit]]))).toEqual({
      6110: [cents(gross), '0.00'], // wages
      6115: [cents(total('employer', 'housing')), '0.00'], // the employer's quotas
      6119: [isn, '0.00'], 2137: ['0.00', isn], // ISN, 3 % of the pay
      2170: ['0.00', cents(total('worker', 'employer'))], // IMSS owed
      2175: ['0.00', cents(total('housing', 'credit'))], // INFONAVIT owed, with the credits withheld
      2130: ['0.00', isr],
      2160: ['0.00', cents(gross.minus(isr).minus(total('worker', 'credit')))], // the net
    });
    expect(Number(isr)).toBeGreaterThan(0);
  });
});
