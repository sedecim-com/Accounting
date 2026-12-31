import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { AccountingError, NotFoundError, ValidationError, type ErrorMessageKey } from '../../../utils/errors.js';
import { getPolicy, getPolicyNumber, exigirPisoLegal, type PolicyContext } from '../../policy/policy-service.js';
import {
  aFechaUtc,
  aniosDeServicioCumplidos,
  calcularFiniquito,
  diasDeVacacionesPorAnio,
  dailyWageFromAnnualSalary,
  indemnityDailyWage,
  lastOrdinaryMonthlySalary,
  salarioDiarioDesdeSbc,
  type DailySalaryDivisor,
  type DesgloseFiniquito,
  type MotivoDeBaja,
  type UsmoDaysPerMonth,
} from './finiquito-math.js';
import { getTaxParameters, requiredParameter } from '../tax-engine/tax-tables.js';
import { dailyMinimumWageFor, minimumWageZoneOf, type MinimumWageZone } from './minimum-wage-zone.js';
import { calculateSeparationIsr, type SeparationIsr } from './separation-isr.js';
import { entryStands } from '../../accruals/prepaid-service.js';
import { ACCRUED_BENEFITS } from '../common/benefit-payment.js';
import { readDailySalaryDivisor, readVacationDaysSchedule } from './benefit-policies.js';
import { benefitTermsInForce, resolveBenefitTerms, type EmployeeBenefitTerms } from './employee-benefit-terms.js';
// The SBC is capped at 25 UMA (LSS art. 28), as the IMSS engines cap it.
import { SBC_CEILING_UMA } from './contribution-base.js';

// ============================================================
// MX — Finiquito (termination settlement)
// Pays accrued amounts: pending salary + proportional aguinaldo (year-end bonus) +
// proportional vacation days of the current service year and their vacation
// premium + pending vacation days of completed years and their premium. The
// year-end bonus already paid in the year comes off its proportional part.
// Reference: LFT Art. 76, 79, 80, 87.
//
// ESTE ARCHIVO YA NO CALCULA NADA. Habla con Postgres y con el panel de
// políticas, y le pasa números resueltos a `finiquito-math.ts`. La aritmética
// se sacó de aquí en D1a porque estaba encerrada detrás de una conexión: para
// comprobar un tramo de la tabla del art. 76 había que sembrar un empleado, y
// por eso la tabla llevaba años pagando de menos sin que nadie lo notara.
// ============================================================

/** Los cuatro supuestos que el cálculo distingue, para validarlos en frontera. */
export const MOTIVOS_DE_BAJA: readonly MotivoDeBaja[] = [
  'renuncia',
  'despido',
  'rescision_por_el_trabajador',
  'muerte',
];

export interface FiniquitoInput {
  employee_id: string;
  termination_date: string;
  /**
   * POR QUÉ SE SEPARA. Obligatorio: decide si hay prima de antigüedad, que en
   * un trabajador antiguo es la prestación más grande del finiquito. La
   * renuncia la paga sólo con quince años cumplidos; el despido la paga
   * siempre, justificado o no (LFT art. 162 fr. III).
   */
  termination_reason: MotivoDeBaja;
  last_paid_through: string;
  /** Unpaid vacation days of COMPLETED service years. */
  pending_vacation_days?: number;
  /** The art. 80 premium of `pending_vacation_days` was already paid (default false: it is owed). */
  pending_vacation_premium_paid?: boolean;
  /**
   * Vacation days already taken in the CURRENT service year (default 0): they
   * come off the proportional vacation pay (LFT art. 79, decision review #1509).
   */
  vacation_days_taken_current_year?: number;
  /** The premium of those taken days was paid with them (default false: it is owed). */
  taken_vacation_premium_paid?: boolean;
  /**
   * The TOTAL year-end bonus of the termination's calendar year already paid,
   * as the firm knows it, posted payroll included (decision review #1502). For
   * a bonus this system's posted payroll does not show, such as one paid
   * before the payroll moved here. The larger of this and the posted lines
   * comes off, so declaring what is posted never subtracts it twice.
   */
  aguinaldo_paid_declared?: number | string;
  /** Where the declared figure comes from (a receipt, a CFDI, the old payroll). Required with it. */
  aguinaldo_paid_declared_source?: string;
  // AQUÍ NO VA NINGÚN CRITERIO CONTABLE (T6 · #93).
  //
  // Hubo `aguinaldo_days_per_year` y `prima_vacacional_pct`, y su comentario
  // decía que sobrescribían el panel «cuando el llamador ya tiene el dato del
  // contrato». Ese llamador no existía: el único de producción es
  // `POST /finiquito`, que pasa `req.body` entero. O sea que el «llamador con
  // el dato del contrato» era el cliente HTTP, y cualquiera con
  // `payroll:create` fijaba por petición un porcentaje de prestación que NO
  // puede fijar en el panel —nada escribe `policy_decisions` por REST—, sin
  // autor, sin fecha, sin nota y sin fila. Medido: `prima_vacacional_pct: 25`
  // en el cuerpo pagaba 275.000,00 donde tocaban 2.750,00.
  //
  // No se validan como el panel: se van. Son la MISMA decisión que el panel ya
  // contesta, dicha por segunda vez y por un sitio donde no queda escrita, y
  // `basis` devuelve el valor sin su procedencia, así que dos finiquitos con
  // el mismo `basis` podían venir uno del criterio del despacho y otro del
  // teclado de quien llamó. Con ellos fuera, TODO valor llega a la aritmética
  // por `getPolicy`, y basta una guarda para las tres rutas.
  //
  // Lo que esto NO resuelve, y no se promete: la prestación pactada POR
  // EMPLEADO —30 días a un director en un despacho de 15— sigue sin dónde
  // vivir. Era el hueco que estos dos campos tapaban mal. Queda declarado.
}

