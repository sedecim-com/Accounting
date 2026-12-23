import Decimal from 'decimal.js';
import type { ITaxCalculator, TaxInput, TaxOutput } from '../tax-engine/tax-engine.interface.js';
import { legalParameterAt } from '../../jurisdiction/legal-parameters.js';
import {
  OLD_AGE_BAND_EDGE_POLICY,
  OLD_AGE_EMPLOYER_RATE_PREFIX,
  OLD_AGE_MINIMUM_WAGE_AREA_POLICY,
  describeMinimumWageArea,
  placeOldAgeBand,
} from './old-age-band.js';
import { MINIMUM_WAGE_PARAMETER_OF } from './minimum-wage-zone.js';
import { contributionMonths, getTaxParameters, requiredParameter, requiredRates } from '../tax-engine/tax-tables.js';
import { riskPremiumStretches } from './risk-premium.js';
import { IMSS_QUOTA_ROUNDING_POLICY, settleBranches, type ImssQuotaRounding } from './imss-quota-rounding.js';
import { SBC_CEILING_UMA, cappedContributionBase } from './contribution-base.js';
import { countDatesWithin } from './disability-leave.js';

// ============================================================
// MX — IMSS employer/employee contributions (cuotas obrero-patronales)
// Based on SBC (Salario Base de Cotizacion — contribution base salary) — daily amount.
// Cap (tope): 25 daily UMA (LSS art. 28, ./contribution-base.ts). Excedente (excess): quota on the amount > 3 UMA.
// Employee (obrero) pays some ramos; employer (patronal) pays more.
// Reference: Ley del Seguro Social Arts. 25, 71, 106, 107, 146, 147, 168.
//
// The EMPLOYER quota for cesantía en edad avanzada y vejez is not one rate
// (#661): LSS art. 168 fr. II a) sets it by SBC band and year. Each
// contribution day pays the rate of its band, read from `legal_parameters` on
// its date (migration 330); the band is placed by `old-age-band.ts`. The flat
// `imss_employer.cesantia_vejez` of `tax_parameters` is the 2022 rate and has
// no reader. The employee's 1.125 % is one rate and stays in its block.
//
// The WORK-RISK premium is the employer registration's, not the class mean of
// the employee (#1076, MNE-001-927; LSS arts. 72-74, RACERF art. 32): each
// contribution day pays the premium in force that day, read by the caller
// (`readEmployerRiskPremiums`) and passed in the input. Without it the quota
// is not calculated: no class, and no class I, stands in for it. The five
// class means of `tax_parameters` stay for `entity risk-premium add --class`.
//
// Every branch is computed in Decimal and reaches the cent by the entity's
// policy `imss_quota_rounding` (#1076, MNE-001-945): the side's total, or each
// branch first. No official text fixes how the SUA rounds a branch; see
// ./imss-quota-rounding.ts. The breakdown and the last note state the branches.
//
// THE DAYS OF A LEAVE THE IMSS CERTIFIED OWE ONLY RETIREMENT (LSS art. 31
// fr. IV; #1340, MNE-001-1258): the caller passes them in
// `imss_quota_free_dates`, and every branch but the employer's 2 % of art. 168
// fr. I is charged on the other days of each month. See ./disability-leave.ts.
// ============================================================

/** The rounding rule the caller read (`readImssQuotaRounding`); the engine never picks one. */
function requiredRounding(input: TaxInput): ImssQuotaRounding {
  if (!input.imss_quota_rounding) {
    throw new Error(
      `The IMSS quota needs the policy ${IMSS_QUOTA_ROUNDING_POLICY}: no official text says how the SUA takes ` +
        'each branch to the cent, so the entity decides, not this calculator. Read it with readImssQuotaRounding ' +
        'and pass it in the input.'
    );
  }
  return input.imss_quota_rounding;
}

const certifiedLeaveNote = (days: number): string =>
  `${days} days of a leave the IMSS certified: only the employer's retirement quota is due on them (LSS art. 31 fr. IV)`;

