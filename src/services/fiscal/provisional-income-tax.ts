import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { entityScope } from '../../database/scope.js';
import { AccountingError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { getPolicy, type PolicyContext } from '../policy/policy-service.js';
import { queryTrialBalanceRows, queryWithholdingNetByEntry } from '../reporting/report-service.js';
import { entityUsesCashBasisIva } from '../accounting/iva-cash-basis.js';
import { factorEntrePeriodos } from './inpc/inpc-service.js';
import type { Periodo } from './inpc/periodo.js';
import { rangoDelMes, type Hallazgo } from '../sat/diot/index.js';
import { FILING_ROUNDING_POLICY, readFilingRounding, roundToWhole, toCents, type FilingRounding } from './iva-workpaper.js';
import {
  coefficientReturnsNotCaptured,
  corporateIncomeTaxRateAt,
  incomeTaxInputForPayment,
  provisionalPaymentDueOn,
  zeroCoefficientReturnsPassedOver,
  type IncomeTaxInput,
} from './provisional-income-tax-inputs.js';
import {
  ASSET_SALE_GAIN_ROLE,
  ASSET_SALE_LOSS_ROLE,
  assetSaleFindings,
  assetSalesInRange,
  untracedGainEntries,
} from './provisional-isr-asset-sales.js';
import { assetSaleTaxSchedules, type AssetSaleTaxSchedule } from './asset-sale-tax-schedule.js';
import { deductionControlFor, type DeductionControl } from './deduction-control.js';
import { LegalParameterUnavailableError } from '../jurisdiction/legal-parameters.js';
import { provisionalPaymentsBefore } from './filed-returns.js';
import { priorProvisionalFrom, type PriorProvisionalPayments } from './provisional-isr-prior-payments.js';
import {
  CUSTOMER_ADVANCES_POLICY,
  readCustomerAdvancesTreatment,
  treatedAdvancesInRange,
  type CustomerAdvancesTreatment,
} from './provisional-isr-customer-advances.js';

// ============================================================
// THE MONTHLY WORKPAPER, PART 2/3: PROVISIONAL ISR OF A LEGAL ENTITY
// (#308, MNE-001-059)
//
// LISR art. 14, cumulative from January to the month of the payment:
//
//   nominal income (the ledger's revenue accounts, year to date)
//   × profit coefficient (the annual return the law picks, MNE-001-115:
//     the last filed or due by the payment's due date, or an older one only
//     when every return after it was captured as giving none; otherwise
//     ISR-WP-COEFFICIENT-STALE blocks, decision review #1507; a zero is
//     no coefficient and is passed over, which ISR-WP-COEFFICIENT-ZERO-SKIPPED
//     names, MNE-001-913),
//     in 2027 times the factor of the decree of DOF 13-11-2026 when it
//     applies (deduction-control.ts, #1486), not cut to four decimals
//   = estimated profit
//   − PTU paid in the year, in equal eighths from May to December (fr. II)
//   − tax losses pending amortization, from the PREVIOUS year's return
//     only, updated by INPC (art. 57), never more than what is left of the
//     profit, nor, from 2027, than its share of it under art. 78-D or the
//     decree's second article, fr. I b) (one cap when both apply)
//   = taxable base
//   × corporate rate (legal_parameters, in force at the end of the month)
//   − provisional payments already made this year
//   − ISR withheld to the entity in the year (role isr_retenido_a_favor)
//   = the payment, never negative: an excess is not refunded by a
//     provisional payment, it waits for the annual return.
//
// NOMINAL INCOME is the revenue accounts' credits minus debits, closing
// entries excluded whatever the panel says (a tax figure, not a
// presentation). The inflation adjustment is not in the ledger, so nothing
// has to be taken out of it. The accounts with the sales-returns role are
// the panel's `provisional_isr_sales_returns`: by default a deduction of the
// annual return (LISR art. 25 fr. I), out of the nominal income, which is
// how the coefficient's denominator is built.
//
// CUSTOMER ADVANCES, which LISR art. 17 fr. I c) accumulates when collected,
// are the panel's `provisional_isr_customer_advances` (MNE-001-914,
// provisional-isr-customer-advances.ts). anticipo_clientes mixes advance
// CFDIs at their subtotal, advances and the excess of a collection recorded
// with their IVA treatment at their base (MNE-001-458, MNE-001-462), and
// on-account remainders recorded with no treatment, which carry their IVA.
// Under `add` (default) the net credit of the year of the treated ones is in
// the nominal income, their application to the invoice taking it back out,
// and the rest is warned about with its amount, which the ledger cannot
// split from its IVA; under `warn_only` every credit is warned about.
//
// NON-ACCUMULABLE REVENUE (decision review #1507): art. 14 takes the
// accumulable income as the nominal income, and art. 16 names revenue that
// is not accumulable under this Title, such as dividends from Mexican
// entities. Which account holds it is the administrator's call: the accounts
// of `NON_ACCUMULABLE_ROLE` below, set with `account role set` (no seed maps
// it), stay out of the nominal income, and the paper lists each one with what
// it moved in the year by a non-blocking finding. Without the role every
// revenue account is in, as before.
//
// THE GAIN ON THE SALE OF A FIXED ASSET (decision review #1505): the
// accounts of the asset-sale gain role carry a BOOK gain and stay out of
// the nominal income; LISR art. 18 fr. IV accumulates the fiscal one, which
// the per-sale schedule of MNE-001-1045 gives (asset-sale-tax-schedule.ts):
// each gain of the year to date enters the nominal income, a loss waits for
// the annual return, and a sale whose schedule cannot be computed stops the
// paper by name (provisional-isr-asset-sales.ts).
//
// WITHHELD ISR is read per entry: an entry whose lines on the role accounts
// net to a debit withheld that amount. The opening balance is last year's
// withholding, already credited in last year's return, and never counts. A
// reversal mirror dated by the end of the month takes its original back, and
// so does an unapplied collection. Any other credit to the account applies
// the withholding against a tax, and does not undo that it was withheld.
//
// ROUNDING is the panel's `declaracion_redondeo_a_pesos`, as for the IVA:
// cada_renglon (default) adjusts every captured line to pesos by CFF art. 20
// and the chain continues with whole numbers, as the portal does;
// solo_el_pago runs the chain in cents and adjusts only the payment. Every
// line keeps both columns.
//
// THE PROVISIONAL PAYMENTS ALREADY MADE come from the record of filed
// returns (MNE-001-912): the payment each earlier return of the year in force
// determined (provisional-isr-prior-payments.ts). A person's figure wins with
// its reason, as the IVA's prior balance in favour does (MNE-001-386).
//
// The PTU paid in the year is captured by a person: the record does not keep
// it. From the May payment the PTU paid is
// in the chain (fr. II a)), so an omitted one blocks the paper by
// ISR-WP-PTU-NOT-CAPTURED instead of reading as 0.00 (decision review #1507);
// a person who paid none says 0. Before May it subtracts nothing either way.
//
// Nothing is filed: a person reviews this workpaper and declares.
// ============================================================

export interface ProvisionalIncomeTaxFigures {
  /** Year-to-date nominal income, four decimals. */
  nominalIncome: string;
  profitCoefficient: string;
  /** The PTU the month may deduct: the year's PTU × (month − 4) / 8 from May. */
  ptuDeductible: string;
  /** Pending losses already updated to the month of application. */
  pendingLosses: string;
  /**
   * #1486 · the factor of the decree of DOF 13-11-2026, second article, fr. I
   * a), when it applies: the coefficient is multiplied by it, with no cut.
   */
  coefficientFactor?: string;
  /** #1486 · the share of the profit after PTU that losses may reduce (art. 78-D, fr. I b)), when a rule caps them. */
  lossShare?: string;
  rate: string;
  priorProvisionalPayments: string;
  withheldIncomeTax: string;
}

export interface IncomeTaxLine {
  key: string;
  cents: string;
  whole: string;
}

export interface ProvisionalIncomeTaxSettlement {
  lines: IncomeTaxLine[];
  resultCents: string;
  resultWhole: string;
}

const max0 = (d: Decimal): Decimal => Decimal.max(d, 0);

function chain(f: ProvisionalIncomeTaxFigures, adjust: (d: Decimal.Value) => Decimal): Array<[string, Decimal]> {
  const income = adjust(f.nominalIncome);
  // The factored coefficient keeps every decimal of the product (#1486): RLISR
  // art. 10 cuts to four the coefficient of art. 14 fr. I, the captured one.
  const coefficient = new Decimal(f.profitCoefficient).times(f.coefficientFactor ?? 1);
  const profit = adjust(income.times(coefficient));
  const ptu = adjust(f.ptuDeductible);
  const afterPtu = max0(profit.minus(ptu));
  const cap = f.lossShare === undefined ? afterPtu : adjust(afterPtu.times(f.lossShare));
  const losses = Decimal.min(adjust(f.pendingLosses), cap);
  const base = afterPtu.minus(losses);
  const tax = adjust(base.times(f.rate));
  const prior = adjust(f.priorProvisionalPayments);
  const withheld = adjust(f.withheldIncomeTax);
  return [
    ['nominal_income', income],
    ['estimated_profit', profit],
    ['ptu_deducted', ptu],
    ['pending_losses_applied', losses],
    ['taxable_base', base],
    ['tax_caused', tax],
    ['prior_provisional_payments', prior],
    ['withheld_income_tax', withheld],
    ['payable', max0(tax.minus(prior).minus(withheld))],
  ];
}

export function settleProvisionalIncomeTax(
  f: ProvisionalIncomeTaxFigures,
  rounding: FilingRounding
): ProvisionalIncomeTaxSettlement {
  const cents = chain(f, toCents);
  // Each line's pesos come from the chain the rounding runs: with
  // solo_el_pago that is the chain in cents, so the paper shows one payment.
  const whole = rounding === 'cada_renglon'
    ? chain(f, roundToWhole)
    : cents.map(([key, c]): [string, Decimal] => [key, roundToWhole(c)]);
  const lines = cents.map(([key, c], i) => ({ key, cents: c.toFixed(2), whole: whole[i][1].toFixed(0) }));
  return {
    lines,
    resultCents: cents[cents.length - 1][1].toFixed(2),
    resultWhole: whole[whole.length - 1][1].toFixed(0),
  };
}

export const SALES_RETURNS_POLICY = 'provisional_isr_sales_returns';

/** #1507 · revenue an administrator marked as not accumulable (LISR art. 16): out of the nominal income. */
export const NON_ACCUMULABLE_ROLE = 'ingreso_no_acumulable_isr';

export type SalesReturnsTreatment = 'deduction' | 'net_of_income';

const KNOWN_TREATMENTS: readonly SalesReturnsTreatment[] = ['deduction', 'net_of_income'];

/** Closed on declaring, as the rounding: a value this reader does not know is named. */
export async function readSalesReturnsTreatment(
  ctx: PolicyContext,
  client?: pg.PoolClient
): Promise<SalesReturnsTreatment> {
  const policy = await getPolicy(ctx, SALES_RETURNS_POLICY, client);
  const value = KNOWN_TREATMENTS.find((t) => t === policy.value);
  if (!value) {
    throw new AccountingError('SALES_RETURNS_TREATMENT_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.fiscal_reader',
      params: { policy: SALES_RETURNS_POLICY, value: String(policy.value), known: KNOWN_TREATMENTS.join(', ') },
    });
  }
  return value;
}