/**
 * Los importes son CADENAS de cuatro decimales, no `number`.
 *
 * Lo anterior devolvía `Math.round(x * 100) / 100` sobre aritmética de coma
 * flotante. En un finiquito eso no es un redondeo de presentación: es lo que
 * se le deposita a una persona el día que se va.
 */
export interface FiniquitoResult {
  salary_pending_days: number;
  salary_pending_amount: string;
  aguinaldo_days: string;
  /** The proportional year-end bonus of the year, before what was already paid (LFT art. 87). */
  aguinaldo_proportional_amount: string;
  /**
   * The year-end bonus of the year already paid, which came off the
   * proportional one (decision review #1502): the posted paycheck lines of
   * the bonus earning type, with a pay date in the termination's year, and
   * the declared figure with its source. Its amount is the larger of the two.
   */
  aguinaldo_paid: YearEndBonusPaidInYear;
  /** What the settlement pays: the proportional amount less the amount paid, never below zero. */
  aguinaldo_amount: string;
  prima_vacacional_days: string;
  prima_vacacional_amount: string;
  /** Proportional vacation days of the current service year, less those taken (LFT art. 79). */
  vacation_proportional_days: string;
  vacation_proportional_amount: string;
  vacation_pending_amount: string;
  /** The art. 80 premium of `vacation_pending_amount`; zero when stated paid. */
  vacation_pending_premium_amount: string;
  /** Días de prima de antigüedad: 12 por año de servicio (LFT art. 162 fr. I). */
  seniority_premium_days: number;
  /** Base diaria ya topada por el art. 486, o null si no se pudo calcular. */
  seniority_premium_daily_base: string | null;
  seniority_premium_amount: string;
  /** Por qué vale lo que vale — o por qué no se pudo calcular. A key: `POST /finiquito` renders it. */
  seniority_premium_note: ErrorMessageKey;
  /** CONTRACT: that `total` has no indemnity, when the reason can owe one (LFT arts. 48 to 52); null otherwise. Rendered as the note above. */
  indemnity_note: ErrorMessageKey | null;
  /**
   * The minimum the art. 486 cap was measured with, and whose zone it is
   * (MNE-001-377). `declared_by: null` = nobody declared one: general, said so.
   */
  seniority_premium_minimum_wage: {
    zone: MinimumWageZone;
    /** null when that zone's minimum is not loaded for the date. */
    daily_amount: string | null;
    declared_by: 'employee' | 'entity' | null;
    note: string;
  };
  /**
   * The separation ISR (MNE-001-375, MNE-001-579): the exemption of LISR
   * art. 93 fr. XIII and the withholding of LISR art. 96 on the separation
   * payments ONLY. The ordinary items above keep the ordinary route, with
   * their own exemptions, on the payroll run that pays them; `total` stays
   * gross, and no net is given, since the ordinary ISR is not in it.
   */
  separation_isr: SeparationIsr;
  total: string;
  /** Cómo se llegó al número: qué antigüedad, qué tabla y qué salario diario. */
  basis: {
    years_of_service: number;
    service_year: number;
    /**
     * The vacation days of the current service year. The name stays for its
     * readers; since decision review #1509 they are the days of
     * `vacation_days_schedule`, never fewer than LFT art. 76.
     */
    vacation_days_art_76: number;
    /** The answer of `vacation_days_schedule` the days came from. */
    vacation_days_schedule: string;
    /**
     * The worker's own terms in force on the termination date (setting
     * `employee_benefit_terms`, decision review #1502). With
     * `employee_override`, `aguinaldo_days_per_year`, `prima_vacacional_pct`
     * and `vacation_days_art_76` below are the worker's, not the entity's.
     */
    benefit_terms: {
      terms: EmployeeBenefitTerms;
      /** The row in force; null when the worker has none and inherits by default. */
      id: string | null;
      effective_from: string | null;
      source: string | null;
      extra_vacation_days: number;
    };
    daily_wage: string;
    /** What the annual salary was divided by (`daily_salary_divisor`, decision review #1509). */
    daily_salary_divisor: DailySalaryDivisor;
    /**
     * The daily wage of the seniority premium's base, before the art. 486 cap:
     * the annual salary ÷ 12 ÷ 30 (÷ 52 ÷ 7 when paid by week), whatever the
     * divisor (LFT art. 89). The de-integrated SBC when that is the source.
     */
    indemnity_daily_wage: string;
    daily_wage_source: 'annual_salary' | 'sbc_desintegrado';
    /**
     * True when the daily wage was reconstructed from the SBC because the
     * employee has no annual salary: an ESTIMATE, not the contracted wage
     * (decision review #1502). False when it is the annual salary.
     */
    daily_wage_estimate: boolean;
    aguinaldo_days_per_year: number;
    prima_vacacional_pct: string;
    aguinaldo_days_worked: number;
    /** The vacation days taken in the current service year that came off the pay. */
    vacation_days_taken_current_year: number;
    /**
     * The last ordinary monthly salary (LISR art. 96, the paragraph on the
     * payments of art. 95): the daily wage × `usmo_days_per_month`. The
     * separation ISR compares the payments with it and divides by it.
     */
    last_ordinary_monthly_salary: string;
    usmo_days_per_month: UsmoDaysPerMonth;
    /** How the ISR of the USMO is taken (`usmo_isr_subsidy`). */
    usmo_isr_subsidy: UsmoIsrSubsidy;
  };
}

