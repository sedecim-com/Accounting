import type pg from 'pg';
import Decimal from 'decimal.js';
import { getPolicy } from '../../policy/policy-service.js';
import type { HallazgoNomina } from '../mx/isn-calculator.js';
import type { AccionPasivo, FilaPasivo, RenglonPasivo } from '../common/employer-liability-service.js';
import {
  depositPeriodFloor,
  federalDepositDates,
  futaDepositDates,
  usDepositScheduleOf,
  usDepositThresholds,
  type DepositDate,
  type UsDepositSchedule,
} from './us-deposit-schedule.js';

// ============================================================
// MNE-001-979 (#1084), part 1 · WHAT AN APPROVED US RUN OWES, ONE ROW PER TAX
//
// `acumularPasivoPatronal` read Mexican paychecks only: an approved US run left
// no row, `tax-deposit list` showed nothing and the deposits the 941 and the
// 940 compare against were always zero. From `paycheck_taxes` of the run's US
// paychecks of the entity it now books, dated by the pay date (the deposit
// rules are «based on the dates when wages are paid», Pub 15 §11):
//  · `941_federal` — FIT, both halves of Social Security and Medicare and the
//    Additional Medicare: what Form 941 line 12 reports and §11 deposits;
//  · `futa` — the employer's FUTA, deposited by quarter (§14);
//  · `sit`, `sdi`, `suta`, `local` — one row per tax and `US-XX` jurisdiction,
//    with NO due date: each state sets its own, none of their sites opened
//    here, and a date typed from memory would look certain. A finding names
//    the states (their calendars: MNE-001-338).
//
// A NEW PAY DATE CAN MOVE AN EARLIER ONE'S DATE. A run that takes the deposit
// period to $100,000 makes every pay date of that accumulation due the next
// business day; a quarter whose FUTA, with what was carried, goes over $500
// makes the carried quarters due with it. The rows of other runs that are still
// 'pending' are rewritten and named in a finding; a deposited one is evidence
// and is never touched.
// ============================================================

/** The panel key of the deposit schedule (MNE-001-979), read below. */
export const US_DEPOSIT_SCHEDULE_KEY = 'us_federal_deposit_schedule';

const FEDERAL_941 = ['fit', 'fica_ss', 'fica_medicare', 'additional_medicare'] as const;
const STATE_TAXES = ['sit', 'sdi', 'suta', 'local'] as const;

export interface UsAccrual {
  rows: RenglonPasivo[];
  findings: HallazgoNomina[];
  /** null when the run has no US paycheck of the entity: nothing was read. */
  schedule: { value: UsDepositSchedule; defined: boolean } | null;
  /** Rows of this run the writer moved to another period. */
  relocated: number;
}

export interface UsAccrualInput {
  client: pg.PoolClient;
  tenantId: string;
  entityId: string;
  payRunId: string;
  payDate: string;
  /** The run's row, through the same ON CONFLICT writer the Mexican rows use. */
  write: (f: FilaPasivo) => Promise<{ action: AccionPasivo | null; relocated: number }>;
  round: (amount: string) => string;
}

interface OtherRow {
  id: string;
  pay_date: string;
  amount: string;
  due_date: string | null;
  deposit_frequency: string | null;
  status: string;
}

