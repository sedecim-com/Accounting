import Decimal from 'decimal.js';
import { ValidationError, type ErrorMessageKey } from '../../../utils/errors.js';

// ============================================================
// LA ARITMÉTICA DEL FINIQUITO, SIN POSTGRES (D1a)
//
// Este archivo existe por lo mismo que `depreciation-math.ts` en F06a y
// `reconciliation-math.ts` en F05c: la cuenta estaba ENCERRADA dentro de
// `calculateFiniquito`, que abre una conexión antes de sumar nada. Para
// ejercitar un tramo de la tabla del art. 76 había que sembrar un empleado;
// por eso la tabla llevaba años pagando de menos sin que ninguna prueba lo
// dijera. Aquí un tramo es una llamada de una línea.
//
// Y no era teórico. Las TRES REPARACIONES que trae este módulo son dinero que
// hoy se paga mal a personas, cada una junto al código que la aplica:
//
//   1 · `diasDeVacacionesPorAnio` — la tabla del art. 76 crecía «+2 cada cinco
//       años» contando los quinquenios desde el año 9 en vez del 5, así que a
//       partir del año 11 pagaba DOS DÍAS DE MENOS en cuatro de cada cinco
//       años de antigüedad.
//   2 · el aguinaldo de `calcularFiniquito` — el proporcional se prorrateaba
//       desde el 1 de enero SIN MIRAR LA FECHA DE ALTA: quien entró a mitad de
//       año cobraba el año entero (art. 87).
//   3 · `salarioDiarioDesdeSbc` — la cuota diaria salía del SBC, que ya lleva
//       DENTRO el aguinaldo y la prima vacacional, así que el aguinaldo se
//       calculaba sobre una base inflada. Para prestaciones rige el salario
//       diario; el integrado es para las cuotas del IMSS.
//
// Y todo en `Decimal` con cadenas de cuatro decimales. Lo anterior era `float`
// con `Math.round(x * 100) / 100`: un finiquito calculado en coma flotante es
// un pago mal hecho a una persona, no un detalle de estilo.
//
// LO QUE ESTE MÓDULO NO DECIDE. No lee el panel de políticas. Recibe los días
// de aguinaldo y el porcentaje de prima ya resueltos y devuelve el desglose;
// de dónde salen es cosa del servicio. Un módulo puro que consultara el panel
// dejaría de ser puro por la puerta de atrás.
// ============================================================

/** Los decimales del dinero en este sistema. No se recorta a dos. */
const DECIMALES = 4;

/**
 * El divisor del factor de integración. 365 aquí es la constante de la LSS
 * art. 27, no una aproximación del calendario: el año bisiesto se cuenta
 * aparte, en `diasDelEjercicio`.
 *
 * NO ES EL DIVISOR DEL SUELDO ANUAL NI EL LARGO DEL AÑO NATURAL, aunque los
 * tres valgan 365 hoy. Son tres cantidades de sitios distintos —la LSS, el
 * calendario y una convención de nómina que el despacho puede querer cambiar—
 * y coinciden en el número por casualidad. Cuando tres conceptos comparten una
 * constante «porque dan lo mismo», tocar uno mueve los tres en silencio; el
 * comentario de `DIAS_PARA_SALARIO_DIARIO` mide cuánto costaba.
 */
const DIAS_DEL_ANIO_LSS = 365;

/**
 * Días naturales de un año común. Esto es calendario, no derecho: lo usa
 * `diasDelEjercicio`, que devuelve 366 cuando el año lo es.
 */
const DIAS_DEL_ANIO_NATURAL = 365;

/**
 * The divisor of the annual salary for the MINIMUM-WAGE TEST alone
 * (`salarioDiarioDesdeSueldoAnual`, read by minimum-wage-worker.ts), which
 * decision review #1509 leaves to a review of its own. The settlement and the
 * monthly provision divide by the panel's `daily_salary_divisor` instead
 * (`dailyWageFromAnnualSalary`).
 *
 * WHY IT HAS ITS OWN CONSTANT, measured: while this divisor was the same
 * constant as the integration factor and the calendar year, setting it to 360
 * also moved the integration factor from 1.0493150684 to 1.05 (every SBC this
 * system integrates or de-integrates) and made `diasDelEjercicio` return 360
 * for a common year (15.2083 days of aguinaldo for a whole year, not 15). A
 * payroll convention cannot have that reach.
 */
const DIAS_PARA_SALARIO_DIARIO = 365;

// ============================================================
// LFT art. 76 — la tabla de vacaciones («vacaciones dignas», 2023)
// ============================================================

