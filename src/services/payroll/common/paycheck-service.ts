import { v4 as uuidv4 } from 'uuid';
import { daysBetween, toCalendarDate } from '../../../utils/calendar-date.js';
import Decimal from 'decimal.js';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../../database/connection.js';
import { ConflictError, NotFoundError, ValidationError, type KeyedText } from '../../../utils/errors.js';
import { SUBORDINATE_CONTRACTS, WAGES_REGIME } from './employee-service.js';
import { taxRegistry } from '../tax-engine/tax-registry.js';
// This module is what reads the registry, so it owns filling it: every entry
// point that calculates (the CLI, REST, a spec) gets the calculators without
// remembering a side-effect import of its own (#586).
import '../tax-engine/register-all.js';
import { getEmployeeYtd, getEmployeeSutaYtd } from '../tax-engine/ytd-service.js';
import { calculateGarnishments, garnishmentLaw, type GarnishmentLaw, type GarnishmentResult } from '../usa/garnishments/garnishment-engine.js';
import { ficaRates, socialSecurityWageBase, type UsFicaRates } from '../usa/federal/fica-calculator.js';
import { futaFigures, type UsFutaFigures } from '../usa/federal/futa-calculator.js';
import { creditReductionRateToAccrue, type FutaCreditReductionReadings } from '../usa/federal/futa-credit-reduction.js';
import { fitExemptionInEffect, fitWorksheetFigures, type UsFitWorksheetFigures } from '../usa/federal/fit-calculator.js';
import {
  US_SUPPLEMENTAL_WAGES_DETAIL,
  isSupplementalLine,
  readUsSupplementalWageMethod,
  supplementalFigures,
  supplementalFit,
  supplementalHistory,
  type SupplementalWagesDetail,
  type UsSupplementalFigures,
  type UsSupplementalWageMethodPolicy,
} from '../usa/federal/supplemental-wages.js';
import {
  leerRegistroDelSubsidio,
  notaDelSubsidioEntregado,
  type RegistroSubsidioLeido,
} from '../mx/subsidio-entregado.js';
import { isrPartsOf, type IsrExemptionContext } from '../mx/isr-exemption.js';
import { FRACTION_ONE_DETAIL, fractionOneDetail } from '../mx/minimum-wage-benefits.js';
import { checkOtherIncomeIsTaxed } from '../mx/other-income-key.js';
import { checkOvertimeWeeks } from '../mx/overtime-week.js';
import { PTU_DETAIL, paysOnlyPtu, type PtuDetail } from '../mx/ptu-run.js';
import {
  QUOTA_DAYS_DETAIL, countedPaychecks, lastDayWasCharged, monthsHold, otherQuotasOfPeriod, othersCounted, quotaDaysNotices, quotaDaysOf, quotaMonthsLeft, quotaMonthsNotices,
  type OtherQuotas, type QuotaDaysNotice,
} from '../mx/quota-days.js';
import {
  LIVE_MAINTENANCE_ORDERS_COLUMN, MAINTENANCE_ORDERS_DETAIL, withholdMaintenance, type MaintenanceOrder, type MaintenanceWithholding,
} from '../mx/maintenance-orders.js';
import { readEmployerRiskPremiums, type EmployerRiskPremiums } from '../mx/risk-premium.js';
import {
  MINIMUM_WAGE_ISR_DETAIL,
  MINIMUM_WAGE_ISR_NOT_MEASURED_DETAIL,
  minimumWageIsrNotMeasured,
  minimumWageIsrNotMeasuredDetail,
  minimumWageIsrNotMeasuredNote,
  absorbedQuotaNote,
  baseForTariff,
  minimumWageEarnedOn,
  minimumWageIsr,
  minimumWageIsrDetail,
  minimumWageIsrNote,
  subsidyOfSparedPaychecksCredited,
  sparedSubsidyCreditedNote,
} from '../mx/minimum-wage-worker.js';
import {
  readEmploymentSubsidyRounding,
  isSeparatePaycheck,
  readEmploymentSubsidySeparateRun,
  otherPaychecksInPeriod,
  SUBSIDY_CREDITED_FROM_PAYCHECKS_NOT_WITHHELD,
  CONTRIBUTIONS_ELSEWHERE_DETAIL,
  IMSS_WORKER_QUOTA_ABSORBED,
  subsidyOfPaycheckInPeriod,
  EMPLOYMENT_SUBSIDY_EXCESS_LAW,
  applyEmploymentSubsidy,
  readEmploymentSubsidyExcessRule,
  type EmploymentSubsidyExcessRule,
  readEmploymentSubsidyEligibilityBase,
  type EmploymentSubsidyEligibilityBase,
  type EmploymentSubsidySeparateRun,
  subsidyDaysInPeriod,
  subsidyWithinMonthlyCeiling,
  EMPLOYMENT_SUBSIDY_MONTHLY_CEILING_DETAIL,
} from '../mx/employment-subsidy.js';
import { EMPLOYMENT_SUBSIDY_LAW, employmentSubsidyAt } from '../mx/isr-calculator.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import {
  EMPLOYMENT_SUBSIDY_RECOVERED,
  EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL,
  EMPLOYMENT_SUBSIDY_SETTLEMENT_DETAIL,
  incomeOfMonth,
  laterPayDateInMonth,
  monthOnFile,
  subsidyDueInMonth,
  subsidyOverCap,
  subsidyRecoveryDetail,
  type SubsidyRecovered,
} from '../mx/employment-subsidy-month.js';
import { readOldAgeBandEdge, readOldAgeMinimumWageArea } from '../mx/old-age-band.js';
import { readImssQuotaRounding, type ImssQuotaRounding } from '../mx/imss-quota-rounding.js';
import { mexicanIsrBaseDeductions } from '../mx/isr-base-deductions.js';
import { refuseNegativeNet } from '../mx/negative-net.js';
import {
  readSeparatePaymentIsr,
  isrOfPaycheckInPeriod,
  SEPARATE_PAYMENT_ISR_DETAIL,
} from '../mx/separate-payment-isr.js';
import {
  CERTIFIED_LEAVE_DETAIL,
  LEAVE_PERCEPTION_KEY,
  disabilityLeavesOf,
  isrBaseLessLeave,
  leaveDiscount,
  leaveNotices,
  quotaFreeDates,
  readChildCancerLicenceQuotas,
  type CertifiedLeaveDetail,
  type DisabilityLeave,
  type DisabilityLeaveData,
  type DisabilityLeaveNotice,
} from '../mx/disability-leave.js';
import type { TaxInput, TaxOutput, PayFrequency } from '../tax-engine/tax-engine.interface.js';

// ============================================================
// PAYCHECK SERVICE
// Takes employee + pay period + earnings → computes gross to net.
// Dispatches to tax calculators per jurisdiction.
//
// F08a · DOS DEFECTOS QUE VIVÍAN AQUÍ, Y LO QUE LOS CORRIGE
//
// 1. EL DESGLOSE SE CALCULABA Y SE TIRABA. Cada componente —isr, subsidio,
//    imss del trabajador y del patrón, infonavit, fit, fica, futa, suta— se
//    calculaba con su base y su tasa, se resumía en un par de columnas de
//    `paychecks` y el detalle se perdía. `paycheck_taxes` existe desde la
//    008 con exactamente la forma que hacía falta y ningún camino la
//    escribía: los formularios que la leen reportaban CEROS con aspecto de
//    números. Ahora cada componente calculado deja su renglón, con base
//    gravable y tasa, DENTRO de la misma transacción que inserta el recibo.
//
// 2. EL SUBSIDIO QUE EL TRABAJADOR NO RECIBÍA. Ver `../mx/subsidio-entregado.ts`.
// ============================================================

/** `days`, on a line keyed 014, is the days of the leave it pays, with the rest of its data (MNE-001-1258). */
export interface EarningLine extends DisabilityLeaveData {
  earning_type: string;
  hours?: number;
  /** The days on which an overtime line's hours were worked, which the payroll CFDI's overtime node declares (MNE-001-931). */
  days?: number;
  /** 'YYYY-MM-DD', the first day of the week in which an overtime line's hours were worked: the LFT limit is the week's (MNE-001-1318). */
  overtime_week?: string;
  rate?: number;
  amount: number;
  is_taxable_fit?: boolean;
  is_taxable_fica?: boolean;
  is_taxable_futa?: boolean;
  is_taxable_state?: boolean;
  is_taxable_isr?: boolean;
  is_taxable_imss?: boolean;
  is_supplemental?: boolean;
  cfdi_clave_sat?: string;
  description?: string;
}

/** A line keyed 006 states the leave it discounts (MNE-001-1258). */
export interface DeductionLine extends DisabilityLeaveData {
  deduction_type: string;
  /** Omitted (the REST body is not parsed), it is false; in Mexico see `../mx/isr-base-deductions.ts` (a local salary tax up to 5 % is always pre-tax). */
  is_pre_tax: boolean;
  is_employer_contribution?: boolean;
  amount: number;
  /** The rate of a Mexican `local_salary_tax`, as a fraction: it lowers the ISR base only up to 0.05 (LISR art. 96). */
  rate?: number;
  benefit_plan_id?: string;
  garnishment_id?: string;
  cfdi_clave_sat?: string;
  description?: string;
}

export interface PaycheckInput {
  tenant_id: string;
  pay_run_id: string;
  employee_id: string;
  // NO `pay_period_id` (TEN-12). It used to be here, and the service used it:
  // measured, the same own employee got an IMSS quota of 133.00 with a 28-day
  // period sent in the request body, against 71.25 with the 15-day period of
  // the run the paycheck belongs to. A run already HAS its period; letting the
  // caller name another one let the body decide the money. It is not kept as
  // an ignored optional field either — a parameter that is silently discarded
  // is one a caller believes still chooses something.
  earnings: EarningLine[];
  deductions?: DeductionLine[];
  hours_worked?: number;
}

/** What the paychecks of one run share, filled by the first paycheck that reads it. */
export interface RunReadings {
  riskPremiums?: EmployerRiskPremiums;
  /** What the period's other runs charged, by worker, once a paycheck needs its months (MNE-001-1434). */
  otherQuotas?: Map<string, OtherQuotas[]>;
  /** How the entity's IMSS quotas reach the cent (MNE-001-945). */
  imssQuotaRounding?: ImssQuotaRounding;
  /** The Social Security wage base on the run's pay date (MNE-001-275). */
  ssWageBase?: number;
  /** The FUTA wage base and net rate on the run's pay date (MNE-001-327). */
  futa?: UsFutaFigures;
  /** The panel's answer on the FUTA credit reduction and each work state's last known rate (MNE-001-981). */
  futaCreditReduction?: FutaCreditReductionReadings;
  /** The federal minimum wage and the CCPA limits on the run's pay date, once a worker has an order (MNE-001-327). */
  garnishmentLaw?: Promise<GarnishmentLaw>;
  /** The income cap of the employment subsidy on the pay date (MNE-001-1315). */
  subsidyIncomeCap?: Promise<Decimal>;
  /** The six FICA rates on the run's pay date (MNE-001-514). */
  fica?: UsFicaRates;
  /** The Worksheet 1A amounts of lines 1g and 1k on the run's pay date (MNE-001-976). */
  fitW4?: UsFitWorksheetFigures;
  /** The Pub 15 §7 rates and threshold on the run's pay date, once a paycheck has supplemental wages (MNE-001-977). */
  supplemental?: UsSupplementalFigures;
  /** The panel's us_supplemental_wage_method, read for the first paycheck with supplemental wages (MNE-001-977). */
  supplementalMethod?: UsSupplementalWageMethodPolicy;
  /** The sheet each worker's PTU comes from, by employee id: only in a run `ptu run` calculates (MNE-001-943). */
  ptu?: ReadonlyMap<string, PtuDetail>;
}

export interface CalculatedPaycheck {
  paycheck_id: string;
  gross_earnings: number;
  pre_tax_deductions: number;
  post_tax_deductions: number;
  employee_taxes: number;
  employer_taxes: number;
  net_pay: number;
  /**
   * Subsidio al empleo que excedió al ISR y que el patrón ENTREGA en efectivo
   * al trabajador. Va en cadena con cuatro decimales —y no en `number` como
   * el resto de esta interfaz, que es anterior a la regla— porque es dinero
   * que nace en este tramo y no hay razón para nacerlo mal.
   */
  subsidio_entregado_efectivo: string;
  breakdown: Record<string, number>;
  /** The period's payment date, 'YYYY-MM-DD', as the paycheck read it: the run checks its dated parameters on it. */
  pay_date: string;
  country_code: string;
  /** What the reader has to look at of its leaves (MNE-001-1258) and of the days its quotas count (MNE-001-1434). */
  notices: Array<DisabilityLeaveNotice | QuotaDaysNotice>;
}

