import Decimal from 'decimal.js';
import { DepreciationMethod } from '../../types/index.js';
import { DEFAULT_FUNCTIONAL_CURRENCY, minorUnitDecimals } from '../fx/conversion.js';
import { ValidationError } from '../../utils/errors.js';

// ============================================================
// LA ARITMÉTICA DE LA DEPRECIACIÓN, SIN POSTGRES (F06a)
//
// Este archivo existe por lo mismo que `reconciliation-math.ts` en F05c y las
// siete pruebas del extracto en F05a: una comprobación que sólo se puede
// ejercitar con la base detrás es la que acaba mintiendo, porque el escenario
// cuesta tanto de sembrar que nadie escribe el caso incómodo. Aquí el caso
// incómodo —«los doce meses de un activo consumen ONCE filas y la última no se
// consume nunca»— es una llamada de tres líneas.
//
// Y no era teórico: los seis calculadores llevaban desde la migración 003 con
// 0 % de cobertura, ningún activo dado de alta y, por lo tanto, ningún importe
// posteado que delatara los defectos. Se separan AHORA, antes de la primera
// alta, porque el día que existan filas de producción indexadas con la
// aritmética rota, repararla deja de ser una edición y pasa a ser una
// migración de datos ya posteados al mayor.
//
// LAS CUATRO REPARACIONES QUE TRAE, cada una junto al código que la aplica:
//
//   A · el índice del calendario se calculaba dividiendo milisegundos entre
//       30,44 días —la longitud MEDIA de un mes—, así que derivaba: marzo
//       repetía la fila de febrero y desde abril el índice quedaba atrasado
//       para siempre. Ver `indiceDeCalendario`.
//   C · el tapón del último mes se hacía sobre el valor en libros SIN
//       redondear, así que la suma de lo posteado no daba costo menos
//       salvamento. Ver `armarCalendario`.
//
// (B —la fecha del asiento— y D —el asiento y los metadatos que nadie
// ataba— viven en `depreciation.ts`, que es quien habla con el mayor.)
//
// LO QUE ESTE MÓDULO NO DECIDE. No lee el panel de políticas. Recibe la
// convención ya resuelta y devuelve el calendario; qué base rige el gasto
// —contable o fiscal— y si el cierre bloquea son decisiones del despacho que
// se leen en el servicio. Un módulo puro que consultara el panel dejaría de
// ser puro por la puerta de atrás.
// ============================================================

/** Los decimales que guarda `DECIMAL(19,4)`: el formato de cada cifra. */
const DECIMALES = 4;

/**
 * MNE-001-862 (#1066), part 2c · What a month posts is in the minor unit of
 * the books' currency: 100,000.00 over 36 months posted 2,777.7778 a month and
 * the Anexo 24 trial balance, which declares two decimals, stopped adding up.
 * MXN's two decimals where no currency is at hand, as in parts 2a and 2b.
 */
const MINOR_UNIT = minorUnitDecimals(DEFAULT_FUNCTIONAL_CURRENCY);

/**
 * Las dos bases de la política `base_depreciacion`.
 *
 * El vocabulario se copia del panel a propósito: una lista local que se
 * separara de él haría pasar por válido un valor que el catálogo no ofrece.
 */
export const BASES_DE_DEPRECIACION = ['vida_util_nif', 'tasa_lisr'] as const;
export type BaseDepreciacion = (typeof BASES_DE_DEPRECIACION)[number];

/** Las dos convenciones de la política `convencion_primer_mes`. */
export const CONVENCIONES_PRIMER_MES = ['mes_completo', 'proporcional_dias'] as const;
export type ConvencionPrimerMes = (typeof CONVENCIONES_PRIMER_MES)[number];

/**
 * El `schedule_type` que corresponde a cada base (003:207).
 *
 * El motor clavaba `'book'` viniera de donde viniera el número. Con la base
 * fiscal eso hacía que la fila mintiera sobre su propia procedencia, y la
 * UNIQUE (asset_id, fiscal_period_id, schedule_type) dejaba de poder guardar
 * las dos corridas del mismo mes.
 */
export const TIPO_DE_CALENDARIO: Record<BaseDepreciacion, 'book' | 'tax'> = {
  vida_util_nif: 'book',
  tasa_lisr: 'tax',
};