/**
 * Días de vacaciones que corresponden al AÑO DE SERVICIO en curso.
 *
 * El parámetro es el año de antigüedad en base 1: `1` es el primer año de la
 * relación, `13` es el decimotercero. No son «años cumplidos» — quien cumplió
 * 12 años está en su año 13.
 *
 * Texto del art. 76 reformado: doce días el primer año y dos más por cada año
 * siguiente hasta veinte al quinto; «después del quinto año, el periodo de
 * vacaciones aumentará en dos días por cada cinco de servicios».
 *
 *   año 1 → 12 · 2 → 14 · 3 → 16 · 4 → 18 · 5 → 20
 *   6-10 → 22 · 11-15 → 24 · 16-20 → 26 · 21-25 → 28 · 26-30 → 30
 *
 * POR QUÉ ESTABA MAL. La versión anterior devolvía `22` para todo el rango
 * 6-9 y luego `22 + Math.floor((años - 9) / 5) * 2` contando desde el año 9.
 * Ese corrimiento de cuatro años hace que el escalón llegue tarde: en el año
 * 11 —donde la tabla ya dice 24— seguía devolviendo 22, y sólo acertaba uno de
 * cada cinco años (el 14, el 19, el 24…). Dos días de vacaciones de menos son
 * dos días de prima vacacional de menos en cada finiquito desde el año 11.
 *
 * SIN TOPE A PROPÓSITO. La tabla que publica la STPS termina en 26-30 años,
 * y por eso las pruebas recorren 1..30. Pero el artículo no cierra la
 * progresión: «dos días por cada cinco de servicios» sigue corriendo, así que
 * el año 31 son 32 días. Recortar en 30 volvería a pagar de menos, que es
 * justo el defecto que este módulo repara.
 *
 * `schedule` is the panel's `vacation_days_schedule`, already resolved
 * (decision review #1509). Without it, the art. 76 table: the key's default.
 */
export function diasDeVacacionesPorAnio(
  serviceYear: number,
  schedule: VacationDaysSchedule = LFT_ART_76_SCHEDULE
): number {
  const year = Math.max(1, Math.floor(serviceYear));
  return firmVacationDays(year, schedule) + (schedule.employeeExtraDays ?? 0);
}

/** The entity's answer alone, before a worker's own extra days. */
function firmVacationDays(year: number, schedule: VacationDaysSchedule): number {
  const law = lftArt76Days(year);
  if (schedule.kind === 'lft_art_76_plus_days') return law + schedule.extraDays;
  if (schedule.kind === 'firm_table') {
    // Past its last row the table carries that row on, and the law still
    // floors it: art. 76 keeps growing two days every five years, and a
    // finite table can never go below it (decision review #1509).
    const rows = schedule.days;
    return year <= rows.length ? rows[year - 1] : Math.max(rows[rows.length - 1], law);
  }
  return law;
}

/**
 * The entity's schedule with a worker's own extra days on top of every
 * service year (setting `employee_benefit_terms`, decision review #1502):
 * LFT art. 25 fr. IX lets the contract agree more vacation than the firm's
 * answer. Zero gives the schedule back untouched.
 */
export function withEmployeeExtraVacationDays(schedule: VacationDaysSchedule, extraDays: number): VacationDaysSchedule {
  return extraDays > 0 ? { ...schedule, employeeExtraDays: extraDays } : schedule;
}

/** The table of LFT art. 76 itself, for a service year in base 1. */
function lftArt76Days(anioDeServicio: number): number {
  const anio = Math.max(1, Math.floor(anioDeServicio));
  // Primer quinquenio: 12 el primer año, +2 por cada año, hasta 20 al quinto.
  if (anio <= 5) return 10 + anio * 2;
  // Del sexto en adelante el incremento es por QUINQUENIO, no por año:
  // ceil((año - 5) / 5) da 1 para 6-10, 2 para 11-15, 3 para 16-20…
  const quinquenios = Math.ceil((anio - 5) / 5);
  return 20 + quinquenios * 2;
}

// ============================================================
// The firm's vacation days: `vacation_days_schedule` (decision review #1509)
// ============================================================

/**
 * How many vacation days the firm grants per service year, as the panel key
 * `vacation_days_schedule` says. LFT art. 76 is a floor of twelve working
 * days, never a ceiling: a firm that grants more had both its settlement and
 * its vacation provision computed on the legal table. The service resolves the key; this module only applies it.
 */
export type VacationDaysSchedule = (
  | { kind: 'lft_art_76' }
  | { kind: 'lft_art_76_plus_days'; extraDays: number }
  | { kind: 'firm_table'; days: readonly number[] }
) & {
  /**
   * A worker's own days over the entity's answer, every service year
   * (`withEmployeeExtraVacationDays`). Never stored in the panel: the panel
   * is the entity's, and this comes from `employee_benefit_terms`.
   */
  readonly employeeExtraDays?: number;
};

export const LFT_ART_76_SCHEDULE: VacationDaysSchedule = { kind: 'lft_art_76' };

/** The three answers of `vacation_days_schedule`, before their parameter. */
export const VACATION_DAYS_SCHEDULES = ['lft_art_76', 'lft_art_76_plus_days', 'firm_table'] as const;

/**
 * Reads an answer of `vacation_days_schedule`. The two answers that carry a
 * figure carry it after a colon, in the one value the panel stores:
 *
 *   lft_art_76                    the art. 76 table
 *   lft_art_76_plus_days:2        the art. 76 table plus 2 days every year
 *   firm_table:14,16,18,20,22     days of service years 1, 2, 3…; past the
 *                                 last row that row carries on, floored by art. 76
 *
 * NOTE: every day count is a whole number, and a firm table row below art. 76
 * for its year is refused, whatever the firm meant: art. 76 admits no fewer
 * days in any case. `pending define` refuses it before it is filed,
 * and the readers refuse it again for a value filed another way.
 */