/** The year-end bonus of the termination year already paid, and where the figure comes from. */
export interface YearEndBonusPaidInYear {
  /** What came off the proportional year-end bonus. */
  amount: string;
  /** The sum of the posted paycheck lines of the bonus earning type paid in the year. */
  posted_amount: string;
  /** How many posted paychecks carry them. */
  posted_paychecks: number;
  declared_amount: string | null;
  declared_source: string | null;
  /** Which figure `amount` is: `none` when nothing was paid. */
  taken_from: 'none' | 'posted_payroll' | 'declared';
}

/** The earning type that pays the year-end bonus, from the one list of accrued benefits. Persisted. */
const YEAR_END_BONUS_EARNING_TYPES = ACCRUED_BENEFITS.find((b) => b.benefit === 'aguinaldo')?.earningTypes ?? [];

/**
 * The year-end bonus the employee was paid in a calendar year by posted
 * payroll: the paycheck lines of its earning type, of runs whose entry is posted and
 * not reversed, by the pay date of their period. A run calculated or approved
 * but not posted is not counted: until it is booked, it is not known paid,
 * and counting it would take the bonus from the worker on a guess.
 *
 * Scope: tenant and employee in the SQL, and the entity of the entry when the
 * context has one, as the employee read above is scoped.
 */
async function yearEndBonusPostedInYear(
  scope: { tenantId: string; entityId?: string },
  employeeId: string,
  year: number
): Promise<{ amount: Decimal; paychecks: number }> {
  const byEntity = scope.entityId !== undefined;
  const r = await query<{ amount: string; paychecks: number }>(
    `SELECT COALESCE(SUM(pe.amount), 0)::text AS amount, COUNT(DISTINCT p.id)::int AS paychecks
       FROM paychecks p
       JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.tenant_id = p.tenant_id
       JOIN pay_periods pp ON pp.id = pr.pay_period_id AND pp.tenant_id = pr.tenant_id
       JOIN journal_entries je ON je.id = pr.journal_entry_id
       JOIN paycheck_earnings pe ON pe.paycheck_id = p.id AND pe.earning_type = ANY($3)
      WHERE p.tenant_id = $1 AND p.employee_id = $2
        AND pr.status <> 'voided'
        AND ${entryStands('je')}
        AND pp.pay_date BETWEEN make_date($4, 1, 1) AND make_date($4, 12, 31)${byEntity ? ' AND je.entity_id = $5' : ''}`,
    byEntity
      ? [scope.tenantId, employeeId, YEAR_END_BONUS_EARNING_TYPES, year, scope.entityId]
      : [scope.tenantId, employeeId, YEAR_END_BONUS_EARNING_TYPES, year]
  );
  const row = r.rows[0];
  return { amount: new Decimal(row?.amount ?? 0), paychecks: Number(row?.paychecks ?? 0) };
}