/**
 * What the depreciable base is measured from.
 *
 * `cost_less_salvage` is NIF C-6's depreciable amount. `original_investment`
 * is LISR art. 31: the maximum percentages apply to the *monto original de la
 * inversión*, with no salvage value subtracted (owner decision MNE-001-135,
 * #429). The service picks it from the basis; this module only applies it.
 */
export const INVESTMENT_BASES = ['cost_less_salvage', 'original_investment'] as const;
export type InvestmentBase = (typeof INVESTMENT_BASES)[number];

export interface DepreciationInput {
  asset_id?: string;
  /**
   * DINERO COMO STRING. Era `number` y llegaba por `parseFloat` de una columna
   * DECIMAL(19,4): la conversión pierde exactamente lo que la columna guarda
   * para no perderlo.
   */
  acquisition_cost: string;
  salvage_value: string;
  useful_life_months: number;
  /** Fecha en que el activo entra en servicio, a MEDIANOCHE LOCAL. */
  depreciation_start_date: Date;
  method: DepreciationMethod;
  macrs_class?: string;
  /**
   * MNE-001-989 · The month (1..12) the entity's tax year starts in, read from
   * the fiscal year of the period run. MACRS needs it: each percentage of the
   * table belongs to a tax year.
   */
  tax_year_start_month?: number;
  /** The whole first month by default. On the Mexican tax schedule always: it starts on a complete month (tax-months.ts). */
  convencion?: ConvencionPrimerMes;
  /**
   * Annual TAX rate as a fraction ('0.3500'). When present, straight line
   * charges base × rate / 12 per month until the base is exhausted, instead of
   * spreading it over `useful_life_months`: 35 % lasts 34.29 months, which no
   * integer life can express, so the last whole month takes the remainder.
   */
  annual_rate?: string;
  /**
   * Defaults to `cost_less_salvage`. Only honoured where the LISR rate is
   * actually applied: see `effectiveInvestmentBase`.
   */
  investment_base?: InvestmentBase;
  /**
   * MNE-001-916 · The most of the investment the law lets deduct (LISR art. 36
   * fr. II: an automobile, `fixed_assets.tax_base`). Only the tax base gets it:
   * the base never exceeds it, and the rest stays on the card.
   */
  deductible_investment?: string;
}

export interface DepreciationResult {
  period_number: number;
  /**
   * Meses de CALENDARIO desde el mes en que el activo entró en servicio. Es
   * la misma cuenta que hace `indiceDeCalendario` con el periodo que se corre,
   * y por eso `calendario[i].indice_calendario === i`.
   */
  indice_calendario: number;
  period_start_date: Date;
  period_end_date: Date;
  beginning_book_value: string;
  depreciation_expense: string;
  accumulated_depreciation: string;
  ending_book_value: string;
}

// ---- El calendario: meses, no milisegundos -------------------------------

/** Primer día del mes de `fecha`, a medianoche LOCAL. */
export function primerDiaDelMes(fecha: Date): Date {
  return new Date(fecha.getFullYear(), fecha.getMonth(), 1);
}

/** Último día del mes de `fecha`, a medianoche LOCAL (día 0 del siguiente). */
export function ultimoDiaDelMes(fecha: Date): Date {
  return new Date(fecha.getFullYear(), fecha.getMonth() + 1, 0);
}

export function diasDelMes(fecha: Date): number {
  return ultimoDiaDelMes(fecha).getDate();
}

/**
 * DEFECTO A · EL ÍNDICE ES UNA DIFERENCIA DE MESES DE CALENDARIO.
 *
 * Se calculaba dividiendo la diferencia de milisegundos entre 30,44 días —la
 * longitud MEDIA de un mes—, y un promedio no indexa un calendario: para un
 * activo que arranca el 1 de enero, marzo (59 días) volvía a dar 1 y repetía
 * la fila de febrero; desde abril el índice quedaba atrasado un mes para
 * siempre. Doce meses consumían ONCE filas distintas, la última no se consumía
 * NUNCA, y el activo no llegaba a depreciarse del todo: la suma posteada no
 * daba jamás costo menos salvamento.
 *
 * Negativo significa que el periodo es anterior a la entrada en servicio, y el
 * llamador tiene que tratarlo como «este activo aún no deprecia» y no como
 * `schedule[-1]`, que en JavaScript es `undefined` y se salta en silencio.
 */
export function indiceDeCalendario(inicioServicio: Date, inicioPeriodo: Date): number {
  return (
    (inicioPeriodo.getFullYear() - inicioServicio.getFullYear()) * 12 +
    (inicioPeriodo.getMonth() - inicioServicio.getMonth())
  );
}