export function parseVacationDaysSchedule(value: string): VacationDaysSchedule {
  const raw = value.trim();
  const colon = raw.indexOf(':');
  const kind = colon < 0 ? raw : raw.slice(0, colon).trim();
  const parameter = colon < 0 ? null : raw.slice(colon + 1).trim();
  const refuse = (
    key: 'unknown' | 'no_parameter' | 'extra_days' | 'table_format' | 'below_art_76',
    params: Record<string, string | number> = {}
  ): never => {
    throw new ValidationError(
      { key: `error.VALIDATION_ERROR.payroll.vacation_days_schedule.${key}`, params: { value: raw, ...params } },
      'value'
    );
  };
  const wholeDays = (text: string): number | null => (/^\d+$/.test(text) ? Number(text) : null);

  if (kind === 'lft_art_76') {
    if (parameter !== null) refuse('no_parameter');
    return LFT_ART_76_SCHEDULE;
  }
  if (kind === 'lft_art_76_plus_days') {
    const extra = parameter === null ? null : wholeDays(parameter);
    if (extra === null || extra < 1) refuse('extra_days');
    return { kind, extraDays: extra as number };
  }
  if (kind === 'firm_table') {
    const rows = (parameter ?? '').split(',').map((r) => wholeDays(r.trim()));
    if (parameter === null || parameter === '' || rows.some((r) => r === null)) refuse('table_format');
    const days = rows as number[];
    days.forEach((d, i) => {
      if (d < lftArt76Days(i + 1)) refuse('below_art_76', { year: i + 1, days: d, floor: lftArt76Days(i + 1) });
    });
    return { kind, days };
  }
  return refuse('unknown', { known: VACATION_DAYS_SCHEDULES.join(', ') });
}

// ============================================================
// Fechas — todo en UTC y a día entero
// ============================================================

/**
 * Normaliza a medianoche UTC.
 *
 * Acepta las dos formas en las que una fecha llega hasta aquí: la cadena
 * `YYYY-MM-DD` del cuerpo de la petición y el `Date` que el driver de Postgres
 * construye para una columna `DATE` —a medianoche LOCAL, no UTC—. Leer el
 * segundo con `getUTC*` corre la fecha un día en cualquier huso al oeste de
 * Greenwich, que es exactamente donde está México.
 */
export function aFechaUtc(valor: string | Date): Date {
  if (valor instanceof Date) {
    return new Date(Date.UTC(valor.getFullYear(), valor.getMonth(), valor.getDate()));
  }
  const [anio, mes, dia] = valor.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(anio, (mes ?? 1) - 1, dia ?? 1));
}

const MS_POR_DIA = 86_400_000;

/** Días enteros de `a` a `b`, sin contar el día de inicio. Puede ser negativo. */
function diasEntre(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / MS_POR_DIA);
}

/**
 * Días trabajados de `a` a `b` contando AMBOS extremos. Nunca negativo.
 *
 * SE EXPORTA DESDE D1, y por la misma razón por la que `amortization-math.ts`
 * importa el calendario de `depreciation-math.ts` en vez de copiarlo: el motor
 * de provisiones cuenta con esta misma cuenta los días devengados de un mes, y
 * dos copias de «del 20 al 31 son doce» son dos sitios donde el error de un día
 * puede reaparecer por separado. Ese error de un día ya se pagó una vez aquí:
 * el aguinaldo del finiquito se comía el día de la baja.
 */
export function diasInclusive(a: Date, b: Date): number {
  return Math.max(0, diasEntre(a, b) + 1);
}

function esBisiesto(anio: number): boolean {
  return (anio % 4 === 0 && anio % 100 !== 0) || anio % 400 === 0;
}

/**
 * Días naturales del ejercicio: 366 si es bisiesto.
 *
 * Prorratear siempre entre 365 le daría a quien trabajó un año bisiesto
 * completo 366/365 = 15.04 días de aguinaldo, más que el año entero. El
 * divisor tiene que ser el mismo año que se está midiendo.
 */
export function diasDelEjercicio(anio: number): number {
  return esBisiesto(anio) ? 366 : DIAS_DEL_ANIO_NATURAL;
}

/**
 * Años de servicio CUMPLIDOS, contados por aniversario de calendario.
 *
 * No por `Math.floor(días / 365)`: esa división mete el día bisiesto en la
 * cuenta y adelanta el aniversario de quien lleva suficientes años, justo en
 * el tramo donde la tabla del art. 76 cambia de escalón.
 */
export function aniosDeServicioCumplidos(alta: Date, baja: Date): number {
  let anios = baja.getUTCFullYear() - alta.getUTCFullYear();
  const meses = baja.getUTCMonth() - alta.getUTCMonth();
  if (meses < 0 || (meses === 0 && baja.getUTCDate() < alta.getUTCDate())) anios -= 1;
  return Math.max(0, anios);
}

