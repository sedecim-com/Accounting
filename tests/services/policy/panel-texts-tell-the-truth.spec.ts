import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import { getPolicySpec, type PolicySpec } from '../../../src/services/policy/policy-service.js';
import { basisLock, investmentBaseFor, taxRateForBasis } from '../../../src/services/assets/depreciation.js';
import { DECISIONS, DEFAULT_THRESHOLDS, PREPAID_THRESHOLD_MXN } from '../../../src/services/xml-ingestion/cfdi-decisions.js';
import type { CfdiFacts } from '../../../src/services/xml-ingestion/cfdi-facts.js';
import type { FixedAsset } from '../../../src/types/index.js';
import { DepreciationMethod, JournalEntryType } from '../../../src/types/index.js';
import { effectiveInvestmentBase } from '../../../src/services/assets/depreciation-math.js';
import { REQUIRED_ACCOUNTS, ROLE_MAP } from '../../../src/services/xml-ingestion/account-roles-seed.js';
import { CATALOGO_UNIVERSAL } from '../../../src/services/accounting/chart-seed.js';
import { t } from '../../../src/i18n/index.js';
import { EN } from '../../../src/i18n/en.js';
import { ES } from '../../../src/i18n/es.js';
import {
  bankReconciledBox,
  benefitsAccruedBox,
  fxRevaluedBox,
  previousPeriodClosedBox,
  severityOfMissingCloseStep,
  yearMonthsSealedBox,
  yearSealNeedsSealedMonths,
} from '../../../src/services/accounting/period-close.js';
import { ACCRUED_BENEFITS } from '../../../src/services/payroll/common/benefit-payment.js';
import { softCloseVerdict } from '../../../src/services/accounting/soft-close-posting.js';

// ============================================================
// THE PANEL TEXT SAYS WHAT THE CODE DOES (T21b · #301, MNE-001-073)
//
// The accountant answers `init` and `pending` trusting each question's text.
// `every-policy-key-has-reader` (E1.3) checks that SOME reader exists; it does
// not check what the text claims. These tests do: each claim a text makes is
// held against the code that should make it true, so restoring the old texts
// ("never reads it", "BOTH schedules", "with no floor at all") fails here.
// ============================================================

const ROOT = path.resolve(__dirname, '../../..');

function spec(key: string): PolicySpec {
  const s = getPolicySpec(key);
  if (s === undefined) throw new Error(`test precondition: "${key}" must be in POLICY_CATALOG`);
  return s;
}

/** Every `.ts` file under src/ with this basename. */
function sourcesNamed(base: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === base) found.push(p);
    }
  };
  walk(path.join(ROOT, 'src'));
  return found;
}

/** The source passes this key to a policy reader (getPolicy / getPolicyNumber / getPolicyAmount). */
function readsKey(file: string, key: string): boolean {
  const src = fs.readFileSync(file, 'utf8');
  return new RegExp(`getPolicy(Number|Amount)?\\s*\\([^)]{0,80}?['"\`]${key}['"\`]`).test(src);
}

describe('dias_aguinaldo — the text names who reads it, and they do', () => {
  const s = spec('dias_aguinaldo');

  it('does not say that nothing reads it', () => {
    expect(s.impact).not.toMatch(/never reads|hardcodes/i);
  });

  it('names the settlement and the monthly provision as its readers', () => {
    expect(s.impact).toMatch(/finiquito-calculator\.ts/);
    expect(s.impact).toMatch(/provisions-run\.ts/);
  });

  it('every file the text names as a reader reads the key', () => {
    const named = [...s.impact.matchAll(/([a-z0-9-]+\.ts)\b/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThanOrEqual(2);
    for (const base of named) {
      const files = sourcesNamed(base);
      expect(files, `${base} is named by the text but does not exist under src/`).toHaveLength(1);
      expect(readsKey(files[0], 'dias_aguinaldo'), `${base} is named as a reader but never reads the key`).toBe(true);
    }
  });

  it('says the legal floor is enforced, and both readers enforce it', () => {
    expect(s.impact).toMatch(/legal minimum/i);
    for (const base of ['finiquito-calculator.ts', 'provisions-run.ts']) {
      const src = fs.readFileSync(sourcesNamed(base)[0], 'utf8');
      expect(src, `${base} must check the floor it is said to check`).toMatch(/exigirPisoLegal\(\s*'dias_aguinaldo'/);
    }
  });

  it('what it does uses the answer, not a fixed fifteen days', () => {
    expect(s.whatIDo).not.toMatch(/on fifteen days/i);
    expect(s.whatIDo).toMatch(/days you set/i);
  });
});

describe('base_depreciacion — the text promises one posted schedule and the lock the run enforces', () => {
  const s = spec('base_depreciacion');
  const asset = (over: Partial<FixedAsset>): FixedAsset => ({ tax_rate: null, ...over }) as FixedAsset;

  // MNE-001-885: the run writes the other basis's row unposted; only one is posted.
  it('says one schedule is posted and the other is written without reaching the ledger', () => {
    expect(s.impact).toMatch(/only this schedule is posted/i);
    expect(s.impact).toMatch(/row of the other basis for the month without posting it \(it never reaches the ledger\)/);
    expect(s.jurisdictions?.US?.impact).toMatch(/only this schedule is posted/i);
  });

  it('says an asset with posted rows is refused on the other basis, which is what basisLock does', () => {
    expect(s.impact).toMatch(/refuses/i);
    expect(basisLock(new Set(['book']), 'tax')).not.toBeNull();
    expect(basisLock(new Set(['tax']), 'book')).not.toBeNull();
    expect(basisLock(new Set(['book']), 'book')).toBeNull();
  });

  it('says an asset without a stored tax rate stays on its useful life, which is what taxRateForBasis does', () => {
    expect(s.impact).toMatch(/without a stored (tax )?rate/i);
    expect(taxRateForBasis(asset({ tax_rate: null }), 'tasa_lisr')).toBeUndefined();
    expect(taxRateForBasis(asset({ tax_rate: '0.35' } as Partial<FixedAsset>), 'tasa_lisr')).toBe('0.35');
  });

  it('says tasa_lisr runs on the original investment (art. 31 LISR), which is what investmentBaseFor does', () => {
    expect(s.impact).toMatch(/original investment with no salvage value subtracted \(art\. 31 LISR\)/);
    expect(investmentBaseFor('tasa_lisr', undefined)).toBe('original_investment');
    expect(investmentBaseFor('vida_util_nif', undefined)).toBe('cost_less_salvage');
  });

  it('says a rate-less asset runs on its life on cost less salvage, which is what effectiveInvestmentBase does', () => {
    expect(s.impact).toMatch(/without a stored tax rate .* useful life, on cost less the salvage value, under either answer/);
    const rateless = {
      acquisition_cost: '100000',
      salvage_value: '10000',
      useful_life_months: 60,
      depreciation_start_date: new Date(2026, 0, 1),
      method: DepreciationMethod.STRAIGHT_LINE,
      investment_base: investmentBaseFor('tasa_lisr', undefined),
    };
    expect(effectiveInvestmentBase(rateless)).toBe('cost_less_salvage');
  });
});

describe('umbral_anticipado_mxn — the text says where the floor applies today', () => {
  const s = spec('umbral_anticipado_mxn');
  const decision = DECISIONS.find((d) => d.id === 'gasto_vs_anticipado')!;
  const facts = (subtotal: number): CfdiFacts =>
    ({ direction: 'recibido', tipo: 'I', subtotal, conceptosDescripcion: 'Seguro anual de flotilla' }) as CfdiFacts;

  it('does not say the classifier has no floor, because it has one', () => {
    expect(s.impact).not.toMatch(/no floor|any amount/i);
    expect(decision.applies(facts(PREPAID_THRESHOLD_MXN - 0.01), DEFAULT_THRESHOLDS)).toBe(false);
    expect(decision.applies(facts(PREPAID_THRESHOLD_MXN), DEFAULT_THRESHOLDS)).toBe(true);
  });

  it('says `prepaid create` stops below the threshold unless forced, and the prepaid service reads the key', () => {
    expect(s.impact).toMatch(/prepaid create/);
    expect(s.impact).toMatch(/--force/);
    expect(readsKey(path.join(ROOT, 'src/services/accruals/prepaid-service.ts'), 'umbral_anticipado_mxn')).toBe(true);
  });

  it('says whether ingestion uses the answer or the default, matching what pre-registration reads', () => {
    // When pre-registration starts passing the entity's answer to the
    // classifier (MNE-001-045), this flips and the text has to follow.
    const preReg = path.join(ROOT, 'src/services/xml-ingestion/pre-registration-service.ts');
    if (readsKey(preReg, 'umbral_anticipado_mxn')) {
      expect(s.impact).not.toMatch(/not your answer/i);
      expect(s.impact).toMatch(/classifier compares against your answer/i);
    } else {
      expect(s.impact).toMatch(/fixed default of 5,000 MXN, not your answer/i);
    }
  });
});

// MNE-001-632 (#692). The rationale cited NIF B-3 and nobody had read it; the
// corpus carries no text of that standard. It now leans on the seeded chart.
describe('received_credit_note_cost — the default rationale leans on the chart, and the chart says so', () => {
  const s = spec('received_credit_note_cost');
  const STANDARD = /\b(NIF|NIIF|IFRS|IAS|NIC)\b/;

  it('cites no accounting standard, in either language', () => {
    expect(s.defaultRationale).not.toMatch(STANDARD);
    expect(s.defaultRationale).toBe(t('policy.received_credit_note_cost.rationale', {}, 'en'));
    expect(t('policy.received_credit_note_cost.rationale', {}, 'es')).not.toMatch(STANDARD);
  });

  it('says 5200 belongs to cost of sales, which is where the seed puts purchase returns', () => {
    expect(s.defaultRationale).toMatch(/5200 belongs to cost of sales/);
    expect(ROLE_MAP.devolucion_compras).toBe('5200');
    expect(REQUIRED_ACCOUNTS.find((a) => a.code === '5200')?.fs_category).toBe('cogs');
  });

  it('says an expense goes by default to 6100, operating expenses, which is where the seed puts the expense role', () => {
    expect(s.defaultRationale).toMatch(/goes to by default \(6100\) to operating expenses/);
    expect(ROLE_MAP.gasto).toBe('6100');
    expect(CATALOGO_UNIVERSAL.find((a) => a.code === '6100')?.fs).toBe('operating_expenses');
  });
});

describe('year_seal_with_unsealed_months — the text says what the seal does, and cites only what the corpus carries', () => {
  const s = spec('year_seal_with_unsealed_months');
  const december = [{ period_name: 'December 2025', status: 'soft_close' }];
  const corpus = (file: string): string => fs.readFileSync(path.join(ROOT, 'src/ai/docs', file), 'utf8');

  it('the close reads the key, and the default is the answer that refuses', () => {
    expect(readsKey(path.join(ROOT, 'src/services/accounting/period-close.ts'), 'year_seal_with_unsealed_months')).toBe(true);
    expect(s.defaultValue).toBe('require_hard_close');
    expect(yearSealNeedsSealedMonths(s.defaultValue)).toBe(true);
    expect(s.options.map((o) => o.value)).toEqual(['require_hard_close', 'accept_unsealed']);
  });

  it('says the default refuses the seal and not the soft close of the last period, which is what the box does', () => {
    expect(s.impact).toMatch(/that seal is refused while another period of the year is in soft close, open or future/);
    expect(s.impact).toMatch(/the soft close of the last period is not stopped/);
    expect(yearMonthsSealedBox(december, 'require_hard_close', 'soft_close').severity).toBe('blocking');
    expect(yearMonthsSealedBox(december, 'require_hard_close', 'open').severity).toBe('warning');
  });

  it('says accept_unsealed seals and the checklist warns and names them, which is what the box does', () => {
    expect(s.impact).toMatch(/With "accept_unsealed" the year is sealed over them, and the close checklist warns and names them \(box year-months-sealed\)/);
    const box = yearMonthsSealedBox(december, 'accept_unsealed', 'soft_close');
    expect(box.codigo).toBe('year-months-sealed');
    expect(box.severity).toBe('warning');
    expect(box.details).toContain('December 2025 (soft_close)');
  });

  it('cites NIF A-1 chapter 20 and NIF B-1 for what the corpus says of them', () => {
    expect(s.defaultRationale).toMatch(/costs and expenses belong to the period of the revenue they produce \(NIF A-1, chapter 20\)/);
    expect(corpus('nif-marco.md')).toMatch(/Los costos se reconocen en\s+el mismo periodo que los ingresos que generan/);
    expect(s.defaultRationale).toMatch(/NIF B-1 corrects an error of a closed fiscal year with an adjusting entry in the current period against retained earnings, without reopening it/);
    expect(corpus('nif-registro.md')).toMatch(/Error de un ejercicio YA CERRADO\*\*: no se reabre ni se borra nada/);
  });

  it('says that no paragraph is cited for the order of the closes, and names no other norm', () => {
    expect(s.defaultRationale).toMatch(/No paragraph of the standards this system carries rules on the order between the monthly closes and the annual one, so none is cited for it/);
    expect(s.defaultRationale).toMatch(/ADR-0006, decision 1/);
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|NIIF|IFRS|CFF|LISR|LIVA|RMF|LGSM)\b/g)].map((m) => m[1]))].sort();
    expect(norms(s.defaultRationale)).toEqual(['NIF A-1', 'NIF B-1']);
    const spanish = t('policy.year_seal_with_unsealed_months.rationale', {}, 'es');
    expect(s.defaultRationale).toBe(t('policy.year_seal_with_unsealed_months.rationale', {}, 'en'));
    expect(spanish).toMatch(/para eso no se cita ninguno/);
    expect(norms(spanish)).toEqual(['NIF A-1', 'NIF B-1']);
  });
});