/**
 * Qué parte del primer mes se posee el activo, cuando la convención prorratea.
 *
 * Se cuenta el día de compra como día poseído —del 20 al 31 son doce días, no
 * once—, que es como cuenta el SAT los días de un periodo.
 */
export function fraccionDelPrimerMes(inicioServicio: Date): Decimal {
  const dias = diasDelMes(inicioServicio);
  return new Decimal(dias - inicioServicio.getDate() + 1).dividedBy(dias);
}

// ---- Las series crudas: un importe por mes, sin redondear ----------------

/**
 * Lo que produce cada método antes de tocar el calendario.
 *
 * `agotaBase` es la diferencia entre «esta serie tiene que sumar la base
 * exacta» y «esta serie suma lo que la producción del periodo diga». Sin ese
 * bit, el tapón del último renglón convertiría un activo medio usado en uno
 * totalmente depreciado.
 */
interface SerieCruda {
  importes: Decimal[];
  agotaBase: boolean;
  /** Lo que hay que repartir a lo largo de la vida. */
  base: Decimal;
}

/**
 * The base the schedule actually runs on, whatever was asked for.
 *
 * MACRS always runs on the whole cost: the law that defines it ignores
 * salvage. Otherwise art. 31's original investment only holds where the LISR
 * rate is applied, which is the straight line with a stored `annual_rate`. An
 * asset without a rate, or on declining balance or sum of years, runs on its
 * useful life, and there the salvage value is subtracted as NIF C-6 says.
 * The row records this value, so it never contradicts its own base.
 */
export function effectiveInvestmentBase(input: DepreciationInput): InvestmentBase {
  if (input.method === DepreciationMethod.MACRS) return 'original_investment';
  const appliesTheRate =
    input.method === DepreciationMethod.STRAIGHT_LINE && input.annual_rate !== undefined;
  return appliesTheRate && input.investment_base === 'original_investment'
    ? 'original_investment'
    : 'cost_less_salvage';
}

function baseDepreciable(input: DepreciationInput): Decimal {
  const cost = new Decimal(input.acquisition_cost);
  const base = effectiveInvestmentBase(input) === 'original_investment' ? cost : cost.minus(input.salvage_value);
  return input.deductible_investment === undefined ? base : Decimal.min(base, input.deductible_investment);
}

/**
 * Lo que la vida entera del activo tiene que repartir, según su método.
 *
 * MACRS es la excepción y por eso esto no es una resta suelta: la ley que lo
 * define ignora el salvamento y deprecia el costo entero.
 */
export function baseDeLaVida(input: DepreciationInput): string {
  return cutToMinorUnit(baseDepreciable(input)).toFixed(DECIMALES);
}

/**
 * The base the life spreads, cut DOWN to the minor unit: a cost typed finer
 * than a cent (1,000.005) depreciates 1,000.00, never more than it cost, and
 * the fraction stays in the book value.
 */
function cutToMinorUnit(base: Decimal): Decimal {
  return base.toDecimalPlaces(MINOR_UNIT, Decimal.ROUND_DOWN);
}

/** Un importe de la corrida que no mueve nada. Con Decimal, no con `=== 0`. */
export function esImporteCero(monto: string): boolean {
  return new Decimal(monto).isZero();
}

export function serieLineaRecta(input: DepreciationInput): SerieCruda {
  const base = baseDepreciable(input);
  if (input.annual_rate !== undefined) {
    const rate = new Decimal(input.annual_rate);
    const months = new Decimal(12).dividedBy(rate).ceil().toNumber();
    const monthly = base.times(rate).dividedBy(12);
    return { importes: new Array<Decimal>(months).fill(monthly), agotaBase: true, base };
  }
  const mensual = base.dividedBy(input.useful_life_months);
  const importes: Decimal[] = [];
  for (let mes = 0; mes < input.useful_life_months; mes++) importes.push(mensual);
  return { importes, agotaBase: true, base };
}