/** El aniversario de alta más reciente en o antes de `baja`. */
function ultimoAniversario(alta: Date, baja: Date): Date {
  const cumplidos = aniosDeServicioCumplidos(alta, baja);
  const aniversario = new Date(
    Date.UTC(alta.getUTCFullYear() + cumplidos, alta.getUTCMonth(), alta.getUTCDate())
  );
  // Un alta del 29 de febrero desborda al 1 de marzo en los años no bisiestos.
  // Es la convención habitual y se deja explícita en vez de escondida.
  return aniversario > baja ? alta : aniversario;
}

// ============================================================
// Factor de integración — y cómo deshacerlo
// ============================================================

export interface PrestacionesAnuales {
  /** Días de aguinaldo por año (política `dias_aguinaldo`, mínimo legal 15). */
  dias_aguinaldo: number;
  /** Días de vacaciones del año de servicio en curso (art. 76). */
  dias_vacaciones: number;
  /** Prima vacacional como fracción (política `prima_vacacional_pct`, mínimo 0.25). */
  prima_vacacional_pct: string;
}

/**
 * Factor de integración del salario (LSS art. 27):
 *
 *   FI = (365 + días de aguinaldo + días de vacaciones × prima) / 365
 *
 * Es lo que separa el salario diario del salario base de cotización.
 */
export function factorDeIntegracion(p: PrestacionesAnuales): Decimal {
  const prestaciones = new Decimal(p.dias_aguinaldo).plus(
    new Decimal(p.dias_vacaciones).times(new Decimal(p.prima_vacacional_pct))
  );
  return new Decimal(DIAS_DEL_ANIO_LSS).plus(prestaciones).dividedBy(DIAS_DEL_ANIO_LSS);
}

/** The two answers of `daily_salary_divisor` (decision review #1509). Its values are persisted. */
export type DailySalaryDivisor = '360' | '365';

export const DAILY_SALARY_DIVISORS: readonly DailySalaryDivisor[] = ['360', '365'];

/**
 * THE DAILY WAGE OF THE BENEFITS, from the annual salary captured, divided by
 * the panel's `daily_salary_divisor` (decision review #1509).
 *
 * LFT art. 89 par. 3 turns a salary fixed by month into a daily one by
 * dividing it by thirty, so twelve months are 360 days, the default: an
 * annual salary of 120 000.00 is 333.3333 a day, where ÷ 365 gave 328.7671,
 * and every aguinaldo, vacation day and premium was 1.37 % short. 365 stays
 * as the firm's other answer.
 *
 * ONE FUNCTION FOR BOTH ENGINES. `employees.annual_salary` feeds two figures
 * that must match to the cent: what the settlement pays on the day of the
 * termination and what the monthly provision accrued all year in 2202 to 2204.
 * If each divided on its own, the provision of twelve months would not
 * extinguish what the settlement pays, and the liability would keep a residue
 * no close clears. Both call this with the answer of the same key.
 *
 * In `Decimal`, not `Number(x) / 360`: the daily wage multiplies every concept.
 */
export function dailyWageFromAnnualSalary(annualSalary: string | number, divisor: DailySalaryDivisor): string {
  return new Decimal(annualSalary).dividedBy(divisor).toFixed(DECIMALES);
}

/**
 * THE DAILY WAGE OF AN INDEMNITY BASE, whatever `daily_salary_divisor` says
 * (decision review #1509). LFT art. 89 sets the base of the indemnities, and
 * its third paragraph divides a salary fixed by week by seven and one fixed by
 * month by thirty. In this settlement that base is the seniority premium's:
 * art. 162 fr. II takes its salary from arts. 485 and 486.
 *
 * NOTE: a worker paid by week (or every two weeks) is taken to have an annual
 * salary of 52 weeks, so the day is ÷ 52 ÷ 7; any other, ÷ 12 ÷ 30.
 */
export function indemnityDailyWage(annualSalary: string | number, payFrequency: string | null | undefined): string {
  const annual = new Decimal(annualSalary);
  const byWeek = payFrequency === 'weekly' || payFrequency === 'biweekly';
  return (byWeek ? annual.dividedBy(52).dividedBy(7) : annual.dividedBy(12).dividedBy(30)).toFixed(DECIMALES);
}

/**
 * THE DAILY WAGE OF THE MINIMUM-WAGE TEST: the annual salary ÷ 365.
 *
 * Only minimum-wage-worker.ts reads it: the ISR exemption, the overtime
 * exemption and the IMSS quota of LSS art. 36 ask whether the contractual
 * daily wage is the minimum. Decision review #1509 moved the settlement and
 * the provision to `dailyWageFromAnnualSalary` and leaves this test, whose
 * divisor is reviewed separately, where it was.
 */
export function salarioDiarioDesdeSueldoAnual(sueldoAnual: string | number): string {
  return new Decimal(sueldoAnual).dividedBy(DIAS_PARA_SALARIO_DIARIO).toFixed(DECIMALES);
}

