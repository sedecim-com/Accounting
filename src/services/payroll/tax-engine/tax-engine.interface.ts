import type { EmploymentSubsidyRounding, EmploymentSubsidyEligibilityBase } from '../mx/employment-subsidy.js';
import type { OldAgeBandEdge, OldAgeMinimumWageArea } from '../mx/old-age-band.js';
import type { EmployerRiskPremiums } from '../mx/risk-premium.js';
import type { ImssQuotaRounding } from '../mx/imss-quota-rounding.js';
import type { UsFutaFigures } from '../usa/federal/futa-calculator.js';
import type { UsFicaRates } from '../usa/federal/fica-calculator.js';
import type { UsFitWorksheetFigures } from '../usa/federal/fit-calculator.js';
import type { UsStateFigures } from '../usa/state/state-figures.js';

// ============================================================
// TAX ENGINE INTERFACES
// Strategy + registry pattern — each jurisdiction + tax_type is a plugin.
// ============================================================

export type PayFrequency = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly' | 'quincenal' | 'annual';
export type FilingStatus = 'single' | 'married_jointly' | 'head_of_household' | 'married_separately';

export interface TaxInput {
  // Wages for this specific pay period
  taxable_wages: number;
  pay_frequency: PayFrequency;
  tax_year: number;

  // THE DATES OF THE ACT, which the law fixes and nobody configures (#242).
  // ISR and the employment subsidy go by the PAYMENT date — the CFDI's
  // `FechaPago` —; IMSS and INFONAVIT go by the contribution days of each
  // month, which is why the period's range travels too. 'YYYY-MM-DD'.
  pay_date?: string;
  period_start?: string;
  period_end?: string;

  // YTD info (critical for capped taxes)
  ytd_wages?: number;
  ytd_tax_withheld?: number;

  // Employee profile
  filing_status?: FilingStatus;
  w4_data?: {
    filing_status?: FilingStatus;        // Step 1(c); absent = Single (Pub 15-T, a W-4 with no entries)
    form_year?: number;                 // The year printed on the form; absent = 2020 or later (MNE-001-976)
    allowances?: number;                // Line 5 of a form of 2019 or earlier (Worksheet 1A, line 1j)
    multiple_jobs_box?: boolean;        // Box 2c
    dependents_amount?: number;         // Box 3 annual amount
    other_income?: number;              // Box 4a annual
    deductions?: number;                // Box 4b annual
    extra_withholding?: number;         // Box 4c per-paycheck
    exempt?: boolean;                   // «Exempt from withholding», below Step 4(c) (MNE-001-976 part 2)
    nonresident_alien?: boolean;        // Nonresident alien status, the field Pub 15-T requires (#1515)
    effective_from?: string;            // The day the employer put the form into effect (Pub 15 §9)
  };
  // US-specific: employees.is_exempt_fit, the exemption claim of the W-4 on file (MNE-001-976 part 2).
  fit_exempt?: boolean;

  // Jurisdiction-specific extras
  state?: string;
  residence_state?: string;
  work_city?: string;

  // MX-specific
  sbc_daily?: number;                   // SBC (Salario Base de Cotizacion — contribution base salary), daily amount
  days_in_period?: number;
  riesgo_puesto?: string;               // IMSS work risk class 01-05 (the CFDI's RiesgoPuesto; no quota reads it)
  // How the employment subsidy is rounded: a policy of the entity, read by
  // the caller (`readEmploymentSubsidyRounding`), never chosen by the engine.
  employment_subsidy_rounding?: EmploymentSubsidyRounding;
  // The monthly income of a period shorter than a month, against the subsidy's
  // cap (MNE-001-942): the answer, or its reader, which the engine calls only
  // when the two answers fall on different sides of the cap.
  employment_subsidy_eligibility_base?:
    | EmploymentSubsidyEligibilityBase
    | (() => Promise<EmploymentSubsidyEligibilityBase>);
  // How an SBC meets the edge of a band of the employer old-age quota: a
  // policy of the entity too, read by the caller (`readOldAgeBandEdge`).
  imss_old_age_band_edge?: OldAgeBandEdge;
  // Which minimum wage measures the «1.00 SM» band: the worker's area, the
  // entity's single zone or the general zone, read by the caller (`readOldAgeMinimumWageArea`).
  imss_minimum_wage_area?: OldAgeMinimumWageArea;
  // How the IMSS quotas reach the cent: the side's total or each branch first
  // (MNE-001-945), a policy read by the caller (`readImssQuotaRounding`).
  imss_quota_rounding?: ImssQuotaRounding;
  // The work-risk premium of the employer registration, by window (MNE-001-927):
  // read once per run by the caller (`readEmployerRiskPremiums`).
  imss_risk_premiums?: EmployerRiskPremiums;
  /** Days of a leave the IMSS certified, 'YYYY-MM-DD': only retirement is due on them (LSS art. 31 fr. IV). */
  imss_quota_free_dates?: readonly string[];

  // US-specific: the Social Security wage base in force on the pay date, read
  // once per run by the caller (MNE-001-275); a calculator reads it without.
  ss_wage_base?: number;
  // US-specific: the FUTA wage base and net rate in force on the pay date,
  // read once per run by the caller (MNE-001-327); the calculator reads them without.
  futa?: UsFutaFigures;
  // US-specific: the six FICA rates in force on the pay date, read once per run
  // by the caller (MNE-001-514); a calculator reads them without.
  fica?: UsFicaRates;
  // US-specific: the Worksheet 1A amounts of lines 1g and 1k in force on the pay
  // date, read once per run by the caller (MNE-001-976); the FIT reads them without.
  fit_w4?: UsFitWorksheetFigures;
  // US-specific: the work state's figures in force on the pay date, read once per run
  // and state by the caller (MNE-001-514 part 2); a state calculator reads them without.
  us_state?: UsStateFigures;

  // Employer experience rate overrides (SUTA etc.)
  experience_rate?: number;
}

export interface TaxOutput {
  tax_amount: number;
  taxable_wages_used: number;
  rate_applied?: number;
  is_credit?: boolean;                  // For subsidio al empleo, EITC
  jurisdiction: string;
  tax_type: string;
  notes?: string;
  breakdown?: Record<string, number>;   // Sub-components (IMSS has 5 ramos)
  /** IMSS with a certified leave: per month, the days quoted in every branch and what they owe, unrounded. */
  quota_months?: { month: string; days: number; amount: string }[];
}

export interface ITaxCalculator {
  jurisdiction: string;                 // 'US-FEDERAL', 'US-CA', 'MX', 'US-NYC'
  taxType: string;                      // 'fit', 'fica_ss', 'fica_medicare', 'isr', 'imss', etc.
  calculate(input: TaxInput): Promise<TaxOutput>;
}