export function serieSaldosDecrecientes(input: DepreciationInput, factor: number): SerieCruda {
  const base = baseDepreciable(input);
  const tasaAnual = new Decimal(factor).dividedBy(input.useful_life_months / 12);
  const tasaMensual = tasaAnual.dividedBy(12);

  const importes: Decimal[] = [];
  let acumulado = new Decimal(0);
  let valorEnLibros = new Decimal(input.acquisition_cost);

  for (let mes = 1; mes <= input.useful_life_months; mes++) {
    const restante = base.minus(acumulado);
    let gasto = valorEnLibros.times(tasaMensual);

    // El cambio a línea recta cuando ésta da más: sin él, un porcentaje sobre
    // un saldo que decrece nunca llega a cero y el activo se queda sin
    // depreciar el último tramo de su vida.
    const mesesRestantes = input.useful_life_months - mes + 1;
    const lineaRecta = restante.dividedBy(mesesRestantes);
    if (lineaRecta.greaterThan(gasto)) gasto = lineaRecta;

    if (gasto.greaterThan(restante)) gasto = restante;
    if (gasto.lessThanOrEqualTo(0)) break;

    importes.push(gasto);
    acumulado = acumulado.plus(gasto);
    valorEnLibros = valorEnLibros.minus(gasto);
  }

  return { importes, agotaBase: true, base };
}

export function serieSumaDeDigitos(input: DepreciationInput): SerieCruda {
  const base = baseDepreciable(input);
  const anios = input.useful_life_months / 12;
  const sumaDeDigitos = new Decimal(anios).times(new Decimal(anios).plus(1)).dividedBy(2);

  const importes: Decimal[] = [];
  for (let mes = 1; mes <= input.useful_life_months; mes++) {
    const anio = Math.ceil(mes / 12);
    const vidaRestante = anios - anio + 1;
    const anual = base.times(vidaRestante).dividedBy(sumaDeDigitos);
    importes.push(anual.dividedBy(12));
  }

  // Los dígitos son ANUALES: con una vida que no es un número entero de años
  // (30 meses, por ejemplo) los pesos no suman la base y el tapón del último
  // renglón absorbe un resto que no es de redondeo. Se deja así —y se dice—
  // porque el activo tiene que quedar depreciado al terminar su vida útil, y
  // porque la vida se captura en años (`useful_life_years`) y los meses salen
  // de ahí: el caso fraccionario entra por la puerta de atrás, no por la de
  // alta.
  return { importes, agotaBase: true, base };
}

/**
 * IRS Pub. 946 (2025), Appendix A, Table A-1: «3-, 5-, 7-, 10-, 15-, and
 * 20-Year Property, Half-Year Convention», read on 1 Dec 2026 at
 * https://www.irs.gov/pub/irs-pdf/p946.pdf (page 71) and quoted in the agent's
 * manual (`us-tax.md`). Chart 1 of the same appendix sends every month
 * placed in service to this one table («Month or Quarter Placed in Service:
 * Any»): each percentage is a TAX YEAR's.
 *
 * En México no rigen —la deducción la fijan los artículos 31-38 de la LISR— y
 * por eso el método existe pero no es el defecto de nada.
 */
export const MACRS_TABLES: Record<string, number[]> = {
  '3-year': [33.33, 44.45, 14.81, 7.41],
  '5-year': [20.0, 32.0, 19.2, 11.52, 11.52, 5.76],
  '7-year': [14.29, 24.49, 17.49, 12.49, 8.93, 8.92, 8.93, 4.46],
  '10-year': [10.0, 18.0, 14.4, 11.52, 9.22, 7.37, 6.55, 6.55, 6.56, 6.55, 3.28],
  '15-year': [5.0, 9.5, 8.55, 7.7, 6.93, 6.23, 5.9, 5.9, 5.91, 5.9, 5.91, 5.9, 5.91, 5.9, 5.91, 2.95],
  '20-year': [
    3.75, 7.219, 6.677, 6.177, 5.713, 5.285, 4.888, 4.522, 4.462, 4.461, 4.462, 4.461, 4.462,
    4.461, 4.462, 4.461, 4.462, 4.461, 4.462, 4.461, 2.231,
  ],
};

/** The classes an asset can be written with, in the table's order. */
export const MACRS_CLASSES: readonly string[] = Object.keys(MACRS_TABLES);

/**
 * MNE-001-989 · The class of a MACRS asset is written on it, or the schedule
 * is refused by key, naming the classes. Develop took '5-year' when nothing
 * was written, so a 7-year desk ran as a 5-year one.
 */
export function macrsTableOf(macrsClass: string | null | undefined): number[] {
  const classes = MACRS_CLASSES.join(', ');
  if (!macrsClass) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.asset.macrs_class_missing', params: { classes } }, 'macrs_class');
  }
  const table = MACRS_TABLES[macrsClass];
  if (!table) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.asset.macrs_class_unknown', params: { value: macrsClass, classes } },
      'macrs_class'
    );
  }
  return table;
}