// MNE-001-739 (#601). The ISR of a paycheck paid apart. The text names its
// reader, says what each option does, and cites the regulation only to say
// its text is not in this system.
describe('separate_payment_isr — the text says what the reader does, and cites only what the repository carries', () => {
  const s = spec('separate_payment_isr');
  const research = fs.readFileSync(
    path.join(ROOT, 'docs/investigacion/2026-09-06-normas-y-motores/normas/fiscal-mx.md'), 'utf8'
  );

  it('names separate-payment-isr.ts as its reader, and that file reads the key', () => {
    expect(s.impact).toMatch(/Read by separate-payment-isr\.ts/);
    const file = sourcesNamed('separate-payment-isr.ts');
    expect(file).toHaveLength(1);
    const src = fs.readFileSync(file[0], 'utf8');
    expect(src).toMatch(/SEPARATE_PAYMENT_ISR_POLICY = 'separate_payment_isr'/);
    expect(src).toMatch(/getPolicy\(ctx, SEPARATE_PAYMENT_ISR_POLICY/);
  });

  it('the default is the accumulated base, and the text says it never withholds less than the paycheck alone', async () => {
    const { isrOfPaycheckInPeriod } = await import('../../../src/services/payroll/mx/separate-payment-isr.js');
    expect(s.defaultValue).toBe('period_accumulated_base');
    expect(s.defaultRationale).toMatch(/never withholds less than the tariffs of each paycheck alone/);
    const args = { separate: true, otherPaychecks: 1, ownBase: '541.53', onCombinedBase: '2588.54', alreadyCaused: '1204.26' };
    expect(isrOfPaycheckInPeriod({ ...args, treatment: 'period_accumulated_base' }).toFixed(2)).toBe('1384.28');
    expect(isrOfPaycheckInPeriod({ ...args, treatment: 'own_paycheck_base' }).toFixed(2)).toBe('541.53');
  });

  it('says the regulation\'s option is refused because its text is not here, which the research note confirms', async () => {
    const { isrOfPaycheckInPeriod } = await import('../../../src/services/payroll/mx/separate-payment-isr.js');
    expect(s.impact).toMatch(/"regulation_optional_procedure" is refused/);
    expect(s.defaultRationale).toMatch(/RLISR art\. 174\) is not compared, because this system does not carry its text/);
    expect(research).toMatch(/El RLISR \(art\. 174, retención opcional de aguinaldo\/PTU; art\. 177\) .* no se abrieron/);
    expect(() => isrOfPaycheckInPeriod({
      treatment: 'regulation_optional_procedure', separate: true, otherPaychecks: 0,
      ownBase: 1, onCombinedBase: null, alreadyCaused: 0,
    })).toThrow();
  });

  it('cites the same norms in English and in Spanish, and no other', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR|RLISR|CFF|LFT|LSS|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.separate_payment_isr.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['LISR', 'RLISR']);
    expect(norms(t('policy.separate_payment_isr.rationale', {}, 'es'))).toEqual(['LISR', 'RLISR']);
  });
});

// MNE-001-1316 (#1778). The benefit above the legal minimum of who earns the
// minimum wage: the example is the hand figure of both answers.
describe('minimum_wage_benefit_excess — the text says what the reader does', () => {
  const s = spec('minimum_wage_benefit_excess');

  it('names minimum-wage-benefits.ts as its reader, and that file reads the key only above the minimum', () => {
    expect(s.impact).toMatch(/Read by minimum-wage-benefits\.ts/);
    const src = fs.readFileSync(sourcesNamed('minimum-wage-benefits.ts')[0], 'utf8');
    expect(src).toMatch(/if \(benefit\.lte\(minimum\)\) return [^;]+;\n\s+const \{ value \} = await getPolicy\(/);
  });

  it('the default can only withhold more, and the example gives the figure of each answer', async () => {
    const { MINIMUM_WAGE_EXCESS_POLICIES } = await import('../../../src/services/payroll/mx/minimum-wage-benefits.js');
    expect(s.defaultValue).toBe('larger_of_the_two');
    expect(s.options.map((o) => o.value)).toEqual([...MINIMUM_WAGE_EXCESS_POLICIES]);
    const [paid, minimum, general] = [new Decimal('315.04').times(40), new Decimal('315.04').times(15), new Decimal('117.31').times(30)];
    expect([minimum, paid.minus(minimum), paid.minus(minimum).minus(general)].map((x) => x.toFixed(2))).toEqual(['4725.60', '7876.00', '4356.70']);
    expect(s.whyAsking).toMatch(/4,725\.60, are exempt, and the ISR falls on 7,876\.00 .* or on 4,356\.70 with both/);
  });
});

// MNE-001-923 (#1076). The ISR of a minimum-wage worker who also gets another
// taxed earning. The text names its reader, quotes only the paragraph the
// corpus carries, and its example is the hand figure of both answers.
describe('minimum_wage_isr_exemption — the text says what the reader does, and the corpus carries the paragraph it cites', () => {
  const s = spec('minimum_wage_isr_exemption');

  it('names minimum-wage-worker.ts as its reader, and that file reads the key only over the minimum', () => {
    expect(s.impact).toMatch(/Read by minimum-wage-worker\.ts, only in that case/);
    const file = sourcesNamed('minimum-wage-worker.ts');
    expect(file).toHaveLength(1);
    const src = fs.readFileSync(file[0], 'utf8');
    expect(src).toMatch(/MINIMUM_WAGE_ISR_POLICY = 'minimum_wage_isr_exemption'/);
    expect(src).toMatch(/if \(taxableOfPeriod\.lte\(minimum\)\) return [^;]+;\n\s+const answer = await getPolicy\(/);
  });

  it('the default withholds on the whole base, and the example gives the figure of each answer', async () => {
    const { baseForTariff, MINIMUM_WAGE_ISR_POLICIES } = await import('../../../src/services/payroll/mx/minimum-wage-worker.js');
    expect(s.defaultValue).toBe('only_minimum_wage_paid');
    expect(s.options.map((o) => o.value)).toEqual([...MINIMUM_WAGE_ISR_POLICIES]);
    expect(s.defaultRationale).toMatch(/the one that can only withhold more/);
    // Quincenal tariff of 2026: bracket 3 on 5 825.60, bracket 2 on the 1 100.00 over the minimum of 4 725.60.
    expect(s.whyAsking).toMatch(/withholds 456\.73 on the whole base and 51\.68 on the excess/);
    expect((207.75 + (5825.6 - 3537.16) * 0.1088).toFixed(2)).toBe('456.73');
    const excess = baseForTariff(
      {
        treatment: 'tariff_on_excess', policy: 'minimum_wage_part_never_taxed', days: new Decimal(15),
        earned: { zone: 'general', declaredBy: null, daily: '315.04' }, minimum: new Decimal('4725.60'),
        taxableOfPeriod: new Decimal('5825.60'),
      },
      '5825.60'
    );
    expect((7.95 + (excess - 416.71) * 0.064).toFixed(2)).toBe('51.68');
  });

  it('the paragraph it reads is in the corpus, with its source and the day it was read', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toContain(
      '«Quienes hagan pagos por los conceptos a que se refiere este Capítulo están obligados a efectuar retenciones y ' +
        'enteros mensuales que tendrán el carácter de pagos provisionales a cuenta del impuesto anual. No se efectuará ' +
        'retención a las personas que en el mes únicamente perciban un salario mínimo general correspondiente al área ' +
        'geográfica del contribuyente.»'
    );
    expect(manual).toMatch(/LISR art\. 96, first paragraph; source: Cámara de Diputados, [^)]*LISR\.pdf, read 2026-11-27\)/);
    expect(s.defaultRationale).toMatch(/provisional payment on account of the annual tax/);
  });

  it('cites the same norm in English and in Spanish, and no other', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR|RLISR|CFF|LFT|LSS|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.minimum_wage_isr_exemption.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['LISR']);
    expect(norms(t('policy.minimum_wage_isr_exemption.rationale', {}, 'es'))).toEqual(['LISR']);
  });
});

// MNE-001-945 (#1076). How the IMSS quotas reach the cent. No official text
// gives the SUA's rule, so the text must say so, cite only what was read, and
// keep today's figure as the default.
describe('imss_quota_rounding — the text says no official rule exists, and the default changes no figure', () => {
  const s = spec('imss_quota_rounding');

  it('names imss-quota-rounding.ts as its reader, and that file reads the key', () => {
    expect(s.impact).toMatch(/Read by imss-quota-rounding\.ts for both IMSS engines/);
    const file = sourcesNamed('imss-quota-rounding.ts');
    expect(file).toHaveLength(1);
    const src = fs.readFileSync(file[0], 'utf8');
    expect(src).toMatch(/IMSS_QUOTA_ROUNDING_POLICY = 'imss_quota_rounding'/);
    expect(src).toMatch(/getPolicy\(ctx, IMSS_QUOTA_ROUNDING_POLICY, client\)/);
  });

  it('the default is the total to the cent, and the example gives the figure of each answer', async () => {
    const { IMSS_QUOTA_ROUNDINGS } = await import('../../../src/services/payroll/mx/imss-quota-rounding.js');
    expect(s.defaultValue).toBe('total_to_the_cent');
    expect(s.options.map((o) => o.value)).toEqual([...IMSS_QUOTA_ROUNDINGS]);
    expect(s.defaultRationale).toMatch(/choosing nothing changes nothing/);
    expect(s.impact).toMatch(/pays 117\.77 and 1,007\.03 with the first and 117\.76 and 1,007\.02 with the second/);
  });

  it('the corpus says no official text fixes the rule, and quotes what was read', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toMatch(/NO OFFICIAL TEXT SAYS HOW THE SUA ROUNDS A BRANCH \(#1076, MNE-001-945; read 2026-12-09\)/);
    expect(manual).toContain('usando el programa informático, autorizado por el Instituto.»');
    expect(manual).toContain('«Para determinar las contribuciones se considerarán, inclusive, las fracciones del peso.»');
    expect(manual).toContain('se encuentran diferencias de centavos entre la Cédula de Determinación de Cuotas y Resumen de Liquidación');
    expect(manual).toMatch(/NEVER present a per-branch rule as the SUA's/);
  });

  it('cites the same norms in English and in Spanish, and no other', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR|RLISR|CFF|LFT|LSS|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.imss_quota_rounding.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['CFF', 'LSS']);
    expect(norms(t('policy.imss_quota_rounding.rationale', {}, 'es'))).toEqual(['CFF', 'LSS']);
  });
});

// MNE-001-942 (#1076). The monthly income of a weekly or fortnightly paycheck,
// which the subsidy decree does not define. The text names its reader, says it
// is asked only when the two answers differ, gives both figures, and the
// corpus carries the paragraphs it rests on.
describe('employment_subsidy_eligibility_base — the text says no official rule exists, and the default withholds more', () => {
  const s = spec('employment_subsidy_eligibility_base');

  it('names isr-calculator.ts as where it is asked, and employment-subsidy.ts reads the key', () => {
    expect(s.impact).toMatch(/Asked by isr-calculator\.ts only when the two answers fall on different sides of the cap/);
    const reader = fs.readFileSync(sourcesNamed('employment-subsidy.ts')[0], 'utf8');
    expect(reader).toMatch(/EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY = 'employment_subsidy_eligibility_base'/);
    expect(reader).toMatch(/getPolicy\(ctx, EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASE_POLICY, client\)/);
    const engine = fs.readFileSync(sourcesNamed('isr-calculator.ts')[0], 'utf8');
    expect(engine).toMatch(/byPeriods\.greaterThan\(cap\.value\) !== byDays\.greaterThan\(cap\.value\)/);
  });

  it('the default is the larger income, and the example gives the figure of each answer', async () => {
    const { EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASES } = await import('../../../src/services/payroll/mx/employment-subsidy.js');
    expect(s.defaultValue).toBe('period_wage_over_days_times_30_4');
    expect(s.options.map((o) => o.value)).toEqual([...EMPLOYMENT_SUBSIDY_ELIGIBILITY_BASES]);
    expect(s.defaultRationale).toMatch(/credits less and withholds more/);
    expect(s.impact).toMatch(/5,700\.00 is 11,552\.00 a month with the first, over the cap of 11,492\.66, and 11,400\.00 with the second, which gives 264\.30/);
    expect(new Decimal(5700).dividedBy(15).times('30.4').toFixed(2)).toBe('11552.00');
  });

  it('the corpus quotes the paragraphs it rests on, with the edition and the day they were read', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toContain(
      '«Cuando los pagos por salarios sean por periodos menores a un mes, la cantidad del subsidio para el empleo que ' +
        'corresponda a la persona trabajadora, no podrá exceder el monto mensual máximo'
    );
    expect(manual).toMatch(/MNE-001-942; DOF 31-12-2025, codigo=5777649, read 2026-12-09/);
    expect(manual).toMatch(/NEVER present either answer as the decree's/);
  });

  it('cites no norm it does not carry, in English and in Spanish', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR|RLISR|CFF|LFT|LSS|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.employment_subsidy_eligibility_base.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual([]);
    expect(norms(t('policy.employment_subsidy_eligibility_base.rationale', {}, 'es'))).toEqual([]);
  });
});