interface ImssEmployerRates {
  enfermedades_maternidad_fija: number;
  enfermedades_maternidad_excedente: number;
  prestaciones_dinero: number;
  gastos_medicos_pensionados: number;
  invalidez_vida: number;
  guarderias: number;
  retiro: number;
}

// ============================================================
// Employee portion (obrero)
// ============================================================

/** Los cinco ramos de la cuota OBRERA que la LSS exige (arts. 25, 106, 107, 147, 168). */
const RAMOS_OBRERO = [
  'enfermedades_maternidad',
  'prestaciones_dinero',
  'gastos_medicos_pensionados',
  'invalidez_vida',
  'cesantia_vejez',
] as const;

export class MexicoImssEmployeeCalculator implements ITaxCalculator {
  jurisdiction = 'MX';
  taxType = 'imss_employee';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { sbc_daily = 0 } = input;
    if (sbc_daily <= 0) {
      return { jurisdiction: 'MX', tax_type: this.taxType, tax_amount: 0, taxable_wages_used: 0 };
    }

    const rounding = requiredRounding(input);
    const branches: Record<string, Decimal> = {};
    let monthTotal = new Decimal(0);
    const add = (k: string, v: Decimal): void => {
      branches[k] = (branches[k] ?? new Decimal(0)).plus(v);
      monthTotal = monthTotal.plus(v);
    };
    const quotaMonths: NonNullable<TaxOutput['quota_months']> = [];
    let taxableUsed = new Decimal(0);
    const notes: string[] = [];

    // Each month's days with that month's UMA (#242): see `contributionMonths`.
    for (const { tax_year, date, days: calendarDays } of contributionMonths(input, 15)) {
      const leaveDays = countDatesWithin(input.imss_quota_free_dates, date, calendarDays);
      const days = calendarDays - leaveDays;
      monthTotal = new Decimal(0);
      const params = await getTaxParameters('MX', tax_year, date);
      const uma = new Decimal(requiredParameter(params, 'uma_daily', 'MX', tax_year));
      const topeSbc = uma.times(SBC_CEILING_UMA);
      const sbcCapped = cappedContributionBase(sbc_daily, uma);
      const excedente3uma = Decimal.max(0, sbcCapped.minus(uma.times(3)));

      // LAS CINCO CUOTAS OBRERAS, TODAS OBLIGATORIAS (T20 punto 1 · #127).
      //
      // Cada una llevaba `|| 0`, así que una fila sin sembrar producía una
      // retención de CERO con `days_worked` correctos: un recibo creíble y
      // falso. Ahora falta una y no hay cuota: se nombra cuál.
      const ee = requiredRates(params, 'imss_employee', RAMOS_OBRERO, tax_year);
      const onCapped = (rate: number): Decimal => sbcCapped.times(rate).times(days);

      // Sickness and maternity (enfermedades y maternidad, employee): quota on the excess over 3 UMA
      add('em_excedente', excedente3uma.times(ee.enfermedades_maternidad).times(days));
      // Cash benefits (prestaciones en dinero)
      add('prestaciones_dinero', onCapped(ee.prestaciones_dinero));
      // Medical expenses for pensioners (gastos medicos pensionados)
      add('gmp', onCapped(ee.gastos_medicos_pensionados));
      // Disability and life (invalidez y vida)
      add('invalidez_vida', onCapped(ee.invalidez_vida));
      // Severance and old age (cesantia y vejez)
      add('cesantia_vejez', onCapped(ee.cesantia_vejez));

      taxableUsed = taxableUsed.plus(sbcCapped.times(days));
      notes.push(`Daily SBC ${sbc_daily.toFixed(2)}, cap ${topeSbc.toFixed(2)}, days ${days}`);
      if (leaveDays > 0) notes.push(certifiedLeaveNote(leaveDays));
      if (date) quotaMonths.push({ month: date.slice(0, 7), days, amount: monthTotal.toString() });
    }