/** Months from the month placed in service to the end of its tax year, both counted: March of a calendar year is 10. */
export function monthsLeftInTaxYear(placedInService: Date, taxYearStartMonth: number): number {
  return ((taxYearStartMonth - 1 - placedInService.getMonth() + 11) % 12) + 1;
}

/** `amount` over `months` at the cent: each month is the difference of two cumulative figures, so they add up to it. */
function spreadAtTheCent(amount: Decimal, months: number): Decimal[] {
  const out: Decimal[] = [];
  let before = new Decimal(0);
  for (let m = 1; m <= months; m++) {
    const upTo = amount.times(m).dividedBy(months).toDecimalPlaces(MINOR_UNIT);
    out.push(upTo.minus(before));
    before = upTo;
  }
  return out;
}

/**
 * MNE-001-989 · ONE PERCENTAGE PER TAX YEAR.
 *
 * Develop spread the first percentage over six months from the month placed
 * in service and each next one over twelve, so 10,000.00 of 5-year property
 * placed in service in March charged 3,066.67 in its first year against the
 * table's 2,000.00. Now the first percentage covers the months from the month
 * placed in service to the end of THAT tax year (the entity's, from its
 * fiscal year: IRC §441), each middle one a whole tax year, and the last one
 * the first six months of its tax year: under the half-year convention the
 * recovery period ends at that year's midpoint (Pub. 946, «The half-year
 * convention»).
 *
 * Each year is the table's percentage of the whole cost (rule 1 of «Rules
 * Covering the Use of the Tables»: the unadjusted basis, salvage ignored),
 * half-up at the cent; the last year is what is left of the cost, so the life
 * recovers it exactly. The months of a year are cents that add up to it.
 *
 * Out of scope here: the mid-quarter convention (Tables A-2 to A-5, required
 * when more than 40 % of a year's bases is placed in service in its last
 * three months), a short tax year, §179 and bonus (MNE-001-336).
 */
export function serieMACRS(input: DepreciationInput): SerieCruda {
  const table = macrsTableOf(input.macrs_class);
  if (input.tax_year_start_month === undefined) {
    throw new Error('MACRS needs the month the tax year starts in: the caller reads it from the fiscal year it runs.');
  }
  const base = cutToMinorUnit(new Decimal(input.acquisition_cost));
  const firstYearMonths = monthsLeftInTaxYear(input.depreciation_start_date, input.tax_year_start_month);
  const last = table.length - 1;

  const importes: Decimal[] = [];
  let charged = new Decimal(0);
  table.forEach((percentage, year) => {
    const amount =
      year === last ? base.minus(charged) : base.times(percentage).dividedBy(100).toDecimalPlaces(MINOR_UNIT);
    charged = charged.plus(amount);
    importes.push(...spreadAtTheCent(amount, year === 0 ? firstYearMonths : year === last ? 6 : 12));
  });

  return { importes, agotaBase: true, base };
}

export function serieUnidadesDeProduccion(
  input: DepreciationInput,
  totalCapacity: string | number,
  periodsUnits: Array<{ period: number; units: string | number }>
): SerieCruda {
  const base = baseDepreciable(input);
  const capacidad = new Decimal(totalCapacity);
  if (capacidad.lessThanOrEqualTo(0)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.depreciation.capacity_not_positive' });
  }

  // La serie es DENSA aunque la producción venga salteada: el índice de una
  // fila es su mes de calendario, y una lista que sólo trajera los meses
  // productivos correría el calendario hacia atrás y postearía la producción
  // de mayo con fecha de marzo. Un mes sin producción vale cero, que es
  // exactamente lo que se depreció.
  const ultimo = periodsUnits.reduce((max, p) => Math.max(max, p.period), 0);
  const importes: Decimal[] = new Array<Decimal>(ultimo).fill(new Decimal(0));

  let unidades = new Decimal(0);
  let acumulado = new Decimal(0);
  // En orden de periodo aunque la lista no venga ordenada: el tope contra la
  // base restante depende de lo ya depreciado, y con la lista al revés el mes
  // recortado sería el que no toca.
  for (const periodo of [...periodsUnits].sort((a, b) => a.period - b.period)) {
    if (periodo.period < 1) continue;
    const restante = base.minus(acumulado);
    let gasto = base.times(periodo.units).dividedBy(capacidad);
    if (gasto.greaterThan(restante)) gasto = restante;
    if (gasto.isNegative()) gasto = new Decimal(0);
    importes[periodo.period - 1] = gasto;
    acumulado = acumulado.plus(gasto);
    unidades = unidades.plus(periodo.units);
  }

  // Sólo se agota la base si la máquina agotó su capacidad. Un activo usado a
  // medias NO se termina de depreciar con un tapón: eso sería inventar un
  // gasto que la producción no respalda.
  return { importes, agotaBase: unidades.greaterThanOrEqualTo(capacidad), base };
}