// MNE-001-937 (#1466). The social-welfare cap of LISR art. 93: two readings
// the law leaves open, each defaulting to the one that withholds more. The
// texts name their reader and cite only the LISR, which the corpus carries.
describe('social_welfare_annual_uma and social_welfare_year_income — the texts name their reader, and the defaults withhold more', () => {
  const annual = spec('social_welfare_annual_uma');
  const income = spec('social_welfare_year_income');
  const source = (): string => {
    const file = sourcesNamed('social-welfare-exemption.ts');
    expect(file).toHaveLength(1);
    return fs.readFileSync(file[0], 'utf8');
  };

  it('names social-welfare-exemption.ts as their reader, and that file reads both keys', () => {
    expect(annual.impact).toMatch(/read by social-welfare-exemption\.ts/);
    expect(income.impact).toMatch(/read by social-welfare-exemption\.ts/);
    const src = source();
    expect(src).toMatch(/SOCIAL_WELFARE_ANNUAL_UMA_POLICY = 'social_welfare_annual_uma'/);
    expect(src).toMatch(/SOCIAL_WELFARE_YEAR_INCOME_POLICY = 'social_welfare_year_income'/);
    expect(src).toMatch(/getPolicy\(ctx, SOCIAL_WELFARE_ANNUAL_UMA_POLICY\)/);
    expect(src).toMatch(/getPolicy\(ctx, SOCIAL_WELFARE_YEAR_INCOME_POLICY\)/);
  });

  it('the options are the reader\'s, and each default is the reading that withholds more', async () => {
    const m = await import('../../../src/services/payroll/mx/social-welfare-exemption.js');
    expect(annual.options.map((o) => o.value)).toEqual([...m.SOCIAL_WELFARE_ANNUAL_UMAS]);
    expect(income.options.map((o) => o.value)).toEqual([...m.SOCIAL_WELFARE_YEAR_INCOMES]);
    expect(annual.defaultValue).toBe('smaller_of_both');
    expect(income.defaultValue).toBe('greater_of_annual_salary_and_year_to_date');
    expect(annual.defaultRationale).toMatch(/withholds more/);
    expect(income.defaultRationale).toMatch(/withholds more/);
    // The figures the impact gives: 7 × 42,794.64 and 117.31 × 365.
    expect(new Decimal('42794.64').times(7).toFixed(2)).toBe('299562.48');
    expect(new Decimal('117.31').times(365).toFixed(2)).toBe('42818.15');
    expect(new Decimal('42818.15').times(7).toFixed(2)).toBe('299727.05');
    expect(annual.impact).toMatch(/299,562\.48[\s\S]*42,818\.15[\s\S]*299,727\.05/);
  });

  it('the corpus quotes the LISR paragraph and LDVUMA art. 4 that make the two readings', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toContain('siete veces el salario mínimo general del área geográfica del contribuyente, elevado al año');
    expect(manual).toContain('III. El valor anual será el producto de multiplicar el valor mensual de la UMA por 12.»');
    expect(manual).toContain('II. El valor mensual será el producto de multiplicar el valor diario de la UMA por 30.4.');
  });

  it('cite the same norms in English and in Spanish, and no other', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR|RLISR|CFF|LFT|LSS|RMF|LDVUMA|NIF [A-E]-\d+)\b/g)].map((x) => x[1]))].sort();
    for (const [s, key, cited] of [[annual, 'social_welfare_annual_uma', ['LDVUMA', 'LISR']], [income, 'social_welfare_year_income', ['LISR']]] as const) {
      expect(s.defaultRationale).toBe(t(`policy.${key}.rationale`, {}, 'en'));
      expect(norms(s.defaultRationale)).toEqual(cited);
      expect(norms(t(`policy.${key}.rationale`, {}, 'es'))).toEqual(cited);
    }
  });
});

// MNE-001-754 (#855). The month an undone vendor payment leaves the papers.
// The text names its reader, says the two callers read it once a month, and
// cites LIVA art. 5 fr. III only for what the corpus carries of it.
describe('vendor_undo_iva_month — the text names its reader and cites only what the corpus carries', () => {
  const s = spec('vendor_undo_iva_month');
  const source = (base: string): string => {
    const files = sourcesNamed(base);
    expect(files, base).toHaveLength(1);
    return fs.readFileSync(files[0], 'utf8');
  };

  it('names hechos.ts as its reader, which declares the key and reads it, and the default is undo_month', () => {
    expect(s.impact).toMatch(/hechos\.ts reads it once for each month either builds/);
    const reader = source('hechos.ts');
    expect(reader).toMatch(/VENDOR_UNDO_IVA_MONTH_KEY = 'vendor_undo_iva_month'/);
    expect(reader).toMatch(/getPolicy\(ctx, VENDOR_UNDO_IVA_MONTH_KEY, client\)/);
    expect(s.defaultValue).toBe('undo_month');
    expect(s.options.map((o) => o.value)).toEqual(['undo_month', 'payment_month']);
  });

  it('the two callers of hechosDelMes read it once, before the facts, and hand the answer over', () => {
    for (const base of ['diot-service.ts', 'iva-workpaper.ts']) {
      const src = source(base);
      expect(src.match(/await readVendorUndoIvaMonth\(ctx, client\)/g), base).toHaveLength(1);
      expect(src, base).toMatch(/hechosDelMes\(client, entityId, [a-z]+, [a-z]+, [A-Za-z]+\.value\)/);
    }
  });

  it('cites LIVA art. 5 fr. III as the CFDI manual carries it, and says the text of the LIVA is not here', () => {
    expect(s.defaultRationale).toMatch(/LIVA art\. 5 fr\. III, as the CFDI manual of this system carries it; the text of the LIVA is not in this system/);
    expect(fs.readFileSync(path.join(ROOT, 'src/ai/docs/mexico-cfdi.md'), 'utf8')).toMatch(/LIVA art\. 1-B, art\. 5-III/);
    expect(s.defaultRationale).toMatch(/amending the month it counted in \(CFF art\. 32\) is also accepted/);
  });

  it('cites the same norms in English and in Spanish, and no other', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LIVA art\. \d+|CFF art\. \d+|LISR|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.vendor_undo_iva_month.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['CFF art. 32', 'LIVA art. 5']);
    expect(norms(t('policy.vendor_undo_iva_month.rationale', {}, 'es'))).toEqual(['CFF art. 32', 'LIVA art. 5']);
  });
});

// Decision review #1507. The month an asset sale undone by `asset restore`
// leaves the IVA paper. The text names its reader, which the paper calls
// once for each charged side, and cites the same LIVA and CFF articles in
// both languages.
describe('asset_sale_restore_iva — the text names its reader and cites LIVA arts. 1o.-B, 11 and 7o.', () => {
  const s = spec('asset_sale_restore_iva');
  const source = (base: string): string => {
    const files = sourcesNamed(base);
    expect(files, base).toHaveLength(1);
    return fs.readFileSync(files[0], 'utf8');
  };

  it('names asset-sales.ts as its reader, which declares the key and reads it, and the default is keep_caused', () => {
    expect(s.impact).toMatch(/asset-sales\.ts reads it once for each charged side the paper builds/);
    const reader = source('asset-sales.ts');
    expect(reader).toMatch(/ASSET_SALE_RESTORE_IVA_KEY = 'asset_sale_restore_iva'/);
    expect(reader).toMatch(/getPolicy\(ctx, ASSET_SALE_RESTORE_IVA_KEY, client\)/);
    expect(s.defaultValue).toBe('keep_caused');
    expect(s.options.map((o) => o.value)).toEqual(['keep_caused', 'restore_month', 'sale_month']);
  });

  it('the IVA workpaper reads it before its charged side and hands the answer to the asset sales', () => {
    const paper = source('iva-workpaper.ts');
    expect(paper.match(/await readAssetSaleRestoreIva\(ctx, client\)/g)).toHaveLength(2);
    expect(paper).toMatch(/assetSalesOfRange\(client, entityId, range, restoreIva\)/);
  });

  it('cites the same norms in English and in Spanish', () => {
    expect(s.defaultRationale).toBe(t('policy.asset_sale_restore_iva.rationale', {}, 'en'));
    for (const text of [s.defaultRationale, t('policy.asset_sale_restore_iva.rationale', {}, 'es')]) {
      expect(text).toMatch(/LIVA arts\. 1o\.-B (and|y) 11/);
      expect(text).toMatch(/LIVA art\. 7o\./);
      expect(text).toMatch(/CFF art\. 32/);
    }
  });
});