/**
 * Un renglón de `paycheck_taxes` listo para escribirse: el componente tal
 * como lo calculó su calculadora, con la base sobre la que se aplicó.
 */
interface RenglonDeImpuesto {
  tax_type: string;
  jurisdiction: string;
  employee_employer: 'EE' | 'ER';
  taxable_wages: string;
  rate: string | null;
  tax_amount: string;
  is_credit: boolean;
  calculation_notes: string | null;
}

/** Lo que un renglón puede sobrescribir de la salida de su calculadora. */
interface AjustesDelRenglon {
  tax_type?: string;
  taxable_wages?: Decimal.Value;
  tax_amount?: Decimal.Value;
  is_credit?: boolean;
  notas?: string;
}

function sum(arr: number[]): number {
  return arr.reduce((a, b) => new Decimal(a).plus(b).toNumber(), 0);
}

/** Pre-tax deductions IRS Pub 15 §15 taxes for social security, Medicare and FUTA: «Elective … (401(k))» Taxable, Taxable. */
const DEFERRALS_TAXED_FOR_FICA_AND_FUTA = new Set(['401k', 'roth_401k']);

/**
 * The FICA and the FUTA wages of a US paycheck, each on its own base (MNE-001-1118).
 *
 * IRS Pub 15 (2026) §15, https://www.irs.gov/publications/p15, read 2026-12-02:
 * accident and health insurance premiums are Exempt under social security and
 * Medicare and under FUTA, cafeteria plan benefits are treated «the same as if
 * the benefit was provided outside the plan», and elective 401(k) deferrals are
 * Taxable under both. So every pre-tax deduction the payroll records comes off
 * both bases except those deferrals; each earning counts where its own
 * is_taxable_fica or is_taxable_futa says.
 */
export function ficaAndFutaWages(
  earnings: readonly EarningLine[],
  deductions: readonly DeductionLine[]
): { fica: number; futa: number } {
  const offBoth = sum(
    deductions
      .filter((d) => d.is_pre_tax && !d.is_employer_contribution && !DEFERRALS_TAXED_FOR_FICA_AND_FUTA.has(d.deduction_type))
      .map((d) => d.amount)
  );
  return {
    fica: sum(earnings.filter((e) => e.is_taxable_fica !== false).map((e) => e.amount)) - offBoth,
    futa: sum(earnings.filter((e) => e.is_taxable_futa !== false).map((e) => e.amount)) - offBoth,
  };
}

/**
 * What a paycheck still owes of one contribution of its period, once the
 * period's other paychecks are counted (MNE-001-658, #601).
 *
 * THE DAYS OF A PERIOD CONTRIBUTE ONCE. IMSS quotas are owed for the
 * contribution days of the period on the worker's SBC (LSS arts. 27 to 29 and
 * 39), and INFONAVIT on the same base and days (INFONAVIT law, art. 29 frs.
 * II and III): the law charges the days, never the payment, and the year-end
 * bonus is already inside the SBC through its integration (LSS art. 27). Each
 * paycheck used to charge its period's whole quota, so the fortnight plus a
 * year-end bonus in its own run charged the same fifteen days twice. The
 * engine's figure is the quota OF THE PERIOD; a paycheck charges what the
 * others have not, and never less than zero. It follows the employment
 * subsidy, which already reads those paychecks (#430), and reuses its one read.
 *
 * No panel key: the law settles that the days contribute once (ADR-0006). The
 * paycheck calculated first carries them, whatever its run type.
 */
function leftInPeriod(ofPeriod: TaxOutput, charged: Decimal, base: Decimal): TaxOutput {
  if (!charged.greaterThan(0)) return ofPeriod;
  const quota = new Decimal(ofPeriod.tax_amount);
  return {
    ...ofPeriod,
    tax_amount: Decimal.max(0, quota.minus(charged)).toNumber(),
    taxable_wages_used: Decimal.max(0, new Decimal(ofPeriod.taxable_wages_used).minus(base)).toNumber(),
    // The parts of the period's quota no longer add up to what is charged.
    breakdown: undefined,
    notes:
      `${ofPeriod.notes ? `${ofPeriod.notes} · ` : ''}quota of the period ${quota.toFixed(2)}; its other ` +
      `paychecks already charged ${charged.toFixed(2)} (the days of a period contribute once)`,
  };
}

/** The run, the employee and the period of one paycheck, each checked against the one before. */
async function paycheckScope(input: Pick<PaycheckInput, 'tenant_id' | 'pay_run_id' | 'employee_id'>) {
  // THE THREE KEYS, AND THE ORDER IS THE POINT (TEN-12, #235).
  //
  // The tenant boundary already lived in the SQL of all three, and for a good
  // reason written here before: the paycheck is inserted with the tenant the
  // request brings, so an employee of ANOTHER tenant produced a whole paycheck
  // filed under the tenant that asked. That closed the tenant axis. The ENTITY
  // axis stayed open on all three: measured against Postgres, a session of
  // company A calculating its own run with an `employee_id` of sibling company
  // B wrote B's employee's paycheck into A's run. The damage is the one this
  // file already described for tenants — the GL posting sums paychecks by
  // `pay_run_id`, so B's wages land in A's ledger, and B's employer liability
  // loses the paycheck. And the period came from the request body.
  //
  // So the RUN goes first: it is the one key the route already scoped (T9c),
  // and the other two hang from it. The employee must belong to the run's
  // entity — reached by path, because `pay_runs` has no `entity_id` — and the
  // period is the run's own, never one the caller names.
  const runResult = await query<{ id: string; pay_period_id: string; entity_id: string; run_type: string }>(
    `SELECT r.id, r.pay_period_id, ps.entity_id, r.run_type
       FROM pay_runs r
       JOIN pay_periods pp ON pp.id = r.pay_period_id
       JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
      WHERE r.id = $1 AND r.tenant_id = $2`,
    [input.pay_run_id, input.tenant_id]
  );
  // 404, not a plain Error: a 500 for a missing id next to a success for a
  // foreign one tells the caller which ids exist.
  if (runResult.rows.length === 0) throw new NotFoundError('Pay run', input.pay_run_id);
  const run = runResult.rows[0];

  const empResult = await query<{
    id: string;
    employee_number: string;
    country_code: 'MX' | 'US';
    sbc: string | null;
    annual_salary: string | null;
    hire_date: string;
    termination_date: string | null;
    tipo_regimen_sat: string | null;
    tipo_contrato_sat: string | null;
    riesgo_puesto: string | null;
    infonavit_credit_type: string | null;
    infonavit_credit_value: string | null;
    w4_data: Record<string, unknown>;
    is_exempt_fit: boolean | null;
    work_state: string | null;
    residence_state: string | null;
    work_city: string | null;
    /** The live Mexican maintenance orders (MNE-001-307); empty for anyone else's employee. */
    maintenance_orders: MaintenanceOrder[];
  }>(
    `SELECT id, employee_number, country_code, sbc, annual_salary, hire_date, termination_date, tipo_regimen_sat, tipo_contrato_sat, riesgo_puesto,
            infonavit_credit_type, infonavit_credit_value,
            w4_data, is_exempt_fit, work_state, residence_state, work_city,
            ${LIVE_MAINTENANCE_ORDERS_COLUMN}
     FROM employees WHERE id = $1 AND tenant_id = $2 AND entity_id = $3`,
    [input.employee_id, input.tenant_id, run.entity_id]
  );
  if (empResult.rows.length === 0) throw new NotFoundError('Employee', input.employee_id);
  const emp = empResult.rows[0];

  // `entity_id` sale del calendario de pago —es donde vive— y hace falta para
  // acotar la política del subsidio a la entidad, igual que hace el posteo.
  const periodResult = await query<{
    period_start: string;
    period_end: string;
    pay_date: string;
    tax_year: number;
    frequency: PayFrequency;
    entity_id: string;
  }>(
    `SELECT pp.period_start, pp.period_end, pp.pay_date, pp.tax_year,
            ps.frequency, ps.entity_id
     FROM pay_periods pp JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
     WHERE pp.id = $1 AND pp.tenant_id = $2`,
    [run.pay_period_id, input.tenant_id]
  );
  if (periodResult.rows.length === 0) throw new NotFoundError('Pay period', run.pay_period_id);
  const period = periodResult.rows[0];

  // #243 · Días de calendario, inclusive. La resta de milisegundos daba un
  // día de menos o de más según dónde estuviera el servidor, y este número
  // divide el sueldo.
  const daysInPeriod = daysBetween(period.period_start, period.period_end) + 1;
  return { run, emp, period, daysInPeriod };
}

/** What the ISR exemptions need of one paycheck; null outside Mexico. */
function isrContextOf(
  input: Pick<PaycheckInput, 'tenant_id' | 'employee_id'>,
  scope: Awaited<ReturnType<typeof paycheckScope>>,
  leaves: readonly DisabilityLeave[] = []
): IsrExemptionContext | null {
  const { run, emp, period, daysInPeriod } = scope;
  return emp.country_code === 'MX'
    ? {
        tenantId: input.tenant_id,
        employeeId: input.employee_id,
        payRunId: run.id,
        payDate: toCalendarDate(period.pay_date),
        entityId: period.entity_id,
        periodDays: daysInPeriod,
        periodStart: toCalendarDate(period.period_start),
        annualSalary: emp.annual_salary,
        hireDate: toCalendarDate(emp.hire_date),
        terminationDate: emp.termination_date && toCalendarDate(emp.termination_date),
        leaveDiscount: leaveDiscount(leaves),
      }
    : null;
}

/**
 * Checks one employee's overtime lines against LISR art. 93 fr. I and the LFT
 * limit WITHOUT writing anything (MNE-001-110).
 *
 * `calculatePayRun` calls this for every input first, so a refused line stops
 * the run before its first paycheck is calculated. When this was written each
 * paycheck committed on its own and the tenth employee's refusal left nine
 * written; since MNE-001-657 the run is one transaction, and this check is
 * what makes the refusal cheap. It runs the same reader the calculation runs,
 * so the two cannot disagree.
 */
export async function checkOvertimeLines(input: PaycheckInput): Promise<void> {
  const overtime = input.earnings.filter((e) => e.earning_type === 'overtime');
  if (overtime.length === 0) return;
  const scope = await paycheckScope(input);
  checkOvertimeWeeks(overtime, toCalendarDate(scope.period.period_end));
  await isrPartsOf(overtime, isrContextOf(input, scope));
}

/**
 * The `days` of an earning line, when sent, are whole days of the pay period
 * (MNE-001-931): the payroll CFDI's overtime node declares them, the schema of
 * the complement takes a whole number of 1 or more, and a period cannot hold
 * more of them than its calendar days. Refused before anything is written.
 * The days of a leave are checked with the rest of its data (`disabilityLeavesOf`).
 */
export function checkEarningDays(earnings: readonly EarningLine[], daysInPeriod: number): void {
  for (const e of earnings) {
    if (e.days === undefined || e.days === null || e.cfdi_clave_sat === LEAVE_PERCEPTION_KEY) continue;
    if (!Number.isInteger(e.days) || e.days < 1 || e.days > daysInPeriod) {
      throw new ValidationError(
        {
          key: 'error.VALIDATION_ERROR.payroll.earning_days_invalid',
          params: { type: e.earning_type, value: String(e.days), max: daysInPeriod },
        },
        'days'
      );
    }
  }
}

/**
 * The bracket-table gaps one US employee's paycheck would hit, WITHOUT writing
 * anything (MNE-001-353). Empty for a non-US employee.
 *
 * FIT and SIT throw when the table for the employee's filing status is not
 * seeded. Found mid-run, that names one employee and one table at a time (and,
 * before MNE-001-657 made the run one transaction, left the earlier paychecks
 * written). `calculatePayRun` collects these for every employee first. It runs
 * the same calculators on a nominal wage, so this check and the calculation
 * cannot disagree about which table is read.
 */