// ---- Del importe crudo a la fila que se guarda --------------------------

/**
 * La convención del primer mes, aplicada como un CORRIMIENTO.
 *
 * Cada mes se queda con la fracción `f` de lo suyo y hereda `1 − f` de lo del
 * mes anterior, y al final aparece un mes más con la cola. Escrito así, el
 * TOTAL DE LA VIDA NO CAMBIA por construcción —cada importe crudo aporta
 * `f + (1 − f)`— y la propiedad vale para cualquier método, no sólo para la
 * línea recta: lo único que cambia es qué periodo carga cada peso, que es
 * justo lo que la política dice que decide.
 */
function repartirPrimerMes(
  importes: Decimal[],
  convencion: ConvencionPrimerMes,
  inicioServicio: Date
): Decimal[] {
  if (convencion === 'mes_completo' || importes.length === 0) return importes;

  const propia = fraccionDelPrimerMes(inicioServicio);
  // Un activo que entra en servicio el día 1 posee el mes entero: prorratear
  // ahí añadiría un mes final de importe cero.
  if (propia.equals(1)) return importes;
  const heredada = new Decimal(1).minus(propia);

  const salida: Decimal[] = [];
  for (let i = 0; i <= importes.length; i++) {
    const deEste = i < importes.length ? importes[i].times(propia) : new Decimal(0);
    const delAnterior = i > 0 ? importes[i - 1].times(heredada) : new Decimal(0);
    salida.push(deEste.plus(delAnterior));
  }
  return salida;
}

/**
 * DEFECTO C · EL TAPÓN SE HACE SOBRE LO YA REDONDEADO.
 *
 * MNE-001-862 part 2c · AND EVERY MONTH IS CENTS. A month is the difference of
 * two cumulative figures, each half-up to the minor unit, so the fraction of
 * one month goes into the next one: 10,000.00 over 36 months posts 277.78,
 * 277.78, 277.77, 277.78… (after three, 833.33) and the last month is the
 * rest, 277.78. Same telescope as the benefit provisions (part 2b).
 *
 * El motor redondeaba a cuatro decimales al imprimir la fila pero arrastraba
 * el valor en libros SIN redondear, y cerraba con `bookValue − salvamento`.
 * Con 100.000 a 36 meses eso posteaba 2.777,7778 treinta y seis veces: la suma
 * daba 100.000,0008 y el mayor quedaba con ocho diezmilésimas que no eran de
 * nadie. Aquí el acumulado es la suma de lo que REALMENTE se postea, y el
 * último renglón es la resta contra la base, no una división más: Σ posteado
 * es exacto por construcción.
 *
 * El tapón sólo se aplica si la serie tiene que agotar la base (`agotaBase`).
 */
function armarCalendario(input: DepreciationInput, serie: SerieCruda): DepreciationResult[] {
  const costo = new Decimal(input.acquisition_cost);
  const convencion = input.convencion ?? 'mes_completo';
  const importes = repartirPrimerMes(serie.importes, convencion, input.depreciation_start_date);
  const mesInicial = primerDiaDelMes(input.depreciation_start_date);

  const seriesBase = cutToMinorUnit(serie.base);

  const filas: DepreciationResult[] = [];
  let acumulado = new Decimal(0);
  let raw = new Decimal(0);

  for (let i = 0; i < importes.length; i++) {
    const restante = seriesBase.minus(acumulado);
    raw = raw.plus(importes[i]);
    let gasto: Decimal;
    if (serie.agotaBase && i === importes.length - 1) {
      gasto = restante;
    } else {
      gasto = raw.toDecimalPlaces(MINOR_UNIT).minus(acumulado);
      if (gasto.greaterThan(restante)) gasto = restante;
    }
    if (gasto.isNegative()) gasto = new Decimal(0);

    acumulado = acumulado.plus(gasto);
    const inicioDelMes = new Date(mesInicial.getFullYear(), mesInicial.getMonth() + i, 1);
    const enLibros = costo.minus(acumulado);

    filas.push({
      period_number: i + 1,
      indice_calendario: i,
      period_start_date: inicioDelMes,
      period_end_date: ultimoDiaDelMes(inicioDelMes),
      beginning_book_value: enLibros.plus(gasto).toFixed(DECIMALES),
      depreciation_expense: gasto.toFixed(DECIMALES),
      accumulated_depreciation: acumulado.toFixed(DECIMALES),
      ending_book_value: enLibros.toFixed(DECIMALES),
    });
  }

  return filas;
}