// MNE-001-914 (#308). The customer advances in the provisional ISR. The
// text names its reader, which the paper calls once, the default is the
// one that adds, and both languages cite LISR arts. 17 fr. I and 14.
describe('provisional_isr_customer_advances — the text names its reader and cites LISR art. 17 fr. I', () => {
  const s = spec('provisional_isr_customer_advances');
  const source = (base: string): string => {
    const files = sourcesNamed(base);
    expect(files, base).toHaveLength(1);
    return fs.readFileSync(files[0], 'utf8');
  };

  it('names provisional-isr-customer-advances.ts as its reader, which declares the key and reads it, and the default is add', () => {
    expect(s.impact).toMatch(/provisional-isr-customer-advances\.ts reads it once for each paper/);
    const reader = source('provisional-isr-customer-advances.ts');
    expect(reader).toMatch(/CUSTOMER_ADVANCES_POLICY = 'provisional_isr_customer_advances'/);
    expect(reader).toMatch(/getPolicy\(ctx, CUSTOMER_ADVANCES_POLICY, client\)/);
    expect(source('provisional-income-tax.ts').match(/await readCustomerAdvancesTreatment\(ctx, client\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('add');
    expect(s.options.map((o) => o.value)).toEqual(['add', 'warn_only']);
  });

  it('cites the same norms in English and in Spanish', () => {
    expect(s.defaultRationale).toBe(t('policy.provisional_isr_customer_advances.rationale', {}, 'en'));
    for (const text of [s.defaultRationale, t('policy.provisional_isr_customer_advances.rationale', {}, 'es')]) {
      expect(text).toMatch(/LISR art\. 17 fr\. I/);
      expect(text).toMatch(/art\. 14/);
      expect(text).toMatch(/ADR-0006/);
    }
  });
});

// MNE-001-878 (#111). A benefit paid in a pay run consumes its provision. The
// text names its reader and the earning types that reader looks for, and
// cites NIF D-3 as the corpus carries it.
describe('benefit_payment_against_provision — the text names its reader, its earning types and its roles', () => {
  const s = spec('benefit_payment_against_provision');
  const reader = (): string => {
    const files = sourcesNamed('benefit-payment.ts');
    expect(files).toHaveLength(1);
    return fs.readFileSync(files[0], 'utf8');
  };

  it('names benefit-payment.ts as its reader, which declares the key and reads it, and the default consumes', () => {
    expect(s.impact).toMatch(/benefit-payment\.ts reads it when a run pays one of them/);
    expect(reader()).toMatch(/BENEFIT_PAYMENT_POLICY = 'benefit_payment_against_provision'/);
    expect(reader()).toMatch(/getPolicy\(ctx, BENEFIT_PAYMENT_POLICY, client\)/);
    expect(s.defaultValue).toBe('consume_provision');
    expect(s.options.map((o) => o.value)).toEqual(['consume_provision', 'expense_on_payment']);
  });

  it('the earning types and the roles the text names are the ones the reader pairs, and the roles are seeded', () => {
    expect(s.impact).toMatch(/of type aguinaldo, pto or vacaciones \(vacation days\) and prima_vacacional/);
    expect(s.impact).toMatch(/provision_aguinaldo, provision_vacaciones and provision_prima_vacacional: 2202, 2203 and 2204/);
    for (const [role, earningTypes, code] of [
      ['provision_aguinaldo', ['aguinaldo'], '2202'],
      ['provision_vacaciones', ['pto', 'vacaciones'], '2203'],
      ['provision_prima_vacacional', ['prima_vacacional'], '2204'],
    ] as const) {
      expect(ACCRUED_BENEFITS.find((b) => b.role === role)?.earningTypes, role).toEqual(earningTypes);
      expect(ROLE_MAP[role], role).toBe(code);
    }
  });

  it('says expense_on_payment is refused while a provision carries a balance, and the reader refuses by key', () => {
    expect(s.impact).toMatch(/the entry is refused while the provision of a benefit the run pays carries a balance/);
    expect(reader()).toMatch(/key: 'payroll\.benefit_payment\.expensed_while_accrued'/);
    for (const language of ['en', 'es'] as const) {
      expect(t('payroll.benefit_payment.expensed_while_accrued', { key: 'K', account: '2202', balance: '1.00' }, language))
        .toMatch(/K.*2202.*1\.00.*consume_provision/);
    }
  });

  it('cites NIF D-3, which the corpus carries, in English and in Spanish, and no other norm', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR|LFT|LSS|CFF|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.benefit_payment_against_provision.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['NIF D-3']);
    expect(norms(t('policy.benefit_payment_against_provision.rationale', {}, 'es'))).toEqual(['NIF D-3']);
    expect(fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8'))
      .toMatch(/## D-3 — Beneficios a los empleados[\s\S]*se devengan DURANTE el año/);
  });
});

// MNE-001-947 (#1079). The date of the mirror `bill void` posts. The text
// names its reader and cites only what this system carries.
describe('bill_void_mirror_date — the text names its reader and cites only what the corpus carries', () => {
  const s = spec('bill_void_mirror_date');
  const read = (...file: string[]): string => fs.readFileSync(path.join(ROOT, ...file), 'utf8');

  it('names bill-service.ts as its reader, which declares the key and reads it, and the default is void_date', () => {
    expect(s.impact).toMatch(/bill-service\.ts reads it once for each void/);
    const reader = read('src/services/ap/bill-service.ts');
    expect(reader).toMatch(/BILL_VOID_MIRROR_DATE_KEY = 'bill_void_mirror_date'/);
    expect(reader.match(/getPolicy\(ctx, BILL_VOID_MIRROR_DATE_KEY, client\)/g)).toHaveLength(1);
    expect(reader).toMatch(/getPolicy\(ctx, 'cfdi_periodo_cerrado', client\)\)\.value === 'periodo_actual'/);
    expect(s.defaultValue).toBe('void_date');
    expect(s.options.map((o) => o.value)).toEqual(['void_date', 'bill_date']);
  });

  it('cites NIF B-1 and CFF art. 29-A where this system carries them, the same norms in both languages', () => {
    expect(read('src/database/migrations/041_el_mayor_inviolable.sql')).toMatch(/se corrige por reversa \(NIF B-1\)/);
    expect(read('src/ai/docs/accounting.md')).toMatch(/NIF B-1/);
    expect(read('src/ai/docs/payables.md')).toMatch(
      /CFF art\. 29-A; source: Cámara de Diputados.*«Los comprobantes fiscales digitales por Internet se podrán cancelar a más tardar en el mes/
    );
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LIVA art\. \d+|CFF art\. \d+(?:-[A-Z])?|LISR|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.bill_void_mirror_date.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.bill_void_mirror_date.impact', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['CFF art. 29-A', 'CFF art. 32', 'NIF B-1']);
    expect(norms(t('policy.bill_void_mirror_date.rationale', {}, 'es'))).toEqual(['CFF art. 29-A', 'CFF art. 32', 'NIF B-1']);
  });
});

// MNE-001-953 (#1079). A bill that carries the folio of a live bill of the
// same vendor. The text names its reader, the doors that call it, and cites
// only what the corpus carries.
describe('duplicate_vendor_bill — the text names its reader and its doors, and cites only what the corpus carries', () => {
  const s = spec('duplicate_vendor_bill');
  const read = (...file: string[]): string => fs.readFileSync(path.join(ROOT, ...file), 'utf8');

  it('names vendor-invoice-guard.ts as its reader, which reads it once, refuses unless the answer is warn, and the default is refuse', () => {
    expect(s.impact).toMatch(/vendor-invoice-guard\.ts reads it once for each bill that meets another/);
    const reader = read('src/services/ap/vendor-invoice-guard.ts');
    expect(reader).toMatch(/DUPLICATE_VENDOR_BILL_KEY = 'duplicate_vendor_bill'/);
    expect(reader.match(/getPolicy\([^)]*DUPLICATE_VENDOR_BILL_KEY, client\)/g)).toHaveLength(1);
    expect(reader).toMatch(/if \(answer\.value === 'warn'\) return found;\n {2}throw new ConflictError/);
    expect(s.defaultValue).toBe('refuse');
    expect(s.options.map((o) => o.value)).toEqual(['refuse', 'warn']);
    expect(s.jurisdictions).toBeUndefined();
  });

  it('the doors it names call the guard: bill create and approve, and the inbox against bills with no UUID', () => {
    expect(s.impact).toMatch(/`bill create`, `bill approve` and their REST routes, and the inbox/);
    const bills = read('src/services/ap/bill-service.ts');
    expect(bills.match(/await guardVendorInvoice\(client, \{/g)).toHaveLength(2);
    expect(read('src/services/xml-ingestion/pre-registration-service.ts')).toMatch(/await guardVendorInvoice\(db, \{[\s\S]{0,160}withoutUuidOnly: true/);
  });

  it('cites NIF A-1 cap. 50 where the framework manual carries it, the same norm in both languages, and no RCFF', () => {
    expect(read('src/ai/docs/nif-marco.md')).toMatch(/## Elementos básicos \(cap\. 50[\s\S]*\*\*Pasivo\*\*: obligación presente[\s\S]*proveniente de eventos pasados/);
    expect(s.defaultRationale).toBe(t('policy.duplicate_vendor_bill.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.duplicate_vendor_bill.impact', {}, 'en'));
    for (const text of [s.defaultRationale, t('policy.duplicate_vendor_bill.rationale', {}, 'es')]) {
      expect(text).toMatch(/NIF A-1, cap\. 50/);
      expect(text).not.toMatch(/RCFF|LISR|LIVA|CFF/);
    }
  });
});

// MNE-001-909 (#1075). The month the IVA withheld to a vendor is credited.
// The text names its reader and cites LIVA art. 5o. fr. IV for what the
// payables manual carries of it, from the official text and with its source.
describe('withheld_vat_credit_month — the text names its reader and cites the law the corpus carries', () => {
  const s = spec('withheld_vat_credit_month');

  it('names withheld-vat-parking.ts as its reader, which the IVA workpaper calls once, and the law\'s month is the one answer it offers', () => {
    expect(s.impact).toMatch(/its reader is in withheld-vat-parking\.ts, and the paper asks it once for each month it builds/);
    expect(s.impact).toMatch(/The ledger does the same on each payment/);
    const [reader] = sourcesNamed('withheld-vat-parking.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(reader).toMatch(/WITHHELD_VAT_CREDIT_MONTH_KEY = 'withheld_vat_credit_month'/);
    expect(reader).toMatch(/getPolicy\(ctx, WITHHELD_VAT_CREDIT_MONTH_KEY, client\)/);
    const [paper] = sourcesNamed('iva-workpaper.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(paper.match(/await readWithheldVatCreditMonth\(ctx, client\)/g)).toHaveLength(1);
    // Part 2: the DIOT asks it once a month too, and the paper reads the remittance from the record of filed returns.
    expect(s.impact).toMatch(/The DIOT follows it: the month of the payment declares the withheld IVA apart and not as creditable/);
    expect(sourcesNamed('diot-service.ts').map((p) => fs.readFileSync(p, 'utf8')).join('').match(/await readWithheldVatCreditMonth\(ctx, client\)/g)).toHaveLength(1);
    expect(s.impact).toMatch(/up to what the withholdings return recorded for the month says was remitted \(`filing record --form withholdings`\)/);
    expect(sourcesNamed('withheld-vat-credit.ts').map((p) => fs.readFileSync(p, 'utf8')).join('')).toMatch(/withholdingsRemittedIn\(/);
    expect([s.defaultValue, s.options.map((o) => o.value)]).toEqual(['after_remittance', ['after_remittance']]);
    // MNE-001-1307: what the law does not allow is retired, and a new answer of it is refused with the article.
    expect(s.retiredOptions).toEqual([
      { retired: 'payment_month', readAs: 'after_remittance', refusal: 'error.VALIDATION_ERROR.policy.withheld_vat_payment_month' },
    ]);
  });

  it('cites LIVA art. 5o. fr. IV, whose text the payables manual quotes with its source and the day it was read', () => {
    expect(s.defaultRationale).toBe(t('policy.withheld_vat_credit_month.rationale', {}, 'en'));
    expect(s.defaultRationale).toMatch(/LIVA art\. 5o\. fr\. IV, as the payables manual of this system carries it from the official text/);
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payables.md'), 'utf8');
    expect(manual).toContain(
      '«Que tratándose del impuesto al valor agregado trasladado que se hubiese retenido conforme a los artículos 1o.-A y 18-J, fracción II, ' +
      'inciso a) de esta Ley, dicha retención se entere en los términos y plazos establecidos en la misma. El impuesto retenido y enterado, ' +
      'podrá ser acreditado en la declaración de pago mensual siguiente a la declaración en la que se haya efectuado el entero de la retención;»'
    );
    expect(manual).toContain('https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf, «Última reforma publicada DOF 12-11-2021», read on 2026-11-27');
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(LIVA art\. \d+o?\.(?:-A)?(?: fr\. [IVX]+)?|ADR-\d+)/g)].map((m) => m[1]))].sort();
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'LIVA art. 5o. fr. IV']);
    expect(norms(t('policy.withheld_vat_credit_month.rationale', {}, 'es'))).toEqual(['ADR-0006', 'LIVA art. 5o. fr. IV']);
  });
});

// MNE-001-862 (#1066). The cent between a foreign document's converted lines
// and its converted total. The text names its reader and says it is read only
// when there is a cent; the norm it cites is the one the corpus carries.
describe('fx_conversion_cent_difference — the text names its reader and cites what the corpus carries', () => {
  const s = spec('fx_conversion_cent_difference');

  it('names ar-ap-posting.ts as its reader, which reads the key and knows its two values; the default is the line', () => {
    expect(s.impact).toMatch(/ar-ap-posting\.ts reads it only when there is a cent/);
    const files = sourcesNamed('ar-ap-posting.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/CENT_DIFFERENCE_POLICY = 'fx_conversion_cent_difference'/);
    expect(reader).toMatch(/CENT_DIFFERENCE_VALUES = \['exchange_difference_line', 'largest_line'\]/);
    expect(reader.match(/CENT_DIFFERENCE_POLICY, client\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('exchange_difference_line');
    expect(s.options.map((o) => o.value)).toEqual(['exchange_difference_line', 'largest_line']);
  });

  it('names subcent-census.ts as its second reader (MNE-001-863), which reads it once and knows the same two values', () => {
    expect(s.impact).toMatch(/subcent-census\.ts, ledger subcent correct\) reads it too, once/);
    expect(t('policy.fx_conversion_cent_difference.impact', {}, 'es')).toMatch(/subcent-census\.ts, ledger subcent correct\) también la lee, una vez/);
    const files = sourcesNamed('subcent-census.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/CENT_DIFFERENCE_POLICY = 'fx_conversion_cent_difference'/);
    expect(reader).toMatch(/CENT_DIFFERENCE_VALUES = \['exchange_difference_line', 'largest_line'\]/);
    expect(reader.match(/CENT_DIFFERENCE_POLICY, client\)/g)).toHaveLength(1);
  });

  it('cites NIF B-15 as the accounting manual carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8');
    expect(manual).toMatch(/## B-15 — Moneda extranjera\n\n- Reconocimiento inicial: tipo de cambio de la FECHA de la transacción/);
    expect(manual).toMatch(/partidas monetarias \(bancos, clientes, proveedores en USD\) se\n {2}revalúan al tipo de cierre/);
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.fx_conversion_cent_difference.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'NIF B-15']);
    expect(norms(t('policy.fx_conversion_cent_difference.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIF B-15']);
  });
});

// MNE-001-955 (#1066), part 1. A foreign-currency payment through a bank
// account kept in another currency. The text names its reader and says when it
// reads; the default refuses, as before the key; the norm is the corpus's.
describe('fx_payment_through_other_currency_account — the text names its reader, the default refuses, and it cites what the corpus carries', () => {
  const s = spec('fx_payment_through_other_currency_account');

  it('ar-ap-posting.ts reads it once per payment or receipt, only on a mismatch, and knows its two values; the default is refuse', () => {
    expect(s.impact).toMatch(/ar-ap-posting\.ts reads it only when the bank account is kept in a currency other than the payment's/);
    // MNE-001-1150: the receipt side reads it too, and the text stops saying a receipt is always refused.
    expect(s.impact).toMatch(/Governs `payment create` for a vendor bill and `receipt record` for a customer invoice/);
    expect(s.impact).not.toMatch(/receipt[^.]*is still refused/);
    expect(s.impact).toMatch(/`payment trace record --bank` is still refused/);
    const files = sourcesNamed('ar-ap-posting.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/OTHER_CURRENCY_BANK_POLICY = 'fx_payment_through_other_currency_account'/);
    expect(reader).toMatch(/OTHER_CURRENCY_BANK_VALUES = \['refuse', 'bank_amount'\]/);
    expect(reader.match(/OTHER_CURRENCY_BANK_POLICY, client\)/g)).toHaveLength(1);
    // Once per side: the vendor payment and the customer receipt.
    expect(reader.match(/await declaredBankAmount\(/g)).toHaveLength(2);
    expect(s.defaultValue).toBe('refuse');
    expect(s.options.map((o) => o.value)).toEqual(['refuse', 'bank_amount']);
    expect(s.ifSkipped).toMatch(/I refuse/);
  });

  it('cites NIF B-15 as the accounting manual carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8');
    expect(manual).toMatch(/- Al cobrar\/pagar: la diferencia entre el histórico y el tipo del día es\n {2}fluctuación realizada\./);
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+|CFF|LISR|LIVA)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.fx_payment_through_other_currency_account.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'NIF B-15']);
    expect(norms(t('policy.fx_payment_through_other_currency_account.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIF B-15']);
  });
});

// MNE-001-1164 (#1295). The VAT of a PPD paid or collected through a peso
// account at the bank's amount. The text names its reader and when it reads;
// the default is the bank's rate the owner chose (MNE-001-1152); the norm is
// the paragraph the corpus now quotes, and the hand figures are the decision's.
describe('fx_bank_amount_vat_rate — the text names its reader, the default is the bank\'s rate, and it cites the paragraph the corpus quotes', () => {
  const s = spec('fx_bank_amount_vat_rate');

  it('ar-ap-posting.ts reads it only when a bank amount was taken, on both sides, and knows its two values', () => {
    expect(s.impact).toMatch(/ar-ap-posting\.ts reads it only then/);
    expect(s.impact).toMatch(/`payment create` for a PPD vendor bill and of `receipt record` for a PPD customer invoice/);
    const reader = fs.readFileSync(sourcesNamed('ar-ap-posting.ts')[0], 'utf8');
    expect(reader).toMatch(/BANK_AMOUNT_VAT_RATE_POLICY = 'fx_bank_amount_vat_rate'/);
    expect(reader).toMatch(/BANK_AMOUNT_VAT_RATE_VALUES = \['bank_rate', 'published_rate'\]/);
    expect(reader.match(/BANK_AMOUNT_VAT_RATE_POLICY, client\)/g)).toHaveLength(1);
    // Once per side, and only after the bank amount is known.
    expect(reader.match(/await vatFxOf\(client, payment, fx, bankAmount\)/g)).toHaveLength(2);
    expect(reader).toMatch(/if \(bankAmount === null\) return published;/);
    expect(s.defaultValue).toBe('bank_rate');
    expect(s.options.map((o) => o.value)).toEqual(['bank_rate', 'published_rate']);
    expect(s.jurisdictions?.US?.applies).toBe(false);
  });

  it('the figures in the text are the decision\'s, and they are what 16.00 at each rate gives', () => {
    const bankRate = new Decimal('2140.00').dividedBy('116.00').toDecimalPlaces(10, Decimal.ROUND_HALF_UP);
    expect(bankRate.toFixed(10)).toBe('18.4482758621');
    expect(new Decimal('16.00').times(bankRate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)).toBe('295.17');
    expect(new Decimal('16.00').times('18.30').toFixed(2)).toBe('292.80');
    expect(s.impact).toContain('credits 295.17 (rate 18.4482758621)');
    expect(s.impact).toContain('as before this key: 292.80');
  });

  it('cites CFF art. 20 as the corpus quotes it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/mexico-cfdi.md'), 'utf8');
    expect(manual).toContain('se considerará el tipo de cambio a que se haya adquirido la moneda extranjera de que se trate');
    expect(manual).toContain('se considerará el tipo de cambio que corresponda conforme a lo señalado en el párrafo anterior');
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+|CFF|LISR|LIVA)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.fx_bank_amount_vat_rate.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'CFF']);
    expect(norms(t('policy.fx_bank_amount_vat_rate.rationale', {}, 'es'))).toEqual(['ADR-0006', 'CFF']);
  });
});