/** The two day counts of a month the panel offers for the USMO (`usmo_days_per_month`). */
export type UsmoDaysPerMonth = '30' | '30.4';

/**
 * The last ordinary monthly salary (USMO) of LISR art. 96 (the paragraph on the
 * payments of art. 95, third from the end): the
 * daily wage times the days of a month the firm chose in the panel (MNE-001-374,
 * decided in MNE-001-373). 30 follows LFT art. 89, which divides a monthly
 * salary by thirty to get the daily wage; 30.4 is the month of the monthly
 * tariff. The separation ISR (separation-isr.ts) divides the ISR of this figure by it.
 */
export function lastOrdinaryMonthlySalary(dailyWage: string, daysPerMonth: UsmoDaysPerMonth): string {
  return new Decimal(dailyWage).times(daysPerMonth).toFixed(DECIMALES);
}

/**
 * Recupera el salario diario a partir del SBC deshaciendo la integración.
 *
 * POR QUÉ HACE FALTA. El SBC es el salario diario INTEGRADO: ya trae dentro el
 * aguinaldo y la prima vacacional prorrateados, porque para eso existe —es la
 * base de las cuotas obrero-patronales del IMSS—. Tomarlo como cuota diaria
 * para calcular el aguinaldo cobra aguinaldo sobre el aguinaldo, y la prima
 * sobre la prima. Las prestaciones de la LFT se calculan sobre el salario
 * diario; el integrado no tiene nada que hacer aquí.
 *
 * Es una RECONSTRUCCIÓN, no un dato: el SBC está topado en 25 UMA, así que
 * des-integrar un SBC topado subestima al que gana por encima del tope. La
 * fuente fiable sigue siendo el salario contratado, y este camino es el
 * respaldo para cuando no está capturado.
 */
export function salarioDiarioDesdeSbc(sbc: string, p: PrestacionesAnuales): string {
  return new Decimal(sbc).dividedBy(factorDeIntegracion(p)).toFixed(DECIMALES);
}

// ============================================================
// El finiquito
// ============================================================

export interface EntradaFiniquito {
  fecha_alta: string | Date;
  fecha_baja: string | Date;
  /** Último día ya cubierto por una nómina ordinaria. */
  pagado_hasta: string | Date;
  /** Salario diario NO integrado, como cadena. */
  salario_diario: string;
  /**
   * The daily wage of the indemnity base (`indemnityDailyWage`): the seniority
   * premium is computed on it. Default: `salario_diario` (decision review #1509).
   */
  indemnity_daily_wage?: string;
  /** Días de vacaciones de años ya cumplidos que quedaron sin disfrutar. */
  dias_vacaciones_pendientes?: number;
  /** The panel's `vacation_days_schedule`, resolved. Default: the art. 76 table. */
  vacation_days_schedule?: VacationDaysSchedule;
  /**
   * The art. 80 premium of the pending days above was already paid.
   * Default false: the premium goes with the days unless it is stated paid
   * (decision review #1509).
   */
  pending_vacation_premium_paid?: boolean;
  /**
   * Vacation days already taken in the CURRENT service year (default 0).
   * They come off the proportional days the settlement pays (LFT art. 79).
   */
  vacation_days_taken_current_year?: number;
  /**
   * The art. 80 premium of those taken days was already paid with them.
   * Default false: the premium of the year stays on every proportional day.
   */
  taken_vacation_premium_paid?: boolean;
  /** Política `dias_aguinaldo` (LFT art. 87 fija 15 como mínimo). */
  dias_aguinaldo_por_anio: number;
  /**
   * The year-end bonus of the termination's calendar year already paid
   * (default 0). LFT art. 87 grants one a year, so what was paid comes off
   * the proportional one, never below zero (decision review #1502).
   */
  aguinaldo_paid_in_year?: string;
  /** Política `prima_vacacional_pct` (LFT art. 80 fija 0.25 como mínimo). */
  prima_vacacional_pct: string;
  /**
   * POR QUÉ SE SEPARA, y no es un adorno: decide si hay prima de antigüedad.
   *
   * El art. 162 fr. III la paga a quien RENUNCIA sólo con quince años
   * cumplidos, pero a quien es DESPEDIDO «independientemente de la
   * justificación o injustificación del despido» —sin umbral—, a quien se
   * separa por causa justificada (art. 51) y, por la fr. V, a los
   * beneficiarios en caso de muerte, «cualquiera que sea su antigüedad».
   *
   * Es OBLIGATORIO a propósito: sin él no se puede saber si se debe la
   * prestación más grande del finiquito, y un valor por omisión la callaría
   * justo en el caso que más dinero mueve.
   */
  motivo_baja: MotivoDeBaja;
  /**
   * Salario mínimo diario de la ZONA donde se presta el trabajo, con el que se
   * topa la base de la prima (arts. 485 y 486 LFT).
   *
   * Va como entrada y no se lee de la base aquí porque esta función es PURA:
   * quien la llama trae el parámetro vigente A LA FECHA DE LA BAJA y dice con
   * cuál calculó. Si falta, no se inventa: la prima sale sin calcular y el
   * desglose lo dice.
   */
  salario_minimo_diario?: string;
}