// ---- Los seis calculadores, ahora ejercitables sin base de datos --------

export function calculateStraightLine(input: DepreciationInput): DepreciationResult[] {
  return armarCalendario(input, serieLineaRecta(input));
}

export function calculateDecliningBalance(input: DepreciationInput, rate: number): DepreciationResult[] {
  return armarCalendario(input, serieSaldosDecrecientes(input, rate));
}

export function calculateSumOfYearsDigits(input: DepreciationInput): DepreciationResult[] {
  return armarCalendario(input, serieSumaDeDigitos(input));
}

export function calculateMACRS(input: DepreciationInput): DepreciationResult[] {
  // The half-year convention is MACRS's own first-month rule: the panel's
  // `convencion_primer_mes` by days would move part of December into January,
  // across the tax year the table's percentage belongs to.
  return armarCalendario({ ...input, convencion: 'mes_completo' }, serieMACRS(input));
}

export function calculateUnitsOfProduction(
  input: DepreciationInput,
  totalCapacity: string | number,
  periodsUnits: Array<{ period: number; units: string | number }>
): DepreciationResult[] {
  // La convención del primer mes NO se aplica aquí. Prorratear por días lo que
  // se depreció por unidades producidas movería a otro mes una producción que
  // está medida, no devengada: la convención existe para repartir un importe
  // que el tiempo causa, y aquí lo causa la máquina.
  return armarCalendario(
    { ...input, convencion: 'mes_completo' },
    serieUnidadesDeProduccion(input, totalCapacity, periodsUnits)
  );
}

export function calculateDepreciation(
  input: DepreciationInput,
  unitsOfProductionData?: { totalCapacity: string | number; periodsUnits: Array<{ period: number; units: string | number }> }
): DepreciationResult[] {
  switch (input.method) {
    case DepreciationMethod.STRAIGHT_LINE:
      return calculateStraightLine(input);
    case DepreciationMethod.DECLINING_BALANCE_150:
      return calculateDecliningBalance(input, 1.5);
    case DepreciationMethod.DECLINING_BALANCE_200:
      return calculateDecliningBalance(input, 2.0);
    case DepreciationMethod.SUM_OF_YEARS_DIGITS:
      return calculateSumOfYearsDigits(input);
    case DepreciationMethod.MACRS:
      return calculateMACRS(input);
    case DepreciationMethod.UNITS_OF_PRODUCTION:
      if (!unitsOfProductionData) {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.depreciation.production_missing' });
      }
      return calculateUnitsOfProduction(
        input,
        unitsOfProductionData.totalCapacity,
        unitsOfProductionData.periodsUnits
      );
    default:
      return calculateStraightLine(input);
  }
}

// ---- What the month posts, read against the ledger -----------------------

/** A month an asset already posted on the book the run uses: its calendar index and its amount. */
export interface PostedMonth {
  index: number;
  expense: string;
}

/** The figures of the month the run posts and writes on its row. */
export type RowToPost = Pick<
  DepreciationResult,
  'beginning_book_value' | 'depreciation_expense' | 'accumulated_depreciation' | 'ending_book_value'
>;

/**
 * MNE-001-862 part 2c · THE MONTH IS READ AGAINST WHAT WAS POSTED, never more
 * than the base still holds, cut DOWN to the minor unit.
 *
 * A month is its row of the schedule. The LAST month of a schedule that
 * exhausts the base is the plug, and it reads the ledger: the base, less what
 * was posted, less the rows of the months never posted (those are not caught
 * up, as before). So months posted under another figure (four decimals
 * before this part, or a first month by days before the panel said whole
 * months) are closed by the plug and the life adds up to its base. A fraction
 * posted before cannot be posted in cents: it stays on the account for the
 * adjusting entry of MNE-001-863 (100,000.00 over 36 months with twenty
 * months at 2,777.7778: the 36th posts 2,777.78 and 0.004 stays).
 *
 * The accumulated figure and the book value are what the ledger holds after
 * this month, not the theoretical row. Null after the life.
 *
 * MNE-001-886 · THE OPENING ACCUMULATED DEPRECIATION IS WHAT THE LEDGER HELD
 * before this system's first month: it counts as posted, for what the base
 * still holds and for the plug. The months before the first one this system
 * posted (or before this month, when none) are the opening's, not «never
 * posted»: so the life of an asset that entered with months depreciated
 * elsewhere closes against cost less salvage, and an opening that differs
 * from the schedule's months before entry is closed by the last month (or
 * ends the life early). Without an opening nothing changes.
 */