/**
 * The declared year-end bonus of the year, checked at the shell: a figure that is
 * not a non-negative amount, or one without its source, is refused by key.
 */
function declaredYearEndBonus(input: FiniquitoInput): { amount: Decimal; source: string } | null {
  const raw = input.aguinaldo_paid_declared;
  if (raw === undefined) return null;
  let amount: Decimal;
  try {
    amount = new Decimal(raw);
  } catch {
    amount = new Decimal(NaN);
  }
  if (!amount.isFinite() || amount.isNegative()) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.payroll.aguinaldo_paid_declared',
      params: { value: String(raw) },
    });
  }
  const source = (input.aguinaldo_paid_declared_source ?? '').trim();
  if (source === '') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.aguinaldo_paid_declared_source' });
  }
  return { amount, source };
}

// ============================================================
// THE TWO READINGS OF THE USMO (MNE-001-374, #194)
//
// The separation ISR of LISR art. 96 (the paragraph on the payments of art.
// 95, third from the end) is the ISR of the last ordinary monthly salary
// divided by that salary. MNE-001-373 put its two open
// readings in the panel (ADR-0006): whether that ISR is gross of the tariff or
// net of the employment subsidy, and whether the USMO is the daily wage × 30
// or × 30.4. Both readers are CLOSED ON DECLARING, like
// `readEmploymentSubsidySeparateRun`: the panel accepts a free-form answer, so
// a value these readers do not know is refused and named, never mapped to the
// first option.
// ============================================================

/** The policy that decides whether the ISR of the USMO subtracts the subsidy. Its values are persisted. */
export const USMO_ISR_SUBSIDY_POLICY = 'usmo_isr_subsidy';

export type UsmoIsrSubsidy = 'gross_of_tariff' | 'net_of_subsidy';

const KNOWN_USMO_ISR_SUBSIDY: readonly UsmoIsrSubsidy[] = ['gross_of_tariff', 'net_of_subsidy'];

/** The policy that decides how many days make the USMO. Its values are persisted. */
export const USMO_DAYS_PER_MONTH_POLICY = 'usmo_days_per_month';

const KNOWN_USMO_DAYS: readonly UsmoDaysPerMonth[] = ['30', '30.4'];

function unknownValue(key: string, value: string, known: readonly string[]): AccountingError {
  return new AccountingError(
    'POLICY_VALUE_UNKNOWN',
    `${key} = "${value}" is not a value this system knows (${known.join(', ')}); nothing was calculated. ` +
      'Correct it with mnemosine pending.'
  );
}

/** Reads `usmo_isr_subsidy` for the entity. */
export async function readUsmoIsrSubsidy(ctx: PolicyContext): Promise<UsmoIsrSubsidy> {
  const { value } = await getPolicy(ctx, USMO_ISR_SUBSIDY_POLICY);
  const known = KNOWN_USMO_ISR_SUBSIDY.find((v) => v === value);
  if (!known) throw unknownValue(USMO_ISR_SUBSIDY_POLICY, value, KNOWN_USMO_ISR_SUBSIDY);
  return known;
}

/** Reads `usmo_days_per_month` for the entity. */
export async function readUsmoDaysPerMonth(ctx: PolicyContext): Promise<UsmoDaysPerMonth> {
  const { value } = await getPolicy(ctx, USMO_DAYS_PER_MONTH_POLICY);
  const known = KNOWN_USMO_DAYS.find((v) => v === value);
  if (!known) throw unknownValue(USMO_DAYS_PER_MONTH_POLICY, value, KNOWN_USMO_DAYS);
  return known;
}

interface FilaEmpleado {
  sbc: string | null;
  hire_date: string | Date;
  annual_salary: string | null;
  /** The frequency of the employee's pay schedule, when one is assigned. */
  pay_frequency?: string | null;
  entity_id: string | null;
  employee_number: string;
  employee_name: string;
}