export async function checkUsTaxTables(input: PaycheckInput, run: RunReadings = {}): Promise<string[]> {
  const scope = await paycheckScope(input);
  const { emp, period } = scope;
  if (emp.country_code !== 'US') return [];
  // The Worksheet 1A amounts are law, not a table: a gap refuses by key (MNE-001-976),
  // once per run, before the first paycheck, and the paychecks reuse the reading.
  run.fitW4 ??= await fitWorksheetFigures(toCalendarDate(period.pay_date));
  // So are the rates of supplemental wages (MNE-001-977), read only for a run that pays them.
  if (input.earnings.some((e) => isSupplementalLine(scope.run.run_type, e))) {
    run.supplemental ??= await supplementalFigures(toCalendarDate(period.pay_date));
  }
  const probe: TaxInput = {
    taxable_wages: 1,
    pay_frequency: period.frequency,
    tax_year: period.tax_year,
    pay_date: toCalendarDate(period.pay_date),
    w4_data: emp.w4_data,
    fit_exempt: emp.is_exempt_fit === true,
    state: emp.work_state || undefined,
    fit_w4: run.fitW4,
  };
  const calculators = [taxRegistry.getRequired('US-FEDERAL', 'fit')];
  const sit = emp.work_state ? taxRegistry.get(`US-${emp.work_state}`, 'sit') : undefined;
  if (sit) calculators.push(sit);
  const problems: string[] = [];
  for (const calc of calculators) {
    try {
      await calc.calculate(probe);
    } catch (e) {
      problems.push(`employee ${input.employee_id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return problems;
}

/**
 * Refuses a run whose Mexican workers with the employer registration have no
 * SBC above zero, WITHOUT writing anything (#92, MNE-001-1052).
 *
 * The IMSS calculators answer 0 for a missing base, which is right for a
 * contract 09 or above (no registration, no quota) and silently wrong for a
 * contract 01 to 08, or none recorded: LSS art. 28 sets the floor of the base
 * at the minimum wage of the area. ONE query for the whole run, bounded by the
 * tenant and the run's entity; ONE refusal naming each worker with the item the
 * payroll CFDI names (`employee edit <n> --sbc <amount>`), so both speak alike.
 */
export async function checkContributionBases(
  client: PoolClient,
  tenantId: string,
  payRunId: string,
  employeeIds: readonly string[]
): Promise<void> {
  const { rows } = await client.query<{ employee_number: string; sbc: string | null }>(
    `SELECT e.employee_number, e.sbc::text AS sbc
       FROM employees e
      WHERE e.tenant_id = $1 AND e.id = ANY($3::uuid[]) AND e.country_code = 'MX'
        AND e.entity_id = (SELECT ps.entity_id FROM pay_runs r
                             JOIN pay_periods pp ON pp.id = r.pay_period_id
                             JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
                            WHERE r.id = $2 AND r.tenant_id = $1)
        AND (e.sbc IS NULL OR e.sbc <= 0)
        AND COALESCE(NULLIF(btrim(e.tipo_contrato_sat), ''), '01') ~ $4
      ORDER BY e.employee_number COLLATE "C"`,
    [tenantId, payRunId, employeeIds, SUBORDINATE_CONTRACTS.source]
  );
  if (rows.length === 0) return;
  throw new ValidationError(
    {
      key: 'error.VALIDATION_ERROR.payroll.imss_base_missing',
      params: { run: payRunId },
      lists: {
        missing: {
          join: '; ',
          items: rows.map((r): KeyedText => ({
            key: 'payroll.cfdi.party.employee_sbc',
            params: { employee: r.employee_number, state: r.sbc === null ? 'missing' : 'invalid', value: r.sbc ?? '' },
          })),
        },
      },
    },
    'employee_inputs',
    { employees: rows.map((r) => r.employee_number) }
  );
}

/**
 * Refuses a run whose US workers have no work state, WITHOUT writing anything
 * (#1084, MNE-001-1117).
 *
 * `calculatePaycheck` reads the state income tax, the SDI, the SUTA and the
 * local tax from `employees.work_state`; with none (or a blank one) it wrote
 * FIT, FICA and FUTA and not one state row, with no word. No case of the law
 * leaves a US paycheck without a state: a citizen working abroad for an
 * American employer still owes FUTA (IRS, «U.S. citizens and resident aliens
 * employed abroad – FUTA»), and the credit reduction reads the state. ONE
 * query for the whole run, bounded by the tenant and the run's entity; ONE
 * refusal naming each worker with `employee edit <n> --work-state <key>`.
 */
export async function checkUsWorkStates(
  client: PoolClient,
  tenantId: string,
  payRunId: string,
  employeeIds: readonly string[]
): Promise<void> {
  const { rows } = await client.query<{ employee_number: string }>(
    `SELECT e.employee_number
       FROM employees e
      WHERE e.tenant_id = $1 AND e.id = ANY($3::uuid[]) AND e.country_code = 'US'
        AND e.entity_id = (SELECT ps.entity_id FROM pay_runs r
                             JOIN pay_periods pp ON pp.id = r.pay_period_id
                             JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
                            WHERE r.id = $2 AND r.tenant_id = $1)
        AND NULLIF(btrim(e.work_state), '') IS NULL
      ORDER BY e.employee_number COLLATE "C"`,
    [tenantId, payRunId, employeeIds]
  );
  if (rows.length === 0) return;
  throw new ValidationError(
    {
      key: 'error.VALIDATION_ERROR.payroll.us_work_state_missing',
      params: { run: payRunId },
      lists: {
        missing: {
          join: '; ',
          items: rows.map((r): KeyedText => ({ key: 'payroll.us.employee_work_state', params: { employee: r.employee_number } })),
        },
      },
    },
    'employee_inputs',
    { employees: rows.map((r) => r.employee_number) }
  );
}

/**
 * Calculates one paycheck and writes it with its earnings, deductions and taxes.
 *
 * `tx` is the transaction of the run being calculated (MNE-001-657): the
 * paycheck is written on it, so it lives or dies with the whole run. Without
 * it the paycheck commits on its own, as a single paycheck always did. The
 * reads stay on the pool either way: none of them counts a paycheck of this
 * same run, so they need not see what the transaction has not committed.
 *
 * `run` carries what every paycheck of one run reads alike, read by the first
 * that needs it: the work-risk premium of the registration (MNE-001-927), so
 * a run of any size reads it once.
 */
export async function calculatePaycheck(
  input: PaycheckInput,
  tx?: PoolClient,
  run: RunReadings = {}
): Promise<CalculatedPaycheck> {
  const scope = await paycheckScope(input);
  const { emp, period, daysInPeriod } = scope;
  checkEarningDays(input.earnings, daysInPeriod);
  checkOvertimeWeeks(input.earnings, toCalendarDate(period.period_end));
  // The leaves its lines state: the receipt's node and the days the IMSS quotas leave out (MNE-001-1258).
  const leaves = disabilityLeavesOf(emp.employee_number, input.earnings, input.deductions ?? [], {
    start: toCalendarDate(period.period_start),
    end: toCalendarDate(period.period_end),
  });
  // Whether the certified days of a type 04 licence leave the quotas is the entity's answer (MNE-001-1273).
  const licenceQuotas = await readChildCancerLicenceQuotas({ tenantId: input.tenant_id, entityId: period.entity_id }, leaves, tx);
  const notices: CalculatedPaycheck['notices'] = leaveNotices(emp.employee_number, leaves, licenceQuotas);

  // --- Gross + deductions ---
  const grossEarnings = sum(input.earnings.map((e) => e.amount));
  // A Mexican deduction leaves the ISR base only as LISR art. 96 and RLISR art. 259 allow, and the
  // local salary tax up to 5 % always does (#1509). Elsewhere an omitted is_pre_tax is false, the
  // column's default: it reached the INSERT as NULL.
  const given = input.deductions || [];
  const deductions = emp.country_code === 'MX'
    ? mexicanIsrBaseDeductions(emp.employee_number, given)
    : given.map((d) => ({ ...d, is_pre_tax: Boolean(d.is_pre_tax) }));
  const preTaxDeductions = sum(
    deductions.filter((d) => d.is_pre_tax && !d.is_employer_contribution).map((d) => d.amount)
  );
  const postTaxDeductions = sum(
    deductions.filter((d) => !d.is_pre_tax && !d.is_employer_contribution).map((d) => d.amount)
  );

  // --- Taxable bases ---
  const taxableFit = sum(
    input.earnings.filter((e) => e.is_taxable_fit !== false).map((e) => e.amount)
  ) - preTaxDeductions;
  // A US line is supplemental when it says so, or when it is paid in a bonus run (MNE-001-977):
  // its FIT follows Pub 15 §7. The pre-tax deductions come off the regular wages first.
  const supplementalLines = input.earnings.map((e) => emp.country_code === 'US' && isSupplementalLine(scope.run.run_type, e));
  const supplementalFitWages = Decimal.min(
    Decimal.max(0, taxableFit),
    sum(input.earnings.filter((e, i) => supplementalLines[i] && e.is_taxable_fit !== false).map((e) => e.amount))
  );
  // 401k is pre-tax for FIT but NOT for FICA or FUTA; each earning by its own mark (MNE-001-1118).
  const { fica: taxableFica, futa: taxableFuta } = ficaAndFutaWages(input.earnings, deductions);
  // The SUTA keeps the base it always took, the FICA one: no state's text opened from here (MNE-001-1118).
  const taxableSuta = taxableFica;
  const taxableState = taxableFit;
  // Each earning's ISR parts (#297): the aguinaldo is exempt up to 30 UMA a
  // year (LISR art. 93 fr. XIV), overtime by half up to 5 UMA a week (fr. I),
  // and only the rest is taxed. The parts are written on the earning row, and
  // the ISR base is the sum of the taxable ones.
  const mx = isrContextOf(input, scope, leaves);
  const isrParts = await isrPartsOf(input.earnings, mx);
  const exemptByFractionOne = fractionOneDetail(input.earnings, isrParts);
  if (emp.country_code === 'MX') {
    checkOtherIncomeIsTaxed(emp.employee_number, input.earnings.map((e, i) => ({ ...e, exempt: isrParts[i].exempt })));
  }
  // A discounted leave (006) is wage the worker did not earn, so it comes off that sum (MNE-001-1273).
  const taxableIsr = isrBaseLessLeave(sum(isrParts.map((p) => p.taxable.toNumber())) - preTaxDeductions, leaves);
  // NOTE(#296): the IMSS base is the period's SBC (capped at 25 UMA), not the
  // ISR base: it was `taxableIsr`, so exempt earnings and pre-tax deductions
  // leaked into `taxable_wages_imss`. It is set below from the IMSS engine,
  // the only place that knows the cap; zero outside Mexico.
  let taxableImss = 0;
  // PTU is no part of the SBC (LSS art. 27 fr. IV): a paycheck of PTU alone charges no quota and
  // no housing discount, so the period's ordinary paycheck carries its days (MNE-001-943).
  const onlyPtu = emp.country_code === 'MX' && paysOnlyPtu(input.earnings);

  // --- YTD ---
  // Everything paid in the pay date's year before this run, the other run of that day included (MNE-001-978).
  const ytd = await getEmployeeYtd(input.employee_id, input.pay_run_id);

  const breakdown: Record<string, number> = {};

  // LOS ACUMULADORES DE IMPUESTO SON DECIMAL, no `number`.
  //
  // Eran `let x = 0; x += tax.tax_amount`, y sobre esa suma se calculan las
  // «disposable earnings» de los embargos: un centavo de coma flotante ahí
  // decide cuánto se le retiene a alguien por orden judicial.
  let employeeTaxes = new Decimal(0);
  let employerTaxes = new Decimal(0);

  // Lo que el trabajador ve descontado y NO es un impuesto retenido: hoy sólo
  // el crédito INFONAVIT (ver más abajo por qué no puede vivir con los
  // impuestos). Resta del neto igual, pero no del cálculo del embargo.
  let otrasRetencionesDelTrabajador = new Decimal(0);

  // --- Renglones de `paycheck_taxes` ---
  const renglones: RenglonDeImpuesto[] = [];

  /**
   * Apunta un componente calculado para que acabe en `paycheck_taxes`.
   *
   * Se llama junto a cada `breakdown.x = ...` a propósito: el defecto que se
   * está corrigiendo fue exactamente que el desglose se calculaba en un sitio
   * y no se persistía en ninguno, y dos bucles separados lo repetirían a la
   * primera calculadora nueva que alguien añada.
   */
  const apuntar = (out: TaxOutput, lado: 'EE' | 'ER', ajustes: AjustesDelRenglon = {}): void => {
    renglones.push({
      tax_type: ajustes.tax_type ?? out.tax_type,
      jurisdiction: out.jurisdiction,
      employee_employer: lado,
      taxable_wages: new Decimal(ajustes.taxable_wages ?? out.taxable_wages_used).toFixed(4),
      rate:
        out.rate_applied === undefined || out.rate_applied === null
          ? null
          : new Decimal(out.rate_applied).toFixed(6),
      tax_amount: new Decimal(ajustes.tax_amount ?? out.tax_amount).toFixed(4),
      is_credit: ajustes.is_credit ?? out.is_credit ?? false,
      calculation_notes: ajustes.notas ?? out.notes ?? null,
    });
  };

  const baseTaxInput: Omit<TaxInput, 'taxable_wages'> = {
    pay_frequency: period.frequency,
    tax_year: period.tax_year,
    // The dates of the act the law fixes (#242): payment for ISR and subsidy,
    // each contribution day for IMSS and INFONAVIT.
    pay_date: toCalendarDate(period.pay_date),
    period_start: toCalendarDate(period.period_start),
    period_end: toCalendarDate(period.period_end),
    w4_data: emp.w4_data,
    fit_exempt: emp.is_exempt_fit === true,
    sbc_daily: emp.sbc && !onlyPtu ? parseFloat(emp.sbc) : undefined,
    days_in_period: Math.floor(daysInPeriod),
    riesgo_puesto: emp.riesgo_puesto || undefined,
    state: emp.work_state || undefined,
    residence_state: emp.residence_state || undefined,
    work_city: emp.work_city || undefined,
  };

  // The IMSS and INFONAVIT read the days of the period inside the employment, never
  // the whole period (MNE-001-1434): without one there is no base, so nothing is due.
  const employment = {
    hired: toCalendarDate(emp.hire_date),
    terminated: emp.termination_date && toCalendarDate(emp.termination_date),
  };
  const periodDays = { start: toCalendarDate(period.period_start), end: toCalendarDate(period.period_end) };
  const quotaDays = quotaDaysOf(periodDays, employment);
  const quotaInput: typeof baseTaxInput =
    quotaDays.start && quotaDays.end
      ? { ...baseTaxInput, period_start: quotaDays.start, period_end: quotaDays.end, days_in_period: quotaDays.days }
      : { ...baseTaxInput, sbc_daily: undefined };

  // Employment subsidy handed over in cash (Mexico). Zero while the ISR
  // absorbs the subsidy, and zero for every paycheck paid from 1 May 2024:
  // the law of the payment date decides (#600).
  let subsidioEntregado = new Decimal(0);
  let registroDelSubsidio: RegistroSubsidioLeido | null = null;
  // The excess over the ISR that the rule did not hand over, and the row of
  // `legal_parameters` that said so: the paycheck records which law it applied.
  let subsidyExcessNotPaid = new Decimal(0);
  let subsidyExcessRule: EmploymentSubsidyExcessRule | null = null;
  // What the period's other paychecks already charged of IMSS and INFONAVIT
  // (MNE-001-658): the audit trail says why a quota here is smaller or zero.
  let contributionsElsewhere: Record<string, string | number | Record<string, string>> | null = null;
  // The period's days on a leave the IMSS certified, and what each month owes with them out (MNE-001-1258).
  let certifiedLeave: CertifiedLeaveDetail | null = null;
  // Which treatment of the panel the ISR followed, when the paycheck shares
  // its period or is itself separate (MNE-001-739).
  let separatePaymentIsr: Record<string, string | number | boolean> | null = null;
  // How LISR art. 96, first paragraph, was read for a minimum-wage worker (MNE-001-923).
  let minimumWageIsrRecord: Record<string, string | number | null> | null = null;
  // Why it was not read, when the annual salary is missing (MNE-001-1008).
  let minimumWageIsrNotMeasuredRecord: Record<string, string | number | null> | null = null;
  // How the FIT of supplemental wages was withheld, and why (MNE-001-977).
  let supplementalWagesRecord: SupplementalWagesDetail | null = null;
  // The subsidy the monthly ceiling cut, and why (MNE-001-942).
  let employmentSubsidyMonthlyCeiling: Record<string, string> | null = null;
  // The subsidy of the month's earlier paychecks this one takes back (MNE-001-1315).
  let subsidyRecovered: SubsidyRecovered | null = null;
  let subsidyRecoveryRecord: Record<string, string> | null = null;
  // What the last paycheck of a month under the cap gives, when the others did not (MNE-001-1315).
  let subsidySettlementRecord: Record<string, string> | null = null;

  if (emp.country_code === 'US') {
    // FIT, by Pub 15-T Worksheet 1A with the amounts of lines 1g and 1k of the pay date: one read per run (MNE-001-976).
    run.fitW4 ??= await fitWorksheetFigures(toCalendarDate(period.pay_date));
    const fitCalc = taxRegistry.getRequired('US-FEDERAL', 'fit');
    const fitW4 = run.fitW4;
    const worksheet = (wages: Decimal.Value): Promise<TaxOutput> =>
      fitCalc.calculate({ ...baseTaxInput, taxable_wages: new Decimal(wages).toNumber(), fit_w4: fitW4 });
    let fit: TaxOutput;
    if (supplementalFitWages.greaterThan(0)) {
      // Supplemental wages, by IRS Pub 15 §7: the panel's method where the law leaves the
      // choice, the mandatory ones where it does not (MNE-001-977).
      run.supplemental ??= await supplementalFigures(toCalendarDate(period.pay_date));
      run.supplementalMethod ??= await readUsSupplementalWageMethod({ tenantId: input.tenant_id, entityId: period.entity_id }, tx);
      const supplemental = await supplementalFit({
        method: run.supplementalMethod,
        figures: run.supplemental,
        history: await supplementalHistory({ tenantId: input.tenant_id, employeeId: input.employee_id, payRunId: input.pay_run_id }),
        regularWages: new Decimal(taxableFit).minus(supplementalFitWages),
        supplementalWages: supplementalFitWages,
        worksheet,
        exempt: fitExemptionInEffect(baseTaxInput),
      });
      fit = supplemental.output;
      supplementalWagesRecord = supplemental.detail;
    } else {
      fit = await worksheet(taxableFit);
    }
    breakdown.fit = fit.tax_amount;
    employeeTaxes = employeeTaxes.plus(fit.tax_amount);
    apuntar(fit, 'EE', { taxable_wages: taxableFit });

    // FICA SS, capped at the wage base of the pay date; the wage base (MNE-001-275)
    // and the six FICA rates (MNE-001-514) are read once per run.
    run.ssWageBase ??= await socialSecurityWageBase(toCalendarDate(period.pay_date));
    run.fica ??= await ficaRates(toCalendarDate(period.pay_date));
    const fica = run.fica;
    const ssCalc = taxRegistry.getRequired('US-FEDERAL', 'fica_ss');
    const ss = await ssCalc.calculate({ ...baseTaxInput, taxable_wages: taxableFica, ytd_wages: ytd.ss_taxable_wages, ss_wage_base: run.ssWageBase, fica });
    breakdown.fica_ss = ss.tax_amount;
    employeeTaxes = employeeTaxes.plus(ss.tax_amount);
    apuntar(ss, 'EE');

    const ssErCalc = taxRegistry.getRequired('US-FEDERAL', 'fica_ss_employer');
    const ssEr = await ssErCalc.calculate({ ...baseTaxInput, taxable_wages: taxableFica, ytd_wages: ytd.ss_taxable_wages, ss_wage_base: run.ssWageBase, fica });
    breakdown.fica_ss_employer = ssEr.tax_amount;
    employerTaxes = employerTaxes.plus(ssEr.tax_amount);
    apuntar(ssEr, 'ER', { tax_type: 'fica_ss' });

    // Medicare
    const medCalc = taxRegistry.getRequired('US-FEDERAL', 'fica_medicare');
    const med = await medCalc.calculate({ ...baseTaxInput, taxable_wages: taxableFica, fica });
    breakdown.fica_medicare = med.tax_amount;
    employeeTaxes = employeeTaxes.plus(med.tax_amount);
    apuntar(med, 'EE');

    const medErCalc = taxRegistry.getRequired('US-FEDERAL', 'fica_medicare_employer');
    const medEr = await medErCalc.calculate({ ...baseTaxInput, taxable_wages: taxableFica, fica });
    breakdown.fica_medicare_employer = medEr.tax_amount;
    employerTaxes = employerTaxes.plus(medEr.tax_amount);
    apuntar(medEr, 'ER', { tax_type: 'fica_medicare' });

    // Additional Medicare
    const addlCalc = taxRegistry.getRequired('US-FEDERAL', 'additional_medicare');
    const addl = await addlCalc.calculate({ ...baseTaxInput, taxable_wages: taxableFica, ytd_wages: ytd.medicare_taxable_wages, fica });
    breakdown.additional_medicare = addl.tax_amount;
    employeeTaxes = employeeTaxes.plus(addl.tax_amount);
    apuntar(addl, 'EE');

    // FUTA, on the figures of the pay date: one read per run (MNE-001-327).
    run.futa ??= await futaFigures(toCalendarDate(period.pay_date));
    // The work state's credit reduction, unless the panel accrues it at year end (MNE-001-981).
    const creditReductionRate = await creditReductionRateToAccrue(
      (run.futaCreditReduction ??= { rates: new Map() }),
      { tenantId: input.tenant_id, entityId: period.entity_id },
      emp.work_state,
      toCalendarDate(period.pay_date)
    );
    const futaCalc = taxRegistry.getRequired('US-FEDERAL', 'futa');
    const futa = await futaCalc.calculate({
      ...baseTaxInput, taxable_wages: taxableFuta, ytd_wages: ytd.futa_taxable_wages, futa: { ...run.futa, creditReductionRate },
    });
    breakdown.futa = futa.tax_amount;
    employerTaxes = employerTaxes.plus(futa.tax_amount);
    apuntar(futa, 'ER');

    // State SIT + SUTA + SDI (if state has them)
    if (emp.work_state) {
      const juris = `US-${emp.work_state}`;
      const sitCalc = taxRegistry.get(juris, 'sit');
      if (sitCalc) {
        const sit = await sitCalc.calculate({ ...baseTaxInput, taxable_wages: taxableState });
        breakdown.sit = sit.tax_amount;
        employeeTaxes = employeeTaxes.plus(sit.tax_amount);
        apuntar(sit, 'EE', { taxable_wages: taxableState });
      }
      const sutaCalc = taxRegistry.get(juris, 'suta');
      if (sutaCalc) {
        // Per-state SUTA YTD (each state has its own wage base)
        const sutaYtd = await getEmployeeSutaYtd(input.employee_id, input.pay_run_id, emp.work_state);
        const suta = await sutaCalc.calculate({ ...baseTaxInput, taxable_wages: taxableSuta, ytd_wages: sutaYtd });
        breakdown.suta = suta.tax_amount;
        employerTaxes = employerTaxes.plus(suta.tax_amount);
        apuntar(suta, 'ER');
      }
      const sdiCalc = taxRegistry.get(juris, 'sdi');
      if (sdiCalc) {
        const sdi = await sdiCalc.calculate({ ...baseTaxInput, taxable_wages: taxableState });
        if (sdi.tax_amount > 0) {
          breakdown.sdi = sdi.tax_amount;
          employeeTaxes = employeeTaxes.plus(sdi.tax_amount);
          apuntar(sdi, 'EE', { taxable_wages: taxableState });
        }
      }

      // Local (city) income taxes — try known locality codes for this state
      if (emp.work_city) {
        const cityCode3 = emp.work_city.toUpperCase().slice(0, 3);
        const localJuris = `US-${emp.work_state}-${cityCode3}`;
        const localCalc = taxRegistry.get(localJuris, 'local');
        if (localCalc) {
          const local = await localCalc.calculate({ ...baseTaxInput, taxable_wages: taxableState });
          if (local.tax_amount > 0) {
            breakdown.local = local.tax_amount;
            employeeTaxes = employeeTaxes.plus(local.tax_amount);
            apuntar(local, 'EE', { taxable_wages: taxableState });
          }
        }
      }
    }
  } else {
    // --- MEXICO ---
    // The worker's other paychecks of the same pay period, read once: the ISR,
    // the subsidy, IMSS and INFONAVIT below all count them.
    const otherRuns = await otherPaychecksInPeriod({
      tenantId: input.tenant_id,
      employeeId: input.employee_id,
      payRunId: scope.run.id,
      payPeriodId: scope.run.pay_period_id,
      payDate: toCalendarDate(period.pay_date),
    });
    const separate = isSeparatePaycheck(scope.run.run_type, input.earnings);

    // WHO ONLY EARNS THE MINIMUM WAGE OF THEIR AREA SUFFERS NO WITHHOLDING
    // (LISR art. 96, first paragraph · #1076, MNE-001-923). Measured on the
    // ISR base of the worker's paychecks of the period; null for everyone
    // else, who costs no statement. See ../mx/minimum-wage-worker.ts.
    const minimumWage =
      mx &&
      (await minimumWageIsr({
        who: mx,
        frequency: period.frequency,
        taxableOfPeriod: otherRuns.taxableIsr.plus(taxableIsr),
        client: tx,
      }));
    const notWithheld = minimumWage?.treatment === 'not_withheld';

    const isrCalc = taxRegistry.getRequired('MX', 'isr');
    const isrOnOwnBase = await isrCalc.calculate({
      ...baseTaxInput,
      taxable_wages: baseForTariff(minimumWage, taxableIsr, otherRuns.taxableIsr),
    });
    let isr = isrOnOwnBase;
    // THE ISR OF A PAYMENT MADE APART (#601, MNE-001-739) is the panel's
    // answer: on the period's accumulated base (default), by the regulation's
    // optional procedure, or on this paycheck alone. A paycheck alone in its
    // period that is not separate asks nothing and keeps its figure.
    if (!notWithheld && (otherRuns.paychecks > 0 || separate)) {
      // On the run's transaction when there is one: one round trip, not four.
      const isrPolicy = await readSeparatePaymentIsr({ tenantId: input.tenant_id, entityId: period.entity_id }, tx);
      // The tariff is cached after its first read, so this sends no statement.
      const ofPeriod =
        isrPolicy.treatment === 'period_accumulated_base' && otherRuns.paychecks > 0
          ? await isrCalc.calculate({
              ...baseTaxInput,
              taxable_wages: baseForTariff(minimumWage, otherRuns.taxableIsr.plus(taxableIsr)),
            })
          : null;
      const amount = isrOfPaycheckInPeriod({
        treatment: isrPolicy.treatment,
        separate,
        otherPaychecks: otherRuns.paychecks,
        ownBase: isrOnOwnBase.tax_amount,
        onCombinedBase: ofPeriod?.tax_amount ?? null,
        // A paycheck that credited the subsidy of the paychecks art. 96
        // spared stored its ISR net of it (MNE-001-1009, below).
        alreadyCaused: otherRuns.isr.plus(otherRuns.subsidyNotWithheldCredited),
      });
      separatePaymentIsr = {
        treatment: isrPolicy.treatment,
        answered_by_firm: isrPolicy.answeredByFirm,
        separate,
        other_paychecks: otherRuns.paychecks,
        other_taxable_isr: otherRuns.taxableIsr.toFixed(2),
        other_isr: otherRuns.isr.toFixed(2),
        // What the period carries with this paycheck.
        isr_of_period: otherRuns.isr.plus(amount).toFixed(2),
        isr_on_own_base: new Decimal(isrOnOwnBase.tax_amount).toFixed(2),
      };
      isr = {
        ...isrOnOwnBase,
        tax_amount: amount.toNumber(),
        notes:
          `${isrOnOwnBase.notes ?? 'ISR of the period'} · on its own base ${isrOnOwnBase.tax_amount.toFixed(2)}; ` +
          `other paychecks of the period ${otherRuns.paychecks}, base ${otherRuns.taxableIsr.toFixed(2)}, ` +
          `ISR caused ${otherRuns.isr.toFixed(2)}${separate ? ' · separate paycheck' : ''} [${isrPolicy.treatment}]`,
      };
    }
    // `isr` stays what the tariff gives on this paycheck, also when art. 96
    // withholds none of it: the employment subsidy is still measured against it.
    if (minimumWage) {
      minimumWageIsrRecord = minimumWageIsrDetail(minimumWage, isr.tax_amount);
      isr = { ...isr, notes: `${isr.notes ?? 'ISR of the period'} · ${minimumWageIsrNote(minimumWage, isr.tax_amount)}` };
    } else if (mx) {
      // WITHOUT annual_salary ART. 96 IS NOT MEASURED (#1076, MNE-001-1008):
      // the tariff stays, and a base within the minimum of the worker's zone
      // records why and where the wage is recorded. See ../mx/minimum-wage-worker.ts.
      const notMeasured = await minimumWageIsrNotMeasured({
        who: mx,
        frequency: period.frequency,
        taxableOfPeriod: otherRuns.taxableIsr.plus(taxableIsr),
      });
      if (notMeasured) {
        minimumWageIsrNotMeasuredRecord = minimumWageIsrNotMeasuredDetail(notMeasured);
        isr = {
          ...isr,
          notes: `${isr.notes ?? 'ISR of the period'} · ${minimumWageIsrNotMeasuredNote(notMeasured, input.employee_id)}`,
        };
      }
    }
    breakdown.isr = notWithheld ? 0 : isr.tax_amount;

    // WHO THE DECREE GRANTS THE SUBSIDY TO (#1076, MNE-001-1080). Its first
    // article (DOF 01-05-2024, untouched by its reforms) names only the
    // workers of LISR art. 94, first paragraph (a labor relationship) and
    // fr. I (public servants); the quote is in src/ai/docs/payroll.md. A
    // contract 09 or above has no labor relationship: an asimilado of fr. II
    // to VII, whose CFDI regime is 05 to 99 and may not carry the key 002. It
    // causes no subsidy, whatever its income, and no subsidy policy is read.
    // Nor does a retiree or a pensioner (regime 03 or 04), whose contract may
    // be 01 to 08 (NOM57): the SAT keys the workers the decree names as the
    // regime 02 and refuses the subsidy's key in any other (NOM106), so the
    // run says what the stamp says (#1340, MNE-001-1230).
    const subsidyContract = emp.tipo_contrato_sat?.trim() || '01';
    const subsidyRegime = emp.tipo_regimen_sat?.trim() || WAGES_REGIME;
    const subordinate = SUBORDINATE_CONTRACTS.test(subsidyContract);
    const subsidyGranted = subordinate && subsidyRegime === WAGES_REGIME;
    // The decree leaves the rounding open, so the entity's policy decides it
    // (#298); the engine refuses to compute without it.
    const subCalc = taxRegistry.getRequired('MX', 'subsidio_empleo');
    const employmentSubsidyRounding = subsidyGranted
      ? await readEmploymentSubsidyRounding({ tenantId: input.tenant_id, entityId: period.entity_id })
      : undefined;
    // The monthly income of a weekly or fortnightly wage is the entity's policy
    // (MNE-001-942): the engine calls this only when the answers disagree.
    let eligibilityBase: Promise<EmploymentSubsidyEligibilityBase> | undefined;
    const subsidyInput = {
      ...baseTaxInput,
      employment_subsidy_rounding: employmentSubsidyRounding,
      employment_subsidy_eligibility_base: () =>
        (eligibilityBase ??= readEmploymentSubsidyEligibilityBase({ tenantId: input.tenant_id, entityId: period.entity_id }, tx)),
    };
    const ownSubsidy: TaxOutput = subsidyGranted
      ? await subCalc.calculate({ ...subsidyInput, taxable_wages: taxableIsr })
      : {
          jurisdiction: 'MX', tax_type: 'subsidio_empleo', tax_amount: 0, taxable_wages_used: taxableIsr, is_credit: true,
          notes:
            `Employment subsidy: none for ${subordinate ? `regime ${subsidyRegime}, not wages` : `contract ${subsidyContract}, no labor relationship`} ` +
            '(decree DOF 01-05-2024, Artículo Primero: only LISR art. 94, first paragraph and fr. I)',
        };
    // ONE SUBSIDY PER PERIOD (#430, MNE-001-398): an aguinaldo paid in its own
    // run of a period whose fortnight already caused the subsidy got it again.
    // Another paycheck of the period, or a paycheck that is itself the
    // separate one (whatever was calculated first), hands the amount to the
    // policy.
    let sub = ownSubsidy;
    // What the period is due of the subsidy on its combined income, when the
    // policy measures it so; null when the paychecks keep their own (MNE-001-1009).
    let subsidyDueInPeriod: number | null = null;
    let subsidyTreatment: EmploymentSubsidySeparateRun | null = null;
    if (subsidyGranted && (otherRuns.paychecks > 0 || separate)) {
      const treatment = await readEmploymentSubsidySeparateRun({
        tenantId: input.tenant_id,
        entityId: period.entity_id,
      });
      const combined =
        treatment === 'recompute_on_combined_income' && otherRuns.paychecks > 0
          ? await subCalc.calculate({
              ...subsidyInput,
              taxable_wages: otherRuns.taxableIsr.plus(taxableIsr).toNumber(),
            })
          : null;
      subsidyDueInPeriod = combined?.tax_amount ?? null;
      subsidyTreatment = treatment;
      const amount = subsidyOfPaycheckInPeriod({
        treatment,
        separate,
        own: ownSubsidy.tax_amount,
        onCombinedIncome: (combined ?? ownSubsidy).tax_amount,
        alreadyCaused: otherRuns.subsidy,
      });
      if (otherRuns.paychecks > 0 || !amount.equals(ownSubsidy.tax_amount)) {
        sub = {
          ...ownSubsidy,
          breakdown: (combined ?? ownSubsidy).breakdown,
          tax_amount: amount.toNumber(),
          notes:
            `${(combined ?? ownSubsidy).notes ?? 'Subsidio al empleo'} · otros recibos del periodo ya causaron ` +
            `${otherRuns.subsidy.toFixed(2)}${separate ? ' · recibo aparte' : ''} [${treatment}]`,
        };
      }
    }
    // THE MONTH DECIDES THE SUBSIDY AND ITS LAST PAYCHECK SETTLES IT (decree,
    // second article, first paragraph; SAT payroll guide, appendix 7 · #1776,
    // MNE-001-1315; see ../mx/employment-subsidy-month.ts). Over the cap this
    // paycheck causes none, and the last one takes back what the others gave.
    const payDate = toCalendarDate(period.pay_date);
    const monthIncome = incomeOfMonth(
      otherRuns.month, taxableIsr, input.earnings.map((e, i) => ({ cfdi_clave_sat: e.cfdi_clave_sat, taxable: isrParts[i].taxable }))
    );
    const lastOfMonth = !notWithheld && !laterPayDateInMonth(payDate, otherRuns.month.payDates, scope.run.run_type);
    // Read only when it can change something: another paycheck in the month, or a whole month on file.
    const settles = lastOfMonth && monthOnFile(payDate, otherRuns.month);
    const monthCap =
      employmentSubsidyRounding && subsidyDaysInPeriod(period.frequency) !== null && (settles || otherRuns.month.taxable.greaterThan(0))
        ? await (run.subsidyIncomeCap ??= legalParameterAt('MX', EMPLOYMENT_SUBSIDY_LAW.incomeCap, payDate).then((p) => new Decimal(p.value)))
        : null;
    const overCap = monthCap && otherRuns.month.taxable.greaterThan(0)
      ? subsidyOverCap({
          ownSubsidy: ownSubsidy.tax_amount, income: monthIncome, month: otherRuns.month, cap: monthCap, last: lastOfMonth,
        })
      : null;
    if (overCap) {
      subsidyRecovered = overCap.recovered;
      const inMonth = `income of ${payDate.slice(0, 7)} ${overCap.income.toFixed(2)}, over the cap ${overCap.cap.toFixed(2)}`;
      sub = { ...sub, tax_amount: overCap.subsidy.toNumber(), notes: `${sub.notes ?? 'Employment subsidy'} · ${inMonth}` };
      if (subsidyRecovered) {
        subsidyRecoveryRecord = subsidyRecoveryDetail(payDate, overCap, subsidyRecovered);
        apuntar({
          jurisdiction: 'MX', tax_type: EMPLOYMENT_SUBSIDY_RECOVERED,
          tax_amount: subsidyRecovered.total.toNumber(), taxable_wages_used: overCap.income.toNumber(),
          notes:
            `Employment subsidy of the month's earlier paychecks, not due: ${inMonth} · ISR not withheld ` +
            `${subsidyRecovered.notWithheldIsr.toFixed(2)}, handed over in cash ${subsidyRecovered.inCash.toFixed(2)}`,
        }, 'EE');
      }
    }
    // ONE MONTHLY AMOUNT A CALENDAR MONTH (decree, second article, fourth
    // paragraph · #1076, MNE-001-942): a weekly or fortnightly paycheck causes
    // at most what the worker's other paychecks paid that month left of it.
    if (!overCap && otherRuns.subsidyInMonth.greaterThan(0) && sub.tax_amount > 0 && subsidyDaysInPeriod(period.frequency) !== null) {
      const monthly = sub.breakdown?.monthly;
      if (monthly === undefined) {
        throw new Error('The employment subsidy engine returned a subsidy without its monthly amount: the ceiling cannot be measured.');
      }
      const caused = subsidyWithinMonthlyCeiling({ subsidy: sub.tax_amount, monthly, causedInMonth: otherRuns.subsidyInMonth });
      if (!caused.equals(sub.tax_amount)) {
        const month = toCalendarDate(period.pay_date).slice(0, 7);
        employmentSubsidyMonthlyCeiling = {
          month,
          monthly: new Decimal(monthly).toFixed(2),
          caused_by_other_paychecks_of_month: otherRuns.subsidyInMonth.toFixed(2),
          before_ceiling: new Decimal(sub.tax_amount).toFixed(2),
          caused: caused.toFixed(2),
        };
        sub = {
          ...sub,
          tax_amount: caused.toNumber(),
          notes:
            `${sub.notes ?? 'Employment subsidy'} · monthly ceiling ${new Decimal(monthly).toFixed(2)}: other paychecks ` +
            `paid in ${month} already caused ${otherRuns.subsidyInMonth.toFixed(2)}`,
        };
      }
    }
    // UNDER THE CAP, the last paycheck gives what the month is due and the
    // others did not cause. A paycheck apart whose policy gives it none does
    // not claim its own period: the regular one still will.
    if (settles && employmentSubsidyRounding && monthCap && monthIncome.lessThanOrEqualTo(monthCap)) {
      const apart = separate && otherRuns.paychecks === 0 && subsidyTreatment === 'none_on_separate_paycheck';
      const others = Object.entries(otherRuns.month.periods).filter(([id]) => id !== scope.run.pay_period_id).map(([, freq]) => freq);
      const due = await subsidyDueInMonth(
        taxableIsr > 0 && !apart ? [...others, period.frequency] : others,
        period.frequency,
        (freq) => employmentSubsidyAt(payDate, freq, employmentSubsidyRounding)
      );
      const missing = due.minus(otherRuns.subsidyInMonth);
      if (missing.greaterThan(sub.tax_amount)) {
        const month = payDate.slice(0, 7);
        subsidySettlementRecord = {
          month,
          income_of_month: monthIncome.toFixed(2),
          monthly_income_cap: monthCap.toFixed(2),
          due: due.toFixed(2),
          caused_by_other_paychecks_of_month: otherRuns.subsidyInMonth.toFixed(2),
          before_settlement: new Decimal(sub.tax_amount).toFixed(2),
          caused: missing.toFixed(2),
        };
        sub = {
          ...sub,
          tax_amount: missing.toNumber(),
          notes:
            `${sub.notes ?? 'Employment subsidy'} · last paycheck of ${month}: income ${monthIncome.toFixed(2)} within the cap ` +
            `${monthCap.toFixed(2)}, due ${due.toFixed(2)}, other paychecks caused ${otherRuns.subsidyInMonth.toFixed(2)}`,
        };
      }
    }
    // What it takes back is stored negative (../mx/employment-subsidy-month.ts).
    breakdown.subsidio_empleo = new Decimal(sub.tax_amount).minus(subsidyRecovered?.total ?? 0).toNumber();

    // A LATER RUN OF THE PERIOD CREDITS THE SUBSIDY ART. 96 LEFT UNCREDITED
    // (#1076, MNE-001-1009; see ../mx/minimum-wage-worker.ts): the paychecks
    // of the period it spared caused a subsidy and credited none, and this
    // one withholds the tariff of the period. Its ISR is stored net of what
    // it credits, so the CFDI's ISR retained (ISR less subsidy caused) and the
    // next run's `alreadyCaused` both see it.
    if (
      minimumWage && !notWithheld && subsidyGranted && !overCap && separatePaymentIsr?.treatment === 'period_accumulated_base' &&
      otherRuns.subsidyNotWithheld.greaterThan(otherRuns.subsidyNotWithheldCredited)
    ) {
      const credited = subsidyOfSparedPaychecksCredited({
        isr: isr.tax_amount,
        ownSubsidy: sub.tax_amount,
        notWithheld: { caused: otherRuns.subsidyNotWithheld, credited: otherRuns.subsidyNotWithheldCredited },
        causedByOthers: otherRuns.subsidy,
        dueInPeriod: subsidyDueInPeriod,
      });
      if (credited.greaterThan(0)) {
        isr = {
          ...isr,
          tax_amount: new Decimal(isr.tax_amount).minus(credited).toNumber(),
          notes: `${isr.notes ?? 'ISR of the period'} · ${sparedSubsidyCreditedNote(credited)}`,
        };
        breakdown.isr = isr.tax_amount;
        separatePaymentIsr = { ...separatePaymentIsr, isr_of_period: otherRuns.isr.plus(isr.tax_amount).toFixed(2) };
        minimumWageIsrRecord = { ...minimumWageIsrRecord, [SUBSIDY_CREDITED_FROM_PAYCHECKS_NOT_WITHHELD]: credited.toFixed(2) };
      }
    }

    // THE SUBSIDY IN EXCESS OF THE ISR FOLLOWS THE LAW OF THE PAYMENT DATE (#600).
    //
    // Until 30 April 2024 the employer hands the difference to the worker in
    // cash; from 1 May 2024 nothing is handed over and nothing is carried
    // forward. Which one applies is a dated row of `legal_parameters`, read on
    // the payment date like the ISR tariff and the amount of the subsidy; no
    // date and no default live here, and without a row in force the paycheck
    // is refused. (The line was once `Math.max(0, isr - sub)` for every date,
    // which dropped the cash of the old rule too.)
    subsidyExcessRule = await readEmploymentSubsidyExcessRule(toCalendarDate(period.pay_date));
    //
    // With nothing withheld (art. 96, first paragraph) nothing is credited
    // either: the cash of the rule before May 2024 is still the excess over
    // the tariff, and what the tariff would have absorbed is neither paid
    // nor credited.
    const applied = applyEmploymentSubsidy(isr.tax_amount, sub.tax_amount, subsidyExcessRule);
    const isrWithheld = notWithheld ? new Decimal(0).toFixed(4) : applied.isrWithheld;
    employeeTaxes = employeeTaxes.plus(isrWithheld).plus(subsidyRecovered?.notWithheldIsr ?? 0);
    // Cash taken back is no tax: it leaves the net like the INFONAVIT credit does.
    otrasRetencionesDelTrabajador = otrasRetencionesDelTrabajador.plus(subsidyRecovered?.inCash ?? 0);
    subsidioEntregado = new Decimal(applied.paidInCash);
    subsidyExcessNotPaid = new Decimal(applied.excessNotPaid).plus(notWithheld ? applied.subsidyCredited : 0);

    apuntar(isr, 'EE', {
      taxable_wages: taxableIsr,
      ...(notWithheld ? { tax_amount: 0 } : {}),
      notas: `${isr.notes ?? 'ISR del periodo'} · retenido tras acreditar el subsidio: ${isrWithheld}`,
    });
    // EL RENGLÓN LLEVA LO ACREDITADO, NO EL SUBSIDIO ENTERO.
    //
    // El subsidio causado se parte en dos: lo que se acredita contra el ISR de
    // este trabajador y lo que se le entrega en efectivo porque ya no quedaba
    // ISR contra el que acreditarlo. Los dos renglones existen, y su SUMA es el
    // causado. Poner el causado en éste y el entregado en el otro contaba dos
    // veces la parte entregada: un verificador sumó los créditos de la tabla y
    // el ISR neto del periodo salió −248.04 donde el fisco ve −124.02.
    //
    // Under the rule of 1 May 2024 there is no second row: the excess is not
    // money, so the note of this row names it and the row of the law.
    const subsidioAcreditado = new Decimal(notWithheld ? 0 : applied.subsidyCredited);
    apuntar(sub, 'EE', {
      tax_amount: subsidioAcreditado,
      taxable_wages: taxableIsr,
      is_credit: true,
      notas:
        `${sub.notes ?? 'Subsidio al empleo'} · causado ${new Decimal(sub.tax_amount).toFixed(2)}, ` +
        `acreditado contra el ISR del periodo ${subsidioAcreditado.toFixed(2)}` +
        (subsidyExcessNotPaid.greaterThan(0)
          ? ` · excess over the ISR ${subsidyExcessNotPaid.toFixed(2)} neither paid to the worker nor credited: ` +
            `${EMPLOYMENT_SUBSIDY_EXCESS_LAW} in force from ${subsidyExcessRule.effectiveFrom}` +
            (subsidyExcessRule.sourceNote ? ` (${subsidyExcessRule.sourceNote.split(':')[0]})` : '')
          : ''),
    });

    if (subsidioEntregado.greaterThan(0)) {
      // La política se lee SÓLO cuando hay algo que registrar: mientras el
      // ISR absorba el subsidio no gobierna nada y no hay por qué gastar una
      // consulta ni presentar un criterio que no aplica.
      registroDelSubsidio = await leerRegistroDelSubsidio({
        tenantId: input.tenant_id,
        entityId: period.entity_id,
      });
      apuntar(sub, 'EE', {
        tax_type: 'subsidio_entregado_efectivo',
        taxable_wages: taxableIsr,
        tax_amount: subsidioEntregado,
        is_credit: true,
        notas: notaDelSubsidioEntregado(registroDelSubsidio),
      });
    }

    // How both IMSS quotas reach the cent: the side's total or each branch
    // first. No official text says how the SUA rounds a branch, so the entity's
    // policy decides (MNE-001-945), read once per run; the engines refuse without it.
    const imssQuotaRounding = (run.imssQuotaRounding ??= await readImssQuotaRounding({
      tenantId: input.tenant_id,
      entityId: period.entity_id,
    }));

    // THE DAYS OF A LEAVE THE IMSS CERTIFIED OWE ONLY RETIREMENT (LSS art. 31
    // fr. IV; MNE-001-1258). They are the period's, like the quota: whichever
    // run of the period states the leave, every paycheck of it leaves them out.
    const ownLeaveDates = quotaFreeDates(leaves, licenceQuotas);
    const leaveDates = [...new Set([...otherRuns.certifiedLeaveDates, ...ownLeaveDates])].sort();

    // IMSS employee
    const imssEeCalc = taxRegistry.getRequired('MX', 'imss_employee');
    // The IMSS engines derive their base from `sbc_daily`, not `taxable_wages`.
    const imssEeOfPeriod = await imssEeCalc.calculate({
      ...quotaInput, taxable_wages: 0, imss_quota_rounding: imssQuotaRounding, imss_quota_free_dates: leaveDates,
    });
    const imssEe = leftInPeriod(
      imssEeOfPeriod,
      otherRuns.imssEmployee,
      otherRuns.contributionBase
    );
    // THE EMPLOYER PAYS THE WORKER'S QUOTA OF WHO EARNS THE MINIMUM WAGE AS
    // DAILY QUOTA (LSS art. 36 · #1076, MNE-001-924): nothing is withheld, and
    // the quota goes to the employer's side below. The test is the one the ISR
    // rule above asks, and both share its one read of the worker's zone. See
    // ../mx/minimum-wage-worker.ts.
    const minimumWageEarned = mx && imssEe.tax_amount > 0 ? await minimumWageEarnedOn(mx) : null;
    const quotaAbsorbed = new Decimal(minimumWageEarned ? imssEe.tax_amount : 0);
    const quotaWithheld = new Decimal(imssEe.tax_amount).minus(quotaAbsorbed);
    const absorbedNote = minimumWageEarned ? absorbedQuotaNote(minimumWageEarned, quotaAbsorbed) : null;
    breakdown.imss_employee = quotaWithheld.toNumber();
    employeeTaxes = employeeTaxes.plus(quotaWithheld);
    apuntar(imssEe, 'EE', {
      tax_type: 'imss',
      ...(absorbedNote ? { tax_amount: quotaWithheld, notas: `${imssEe.notes ? `${imssEe.notes} · ` : ''}${absorbedNote}` } : {}),
    });

    // IMSS employer
    const imssErCalc = taxRegistry.getRequired('MX', 'imss_employer');
    // LSS art. 168 gives no rounding rule for the edges of the old-age bands,
    // so the entity's policy decides (#661); the engine refuses without it.
    const oldAgeBandEdge = await readOldAgeBandEdge({ tenantId: input.tenant_id, entityId: period.entity_id });
    // And which minimum measures its «1.00 SM» band: by default the worker's own
    // area, else the entity's (LSS art. 28, LFT art. 92; MNE-001-578, #1509).
    const minimumWageArea = await readOldAgeMinimumWageArea(
      { tenantId: input.tenant_id, entityId: period.entity_id },
      input.employee_id
    );
    // And the work-risk premium of the registration, for each day of the period
    // (MNE-001-927): refused by key when a day has none.
    run.riskPremiums ??= await readEmployerRiskPremiums({
      tenantId: input.tenant_id,
      entityId: period.entity_id,
      payRunId: input.pay_run_id,
      from: toCalendarDate(period.period_start),
      to: toCalendarDate(period.period_end),
    });
    const imssErOfPeriod = await imssErCalc.calculate({
      ...quotaInput,
      taxable_wages: 0,
      imss_quota_rounding: imssQuotaRounding,
      imss_old_age_band_edge: oldAgeBandEdge,
      imss_minimum_wage_area: minimumWageArea,
      imss_risk_premiums: run.riskPremiums,
      imss_quota_free_dates: leaveDates,
    });
    // The base the engines are handed is the period's; the one this paycheck
    // stores is the part of it no other paycheck of the period contributed on.
    const periodContributionBase = imssErOfPeriod.taxable_wages_used;
    const imssEr = leftInPeriod(imssErOfPeriod, otherRuns.imssEmployer, otherRuns.contributionBase);
    taxableImss = imssEr.taxable_wages_used;
    // The employer's quota of the paycheck is its own plus the worker's it absorbed.
    const employerQuota = quotaAbsorbed.plus(imssEr.tax_amount);
    breakdown.imss_employer = employerQuota.toNumber();
    employerTaxes = employerTaxes.plus(employerQuota);
    apuntar(imssEr, 'ER', { tax_type: 'imss' });
    if (absorbedNote) {
      breakdown[IMSS_WORKER_QUOTA_ABSORBED] = quotaAbsorbed.toNumber();
      apuntar(imssEe, 'ER', { tax_type: IMSS_WORKER_QUOTA_ABSORBED, tax_amount: quotaAbsorbed, notas: absorbedNote });
    }

    if (leaveDates.length > 0) {
      const workerMonths = imssEeOfPeriod.quota_months ?? [];
      certifiedLeave = {
        own_dates: ownLeaveDates,
        dates: leaveDates,
        months: (imssErOfPeriod.quota_months ?? []).map((m, i) => {
          const worker = workerMonths[i]?.amount ?? '0';
          // A worker's quota the employer absorbed is on the employer's side, as in `paychecks.imss_employer`.
          return {
            month: m.month, days: m.days, employee: worker,
            employer: minimumWageEarned ? new Decimal(m.amount).plus(worker).toString() : m.amount,
          };
        }),
      };
      // Another run charged these days before anyone recorded the leave: a
      // paycheck never charges less than zero, so nothing here gives it back.
      const news = ownLeaveDates.filter((d) => !otherRuns.certifiedLeaveDates.includes(d));
      if (
        news.length > 0 &&
        (otherRuns.imssEmployee.greaterThan(imssEeOfPeriod.tax_amount) || otherRuns.imssEmployer.greaterThan(imssErOfPeriod.tax_amount))
      ) {
        notices.push({
          reason: 'already_charged', employee: emp.employee_number,
          from: news[0], to: news[news.length - 1], days: news.length,
          charged_employee: otherRuns.imssEmployee.toFixed(2), due_employee: new Decimal(imssEeOfPeriod.tax_amount).toFixed(2),
          charged_employer: otherRuns.imssEmployer.toFixed(2), due_employer: new Decimal(imssErOfPeriod.tax_amount).toFixed(2),
        });
      }
    }

    // INFONAVIT employer (always): art. 29 of its law keeps the days of a leave, so its base is every day's.
    const infErCalc = taxRegistry.getRequired('MX', 'infonavit_employer');
    const infErOfPeriod = await infErCalc.calculate({ ...quotaInput, taxable_wages: periodContributionBase });
    const infEr = leftInPeriod(
      infErOfPeriod,
      otherRuns.infonavitEmployer,
      otherRuns.contributionBase
    );
    breakdown.infonavit_employer = infEr.tax_amount;
    employerTaxes = employerTaxes.plus(infEr.tax_amount);
    apuntar(infEr, 'ER', { tax_type: 'infonavit' });

    // INFONAVIT credit discount (only if employee has active credit)
    let creditOfPeriod: Decimal.Value = 0;
    if (emp.infonavit_credit_type && emp.infonavit_credit_value) {
      const infCrCalc = taxRegistry.getRequired('MX', 'infonavit_credit');
      // Who earns the minimum wage of their zone is discounted at most 20 % of it
      // (RIPAED art. 47, MNE-001-925): the same test, and the same one read of
      // the zone, as the ISR and IMSS rules above. Null for everyone else.
      const minimumWageOfCredit = mx ? await minimumWageEarnedOn(mx) : null;
      const infCrOfPeriod = await infCrCalc.calculate({
        ...quotaInput,
        taxable_wages: periodContributionBase,
        // @ts-expect-error — extended input for infonavit
        credit_type: emp.infonavit_credit_type,
        credit_value: parseFloat(emp.infonavit_credit_value),
        employee_id: emp.id,
        minimum_wage_daily: minimumWageOfCredit?.daily,
      });
      creditOfPeriod = infCrOfPeriod.tax_amount;
      const infCr = leftInPeriod(
        infCrOfPeriod,
        otherRuns.infonavitCredit,
        otherRuns.contributionBase
      );
      breakdown.infonavit_credit = infCr.tax_amount;
      // EL DESCUENTO DE CRÉDITO INFONAVIT NO ES UN IMPUESTO RETENIDO.
      //
      // Sumaba a `employeeTaxes`, y `employeeTaxes` es la base de las
      // «disposable earnings» del motor de embargos: meter ahí una amortización
      // de vivienda reduce artificialmente el ingreso embargable, o sea que
      // decide cuánto cobra un acreedor con orden judicial. Resta del neto
      // igual —el trabajador sí lo ve descontado—, pero por la vía de las
      // retenciones que no son impuesto.
      otrasRetencionesDelTrabajador = otrasRetencionesDelTrabajador.plus(infCr.tax_amount);
      apuntar(infCr, 'EE', {
        tax_type: 'infonavit_credit',
        notas:
          `${infCr.notes ?? 'Crédito INFONAVIT'} · es una DEDUCCIÓN de vivienda, no un impuesto ` +
          'retenido: no entra en la base de las disposable earnings',
      });
    }

    const { imssEmployee, imssEmployer, infonavitEmployer, infonavitCredit } = otherRuns;
    // Who has no SBC contributes nothing, and there is nothing to say of their days.
    if (!onlyPtu && emp.sbc) {
      if (employment.terminated && employment.terminated < periodDays.start) {
        quotaDays.last_day_charged = await lastDayWasCharged({
          tenantId: input.tenant_id, entityId: period.entity_id, employeeId: input.employee_id,
        });
      }
      notices.push(...quotaDaysNotices({
        employee: emp.employee_number, period: periodDays, employment, quota: quotaDays, leaveDates,
        amounts: {
          employee: { charged: imssEmployee, due: imssEeOfPeriod.tax_amount },
          employer: { charged: imssEmployer, due: imssErOfPeriod.tax_amount },
          infonavit: { charged: infonavitEmployer, due: infErOfPeriod.tax_amount },
          credit: { charged: infonavitCredit, due: creditOfPeriod },
        },
      }));
    }

    const chargedElsewhere = imssEmployee.plus(imssEmployer).plus(infonavitEmployer).plus(infonavitCredit).greaterThan(0);
    // What is left of a period other paychecks charged over other days belongs to
    // the months of the days they left out, not to all of its days (MNE-001-1434).
    // With nothing left, a period across two months may still have been charged in
    // the wrong one: only the months tell.
    const own = {
      imss_employee: quotaWithheld, imss_employer: employerQuota, imss_absorbed: quotaAbsorbed,
      infonavit_employer: infEr.tax_amount, infonavit_credit: breakdown.infonavit_credit ?? 0,
    };
    const twoMonths = periodDays.start.slice(0, 7) !== periodDays.end.slice(0, 7);
    if (
      !onlyPtu && chargedElsewhere && quotaDays.start && quotaDays.end &&
      (twoMonths || Object.values(own).some((v) => new Decimal(v).greaterThan(0)))
    ) {
      const absorbed = minimumWageEarned ? imssEeOfPeriod.tax_amount : 0;
      const due = {
        imss_employee: new Decimal(imssEeOfPeriod.tax_amount).minus(absorbed), imss_absorbed: absorbed,
        imss_employer: new Decimal(imssErOfPeriod.tax_amount).plus(absorbed),
        infonavit_employer: infErOfPeriod.tax_amount, infonavit_credit: creditOfPeriod,
        period_start: quotaDays.start, period_end: quotaDays.end, certified_leave: certifiedLeave, quota_months: null,
      };
      run.otherQuotas ??= await otherQuotasOfPeriod({
        tenantId: input.tenant_id, entityId: period.entity_id, payRunId: scope.run.id, payPeriodId: scope.run.pay_period_id,
      });
      // By the id as the database writes it: a caller may type a UUID in capitals.
      const ofPeriod = run.otherQuotas.get(emp.id) ?? [];
      // A move that can still be undone holds up no month this paycheck charges.
      const others = othersCounted(ofPeriod, own);
      const months = quotaMonthsLeft(due, others, own);
      // The run holds its period's lock, so nobody recalculates between the two reads; a month never loses an amount in silence.
      if (months && !monthsHold(months, own)) {
        throw new ConflictError({ key: 'payrun.calculate.changed_meanwhile', params: { id: input.pay_run_id } });
      }
      if (months) {
        quotaDays.months = months;
        quotaDays.counted = countedPaychecks(ofPeriod, others, months);
      }
      notices.push(...quotaMonthsNotices(emp.employee_number, due, others, own, months));
    }

    if (onlyPtu || chargedElsewhere) {
      contributionsElsewhere = {
        paychecks: otherRuns.paychecks,
        imss_employee: imssEmployee.toFixed(2),
        imss_employer: imssEmployer.toFixed(2),
        infonavit_employer: infonavitEmployer.toFixed(2),
        infonavit_credit: infonavitCredit.toFixed(2),
        // What the period owes now, which tells what those charged in excess (MNE-001-1434).
        owed: {
          employee: new Decimal(imssEeOfPeriod.tax_amount).toFixed(2),
          employer: new Decimal(imssErOfPeriod.tax_amount).toFixed(2),
          infonavit: new Decimal(infErOfPeriod.tax_amount).toFixed(2),
          credit: new Decimal(creditOfPeriod).toFixed(2),
        },
      };
    }
  }

  // --- Garnishments (USA) ---
  // Disposable earnings = gross − mandatory (tax) withholdings
  let garnishmentTotal = 0;
  const garnishmentDeductions: DeductionLine[] = [];
  let garnishmentOrders: GarnishmentResult['per_order'] | null = null;
  if (emp.country_code === 'US') {
    const disposable = new Decimal(grossEarnings).minus(employeeTaxes).toNumber();
    const freqMap: Record<PayFrequency, 'weekly' | 'biweekly' | 'semimonthly' | 'monthly'> = {
      weekly: 'weekly', biweekly: 'biweekly', semimonthly: 'semimonthly',
      monthly: 'monthly', quincenal: 'semimonthly', annual: 'monthly',
    };
    const payDate = toCalendarDate(period.pay_date);
    const g = await calculateGarnishments({
      employee_id: input.employee_id,
      disposable_earnings: disposable,
      gross_wages: grossEarnings,
      pay_frequency: freqMap[period.frequency] || 'biweekly',
      pay_date: payDate,
      // Its own earlier lines are not payments toward an order's balance (MNE-001-984).
      pay_run_id: input.pay_run_id,
      // One read per run, and only for the first worker with a live order.
      law: () => (run.garnishmentLaw ??= garnishmentLaw(payDate)),
    });
    garnishmentTotal = g.total_withheld;
    breakdown.garnishments = garnishmentTotal;
    // Every order, zeros included: a creditor the ceiling left at 0.00 writes no
    // deduction line, and the paycheck still names the cap (MNE-001-984).
    if (g.per_order.length > 0) garnishmentOrders = g.per_order;
    for (const po of g.per_order) {
      if (po.amount > 0) {
        garnishmentDeductions.push({
          deduction_type: po.type,
          is_pre_tax: false,
          amount: po.amount,
          garnishment_id: po.order_id,
          description: po.cap_applied ? `Cap: ${po.cap_applied}` : undefined,
        });
      }
    }
  }
  // --- Maintenance orders (MX, MNE-001-307): after the taxes, before the net, keyed 007 on the CFDI ---
  let maintenanceOrders: MaintenanceWithholding[] | null = null;
  if (emp.country_code === 'MX') {
    // Below zero before any order: refused naming what took it there (MNE-001-1221).
    refuseNegativeNet({
      employee: emp.employee_number,
      income: new Decimal(grossEarnings).plus(subsidioEntregado),
      taken: [
        { type: 'isr', amount: employeeTaxes.minus(breakdown.imss_employee).minus(subsidyRecovered?.notWithheldIsr ?? 0) },
        { type: EMPLOYMENT_SUBSIDY_RECOVERED, amount: subsidyRecovered?.total ?? 0 },
        { type: 'imss_employee', amount: breakdown.imss_employee },
        { type: 'infonavit_credit', amount: otrasRetencionesDelTrabajador.minus(subsidyRecovered?.inCash ?? 0) },
        ...deductions.filter((d) => !d.is_employer_contribution).map((d) => ({ type: d.deduction_type, amount: d.amount })),
      ],
    });
    const m = withholdMaintenance(emp.maintenance_orders, {
      employee: emp.employee_number,
      runType: scope.run.run_type,
      // A discounted leave (006) is wage the worker did not earn, so no percentage reaches it (MNE-001-1273).
      gross: new Decimal(grossEarnings).minus(leaveDiscount(leaves)),
      taxesWithheld: employeeTaxes,
      available: new Decimal(grossEarnings).minus(preTaxDeductions).minus(employeeTaxes)
        .minus(otrasRetencionesDelTrabajador).minus(postTaxDeductions).plus(subsidioEntregado),
    });
    if (m.perOrder.length > 0) maintenanceOrders = m.perOrder;
    garnishmentTotal = m.total.toNumber();
    if (garnishmentTotal > 0) breakdown.garnishments = garnishmentTotal;
    garnishmentDeductions.push(...m.lines);
  }
  const totalPostTax = new Decimal(postTaxDeductions).plus(garnishmentTotal).toNumber();

  // --- Net pay ---
  //
  // El subsidio entregado SUMA: es la única partida del recibo que aumenta lo
  // que el trabajador se lleva sin ser una percepción gravable. It is zero
  // when the law of the payment date hands over nothing (#600).
  const netPay = new Decimal(grossEarnings)
    .minus(preTaxDeductions)
    .minus(employeeTaxes)
    .minus(otrasRetencionesDelTrabajador)
    .minus(totalPostTax)
    .plus(subsidioEntregado)
    .toNumber();

  // El rastro de auditoría guarda, además del desglose, el importe entregado
  // y BAJO QUÉ CRITERIO se registró — incluida la advertencia de que nadie
  // contestó la política todavía, que es distinto de haberla contestado así.
  const detalleDelCalculo: Record<string, unknown> = {
    ...breakdown,
    subsidio_entregado_efectivo: subsidioEntregado.toFixed(4),
    subsidio_entregado_registro: registroDelSubsidio
      ? {
          valor: registroDelSubsidio.valor,
          decidido_por_el_despacho: registroDelSubsidio.decididoPorElDespacho,
        }
      : null,
    // Which law the excess over the ISR followed (#600): a Mexican paycheck
    // names the row it read, whether or not it had an excess.
    employment_subsidy_excess_not_paid: subsidyExcessNotPaid.toFixed(4),
    employment_subsidy_excess_rule: subsidyExcessRule
      ? {
          paid_share: subsidyExcessRule.paidShare,
          effective_from: subsidyExcessRule.effectiveFrom,
          source_url: subsidyExcessRule.sourceUrl,
        }
      : null,
    // Present only when another paycheck of the period charged them, or when
    // this one pays PTU alone and none is due on it (MNE-001-943): the
    // employer liability reads it to tell this zero from a missing SBC.
    ...(contributionsElsewhere ? { [CONTRIBUTIONS_ELSEWHERE_DETAIL]: contributionsElsewhere } : {}),
    ...(certifiedLeave ? { [CERTIFIED_LEAVE_DETAIL]: certifiedLeave } : {}),
    ...(emp.country_code === 'MX' && (quotaDays.days < daysInPeriod || quotaDays.months) ? { [QUOTA_DAYS_DETAIL]: quotaDays } : {}),
    ...(separatePaymentIsr ? { [SEPARATE_PAYMENT_ISR_DETAIL]: separatePaymentIsr } : {}),
    ...(minimumWageIsrRecord ? { [MINIMUM_WAGE_ISR_DETAIL]: minimumWageIsrRecord } : {}),
    ...(minimumWageIsrNotMeasuredRecord ? { [MINIMUM_WAGE_ISR_NOT_MEASURED_DETAIL]: minimumWageIsrNotMeasuredRecord } : {}),
    ...(exemptByFractionOne ? { [FRACTION_ONE_DETAIL]: exemptByFractionOne } : {}),
    ...(supplementalWagesRecord ? { [US_SUPPLEMENTAL_WAGES_DETAIL]: supplementalWagesRecord } : {}),
    ...(employmentSubsidyMonthlyCeiling ? { [EMPLOYMENT_SUBSIDY_MONTHLY_CEILING_DETAIL]: employmentSubsidyMonthlyCeiling } : {}),
    ...(subsidySettlementRecord ? { [EMPLOYMENT_SUBSIDY_SETTLEMENT_DETAIL]: subsidySettlementRecord } : {}),
    ...(subsidyRecoveryRecord ? { [EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL]: subsidyRecoveryRecord } : {}),
    ...(garnishmentOrders ? { garnishment_orders: garnishmentOrders } : {}),
    ...(maintenanceOrders ? { [MAINTENANCE_ORDERS_DETAIL]: maintenanceOrders } : {}),
    ...(run.ptu?.has(emp.id) ? { [PTU_DETAIL]: run.ptu.get(emp.id) } : {}),
    // What came off the Mexican ISR base, the local tax with its rate (#1509).
    ...(emp.country_code === 'MX' && preTaxDeductions > 0
      ? {
          isr_base_deductions: deductions
            .filter((d) => d.is_pre_tax && !d.is_employer_contribution)
            .map((d) => ({ deduction_type: d.deduction_type, amount: d.amount, ...(d.rate === undefined ? {} : { rate: d.rate }) })),
        }
      : {}),
    // And the wages a discounted leave took out of it (LFT art. 42 fr. II, LISR art. 96; MNE-001-1273).
    ...(mx && !leaveDiscount(leaves).isZero() ? { isr_base_leave_discount: leaveDiscount(leaves).toFixed(2) } : {}),
  };

  // --- Persist ---
  const paycheckId = uuidv4();
  const persist = async (client: PoolClient): Promise<void> => {
    await client.query(
      `INSERT INTO paychecks (
        id, tenant_id, pay_run_id, employee_id,
        gross_earnings, pre_tax_deductions, post_tax_deductions,
        taxable_wages_fit, taxable_wages_fica, taxable_wages_futa, taxable_wages_state,
        taxable_wages_isr, taxable_wages_imss,
        fit_withheld, fica_ss_withheld, fica_medicare_withheld, additional_medicare_withheld,
        state_tax_withheld, sdi_withheld,
        fica_ss_employer, fica_medicare_employer, futa, suta,
        isr_withheld, subsidio_empleo, imss_employee, infonavit_withheld,
        imss_employer, infonavit_employer,
        net_pay, ytd_snapshot, calculation_details, hours_worked,
        local_tax_withheld, garnishments, subsidio_entregado_efectivo
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7,
        $8, $9, $10, $11,
        $12, $13,
        $14, $15, $16, $17,
        $18, $19,
        $20, $21, $22, $23,
        $24, $25, $26, $27,
        $28, $29,
        $30, $31::jsonb, $32::jsonb, $33,
        $34, $35, $36
      )`,
      [
        paycheckId, input.tenant_id, input.pay_run_id, input.employee_id,
        grossEarnings, preTaxDeductions, totalPostTax,
        taxableFit, taxableFica, taxableFuta, taxableState,
        taxableIsr, taxableImss,
        breakdown.fit || 0, breakdown.fica_ss || 0, breakdown.fica_medicare || 0, breakdown.additional_medicare || 0,
        breakdown.sit || 0, breakdown.sdi || 0,
        breakdown.fica_ss_employer || 0, breakdown.fica_medicare_employer || 0, breakdown.futa || 0, breakdown.suta || 0,
        breakdown.isr || 0, breakdown.subsidio_empleo || 0, breakdown.imss_employee || 0, breakdown.infonavit_credit || 0,
        breakdown.imss_employer || 0, breakdown.infonavit_employer || 0,
        netPay, JSON.stringify(ytd), JSON.stringify(detalleDelCalculo), input.hours_worked || null,
        // Tres columnas que existían desde la 008 y nadie escribía: el
        // impuesto local retenido y los embargos salían en CERO en el recibo
        // aunque el neto sí los descontara.
        breakdown.local || 0, garnishmentTotal, subsidioEntregado.toFixed(4),
      ]
    );

    for (const [i, e] of input.earnings.entries()) {
      await client.query(
        `INSERT INTO paycheck_earnings (paycheck_id, earning_type, hours, rate, amount,
          is_taxable_fit, is_taxable_state, is_taxable_fica, is_taxable_futa,
          is_taxable_isr, is_taxable_imss, is_supplemental, cfdi_clave_sat, description,
          isr_exempt_amount, isr_taxable_amount, days,
          disability_type, disability_from, disability_imss_certified, disability_indemnity_due_by, overtime_week)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
        [
          paycheckId, e.earning_type, e.hours || null, e.rate || null, e.amount,
          e.is_taxable_fit !== false, e.is_taxable_state !== false, e.is_taxable_fica !== false, e.is_taxable_futa !== false,
          e.is_taxable_isr !== false, e.is_taxable_imss !== false, supplementalLines[i] || e.is_supplemental || false,
          e.cfdi_clave_sat || null, e.description || null,
          isrParts[i].exempt.toString(), isrParts[i].taxable.toString(), e.days ?? null,
          e.disability_type ?? null, e.disability_from ?? null, e.disability_imss_certified ?? null,
          e.disability_indemnity_due_by ?? null, e.overtime_week ?? null,
        ]
      );
    }

    for (const d of [...deductions, ...garnishmentDeductions]) {
      await client.query(
        `INSERT INTO paycheck_deductions (paycheck_id, deduction_type, is_pre_tax, is_employer_contribution,
          amount, benefit_plan_id, garnishment_id, cfdi_clave_sat, description,
          days, disability_type, disability_from, disability_imss_certified)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          paycheckId, d.deduction_type, d.is_pre_tax, d.is_employer_contribution || false,
          d.amount, d.benefit_plan_id || null, d.garnishment_id || null,
          d.cfdi_clave_sat || null, d.description || null,
          d.days ?? null, d.disability_type ?? null, d.disability_from ?? null, d.disability_imss_certified ?? null,
        ]
      );
    }

    // EL DESGLOSE, EN LA MISMA TRANSACCIÓN QUE EL RECIBO.
    //
    // Va aquí y no en un paso posterior porque un recibo con la mitad de sus
    // impuestos apuntados es peor que uno sin ninguno: el formulario suma lo
    // que encuentra y no puede saber que falta algo.
    //
    // SIN `ON CONFLICT`, a propósito. El UNIQUE de la 067
    // (paycheck_id, tax_type, jurisdiction, employee_employer) está para que
    // apuntar dos veces el mismo impuesto sea un error ruidoso; taparlo con
    // DO NOTHING devolvería el silencio que la migración vino a quitar. Un
    // recibo es de un solo `paycheck_id` recién generado, así que un choque
    // aquí sólo puede venir de dos calculadoras declarando el mismo par —un
    // defecto de programación, no un reintento.
    for (const r of renglones) {
      await client.query(
        `INSERT INTO paycheck_taxes (
           paycheck_id, tax_type, jurisdiction, employee_employer,
           taxable_wages, rate, tax_amount, is_credit, calculation_notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          paycheckId, r.tax_type, r.jurisdiction, r.employee_employer,
          r.taxable_wages, r.rate, r.tax_amount, r.is_credit, r.calculation_notes,
        ]
      );
    }
  };
  await (tx ? persist(tx) : withTransaction(persist));

  return {
    paycheck_id: paycheckId,
    gross_earnings: grossEarnings,
    pre_tax_deductions: preTaxDeductions,
    post_tax_deductions: totalPostTax,
    employee_taxes: employeeTaxes.toNumber(),
    employer_taxes: employerTaxes.toNumber(),
    net_pay: netPay,
    subsidio_entregado_efectivo: subsidioEntregado.toFixed(4),
    breakdown,
    pay_date: toCalendarDate(period.pay_date),
    country_code: emp.country_code,
    notices,
  };
}