// MNE-001-956 (#101). A role repointed away from an account that keeps a
// balance or open documents. The text names its reader and when it reads; the
// default refuses; no standard decides it, so the rationale cites ADR-0006 only.
describe('role_repoint_with_history — the text names its reader, the default refuses, and it cites no norm it does not rest on', () => {
  const s = spec('role_repoint_with_history');

  it('account-roles-service.ts reads it once, only over history, and knows its two values; the default is refuse', () => {
    expect(s.impact).toMatch(/account-roles-service\.ts reads it only when the account the role leaves has a posted balance other than zero or open documents/);
    const files = sourcesNamed('account-roles-service.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/REPOINT_POLICY = 'role_repoint_with_history'/);
    expect(reader).toMatch(/REPOINT_VALUES = \['refuse', 'warn'\]/);
    expect(reader.match(/REPOINT_POLICY, client\)/g)).toHaveLength(1);
    expect(reader.match(/await guardRepoint\(/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('refuse');
    expect(s.options.map((o) => o.value)).toEqual(['refuse', 'warn']);
    expect(s.ifSkipped).toMatch(/I refuse/);
  });

  it('says no standard decides it and cites ADR-0006 alone, the same in English and in Spanish', () => {
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+|CFF|LISR|LIVA)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.role_repoint_with_history.rationale', {}, 'en'));
    expect(s.defaultRationale).toMatch(/^No standard decides this/);
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006']);
    expect(norms(t('policy.role_repoint_with_history.rationale', {}, 'es'))).toEqual(['ADR-0006']);
  });
});

// MNE-001-866 (#1066). What the close does with a foreign balance on a
// balance-sheet account nobody marked as monetary or not. The text names its
// reader and says when it reads; the default warns and moves no figure.
describe('fx_revaluation_unmarked_account — the text names its reader, the default warns, and it cites what the corpus carries', () => {
  const s = spec('fx_revaluation_unmarked_account');

  it('fx-revaluation.ts reads it only when an unmarked balance exists, and knows its two values; the default is warn', () => {
    expect(s.impact).toMatch(/fx-revaluation\.ts reads it only when such a balance exists/);
    expect(s.impact).toMatch(/account set <code> monetary=true/);
    const files = sourcesNamed('fx-revaluation.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/UNMARKED_POLICY = 'fx_revaluation_unmarked_account'/);
    expect(reader).toMatch(/UNMARKED_VALUES: ReadonlySet<string> = new Set\(\['warn', 'block'\]\)/);
    expect(reader.match(/getPolicy\(ctx, UNMARKED_POLICY, client\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('warn');
    expect(s.options.map((o) => o.value)).toEqual(['warn', 'block']);
    expect(s.ifSkipped).toMatch(/I list them and revalue the rest/);
  });

  it('cites NIF B-15 as the accounting manual carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8');
    expect(manual).toMatch(/- Partidas NO monetarias \(inventario, PPyE comprados en USD\) se quedan al/);
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+|CFF|LISR|LIVA)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.fx_revaluation_unmarked_account.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'NIF B-15']);
    expect(norms(t('policy.fx_revaluation_unmarked_account.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIF B-15']);
  });
});

// MNE-001-878 (#111), part 4. In which period the correction of benefits paid
// to wages while provisioned is dated. The text names its reader and its
// door, and cites NIF B-1 only as the corpus carries it.
describe('benefit_payment_correction_period — the text names its reader and cites only what the corpus carries', () => {
  const s = spec('benefit_payment_correction_period');
  const reader = (): string => {
    const files = sourcesNamed('benefit-payment-correction.ts');
    expect(files).toHaveLength(1);
    return fs.readFileSync(files[0], 'utf8');
  };

  it('names benefit-payment-correction.ts as its reader, which declares the key and reads it; the default is today', () => {
    expect(s.impact).toMatch(/benefit-payment-correction\.ts reads it for each request/);
    expect(reader()).toMatch(/BENEFIT_CORRECTION_PERIOD_POLICY = 'benefit_payment_correction_period'/);
    expect(reader()).toMatch(/getPolicy\(ctx, BENEFIT_CORRECTION_PERIOD_POLICY, client\)/);
    expect(s.defaultValue).toBe('current_period');
    expect(s.options.map((o) => o.value)).toEqual(['current_period', 'last_payment_month']);
  });

  it('names the door that exists, and says a closed period is refused, which the reader does by key', () => {
    expect(s.impact).toMatch(/`npm run correct:benefit-payments` writes for `mnemosine review`/);
    const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(scripts.scripts['correct:benefit-payments']).toBe('tsx scripts/correct-benefit-payments.ts');
    expect(s.impact).toMatch(/the request is refused and nothing is written; no period is reopened/);
    expect(reader()).toMatch(/key: 'payroll\.benefit_correction\.period_not_open'/);
  });

  it('cites NIF B-1 as the register of entries carries it, in English and in Spanish, and no other norm', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR|LFT|LSS|CFF|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.benefit_payment_correction_period.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['NIF B-1']);
    expect(norms(t('policy.benefit_payment_correction_period.rationale', {}, 'es'))).toEqual(['NIF B-1']);
    expect(fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8')).toMatch(
      /## B-1 — Cambios contables y correcciones de errores\n\n- \*\*Error del ejercicio EN CURSO\*\*[^\n]*\n\s+corrige en el propio ejercicio/
    );
  });
});

// MNE-001-907 (#1075). Whether the census of bills reclassified as
// non-deductible whose VAT a payment left in 1130 also proposes their drafts.
// The text names its reader and its door, and cites only the two norms the
// payables manual carries with their source.
describe('non_deductible_vat_correction — the text names its reader and cites only what the corpus carries', () => {
  const s = spec('non_deductible_vat_correction');
  const reader = (): string => {
    const files = sourcesNamed('non-deductible-vat-correction.ts');
    expect(files).toHaveLength(1);
    return fs.readFileSync(files[0], 'utf8');
  };

  it('names its reader, which declares the key, reads it and refuses by key under the default list_only', () => {
    expect(s.impact).toMatch(/non-deductible-vat-correction\.ts reads it for each request/);
    expect(reader()).toMatch(/NON_DEDUCTIBLE_VAT_CORRECTION_POLICY = 'non_deductible_vat_correction'/);
    expect(reader()).toMatch(/getPolicy\(scope, NON_DEDUCTIBLE_VAT_CORRECTION_POLICY, c\)/);
    expect(reader()).toMatch(/key: 'ap\.non_deductible_vat_correction\.list_only'/);
    expect(s.defaultValue).toBe('list_only');
    expect(s.options.map((o) => o.value)).toEqual(['list_only', 'draft_correction']);
  });

  it('names the door that exists, and says nothing is posted or reopened', () => {
    expect(s.impact).toMatch(/`npm run correct:non-deductible-vat`/);
    const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(scripts.scripts['correct:non-deductible-vat']).toBe('tsx scripts/correct-non-deductible-vat.ts');
    expect(s.impact).toMatch(/nothing is posted and no period is reopened/);
  });

  it('cites LIVA art. 5o. fr. I and LISR art. 27 fr. III, in English and in Spanish, as the payables manual carries them', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LISR art\. \d+ fr\. [IVX]+|LIVA art\. \d+o\. fr\. [IVX]+|CFF|RMF|NIF [A-E]-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.non_deductible_vat_correction.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['LISR art. 27 fr. III', 'LIVA art. 5o. fr. I']);
    expect(norms(t('policy.non_deductible_vat_correction.rationale', {}, 'es'))).toEqual(['LISR art. 27 fr. III', 'LIVA art. 5o. fr. I']);
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payables.md'), 'utf8');
    expect(manual).toMatch(/LIVA art\. 5o\., fr\. I \(https:\/\/www\.diputados\.gob\.mx\/LeyesBiblio\/pdf\/LIVA\.pdf/);
    expect(manual).toMatch(/LISR art\. 27 fr\. III/);
  });
});

// MNE-001-948 (#1079). Under `crear_pago` a REP creates a payment only when its
// form moved money. No new key: the text of the existing one says so, and the
// forms it names are the reader's allow-list.
describe('rep_pago_no_registrado — the text names the forms that create a payment, and they are the reader\'s', () => {
  const s = spec('rep_pago_no_registrado');
  const reader = fs.readFileSync(path.join(ROOT, 'src/services/xml-ingestion/rep-linkage.ts'), 'utf8');

  it('the forms of FORMA_PAGO are 01, 02, 03, 04 and 28, the ones the text names in both languages; 17 is in neither', () => {
    const table = /const FORMA_PAGO[^=]*= \{([\s\S]*?)\n\};/.exec(reader);
    expect([...(table?.[1] ?? '').matchAll(/'(\d\d)':/g)].map((m) => m[1])).toEqual(['01', '02', '03', '04', '28']);
    const forms = (text: string): string[] => [...text.matchAll(/\b\d\d\b/g)].map((m) => m[0]).sort();
    expect(s.whatIDo).toBe(t('policy.rep_payment_not_recorded.what', {}, 'en'));
    expect(forms(s.whatIDo ?? '')).toEqual(['01', '02', '03', '04', '28']);
    expect(forms(t('policy.rep_payment_not_recorded.what', {}, 'es'))).toEqual(['01', '02', '03', '04', '28']);
  });

  it('rep-linkage.ts reads the key once, and the form and the own account decide before the payment door is called', () => {
    expect(reader.match(/getPolicy\(ctx, 'rep_pago_no_registrado'\)/g)).toHaveLength(1);
    const [policy, own, door] = ["'rep_pago_no_registrado'", 'await ownAccountOf(', 'await recordVendorPayment('].map((x) => reader.indexOf(x));
    expect(policy).toBeGreaterThan(0);
    expect(own).toBeGreaterThan(policy);
    expect(door).toBeGreaterThan(own);
    expect(s.defaultValue).toBe('crear_pago');
  });
});

// MNE-001-894 (#1073), part 2. The rate a received CFDI in another currency is
// recorded at. The text names its reader, which reads the key once for both
// doors; the default posts nothing, and the norm is the one the corpus carries.
describe('received_cfdi_exchange_rate — the text names its reader, the default holds, and it cites what the corpus carries', () => {
  const s = spec('received_cfdi_exchange_rate');

  it('pre-registration-service.ts reads the key once and knows its two converting answers; the default is hold', () => {
    expect(s.impact).toMatch(/pre-registration-service\.ts reads it once for each such CFDI/);
    const files = sourcesNamed('pre-registration-service.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/RECEIVED_CFDI_RATE_KEY = 'received_cfdi_exchange_rate'/);
    expect(reader.match(/getPolicy\(ctx, RECEIVED_CFDI_RATE_KEY, client\)/g)).toHaveLength(1);
    expect(reader.match(/await receivedFxOf\(client, preReg\)/g)).toHaveLength(2);
    for (const value of ['document_rate', 'published_rate']) expect(reader).toContain(`answer === '${value}'`);
    expect(reader).not.toMatch(/answer === 'hold'/);
    expect(s.defaultValue).toBe('hold');
    expect(s.options.map((o) => o.value)).toEqual(['hold', 'document_rate', 'published_rate']);
    expect(s.ifSkipped).toMatch(/none is posted/);
  });

  it('cites NIF B-15 as the accounting manual carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8');
    expect(manual).toMatch(/## B-15 — Moneda extranjera\n\n- Reconocimiento inicial: tipo de cambio de la FECHA de la transacción/);
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.received_cfdi_exchange_rate.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'NIF B-15']);
    expect(norms(t('policy.received_cfdi_exchange_rate.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIF B-15']);
  });
});