/** LISR art. 14 fr. II a): the payment of May is the first that subtracts the PTU paid. */
export const FIRST_PTU_MONTH = 5;

/** LISR art. 14 fr. II: the year's PTU, in equal eighths from May, cumulatively. */
export function ptuDeductibleIn(month: number, ptuPaidInYear: Decimal.Value): Decimal {
  return month < FIRST_PTU_MONTH
    ? new Decimal(0)
    : new Decimal(ptuPaidInYear).times(month - FIRST_PTU_MONTH + 1).dividedBy(8);
}

/**
 * The INPC month pending losses are updated to. LISR art. 57: the last month
 * of the first half of the year that applies them (June). June's index is
 * not published when the January to June payments are due, so those use
 * December of the previous year, the latest the law lets them know.
 */
export function lossesUpdateTarget(year: number, month: number): Periodo {
  return month >= 7 ? { anio: year, mes: 6 } : { anio: year - 1, mes: 12 };
}

/** CFF art. 17-A: a factor below 1 is taken as 1. */
export function applyUpdateFactor(amount: Decimal.Value, factor: Decimal.Value): Decimal {
  return new Decimal(amount).times(Decimal.max(factor, 1));
}

export interface ProvisionalIncomeTaxOptions {
  tenantId: string;
  entityId: string;
  year: number;
  month: number;
  /**
   * PTU paid in the year (LFT art. 122). Captured by a person; from May an
   * omitted one blocks the paper (ISR-WP-PTU-NOT-CAPTURED), and 0 is a capture.
   */
  ptuPaidInYear?: string;
  /**
   * MNE-001-912 · a person's figure for the provisional payments already made
   * instead of the record's, and why: both or neither.
   */
  priorProvisionalPayments?: string;
  priorProvisionalReason?: string;
  client?: pg.PoolClient;
}