export async function accrueUsLiabilities(input: UsAccrualInput): Promise<UsAccrual> {
  const { client, tenantId, entityId, payRunId, payDate } = input;
  const out: UsAccrual = { rows: [], findings: [], schedule: null, relocated: 0 };

  const taxes = await client.query<{ tax_type: string; jurisdiction: string; amount: string }>(
    `SELECT CASE WHEN pt.tax_type = ANY($4::text[]) THEN '941_federal' ELSE pt.tax_type END AS tax_type,
            pt.jurisdiction,
            SUM(CASE WHEN pt.is_credit THEN -pt.tax_amount ELSE pt.tax_amount END)::text AS amount
       FROM paycheck_taxes pt
       JOIN paychecks p ON p.id = pt.paycheck_id
       JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1 AND p.pay_run_id = $2 AND e.entity_id = $3 AND e.country_code = 'US'
        AND ((pt.jurisdiction = 'US-FEDERAL' AND (pt.tax_type = ANY($4::text[]) OR pt.tax_type = 'futa'))
          OR (pt.jurisdiction LIKE 'US-%' AND pt.jurisdiction <> 'US-FEDERAL' AND pt.tax_type = ANY($5::text[])))
      GROUP BY 1, 2
      ORDER BY 1, 2`,
    [tenantId, payRunId, entityId, [...FEDERAL_941], [...STATE_TAXES]]
  );
  const owed = taxes.rows
    .map((r) => ({ ...r, amount: input.round(r.amount) }))
    .filter((r) => !new Decimal(r.amount).isZero());
  if (owed.length === 0) return out;

  const policy = await getPolicy({ tenantId, entityId }, US_DEPOSIT_SCHEDULE_KEY, client);
  const schedule = usDepositScheduleOf(policy.value);
  out.schedule = { value: schedule, defined: policy.defined };
  const thresholds = await usDepositThresholds(payDate, client);

  const year = Number(payDate.slice(0, 4));
  const moved: string[] = [];

  const book = async (taxType: string, jurisdiction: string, amount: string, date: DepositDate | null): Promise<void> => {
    const row: FilaPasivo = {
      tenantId, entityId, payRunId, taxType, jurisdiction,
      periodStart: payDate, periodEnd: payDate, importe: amount,
      fechaLimite: date?.dueDate ?? null, frecuencia: date?.frequency ?? null,
    };
    const r = await input.write(row);
    out.relocated += r.relocated;
    if (r.action) out.rows.push({ ...row, accion: r.action });
  };

  /** The entity's rows of one federal tax from other runs, paid on or after `from`. */
  const others = async (taxType: string, from: string): Promise<OtherRow[]> =>
    (
      await client.query<OtherRow>(
        `SELECT id, period_start::text AS pay_date, amount::text, due_date::text, deposit_frequency, status
           FROM employer_tax_liabilities
          WHERE tenant_id = $1 AND entity_id = $2 AND tax_type = $3 AND jurisdiction = 'US-FEDERAL'
            AND pay_run_id IS NOT NULL AND pay_run_id <> $4 AND period_start >= $5::date
          ORDER BY period_start, id`,
        [tenantId, entityId, taxType, payRunId, from]
      )
    ).rows;

  /** Rewrites the pending rows whose date the new pay date changed, and names them. */
  const move = async (taxType: string, rows: OtherRow[], dates: Map<string, DepositDate>, from: string): Promise<void> => {
    for (const row of rows) {
      const d = dates.get(row.pay_date);
      if (!d || row.status !== 'pending' || row.pay_date < from) continue;
      if (d.dueDate === row.due_date && d.frequency === row.deposit_frequency) continue;
      const { rowCount } = await client.query(
        `UPDATE employer_tax_liabilities SET due_date = $2::date, deposit_frequency = $3
          WHERE id = $1 AND status = 'pending'`,
        [row.id, d.dueDate, d.frequency]
      );
      // Deposited since it was read: it keeps its date, and is not named.
      if (rowCount === 0) continue;
      moved.push(`${taxType} ${row.pay_date}: ${row.due_date ?? '—'} → ${d.dueDate}`);
    }
  };

  const states = new Set<string>();
  let stateRows = 0;
  for (const t of owed) {
    if (t.tax_type === '941_federal') {
      // A year back, so that a monthly depositor turned semiweekly last year stays so.
      const rows = await others('941_federal', `${year - 1}-01-01`);
      const dates = federalDepositDates(
        [...rows.map((r) => ({ payDate: r.pay_date, amount: r.amount })), { payDate, amount: t.amount }],
        schedule,
        thresholds.nextDay
      );
      await book(t.tax_type, t.jurisdiction, t.amount, dates.get(payDate) ?? null);
      await move(t.tax_type, rows, dates, depositPeriodFloor(payDate));
    } else if (t.tax_type === 'futa') {
      const rows = (await others('futa', `${year}-01-01`)).filter((r) => r.pay_date <= `${year}-12-31`);
      const dates = futaDepositDates(
        [...rows.map((r) => ({ payDate: r.pay_date, amount: r.amount })), { payDate, amount: t.amount }],
        thresholds.futa
      );
      await book(t.tax_type, t.jurisdiction, t.amount, dates.get(payDate) ?? null);
      await move(t.tax_type, rows, dates, `${year}-01-01`);
    } else {
      await book(t.tax_type, t.jurisdiction, t.amount, null);
      states.add(t.jurisdiction);
      stateRows += 1;
    }
  }

  if (stateRows > 0) {
    out.findings.push({
      codigo: 'us_state_deposit_date_not_computed',
      severidad: 'aviso',
      periodo: `${payDate} a ${payDate}`,
      mensaje: {
        key: 'payroll.finding.us_state_deposit_date_not_computed',
        params: { count: stateRows, jurisdictions: [...states].sort().join(', ') },
      },
    });
  }
  if (moved.length > 0) {
    out.findings.push({
      codigo: 'us_deposit_date_moved',
      severidad: 'aviso',
      periodo: `${payDate} a ${payDate}`,
      mensaje: { key: 'payroll.finding.us_deposit_date_moved', params: { count: moved.length, rows: moved.join('; ') } },
    });
  }
  return out;
}
