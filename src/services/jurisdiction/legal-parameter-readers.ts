import type { JurisdictionCode } from './jurisdiction.js';

// ============================================================
// MNE-001-328 (#123) · THE KEYS OF THE LAW THAT SOMETHING READS
//
// `doctor` fails when a key with a reader has no figure in force today
// (docs/jurisdicciones.md §3.4). Which keys have a reader is this list: written
// as literals, so `doctor` does not load the payroll, the CFDI classifier or the
// asset engine to learn their keys. tests/services/jurisdiction/
// legal-parameter-readers.spec.ts keeps it true: every key is spelled in the
// file named here, every file that calls `legalParameterAt` is a known call
// site, and every key a migration loads is listed.
//
// A key of a law that starts in the future has no row in force before it
// starts, and nothing reads it before then: its `readFrom` says the first day
// something does, and `doctor` asks for it only from that day (#1486).
// ============================================================

/** One key of `legal_parameters` that the code reads, and where it is spelled. */
export interface LegalParameterReaderKey {
  jurisdiction: JurisdictionCode;
  key: string;
  /** The file under src/ that spells the key for its reader. */
  readBy: string;
  /**
   * 'YYYY-MM-DD', the first date the reader reads the key, when its first row
   * starts later than the code that reads it. Before it `doctor` does not ask.
   */
  readFrom?: string;
  /**
   * MNE-001-922 · The law that grants it has an end date, and its repeal row is
   * an answer the reader gives (a refusal by key), not a gap: `doctor` does not
   * fail on it. Absent, a repealed key with a reader is a gap.
   */
  endsByLaw?: true;
}

const MX = (readBy: string, keys: readonly string[]): LegalParameterReaderKey[] =>
  keys.map((key) => ({ jurisdiction: 'MX', key, readBy }));
const US = (readBy: string, keys: readonly string[]): LegalParameterReaderKey[] =>
  keys.map((key) => ({ jurisdiction: 'US', key, readBy }));

const OLD_AGE_BANDS = ['sm_1_00', 'uma_1_50', 'uma_2_00', 'uma_2_50', 'uma_3_00', 'uma_3_50', 'uma_4_00', 'uma_above_4_00'];