export interface ProvisionalIncomeTaxWorkpaper {
  period: { year: number; month: number; from: string; through: string };
  rounding: { key: string; value: FilingRounding; defined: boolean };
  /** The captured inputs as read, with their source return. */
  coefficient: IncomeTaxInput | null;
  losses: (IncomeTaxInput & { updatedTo: string; factor: string }) | null;
  rate: { value: string; effectiveFrom: string; sourceUrl: string } | null;
  /** #1486 · the LISR reform of DOF 13-11-2026 on this payment; null while art. 14 applies alone. */
  deductionControl: DeductionControl | null;
  /** Revenue accounts that moved in the year, credit positive: nominal income traces to them. */
  incomeAccounts: Array<{ code: string; name: string; amount: string }>;
  /** The sales-returns accounts, debit negative; they enter the nominal income only when netted. */
  salesReturns: { treatment: SalesReturnsTreatment; accounts: Array<{ code: string; name: string; amount: string }> };
  /**
   * Customer advances collected in the year (anticipo_clientes credits) the paper does not add: under
   * `add`, those with no IVA treatment; under `warn_only`, all of them.
   */
  advancesCollected: Array<{ code: string; amount: string }>;
  /**
   * MNE-001-914 · the panel's provisional_isr_customer_advances and, under `add`, the net credit of the
   * year of the advances recorded with their IVA treatment, IN the nominal income, with the entries behind it.
   */
  customerAdvances: {
    key: string;
    value: CustomerAdvancesTreatment;
    defined: boolean;
    accounts: Array<{ code: string; amount: string }>;
    accountIds: string[];
    entryIds: string[];
  };
  /** MNE-001-299 · the contract liability's net credit of the year, IN the nominal income (LISR art. 17 fr. I). */
  deferredRevenue: Array<{ code: string; amount: string }>;
  /** #1505 · the book gain on asset sales (ASSET_SALE_GAIN_ROLE), credit positive: OUT of the nominal income. */
  assetSaleGainAccounts: Array<{ code: string; amount: string }>;
  /** #1507 · revenue accounts of NON_ACCUMULABLE_ROLE, credit positive: OUT of the nominal income. */
  nonAccumulableAccounts: Array<{ code: string; name: string; amount: string }>;
  /** MNE-001-1045 · one tax schedule per asset sold in the year to date. */
  assetSaleSchedules: AssetSaleTaxSchedule[];
  /** MNE-001-1045 · the sum of their gains, never a loss: IN the nominal income. */
  assetSaleFiscalGain: string;
  withholdingAccounts: Array<{ code: string; amount: string }>;
  /** The entries `withheldInRange` COUNTED in the withheld figure: the line's trace, not every movement. */
  withholdingEntryIds: string[];
  /**
   * Every revenue account that enters the nominal income, BEFORE the zero-net
   * filter: a sale and its full reversal net to zero in the year but both
   * entries moved the account, and a trace over `incomeAccounts` would lose them.
   */
  incomeTraceAccounts: Array<{ id: string; code: string }>;
  /** MNE-001-912 · where `figures.priorProvisionalPayments` comes from: the returns filed, or a person. */
  priorProvisional: PriorProvisionalPayments;
  figures: ProvisionalIncomeTaxFigures;
  settlement: ProvisionalIncomeTaxSettlement | null;
  blockedBy: string[];
  findings: Hallazgo[];
}