// MNE-001-1004 (#1073). Where the IVA of a purchase answered both as an asset
// or inventory and as non-deductible goes. The text names its reader, which
// reads the key only for a CFDI with two answers; the default posts nothing.
describe('capitalized_purchase_not_deductible — the text names its reader, the default holds, and it cites what the corpus carries', () => {
  const s = spec('capitalized_purchase_not_deductible');

  it('pre-registration-service.ts reads it for a CFDI with two answers or more, and answeredRole knows its one posting answer', () => {
    expect(s.impact).toMatch(/pre-registration-service\.ts reads it once for each CFDI with two answers or more/);
    const [door] = sourcesNamed('pre-registration-service.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(door.match(/getPolicy\(ctx, 'capitalized_purchase_not_deductible'\)/g)).toHaveLength(1);
    expect(door).toMatch(/Object\.keys\(answeredHere\)\.length > 1 \? \(await getPolicy/);
    const [reader] = sourcesNamed('decision-answers.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(reader).toMatch(/CAPITALIZED_NOT_DEDUCTIBLE_KEY = 'capitalized_purchase_not_deductible'/);
    expect(reader).toContain("capitalizedNotDeductible === 'vat_to_non_deductible_expense'");
    expect(reader).not.toMatch(/=== 'hold'/);
    expect(s.defaultValue).toBe('hold');
    expect(s.options.map((o) => o.value)).toEqual(['hold', 'vat_to_non_deductible_expense']);
    expect(s.ifSkipped).toMatch(/none is posted/);
  });

  it('cites LIVA art. 5o. fr. I, and IAS 16 and IAS 2 for what the corpus carries of them, the same in English and in Spanish', () => {
    const ifrs = fs.readFileSync(path.join(ROOT, 'src/ai/docs/niif-activos.md'), 'utf8');
    expect(ifrs).toMatch(/## NIC 2 \/ IAS 2[\s\S]*más aranceles e impuestos no recuperables/);
    expect(ifrs).toMatch(/## NIC 16 \/ IAS 16[\s\S]*más aranceles e impuestos no recuperables/);
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(IAS \d+|ADR-\d+|LIVA art\. 5o\. fr\. I)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.capitalized_purchase_not_deductible.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.capitalized_purchase_not_deductible.impact', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'IAS 16', 'IAS 2', 'LIVA art. 5o. fr. I']);
    expect(norms(t('policy.capitalized_purchase_not_deductible.rationale', {}, 'es'))).toEqual(['ADR-0006', 'IAS 16', 'IAS 2', 'LIVA art. 5o. fr. I']);
  });
});

// MNE-001-879 (#1069). Which months an asset is depreciated through before
// `asset dispose` takes it off the books. The text names its reader and cites
// NIF C-6 and IAS 16 only for what the corpus carries of them.
describe('asset_disposal_month_depreciation — the text names its reader and cites what the corpus carries', () => {
  const s = spec('asset_disposal_month_depreciation');

  it('names asset-dispose.ts as its reader, which reads it once for each disposal; the default is the previous month', () => {
    expect(s.impact).toMatch(/asset-dispose\.ts reads it once for each disposal/);
    const [reader] = sourcesNamed('asset-dispose.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(reader).toMatch(/ASSET_DISPOSAL_MONTH_DEPRECIATION_KEY = 'asset_disposal_month_depreciation'/);
    expect(reader.match(/ASSET_DISPOSAL_MONTH_DEPRECIATION_KEY, client\)/g)).toHaveLength(1);
    expect(reader).toMatch(/key !== 'through_disposal_month'/);
    expect(s.defaultValue).toBe('through_previous_month');
    expect(s.options.map((o) => o.value)).toEqual(['through_previous_month', 'through_disposal_month']);
  });

  it('cites NIF C-6 and IAS 16 where the corpus carries them, the same in English and in Spanish', () => {
    const registry = fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8');
    expect(registry).toMatch(/## C-6 — Propiedades, planta y equipo[\s\S]*sistemática sobre vida útil, desde que está disponible para\nuso/);
    const ifrs = fs.readFileSync(path.join(ROOT, 'src/ai/docs/niif-activos.md'), 'utf8');
    expect(ifrs).toContain('Resultado = contraprestación neta menos valor neto en libros, en resultados');
    const norms = (text: string): string[] => [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|IAS \d+|ADR-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.asset_disposal_month_depreciation.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.asset_disposal_month_depreciation.impact', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'IAS 16', 'NIF C-6']);
    expect(norms(t('policy.asset_disposal_month_depreciation.rationale', {}, 'es'))).toEqual(['ADR-0006', 'IAS 16', 'NIF C-6']);
  });
});

describe('us_federal_deposit_schedule — the text names its reader and cites what the corpus carries (MNE-001-979)', () => {
  const s = spec('us_federal_deposit_schedule');

  it('names us-employer-liability.ts as its reader, once for each approved run; the default is semiweekly', () => {
    expect(s.impact).toMatch(/us-employer-liability\.ts reads it once for each approved run with US paychecks/);
    const [reader] = sourcesNamed('us-employer-liability.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(reader.match(/getPolicy\(\{ tenantId, entityId \}, US_DEPOSIT_SCHEDULE_KEY, client\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('semiweekly');
    expect(s.options.map((o) => o.value)).toEqual(['semiweekly', 'monthly']);
    expect(s.jurisdictions).toEqual({ MX: { applies: false } });
  });

  it('cites Publication 15 §11 where payroll.md carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toContain('if you reported more than $50,000, you’re a semiweekly schedule depositor.');
    expect(manual).toContain('by the 15th day of the following month.');
    expect(s.defaultRationale).toBe(t('policy.us_federal_deposit_schedule.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.us_federal_deposit_schedule.impact', {}, 'en'));
    for (const lang of ['en', 'es'] as const) {
      const text = t('policy.us_federal_deposit_schedule.rationale', {}, lang);
      expect(text).toMatch(/ADR-0006/);
      expect(text).toMatch(/(Publication|Publicación) 15/);
    }
  });
});

describe('us_supplemental_wage_method — the text names its reader and cites what the corpus carries (MNE-001-977)', () => {
  const s = spec('us_supplemental_wage_method');

  it('names supplemental-wages.ts as its reader, once for each run with supplemental wages; the default is flat_rate', () => {
    expect(s.impact).toMatch(/supplemental-wages\.ts reads it once for each run with such a paycheck/);
    const [reader] = sourcesNamed('supplemental-wages.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(reader.match(/getPolicy\(ctx, US_SUPPLEMENTAL_WAGE_METHOD_POLICY, client\)/g)).toHaveLength(1);
    expect(reader).toContain("export const US_SUPPLEMENTAL_WAGE_METHOD_POLICY = 'us_supplemental_wage_method';");
    expect(s.defaultValue).toBe('flat_rate');
    expect(s.options.map((o) => o.value)).toEqual(['flat_rate', 'aggregate']);
    expect(s.jurisdictions).toEqual({ MX: { applies: false } });
  });

  it('says the mandatory cases are law, not the answer', () => {
    expect(s.impact).toMatch(/Under either answer the aggregate method applies when no income tax was withheld/);
    expect(s.impact).toMatch(/over \$1,000,000 in the calendar year are withheld at the mandatory rate/);
  });

  it('cites Publication 15 §7 where payroll.md carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toContain('a. Withhold a flat 22% (no other percentage allowed).');
    expect(manual).toContain('the excess is subject to withholding at 37%');
    expect(s.defaultRationale).toBe(t('policy.us_supplemental_wage_method.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.us_supplemental_wage_method.impact', {}, 'en'));
    for (const lang of ['en', 'es'] as const) {
      const text = t('policy.us_supplemental_wage_method.rationale', {}, lang);
      expect(text).toMatch(/ADR-0006/);
      expect(text).toMatch(/(Publication|Publicación) 15/);
      expect(text).toMatch(/1,100\.00/);
      expect(text).toMatch(/1,090\.54/);
    }
  });
});

describe('us_futa_credit_reduction_accrual — the text names its reader and cites what the corpus carries (MNE-001-981)', () => {
  const s = spec('us_futa_credit_reduction_accrual');

  it('names futa-credit-reduction.ts as its reader, once for each pay run; the default is each run at the last known rate', () => {
    expect(s.impact).toMatch(/futa-credit-reduction\.ts reads it once for each pay run with a US paycheck in a work state/);
    const [reader] = sourcesNamed('futa-credit-reduction.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(reader.match(/getPolicy\(ctx, US_FUTA_CREDIT_REDUCTION_ACCRUAL_KEY\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('each_run_at_last_known_rate');
    expect(s.options.map((o) => o.value)).toEqual(['each_run_at_last_known_rate', 'at_year_end']);
    expect(s.jurisdictions).toEqual({ MX: { applies: false } });
  });

  it('cites IRC §3302(c)(2) and Schedule A where payroll.md carries them, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toContain('by 5 percent of the tax imposed by section 3301 with respect to the wages paid by such taxpayer');
    expect(manual).toContain('Credit reduction state for 2026. The credit reduction rate for California is 0.015 (1.5%).');
    expect(s.defaultRationale).toBe(t('policy.us_futa_credit_reduction_accrual.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.us_futa_credit_reduction_accrual.impact', {}, 'en'));
    for (const lang of ['en', 'es'] as const) {
      const text = t('policy.us_futa_credit_reduction_accrual.rationale', {}, lang);
      expect(text).toMatch(/ADR-0006/);
      expect(text).toMatch(/IRC §3302\(c\)\(2\)/);
      expect(text).toMatch(/Schedule A \(Form 940\)/);
    }
  });
});

describe('subcent_adjustment_side — the text names its reader, the default only warns, and it cites what the corpus carries (MNE-001-1165)', () => {
  const s = spec('subcent_adjustment_side');

  it('names subcent-census.ts as its reader, which reads it once and knows its two values; the default is the nearest cent', () => {
    expect(s.impact).toMatch(/subcent-census\.ts reads it only when the draft's own month would leave a parent account unsquared/);
    const reader = fs.readFileSync(sourcesNamed('subcent-census.ts')[0], 'utf8');
    expect(reader).toMatch(/SIDE_POLICY = 'subcent_adjustment_side'/);
    expect(reader).toMatch(/SIDE_VALUES = \['nearest_cent', 'one_side'\]/);
    expect(reader.match(/SIDE_POLICY, client\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('nearest_cent');
    expect(s.options.map((o) => o.value)).toEqual(['nearest_cent', 'one_side']);
    expect(s.jurisdictions).toEqual({ US: { applies: false } });
  });

  it('cites rule 2.8.1.5 fr. II where mexico-cfdi.md carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/mexico-cfdi.md'), 'utf8');
    expect(manual).toContain('rule 2.8.1.5');
    expect(manual).toContain('«que incluya saldos iniciales, movimientos del periodo y saldos finales de todas y cada una de las cuentas');
    expect(s.defaultRationale).toBe(t('policy.subcent_adjustment_side.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.subcent_adjustment_side.impact', {}, 'en'));
    for (const lang of ['en', 'es'] as const) {
      expect(t('policy.subcent_adjustment_side.rationale', {}, lang)).toMatch(/2\.8\.1\.5 fr\. II.*ADR-0006/);
    }
  });
});

describe('anexo24_debit_card_method — the text names its reader and cites what the corpus carries (MNE-001-959)', () => {
  const s = spec('anexo24_debit_card_method');

  it('names polizas-service.ts as its reader, once per file; the default is 99 and the options are the XSD codes it lists', () => {
    expect(s.impact).toMatch(/polizas-service\.ts reads it once per file/);
    const [reader] = sourcesNamed('polizas-service.ts').map((p) => fs.readFileSync(p, 'utf8'));
    expect(readsKey(sourcesNamed('polizas-service.ts')[0], 'anexo24_debit_card_method')).toBe(true);
    expect(reader.match(/getPolicy\(ctx, 'anexo24_debit_card_method'\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('99');
    expect(s.options.map((o) => o.value)).toEqual(['99', '03', '07']);
    expect(s.jurisdictions).toEqual({ US: { applies: false } });
  });

  it('cites section H of the Anexo 24 where mexico-cfdi.md carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/mexico-cfdi.md'), 'utf8');
    expect(manual).toContain('«H. Catálogo de métodos de pago»');
    expect(manual).toContain('03 Transferencia, 04 Tarjetas de crédito');
    expect(manual).toContain('07 Tarjetas digitales');
    expect(manual).toContain('99 Otros');
    const payables = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payables.md'), 'utf8');
    expect(payables).toContain('tarjeta de crédito, de débito, de servicios');
    expect(s.defaultRationale).toBe(t('policy.anexo24_debit_card_method.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.anexo24_debit_card_method.impact', {}, 'en'));
    for (const lang of ['en', 'es'] as const) {
      const text = t('policy.anexo24_debit_card_method.rationale', {}, lang);
      expect(text).toMatch(/ADR-0006/);
      expect(text).toMatch(/Anexo 24 (RMF|de la RMF) 2026/);
      expect(text).toMatch(/LISR art\. 27 fr\. III/);
      expect(text).toMatch(/04 .*(credit card|tarjeta de crédito)/);
    }
  });
});

// MNE-001-889 (#1419). Whether `ptu close` may draft the gross PTU when no
// figure capped by LFT art. 127 fr. VIII is given. The text names its reader
// and when it reads; the default is gross; it cites LFT art. 127 fr. VIII as
// nif-registro.md quotes it, and NIF D-3 only as the corpus summarises it.
describe('ptu_provision_cap — the text names its reader, the default is gross, and it cites what the corpus carries', () => {
  const s = spec('ptu_provision_cap');

  it('ptu.ts reads it once, only without the capped figure, and knows its two values; the default is gross', () => {
    expect(s.impact).toMatch(/^ptu\.ts reads it only when `ptu close` comes without --capped-amount/);
    const files = sourcesNamed('ptu.ts').filter((f) => f.includes(path.join('services', 'accruals')));
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/PTU_PROVISION_CAP_POLICY = 'ptu_provision_cap'/);
    expect(reader).toMatch(/PTU_PROVISION_CAPS = \['gross', 'capped_amount_required'\] as const/);
    expect(reader.match(/getPolicy\(ctx, PTU_PROVISION_CAP_POLICY, client\)/g)).toHaveLength(1);
    expect(reader).toMatch(/if \(!cap\) \{\n\s+if \(\(await readPtuProvisionCap\(/);
    expect(s.defaultValue).toBe('gross');
    expect(s.options.map((o) => o.value)).toEqual(['gross', 'capped_amount_required']);
    expect(s.ifSkipped).toMatch(/I draft the gross PTU/);
  });

  it('cites LFT art. 127 fr. VIII, NIF D-3 and ADR-0006, the same in English and in Spanish, as the corpus carries them', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-registro.md'), 'utf8');
    expect(manual).toContain('«El monto de la participación de utilidades tendrá como límite máximo tres meses del salario del trabajador o el promedio de la participación recibida en los últimos tres años; se aplicará el monto que resulte más favorable al trabajador, y»');
    expect(manual).toMatch(/https:\/\/www\.diputados\.gob\.mx\/LeyesBiblio\/pdf\/LFT\.pdf/);
    expect(manual).toMatch(/la causada del ejercicio se provisiona\s+contra resultados del mismo ejercicio/);
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+|LFT art\. \d+(?: fr\. [IVX]+)?|LISR|CFF)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.ptu_provision_cap.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.ptu_provision_cap.impact', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'LFT art. 127 fr. VIII', 'NIF D-3']);
    expect(norms(t('policy.ptu_provision_cap.rationale', {}, 'es'))).toEqual(['ADR-0006', 'LFT art. 127 fr. VIII', 'NIF D-3']);
  });
});

// MNE-001-957 (#1068). The two boxes of the close checklist for the steps
// `closing run` takes and `close` did not ask for. Each text names the box
// and its reader, says what each answer does to close and close --hard, and
// cites only what the corpus carries.
describe('fx_revaluation_missing_at_close and benefit_accrual_missing_at_close — the text says what the boxes do, and cites what the corpus carries', () => {
  const fx = spec('fx_revaluation_missing_at_close');
  const benefits = spec('benefit_accrual_missing_at_close');
  const closeSource = (): string => fs.readFileSync(path.join(ROOT, 'src/services/accounting/period-close.ts'), 'utf8');
  const corpus = (file: string): string => fs.readFileSync(path.join(ROOT, 'src/ai/docs', file), 'utf8');
  const norms = (text: string): string[] =>
    [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+|NIIF|IFRS|CFF|LISR|LIVA|LFT)\b/g)].map((m) => m[1]))].sort();
  const usd = [{ accountCode: '1111', currency: 'USD', foreignBalance: '10000.0000', bookBalance: '175000.0000', rate: '18.2000' }];
  const pending = {
    rows: [{}] as never, errors: [], total: '2972.6100',
    periodo: { nombre: 'October 2026' } as never,
  };

  it('the close reads both keys, block is the default and blocks, warn warns', () => {
    for (const s of [fx, benefits]) {
      expect(readsKey(path.join(ROOT, 'src/services/accounting/period-close.ts'), s.key)).toBe(true);
      expect(s.defaultValue).toBe('block');
      expect(s.options.map((o) => o.value)).toEqual(['block', 'warn']);
      expect(severityOfMissingCloseStep(s.key, s.defaultValue)).toBe('blocking');
      expect(severityOfMissingCloseStep(s.key, 'warn')).toBe('warning');
    }
    expect(closeSource()).toMatch(/severity: severityOfMissingCloseStep\('fx_revaluation_missing_at_close', policyValue\)/);
    expect(closeSource()).toMatch(/severityOfMissingCloseStep\('benefit_accrual_missing_at_close', policyValue\)/);
  });

  it('says what the box is and what each answer does, which is what the boxes do', () => {
    expect(fx.impact).toMatch(/Governs the box fx-revalued of the close checklist/);
    expect(fx.impact).toMatch(/a balance already at the closing rate does not count/);
    expect(fxRevaluedBox(usd, 'block', '2026-10-31')).toMatchObject({ codigo: 'fx-revalued', is_complete: false, severity: 'blocking' });
    expect(fxRevaluedBox(usd, 'warn', '2026-10-31').severity).toBe('warning');
    expect(fxRevaluedBox([], 'block', '2026-10-31').is_complete).toBe(true);
    expect(benefits.impact).toMatch(/Governs the box benefits-accrued of the close checklist/);
    expect(benefits.impact).toMatch(/a firm that answers expense_on_payment to benefit_payment_against_provision, sees the box green/);
    expect(benefitsAccruedBox(pending, 'block')).toMatchObject({ codigo: 'benefits-accrued', is_complete: false, severity: 'blocking' });
    expect(benefitsAccruedBox(pending, 'warn').severity).toBe('warning');
    expect(benefitsAccruedBox(null, 'block').is_complete).toBe(true);
    for (const s of [fx, benefits]) {
      expect(s.impact).toMatch(/With "block" the soft close and the hard close are refused naming/);
      expect(s.impact).toMatch(/With "warn" they go through and the checklist warns/);
    }
  });

  it('the benefits key is Mexican only, the revaluation one universal', () => {
    expect(benefits.jurisdictions?.US?.applies).toBe(false);
    expect(fx.jurisdictions).toBeUndefined();
  });

  it('cites NIF B-15 and NIF D-3 as the accounting manual carries them, the same in English and in Spanish', () => {
    const manual = corpus('nif-registro.md');
    expect(manual).toMatch(/## B-15 — Moneda extranjera[\s\S]*partidas monetarias \(bancos, clientes, proveedores en USD\) se\s+revalúan al tipo de cierre/);
    expect(manual).toMatch(/## D-3 — Beneficios a los empleados[\s\S]*se devengan DURANTE el año\s+\(provisión mensual\), no de golpe en diciembre \(NIF A-1, cap\. 20, devengación\)/);
    expect(fx.defaultRationale).toBe(t('policy.fx_revaluation_missing_at_close.rationale', {}, 'en'));
    expect(benefits.defaultRationale).toBe(t('policy.benefit_accrual_missing_at_close.rationale', {}, 'en'));
    expect(norms(fx.defaultRationale)).toEqual(['ADR-0006', 'NIF B-15']);
    expect(norms(t('policy.fx_revaluation_missing_at_close.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIF B-15']);
    expect(norms(benefits.defaultRationale)).toEqual(['ADR-0006', 'NIF A-1', 'NIF D-3']);
    expect(norms(t('policy.benefit_accrual_missing_at_close.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIF A-1', 'NIF D-3']);
  });
});

// MNE-001-868 (#1068). What a soft-closed period still takes. The text names
// its reader, says what each answer does to an entry by type and origin, and
// cites NIF A-1 as the validation manual carries it for the period rule.
describe('soft_close_posting — the text says what posting does with each answer, and cites what the corpus carries', () => {
  const s = spec('soft_close_posting');
  const norms = (text: string): string[] =>
    [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|ADR-\d+|NIIF|IFRS|CFF|LISR|LIVA|LFT)\b/g)].map((m) => m[1]))].sort();

  it('the reader reads it, and adjustments_and_engines is the default', () => {
    expect(readsKey(path.join(ROOT, 'src/services/accounting/soft-close-posting.ts'), 'soft_close_posting')).toBe(true);
    expect(s.defaultValue).toBe('adjustments_and_engines');
    expect(s.options.map((o) => o.value)).toEqual(['adjustments_and_engines', 'anything_with_warning', 'nothing']);
    expect(s.jurisdictions).toBeUndefined();
    const posting = fs.readFileSync(path.join(ROOT, 'src/services/accounting/posting.ts'), 'utf8');
    expect(posting).toMatch(/await judgeSoftClosedPosting\(\{ tenantId, entityId: entry\.entity_id \}, p, entry, client\);/);
  });

  it('says what each answer does, which is what the rule does', () => {
    expect(s.impact).toMatch(/With "adjustments_and_engines" an entry typed adjusting or closing posts/);
    expect(softCloseVerdict('adjustments_and_engines', { entry_type: JournalEntryType.ADJUSTING, source_type: null, is_reversal: false })).toBe('admit');
    expect(s.impact).toMatch(/an imported batch or an approved AI draft among them, is refused naming the period, this key and the remedy/);
    expect(softCloseVerdict('adjustments_and_engines', { entry_type: JournalEntryType.STANDARD, source_type: 'import_batch', is_reversal: false })).toBe('refuse');
    expect(s.impact).toMatch(/With "anything_with_warning" every entry posts and the validator warns, as before this key/);
    expect(softCloseVerdict('anything_with_warning', { entry_type: JournalEntryType.STANDARD, source_type: null, is_reversal: false })).toBe('admit_with_warning');
    expect(s.impact).toMatch(/With "nothing" no entry posts until the period is reopened/);
    expect(softCloseVerdict('nothing', { entry_type: JournalEntryType.ADJUSTING, source_type: 'fx_revaluation', is_reversal: false })).toBe('refuse');
    expect(s.impact).toMatch(/The year-end entries the hard close itself posts are never refused/);
    expect(softCloseVerdict('nothing', { entry_type: JournalEntryType.CLOSING, source_type: 'period_close', is_reversal: false })).toBe('admit');
  });

  it('cites NIF A-1 as the validation manual carries it, the same in English and in Spanish', () => {
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/nif-validaciones.md'), 'utf8');
    expect(manual).toMatch(/\| `periodStatus` \| No se postea a periodos hard_close\/locked[^|]*soft_close_posting[^|]*\| NIF A-1, cap\. 20, devengación \+ control interno de cierre/);
    expect(s.defaultRationale).toBe(t('policy.soft_close_posting.rationale', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'NIF A-1']);
    expect(norms(t('policy.soft_close_posting.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIF A-1']);
  });
});

// MNE-001-950 (#1068). The two close boxes whose weight was a fixed warning.
// Each text names its box and its reader, says what each answer does to
// close, close --hard and closing run, and cites invariant 6 and ADR-0006.
describe('previous_period_open_at_close and bank_reconciliation_missing_at_close — the text says what the boxes do', () => {
  const previous = spec('previous_period_open_at_close');
  const bank = spec('bank_reconciliation_missing_at_close');
  const closeSource = (): string => fs.readFileSync(path.join(ROOT, 'src/services/accounting/period-close.ts'), 'utf8');

  it('the close reads both keys, block is the default and blocks, warn warns', () => {
    for (const s of [previous, bank]) {
      expect(readsKey(path.join(ROOT, 'src/services/accounting/period-close.ts'), s.key)).toBe(true);
      expect(s.defaultValue).toBe('block');
      expect(s.options.map((o) => o.value)).toEqual(['block', 'warn']);
      expect(s.jurisdictions).toBeUndefined();
    }
    expect(closeSource()).toMatch(/severity: severityOfMissingCloseStep\('previous_period_open_at_close', policyValue\)/);
    expect(closeSource()).toMatch(/severityOfMissingCloseStep\('bank_reconciliation_missing_at_close', policyValue\)/);
  });

  it('says what the box is and what each answer does, which is what the boxes do', () => {
    expect(previous.impact).toMatch(/Governs the box previous-period-closed of the close checklist/);
    expect(previousPeriodClosedBox({ period_name: 'January 2026', status: 'open' }, 'block')).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(previousPeriodClosedBox({ period_name: 'January 2026', status: 'open' }, 'warn').severity).toBe('warning');
    expect(bank.impact).toMatch(/Governs the box bank-reconciled of the close checklist/);
    expect(bankReconciledBox(1, ['BBVA'], 'block')).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(bankReconciledBox(1, ['BBVA'], 'warn').severity).toBe('warning');
    expect(bank.impact).toMatch(/An entity with no bank account is not blocked under either answer: the box says it could not verify/);
    expect(bankReconciledBox(0, [], 'block')).toMatchObject({ is_complete: false, severity: 'warning' });
    for (const s of [previous, bank]) {
      expect(s.impact).toMatch(/With "block" the soft close, the hard close and closing run are refused naming/);
      expect(s.impact).toMatch(/With "warn" they go through and the checklist warns/);
    }
  });

  it('cites invariant 6 of AGENTS.md and ADR-0006, the same in English and in Spanish', () => {
    const agents = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
    expect(agents).toMatch(/\*\*6\. Una bifurcación de criterio contable no se elige: se declara\.\*\*/);
    const banking = fs.readFileSync(path.join(ROOT, 'src/ai/docs/banking.md'), 'utf8');
    expect(banking).toMatch(/Once a session is legitimately `balanced`, the period-close checklist item "Bank reconciliations complete" ticks/);
    for (const s of [previous, bank]) {
      expect(s.defaultRationale).toBe(t(`policy.${s.key}.rationale` as never, {}, 'en'));
      expect(s.defaultRationale).toMatch(/Invariant 6 of AGENTS\.md makes this fork the firm's.*ADR-0006/);
      expect(t(`policy.${s.key}.rationale` as never, {}, 'es')).toMatch(/El invariante 6 de AGENTS\.md hace de esta bifurcación una decisión del despacho.*ADR-0006/);
    }
  });
});

describe('severidad_resultado_sin_barrer — no option promises a closing tolerance that does not exist (MNE-001-1023)', () => {
  const s = spec('severidad_resultado_sin_barrer');

  it('offers stop (the default) and warn, and nothing else', () => {
    expect(s.options.map((o) => o.value)).toEqual(['bloquear_cierre', 'avisar']);
    expect(s.defaultValue).toBe('bloquear_cierre');
  });

  it('neither language keeps a text for the retired option, and no option of the key speaks of a tolerance', () => {
    const optionKeys = (dict: Record<string, string>): string[] =>
      Object.keys(dict).filter((k) => k.startsWith('policy.unswept_pl_accounts_severity.option.'));
    for (const dict of [EN as Record<string, string>, ES as Record<string, string>]) {
      expect(optionKeys(dict)).toEqual([
        'policy.unswept_pl_accounts_severity.option.bloquear_cierre',
        'policy.unswept_pl_accounts_severity.option.avisar',
      ]);
      for (const k of optionKeys(dict)) expect(dict[k]).not.toMatch(/toleran/i);
    }
  });
});

// MNE-001-1204 (#1464). The cost formula an item is born with. NIF C-4 and
// IAS 2 leave weighted average and FIFO to the entity, so the key defaults to
// the conservative one; LIFO is refused by key. The text names its reader and
// cites the two standards only as the corpus carries them.
describe('inventory_cost_formula — the text names its reader, and cites C-4 and IAS 2 as the corpus carries them', () => {
  const s = spec('inventory_cost_formula');
  const corpus = (file: string): string => fs.readFileSync(path.join(ROOT, 'src/ai/docs', file), 'utf8');

  it('names cost-formula.ts as its reader, and that file reads the key', () => {
    expect(s.impact).toMatch(/cost-formula\.ts reads it once for each `inventory item create`/);
    const reader = fs.readFileSync(sourcesNamed('cost-formula.ts')[0], 'utf8');
    expect(reader).toMatch(/INVENTORY_COST_FORMULA_KEY = 'inventory_cost_formula'/);
    expect(reader).toMatch(/getPolicy\(ctx, INVENTORY_COST_FORMULA_KEY, client\)/);
  });

  it('the options are the reader\'s, LIFO is none of them, and the default is the weighted average', async () => {
    const { INVENTORY_COST_FORMULAS } = await import('../../../src/services/inventory/cost-formula.js');
    expect(s.options.map((o) => o.value)).toEqual([...INVENTORY_COST_FORMULAS]);
    expect(s.defaultValue).toBe('weighted_average');
    expect(s.jurisdictions).toBeUndefined();
  });

  it('the corpus carries what the text cites: C-4 refuses UEPS, IAS 2 prohibits it and asks for one formula per kind', () => {
    expect(corpus('nif-registro.md')).toMatch(/## C-4 — Inventarios[\s\S]*\*\*UEPS no está permitido\*\*/);
    expect(corpus('niif-activos.md')).toMatch(/## NIC 2 \/ IAS 2 — Inventarios[\s\S]*PEPS o costo promedio ponderado para el resto; UEPS prohibido\. Misma fórmula para inventarios de naturaleza y uso similares\./);
  });

  it('the texts are the dictionary\'s, and cite only C-4, IAS 2 and ADR-0006, in English and in Spanish', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|IAS \d+|NIC \d+|ADR-\d{4}|LISR|ASC \d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.inventory_cost_formula.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.inventory_cost_formula.impact', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'IAS 2', 'NIF C-4']);
    expect(norms(t('policy.inventory_cost_formula.rationale', {}, 'es'))).toEqual(['ADR-0006', 'NIC 2', 'NIF C-4']);
  });
});

// MNE-001-1212 (#1464). Where the write-down of an inventory item to its net
// realizable value is credited. IAS 2 admits both, as the corpus carries it, so
// the default is ADR-0006's conservative one, and the text says that is this
// system's reading and not the norm's.
describe('inventory_nrv_writedown_credit — the text names its reader, and says what the norm states and what is a reading', () => {
  const s = spec('inventory_nrv_writedown_credit');
  const corpus = (file: string): string => fs.readFileSync(path.join(ROOT, 'src/ai/docs', file), 'utf8');

  it('names nrv-record.ts as its reader, and that file reads the key', () => {
    expect(s.impact).toMatch(/nrv-record\.ts reads it once for each capture/);
    const reader = fs.readFileSync(sourcesNamed('nrv-record.ts')[0], 'utf8');
    expect(reader).toMatch(/NRV_WRITEDOWN_CREDIT_KEY = 'inventory_nrv_writedown_credit'/);
    expect(reader).toMatch(/getPolicy\(scope, NRV_WRITEDOWN_CREDIT_KEY, client\)/);
  });

  it('the options are the reader\'s, the allowance is the default, and it is asked in every jurisdiction', async () => {
    const { NRV_WRITEDOWN_CREDITS } = await import('../../../src/services/inventory/nrv-link.js');
    expect(s.options.map((o) => o.value)).toEqual([...NRV_WRITEDOWN_CREDITS]);
    expect(s.defaultValue).toBe('allowance');
    expect(s.jurisdictions).toBeUndefined();
  });

  it('the corpus carries what the text cites: the lower of cost and NRV, both credits, and a recovery up to the original cost', () => {
    expect(corpus('nif-registro.md')).toMatch(/## C-4 — Inventarios[\s\S]{0,400}costo o valor neto de\s+realización, el menor/);
    expect(corpus('niif-activos.md')).toMatch(/abono a estimación o directamente al inventario/);
    expect(corpus('niif-activos.md')).toMatch(/Reversión obligatoria:[^\n]*sin exceder el costo original/);
  });

  it('the texts are the dictionary\'s, cite only C-4, IAS 2 and ADR-0006, and call the default a reading, in both languages', () => {
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(NIF [A-E]-\d+|IAS \d+|NIC \d+|ADR-\d{4}|LISR|ASC \d+)\b/g)].map((m) => m[1]))].sort();
    const es = t('policy.inventory_nrv_writedown_credit.rationale', {}, 'es');
    expect(s.defaultRationale).toBe(t('policy.inventory_nrv_writedown_credit.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.inventory_nrv_writedown_credit.impact', {}, 'en'));
    expect(norms(s.defaultRationale)).toEqual(['ADR-0006', 'IAS 2', 'NIF C-4']);
    expect(norms(es)).toEqual(['ADR-0006', 'NIC 2', 'NIF C-4']);
    expect(s.defaultRationale).toContain('by the reading of this system, not by the norm');
    expect(es).toContain('por lectura de este sistema, no por la norma');
  });
});

// MNE-001-1003 (#1318). Whether the DIOT declares a bill paid on behalf of a
// third party: the owner's decision of 21 Dec 2026 leaves it out by default.
// The text names its reader and cites LIVA art. 5o. fr. I as the payables
// manual quotes it, and no rule of the RMF, which the corpus does not carry.
describe('diot_third_party_vat — the text names its reader, the default leaves the bill out, and it cites only what the corpus carries', () => {
  const s = spec('diot_third_party_vat');

  it('names diot-service.ts as its reader, which reads it once, and the default is exclude', () => {
    expect(s.impact).toMatch(/diot-service\.ts reads it once for each DIOT/);
    const files = sourcesNamed('diot-service.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/THIRD_PARTY_VAT_POLICY = 'diot_third_party_vat'/);
    expect(reader.match(/await getPolicy\(ctx, THIRD_PARTY_VAT_POLICY, client\)/g)).toHaveLength(1);
    expect(s.defaultValue).toBe('exclude');
    expect(s.options.map((o) => o.value)).toEqual(['exclude', 'declare_not_creditable']);
    expect(s.jurisdictions).toEqual({ US: { applies: false } });
  });

  it('cites LIVA art. 5o. fr. I, which payables.md quotes, the same in English and in Spanish', () => {
    expect(fs.readFileSync(path.join(ROOT, 'src/ai/docs/payables.md'), 'utf8')).toMatch(/LIVA art\. 5o\., fr\. I \(https:\/\/www\.diputados\.gob\.mx/);
    const norms = (text: string): string[] =>
      [...new Set([...text.matchAll(/\b(LIVA art\. \d+o?\.?(?: fr\. [IVX]+)?|LISR|CFF|RMF|Anexo \d+|ADR-\d+)\b/g)].map((m) => m[1]))].sort();
    expect(s.defaultRationale).toBe(t('policy.diot_third_party_vat.rationale', {}, 'en'));
    for (const text of [s.defaultRationale, t('policy.diot_third_party_vat.rationale', {}, 'es')]) {
      expect(norms(text)).toEqual(['ADR-0006', 'LIVA art. 5o. fr. I', 'RMF']);
    }
    expect(s.defaultRationale).toMatch(/The corpus carries no rule of the RMF or its annexes for this case, so none is cited/);
    expect(t('policy.diot_third_party_vat.rationale', {}, 'es')).toMatch(/El corpus no trae una regla de la RMF ni de sus anexos para este caso, así que no se cita ninguna/);
  });
});

// MNE-001-1214 (#1464). What a close does when the inventory account and the
// items disagree. Neither norm says it, so the text calls the default a reading.
describe('inventory_subledger_difference_at_close — the text names its reader and its box, and says no norm rules it', () => {
  const s = spec('inventory_subledger_difference_at_close');
  const src = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

  it('names period-close.ts and the box, and that file reads the key only for an entity that keeps items', () => {
    expect(s.impact).toMatch(/`inventory-subledger-delta`; period-close\.ts reads it once for each close check/);
    expect(src('src/services/accounting/period-close.ts')).toMatch(
      /if \(inventory\.applies\) \{\s+const box = inventorySubledgerBox\(inventory, \(await getPolicy\(ctxPanel, 'inventory_subledger_difference_at_close'\)\)\.value\)/
    );
  });

  it('blocks by default, offers warn, and is asked in every jurisdiction', () => {
    expect(s.options.map((o) => o.value)).toEqual(['block', 'warn']);
    expect(s.defaultValue).toBe('block');
    expect(s.jurisdictions).toBeUndefined();
  });

  it('the corpus carries the measure both norms are cited for', () => {
    expect(src('src/ai/docs/nif-registro.md')).toMatch(/## C-4 — Inventarios[\s\S]{0,400}costo o valor neto de\s+realización, el menor/);
    expect(src('src/ai/docs/niif-activos.md')).toMatch(/IAS 2|NIC 2/);
  });

  it('the texts are the dictionary\'s, and call the default a reading and not the norm, in both languages', () => {
    expect(s.defaultRationale).toBe(t('policy.inventory_subledger_difference_at_close.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.inventory_subledger_difference_at_close.impact', {}, 'en'));
    expect(s.defaultRationale).toContain('neither says what a close does');
    expect(s.defaultRationale).toContain('by the reading of this system, not by the norm');
    expect(t('policy.inventory_subledger_difference_at_close.rationale', {}, 'es')).toContain('por lectura de este sistema, no por la norma');
  });
});

// MNE-001-1273 (#1769). Whether the days of a type 04 licence pay the IMSS
// quotas. No text read settles it, so the text says so and calls the default a
// reading; the two figures it gives are worked in the unit spec of MNE-001-1258.
describe('child_cancer_licence_quotas — the text names its reader, says no criterion was found, and cites what payroll.md quotes', () => {
  const s = spec('child_cancer_licence_quotas');

  it('names disability-leave.ts as its reader, which reads it once and only for such a licence', () => {
    expect(s.impact).toMatch(/Read by disability-leave\.ts, only when a paycheck has such a licence/);
    const files = sourcesNamed('disability-leave.ts');
    expect(files).toHaveLength(1);
    const reader = fs.readFileSync(files[0], 'utf8');
    expect(reader).toMatch(/CHILD_CANCER_LICENCE_QUOTAS_POLICY = 'child_cancer_licence_quotas'/);
    expect(reader).toMatch(/if \(!leaves\.some\(isCertifiedLicence\)\) return null;\s+const policy = await getPolicy\(/);
    expect(s.options.map((o) => o.value)).toEqual(['as_a_disability_leave', 'charge_every_day']);
    expect(s.defaultValue).toBe('as_a_disability_leave');
    expect(s.jurisdictions).toEqual({ US: { applies: false } });
  });

  it('cites the same articles in both languages, which payroll.md quotes, and calls the default a reading', () => {
    const es = t('policy.child_cancer_licence_quotas.rationale', {}, 'es');
    expect(s.defaultRationale).toBe(t('policy.child_cancer_licence_quotas.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.child_cancer_licence_quotas.impact', {}, 'en'));
    for (const text of [s.defaultRationale, es]) {
      for (const cited of [/31 fr\. IV/, /140 Bis/, /ADR-0006/]) expect(text).toMatch(cited);
    }
    expect(s.defaultRationale).toMatch(/no official criterion was found.*by the reading of this system and not by the norm/s);
    expect(es).toMatch(/no se encontró un criterio oficial.*por lectura de este sistema y no por la norma/s);
    const manual = fs.readFileSync(path.join(ROOT, 'src/ai/docs/payroll.md'), 'utf8');
    expect(manual).toContain('ausencias amparadas por incapacidades médicas expedidas por el Instituto');
    expect(manual).toContain('una licencia por cuidados médicos de los hijos');
  });
});

// MNE-001-1325 (#1776). A CFDI issued in a month after the payment. The two
// sources contradict each other and one was read only in its heading, so the
// text names both, says which was read how, and defaults to the prudent one.
describe('late_invoice_vat_credit — the text names its readers, both sources, and the one that did not open', () => {
  const s = spec('late_invoice_vat_credit');

  it('names vat-support.ts as its reader, and offers only the two answers of the sources', () => {
    expect(s.impact).toMatch(/Read by vat-support\.ts/);
    const files = sourcesNamed('vat-support.ts');
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(files[0], 'utf8')).toMatch(/LATE_INVOICE_VAT_KEY = 'late_invoice_vat_credit'/);
    expect(s.options.map((o) => o.value)).toEqual(['not_credited', 'payment_month']);
    expect(s.defaultValue).toBe('not_credited');
    expect(s.jurisdictions).toEqual({ US: { applies: false } });
  });

  it('cites the same sources in both languages and says PRODECON was read only through a secondary source', () => {
    const es = t('policy.late_invoice_vat_credit.rationale', {}, 'es');
    expect(s.defaultRationale).toBe(t('policy.late_invoice_vat_credit.rationale', {}, 'en'));
    expect(s.impact).toBe(t('policy.late_invoice_vat_credit.impact', {}, 'en'));
    for (const text of [s.defaultRationale, es]) {
      for (const cited of [/LIVA art\. 5o\. fr\. II/, /2\.7\.1\.14/, /12\.1\.4/, /IX-J-SS-72/, /59\/2017/, /portal\.prodecon\.gob\.mx/, /IDC/, /ADR-0006/]) expect(text).toMatch(cited);
    }
    expect(s.defaultRationale).toMatch(/only its heading was read, through IDC, a secondary source/);
    expect(es).toMatch(/sólo se leyó su rubro, a través de IDC, una fuente secundaria/);
  });
});