export function rowToPost(a: {
  cost: string;
  /** `baseDeLaVida` of the same input. */
  base: string;
  calendar: readonly DepreciationResult[];
  index: number;
  posted: readonly PostedMonth[];
  /** MNE-001-886 · `opening_accumulated_depreciation` of the asset; none is zero. */
  opening?: string;
}): RowToPost | null {
  const scheduledRow = a.calendar[a.index];
  if (!scheduledRow) return null;
  const base = new Decimal(a.base);
  const opening = new Decimal(a.opening ?? 0);
  const posted = a.posted.reduce((sum, p) => sum.plus(p.expense), opening);
  const left = base.minus(posted);

  let scheduled = new Decimal(scheduledRow.depreciation_expense);
  const exhausts = new Decimal(a.calendar[a.calendar.length - 1].accumulated_depreciation).equals(base);
  if (exhausts && a.index === a.calendar.length - 1) {
    const postedAt = new Set(a.posted.map((p) => p.index));
    const firstHere = opening.isZero() ? 0 : Math.min(a.index, ...postedAt);
    const neverPosted = a.calendar
      .slice(0, a.index)
      .reduce((sum, row, j) => (postedAt.has(j) || j < firstHere ? sum : sum.plus(row.depreciation_expense)), new Decimal(0));
    scheduled = left.minus(neverPosted);
  }

  const expense = Decimal.max(Decimal.min(scheduled, left), 0).toDecimalPlaces(MINOR_UNIT, Decimal.ROUND_DOWN);
  const cost = new Decimal(a.cost);
  const accumulated = posted.plus(expense);
  return {
    beginning_book_value: cost.minus(posted).toFixed(DECIMALES),
    depreciation_expense: expense.toFixed(DECIMALES),
    accumulated_depreciation: accumulated.toFixed(DECIMALES),
    ending_book_value: cost.minus(accumulated).toFixed(DECIMALES),
  };
}

// ---- Lo que queda escrito de cada renglón -------------------------------

/**
 * DEFECTO D (mitad pura) · `calculation_metadata`, que no se escribía nunca.
 *
 * El importe solo no permite reconstruir por qué es ése: el mismo activo da
 * tres números distintos según la base, la convención y el método, y las tres
 * cosas se deciden fuera de la fila. Se guarda para que la corrida del mes que
 * viene pueda comprobar que sigue el mismo criterio —y para que quien audite
 * la deducción vea si el criterio venía del despacho o del defecto declarado.
 */
export function metadatosDeCalculo(a: {
  metodo: DepreciationMethod;
  base: BaseDepreciacion;
  /** The convention this row was computed under. */
  convencion: ConvencionPrimerMes;
  /** What the panel said, when the row does not follow it (the Mexican tax schedule). */
  panelConvention?: ConvencionPrimerMes;
  indice: number;
  periodos: number;
  vidaUtilMeses: number;
  baseDepreciable: string;
  investmentBase: InvestmentBase;
  baseDefinida: boolean;
  convencionDefinida: boolean;
}): Record<string, unknown> {
  return {
    metodo: a.metodo,
    base: a.base,
    tipo_calendario: TIPO_DE_CALENDARIO[a.base],
    convencion: a.convencion,
    indice_calendario: a.indice,
    periodos_totales: a.periodos,
    vida_util_meses: a.vidaUtilMeses,
    base_depreciable: a.baseDepreciable,
    // Read back by `taxBasesStarted`: a tax row without it was posted before
    // MNE-001-396, on cost less salvage, and its asset keeps that base.
    investment_base: a.investmentBase,
    politicas: {
      base_depreciacion: { valor: a.base, definida: a.baseDefinida },
      convencion_primer_mes: { valor: a.panelConvention ?? a.convencion, definida: a.convencionDefinida },
    },
  };
}