function amountOf(raw: string | undefined, field: string): string {
  let value: Decimal | null;
  try {
    value = new Decimal(raw ?? '0');
  } catch {
    value = null;
  }
  if (value === null || !value.isFinite() || value.isNegative()) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.isr_workpaper.amount', params: { field, value: String(raw) } }, field);
  }
  return value.toFixed(4);
}

/** c_RegimenFiscal 601, General de Ley Personas Morales. */
const GENERAL_REGIME = '601';

const pad = (n: number): string => String(n).padStart(2, '0');

export async function buildProvisionalIncomeTaxWorkpaper(
  opts: ProvisionalIncomeTaxOptions
): Promise<ProvisionalIncomeTaxWorkpaper> {
  const { tenantId, entityId, year, month } = opts;
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.isr_workpaper.month', params: { month: String(month) } }, 'month');
  }
  const ptuPaid = opts.ptuPaidInYear === undefined ? null : amountOf(opts.ptuPaidInYear, 'ptuPaidInYear');
  const priorReason = opts.priorProvisionalReason?.trim() || undefined;
  if ((opts.priorProvisionalPayments === undefined) !== (priorReason === undefined)) {
    throw new ValidationError({ key: 'filing.workpaper.prior_provisional_override_incomplete', params: {} }, 'priorProvisionalReason');
  }
  const priorOverride = priorReason === undefined
    ? null
    : { value: amountOf(opts.priorProvisionalPayments, 'priorProvisionalPayments'), reason: priorReason };

  const run = async (client: pg.PoolClient): Promise<ProvisionalIncomeTaxWorkpaper> => {
    const { rows: entity } = await client.query<{ tax_regime: string | null }>(
      'SELECT tax_regime FROM legal_entities WHERE id = $1 AND tenant_id = $2',
      [entityId, tenantId]
    );
    if (entity.length === 0) throw new NotFoundError('Entidad legal', entityId);
    if (!(await entityUsesCashBasisIva(client, entityId))) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.isr_workpaper.entity_without_mexican_books' }, 'entity_id');
    }
    const ctx = { tenantId, entityId };
    const scope = entityScope(tenantId, entityId);
    const through = rangoDelMes(year, month).hasta;
    const from = `${year}-01-01`;
    const findings: Hallazgo[] = [];
    const block = (code: string, message: string): void => {
      findings.push({ codigo: code, severidad: 'bloqueante', mensaje: message });
    };

    // Art. 14 is the general regime of Title II (c_RegimenFiscal 601). RESICO
    // (626) and the other regimes pay on a different base: fail closed, and the
    // same with none declared (MNE-001-1312): art. 211 takes what was collected
    // less what was paid, so the regime decides which figure is the payment.
    const regime = entity[0].tax_regime;
    if (regime === null) {
      findings.push({ codigo: 'ISR-WP-REGIME-UNDECLARED', severidad: 'bloqueante',
        mensaje: { key: 'filing.workpaper.isr.finding_regime_undeclared' } });
    } else if (regime !== GENERAL_REGIME) {
      block('ISR-WP-REGIME',
        `La entidad tributa en el régimen ${regime}: el pago provisional del art. 14 LISR es del régimen general (601).`);
    }

    // #1507 · LISR art. 14 fr. II a): from May the payment subtracts the PTU
    // paid in the year by eighths. The ledger does not say what was paid, and
    // an omitted figure is not a zero: the paper names it instead.
    if (ptuPaid === null && month >= FIRST_PTU_MONTH) {
      findings.push({ codigo: 'ISR-WP-PTU-NOT-CAPTURED', severidad: 'bloqueante',
        mensaje: { key: 'filing.workpaper.isr.finding_ptu_not_captured', params: { period: `${year}-${pad(month)}`, year } } });
    }

    const roundingPolicy = await getPolicy(ctx, FILING_ROUNDING_POLICY, client);
    const rounding = await readFilingRounding(ctx, client);
    const payment = { fiscalYear: year, month };

    const coefficient = await incomeTaxInputForPayment(scope, 'profit_coefficient', payment, {}, client);
    if (!coefficient) {
      block('ISR-WP-NO-COEFFICIENT',
        `No hay coeficiente de utilidad capturado de una declaración anual presentada o exigible al ` +
          `vencer el pago de ${year}-${pad(month)} (LISR art. 14 fr. I). Captúralo con su declaración: ` +
          '`mnemosine annual figure record --kind profit_coefficient`; ' +
          `en el primer ejercicio de operaciones no hay pagos provisionales.`);
    } else {
      // #1507 · art. 14 fr. I: an older coefficient only when the later returns gave none.
      const skipped = await coefficientReturnsNotCaptured(scope, payment, coefficient.sourceFiscalYear, client);
      if (skipped.length > 0) {
        findings.push({ codigo: 'ISR-WP-COEFFICIENT-STALE', severidad: 'bloqueante', mensaje: {
          key: 'filing.workpaper.isr.finding_coefficient_stale',
          params: { period: `${year}-${pad(month)}`, dueOn: provisionalPaymentDueOn(payment),
            source: coefficient.sourceFiscalYear, year: skipped[0], years: [...skipped].reverse().join(', ') },
        } });
      }
      // MNE-001-913 · a zero stored before the capture refused it is no coefficient: say what replaced it.
      const zeros = await zeroCoefficientReturnsPassedOver(scope, payment, coefficient.sourceFiscalYear, client);
      if (zeros.length > 0) {
        findings.push({ codigo: 'ISR-WP-COEFFICIENT-ZERO-SKIPPED', severidad: 'aviso', mensaje: {
          key: 'filing.workpaper.isr.finding_coefficient_zero_skipped',
          params: { period: `${year}-${pad(month)}`, years: [...zeros].reverse().join(', '),
            source: coefficient.sourceFiscalYear, value: coefficient.value },
        } });
      }
    }

    // Pending losses come from the previous year's return, not from the one
    // art. 14 fr. I picks for the coefficient: an older return's losses still
    // hold what the year after it amortized. December's due date admits
    // every return of the previous year, so it finds that one if captured.
    const lossInput = await incomeTaxInputForPayment(
      scope, 'pending_tax_losses', { fiscalYear: year, month: 12 }, {}, client);
    let losses: ProvisionalIncomeTaxWorkpaper['losses'] = null;
    if (lossInput && lossInput.sourceFiscalYear < year - 1) {
      block('ISR-WP-LOSSES-STALE',
        `Las pérdidas pendientes capturadas son de la declaración de ${lossInput.sourceFiscalYear}; ` +
          `el pago de ${year} aplica las que quedaron al cierre de ${year - 1} (LISR art. 57). ` +
          `Captura las de la declaración de ${year - 1} una vez presentada, aunque sean cero: ` +
          `\`mnemosine annual figure record --kind pending_tax_losses --year ${year - 1}\`.`);
    } else if (lossInput) {
      const target = lossesUpdateTarget(year, month);
      const [y, m] = (lossInput.updatedThrough as string).split('-').map(Number);
      const updatedTo = `${target.anio}-${pad(target.mes)}`;
      try {
        const factor = updatedTo <= (lossInput.updatedThrough as string)
          ? '1.0000'
          : (await factorEntrePeriodos({ anio: y, mes: m }, target)).factor;
        losses = { ...lossInput, updatedTo, factor };
      } catch (e) {
        block('ISR-WP-LOSSES-NOT-UPDATED',
          `Las pérdidas pendientes están actualizadas a ${lossInput.updatedThrough} y deben llegar a ` +
            `${updatedTo} (LISR art. 57): ${(e as Error).message}`);
      }
    }

    let deductionControl: DeductionControl | null = null;
    try {
      deductionControl = await deductionControlFor({
        scope, payment, through, findings, client,
        losses: losses ? { sourceFiscalYear: losses.sourceFiscalYear, amount: losses.value } : null,
      });
    } catch (e) {
      if (!(e instanceof LegalParameterUnavailableError)) throw e;
      block('ISR-WP-NO-DEDUCTION-CONTROL-LAW', e.message);
    }

    let rate: ProvisionalIncomeTaxWorkpaper['rate'] = null;
    try {
      const r = await corporateIncomeTaxRateAt(through, client);
      if (r.value === null) throw new Error(`La tasa del ISR de personas morales está derogada al ${through}.`);
      rate = { value: r.value, effectiveFrom: r.effectiveFrom, sourceUrl: r.sourceUrl };
    } catch (e) {
      block('ISR-WP-NO-RATE', (e as Error).message);
    }

    const balance = await queryTrialBalanceRows(
      entityId, { sinceDate: from, untilDate: through, excludeClosingEntries: true }, client);
    const { rows: roleRows } = await client.query<{ account_id: string; role: string }>(
      `SELECT DISTINCT account_id, role FROM account_roles
        WHERE tenant_id = $1 AND entity_id = $2
          AND role IN ('isr_retenido_a_favor', 'devolucion_ventas', 'anticipo_clientes',
                       'ingreso_cobrado_por_anticipado', $3, $4, $5)`,
      [tenantId, entityId, ASSET_SALE_GAIN_ROLE, ASSET_SALE_LOSS_ROLE, NON_ACCUMULABLE_ROLE]
    );
    const withRole = (role: string) => new Set(roleRows.filter((r) => r.role === role).map((r) => r.account_id));
    const returnIds = withRole('devolucion_ventas');
    const advanceIds = withRole('anticipo_clientes');
    const gainIds = withRole(ASSET_SALE_GAIN_ROLE);
    const nonAccumulableIds = withRole(NON_ACCUMULABLE_ROLE);

    const treatment = await readSalesReturnsTreatment(ctx, client);
    const advancesPolicy = await readCustomerAdvancesTreatment(ctx, client);
    const revenueMoved = balance
      .filter((b) => b.account_type === 'revenue' && !gainIds.has(b.account_id) && !nonAccumulableIds.has(b.account_id))
      .map((b) => ({
        id: b.account_id, code: b.account_code, name: b.account_name,
        amount: new Decimal(b.credit_total).minus(b.debit_total),
        moved: !new Decimal(b.credit_total).isZero() || !new Decimal(b.debit_total).isZero(),
      }));
    const revenue = revenueMoved.filter((b) => !b.amount.isZero());
    const incomeTraceAccounts = revenueMoved
      .filter((b) => b.moved && (treatment === 'net_of_income' || !returnIds.has(b.id)))
      .map((b) => ({ id: b.id, code: b.code }));
    const returns = revenue.filter((b) => returnIds.has(b.id));
    const incomeAccounts = revenue.filter((b) => treatment === 'net_of_income' || !returnIds.has(b.id));
    // MNE-001-299 · LISR art. 17 fr. I accumulates a service at the first of
    // its CFDI, its rendering or its collection, advance included. The books
    // defer it on the contract liability and recognize it month by month, so
    // the liability's net credit of the year is added: what arrived this year
    // enters now (the credit), and what the books recognized this year, out of
    // it or out of last year's, comes back out (the debit). Each unit once.
    const deferredIds = withRole('ingreso_cobrado_por_anticipado');
    const deferredRevenue = balance
      .filter((b) => deferredIds.has(b.account_id))
      .map((b) => ({ id: b.account_id, code: b.account_code, amount: new Decimal(b.credit_total).minus(b.debit_total) }))
      .filter((b) => !b.amount.isZero());
    // #1505 / MNE-001-1045 · the book gain is out of the revenue above; the
    // fiscal gain of each sale of the year to date goes in, a loss does not.
    const sales = await assetSalesInRange(client, entityId, [...gainIds, ...withRole(ASSET_SALE_LOSS_ROLE)], from, through);
    const assetSaleSchedules = await assetSaleTaxSchedules(client, ctx, sales);
    const assetSaleFiscalGain = assetSaleSchedules
      .filter((x) => x.result !== null && new Decimal(x.result).greaterThan(0))
      .reduce((acc, x) => acc.plus(x.result as string), new Decimal(0));
    // MNE-001-914 · under `add`, each advance account's net credit of the year from the treated receipts.
    const treated = advancesPolicy.value === 'add'
      ? (await treatedAdvancesInRange(client, entityId, [...advanceIds], from, through)).byAccount
      : new Map<string, { net: Decimal; credit: Decimal; entryIds: string[] }>();
    const advancesAdded = balance
      .filter((b) => advanceIds.has(b.account_id) && !(treated.get(b.account_id)?.net ?? new Decimal(0)).isZero())
      .map((b) => ({ id: b.account_id, code: b.account_code, ...(treated.get(b.account_id) as { net: Decimal; entryIds: string[] }) }));
    const nominalIncome = [...incomeAccounts, ...deferredRevenue]
      .reduce((acc, b) => acc.plus(b.amount), assetSaleFiscalGain)
      .plus(advancesAdded.reduce((acc, b) => acc.plus(b.net), new Decimal(0)));
    incomeTraceAccounts.push(...deferredRevenue.map((b) => ({ id: b.id, code: b.code })));
    if (deferredRevenue.length > 0) {
      findings.push({ codigo: 'ISR-WP-DEFERRED-REVENUE', severidad: 'aviso',
        mensaje: `Deferred revenue billed or collected in the year, net of what the books recognized (` +
          `${deferredRevenue.map((b) => `${b.code}: ${b.amount.toFixed(4)}`).join(', ')}), is in the nominal income: ` +
          'LISR art. 17 fr. I accumulates it at the first of its CFDI, its rendering or its collection.' });
    }

    // MNE-001-498 · a transfer of customer credit (DR 2150 / CR 2150) collects nothing: its credit is not counted.
    const { rows: transferred } = await client.query<{ account_id: string; credit: string }>(
      `SELECT l.account_id, SUM(l.credit_amount)::text AS credit
         FROM journal_entry_lines l
         JOIN journal_entries je ON je.id = l.journal_entry_id
        WHERE je.entity_id = $1 AND je.status = 'posted'
          AND (je.source_type = 'customer_credit_transfer'
               -- MNE-001-499: nor does the mirror of one (receipt reverse).
               OR je.reverses_entry_id IN (SELECT o.id FROM journal_entries o
                                            WHERE o.entity_id = $1 AND o.source_type = 'customer_credit_transfer'))
          AND je.entry_date >= $2::date AND je.entry_date <= $3::date
          AND l.account_id = ANY($4::uuid[]) AND COALESCE(l.credit_amount, 0) > 0
        GROUP BY l.account_id`,
      [entityId, from, through, [...advanceIds]]
    );
    const transferredTo = new Map(transferred.map((r) => [r.account_id, new Decimal(r.credit)]));
    const advancesCollected = balance
      .map((b) => ({ b, credit: new Decimal(b.credit_total).minus(transferredTo.get(b.account_id) ?? 0)
        .minus(treated.get(b.account_id)?.credit ?? 0) }))
      .filter(({ b, credit }) => advanceIds.has(b.account_id) && !credit.isZero())
      .map(({ b, credit }) => ({ code: b.account_code, amount: credit.toFixed(4) }));
    const listed = (xs: Array<{ code: string; amount: string }>): string => xs.map((a) => `${a.code}: ${a.amount}`).join(', ');
    if (advancesAdded.length > 0) {
      findings.push({ codigo: 'ISR-WP-ADVANCES-ADDED', severidad: 'aviso', mensaje: {
        key: 'filing.workpaper.isr.finding_advances_added',
        params: { accounts: listed(advancesAdded.map((b) => ({ code: b.code, amount: b.net.toFixed(4) }))) },
      } });
    }
    if (advancesCollected.length > 0 && advancesPolicy.value === 'add') {
      findings.push({ codigo: 'ISR-WP-ADVANCES', severidad: 'aviso', mensaje: {
        key: 'filing.workpaper.isr.finding_advances_not_added', params: { accounts: listed(advancesCollected) },
      } });
    } else if (advancesCollected.length > 0) {
      findings.push({ codigo: 'ISR-WP-ADVANCES', severidad: 'aviso',
        mensaje: `Anticipos de clientes cobrados en el ejercicio (` +
          `${advancesCollected.map((a) => `${a.code}: ${a.amount}`).join(', ')}) no están en los ingresos ` +
          `nominales, y LISR art. 17 fr. I los acumula al cobrarse. Un anticipo registrado con su tratamiento de IVA ` +
          `se abonó por su base, ya sin IVA; el efectivo a cuenta sin tratamiento todavía lo lleva. ` +
          `Súmalos sin IVA al declarar, menos los ya facturados.` });
    }

    // #1505 · each sale whose schedule is blocked, and each other movement of
    // the gain accounts, stops the paper.
    const assetSaleGainAccounts = balance
      .filter((b) => gainIds.has(b.account_id))
      .map((b) => ({ code: b.account_code, amount: new Decimal(b.credit_total).minus(b.debit_total) }))
      .filter((b) => !b.amount.isZero())
      .map((b) => ({ code: b.code, amount: b.amount.toFixed(4) }));
    const gainCodes = balance
      .filter((b) => gainIds.has(b.account_id) && !(new Decimal(b.credit_total).isZero() && new Decimal(b.debit_total).isZero()))
      .map((b) => b.account_code);
    findings.push(...assetSaleFindings(
      sales,
      assetSaleSchedules,
      await untracedGainEntries(client, entityId, [...gainIds], from, through),
      gainCodes
    ));

    // #1507 · what the administrator marked as not accumulable (art. 16) is
    // out of the revenue above; the paper says which accounts and how much.
    const nonAccumulableAccounts = balance
      .filter((b) => b.account_type === 'revenue' && nonAccumulableIds.has(b.account_id) && !gainIds.has(b.account_id))
      .map((b) => ({ code: b.account_code, name: b.account_name, amount: new Decimal(b.credit_total).minus(b.debit_total) }))
      .filter((b) => !b.amount.isZero())
      .map((b) => ({ ...b, amount: b.amount.toFixed(4) }));
    if (nonAccumulableAccounts.length > 0) {
      findings.push({ codigo: 'ISR-WP-NON-ACCUMULABLE', severidad: 'aviso', mensaje: {
        key: 'filing.workpaper.isr.finding_non_accumulable',
        params: { accounts: nonAccumulableAccounts.map((b) => `${b.code} ${b.name}: ${b.amount}`).join(', ') },
      } });
    }

    const { accounts: withholdingAccounts, entryIds: withholdingEntryIds } = await withheldInRange(
      client, entityId, [...withRole('isr_retenido_a_favor')], from, through);
    const withheld = withholdingAccounts.reduce((acc, b) => acc.plus(b.amount), new Decimal(0));

    const priorProvisional = priorProvisionalFrom(
      await provisionalPaymentsBefore(scope, `${year}-${pad(month)}`, client), year, priorOverride);
    findings.push(...priorProvisional.findings);

    const figures: ProvisionalIncomeTaxFigures = {
      nominalIncome: nominalIncome.toFixed(4),
      profitCoefficient: coefficient?.value ?? '0',
      ptuDeductible: ptuDeductibleIn(month, ptuPaid ?? 0).toFixed(4),
      pendingLosses: losses ? applyUpdateFactor(losses.value, losses.factor).toFixed(4) : '0.0000',
      rate: rate?.value ?? '0',
      ...(deductionControl?.decree2027?.coefficientFactor ? { coefficientFactor: deductionControl.decree2027.coefficientFactor } : {}),
      ...(deductionControl?.lossShare ? { lossShare: deductionControl.lossShare } : {}),
      priorProvisionalPayments: priorProvisional.value,
      withheldIncomeTax: withheld.toFixed(4),
    };
    const blockedBy = [...new Set(findings.filter((h) => h.severidad === 'bloqueante').map((h) => h.codigo))];
    return {
      period: { year, month, from, through },
      rounding: { key: FILING_ROUNDING_POLICY, value: rounding, defined: roundingPolicy.defined },
      coefficient,
      losses,
      rate,
      deductionControl,
      incomeAccounts: incomeAccounts.map((b) => ({ code: b.code, name: b.name, amount: b.amount.toFixed(4) })),
      salesReturns: {
        treatment,
        accounts: returns.map((b) => ({ code: b.code, name: b.name, amount: b.amount.toFixed(4) })),
      },
      advancesCollected,
      customerAdvances: {
        key: CUSTOMER_ADVANCES_POLICY,
        value: advancesPolicy.value,
        defined: advancesPolicy.defined,
        accounts: advancesAdded.map((b) => ({ code: b.code, amount: b.net.toFixed(4) })),
        accountIds: advancesAdded.map((b) => b.id),
        entryIds: [...new Set(advancesAdded.flatMap((b) => b.entryIds))],
      },
      deferredRevenue: deferredRevenue.map((b) => ({ code: b.code, amount: b.amount.toFixed(4) })),
      assetSaleGainAccounts,
      nonAccumulableAccounts,
      assetSaleSchedules,
      assetSaleFiscalGain: assetSaleFiscalGain.toFixed(4),
      withholdingAccounts: withholdingAccounts.map((b) => ({ ...b, amount: b.amount.toFixed(4) })),
      withholdingEntryIds,
      incomeTraceAccounts,
      priorProvisional,
      figures,
      settlement: blockedBy.length > 0 ? null : settleProvisionalIncomeTax(figures, rounding),
      blockedBy,
      findings,
    };
  };
  return opts.client ? run(opts.client) : withTransaction(run);
}