export async function calculateFiniquito(
  input: FiniquitoInput,
  ctx: PolicyContext
): Promise<FiniquitoResult> {
  // El inquilino va DENTRO del SQL, no en un filtro posterior: la consulta
  // anterior buscaba por `id` a secas, así que un id adivinado devolvía el
  // empleado de otro despacho con su salario dentro.
  //
  // Y LA ENTIDAD TAMBIÉN (T9c · #96), que el inquilino no acota ese eje.
  // `employees` sí tiene `entity_id`, así que aquí no hace falta ningún
  // camino: basta la columna. Esta ruta es la que desmiente la regla fácil
  // —«con `requireEntityAccess` montado ya está»—: la guarda lleva aquí
  // desde D1a y aun así la sociedad hermana se liquidaba entera, sueldo
  // incluido, con sólo cambiar `x-entity-id`. La guarda valida la entidad
  // DECLARADA; acotar la consulta por ella es otra defensa, y hacen falta
  // las dos.
  //
  // Sin entidad en el contexto se acota sólo por inquilino, que es lo que
  // una `PolicyContext` sin `entityId` significa en toda la casa: «contéstame
  // por el despacho entero». Las rutas nunca llegan así — `requireEntityAccess`
  // las obliga a traerla.
  const porEntidad = ctx.entityId !== undefined;
  const result = await query<FilaEmpleado>(
    `SELECT sbc, hire_date, annual_salary, entity_id, employee_number,
            TRIM(CONCAT_WS(' ', first_name, last_name)) AS employee_name,
            (SELECT ps.frequency FROM pay_schedules ps
              WHERE ps.id = employees.pay_schedule_id AND ps.tenant_id = employees.tenant_id) AS pay_frequency
       FROM employees
      WHERE id = $1 AND tenant_id = $2${porEntidad ? ' AND entity_id = $3' : ''}`,
    porEntidad
      ? [input.employee_id, ctx.tenantId, ctx.entityId]
      : [input.employee_id, ctx.tenantId]
  );
  if (result.rows.length === 0) throw new NotFoundError('Employee');
  const e = result.rows[0];

  // La entidad la manda el EMPLEADO, no la petición: una política contestada
  // por entidad tiene que regir a quien pertenece a esa entidad. Desde T9c
  // las dos ya no pueden discrepar cuando el contexto trae entidad —la
  // consulta se niega a devolver al empleado de otra—, pero la fuente sigue
  // siendo la fila, no el token: es el orden correcto, no una coincidencia.
  const panel: PolicyContext = { tenantId: ctx.tenantId, entityId: e.entity_id ?? ctx.entityId };

  // EL PISO DE LA LEY SE COMPRUEBA CON LA FECHA DE LA BAJA, no con la de hoy.
  //
  // El panel es donde el despacho declara su criterio, y por encima del mínimo
  // ese criterio manda. Por DEBAJO no hay criterio que valga: `dias_aguinaldo
  // = 5` se aceptaba y el finiquito pagaba con cinco días, bajo los quince del
  // art. 87 LFT. La comprobación ENVUELVE la lectura en vez de ir detrás,
  // porque un valor que no pasa por ella no puede llegar a la aritmética.
  //
  // Y la fecha es la de la baja: recalcular una liquidación de 2019 contra el
  // mínimo de hoy da otra cifra, y contestar eso es para lo que la 080 le puso
  // vigencia a la ley. Es el mismo criterio con el que este archivo ya lee la
  // tarifa del ejercicio unas líneas más abajo.
  const entityYearEndBonusDays = Number(
    await exigirPisoLegal(
      'dias_aguinaldo',
      String(await getPolicyNumber(panel, 'dias_aguinaldo')),
      input.termination_date
    )
  );
  const entityPremium = await exigirPisoLegal(
    'prima_vacacional_pct',
    (await getPolicy(panel, 'prima_vacacional_pct')).value,
    input.termination_date
  );
  // The two readings of the USMO, in the employee's entity like the two above.
  const usmoIsrSubsidy = await readUsmoIsrSubsidy(panel);
  const usmoDays = await readUsmoDaysPerMonth(panel);
  // The firm's vacation days (decision review #1509): the same answer the
  // monthly provision accrues on, never below LFT art. 76.
  const vacationSchedule = await readVacationDaysSchedule(panel);
  // What the annual salary is divided by (decision review #1509): 360 by
  // default, LFT art. 89. The provision divides by the same answer.
  const divisor = await readDailySalaryDivisor(panel);

  // THE WORKER'S OWN TERMS, IN FORCE ON THE TERMINATION DATE (decision review
  // #1502). LFT arts. 87 and 80 set a floor «por lo menos», and art. 25 fr.
  // IX lets the contract agree more: a worker declared with 30 days of
  // aguinaldo was settled on the entity's 15. The figure used is the
  // resolved one, and the legal floor at the termination date is checked on
  // it (`resolveBenefitTerms`), as on the entity's answers just above.
  const termsRow =
    panel.entityId === undefined
      ? undefined
      : (
          await benefitTermsInForce({ tenantId: ctx.tenantId, entityId: panel.entityId }, input.termination_date, [
            input.employee_id,
          ])
        ).get(input.employee_id);
  const benefits = await resolveBenefitTerms(
    {
      aguinaldo_days: entityYearEndBonusDays,
      vacation_premium_rate: entityPremium,
      vacation_days_schedule: vacationSchedule.schedule,
    },
    termsRow,
    input.termination_date
  );
  const diasAguinaldo = benefits.aguinaldo_days;
  const primaPct = benefits.vacation_premium_rate;

  // La tabla del art. 76 hace falta ANTES del salario: el factor de
  // integración se arma con los días de vacaciones del año en curso.
  const cumplidos = aniosDeServicioCumplidos(
    aFechaUtc(e.hire_date),
    aFechaUtc(input.termination_date)
  );
  const diasVacaciones = diasDeVacacionesPorAnio(cumplidos + 1, benefits.vacation_days_schedule);

  // The legal parameters at the termination date: the SBC ceiling below and
  // the minimum wage of the seniority premium further down read them.
  const anioBaja = new Date(input.termination_date).getUTCFullYear();
  const params = await getTaxParameters('MX', anioBaja, input.termination_date);

  // EL SALARIO DIARIO, NO EL INTEGRADO.
  //
  // El orden estaba invertido: se prefería el SBC y sólo se caía al salario
  // contratado si faltaba. El SBC es el salario diario INTEGRADO —lleva dentro
  // el aguinaldo y la prima prorrateados, porque es la base de las cuotas del
  // IMSS (LSS art. 27)—, así que el aguinaldo se calculaba sobre una base
  // inflada: aguinaldo sobre el aguinaldo. Para prestaciones de la LFT rige el
  // salario diario, y el salario contratado es el único que lo dice sin
  // reconstruirlo.
  //
  // AND NEVER A DAILY WAGE OF ZERO (decision review #1502). With no salary
  // captured the shell used '0.0000' and answered a settlement of 0.00, and
  // `if (e.annual_salary)` let a captured '0.00' through: NUMERIC comes back
  // as a string, and '0.00' is truthy. The base is the wage of the day the
  // right arises (LFT art. 89), and a settlement that pays nothing of what
  // was earned is a waiver LFT art. 33 voids. The monthly
  // accrual already refuses the same worker; the settlement refuses it too,
  // naming the employee and the field to capture.
  const employee = { employee: e.employee_name, number: e.employee_number };
  const prestaciones = {
    dias_aguinaldo: diasAguinaldo,
    dias_vacaciones: diasVacaciones,
    prima_vacacional_pct: primaPct,
  };
  let salarioDiario: string;
  let indemnityWage: string;
  let fuente: FiniquitoResult['basis']['daily_wage_source'];
  if (e.annual_salary !== null) {
    if (!new Decimal(e.annual_salary).gt(0)) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.payroll.settlement_salary_zero', params: { ...employee, value: e.annual_salary } },
        'annual_salary'
      );
    }
    // The divisor is the panel's, read the same way by the D1 provision: two
    // divisors for one column would leave 2202 to 2204 with a residue the
    // settlement never extinguishes (`dailyWageFromAnnualSalary`). The
    // seniority premium's base divides by 30 or 7 whatever it says.
    salarioDiario = dailyWageFromAnnualSalary(e.annual_salary, divisor.value);
    indemnityWage = indemnityDailyWage(e.annual_salary, e.pay_frequency);
    fuente = 'annual_salary';
  } else if (e.sbc !== null && new Decimal(e.sbc).gt(0)) {
    // Respaldo: se des-integra para volver al salario diario. An ESTIMATE, and
    // `basis.daily_wage_estimate` says so. It is refused when the SBC is the
    // LSS art. 28 ceiling at the termination date: a capped SBC hides the real
    // wage, and de-integrating it would settle a high earner on the ceiling.
    // The ceiling is the IMSS engine's: 25 × the UMA in force on the date.
    const ceiling = new Decimal(requiredParameter(params, 'uma_daily', 'MX', anioBaja)).times(SBC_CEILING_UMA);
    if (new Decimal(e.sbc).gte(ceiling)) {
      throw new ValidationError(
        {
          key: 'error.VALIDATION_ERROR.payroll.settlement_sbc_at_ceiling',
          params: {
            ...employee,
            sbc: new Decimal(e.sbc).toFixed(2),
            ceiling: ceiling.toFixed(2),
            date: input.termination_date,
          },
        },
        'annual_salary'
      );
    }
    salarioDiario = salarioDiarioDesdeSbc(e.sbc, prestaciones);
    indemnityWage = salarioDiario;
    fuente = 'sbc_desintegrado';
  } else {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.payroll.settlement_salary_missing', params: employee },
      'annual_salary'
    );
  }

  // EL MÍNIMO CON EL QUE SE TOPA LA PRIMA, A LA FECHA DE LA BAJA.
  //
  // A la fecha de la baja y no a la de hoy: un finiquito de enero recalculado
  // en marzo tiene que seguir topándose con el mínimo de enero. Y el de la ZONA
  // del lugar de trabajo (art. 486): la del empleado si la tiene, si no la de la
  // entidad (MNE-001-377). Sin zona declarada es la general, y el resultado lo
  // dice (decisión MNE-001-376).
  // EL TIPO NO ES UNA COMPROBACIÓN (WIT-02). `termination_reason` es
  // obligatorio en TypeScript, pero `POST /finiquito` pasa `req.body` tal cual:
  // una petición vieja o mal formada llega con el campo AUSENTE, y
  // `devengaPrimaDeAntiguedad(undefined, años)` lo lee como «no es renuncia» y
  // concede la prima como si fuera un despido. Sobre el caso medido son
  // 113 414.40 pagados de más a quien renunció con menos de quince años.
  //
  // Se valida aquí y no en la ruta porque la cáscara es lo que TODOS los
  // llamadores atraviesan; la ruta sólo traduce el error a 4xx.
  if (!MOTIVOS_DE_BAJA.includes(input.termination_reason)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.payroll.termination_reason',
      params: { known: MOTIVOS_DE_BAJA.join(', ') },
    });
  }

  // Same reason: the shell is what every caller crosses. A negative count
  // would ADD days to the vacation pay.
  const daysTaken = input.vacation_days_taken_current_year ?? 0;
  if (!Number.isFinite(daysTaken) || daysTaken < 0) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.payroll.vacation_days_taken',
      params: { value: String(input.vacation_days_taken_current_year) },
    });
  }

  const declared = declaredYearEndBonus(input);

  const zone = await minimumWageZoneOf({ tenantId: ctx.tenantId, entityId: panel.entityId }, input.employee_id);
  const salarioMinimo = dailyMinimumWageFor(params, zone.zone);

  // ONE YEAR-END BONUS A YEAR (LFT art. 87, decision review #1502). The larger of
  // the posted lines and the declared total comes off: the declared figure is
  // the year's total as the firm knows it, so the two are never added.
  const posted = await yearEndBonusPostedInYear(
    { tenantId: ctx.tenantId, entityId: panel.entityId },
    input.employee_id,
    aFechaUtc(input.termination_date).getUTCFullYear()
  );
  const fromDeclared = declared !== null && declared.amount.greaterThan(posted.amount);
  const paidInYear = fromDeclared ? declared.amount : posted.amount;
  const yearEndBonusPaid: YearEndBonusPaidInYear = {
    amount: paidInYear.toFixed(4),
    posted_amount: posted.amount.toFixed(4),
    posted_paychecks: posted.paychecks,
    declared_amount: declared ? declared.amount.toFixed(4) : null,
    declared_source: declared ? declared.source : null,
    taken_from: fromDeclared ? 'declared' : paidInYear.greaterThan(0) ? 'posted_payroll' : 'none',
  };

  const d: DesgloseFiniquito = calcularFiniquito({
    fecha_alta: e.hire_date,
    fecha_baja: input.termination_date,
    pagado_hasta: input.last_paid_through,
    salario_diario: salarioDiario,
    indemnity_daily_wage: indemnityWage,
    dias_vacaciones_pendientes: input.pending_vacation_days ?? 0,
    vacation_days_schedule: benefits.vacation_days_schedule,
    pending_vacation_premium_paid: input.pending_vacation_premium_paid === true,
    vacation_days_taken_current_year: daysTaken,
    taken_vacation_premium_paid: input.taken_vacation_premium_paid === true,
    dias_aguinaldo_por_anio: diasAguinaldo,
    aguinaldo_paid_in_year: yearEndBonusPaid.amount,
    prima_vacacional_pct: primaPct,
    motivo_baja: input.termination_reason,
    salario_minimo_diario: salarioMinimo,
  });

  // THE SEPARATION ISR (MNE-001-375, MNE-001-579): on the seniority premium
  // ALONE, the only separation payment this settlement computes. The
  // vacation pay and its premiums are ordinary income (separation-isr-math.ts):
  // the premium's LISR art. 93 fr. XIV cap is the payslip engine's, and the
  // vacation days have no exemption. A premium
  // «SIN CALCULAR» (a base of null with days owed) goes as null, never as
  // zero. The USMO is the one `basis` reports, and the panel the employee's.
  const usmo = lastOrdinaryMonthlySalary(d.salario_diario, usmoDays);
  const separationIsr = await calculateSeparationIsr({
    payments:
      d.prima_antiguedad_base_diaria === null && d.prima_antiguedad_dias > 0 ? null : d.prima_antiguedad_importe,
    hireDate: e.hire_date,
    terminationDate: input.termination_date,
    usmo,
    usmoIsrSubsidy,
    panel,
  });

  return {
    salary_pending_days: d.salario_pendiente_dias,
    salary_pending_amount: d.salario_pendiente_importe,
    aguinaldo_days: d.aguinaldo_dias,
    aguinaldo_proportional_amount: d.aguinaldo_proportional_amount,
    aguinaldo_paid: yearEndBonusPaid,
    aguinaldo_amount: d.aguinaldo_importe,
    prima_vacacional_days: d.prima_vacacional_dias,
    prima_vacacional_amount: d.prima_vacacional_importe,
    vacation_proportional_days: d.vacation_proportional_days,
    vacation_proportional_amount: d.vacation_proportional_amount,
    vacation_pending_amount: d.vacaciones_pendientes_importe,
    vacation_pending_premium_amount: d.vacation_pending_premium_amount,
    seniority_premium_days: d.prima_antiguedad_dias,
    seniority_premium_daily_base: d.prima_antiguedad_base_diaria,
    seniority_premium_amount: d.prima_antiguedad_importe,
    seniority_premium_note: d.prima_antiguedad_nota,
    indemnity_note: input.termination_reason === 'despido' || input.termination_reason === 'rescision_por_el_trabajador'
      ? { key: 'payroll.finiquito.indemnity.not_included', params: { reason: input.termination_reason } }
      : null,
    seniority_premium_minimum_wage: {
      zone: zone.zone,
      daily_amount: salarioMinimo ?? null,
      declared_by: zone.declaredBy,
      note: zone.declaredBy
        ? `${zone.zone} zone, declared by the ${zone.declaredBy}`
        : 'General zone by default: the entity has not declared its minimum wage zone. Declare it with ' +
          'mnemosine entity edit <entity> --minimum-wage-zone general|northern_border',
    },
    separation_isr: separationIsr,
    total: d.total,
    basis: {
      years_of_service: d.antiguedad_anios_cumplidos,
      service_year: d.anio_de_servicio_en_curso,
      vacation_days_art_76: d.dias_vacaciones_del_anio,
      vacation_days_schedule: vacationSchedule.value,
      benefit_terms: {
        terms: benefits.terms,
        id: benefits.terms_id,
        effective_from: benefits.effective_from,
        source: benefits.source,
        extra_vacation_days: benefits.extra_vacation_days,
      },
      daily_wage: d.salario_diario,
      daily_salary_divisor: divisor.value,
      indemnity_daily_wage: indemnityWage,
      daily_wage_source: fuente,
      daily_wage_estimate: fuente === 'sbc_desintegrado',
      aguinaldo_days_per_year: diasAguinaldo,
      prima_vacacional_pct: primaPct,
      aguinaldo_days_worked: d.aguinaldo_dias_trabajados,
      vacation_days_taken_current_year: daysTaken,
      last_ordinary_monthly_salary: usmo,
      usmo_days_per_month: usmoDays,
      usmo_isr_subsidy: usmoIsrSubsidy,
    },
  };
}