/**
 * Los supuestos del art. 162 fr. III y V que este cálculo distingue.
 *
 * `renuncia` es el único con umbral de antigüedad (quince años). El despido
 * paga prima sea justificado o no — es la mitad que más se pasa por alto.
 */
export type MotivoDeBaja = 'renuncia' | 'despido' | 'rescision_por_el_trabajador' | 'muerte';

/** Todo el dinero en cadenas de cuatro decimales. Ni un `number` de importe. */
export interface DesgloseFiniquito {
  antiguedad_anios_cumplidos: number;
  anio_de_servicio_en_curso: number;
  dias_vacaciones_del_anio: number;
  salario_diario: string;
  salario_pendiente_dias: number;
  salario_pendiente_importe: string;
  aguinaldo_dias_trabajados: number;
  aguinaldo_dias: string;
  /** The proportional year-end bonus of the year, before what was already paid (LFT art. 87). */
  aguinaldo_proportional_amount: string;
  /** The year-end bonus of the year already paid, as the caller resolved it. */
  aguinaldo_paid_amount: string;
  /** What the settlement pays: the proportional less the paid, never below zero. */
  aguinaldo_importe: string;
  /** The proportional days of the current service year the premium is computed on. */
  prima_vacacional_dias: string;
  prima_vacacional_importe: string;
  /** Proportional vacation days of the current service year, less those taken (LFT art. 79). */
  vacation_proportional_days: string;
  vacation_proportional_amount: string;
  vacaciones_pendientes_importe: string;
  /** The art. 80 premium of the pending days of completed years; zero when stated paid. */
  vacation_pending_premium_amount: string;
  /** Días de prima de antigüedad: 12 por año de servicio (LFT art. 162 fr. I). */
  prima_antiguedad_dias: number;
  /** Base diaria ya topada por el art. 486, o null si no se pudo calcular. */
  prima_antiguedad_base_diaria: string | null;
  prima_antiguedad_importe: string;
  /**
   * Por qué la prima vale lo que vale — o por qué no se pudo calcular.
   *
   * Un cero sin explicación es indistinguible de un cero por no saber, y aquí
   * las dos cosas ocurren: hay bajas que no la devengan y hay bajas que sí,
   * pero cuyo tope no se puede fijar sin el salario mínimo de la zona.
   * A catalogue key: the surface renders it in its reader's language (MNE-001-815).
   */
  prima_antiguedad_nota: ErrorMessageKey;
  total: string;
}


/**
 * ¿Devenga prima de antigüedad esta baja? (LFT art. 162 fr. III y V)
 *
 * La renuncia es el ÚNICO supuesto con umbral: quince años cumplidos. El
 * despido la paga «independientemente de la justificación o injustificación»,
 * la rescisión por causa imputable al patrón (art. 51) también, y la muerte
 * «cualquiera que sea su antigüedad» (fr. V).
 */
export function devengaPrimaDeAntiguedad(motivo: MotivoDeBaja, aniosCumplidos: number): boolean {
  return motivo === 'renuncia' ? aniosCumplidos >= 15 : true;
}

/**
 * La base diaria de la prima, acotada por los arts. 485 y 486 LFT.
 *
 * SE TOPA EL SALARIO, NO EL RESULTADO. El 486 lo dice sin ambigüedad: si el
 * salario «excede del doble del salario mínimo … se considerará esa cantidad
 * como SALARIO MÁXIMO». Topar los 113 414.40 finales en vez de la base diaria
 * es un error clásico y da una cifra distinta.
 *
 * Y hay piso además de techo: el 485 manda que la base «no podrá ser inferior
 * al salario mínimo».
 *
 * El mínimo es el DE LA ZONA donde se presta el trabajo (486), no el general
 * por defecto. Este esquema todavía no guarda esa zona; quien llama pasa el
 * que aplique y el desglose deja dicho con cuál se calculó.
 */
export function baseDiariaDePrima(salarioDiario: Decimal, salarioMinimo: Decimal): Decimal {
  const piso = Decimal.max(salarioDiario, salarioMinimo);
  return Decimal.min(piso, salarioMinimo.times(2));
}