/**
 * The ISR withheld to the entity between two dates, per account. Read per
 * entry (see the header): what an entry nets to on the role accounts counts
 * when it is a withholding, is taken back by its reversal mirror or by an
 * unapplied collection, and is ignored when it is the opening balance or
 * applies the withholding against a tax. The sum per entry is the report
 * layer's (MNE-001-622), read on the builder's client.
 *
 * `side` is where the accounts live. On `payable` (#1321) they are what the
 * entity withheld to others and owes: a withholding credits them, and the
 * entry that remits it to the SAT is what is ignored.
 */
export async function withheldInRange(
  client: pg.PoolClient,
  entityId: string,
  accountIds: string[],
  from: string,
  through: string,
  side: 'favor' | 'payable' = 'favor'
): Promise<{ accounts: Array<{ code: string; amount: Decimal }>; entryIds: string[] }> {
  if (accountIds.length === 0) return { accounts: [], entryIds: [] };
  const rows = (await queryWithholdingNetByEntry(entityId, accountIds, from, through, client))
    .map((r) => (side === 'favor' ? r : { ...r, net: new Decimal(r.net).negated().toString() }));
  const entryNet = new Map<string, Decimal>();
  const entry = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    entryNet.set(r.entry_id, (entryNet.get(r.entry_id) ?? new Decimal(0)).plus(r.net));
    entry.set(r.entry_id, r);
  }
  const withholds = (e: (typeof rows)[number] | undefined): boolean =>
    e !== undefined && e.source_type !== 'opening_balance' && e.reverses_entry_id === null &&
    (entryNet.get(e.entry_id) as Decimal).greaterThan(0);
  const byAccount = new Map<string, Decimal>();
  const counted = new Set<string>();
  for (const r of rows) {
    const counts = withholds(r) || r.source_type === 'receipt_unapplication' ||
      (r.reverses_entry_id !== null && withholds(entry.get(r.reverses_entry_id)));
    if (counts) {
      byAccount.set(r.code, (byAccount.get(r.code) ?? new Decimal(0)).plus(r.net));
      counted.add(r.entry_id);
    }
  }
  return {
    accounts: [...byAccount].filter(([, amount]) => !amount.isZero()).map(([code, amount]) => ({ code, amount })),
    entryIds: [...counted],
  };
}