export const LEGAL_PARAMETER_READERS: readonly LegalParameterReaderKey[] = Object.freeze([
  // The legal floors of two panel keys (LFT arts. 80 and 87).
  ...MX('src/services/policy/pending-catalog.ts', ['aguinaldo.minimum_days', 'vacation_premium.minimum_rate']),
  // LISR arts. 34-35, read when an asset class is seeded.
  ...MX(
    'src/services/assets/asset-service.ts',
    ['buildings', 'office_furniture', 'computers', 'vehicles', 'machinery_other', 'dies_and_tools'].map(
      (c) => `income_tax.depreciation_max_rate.${c}`
    )
  ),
  // LISR art. 36 fr. II, read when an automobile is registered or corrected (migration 396, MNE-001-916).
  ...MX('src/services/assets/asset-service.ts', [
    'income_tax.investment_cap.automobile',
    'income_tax.investment_cap.electric_automobile',
  ]),
  // LISR arts. 33-35, read when `asset category create` gives a class its rate (MNE-001-887 and 1231, migrations 392 and 412).
  ...MX('src/services/assets/lisr-max-rates.ts', [
    'income_tax.amortization_max_rate.deferred_charges',
    'income_tax.amortization_max_rate.preoperative_expenses',
    'income_tax.amortization_max_rate.deferred_expenses',
  ]),
  ...MX('src/services/assets/lisr-max-rates.ts', [
    'historic_buildings', 'train_fuel_pumps', 'railway_tracks',
    'rolling_stock', 'track_machinery', 'railway_signalling',
    'vessels', 'crop_dusting_aircraft', 'aircraft',
    'livestock_and_plants', 'telephone_towers_and_cables', 'telephone_radio_systems',
    'telephone_transmission', 'telephone_switching', 'telephone_other',
    'satellite_space_segment', 'satellite_ground_equipment', 'accessibility_adaptations',
    'renewable_energy', 'bicycles_and_electric_motorcycles', 'real_estate_usufruct',
    'machinery_electricity_and_milling', 'machinery_primary_metal_and_tobacco', 'machinery_paper',
    'machinery_metal_products_and_food', 'machinery_leather_and_chemicals', 'machinery_electric_transport_and_oil',
    'machinery_textiles', 'machinery_mining_and_road_transport', 'machinery_air_transport_and_broadcasting',
    'machinery_restaurants', 'machinery_construction_and_farming', 'machinery_research',
    'machinery_computer_components',
  ].map((c) => `income_tax.depreciation_max_rate.${c}`)),
  // LISR art. 93: exempt caps and the overtime share; LFT art. 66.
  ...MX('src/services/payroll/mx/isr-exemption.ts', [
    'income_tax.exempt_cap.aguinaldo_uma',
    'income_tax.exempt_cap.vacation_premium_uma',
    'income_tax.exempt_share.overtime',
    'income_tax.exempt_cap.overtime_uma_per_week',
    'labor.overtime.double_hours_per_week',
    'income_tax.exempt_cap.ptu_uma',
    'income_tax.exempt_cap.sunday_premium_uma_per_sunday',
  ]),
  // LISR art. 93, the paragraph after the fractions: the social-welfare cap (migration 375).
  ...MX('src/services/payroll/mx/social-welfare-exemption.ts', [
    'income_tax.social_welfare.income_limit_annual_uma',
    'income_tax.exempt_cap.social_welfare_annual_uma',
  ]),
  // LISR art. 97, last paragraph, b): above it the employer computes no annual tax (migration 432, MNE-001-934).
  ...MX('src/services/payroll/mx/annual-isr.ts', ['income_tax.annual_calculation.income_limit']),
  ...MX('src/services/payroll/mx/separation-isr.ts', ['income_tax.exempt_cap.separation_uma_per_year_of_service']),
  // The employment subsidy of the 2026 decree and its excess over the ISR.
  ...MX('src/services/payroll/mx/isr-calculator.ts', [
    'employment_subsidy.monthly_income_cap',
    'uma.monthly',
    'employment_subsidy.uma_monthly_rate',
  ]),
  ...MX('src/services/payroll/mx/employment-subsidy.ts', ['employment_subsidy.excess_over_isr_paid_share']),
  // The INFONAVIT credit discount: the damage insurance a bimester and the 20 % ceiling of
  // who earns the minimum wage (RIPAED art. 47, LFT art. 97 fr. III; migration 360), and the
  // UMI a credit in times is converted with (the INFONAVIT value table of the IMSS SUA; migration 380).
  ...MX('src/services/payroll/mx/infonavit-calculator.ts', [
    'infonavit.damage_insurance_per_bimester',
    'infonavit.minimum_wage_discount_ceiling',
    'infonavit.umi_daily',
  ]),
  // LSS: the employer old-age quota by SBC band (migration 330).
  ...MX(
    'src/services/payroll/mx/old-age-band.ts',
    OLD_AGE_BANDS.map((band) => `imss.old_age.employer_rate.${band}`)
  ),
  // The state payroll tax: each state's due day and what its law leaves out of the base (#1778).
  ...MX('src/services/payroll/mx/isn-state-rules.ts', [
    ...['bcn', 'cmx', 'jal', 'nle', 'que'].flatMap((state) => [`isn.due_day.${state}`, `isn.ptu_excluded.${state}`]),
    'isn.quarterly_up_to_workers.bcn',
    ...['cmx', 'jal', 'nle', 'que'].map((state) => `isn.risk_indemnity_by_law_excluded.${state}`),
    ...['jal', 'nle', 'que'].map((state) => `isn.risk_indemnity_by_contract_excluded.${state}`),
  ]),
  // LISR and LIVA withholdings on a received CFDI.
  ...MX('src/services/xml-ingestion/withholding-law.ts', [
    'income_tax.withholding.professional_fees_rate',
    'income_tax.withholding.lease_rate',
    'vat.withholding.individual_thirds',
    'vat.withholding.freight_rate',
    'income_tax.withholding.resico_rate',
  ]),
  // LISR 27-III and 28-XX.
  ...MX('src/services/xml-ingestion/cfdi-decisions.ts', [
    'income_tax.cash_payment_deduction_limit',
    'income_tax.restaurant_deductible_rate',
  ]),
  ...MX('src/services/fiscal/provisional-income-tax-inputs.ts', ['income_tax.corporate_rate']),
  ...MX('src/services/accruals/ptu.ts', ['ptu.rate']),
  // LIVA art. 1o., read on the day of an asset sale whose CFDI is still to come (decision review #1505, migration 383).
  ...MX('src/services/fiscal/asset-sales.ts', ['vat.standard_rate']),
  // The LISR reform of DOF 13-11-2026 in the provisional ISR (#1486): the 2027 coefficient factors of the
  // decree's second article, fr. I, and the share of the profit that pending losses may reduce (art. 78-D),
  // each with a row of 1.0000 since 2014; the threshold and the 0.9667 test start on 2027-01-01.
  ...MX('src/services/fiscal/deduction-control.ts', [
    'income_tax.provisional_2027.coefficient_factor.within_share',
    'income_tax.provisional_2027.coefficient_factor.above_share',
    'income_tax.deduction_control.loss_share_of_profit',
  ]),
  ...MX('src/services/fiscal/deduction-control.ts', [
    'income_tax.provisional_2027.deduction_test_share',
    'income_tax.deduction_control.income_threshold',
  ]).map((r) => ({ ...r, readFrom: '2027-01-01' })),
  // The 8 % of the border-region incentive decrees, read on a CFDI's date; they end on a date (migration 376).
  ...MX('src/services/jurisdiction/border-region.ts', ['vat.border_rate.northern', 'vat.border_rate.southern']).map(
    (r): LegalParameterReaderKey => ({ ...r, endsByLaw: true })
  ),
  ...US('src/services/payroll/usa/federal/fica-calculator.ts', [
    'ss.wage_base',
    'ss.rate_employee',
    'ss.rate_employer',
    'medicare.rate_employee',
    'medicare.rate_employer',
    'medicare.additional_rate',
    'medicare.additional_withholding_threshold',
  ]),
  ...US('src/services/payroll/usa/federal/futa-calculator.ts', ['futa.wage_base', 'futa.rate', 'futa.max_credit_rate']),
  // Schedule A (Form 940): the year's list of credit reduction states and each listed state's rate (migration 366, MNE-001-981).
  ...US('src/services/payroll/usa/federal/futa-credit-reduction.ts', [
    'futa.credit_reduction.list',
    'futa.credit_reduction.CA',
    'futa.credit_reduction.NY',
    'futa.credit_reduction.VI',
  ]),
  // Pub 15-T Worksheet 1A: the line 1g amounts and the line 1k amount per allowance (migration 362).
  ...US('src/services/payroll/usa/federal/fit-calculator.ts', [
    'fit.w4_line_1g.married_jointly',
    'fit.w4_line_1g.other',
    'fit.w4_line_1k.allowance',
  ]),
  // IRS Publication 15 §7: the optional and the mandatory flat rates of supplemental wages and the
  // threshold of the mandatory one (migration 363, MNE-001-977).
  ...US('src/services/payroll/usa/federal/supplemental-wages.ts', [
    'fit.supplemental.optional_flat_rate',
    'fit.supplemental.mandatory_flat_rate',
    'fit.supplemental.mandatory_threshold',
  ]),
  // The state payroll figures of the five states migration 439 loads, by pay date (MNE-001-514 part 2).
  ...US('src/services/payroll/usa/state/state-figures.ts', [
    'suta.wage_base.CA', 'suta.wage_base.NY', 'suta.wage_base.IL', 'suta.wage_base.TX', 'suta.wage_base.FL',
    'suta.new_employer_rate.CA', 'suta.new_employer_rate.NY', 'suta.new_employer_rate.IL',
    'suta.new_employer_rate.TX', 'suta.new_employer_rate.FL',
    'sdi.employee_rate.CA', 'sdi.employee_rate.NY',
    'sit.flat_rate.IL', 'sit.personal_exemption.IL',
  ]),
  ...US('src/services/ap/form-1099-nec.ts', ['form_1099_nec.threshold', 'backup_withholding.rate']),
  // IRS Publication 15 §11 and §14: the next-day and FUTA deposit thresholds, read when a US run is approved (MNE-001-979).
  ...US('src/services/payroll/usa/us-deposit-schedule.ts', ['federal_deposit.next_day_threshold', 'futa.deposit_threshold']),
  // The instructions of Form 941, line 16: box 1 under 2,500, and the record that a quarter of 100,000 still owes (MNE-001-980, migration 364).
  ...US('src/services/payroll/usa/forms/form-941-generator.ts', [
    'form_941.de_minimis_threshold',
    'form_941.de_minimis_record_threshold',
  ]),
  // FLSA §6 and CCPA Title III (15 U.S.C. 1673), read by the garnishment cascade on the pay date.
  ...US('src/services/payroll/usa/garnishments/garnishment-engine.ts', [
    'minimum_wage.federal_hourly',
    'ccpa.weekly_minimum_wage_multiple',
    'ccpa.creditor_share',
    'ccpa.support_share.supporting_other_family',
    'ccpa.support_share.not_supporting_other_family',
    'ccpa.support_share.supporting_other_family_arrears',
    'ccpa.support_share.not_supporting_other_family_arrears',
  ]),
]);