export function calcularFiniquito(entrada: EntradaFiniquito): DesgloseFiniquito {
  const alta = aFechaUtc(entrada.fecha_alta);
  const baja = aFechaUtc(entrada.fecha_baja);
  const pagadoHasta = aFechaUtc(entrada.pagado_hasta);
  const salarioDiario = new Decimal(entrada.salario_diario);

  const cumplidos = aniosDeServicioCumplidos(alta, baja);
  const anioEnCurso = cumplidos + 1;
  const diasVacacionesDelAnio = diasDeVacacionesPorAnio(anioEnCurso, entrada.vacation_days_schedule);

  // ── 1 · Salarios devengados y no pagados ──
  // Diferencia EXCLUSIVA: `pagado_hasta` ya se cobró, así que el primer día
  // pendiente es el siguiente.
  const salarioDias = Math.max(0, diasEntre(pagadoHasta, baja));
  const salarioImporte = salarioDiario.times(salarioDias);

  // ── 2 · Aguinaldo proporcional (LFT art. 87) ──
  //
  // «Los que no hayan cumplido el año de servicios [...] tendrán derecho a que
  // se les pague, en proporción al tiempo que hubieren trabajado, cualquiera
  // que fuere éste.» La proporción se mide sobre el EJERCICIO, y el ejercicio
  // de quien entró en julio empieza en julio.
  //
  // POR QUÉ ESTABA MAL. El cálculo anterior arrancaba siempre en el 1 de enero
  // del año de la baja e ignoraba `hire_date` por completo: un alta del 1 de
  // julio con baja el 31 de diciembre cobraba los 15 días enteros en vez de
  // los 7.55 que le tocan. El sistema le regalaba a la empresa nada —le
  // regalaba al trabajador un aguinaldo que no devengó, y con ello desviaba el
  // gasto del ejercicio—; en el caso simétrico, el del alta de años anteriores,
  // el error de un día por contar en exclusiva sí pagaba de menos.
  const inicioEjercicio = new Date(Date.UTC(baja.getUTCFullYear(), 0, 1));
  const inicioDevengo = alta > inicioEjercicio ? alta : inicioEjercicio;
  // Inclusive: quien trabaja del 1 de enero al 31 de diciembre trabajó 365
  // días, no 364. La resta a secas se comía un día en TODOS los finiquitos.
  const aguinaldoDiasTrabajados = baja < alta ? 0 : diasInclusive(inicioDevengo, baja);
  const aguinaldoDias = new Decimal(entrada.dias_aguinaldo_por_anio)
    .times(aguinaldoDiasTrabajados)
    .dividedBy(diasDelEjercicio(baja.getUTCFullYear()));
  const proportionalYearEndBonus = aguinaldoDias.times(salarioDiario);
  // One year-end bonus a year (art. 87): what the year already paid comes
  // off. Until decision review #1502 nothing read it, so a worker paid on 15
  // December and leaving on the 28th got the year's bonus twice. NOTE:
  // never below zero. A payment above the proportional is an overpayment,
  // and recovering it is a deduction from wages with its own limits (LFT
  // art. 110 fr. I), not a negative line here.
  const yearEndBonusPaid = new Decimal(entrada.aguinaldo_paid_in_year ?? 0);
  const aguinaldoImporte = Decimal.max(0, proportionalYearEndBonus.minus(yearEndBonusPaid));

  // ── 3 · Prima vacacional proporcional (LFT arts. 79 y 80) ──
  //
  // El art. 80 fija la prima en «no menor de veinticinco por ciento sobre los
  // salarios que les correspondan durante el periodo de vacaciones», y el 79
  // manda pagarla «en proporción al tiempo de servicios prestados» cuando la
  // relación termina antes de cumplir el año.
  //
  // El año que se prorratea es el AÑO DE SERVICIO —de aniversario a
  // aniversario—, no el año calendario: las vacaciones se devengan al cumplir
  // años de servicio, no el 31 de diciembre. El cálculo anterior usaba los días
  // corridos desde el 1 de enero, lo que para un alta de mitad de año paga la
  // fracción equivocada en las dos direcciones según el mes de la baja.
  const aniversario = ultimoAniversario(alta, baja);
  const siguienteAniversario = new Date(
    Date.UTC(aniversario.getUTCFullYear() + 1, aniversario.getUTCMonth(), aniversario.getUTCDate())
  );
  const diasDelAnioDeServicio = Math.max(1, diasEntre(aniversario, siguienteAniversario));
  const primaDiasTrabajados = baja < alta ? 0 : diasInclusive(aniversario, baja);
  const accruedVacationDays = new Decimal(diasVacacionesDelAnio)
    .times(primaDiasTrabajados)
    .dividedBy(diasDelAnioDeServicio);

  // ── 3a · The proportional vacation days themselves (LFT art. 79 par. 2) ──
  //
  // When the employment ends before the service year is complete, the worker
  // is owed pay in proportion to the time served. Until decision review #1509
  // these days were computed only to price the premium and never paid: the
  // total left out 4 361.64 in the review's case (third year, 199 days, 500
  // a day).
  //
  // Days already taken in this service year were paid as vacation, so they
  // come off. NOTE: the result never goes below zero. Days taken beyond what
  // was accrued are an advance, and recovering it is a deduction from wages
  // with its own limits (LFT art. 110 fr. I), not a negative line here.
  const daysTaken = new Decimal(entrada.vacation_days_taken_current_year ?? 0);
  const proportionalVacationDays = Decimal.max(0, accruedVacationDays.minus(daysTaken));
  const proportionalVacationPay = proportionalVacationDays.times(salarioDiario);

  // The premium is on the salaries of the vacation period (art. 80): on every
  // proportional day, the taken ones included, unless the premium of those
  // was stated paid with them. Unknown means owed: assuming it paid would
  // take it from the worker on a guess.
  const primaDias = entrada.taken_vacation_premium_paid
    ? proportionalVacationDays
    : accruedVacationDays;
  const pct = new Decimal(entrada.prima_vacacional_pct);
  const primaImporte = primaDias.times(salarioDiario).times(pct);

  // ── 4 · Vacaciones de años cumplidos que quedaron sin disfrutar ──
  //
  // Completed years only: the current one is 3a. Their art. 80 premium goes
  // with them unless it is stated paid (decision review #1509).
  const vacacionesPendientes = new Decimal(entrada.dias_vacaciones_pendientes ?? 0).times(
    salarioDiario
  );
  const pendingVacationPremium = entrada.pending_vacation_premium_paid
    ? new Decimal(0)
    : vacacionesPendientes.times(pct);

  // ── 5 · Prima de antigüedad (LFT art. 162) ──
  //
  // Es la prestación más grande del finiquito de un trabajador antiguo —doce
  // días por año, sin tope de años— y hasta este tramo no se calculaba: el
  // «total» sumaba cuatro conceptos y se quedaba corto en, por ejemplo,
  // 113 414.40 para quince años de servicio.
  const devenga = devengaPrimaDeAntiguedad(entrada.motivo_baja, cumplidos);
  const primaAntiguedadDias = devenga ? 12 * cumplidos : 0;
  let primaAntiguedadBase: Decimal | null = null;
  let primaAntiguedadImporte = new Decimal(0);
  let primaAntiguedadNota: ErrorMessageKey;

  if (!devenga) {
    primaAntiguedadNota = { key: 'payroll.finiquito.seniority_premium.not_owed' };
  } else if (entrada.salario_minimo_diario === undefined) {
    // NO SE INVENTA. El tope del art. 486 cuelga del salario mínimo de la zona,
    // y suponer el general le paga de menos a un trabajador fronterizo: 180
    // días × 630.08 contra × 881.74 son 45 298.80 de diferencia. Un importe que
    // no se puede calcular se nombra, no se cifra en cero en silencio.
    primaAntiguedadNota = {
      key: 'payroll.finiquito.seniority_premium.not_calculated',
      params: { days: primaAntiguedadDias },
    };
  } else {
    primaAntiguedadBase = baseDiariaDePrima(
      new Decimal(entrada.indemnity_daily_wage ?? entrada.salario_diario),
      new Decimal(entrada.salario_minimo_diario)
    );
    primaAntiguedadImporte = primaAntiguedadBase.times(primaAntiguedadDias);
    primaAntiguedadNota = {
      key: 'payroll.finiquito.seniority_premium.calculated',
      params: { days: primaAntiguedadDias, base: primaAntiguedadBase.toFixed(DECIMALES), minimumWage: entrada.salario_minimo_diario },
    };
  }

  // El total suma lo REDONDEADO, no los intermedios: así el importe que se
  // paga es siempre la suma exacta de los conceptos que el recibo enumera.
  const conceptos = [
    salarioImporte,
    aguinaldoImporte,
    primaImporte,
    proportionalVacationPay,
    vacacionesPendientes,
    pendingVacationPremium,
    primaAntiguedadImporte,
  ].map((d) => new Decimal(d.toFixed(DECIMALES)));
  const total = conceptos.reduce((suma, c) => suma.plus(c), new Decimal(0));

  return {
    antiguedad_anios_cumplidos: cumplidos,
    anio_de_servicio_en_curso: anioEnCurso,
    dias_vacaciones_del_anio: diasVacacionesDelAnio,
    salario_diario: salarioDiario.toFixed(DECIMALES),
    salario_pendiente_dias: salarioDias,
    salario_pendiente_importe: salarioImporte.toFixed(DECIMALES),
    aguinaldo_dias_trabajados: aguinaldoDiasTrabajados,
    aguinaldo_dias: aguinaldoDias.toFixed(DECIMALES),
    aguinaldo_proportional_amount: proportionalYearEndBonus.toFixed(DECIMALES),
    aguinaldo_paid_amount: yearEndBonusPaid.toFixed(DECIMALES),
    aguinaldo_importe: aguinaldoImporte.toFixed(DECIMALES),
    prima_vacacional_dias: primaDias.toFixed(DECIMALES),
    prima_vacacional_importe: primaImporte.toFixed(DECIMALES),
    vacation_proportional_days: proportionalVacationDays.toFixed(DECIMALES),
    vacation_proportional_amount: proportionalVacationPay.toFixed(DECIMALES),
    vacaciones_pendientes_importe: vacacionesPendientes.toFixed(DECIMALES),
    vacation_pending_premium_amount: pendingVacationPremium.toFixed(DECIMALES),
    prima_antiguedad_dias: primaAntiguedadDias,
    prima_antiguedad_base_diaria: primaAntiguedadBase ? primaAntiguedadBase.toFixed(DECIMALES) : null,
    prima_antiguedad_importe: primaAntiguedadImporte.toFixed(DECIMALES),
    prima_antiguedad_nota: primaAntiguedadNota,
    total: total.toFixed(DECIMALES),
  };
}