    const settled = settleBranches(branches, rounding);
    notes.push(settled.note);

    return {
      jurisdiction: 'MX',
      tax_type: this.taxType,
      tax_amount: settled.total.toNumber(),
      taxable_wages_used: taxableUsed.toNumber(),
      breakdown: settled.branches,
      notes: notes.join('; '),
      ...(input.imss_quota_free_dates?.length ? { quota_months: quotaMonths } : {}),
    };
  }
}

// ============================================================
// Employer portion (patronal)
// ============================================================

/**
 * Every employer rate the calculation reads (#296). The work-risk premium is
 * not one of them: it is the registration's (MNE-001-927).
 */
const EMPLOYER_RATE_KEYS = [
  'enfermedades_maternidad_fija',
  'enfermedades_maternidad_excedente',
  'prestaciones_dinero',
  'gastos_medicos_pensionados',
  'invalidez_vida',
  'guarderias',
  'retiro',
] as const satisfies readonly (keyof ImssEmployerRates)[];

export class MexicoImssEmployerCalculator implements ITaxCalculator {
  jurisdiction = 'MX';
  taxType = 'imss_employer';

  async calculate(input: TaxInput): Promise<TaxOutput> {
    const { sbc_daily = 0, imss_risk_premiums: riskPremiums } = input;
    if (sbc_daily <= 0) {
      return { jurisdiction: 'MX', tax_type: this.taxType, tax_amount: 0, taxable_wages_used: 0 };
    }
    if (!riskPremiums) {
      throw new Error(
        'The employer quota needs the work-risk premium of the employer registration (LSS arts. 72-74), ' +
          'not a class mean: read it with readEmployerRiskPremiums and pass it in the input.'
      );
    }

    const rounding = requiredRounding(input);
    const branches: Record<string, Decimal> = {};
    let monthTotal = new Decimal(0);
    const add = (k: string, v: Decimal): void => {
      branches[k] = (branches[k] ?? new Decimal(0)).plus(v);
      monthTotal = monthTotal.plus(v);
    };
    const quotaMonths: NonNullable<TaxOutput['quota_months']> = [];
    let taxableUsed = new Decimal(0);
    const notes: string[] = [];

    // Each month's days with that month's UMA (#242): see `contributionMonths`.
    for (const { tax_year, date, days: calendarDays } of contributionMonths(input, 15)) {
      const leaveDays = countDatesWithin(input.imss_quota_free_dates, date, calendarDays);
      const days = calendarDays - leaveDays;
      monthTotal = new Decimal(0);
      const params = await getTaxParameters('MX', tax_year, date);
      const uma = new Decimal(requiredParameter(params, 'uma_daily', 'MX', tax_year));
      const sbcCapped = cappedContributionBase(sbc_daily, uma);
      const excedente3uma = Decimal.max(0, sbcCapped.minus(uma.times(3)));
      // NOTE(#296): an absent block or rate throws, as the employee side does
      // since #200. `|| {}` plus `|| 0` per rate gave an employer quota of 0.00
      // that reached the journal entry and the SUA as if it were the obligation.
      const er = requiredRates(params, 'imss_employer', EMPLOYER_RATE_KEYS, tax_year);
      const onCapped = (rate: Decimal.Value): Decimal => sbcCapped.times(rate).times(days);

      // EM fixed daily quota (cuota fija): 20.4% of UMA * days
      add('em_fija', uma.times(er.enfermedades_maternidad_fija).times(days));
      // EM excess over 3 UMA
      add('em_excedente', excedente3uma.times(er.enfermedades_maternidad_excedente).times(days));
      // Cash benefits (prestaciones en dinero)
      add('prestaciones_dinero', onCapped(er.prestaciones_dinero));
      // GMP
      add('gmp', onCapped(er.gastos_medicos_pensionados));
      // Disability and life (invalidez y vida)
      add('invalidez_vida', onCapped(er.invalidez_vida));
      // Daycare and social benefits (guarderias y prestaciones sociales)
      add('guarderias', onCapped(er.guarderias));
      // Severance and old age (cesantia y vejez): the rate of the SBC band, on
      // the date of the stretch (#661). Nothing here falls back to a figure: a
      // missing rule, date, minimum wage or table row is named.
      const edge = input.imss_old_age_band_edge;
      if (!edge) {
        throw new Error(
          `The employer old-age quota needs the policy ${OLD_AGE_BAND_EDGE_POLICY}: LSS art. 168 writes its ` +
            'bands to two decimals with no rounding rule, so the entity decides how an SBC meets an edge, ' +
            'not this calculator. Read it with readOldAgeBandEdge and pass it in the input.'
        );
      }
      if (!date) {
        throw new Error(
          'The employer old-age quota needs period_start and period_end: its rate depends on the SBC band ' +
            'and on the year of each contribution day (LSS art. 168 fr. II a), and the year cannot be taken from today.'
        );
      }
      // Work risk (riesgo de trabajo): each day at the registration's premium in force that day.
      for (const piece of riskPremiumStretches(riskPremiums, date, calendarDays)) {
        const w = piece.window;
        const pieceDays = piece.days - countDatesWithin(input.imss_quota_free_dates, piece.from, piece.days);
        add('riesgo_trabajo', sbcCapped.times(w.premiumPercent).div(100).times(pieceDays));
        notes.push(
          `Work risk premium ${w.premiumPercent} % of registration ${riskPremiums.registration} ` +
            `(${w.kind} in force ${w.from} to ${w.to}), ${pieceDays} days`
        );
      }
      const area = input.imss_minimum_wage_area;
      if (!area) {
        throw new Error(
          `The employer old-age quota needs the policy ${OLD_AGE_MINIMUM_WAGE_AREA_POLICY}: the «1.00 SM» band is ` +
            'measured with the minimum wage of an area, and the entity decides which. Read it with ' +
            'readOldAgeMinimumWageArea and pass it in the input.'
        );
      }
      const minimumWage = requiredParameter(params, MINIMUM_WAGE_PARAMETER_OF[area.zone], 'MX', tax_year);
      const band = placeOldAgeBand({ sbc: sbcCapped, uma, minimumWage, edge });
      const oldAge = await legalParameterAt('MX', OLD_AGE_EMPLOYER_RATE_PREFIX + band.suffix, date);
      add('cesantia_vejez', onCapped(oldAge.value));
      notes.push(
        `Old age (cesantía y vejez) from ${date}, ${days} days: band «${band.asPrinted}» at ` +
          `${new Decimal(oldAge.value).times(100).toFixed(3)} %, UMA ${uma.toFixed(2)}, ` +
          `minimum wage ${minimumWage.toFixed(2)} (${describeMinimumWageArea(area)}), edge rule ${edge}`
      );
      // Retirement (SAR) — 2% paid directly to the AFORE. The one branch due on
      // the days of a certified leave too, so the base used is every day's.
      add('retiro', onCapped(er.retiro));
      if (leaveDays > 0) {
        add('retiro', sbcCapped.times(er.retiro).times(leaveDays));
        notes.push(certifiedLeaveNote(leaveDays));
      }
      quotaMonths.push({ month: date.slice(0, 7), days, amount: monthTotal.toString() });

      taxableUsed = taxableUsed.plus(sbcCapped.times(calendarDays));
    }

    const settled = settleBranches(branches, rounding);
    notes.push(settled.note);

    return {
      jurisdiction: 'MX',
      tax_type: this.taxType,
      tax_amount: settled.total.toNumber(),
      taxable_wages_used: taxableUsed.toNumber(),
      breakdown: settled.branches,
      notes: notes.join('; '),
      ...(input.imss_quota_free_dates?.length ? { quota_months: quotaMonths } : {}),
    };
  }
}
